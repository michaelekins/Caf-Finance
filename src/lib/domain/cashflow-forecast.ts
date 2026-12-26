/**
 * Pure, side-effect-free 12-month cash-flow forecasting engine.
 *
 * === BANK LEDGER vs. DOUBLE-ENTRY GL BOUNDARY ===
 * This forecasting engine intentionally reads **Bank Ledger cash truth**
 * (`bank_transactions` + `bank_statements` closing balance + `ft_recurring_bill_rules`
 * + active `company_debts`) rather than accrual-basis Double-Entry GL journal lines
 * (`journal_entries` / `journal_lines`).
 *
 * Consequences & explicit boundary caveats:
 * - Unpaid supplier invoices in `supplier_invoices` (Accounts Payable accruals)
 *   and unbanked WDB takings are NOT double-counted with cleared bank debits/credits.
 * - VAT, PAYE, and quarterly rent appear on their **cash settlement dates**, not
 *   accrued monthly expense dates.
 * - Internal bank transfers, savings sweeps, credit-card settlement transfers, and
 *   bounced/reversed DD pairs are excluded from operating revenue/expense baselines.
 * - Actuals-vs-Budget GL variance reporting and accrual creditor aging belong to a
 *   separate pass on top of the Double-Entry GL book.
 *
 * All monetary math runs in **integer pence** and pure `YYYY-MM-DD` calendar dates
 * (zero `new Date()`, zero `Date.now()`, zero float drift, zero `-0`/`NaN`/`Infinity`).
 */

import {
	generateMonthSequence,
	getMonthRange,
	isValidIsoDate,
	parseIsoDate
} from './calendar-date';
import {
	detectRecurringBills,
	hasOccurrenceClearedInMonth,
	isNonOperatingOrTransfer,
	projectBillOccurrencesInMonth,
	type BankTxnForRecurring,
	type DetectedRecurringBill,
	type RecurringBillRule,
	type RecurringDetectionResult
} from './recurring-bills';

export { isNonOperatingOrTransfer };

// ============================================================================
// Integer-Pence & Sanitization Helpers
// ============================================================================

export function safeFinite(value: number | null | undefined, fallback = 0): number {
	if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
	return Object.is(value, -0) ? 0 : value;
}

export function poundsToPence(pounds: number | null | undefined): number {
	const clean = safeFinite(pounds, 0);
	const rounded = Math.round(clean * 100);
	return Object.is(rounded, -0) ? 0 : rounded;
}

export function penceToPounds(pence: number): number {
	const clean = Math.trunc(safeFinite(pence, 0));
	if (clean === 0) return 0;
	return clean / 100;
}

function clampPct(value: number, min: number, max: number): number {
	return Math.max(min, Math.min(max, safeFinite(value, 0)));
}

function nonNegInt(value: number | null | undefined): number {
	return Math.max(0, Math.round(safeFinite(value, 0)));
}

// ============================================================================
// Shared Forecast Types & Configurable Defaults
// ============================================================================

export interface ForecastLevers {
	salesGrowthPct: number;
	cogsPct: number;
	payrollBasis: 'ttm' | 'roster';
	payrollDeltaPct: number;
	quarterlyRent: number;
	electricityMonthly: number;
	utilitiesOtherMonthly: number;
	includeNest: boolean;
	nestMonthly: number;
	directorDrawMonthly: number;
	includeDirectorErNi: boolean;
	directorErNiMonthly: number;
	hmrcPayeMonthly: number;
	includeDebtService: boolean;
	debtServiceMonthly: number;
	/** Optional explicit rent months ('01'..'12'); when omitted, derived from `baseMonths` rent pattern. */
	rentMonths?: readonly string[];
	/** Optional explicit PAYE baseline used to split `base.hmrcAndVat` into fixed PAYE vs variable VAT. */
	baseHmrcPayeMonthly?: number;
}

/**
 * Neutral default levers (zero business-specific magic amounts baked into code).
 * Branch-specific rent, utilities, PAYE, and director draw baselines are derived
 * from `bank_transactions` + `ft_recurring_bill_rules`, or configured explicitly
 * in `organisation_settings.default_forecast_levers` / saved scenarios.
 */
export const DEFAULT_FORECAST_LEVERS: ForecastLevers = {
	salesGrowthPct: 0,
	cogsPct: 26.5,
	payrollBasis: 'ttm',
	payrollDeltaPct: 0,
	quarterlyRent: 0,
	electricityMonthly: 0,
	utilitiesOtherMonthly: 0,
	includeNest: false,
	nestMonthly: 0,
	directorDrawMonthly: 0,
	includeDirectorErNi: false,
	directorErNiMonthly: 0,
	hmrcPayeMonthly: 0,
	includeDebtService: false,
	debtServiceMonthly: 0
};

export interface ForecastBaseMonth {
	month: string; // YYYY-MM
	seasonalityIdx: number;
	openingBalance: number;
	projectedRevenue: number;
	cogsAndPackaging: number;
	payroll: number;
	rent: number;
	utilitiesAndWaste: number;
	hmrcAndVat: number;
	feesAndOpEx: number;
	directorTakeHome: number;
	/** Optional pre-split fixed PAYE portion in pounds for exact fixed-vs-variable scaling. */
	hmrcPayeBaseline?: number;
	/** Optional pre-computed recurring total in pounds for transparency/conservation checks. */
	recurringBillsTotal?: number;
	/** Optional residual variable operating expense baseline in pounds. */
	variableOpExBaseline?: number;
	/** True when this month combines actual cleared txns with remaining-month projection. */
	isStitchedCurrentMonth?: boolean;
}

export interface ForecastProjectedRow {
	month: string;
	seasonalityIdx: number;
	openingBalance: number;
	revenue: number;
	cogs: number;
	payroll: number;
	rent: number;
	utilities: number;
	hmrcAndVat: number;
	feesAndOpEx: number;
	debtService: number;
	totalOutflows: number;
	operatingCashProfit: number;
	directorDraw: number;
	netCashMovement: number;
	closingBalance: number;
	isStitchedCurrentMonth?: boolean;
}

// ============================================================================
// Data-Driven Forecast Derivation (Zero Double-Counting + Mid-Month Stitching)
// ============================================================================

export interface ForecastAssumptions {
	/** Fallback monthly revenue (pence) when 0 complete months of history exist. */
	fallbackMonthlyRevenuePence: number;
	/** Fallback COGS % of revenue when 0 complete months of history exist. */
	fallbackCogsPct: number;
	/** Fallback monthly payroll (pence) when no payroll history or rule exists. */
	fallbackMonthlyPayrollPence: number;
	/** Fallback monthly director draw (pence) when not derivable. */
	directorDrawMonthlyPence: number;
	/** Optional fallback quarterly rent (pence) if history lacks rent pattern. */
	fallbackQuarterlyRentPence: number;
	/** Optional explicit rent months ('01'..'12') when history lacks rent pattern. */
	fallbackRentMonths: readonly string[];
}

