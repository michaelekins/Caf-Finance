/**
 * Pure, deterministic recurring payment detection, merchant normalization,
 * bounce/reversal filtering, cadence-aware staleness, and `ft_recurring_bill_rules`
 * override precedence engine.
 *
 * Financial & date invariants:
 * - Integer-pence arithmetic everywhere (zero floating-point drift).
 * - Pure `YYYY-MM-DD` calendar math via `./calendar-date` (zero `new Date()`,
 *   zero `Date.now()`, immune to UK BST/GMT transitions).
 * - Side-effect-free and idempotent: identical inputs always produce identical outputs.
 */

import {
	addDays,
	addMonthsClamped,
	diffDays,
	diffMonths,
	formatIsoDate,
	getMonthRange,
	isValidIsoDate,
	parseIsoDate,
	parseYearMonth
} from './calendar-date';

export type RecurringCadence =
	'weekly' | 'fortnightly' | 'four_weekly' | 'monthly' | 'quarterly' | 'annual';

export type RecurringRuleStatus = 'active' | 'ignored' | 'lapsed';

export type RecurringBillSource = 'rule_override' | 'rule_only' | 'inferred';

export interface RecurringBillRule {
	readonly id?: string;
	readonly merchantKey: string;
	readonly displayName: string;
	readonly status: RecurringRuleStatus;
	readonly cadence: RecurringCadence | null;
	readonly amountPence: number | null;
	readonly dueDay: number | null;
	readonly anchorDate: string | null;
	readonly category: string | null;
	readonly flowType: string;
	readonly isFixed: boolean;
	readonly notes: string;
}

export interface BankTxnForRecurring {
	readonly id: string;
	readonly txnDate: string; // YYYY-MM-DD
	readonly description: string;
	readonly paidInPence: number;
	readonly withdrawnPence: number;
	readonly flowType: string;
	readonly category: string;
	readonly subcat?: string;
	readonly supplier?: string;
	readonly costBehavior?: string;
}

export interface DetectedRecurringBill {
	readonly merchantKey: string;
	readonly baseMerchantKey: string;
	readonly displayName: string;
	readonly status: 'active' | 'lapsed';
	readonly source: RecurringBillSource;
	readonly cadence: RecurringCadence;
	readonly amountPence: number;
	readonly dueDay: number;
	readonly anchorDate: string;
	readonly lastPaidDate: string | null;
	readonly occurrenceCount: number;
	readonly category: string;
	readonly flowType: string;
	readonly isFixed: boolean;
	readonly stepChangeDetected: boolean;
	readonly hasManualOverride: boolean;
	readonly ruleId: string | null;
	readonly matchingTxnIds: readonly string[];
}

export interface RecurringDetectionResult {
	readonly activeBills: readonly DetectedRecurringBill[];
	readonly lapsedBills: readonly DetectedRecurringBill[];
	readonly ignoredKeys: ReadonlySet<string>;
	readonly recurringTxnIds: ReadonlySet<string>;
	readonly bouncedTxnIds: ReadonlySet<string>;
}

// ============================================================================
// Constants
// ============================================================================

const STALENESS_CUTOFF_DAYS: Readonly<Record<RecurringCadence, number>> = {
	weekly: 18,
	fortnightly: 32,
	four_weekly: 60,
	monthly: 65,
	quarterly: 190,
	annual: 430
};

const SETTLEMENT_DRIFT_DAYS = 4;
const BOUNCE_WINDOW_DAYS = 7;

const REVERSAL_KEYWORD_RE =
	/\b(UNPAID|RETURNED|BOUNCED|REVERSAL|REVERSED|INDEMNITY|CHARGEBACK|REFUND|DDR\s+RTN|DD\s+RTN)\b/i;

const NON_OPERATING_FLOW_RE = /non[-_\s]?operating|transfer/i;
const ALWAYS_NON_OP_DESC_RE =
	/\b(INTERNAL\s+TRANSFER|INTERNAL\s+TFR|TRANSFER\s+TO\s+SAVINGS|TRANSFER\s+FROM\s+SAVINGS|SAVINGS\s+ACCOUNT|OWN\s+ACCOUNT\s+TFR|DIRECTOR\s+DRAW(?:ING)?S?|DIRECTOR\s+LOAN|SHAREHOLDER\s+LOAN)\b/i;
const OUTFLOW_CARD_SETTLEMENT_RE =
	/\b(CREDIT\s+CARD\s+PAYMENT|CARD\s+SETTLEMENT|CHARGE\s+CARD|AMEX|BARCLAYCARD|CAPITAL\s+ON\s+TAP)\b/i;
const INFLOW_CREDIT_CARD_REVERSAL_RE =
	/\bCREDIT\s+CARD\s+(?:PAYMENT\s+)?REFUND\b|\bCREDIT\s+CARD\s+PAYMENT\b/i;

