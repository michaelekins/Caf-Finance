import { fail } from '@sveltejs/kit';
import { DEFAULT_WDB_HOUR_SLOTS, parseNumeric, round2 } from '#lib/domain/calculations';
import {
	deriveDataDrivenForecastModel,
	poundsToPence,
	resolveOpeningBalancePence
} from '#lib/domain/cashflow-forecast';
import type {
	BankTxnForRecurring,
	RecurringBillRule,
	RecurringCadence,
	RecurringRuleStatus
} from '#lib/domain/recurring-bills';
import { DAY_KEYS, type ForecastScenarioConfig } from '#lib/domain/types';
import { hasPermission } from '#lib/permissions';
import { requirePermission, toStoreActor } from '#lib/server/auth/guards';
import { financeStore, settingsStore } from '#lib/server/stores';
import type { ForecastBaseMonth, ForecastLevers } from '../finance-meta';
import type { Actions, PageServerLoad } from './$types';

const VALID_CADENCES = new Set<RecurringCadence>([
	'weekly',
	'fortnightly',
	'four_weekly',
	'monthly',
	'quarterly',
	'annual'
]);

const VALID_STATUSES = new Set<RecurringRuleStatus>(['active', 'ignored', 'lapsed']);

export interface HourlyProfitBand {
	slot: string;
	hourIndex: number;
	avgDailySales: number;
	weeklySales: number;
}

const FALLBACK_HOURLY_SALES: readonly number[] = [
	28, 122, 178, 215, 245, 290, 260, 185, 130, 74, 42, 22, 10
];