export const EMPTY_FORECAST_ASSUMPTIONS: ForecastAssumptions = {
	fallbackMonthlyRevenuePence: 0,
	fallbackCogsPct: 26.5,
	fallbackMonthlyPayrollPence: 0,
	directorDrawMonthlyPence: 0,
	fallbackQuarterlyRentPence: 0,
	fallbackRentMonths: []
};

export interface DataDrivenForecastInput {
	readonly transactions: readonly BankTxnForRecurring[];
	readonly recurringRules: readonly RecurringBillRule[];
	readonly debts: readonly {
		readonly monthlyPaymentPence: number;
		readonly includeInForecast: boolean;
	}[];
	readonly asOfDate: string; // YYYY-MM-DD (injected clock — never calls new Date())
	readonly openingBalancePence: number;
	readonly assumptions?: Partial<ForecastAssumptions>;
	readonly horizonMonths?: number;
}

export interface StitchedMonthDetail {
	readonly month: string;
	readonly actualClearedRevenuePence: number;
	readonly actualClearedOpExPence: number;
	readonly remainingRecurringBillsPence: number;
	readonly proratedVariableRevenuePence: number;
	readonly proratedVariableOpExPence: number;
	readonly skippedAlreadyPaidBillKeys: readonly string[];
	readonly projectedUpcomingBillKeys: readonly string[];
	readonly daysElapsed: number;
	readonly daysRemaining: number;
	readonly daysInMonth: number;
}

export interface DataDrivenForecastResult {
	readonly asOfDate: string;
	readonly detection: RecurringDetectionResult;
	readonly trailingMonthCount: number;
	readonly trailingAvgMonthlyRevenuePence: number;
	readonly trailingAvgMonthlyOpExPence: number;
	readonly trailingAvgRecurringMonthlyPence: number;
	readonly residualVariableMonthlyOpExPence: number;
	readonly derivedCogsPct: number;
	readonly derivedLevers: ForecastLevers;
	readonly baseMonths: ForecastBaseMonth[];
	readonly currentMonthStitch: StitchedMonthDetail | null;
	readonly coldStartFallbackUsed: boolean;
	readonly caveats: readonly string[];
}

function classifyRecurringBucket(
	bill: DetectedRecurringBill
): 'cogs' | 'payroll' | 'rent' | 'utilities' | 'hmrc' | 'fees' {
	const cat = bill.category.toLowerCase();
	const name = bill.displayName.toLowerCase();
	const key = bill.baseMerchantKey.toLowerCase();

	if (cat.includes('rent') || cat.includes('property') || /\brent\b|\blease\b/.test(name)) {
		return 'rent';
	}
	if (
		cat.includes('hmrc') ||
		cat.includes('tax') ||
		cat.includes('vat') ||
		cat.includes('statutory') ||
		key.includes('hmrc') ||
		/\bpaye\b|\bvat\b|\bcorp tax\b/.test(key)
	) {
		return 'hmrc';
	}
	if (
		cat.includes('payroll') ||
		cat.includes('wage') ||
		cat.includes('pension') ||
		key.includes('nest')
	) {
		return 'payroll';
	}
	if (
		cat.includes('utilit') ||
		cat.includes('energy') ||
		cat.includes('electric') ||
		cat.includes('gas') ||
		cat.includes('water') ||
		cat.includes('waste') ||
		/\belectric|\bgas\b|\bwater\b|\benergy\b/.test(name)
	) {
		return 'utilities';
	}
	if (cat.includes('cogs') || cat.includes('cost of goods') || cat.includes('packaging')) {
		return 'cogs';
	}
	return 'fees';
}

function classifyResidualBucket(
	tx: BankTxnForRecurring
): 'cogs' | 'payroll' | 'rent' | 'utilities' | 'hmrc' | 'fees' {
	const cat = tx.category.toLowerCase();
	if (
		cat.includes('cogs') ||
		cat.includes('cost of goods') ||
		cat.includes('packaging') ||
		cat.includes('stock')
	) {
		return 'cogs';
	}
	if (cat.includes('payroll') || cat.includes('wage') || cat.includes('pension')) return 'payroll';
	if (cat.includes('rent') || cat.includes('property')) return 'rent';
	if (
		cat.includes('utilit') ||
		cat.includes('energy') ||
		cat.includes('electric') ||
		cat.includes('gas') ||
		cat.includes('water') ||
		cat.includes('waste')
	) {
		return 'utilities';
	}
	if (
		cat.includes('hmrc') ||
		cat.includes('tax') ||
		cat.includes('vat') ||
		cat.includes('statutory')
	) {
		return 'hmrc';
	}
	return 'fees';
}

/**
 * Derives a complete data-driven 12-month forecast baseline strictly from
 * historical bank transactions, `ft_recurring_bill_rules` overrides, and active debts.
 *
 * Guarantees:
 * - Zero double-counting: every transaction assigned to a recurring bill or
 *   identified as bounced/reversed or non-operating is excluded from the residual
 *   variable operating expense average.
 * - Mid-month stitching: the current month combines actual cleared transactions up to
 *   `asOfDate` + only unpaid active recurring bills due after `asOfDate` (respecting
 *   ±4-day early settlement drift) + pro-rated residual variable revenue/opex.
 * - Cold-start safety: 0, 1, or 2 months of history produce finite zero-drift output
 *   with explicit caveats rather than crashing or hallucinating bills.
 */