// Leading / standalone UK bank noise tokens stripped safely without removing tax/lease discriminators
const BANK_NOISE_PREFIX_RE =
	/^(?:(?:DIRECT\s+DEBIT|STANDING\s+ORDER|CARD\s+PAYMENT\s+TO|FASTER\s+PAYMENT|ONLINE\s+BANKING|BILL\s+PAYMENT|BANK\s+GIRO\s+CREDIT)\s+)+/i;

const BANK_NOISE_TOKEN_SET = new Set([
	'DD',
	'DDR',
	'SO',
	'STO',
	'BGC',
	'FP',
	'FPO',
	'FPI',
	'TFR',
	'TRF',
	'BACS',
	'CHAPS',
	'DEB',
	'VIS',
	'POS',
	'ONL',
	'C',
	'BP',
	'TO',
	'FROM',
	'LTD',
	'LIMITED',
	'PLC',
	'INC',
	'UK',
	'CO',
	'THE',
	'REF',
	'AUTH',
	'INV',
	'INVOICE',
	'CARD',
	'CD',
	'NO',
	'PAY',
	'PAYMENT'
]);

const DISCRIMINATOR_TOKENS = new Set([
	'PAYE',
	'VAT',
	'CORP',
	'TAX',
	'CT',
	'NI',
	'CIS',
	'NEST',
	'PENSION',
	'RATES',
	'WATER',
	'GAS',
	'ELECTRIC',
	'ELECTRICITY',
	'ENERGY',
	'RENT',
	'LEASE',
	'EQUIP',
	'EQUIPMENT',
	'PDQ',
	'HMRC'
]);

// ============================================================================
// Pure Helper Utilities
// ============================================================================

function medianInt(values: readonly number[]): number {
	if (values.length === 0) return 0;
	const sorted = [...values].sort((a, b) => a - b);
	const mid = Math.floor(sorted.length / 2);
	if (sorted.length % 2 === 1) {
		return Math.trunc(sorted[mid] ?? 0);
	}
	const lo = sorted[mid - 1] ?? 0;
	const hi = sorted[mid] ?? 0;
	return Math.round((lo + hi) / 2);
}

function getBaseMerchantKey(key: string): string {
	const hashIdx = key.indexOf('#');
	return hashIdx >= 0 ? key.slice(0, hashIdx) : key;
}

