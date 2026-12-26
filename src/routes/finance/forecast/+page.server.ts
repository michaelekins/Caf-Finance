import { fail } from '@sveltejs/kit';
import {
	deriveDataDrivenForecastModel,
	poundsToPence,
	resolveEffectiveForecastLevers,
	resolveOpeningBalancePence
} from '#lib/domain/cashflow-forecast';
import { parseNumeric, round2 } from '#lib/domain/calculations';
import type {
	BankTxnForRecurring,
	RecurringBillRule,
	RecurringCadence,
	RecurringRuleStatus
} from '#lib/domain/recurring-bills';
import type { ForecastScenarioConfig } from '#lib/domain/types';
import { requirePermission, toStoreActor } from '#lib/server/auth/guards';
import { financeStore, settingsStore } from '#lib/server/stores';
import { type ForecastBaseMonth, type ForecastLevers } from '../finance-meta';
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

export const load: PageServerLoad = async ({ locals, url }) => {
	const ctx = requirePermission(locals, 'finance', 'forecast', url.pathname + url.search);
	const actor = toStoreActor(ctx.user);

	// Inject server calendar date into pure forecasting core (zero `new Date()` in calculation layer)
	const asOfDate = new Date().toISOString().slice(0, 10);

	const [data, orgSettings] = await Promise.all([
		financeStore.getForecastData(actor, 'forecast'),
		settingsStore.getOrganisationSettings()
	]);

	const activeDebtMonthly = round2(
		data.debts
			.filter((d) => d.includeInForecast)
			.reduce((sum, d) => sum + parseNumeric(d.monthlyPayment), 0)
	);

	const recurringRules: RecurringBillRule[] = data.recurringRules.map((r) => ({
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

	const bankTxns: BankTxnForRecurring[] = data.transactions.map((tx) => ({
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

	const persistedBaseMonths: ForecastBaseMonth[] = data.months.map((m) => ({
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

	const openingBalancePence = resolveOpeningBalancePence({
		statements: data.statements.map((s) => ({
			newBalancePence: poundsToPence(parseNumeric(s.newBalance))
		})),
		transactions: data.transactions.map((tx) => ({
			balancePence: poundsToPence(parseNumeric(tx.balance)),
			paidInPence: poundsToPence(parseNumeric(tx.paidIn)),
			withdrawnPence: poundsToPence(parseNumeric(tx.withdrawn))
		})),
		baseMonths: persistedBaseMonths
	});

	const orgLeverOverrides = orgSettings.defaultForecastLevers as Partial<ForecastLevers>;
	const rawOrgDirDraw = orgLeverOverrides?.directorDrawMonthly;
	const directorDrawFallbackPence = poundsToPence(
		typeof rawOrgDirDraw === 'number' && Number.isFinite(rawOrgDirDraw)
			? rawOrgDirDraw
			: (persistedBaseMonths[0]?.directorTakeHome ?? 0)
	);

	const dataDriven =
		bankTxns.length > 0
			? deriveDataDrivenForecastModel({
					transactions: bankTxns,
					recurringRules,
					debts: data.debts.map((d) => ({
						monthlyPaymentPence: poundsToPence(parseNumeric(d.monthlyPayment)),
						includeInForecast: d.includeInForecast
					})),
					asOfDate,
					openingBalancePence,
					assumptions: {
						directorDrawMonthlyPence: directorDrawFallbackPence
					}
				})
			: null;

	// Use persisted forecast_months when seeded; otherwise fall back to dynamically derived baseline
	const baseMonths: ForecastBaseMonth[] =
		persistedBaseMonths.length > 0 ? persistedBaseMonths : (dataDriven?.baseMonths ?? []);

	const defaultLevers: ForecastLevers = resolveEffectiveForecastLevers({
		baseMonths,
		derivedFromHistory: dataDriven?.derivedLevers ?? null,
		orgDefaults: orgLeverOverrides,
		activeDebtMonthly
	});

	const savedScenarios = data.scenarios.map((s) => ({
		id: s.id,
		name: s.name,
		configJson: s.configJson,
		overridesJson: s.overridesJson,
		updatedAt: s.updatedAt.toISOString()
	}));

	return {
		asOfDate,
		baseMonths,
		activeDebtMonthly,
		savedScenarios,
		defaultLevers,
		recurringBills: dataDriven?.detection.activeBills ?? [],
		lapsedBills: dataDriven?.detection.lapsedBills ?? [],
		recurringRules,
		forecastCaveats: dataDriven?.caveats ?? [
			'Forecast reads Bank Ledger cash truth (cleared bank transactions & statement balance); unpaid accrual invoices in the Double-Entry GL are not double-counted.'
		],
		dataDrivenSummary: dataDriven
			? {
					trailingMonthCount: dataDriven.trailingMonthCount,
					trailingAvgRecurringMonthly: dataDriven.trailingAvgRecurringMonthlyPence / 100,
					residualVariableMonthlyOpEx: dataDriven.residualVariableMonthlyOpExPence / 100,
					bouncedPairsExcluded: Math.floor(dataDriven.detection.bouncedTxnIds.size / 2),
					coldStartFallbackUsed: dataDriven.coldStartFallbackUsed
				}
			: null
	};
};

export const actions: Actions = {
	saveScenario: async ({ request, locals }) => {
		const ctx = requirePermission(locals, 'finance', 'forecast');
		const actor = toStoreActor(ctx.user);
		const fd = await request.formData();

		const name = String(fd.get('name') ?? '').trim();
		const configRaw = String(fd.get('configJson') ?? '{}');
		const overridesRaw = String(fd.get('overridesJson') ?? '{}');

		if (!name) {
			return fail(400, { error: 'Please provide a scenario name before saving.' });
		}

		let configJson: ForecastScenarioConfig;
		let overridesJson: Record<string, number>;
		try {
			configJson = JSON.parse(configRaw) as ForecastScenarioConfig;
			overridesJson = JSON.parse(overridesRaw) as Record<string, number>;
		} catch {
			return fail(400, { error: 'Invalid forecast settings.' });
		}

		await financeStore.saveForecastScenario(actor, {
			name,
			modelType: 'forecast',
			configJson,
			overridesJson
		});

		return { success: `Saved forecast scenario "${name}".` };
	},

	saveRecurringRule: async ({ request, locals }) => {
		const ctx = requirePermission(locals, 'finance', 'forecast');
		const actor = toStoreActor(ctx.user);
		const fd = await request.formData();

		const merchantKey = String(fd.get('merchantKey') ?? '').trim();
		const displayName = String(fd.get('displayName') ?? '').trim();
		const statusRaw = String(fd.get('status') ?? 'active').trim() as RecurringRuleStatus;
		const cadenceRaw = String(fd.get('cadence') ?? '').trim();
		const amountRaw = String(fd.get('amountPounds') ?? '').trim();
		const dueDayRaw = String(fd.get('dueDay') ?? '').trim();
		const category = String(fd.get('category') ?? '').trim();
		const notes = String(fd.get('notes') ?? '').trim();

		if (!merchantKey) {
			return fail(400, { error: 'Merchant key is required for a recurring bill rule.' });
		}
		if (!VALID_STATUSES.has(statusRaw)) {
			return fail(400, { error: 'Invalid rule status.' });
		}

		const cadence =
			cadenceRaw && VALID_CADENCES.has(cadenceRaw as RecurringCadence)
				? (cadenceRaw as RecurringCadence)
				: null;

		let amountPence: number | null = null;
		if (amountRaw !== '') {
			const parsedAmt = Number(amountRaw);
			if (!Number.isFinite(parsedAmt) || parsedAmt < 0) {
				return fail(400, { error: 'Custom amount must be a non-negative number.' });
			}
			amountPence = poundsToPence(parsedAmt);
		}

		let dueDay: number | null = null;
		if (dueDayRaw !== '') {
			const parsedDay = Number(dueDayRaw);
			if (!Number.isInteger(parsedDay) || parsedDay < 1 || parsedDay > 31) {
				return fail(400, { error: 'Due day must be a whole number between 1 and 31.' });
			}
			dueDay = parsedDay;
		}

		await financeStore.upsertRecurringBillRule(actor, {
			merchantKey,
			displayName: displayName || merchantKey,
			status: statusRaw,
			cadence,
			amountPence,
			dueDay,
			category: category || null,
			notes
		});

		return {
			success: `Saved recurring rule "${displayName || merchantKey}" (${statusRaw}).`
		};
	},

	ignoreRecurringBill: async ({ request, locals }) => {
		const ctx = requirePermission(locals, 'finance', 'forecast');
		const actor = toStoreActor(ctx.user);
		const fd = await request.formData();

		const merchantKey = String(fd.get('merchantKey') ?? '').trim();
		const displayName = String(fd.get('displayName') ?? '').trim();
		if (!merchantKey) {
			return fail(400, { error: 'Merchant key is required.' });
		}

		await financeStore.upsertRecurringBillRule(actor, {
			merchantKey,
			displayName: displayName || merchantKey,
			status: 'ignored'
		});

		return { success: `Permanently ignored "${displayName || merchantKey}" from recurring bills.` };
	},

	restoreRecurringBill: async ({ request, locals }) => {
		const ctx = requirePermission(locals, 'finance', 'forecast');
		const actor = toStoreActor(ctx.user);
		const fd = await request.formData();

		const ruleId = String(fd.get('ruleId') ?? '').trim();
		const merchantKey = String(fd.get('merchantKey') ?? '').trim();
		const displayName = String(fd.get('displayName') ?? '').trim();

		if (ruleId) {
			await financeStore.deleteRecurringBillRule(actor, ruleId);
			return {
				success: `Restored "${displayName || merchantKey || 'bill'}" to automatic recurring detection.`
			};
		}
		if (!merchantKey) {
			return fail(400, { error: 'Rule ID or merchant key is required to restore.' });
		}
		await financeStore.upsertRecurringBillRule(actor, {
			merchantKey,
			displayName: displayName || merchantKey,
			status: 'active'
		});
		return { success: `Restored "${displayName || merchantKey}" as an active recurring bill.` };
	}
};