export function deriveDataDrivenForecastModel(
	input: DataDrivenForecastInput
): DataDrivenForecastResult {
	const asOfDate = isValidIsoDate(input.asOfDate) ? input.asOfDate : '2026-01-01';
	const asOfParts = parseIsoDate(asOfDate);
	const asOfYm = asOfDate.slice(0, 7);
	const horizon = Math.max(1, Math.min(24, Math.trunc(safeFinite(input.horizonMonths, 12))));
	const assumptions: ForecastAssumptions = {
		...EMPTY_FORECAST_ASSUMPTIONS,
		...(input.assumptions ?? {})
	};

	const caveats: string[] = [
		'Forecast reads Bank Ledger cash truth (cleared bank transactions & statement balance); unpaid accrual invoices in the Double-Entry GL are not double-counted.'
	];

	const detection = detectRecurringBills(input.transactions, input.recurringRules, asOfDate);

	// Filter strictly valid operating txns up to asOfDate (excluding bounced pairs & non-operating transfers)
	const validOperatingTxns = input.transactions.filter(
		(t) =>
			isValidIsoDate(t.txnDate) &&
			t.txnDate <= asOfDate &&
			!detection.bouncedTxnIds.has(t.id) &&
			!isNonOperatingOrTransfer(t)
	);

	// Identify complete trailing months strictly before `asOfYm` (up to 12 most recent)
	const completeMonthSet = new Set<string>();
	for (const tx of validOperatingTxns) {
		const ym = tx.txnDate.slice(0, 7);
		if (ym < asOfYm) completeMonthSet.add(ym);
	}
	const trailingMonths = [...completeMonthSet].sort((a, b) => a.localeCompare(b)).slice(-12);
	const trailingSet = new Set(trailingMonths);
	const trailingCount = trailingMonths.length;
	const coldStartFallbackUsed = trailingCount < 3;

	if (trailingCount === 0) {
		caveats.push(
			'Cold start: no complete historical months found. Using explicit fallback assumptions and active recurring bill rules.'
		);
	} else if (trailingCount < 12) {
		caveats.push(
			`Partial history (${trailingCount} complete month${trailingCount === 1 ? '' : 's'}): seasonality index defaults to 1.00 and annual/quarterly obligations rely on active rules where history is insufficient.`
		);
	}

	// Accumulate trailing revenue, total operating expense, and residual (non-recurring) opex
	let totalTrailRevPence = 0;
	let totalTrailOpExPence = 0;
	let totalTrailRecurringOpExPence = 0;
	const trailRevByMonth = new Map<string, number>();
	const residualBucketSumsPence = {
		cogs: 0,
		payroll: 0,
		rent: 0,
		utilities: 0,
		hmrc: 0,
		fees: 0
	};

	for (const tx of validOperatingTxns) {
		const ym = tx.txnDate.slice(0, 7);
		if (!trailingSet.has(ym)) continue;

		if (tx.paidInPence > 0) {
			totalTrailRevPence += tx.paidInPence;
			trailRevByMonth.set(ym, (trailRevByMonth.get(ym) ?? 0) + tx.paidInPence);
		}
		if (tx.withdrawnPence > 0) {
			totalTrailOpExPence += tx.withdrawnPence;
			if (detection.recurringTxnIds.has(tx.id)) {
				totalTrailRecurringOpExPence += tx.withdrawnPence;
				continue;
			}
			// Residual variable operating expense — strictly non-recurring!
			const bucket = classifyResidualBucket(tx);
			residualBucketSumsPence[bucket] += tx.withdrawnPence;
		}
	}

	const avgMonthlyRevPence =
		trailingCount > 0
			? Math.round(totalTrailRevPence / trailingCount)
			: nonNegInt(assumptions.fallbackMonthlyRevenuePence);

	const avgMonthlyOpExPence =
		trailingCount > 0 ? Math.round(totalTrailOpExPence / trailingCount) : 0;

	const avgRecurringMonthlyPence =
		trailingCount > 0 ? Math.round(totalTrailRecurringOpExPence / trailingCount) : 0;

	const residualAvgPence = {
		cogs:
			trailingCount > 0
				? Math.round(residualBucketSumsPence.cogs / trailingCount)
				: Math.round((avgMonthlyRevPence * clampPct(assumptions.fallbackCogsPct, 0, 100)) / 100),
		payroll:
			trailingCount > 0
				? Math.round(residualBucketSumsPence.payroll / trailingCount)
				: nonNegInt(assumptions.fallbackMonthlyPayrollPence),
		rent: trailingCount > 0 ? Math.round(residualBucketSumsPence.rent / trailingCount) : 0,
		utilities:
			trailingCount > 0 ? Math.round(residualBucketSumsPence.utilities / trailingCount) : 0,
		hmrc: trailingCount > 0 ? Math.round(residualBucketSumsPence.hmrc / trailingCount) : 0,
		fees: trailingCount > 0 ? Math.round(residualBucketSumsPence.fees / trailingCount) : 0
	};

	const residualVariableMonthlyOpExPence =
		residualAvgPence.cogs +
		residualAvgPence.payroll +
		residualAvgPence.rent +
		residualAvgPence.utilities +
		residualAvgPence.hmrc +
		residualAvgPence.fees;

	const derivedCogsPct =
		avgMonthlyRevPence > 0
			? Math.round((residualAvgPence.cogs / avgMonthlyRevPence) * 1000) / 10
			: clampPct(assumptions.fallbackCogsPct, 0, 100);

	// Seasonality indices (1.0 fallback when <12 complete months exist)
	const seasonalityByCalMonth = new Map<string, number>();
	if (trailingCount === 12 && avgMonthlyRevPence > 0) {
		for (const ym of trailingMonths) {
			const mm = ym.slice(5, 7);
			const rev = trailRevByMonth.get(ym) ?? avgMonthlyRevPence;
			const idx = Math.max(
				0.4,
				Math.min(2.0, Math.round((rev / avgMonthlyRevPence) * 10000) / 10000)
			);
			seasonalityByCalMonth.set(mm, idx);
		}
	}

	// Build forecast month sequence starting at `asOfYm`
	const forecastMonthsList = generateMonthSequence(asOfYm, horizon);
	const currentMonthRange = getMonthRange(asOfYm);
	const daysElapsed = asOfParts?.day ?? currentMonthRange.days;
	const daysRemaining = Math.max(0, currentMonthRange.days - daysElapsed);

	const baseMonths: ForecastBaseMonth[] = [];
	let runningBalancePence = Math.round(safeFinite(input.openingBalancePence, 0));
	let currentMonthStitch: StitchedMonthDetail | null = null;

	// Track recurring rent/utilities/PAYE averages across the 12-month horizon for UI lever pre-fill
	let horizonRentTotalPence = 0;
	let horizonRentMonthCount = 0;
	let horizonUtilitiesTotalPence = 0;
	let horizonPayeTotalPence = 0;
	let horizonPayeMonths = 0;

	const activeRentMonths: string[] = [];

	for (const ym of forecastMonthsList) {
		const mm = ym.slice(5, 7);
		const seasonalityIdx = seasonalityByCalMonth.get(mm) ?? 1;
		const isCurrentMonth = ym === asOfYm;

		// Bucket recurring bills projecting into `ym`
		const recBucketsPence = {
			cogs: 0,
			payroll: 0,
			rent: 0,
			utilities: 0,
			hmrc: 0,
			fees: 0
		};

		let monthRevPence: number;
		let monthCogsPence: number;
		let monthPayrollPence: number;
		let monthRentPence: number;
		let monthUtilitiesPence: number;
		let monthHmrcPence: number;
		let monthFeesPence: number;

		if (isCurrentMonth) {
			// Mid-month stitching:
			// 1. Actual cleared transactions in `asOfYm` with `txnDate <= asOfDate`
			let actualRevPence = 0;
			let actualOpExPence = 0;
			const actualBucketsPence = {
				cogs: 0,
				payroll: 0,
				rent: 0,
				utilities: 0,
				hmrc: 0,
				fees: 0
			};

			for (const tx of validOperatingTxns) {
				if (tx.txnDate.slice(0, 7) !== asOfYm) continue;
				if (tx.paidInPence > 0) {
					actualRevPence += tx.paidInPence;
				}
				if (tx.withdrawnPence > 0) {
					actualOpExPence += tx.withdrawnPence;
					const bucket = classifyResidualBucket(tx);
					actualBucketsPence[bucket] += tx.withdrawnPence;
				}
			}

			// 2. Remaining unpaid active recurring bills due after `asOfDate` (with ±4d drift check!)
			let remainingRecPence = 0;
			const skippedAlreadyPaidBillKeys: string[] = [];
			const projectedUpcomingBillKeys: string[] = [];

			for (const bill of detection.activeBills) {
				const occurrences = projectBillOccurrencesInMonth(bill, asOfYm);
				const bucket = classifyRecurringBucket(bill);
				for (const occDate of occurrences) {
					const alreadyCleared = hasOccurrenceClearedInMonth(
						bill,
						occDate,
						validOperatingTxns,
						asOfDate,
						detection.bouncedTxnIds
					);
					if (alreadyCleared) {
						skippedAlreadyPaidBillKeys.push(`${bill.merchantKey}@${occDate}`);
						continue;
					}
					if (occDate <= asOfDate) {
						// Past due date within this month and not yet cleared -> skip if outside remaining window
						// Wait: if user expects an unpaid bill due earlier in month, only inject strictly upcoming (> asOfDate)
						// to avoid double-counting against delayed bank postings.
						skippedAlreadyPaidBillKeys.push(`${bill.merchantKey}@${occDate}`);
						continue;
					}
					recBucketsPence[bucket] += bill.amountPence;
					remainingRecPence += bill.amountPence;
					projectedUpcomingBillKeys.push(`${bill.merchantKey}@${occDate}`);
				}
			}

			// 3. Pro-rated residual variable revenue & opex for remaining days of the month
			const remFraction = currentMonthRange.days > 0 ? daysRemaining / currentMonthRange.days : 0;
			const expectedMonthRevPence = Math.round(avgMonthlyRevPence * seasonalityIdx);
			const proratedRevPence = Math.round(expectedMonthRevPence * remFraction);
			const proratedVarCogs = Math.round(residualAvgPence.cogs * seasonalityIdx * remFraction);
			const proratedVarPayroll = Math.round(residualAvgPence.payroll * remFraction);
			const proratedVarRent = Math.round(residualAvgPence.rent * remFraction);
			const proratedVarUtilities = Math.round(residualAvgPence.utilities * remFraction);
			const proratedVarHmrc = Math.round(residualAvgPence.hmrc * remFraction);
			const proratedVarFees = Math.round(residualAvgPence.fees * remFraction);

			const proratedVarOpExTotal =
				proratedVarCogs +
				proratedVarPayroll +
				proratedVarRent +
				proratedVarUtilities +
				proratedVarHmrc +
				proratedVarFees;

			monthRevPence = actualRevPence + proratedRevPence;
			monthCogsPence = actualBucketsPence.cogs + recBucketsPence.cogs + proratedVarCogs;
			monthPayrollPence = actualBucketsPence.payroll + recBucketsPence.payroll + proratedVarPayroll;
			monthRentPence = actualBucketsPence.rent + recBucketsPence.rent + proratedVarRent;
			monthUtilitiesPence =
				actualBucketsPence.utilities + recBucketsPence.utilities + proratedVarUtilities;
			monthHmrcPence = actualBucketsPence.hmrc + recBucketsPence.hmrc + proratedVarHmrc;
			monthFeesPence = actualBucketsPence.fees + recBucketsPence.fees + proratedVarFees;

			currentMonthStitch = {
				month: asOfYm,
				actualClearedRevenuePence: actualRevPence,
				actualClearedOpExPence: actualOpExPence,
				remainingRecurringBillsPence: remainingRecPence,
				proratedVariableRevenuePence: proratedRevPence,
				proratedVariableOpExPence: proratedVarOpExTotal,
				skippedAlreadyPaidBillKeys,
				projectedUpcomingBillKeys,
				daysElapsed,
				daysRemaining,
				daysInMonth: currentMonthRange.days
			};
		} else {
			// Full future month: discrete recurring occurrences + residual variable baseline
			for (const bill of detection.activeBills) {
				const occurrences = projectBillOccurrencesInMonth(bill, ym);
				if (occurrences.length === 0) continue;
				const bucket = classifyRecurringBucket(bill);
				recBucketsPence[bucket] += bill.amountPence * occurrences.length;
			}

			// Transparent fallback if no rent bill detected or configured
			if (
				recBucketsPence.rent === 0 &&
				assumptions.fallbackQuarterlyRentPence > 0 &&
				assumptions.fallbackRentMonths.includes(mm)
			) {
				recBucketsPence.rent = nonNegInt(assumptions.fallbackQuarterlyRentPence);
			}

			monthRevPence = Math.round(avgMonthlyRevPence * seasonalityIdx);
			monthCogsPence = recBucketsPence.cogs + Math.round(residualAvgPence.cogs * seasonalityIdx);
			monthPayrollPence = recBucketsPence.payroll + residualAvgPence.payroll;
			monthRentPence = recBucketsPence.rent + residualAvgPence.rent;
			monthUtilitiesPence = recBucketsPence.utilities + residualAvgPence.utilities;
			monthHmrcPence = recBucketsPence.hmrc + residualAvgPence.hmrc;
			monthFeesPence = recBucketsPence.fees + residualAvgPence.fees;
		}

		const monthRecurringTotalPence =
			recBucketsPence.cogs +
			recBucketsPence.payroll +
			recBucketsPence.rent +
			recBucketsPence.utilities +
			recBucketsPence.hmrc +
			recBucketsPence.fees;

		if (monthRentPence > 0 && !isCurrentMonth) {
			horizonRentTotalPence += monthRentPence;
			horizonRentMonthCount += 1;
			activeRentMonths.push(mm);
		}
		if (!isCurrentMonth) {
			horizonUtilitiesTotalPence += monthUtilitiesPence;
			if (recBucketsPence.hmrc > 0) {
				horizonPayeTotalPence += recBucketsPence.hmrc;
				horizonPayeMonths += 1;
			}
		}

		const dirDrawPence = nonNegInt(assumptions.directorDrawMonthlyPence);
		const monthOutflowsPence =
			monthCogsPence +
			monthPayrollPence +
			monthRentPence +
			monthUtilitiesPence +
			monthHmrcPence +
			monthFeesPence;
		const closingPence = runningBalancePence + monthRevPence - monthOutflowsPence - dirDrawPence;

		baseMonths.push({
			month: ym,
			seasonalityIdx,
			openingBalance: penceToPounds(runningBalancePence),
			projectedRevenue: penceToPounds(monthRevPence),
			cogsAndPackaging: penceToPounds(monthCogsPence),
			payroll: penceToPounds(monthPayrollPence),
			rent: penceToPounds(monthRentPence),
			utilitiesAndWaste: penceToPounds(monthUtilitiesPence),
			hmrcAndVat: penceToPounds(monthHmrcPence),
			feesAndOpEx: penceToPounds(monthFeesPence),
			directorTakeHome: penceToPounds(dirDrawPence),
			hmrcPayeBaseline: penceToPounds(recBucketsPence.hmrc),
			recurringBillsTotal: penceToPounds(monthRecurringTotalPence),
			variableOpExBaseline: penceToPounds(
				isCurrentMonth
					? (currentMonthStitch?.proratedVariableOpExPence ?? 0)
					: residualVariableMonthlyOpExPence
			),
			...(isCurrentMonth ? { isStitchedCurrentMonth: true } : {})
		});

		runningBalancePence = closingPence;
	}

	const futureMonthsCount = Math.max(1, forecastMonthsList.length - 1);
	const activeDebtMonthlyPence = input.debts
		.filter((d) => d.includeInForecast)
		.reduce((sum, d) => sum + nonNegInt(d.monthlyPaymentPence), 0);

	const derivedQuarterlyRentPence =
		horizonRentMonthCount > 0
			? Math.round(horizonRentTotalPence / horizonRentMonthCount)
			: nonNegInt(assumptions.fallbackQuarterlyRentPence);

	const derivedUtilitiesMonthlyPence = Math.round(horizonUtilitiesTotalPence / futureMonthsCount);
	const derivedPayeMonthlyPence =
		horizonPayeMonths > 0 ? Math.round(horizonPayeTotalPence / futureMonthsCount) : 0;

	const derivedLevers: ForecastLevers = {
		salesGrowthPct: 0,
		cogsPct: derivedCogsPct,
		payrollBasis: 'ttm',
		payrollDeltaPct: 0,
		quarterlyRent: penceToPounds(derivedQuarterlyRentPence),
		electricityMonthly: penceToPounds(derivedUtilitiesMonthlyPence),
		utilitiesOtherMonthly: 0,
		includeNest: false,
		nestMonthly: 0,
		directorDrawMonthly: penceToPounds(nonNegInt(assumptions.directorDrawMonthlyPence)),
		includeDirectorErNi: false,
		directorErNiMonthly: 0,
		hmrcPayeMonthly: penceToPounds(derivedPayeMonthlyPence),
		includeDebtService: activeDebtMonthlyPence > 0,
		debtServiceMonthly: penceToPounds(activeDebtMonthlyPence),
		...(activeRentMonths.length > 0
			? { rentMonths: [...new Set(activeRentMonths)] }
			: assumptions.fallbackRentMonths.length > 0
				? { rentMonths: [...assumptions.fallbackRentMonths] }
				: {}),
		baseHmrcPayeMonthly: penceToPounds(derivedPayeMonthlyPence)
	};

	return {
		asOfDate,
		detection,
		trailingMonthCount: trailingCount,
		trailingAvgMonthlyRevenuePence: avgMonthlyRevPence,
		trailingAvgMonthlyOpExPence: avgMonthlyOpExPence,
		trailingAvgRecurringMonthlyPence: avgRecurringMonthlyPence,
		residualVariableMonthlyOpExPence,
		derivedCogsPct,
		derivedLevers,
		baseMonths,
		currentMonthStitch,
		coldStartFallbackUsed,
		caveats
	};
}