export const load: PageServerLoad = async ({ locals, url }) => {
	const ctx = requirePermission(locals, 'finance', 'hypothetical', url.pathname + url.search);
	const actor = toStoreActor(ctx.user);
	const asOfDate = new Date().toISOString().slice(0, 10);

	const [forecastData, wdbData, orgSettings] = await Promise.all([
		financeStore.getForecastData(actor, 'hypothetical'),
		hasPermission(ctx.user, 'finance', 'wdbAnalytics')
			? financeStore.getHistoricalWdbAnalytics(actor)
			: Promise.resolve(null),
		settingsStore.getOrganisationSettings()
	]);

	const persistedBaseMonths: ForecastBaseMonth[] = forecastData.months.map((m) => ({
		month: m.month,
		seasonalityIdx: parseNumeric(m.seasonalityIdx),
		openingBalance: parseNumeric(m.openingBalance),
		projectedRevenue: parseNumeric(m.projectedRevenue),
		cogsAndPackaging: parseNumeric(m.cogsAndPackaging),
		payroll: parseNumeric(m.payroll),
		rent: parseNumeric(m.rent),
		utilitiesAndWaste: parseNumeric(m.utilitiesAndWaste),
		hmrcAndVat: parseNumeric(m.hmrcAndVat),
		feesAndOpEx: parseNumeric(m.feesAndOpEx),
		directorTakeHome: parseNumeric(m.directorTakeHome)
	}));

	const activeDebtMonthly = round2(
		forecastData.debts
			.filter((d) => d.includeInForecast)
			.reduce((sum, d) => sum + parseNumeric(d.monthlyPayment), 0)
	);

	let baseMonths: ForecastBaseMonth[] = persistedBaseMonths;
	if (baseMonths.length === 0 && forecastData.transactions.length > 0) {
		const recurringRules: RecurringBillRule[] = forecastData.recurringRules.map((r) => ({
			id: r.id,
			merchantKey: r.merchantKey,
			displayName: r.displayName,
			status: VALID_STATUSES.has(r.status as RecurringRuleStatus)
				? (r.status as RecurringRuleStatus)
				: 'active',
			cadence:
				r.cadence && VALID_CADENCES.has(r.cadence as RecurringCadence)
					? (r.cadence as RecurringCadence)
					: null,
			amountPence: r.amountPence ?? null,
			dueDay: r.dueDay ?? null,
			anchorDate: r.anchorDate ?? null,
			category: r.category ?? null,
			flowType: r.flowType,
			isFixed: r.isFixed,
			notes: r.notes
		}));
		const bankTxns: BankTxnForRecurring[] = forecastData.transactions.map((tx) => ({
			id: tx.id,
			txnDate: tx.txnDate,
			description: tx.description,
			paidInPence: poundsToPence(parseNumeric(tx.paidIn)),
			withdrawnPence: poundsToPence(parseNumeric(tx.withdrawn)),
			flowType: tx.flowType,
			category: tx.category,
			subcat: tx.subcat,
			supplier: tx.supplier,
			costBehavior: tx.costBehavior
		}));
		const openingBalancePence = resolveOpeningBalancePence({
			statements: forecastData.statements.map((s) => ({
				newBalancePence: poundsToPence(parseNumeric(s.newBalance))
			})),
			transactions: forecastData.transactions.map((tx) => ({
				balancePence: poundsToPence(parseNumeric(tx.balance)),
				paidInPence: poundsToPence(parseNumeric(tx.paidIn)),
				withdrawnPence: poundsToPence(parseNumeric(tx.withdrawn))
			})),
			baseMonths: []
		});
		const orgLevers = orgSettings.defaultForecastLevers as Partial<ForecastLevers>;
		const dataDriven = deriveDataDrivenForecastModel({
			transactions: bankTxns,
			recurringRules,
			debts: forecastData.debts.map((d) => ({
				monthlyPaymentPence: poundsToPence(parseNumeric(d.monthlyPayment)),
				includeInForecast: d.includeInForecast
			})),
			asOfDate,
			openingBalancePence,
			assumptions: {
				directorDrawMonthlyPence: poundsToPence(
					typeof orgLevers?.directorDrawMonthly === 'number' &&
						Number.isFinite(orgLevers.directorDrawMonthly)
						? orgLevers.directorDrawMonthly
						: 0
				)
			}
		});
		baseMonths = dataDriven.baseMonths;
	}

	// Aggregate real hourly WDB profile across all historical weeks with hourly data
	const slotSums = new Map<string, number>();
	const slotDays = new Map<string, number>();
	for (const slot of DEFAULT_WDB_HOUR_SLOTS) {
		slotSums.set(slot, 0);
		slotDays.set(slot, 0);
	}

	let weeksWithHourly = 0;
	if (wdbData) {
		for (const w of wdbData.weeks) {
			if (!w.hourlySales) continue;
			let weekHasAny = false;
			for (const slot of DEFAULT_WDB_HOUR_SLOTS) {
				const dayMap = w.hourlySales[slot];
				if (!dayMap) continue;
				for (const d of DAY_KEYS) {
					const v = Number(dayMap[d] ?? 0);
					if (v > 0) {
						slotSums.set(slot, (slotSums.get(slot) ?? 0) + v);
						slotDays.set(slot, (slotDays.get(slot) ?? 0) + 1);
						weekHasAny = true;
					}
				}
			}
			if (weekHasAny) weeksWithHourly++;
		}
	}

	const hourlyProfile: HourlyProfitBand[] = DEFAULT_WDB_HOUR_SLOTS.map((slot, idx) => {
		const days = slotDays.get(slot) ?? 0;
		const avgDailySales =
			days > 0 ? round2((slotSums.get(slot) ?? 0) / days) : (FALLBACK_HOURLY_SALES[idx] ?? 0);
		return {
			slot,
			hourIndex: 7 + idx,
			avgDailySales,
			weeklySales: round2(avgDailySales * 7)
		};
	});

	return {
		asOfDate,
		baseMonths,
		activeDebtMonthly,
		hourlyProfile,
		weeksWithHourly,
		savedScenarios: forecastData.scenarios.map((s) => ({
			id: s.id,
			name: s.name,
			configJson: s.configJson
		}))
	};
};

export const actions: Actions = {
	saveHypothetical: async ({ request, locals }) => {
		const ctx = requirePermission(locals, 'finance', 'hypothetical');
		const actor = toStoreActor(ctx.user);
		const fd = await request.formData();

		const name = String(fd.get('name') ?? '').trim();
		const configRaw = String(fd.get('configJson') ?? '{}');
		if (!name) return fail(400, { error: 'Scenario name is required.' });

		let configJson: ForecastScenarioConfig;
		try {
			configJson = JSON.parse(configRaw) as ForecastScenarioConfig;
		} catch {
			return fail(400, { error: 'Invalid scenario settings.' });
		}

		await financeStore.saveForecastScenario(actor, {
			name,
			modelType: 'hypothetical',
			configJson,
			overridesJson: {}
		});

		return { success: `Saved hypothetical scenario "${name}".` };
	}
};