function toDisplayName(raw: string, fallbackKey: string): string {
	const cleaned = raw
		.replace(/\s+/g, ' ')
		.replace(BANK_NOISE_PREFIX_RE, '')
		.replace(/\*{2,}\d{3,4}/g, '')
		.replace(/\b\d{1,2}[/-]\d{1,2}[/-]\d{2,4}\b/g, '')
		.replace(/\b\d{4}-\d{2}-\d{2}\b/g, '')
		.replace(/\b(?:REF|AUTH|INV)[:\s#-]*[A-Z0-9-]{3,}\b/gi, '')
		.replace(/\b\d{5,}\b/g, '')
		.trim();
	if (cleaned.length >= 2) return cleaned;
	return fallbackKey.replace(/#/g, ' ').replace(/\s+/g, ' ').trim();
}

// ============================================================================
// Merchant Normalization & Non-Operating Hygiene
// ============================================================================

/**
 * Normalizes a bank statement description (and optional supplier label) into a
 * stable merchant bucket key. Strips volatile UK bank prefixes, trailing dates,
 * card last-4 digits, and auth/ref numbers while preserving critical UK
 * hospitality discriminators (e.g. `HMRC PAYE`, `HMRC VAT`, `HMRC CORP TAX`).
 */
export function normalizeMerchantKey(description: string, supplier?: string): string {
	const rawInput = (description || supplier || '').toUpperCase();
	if (!rawInput.trim()) return 'UNKNOWN';

	let text = rawInput
		.replace(/[\u2010-\u2015]/g, '-')
		.replace(BANK_NOISE_PREFIX_RE, ' ')
		// Strip ISO & UK numeric dates
		.replace(/\b\d{4}-\d{2}-\d{2}\b/g, ' ')
		.replace(/\b\d{1,2}[/-]\d{1,2}[/-]\d{2,4}\b/g, ' ')
		// Strip compact bank dates like 15JAN26 or 03FEB2026
		.replace(/\b\d{2}(?:JAN|FEB|MAR|APR|MAY|JUN|JUL|AUG|SEP|OCT|NOV|DEC)\d{2,4}\b/g, ' ')
		// Strip masked card / last-4 suffixes
		.replace(/\*{2,}\d{3,4}/g, ' ')
		.replace(/\b(?:CARD|CD)\s*(?:ENDING\s*)?\d{4}\b/g, ' ')
		// Strip explicit ref / auth / invoice segments
		.replace(/\b(?:REF|AUTH|INV|INVOICE)[:\s#/-]*[A-Z0-9-]*\d[A-Z0-9-]*\b/g, ' ')
		// Normalize HMRC compound tax labels before tokenizing
		.replace(/\bCORPORATION\s+TAX\b/g, 'CORP TAX')
		.replace(/\bHMRC\s*-\s*/g, 'HMRC ')
		.replace(/[^A-Z0-9\s]/g, ' ');

	// Collapse HMRC alias variants without losing tax head
	text = text.replace(/\bHM\s+REVENUE\s+(?:AND\s+)?CUSTOMS\b/g, 'HMRC');

	const rawTokens = text.split(/\s+/).filter(Boolean);
	const kept: string[] = [];

	for (const tok of rawTokens) {
		if (DISCRIMINATOR_TOKENS.has(tok)) {
			kept.push(tok);
			continue;
		}
		if (BANK_NOISE_TOKEN_SET.has(tok)) continue;
		// Strip pure long numeric references (4+ digits)
		if (/^\d{4,}$/.test(tok)) continue;
		// Strip pure short trailing numeric codes (<=3 digits)
		if (/^\d{1,3}$/.test(tok)) continue;
		// Strip alphanumeric payment references containing >=4 digits or HMRC-style refs (e.g. 123PE00123456)
		const digitCount = (tok.match(/\d/g) ?? []).length;
		if (digitCount >= 4) continue;
		if (/^[A-Z]{0,3}\d{2,}[A-Z0-9]*$/.test(tok) && tok.length >= 6) continue;
		kept.push(tok);
	}

	const finalKey = kept.join(' ').trim();
	if (finalKey) return finalKey;

	const fallback = (supplier ?? '')
		.toUpperCase()
		.replace(/[^A-Z0-9\s]/g, ' ')
		.replace(/\s+/g, ' ')
		.trim();
	return fallback || 'UNKNOWN';
}

/**
 * Returns true if the transaction represents an internal transfer, savings
 * sweep, credit-card settlement, director drawing/loan, or other non-operating
 * movement that must never inflate operating recurring bills or baselines.
 */
export function isNonOperatingOrTransfer(tx: BankTxnForRecurring): boolean {
	if (NON_OPERATING_FLOW_RE.test(tx.flowType)) return true;
	if (tx.costBehavior && NON_OPERATING_FLOW_RE.test(tx.costBehavior)) return true;
	if (
		tx.category &&
		/\b(transfer|credit\s+card\s+settlement|director\s+draw|director\s+loan)\b/i.test(tx.category)
	) {
		return true;
	}
	if (ALWAYS_NON_OP_DESC_RE.test(tx.description)) return true;

	// Direction-aware card settlement handling (provider-agnostic):
	// - Outflows (debits) matching card settlement / corporate card issuers are non-operating.
	// - Inflows (credits) are treated as Operating Income regardless of acquirer name
	//   (e.g. Tyl, Dojo, Takepayments, Elavon, Barclaycard, Lloyds Cardnet), unless
	//   explicitly labelled as a credit card payment refund.
	if (tx.withdrawnPence > 0 && OUTFLOW_CARD_SETTLEMENT_RE.test(tx.description)) {
		return true;
	}
	if (
		tx.paidInPence > 0 &&
		tx.withdrawnPence === 0 &&
		INFLOW_CREDIT_CARD_REVERSAL_RE.test(tx.description)
	) {
		return true;
	}
	return false;
}

// ============================================================================
// Bounced Direct Debit & Reversal Pairing
// ============================================================================

export interface BounceFilterResult {
	readonly cleanTxns: readonly BankTxnForRecurring[];
	readonly bouncedTxnIds: ReadonlySet<string>;
}

/**
 * Pairs debits with exact-pence credits (reversals / bounced DDs / refunds)
 * within `[0, +BOUNCE_WINDOW_DAYS]` calendar days for the same normalized merchant.
 * Both the bounced debit and its reversal credit are excluded so a bounce + retry
 * is never counted as 2x cadence and never corrupts the expected bill amount.
 */
export function filterBouncedAndReversedDebits(
	txns: readonly BankTxnForRecurring[]
): BounceFilterResult {
	const bouncedTxnIds = new Set<string>();

	const debits = txns
		.filter((t) => t.withdrawnPence > 0 && isValidIsoDate(t.txnDate))
		.sort((a, b) => a.txnDate.localeCompare(b.txnDate) || a.id.localeCompare(b.id));

	const credits = txns
		.filter((t) => t.paidInPence > 0 && isValidIsoDate(t.txnDate))
		.sort((a, b) => a.txnDate.localeCompare(b.txnDate) || a.id.localeCompare(b.id));

	const usedCreditIds = new Set<string>();

	for (const credit of credits) {
		if (usedCreditIds.has(credit.id)) continue;
		const creditBaseKey = normalizeMerchantKey(credit.description, credit.supplier);
		const creditIsExplicitReversal = REVERSAL_KEYWORD_RE.test(credit.description);

		// Find earliest unmatched debit with exact matching pence within window
		const matchedDebit = debits.find((debit) => {
			if (bouncedTxnIds.has(debit.id)) return false;
			if (debit.withdrawnPence !== credit.paidInPence) return false;
			const gap = diffDays(debit.txnDate, credit.txnDate);
			if (gap < 0 || gap > BOUNCE_WINDOW_DAYS) return false;

			const debitBaseKey = normalizeMerchantKey(debit.description, debit.supplier);
			if (debitBaseKey === creditBaseKey) return true;
			// Handle reversal descriptions that strip or alter merchant wording
			if (
				creditIsExplicitReversal &&
				(creditBaseKey.includes(debitBaseKey) || debitBaseKey.includes(creditBaseKey))
			) {
				return true;
			}
			// Fallback: explicit reversal keyword with matching token prefix
			if (creditIsExplicitReversal) {
				const debitFirst = debitBaseKey.split(' ')[0] ?? '';
				if (debitFirst.length >= 3 && creditBaseKey.split(' ').includes(debitFirst)) {
					return true;
				}
			}
			return false;
		});

		if (matchedDebit) {
			bouncedTxnIds.add(matchedDebit.id);
			bouncedTxnIds.add(credit.id);
			usedCreditIds.add(credit.id);
		}
	}

	const cleanTxns = txns.filter((t) => !bouncedTxnIds.has(t.id));
	return { cleanTxns, bouncedTxnIds };
}

// ============================================================================
// Same-Provider Distinct-Amount Clustering
// ============================================================================

function clusterByAmount(
	txns: readonly BankTxnForRecurring[]
): Array<readonly BankTxnForRecurring[]> {
	if (txns.length < 4) return [txns];

	const sorted = [...txns].sort((a, b) => a.withdrawnPence - b.withdrawnPence);
	const clusters: BankTxnForRecurring[][] = [];

	for (const tx of sorted) {
		const lastCluster = clusters.at(-1);
		if (!lastCluster) {
			clusters.push([tx]);
			continue;
		}
		const clusterMed = medianInt(lastCluster.map((item) => item.withdrawnPence));
		const maxAllowed = Math.max(clusterMed * 1.25, clusterMed + 500); // within 25% or £5
		if (tx.withdrawnPence <= maxAllowed) {
			lastCluster.push(tx);
		} else {
			clusters.push([tx]);
		}
	}

	// Only split if at least 2 clusters each have >=2 transactions and medians differ by >1.5x
	const viableClusters = clusters.filter((c) => c.length >= 2);
	if (viableClusters.length < 2) return [txns];

	for (let i = 0; i < viableClusters.length - 1; i++) {
		const a = viableClusters[i];
		const b = viableClusters[i + 1];
		if (!a || !b) continue;
		const medA = medianInt(a.map((t) => t.withdrawnPence));
		const medB = medianInt(b.map((t) => t.withdrawnPence));
		if (medA <= 0 || medB / medA <= 1.5) {
			return [txns];
		}
		// Ensure each cluster is tightly fixed (within ±8% of its own median)
		for (const cluster of [a, b]) {
			const med = medianInt(cluster.map((t) => t.withdrawnPence));
			if (cluster.some((t) => Math.abs(t.withdrawnPence - med) > med * 0.08 + 50)) {
				return [txns];
			}
		}
	}

	return clusters;
}

// ============================================================================
// Cadence Inference & Robust Amount Estimation
// ============================================================================

function inferCadence(dates: readonly string[]): RecurringCadence | null {
	if (dates.length < 2) return null;

	const gaps: number[] = [];
	for (let i = 1; i < dates.length; i++) {
		const prev = dates[i - 1];
		const curr = dates[i];
		if (!prev || !curr) continue;
		const gap = diffDays(prev, curr);
		if (gap > 0) gaps.push(gap);
	}
	if (gaps.length === 0) return null;

	const medGap = medianInt(gaps);

	// Weekly (6–8 days) requires >= 3 occurrences
	if (medGap >= 6 && medGap <= 8) {
		return dates.length >= 3 ? 'weekly' : null;
	}

	// Fortnightly (13–15 days) requires >= 3 occurrences
	if (medGap >= 13 && medGap <= 15) {
		return dates.length >= 3 ? 'fortnightly' : null;
	}

	// Monthly vs 4-weekly (26–35 days)
	if (medGap >= 26 && medGap <= 35) {
		// Distinguish 4-weekly (13/yr, strictly ~28d with drifting day-of-month)
		const daysOfMonth = dates.map((d) => parseIsoDate(d)?.day ?? 0).filter((d) => d > 0);
		const uniqueDays = new Set(daysOfMonth);
		const allNear28 = gaps.every((g) => g >= 26 && g <= 30);
		const near28Count = gaps.filter((g) => g >= 27 && g <= 29).length;

		// Check if dates cluster tightly around a fixed day-of-month (or month-end) within ±4d
		const anchoredToMonthDay = (() => {
			if (daysOfMonth.length < 2) return true;
			const anchor = medianInt(daysOfMonth);
			return daysOfMonth.every((d) => {
				const circular = Math.min(Math.abs(d - anchor), 31 - Math.abs(d - anchor));
				return circular <= SETTLEMENT_DRIFT_DAYS;
			});
		})();

		const driftsMonotonically = (() => {
			if (dates.length < 3) return false;
			let backwardSteps = 0;
			for (let i = 1; i < daysOfMonth.length; i++) {
				const prev = daysOfMonth[i - 1] ?? 0;
				const curr = daysOfMonth[i] ?? 0;
				if (curr < prev && prev - curr <= 5) backwardSteps++;
			}
			return backwardSteps >= 2;
		})();

		if (
			dates.length >= 3 &&
			allNear28 &&
			near28Count === gaps.length &&
			uniqueDays.size >= 3 &&
			(!anchoredToMonthDay || driftsMonotonically)
		) {
			return 'four_weekly';
		}

		return 'monthly';
	}

	// Quarterly (78–105 days)
	if (medGap >= 78 && medGap <= 105) {
		return 'quarterly';
	}

	// Annual (345–385 days)
	if (medGap >= 345 && medGap <= 385) {
		return 'annual';
	}

	return null;
}

/**
 * Robust integer-pence amount estimator:
 * - Detects genuine step-changes (last >=2 consecutive payments within ±5%
 *   that differ by >12% from prior median) and adopts the new regime.
 * - Otherwise takes the median of the most recent `min(6, n)` payments so
 *   one-off catch-up bills, arrears, or tariff anomalies do not skew forecasts.
 */
export function estimateRobustAmountPence(sortedAmountsPence: readonly number[]): {
	readonly amountPence: number;
	readonly stepChangeDetected: boolean;
} {
	if (sortedAmountsPence.length === 0) {
		return { amountPence: 0, stepChangeDetected: false };
	}
	if (sortedAmountsPence.length === 1) {
		return {
			amountPence: Math.max(0, Math.round(sortedAmountsPence[0] ?? 0)),
			stepChangeDetected: false
		};
	}

	// Check for a genuine regime step-change using suffix lengths 2..min(4, n-1)
	const maxSuffix = Math.min(4, sortedAmountsPence.length - 1);
	for (let k = maxSuffix; k >= 2; k--) {
		const prior = sortedAmountsPence.slice(0, sortedAmountsPence.length - k);
		const recent = sortedAmountsPence.slice(sortedAmountsPence.length - k);
		if (prior.length < 1 || recent.length < 2) continue;

		const recentMed = medianInt(recent);
		const priorMed = medianInt(prior);
		if (priorMed <= 0 || recentMed <= 0) continue;

		const recentStable = recent.every((amt) => Math.abs(amt - recentMed) <= recentMed * 0.05 + 100);
		const shiftPct = Math.abs(recentMed - priorMed) / priorMed;
		if (recentStable && shiftPct > 0.12) {
			return { amountPence: recentMed, stepChangeDetected: true };
		}
	}

	const window = sortedAmountsPence.slice(-6);
	return { amountPence: Math.max(0, medianInt(window)), stepChangeDetected: false };
}

function inferDueDay(dates: readonly string[]): number {
	if (dates.length === 0) return 1;
	const days = dates.map((d) => parseIsoDate(d)?.day ?? 0).filter((d) => d >= 1 && d <= 31);
	if (days.length === 0) return 1;

	// If payments cluster across month-end (e.g. 28/29/30/31) and start-of-month (1/2/3/4),
	// determine which side represents the true anchor (settlement drift pulls 1st back to 30/31).
	const earlyCount = days.filter((d) => d <= 4).length;
	const lateCount = days.filter((d) => d >= 27).length;
	if (earlyCount > 0 && lateCount > 0) {
		const earlyDays = days.filter((d) => d <= 4);
		const lateDays = days.filter((d) => d >= 27);
		// Pick whichever cluster occurs more frequently (tie -> 1st if any day === 1)
		if (earlyCount > lateCount || (earlyCount === lateCount && earlyDays.includes(1))) {
			return medianInt(earlyDays);
		}
		return Math.max(...lateDays);
	}

	return Math.max(1, Math.min(31, medianInt(days)));
}

// ============================================================================
// Main Detection Engine
// ============================================================================

/**
 * Detects active and lapsed recurring operating bills from bank transactions,
 * strictly enforcing `ft_recurring_bill_rules` overrides and permanent ignores.
 */
export function detectRecurringBills(
	transactions: readonly BankTxnForRecurring[],
	rules: readonly RecurringBillRule[],
	asOfDate: string
): RecurringDetectionResult {
	const safeAsOf = isValidIsoDate(asOfDate) ? asOfDate : '1970-01-01';

	// Index rules deterministically by normalized merchant key
	const ruleByKey = new Map<string, RecurringBillRule>();
	const ignoredKeys = new Set<string>();
	const sortedRules = [...rules].sort((a, b) => a.merchantKey.localeCompare(b.merchantKey));

	for (const rule of sortedRules) {
		const rawKey = rule.merchantKey.trim().toUpperCase();
		if (!rawKey) continue;
		const hashIdx = rawKey.indexOf('#');
		const normKey =
			hashIdx >= 0
				? `${normalizeMerchantKey(rawKey.slice(0, hashIdx))}${rawKey.slice(hashIdx)}`
				: normalizeMerchantKey(rawKey);
		ruleByKey.set(normKey, { ...rule, merchantKey: normKey });
		if (rule.status === 'ignored') {
			ignoredKeys.add(normKey);
		}
	}

	// Step 1: Exclude non-operating/internal transfers and bounced/reversed pairs
	const operatingDebitsAndCredits = transactions.filter(
		(t) => isValidIsoDate(t.txnDate) && t.txnDate <= safeAsOf && !isNonOperatingOrTransfer(t)
	);
	const { cleanTxns, bouncedTxnIds } = filterBouncedAndReversedDebits(operatingDebitsAndCredits);

	const debits = cleanTxns
		.filter((t) => t.withdrawnPence > 0)
		.sort((a, b) => a.txnDate.localeCompare(b.txnDate) || a.id.localeCompare(b.id));

	// Step 2: Group debits by base normalized merchant key
	const baseBuckets = new Map<string, BankTxnForRecurring[]>();
	for (const tx of debits) {
		const key = normalizeMerchantKey(tx.description, tx.supplier);
		const list = baseBuckets.get(key) ?? [];
		list.push(tx);
		baseBuckets.set(key, list);
	}

	// Step 3: Split same-provider distinct fixed-amount streams unless base key has a manual rule
	const effectiveBuckets = new Map<string, { baseKey: string; txns: BankTxnForRecurring[] }>();
	const sortedBaseKeys = [...baseBuckets.keys()].sort((a, b) => a.localeCompare(b));

	for (const baseKey of sortedBaseKeys) {
		const bucketTxns = baseBuckets.get(baseKey) ?? [];
		if (ruleByKey.has(baseKey)) {
			effectiveBuckets.set(baseKey, { baseKey, txns: bucketTxns });
			continue;
		}
		const clusters = clusterByAmount(bucketTxns);
		if (clusters.length === 1) {
			effectiveBuckets.set(baseKey, { baseKey, txns: bucketTxns });
		} else {
			for (const cluster of clusters) {
				const medPence = medianInt(cluster.map((t) => t.withdrawnPence));
				const splitKey = `${baseKey}#${medPence}`;
				effectiveBuckets.set(splitKey, { baseKey, txns: [...cluster] });
			}
		}
	}

	// Step 4: Evaluate each bucket against rules + statistical inference
	const activeBills: DetectedRecurringBill[] = [];
	const lapsedBills: DetectedRecurringBill[] = [];
	const recurringTxnIds = new Set<string>();
	const consumedRuleKeys = new Set<string>();

	const sortedEffectiveKeys = [...effectiveBuckets.keys()].sort((a, b) => a.localeCompare(b));

	for (const merchantKey of sortedEffectiveKeys) {
		const bucket = effectiveBuckets.get(merchantKey);
		if (!bucket) continue;
		const { baseKey, txns } = bucket;

		const exactRule = ruleByKey.get(merchantKey);
		const baseRule = merchantKey !== baseKey ? ruleByKey.get(baseKey) : undefined;

		// Strict permanent ignore precedence (exact key OR base key)
		if (exactRule?.status === 'ignored' || baseRule?.status === 'ignored') {
			ignoredKeys.add(merchantKey);
			continue;
		}

		const appliedRule = exactRule ?? baseRule ?? null;
		if (appliedRule) consumedRuleKeys.add(appliedRule.merchantKey);

		const sortedTxns = [...txns].sort(
			(a, b) => a.txnDate.localeCompare(b.txnDate) || a.id.localeCompare(b.id)
		);
		const dates = sortedTxns.map((t) => t.txnDate);
		const amounts = sortedTxns.map((t) => t.withdrawnPence);

		const inferredCadence = inferCadence(dates);
		const cadence =
			appliedRule?.status === 'active' && appliedRule.cadence
				? appliedRule.cadence
				: inferredCadence;

		// If neither an active override rule nor a detected cadence exists, skip (cold-start safe)
		if (!cadence) continue;

		const { amountPence: inferredAmount, stepChangeDetected } = estimateRobustAmountPence(amounts);
		const amountPence =
			appliedRule?.status === 'active' && appliedRule.amountPence !== null
				? Math.max(0, Math.round(appliedRule.amountPence))
				: inferredAmount;

		const lastTxn = sortedTxns.at(-1);
		const lastPaidDate = lastTxn?.txnDate ?? null;
		const inferredDueDay = inferDueDay(dates);
		const dueDay =
			appliedRule?.status === 'active' && appliedRule.dueDay !== null
				? Math.max(1, Math.min(31, appliedRule.dueDay))
				: inferredDueDay;

		const anchorDate =
			appliedRule?.status === 'active' &&
			appliedRule.anchorDate &&
			isValidIsoDate(appliedRule.anchorDate)
				? appliedRule.anchorDate
				: (lastPaidDate ?? safeAsOf);

		const daysSinceLast = lastPaidDate ? diffDays(lastPaidDate, safeAsOf) : 0;
		const isStale = lastPaidDate !== null && daysSinceLast > STALENESS_CUTOFF_DAYS[cadence];

		const status: 'active' | 'lapsed' =
			appliedRule?.status === 'lapsed'
				? 'lapsed'
				: appliedRule?.status === 'active'
					? 'active'
					: isStale
						? 'lapsed'
						: 'active';

		const matchingTxnIds = sortedTxns.map((t) => t.id);
		const bill: DetectedRecurringBill = {
			merchantKey,
			baseMerchantKey: baseKey,
			displayName: appliedRule?.displayName
				? appliedRule.displayName
				: toDisplayName(lastTxn?.supplier || lastTxn?.description || baseKey, baseKey),
			status,
			source: appliedRule ? 'rule_override' : 'inferred',
			cadence,
			amountPence,
			dueDay,
			anchorDate,
			lastPaidDate,
			occurrenceCount: sortedTxns.length,
			category: appliedRule?.category || lastTxn?.category || 'Fees & OpEx',
			flowType: appliedRule?.flowType || lastTxn?.flowType || 'Operating Expense',
			isFixed: appliedRule ? appliedRule.isFixed : true,
			stepChangeDetected,
			hasManualOverride: appliedRule?.status === 'active',
			ruleId: appliedRule?.id ?? null,
			matchingTxnIds
		};

		if (status === 'active') {
			activeBills.push(bill);
			for (const id of matchingTxnIds) recurringTxnIds.add(id);
		} else {
			lapsedBills.push(bill);
			// Historical txns from lapsed bills stay in history, not forced into future active baseline
			for (const id of matchingTxnIds) recurringTxnIds.add(id);
		}
	}

	// Step 5: Materialize rule-only bills (explicit `active` rule with 0 historical matches)
	for (const [key, rule] of ruleByKey.entries()) {
		if (consumedRuleKeys.has(key)) continue;
		if (rule.status !== 'active') continue;
		if (!rule.cadence || rule.amountPence === null) continue;

		const anchorDate =
			rule.anchorDate && isValidIsoDate(rule.anchorDate) ? rule.anchorDate : safeAsOf;
		const dueDay =
			rule.dueDay !== null
				? Math.max(1, Math.min(31, rule.dueDay))
				: (parseIsoDate(anchorDate)?.day ?? 1);

		activeBills.push({
			merchantKey: key,
			baseMerchantKey: getBaseMerchantKey(key),
			displayName: rule.displayName || toDisplayName(key, key),
			status: 'active',
			source: 'rule_only',
			cadence: rule.cadence,
			amountPence: Math.max(0, Math.round(rule.amountPence)),
			dueDay,
			anchorDate,
			lastPaidDate: null,
			occurrenceCount: 0,
			category: rule.category || 'Fees & OpEx',
			flowType: rule.flowType || 'Operating Expense',
			isFixed: rule.isFixed,
			stepChangeDetected: false,
			hasManualOverride: true,
			ruleId: rule.id ?? null,
			matchingTxnIds: []
		});
	}

	// Deterministic sort for 100% idempotency
	const byKey = (a: DetectedRecurringBill, b: DetectedRecurringBill) =>
		a.merchantKey.localeCompare(b.merchantKey);
	activeBills.sort(byKey);
	lapsedBills.sort(byKey);

	return {
		activeBills,
		lapsedBills,
		ignoredKeys,
		recurringTxnIds,
		bouncedTxnIds
	};
}

// ============================================================================
// Discrete Calendar Occurrence Projection & Settlement-Drift Matching
// ============================================================================

function stepDaysForCadence(cadence: RecurringCadence): number | null {
	switch (cadence) {
		case 'weekly':
			return 7;
		case 'fortnightly':
			return 14;
		case 'four_weekly':
			return 28;
		case 'monthly':
		case 'quarterly':
		case 'annual':
			return null;
	}
}

function monthIntervalForCadence(cadence: RecurringCadence): number {
	switch (cadence) {
		case 'monthly':
			return 1;
		case 'quarterly':
			return 3;
		case 'annual':
			return 12;
		case 'weekly':
		case 'fortnightly':
		case 'four_weekly':
			return 0;
	}
}

/**
 * Returns every exact `YYYY-MM-DD` occurrence date of `bill` falling inside `yearMonth`.
 * - Weekly bills yield 4 or 5 exact dates (handles 5-Friday months accurately).
 * - Fortnightly bills yield 2 or 3 exact dates.
 * - Four-weekly bills yield 1 or 2 exact dates (13/year).
 * - Monthly / quarterly / annual bills clamp `dueDay` to month length
 *   (e.g. Jan 31 -> Feb 28 / Feb 29 leap year -> Mar 31).
 */
export function projectBillOccurrencesInMonth(
	bill: Pick<DetectedRecurringBill, 'cadence' | 'anchorDate' | 'dueDay' | 'status'>,
	yearMonth: string
): string[] {
	if (bill.status !== 'active') return [];
	if (!parseYearMonth(yearMonth) || !isValidIsoDate(bill.anchorDate)) return [];

	const { start, end } = getMonthRange(yearMonth);
	const stepDays = stepDaysForCadence(bill.cadence);

	if (stepDays !== null) {
		const offsetFromAnchor = diffDays(bill.anchorDate, start);
		const firstStepIdx =
			offsetFromAnchor >= 0
				? Math.ceil(offsetFromAnchor / stepDays)
				: Math.ceil(offsetFromAnchor / stepDays);
		let cursor = addDays(bill.anchorDate, firstStepIdx * stepDays);
		// Guard against floating or negative rounding edge cases
		while (cursor < start) {
			cursor = addDays(cursor, stepDays);
		}
		while (addDays(cursor, -stepDays) >= start) {
			cursor = addDays(cursor, -stepDays);
		}
		const dates: string[] = [];
		while (cursor <= end) {
			if (cursor >= start) dates.push(cursor);
			cursor = addDays(cursor, stepDays);
		}
		return dates;
	}

	const interval = monthIntervalForCadence(bill.cadence);
	const anchorYm = bill.anchorDate.slice(0, 7);
	const deltaM = diffMonths(anchorYm, yearMonth);
	const mod = ((deltaM % interval) + interval) % interval;
	if (mod !== 0) return [];

	const anchorParts = parseIsoDate(bill.anchorDate);
	const desiredDay = Math.max(1, Math.min(31, bill.dueDay || anchorParts?.day || 1));
	const baseMonthFirst = formatIsoDate(
		parseYearMonth(yearMonth)?.year ?? 1970,
		parseYearMonth(yearMonth)?.month ?? 1,
		1
	);
	const clamped = addMonthsClamped(baseMonthFirst, 0, desiredDay);
	return [clamped];
}

/**
 * Checks whether a projected occurrence date has already cleared in `txns`
 * on or before `asOfDate`, accounting for ±4-day UK weekend / bank-holiday
 * settlement drift (e.g. a bill due on the 1st clearing on the 30th/31st of
 * the prior month, or on the 3rd after a bank holiday).
 */
export function hasOccurrenceClearedInMonth(
	bill: Pick<DetectedRecurringBill, 'merchantKey' | 'baseMerchantKey' | 'matchingTxnIds'>,
	occurrenceDate: string,
	txns: readonly BankTxnForRecurring[],
	asOfDate: string,
	bouncedTxnIds?: ReadonlySet<string>
): boolean {
	if (!isValidIsoDate(occurrenceDate) || !isValidIsoDate(asOfDate)) return false;

	const windowStart = addDays(occurrenceDate, -SETTLEMENT_DRIFT_DAYS);
	const rawEnd = addDays(occurrenceDate, SETTLEMENT_DRIFT_DAYS);
	const windowEnd = rawEnd <= asOfDate ? rawEnd : asOfDate;

	if (windowStart > asOfDate) return false;

	const matchingIds = new Set(bill.matchingTxnIds);

	return txns.some((tx) => {
		if (bouncedTxnIds?.has(tx.id)) return false;
		if (tx.withdrawnPence <= 0) return false;
		if (tx.txnDate < windowStart || tx.txnDate > windowEnd) return false;
		if (matchingIds.has(tx.id)) return true;
		const txBaseKey = normalizeMerchantKey(tx.description, tx.supplier);
		return txBaseKey === bill.baseMerchantKey;
	});
}