// ============================================================================
// Integer-Pence Projection & Scenario Kernel
// ============================================================================

/**
 * Projects a 12-month cash-flow table from `baseMonths`, `levers`, and cell `overrides`.
 *
 * Guarantees:
 * - Pure integer-pence arithmetic: `sum(netCashMovement) === closing(last) - opening(first)`.
 * - Zero `NaN`, `Infinity`, or `-0` under any extreme/invalid numeric input.
 * - Revenue is clamped at `>= £0.00` (so `-100%` or `-200%` growth yields £0, never negative revenue).
 * - Fixed obligations (`rent`, `debtService`, fixed `hmrcPayeMonthly`, `directorDraw`,
 *   `utilities`) NEVER shrink automatically when revenue drops.
 * - Growth multipliers apply flat relative to each base month (never unintentionally compounded).
 */
export function computeForecastProjection(
	baseMonths: readonly ForecastBaseMonth[],
	levers: ForecastLevers,
	overrides: Readonly<Record<string, number>> = {}
): ForecastProjectedRow[] {
	if (baseMonths.length === 0) return [];

	const rows: ForecastProjectedRow[] = [];
	let runningBalancePence = poundsToPence(baseMonths[0]?.openingBalance ?? 0);

	// Derive rent month schedule from data (`base.rent > 0`) rather than hardcoded magic months
	const dataRentMonths = new Set<string>();
	for (const m of baseMonths) {
		if (safeFinite(m.rent, 0) > 0) {
			dataRentMonths.add(m.month.slice(5, 7));
		}
	}
	const explicitRentMonths =
		levers.rentMonths && levers.rentMonths.length > 0 ? new Set(levers.rentMonths) : null;

	// Derive baseline HMRC PAYE from explicit lever or data-driven minimum across base months
	const minBaseHmrcPence = baseMonths.reduce(
		(min, m) => Math.min(min, nonNegInt(poundsToPence(m.hmrcAndVat))),
		Number.POSITIVE_INFINITY
	);
	const fallbackBasePayePence =
		Number.isFinite(minBaseHmrcPence) && minBaseHmrcPence > 0 ? minBaseHmrcPence : 0;
	const referencePayePence =
		levers.baseHmrcPayeMonthly !== undefined
			? nonNegInt(poundsToPence(levers.baseHmrcPayeMonthly))
			: fallbackBasePayePence;

	const safeSalesGrowthPct = safeFinite(levers.salesGrowthPct, 0);
	const revenueMultiplier = Math.max(0, 1 + safeSalesGrowthPct / 100);
	const safeCogsPct = clampPct(levers.cogsPct, 0, 100);
	const rosterFactor = levers.payrollBasis === 'roster' ? 0.92 : 1.0;
	const payrollMultiplier = Math.max(0, 1 + safeFinite(levers.payrollDeltaPct, 0) / 100);
	const nestAddPence = levers.includeNest ? nonNegInt(poundsToPence(levers.nestMonthly)) : 0;
	const dirErNiAddPence = levers.includeDirectorErNi
		? nonNegInt(poundsToPence(levers.directorErNiMonthly))
		: 0;
	const quarterlyRentPence = nonNegInt(poundsToPence(levers.quarterlyRent));
	const electricityPence = nonNegInt(poundsToPence(levers.electricityMonthly));
	const utilitiesOtherPence = nonNegInt(poundsToPence(levers.utilitiesOtherMonthly));
	const hmrcPayePence = nonNegInt(poundsToPence(levers.hmrcPayeMonthly));
	const debtServicePence = levers.includeDebtService
		? nonNegInt(poundsToPence(levers.debtServiceMonthly))
		: 0;
	const directorDrawPence = nonNegInt(poundsToPence(levers.directorDrawMonthly));

	const getOverridePence = (key: string): number | null => {
		const raw = overrides[key];
		if (raw === undefined || !Number.isFinite(raw)) return null;
		return poundsToPence(raw);
	};

	for (const base of baseMonths) {
		const mm = base.month.slice(5, 7);
		const openingBalancePence = runningBalancePence;

		const baseRevPence = nonNegInt(poundsToPence(base.projectedRevenue));
		const defaultRevPence = Math.max(0, Math.round(baseRevPence * revenueMultiplier));
		const revenuePence = Math.max(0, getOverridePence(`${base.month}|revenue`) ?? defaultRevPence);

		const defaultCogsPence = Math.max(0, Math.round((revenuePence * safeCogsPct) / 100));
		const cogsPence = Math.max(0, getOverridePence(`${base.month}|cogs`) ?? defaultCogsPence);

		const basePayrollPence = nonNegInt(poundsToPence(base.payroll));
		const defaultPayrollPence = Math.max(
			0,
			Math.round(basePayrollPence * rosterFactor * payrollMultiplier) +
				nestAddPence +
				dirErNiAddPence
		);
		const payrollPence = Math.max(
			0,
			getOverridePence(`${base.month}|payroll`) ?? defaultPayrollPence
		);

		// Rent: fixed obligation — uses data-driven rent schedule (or explicit `rentMonths` override)
		// Never shrinks automatically with revenue drops.
		const hasDataRentPattern = dataRentMonths.size > 0;
		const isRentMonth = explicitRentMonths
			? explicitRentMonths.has(mm)
			: hasDataRentPattern
				? dataRentMonths.has(mm)
				: false;
		const defaultRentPence = isRentMonth
			? quarterlyRentPence > 0
				? quarterlyRentPence
				: nonNegInt(poundsToPence(base.rent))
			: 0;
		const rentPence = Math.max(0, getOverridePence(`${base.month}|rent`) ?? defaultRentPence);

		// Utilities: fixed/semi-fixed — defaults to base month when lever is unset (0)
		const baseUtilPence = nonNegInt(poundsToPence(base.utilitiesAndWaste));
		const leverUtilSumPence = electricityPence + utilitiesOtherPence;
		const defaultUtilitiesPence = leverUtilSumPence > 0 ? leverUtilSumPence : baseUtilPence;
		const utilitiesPence = Math.max(
			0,
			getOverridePence(`${base.month}|utilities`) ?? defaultUtilitiesPence
		);

		// HMRC PAYE (fixed statutory) + variable VAT portion (clamped >= 0 separately so revenue drops
		// NEVER erode fixed PAYE liabilities!)
		const baseHmrcPence = nonNegInt(poundsToPence(base.hmrcAndVat));
		const monthBasePayePence =
			base.hmrcPayeBaseline !== undefined
				? nonNegInt(poundsToPence(base.hmrcPayeBaseline))
				: Math.min(baseHmrcPence, referencePayePence);
		const baseVatPortionPence = Math.max(0, baseHmrcPence - monthBasePayePence);
		const revDeltaPence = revenuePence - baseRevPence;
		const adjustedVatPortionPence = Math.max(
			0,
			baseVatPortionPence + Math.round(revDeltaPence * 0.1)
		);
		const fixedPayePence = hmrcPayePence > 0 ? hmrcPayePence : monthBasePayePence;
		const defaultHmrcPence = Math.max(0, fixedPayePence + adjustedVatPortionPence);
		const hmrcPence = Math.max(0, getOverridePence(`${base.month}|hmrcAndVat`) ?? defaultHmrcPence);

		// Fees & OpEx: 65% fixed core + 35% revenue-linked card/platform fees
		const baseFeesPence = nonNegInt(poundsToPence(base.feesAndOpEx));
		const revRatio = baseRevPence > 0 ? revenuePence / baseRevPence : 1;
		const defaultFeesPence = Math.max(
			0,
			Math.round(baseFeesPence * (0.65 + 0.35 * Math.max(0, revRatio)))
		);
		const feesPence = Math.max(
			0,
			getOverridePence(`${base.month}|feesAndOpEx`) ?? defaultFeesPence
		);

		// Debt service: strictly fixed obligation — never shrinks with revenue drops
		const debtPence = Math.max(
			0,
			getOverridePence(`${base.month}|debtService`) ?? debtServicePence
		);

		const totalOutflowsPence =
			cogsPence + payrollPence + rentPence + utilitiesPence + hmrcPence + feesPence + debtPence;
		const operatingCashProfitPence = revenuePence - totalOutflowsPence;

		const dirDrawPence = Math.max(
			0,
			getOverridePence(`${base.month}|directorDraw`) ?? directorDrawPence
		);
		const netCashMovementPence = operatingCashProfitPence - dirDrawPence;
		const closingBalancePence = openingBalancePence + netCashMovementPence;

		rows.push({
			month: base.month,
			seasonalityIdx: safeFinite(base.seasonalityIdx, 1),
			openingBalance: penceToPounds(openingBalancePence),
			revenue: penceToPounds(revenuePence),
			cogs: penceToPounds(cogsPence),
			payroll: penceToPounds(payrollPence),
			rent: penceToPounds(rentPence),
			utilities: penceToPounds(utilitiesPence),
			hmrcAndVat: penceToPounds(hmrcPence),
			feesAndOpEx: penceToPounds(feesPence),
			debtService: penceToPounds(debtPence),
			totalOutflows: penceToPounds(totalOutflowsPence),
			operatingCashProfit: penceToPounds(operatingCashProfitPence),
			directorDraw: penceToPounds(dirDrawPence),
			netCashMovement: penceToPounds(netCashMovementPence),
			closingBalance: penceToPounds(closingBalancePence),
			...(base.isStitchedCurrentMonth ? { isStitchedCurrentMonth: true } : {})
		});

		runningBalancePence = closingBalancePence;
	}

	return rows;
}

// ============================================================================
// Hypothetical Scenario Presets (7 Canonical Scenarios)
// ============================================================================

export type HypotheticalPresetId =
	'base' | 'control' | 'rota10' | 'breakeven' | 'full_fix' | 'full_stress' | 'old_pricing';

export interface HypotheticalLevers {
	revenueDeltaPct: number;
	pricingDeltaPct: number;
	foodGpPct: number;
	labourDeltaPct: number;
	quarterlyRent: number;
	utilitiesMonthly: number;
	debtMonthly: number;
	directorDrawMonthly: number;
}

export interface HypotheticalPreset {
	id: HypotheticalPresetId;
	name: string;
	tagline: string;
	color: string;
	levers: HypotheticalLevers;
}

export const HYPOTHETICAL_PRESETS: readonly HypotheticalPreset[] = [
	{
		id: 'base',
		name: 'Base (New Menu)',
		tagline: 'Current 12-month forecast run-rate',
		color: '#23372F',
		levers: {
			revenueDeltaPct: 0,
			pricingDeltaPct: 0,
			foodGpPct: 73.5,
			labourDeltaPct: 0,
			quarterlyRent: 0,
			utilitiesMonthly: 0,
			debtMonthly: 0,
			directorDrawMonthly: 0
		}
	},
	{
		id: 'control',
		name: 'Tight Cost Control',
		tagline: 'Target 76% Food GP + 5% rota discipline',
		color: '#2E6F56',
		levers: {
			revenueDeltaPct: 2,
			pricingDeltaPct: 0,
			foodGpPct: 76.0,
			labourDeltaPct: -5,
			quarterlyRent: 0,
			utilitiesMonthly: 0,
			debtMonthly: 0,
			directorDrawMonthly: 0
		}
	},
	{
		id: 'rota10',
		name: 'Rota −10% Trim',
		tagline: 'Trim unproductive shoulder-hour shifts by 10%',
		color: '#4A9477',
		levers: {
			revenueDeltaPct: 0,
			pricingDeltaPct: 0,
			foodGpPct: 74.0,
			labourDeltaPct: -10,
			quarterlyRent: 0,
			utilitiesMonthly: 0,
			debtMonthly: 0,
			directorDrawMonthly: 0
		}
	},
	{
		id: 'breakeven',
		name: 'Cash Breakeven',
		tagline: 'Minimum uplift + rota control to keep cash flat',
		color: '#225E8A',
		levers: {
			revenueDeltaPct: 6,
			pricingDeltaPct: 3,
			foodGpPct: 75.5,
			labourDeltaPct: -7,
			quarterlyRent: 0,
			utilitiesMonthly: 0,
			debtMonthly: 0,
			directorDrawMonthly: 0
		}
	},
	{
		id: 'full_fix',
		name: 'Full Turnaround',
		tagline: '+8% covers, +4% menu repricing, 77% GP, −10% rota',
		color: '#147852',
		levers: {
			revenueDeltaPct: 8,
			pricingDeltaPct: 4,
			foodGpPct: 77.0,
			labourDeltaPct: -10,
			quarterlyRent: 0,
			utilitiesMonthly: 0,
			debtMonthly: 800,
			directorDrawMonthly: 0
		}
	},
	{
		id: 'full_stress',
		name: 'Full Stress Test',
		tagline: '−10% footfall, 69% GP, +5% wage inflation, debt active',
		color: '#C0322B',
		levers: {
			revenueDeltaPct: -10,
			pricingDeltaPct: 0,
			foodGpPct: 69.0,
			labourDeltaPct: 5,
			quarterlyRent: 0,
			utilitiesMonthly: 0,
			debtMonthly: 1200,
			directorDrawMonthly: 0
		}
	},
	{
		id: 'old_pricing',
		name: 'Old Menu Pricing',
		tagline: 'What-if comparison if 2025 pricing had not been increased (−6%)',
		color: '#B86E08',
		levers: {
			revenueDeltaPct: 0,
			pricingDeltaPct: -6,
			foodGpPct: 71.0,
			labourDeltaPct: 0,
			quarterlyRent: 0,
			utilitiesMonthly: 0,
			debtMonthly: 0,
			directorDrawMonthly: 0
		}
	}
];

export interface OpeningBalanceResolutionInput {
	readonly statements: readonly { readonly newBalancePence: number }[];
	readonly transactions: readonly {
		readonly balancePence: number;
		readonly paidInPence: number;
		readonly withdrawnPence: number;
	}[];
	readonly baseMonths: readonly ForecastBaseMonth[];
}

/**
 * Resolves opening cash balance in strict priority order:
 * 1. Latest bank statement closing balance (`newBalancePence`)
 * 2. Latest bank transaction running balance (`balancePence`) if any row carries a non-zero balance,
 *    otherwise cumulative net movement (`sum(paidInPence - withdrawnPence)`)
 * 3. First `baseMonths[0].openingBalance`
 * 4. `0`
 */
export function resolveOpeningBalancePence(input: OpeningBalanceResolutionInput): number {
	const lastStatement = input.statements.at(-1);
	if (lastStatement && Number.isFinite(lastStatement.newBalancePence)) {
		return Math.trunc(lastStatement.newBalancePence);
	}

	if (input.transactions.length > 0) {
		const hasAnyNonZeroBalance = input.transactions.some(
			(tx) => Number.isFinite(tx.balancePence) && tx.balancePence !== 0
		);
		if (hasAnyNonZeroBalance) {
			const lastTxn = input.transactions.at(-1);
			if (lastTxn && Number.isFinite(lastTxn.balancePence)) {
				return Math.trunc(lastTxn.balancePence);
			}
		}
		return input.transactions.reduce(
			(sum, tx) =>
				sum +
				Math.trunc(safeFinite(tx.paidInPence, 0)) -
				Math.trunc(safeFinite(tx.withdrawnPence, 0)),
			0
		);
	}

	const firstMonth = input.baseMonths[0];
	if (firstMonth && Number.isFinite(firstMonth.openingBalance)) {
		return poundsToPence(firstMonth.openingBalance);
	}

	return 0;
}

/**
 * Derives realistic baseline levers strictly from `baseMonths` (either persisted
 * `forecast_months` or data-driven history), avoiding `£0` leaks when
 * `organisation_settings.default_forecast_levers` is empty or partial.
 */
export function deriveLeversFromBaseMonths(
	baseMonths: readonly ForecastBaseMonth[],
	activeDebtMonthly = 0
): ForecastLevers {
	if (baseMonths.length === 0) {
		return {
			...DEFAULT_FORECAST_LEVERS,
			debtServiceMonthly: Math.max(0, safeFinite(activeDebtMonthly, 0))
		};
	}

	const count = baseMonths.length;
	const totalRevPence = baseMonths.reduce(
		(s, m) => s + nonNegInt(poundsToPence(m.projectedRevenue)),
		0
	);
	const totalCogsPence = baseMonths.reduce(
		(s, m) => s + nonNegInt(poundsToPence(m.cogsAndPackaging)),
		0
	);
	const cogsPct =
		totalRevPence > 0
			? Math.round((totalCogsPence / totalRevPence) * 1000) / 10
			: DEFAULT_FORECAST_LEVERS.cogsPct;

	const rentMonths: string[] = [];
	let rentSumPence = 0;
	for (const m of baseMonths) {
		const rPence = nonNegInt(poundsToPence(m.rent));
		if (rPence > 0) {
			rentSumPence += rPence;
			rentMonths.push(m.month.slice(5, 7));
		}
	}
	const uniqueRentMonths = [...new Set(rentMonths)];
	const quarterlyRentPence =
		rentMonths.length > 0 ? Math.round(rentSumPence / rentMonths.length) : 0;

	const totalUtilitiesPence = baseMonths.reduce(
		(s, m) => s + nonNegInt(poundsToPence(m.utilitiesAndWaste)),
		0
	);
	const avgUtilitiesPence = Math.round(totalUtilitiesPence / count);
	const electricityPence = Math.round(avgUtilitiesPence * 0.85);
	const utilitiesOtherPence = avgUtilitiesPence - electricityPence;

	const minHmrcPence = baseMonths.reduce(
		(min, m) => Math.min(min, nonNegInt(poundsToPence(m.hmrcAndVat))),
		Number.POSITIVE_INFINITY
	);
	const basePayePence =
		baseMonths[0]?.hmrcPayeBaseline !== undefined
			? nonNegInt(poundsToPence(baseMonths[0].hmrcPayeBaseline))
			: Number.isFinite(minHmrcPence) && minHmrcPence > 0
				? minHmrcPence
				: 0;

	const totalDrawPence = baseMonths.reduce(
		(s, m) => s + nonNegInt(poundsToPence(m.directorTakeHome)),
		0
	);
	const avgDrawPence = Math.round(totalDrawPence / count);
	const safeDebt = Math.max(0, safeFinite(activeDebtMonthly, 0));

	return {
		...DEFAULT_FORECAST_LEVERS,
		cogsPct: clampPct(cogsPct, 0, 100),
		quarterlyRent: penceToPounds(quarterlyRentPence),
		electricityMonthly: penceToPounds(electricityPence),
		utilitiesOtherMonthly: penceToPounds(utilitiesOtherPence),
		directorDrawMonthly: penceToPounds(avgDrawPence),
		hmrcPayeMonthly: penceToPounds(basePayePence),
		baseHmrcPayeMonthly: penceToPounds(basePayePence),
		debtServiceMonthly: safeDebt,
		...(uniqueRentMonths.length > 0 ? { rentMonths: uniqueRentMonths } : {})
	};
}

export interface EffectiveLeversInput {
	readonly baseMonths: readonly ForecastBaseMonth[];
	readonly derivedFromHistory?: Partial<ForecastLevers> | null;
	readonly orgDefaults?: Partial<ForecastLevers> | null;
	readonly activeDebtMonthly?: number;
}

/**
 * Merges lever layers safely so empty or partial `organisation_settings.default_forecast_levers`
 * never clobber real baselines derived from `baseMonths` or bank history.
 */
export function resolveEffectiveForecastLevers(input: EffectiveLeversInput): ForecastLevers {
	const fromBase = deriveLeversFromBaseMonths(input.baseMonths, input.activeDebtMonthly ?? 0);
	const result: ForecastLevers = { ...fromBase };

	const applyPartial = (
		partial: Partial<ForecastLevers> | null | undefined,
		skipZeroMonetary: boolean
	) => {
		if (!partial) return;
		const numericKeys = [
			'salesGrowthPct',
			'cogsPct',
			'payrollDeltaPct',
			'quarterlyRent',
			'electricityMonthly',
			'utilitiesOtherMonthly',
			'nestMonthly',
			'directorDrawMonthly',
			'directorErNiMonthly',
			'hmrcPayeMonthly',
			'debtServiceMonthly',
			'baseHmrcPayeMonthly'
		] as const;
		const zeroSensitiveKeys = new Set<string>([
			'quarterlyRent',
			'electricityMonthly',
			'utilitiesOtherMonthly',
			'directorDrawMonthly',
			'hmrcPayeMonthly',
			'baseHmrcPayeMonthly'
		]);

		for (const key of numericKeys) {
			const val = partial[key];
			if (typeof val !== 'number' || !Number.isFinite(val)) continue;
			if (skipZeroMonetary && zeroSensitiveKeys.has(key) && val === 0 && (result[key] ?? 0) > 0) {
				continue;
			}
			if (key === 'baseHmrcPayeMonthly') {
				result.baseHmrcPayeMonthly = val;
			} else {
				result[key] = val;
			}
		}

		if (partial.payrollBasis === 'roster' || partial.payrollBasis === 'ttm') {
			result.payrollBasis = partial.payrollBasis;
		}
		if (typeof partial.includeNest === 'boolean') result.includeNest = partial.includeNest;
		if (typeof partial.includeDirectorErNi === 'boolean') {
			result.includeDirectorErNi = partial.includeDirectorErNi;
		}
		if (typeof partial.includeDebtService === 'boolean') {
			result.includeDebtService = partial.includeDebtService;
		}
		if (Array.isArray(partial.rentMonths) && partial.rentMonths.length > 0) {
			result.rentMonths = [...partial.rentMonths];
		}
	};

	applyPartial(input.derivedFromHistory, true);
	applyPartial(input.orgDefaults, false);

	const activeDebt = Math.max(0, safeFinite(input.activeDebtMonthly, 0));
	if (activeDebt > 0) {
		result.debtServiceMonthly = activeDebt;
	}

	return result;
}

/**
 * Hydrates all 7 canonical `HYPOTHETICAL_PRESETS` with live/stored baselines
 * derived from `baseMonths` so preset inputs never render `£0` when real data exists.
 */
export function hydrateHypotheticalPresets(
	baseMonths: readonly ForecastBaseMonth[],
	activeDebtMonthly = 0
): HypotheticalPreset[] {
	const baseline = deriveLeversFromBaseMonths(baseMonths, activeDebtMonthly);
	const baseUtilities = penceToPounds(
		poundsToPence(baseline.electricityMonthly) + poundsToPence(baseline.utilitiesOtherMonthly)
	);

	return HYPOTHETICAL_PRESETS.map((preset) => ({
		...preset,
		levers: {
			...preset.levers,
			quarterlyRent:
				preset.levers.quarterlyRent > 0 ? preset.levers.quarterlyRent : baseline.quarterlyRent,
			utilitiesMonthly:
				preset.levers.utilitiesMonthly > 0 ? preset.levers.utilitiesMonthly : baseUtilities,
			directorDrawMonthly:
				preset.levers.directorDrawMonthly > 0
					? preset.levers.directorDrawMonthly
					: baseline.directorDrawMonthly
		}
	}));
}

export function projectHypothetical(
	baseMonths: readonly ForecastBaseMonth[],
	h: HypotheticalLevers
): ForecastProjectedRow[] {
	const revFactor = Math.max(0, 1 + safeFinite(h.revenueDeltaPct, 0) / 100);
	const priceFactor = Math.max(0, 1 + safeFinite(h.pricingDeltaPct, 0) / 100);
	const effectiveSalesGrowth = Math.round((revFactor * priceFactor - 1) * 10000) / 100;
	const cogsPct = clampPct(100 - safeFinite(h.foodGpPct, 73.5), 10, 55);

	// Derive director draw default from baseMonths when lever is 0
	const baseDraw = baseMonths[0]?.directorTakeHome ?? 0;
	const effectiveDraw =
		safeFinite(h.directorDrawMonthly, 0) > 0 ? safeFinite(h.directorDrawMonthly, 0) : baseDraw;

	const levers: ForecastLevers = {
		salesGrowthPct: effectiveSalesGrowth,
		cogsPct,
		payrollBasis: 'ttm',
		payrollDeltaPct: safeFinite(h.labourDeltaPct, 0),
		quarterlyRent: Math.max(0, safeFinite(h.quarterlyRent, 0)),
		electricityMonthly: Math.max(
			0,
			Math.round(safeFinite(h.utilitiesMonthly, 0) * 0.85 * 100) / 100
		),
		utilitiesOtherMonthly: Math.max(
			0,
			Math.round(safeFinite(h.utilitiesMonthly, 0) * 0.15 * 100) / 100
		),
		includeNest: false,
		nestMonthly: 0,
		directorDrawMonthly: Math.max(0, effectiveDraw),
		includeDirectorErNi: false,
		directorErNiMonthly: 0,
		hmrcPayeMonthly: 0,
		includeDebtService: safeFinite(h.debtMonthly, 0) > 0,
		debtServiceMonthly: Math.max(0, safeFinite(h.debtMonthly, 0))
	};
	return computeForecastProjection(baseMonths, levers);
}
