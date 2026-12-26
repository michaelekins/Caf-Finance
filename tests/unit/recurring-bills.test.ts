import { describe, expect, it } from 'vitest';
import {
	addDays,
	addMonthsClamped,
	dayOfWeek,
	daysInMonth,
	diffDays,
	isLeapYear
} from '#lib/domain/calendar-date';
import {
	detectRecurringBills,
	estimateRobustAmountPence,
	filterBouncedAndReversedDebits,
	hasOccurrenceClearedInMonth,
	normalizeMerchantKey,
	projectBillOccurrencesInMonth,
	type BankTxnForRecurring,
	type RecurringBillRule
} from '#lib/domain/recurring-bills';

function makeDebit(
	id: string,
	txnDate: string,
	description: string,
	amountPence: number,
	overrides: Partial<BankTxnForRecurring> = {}
): BankTxnForRecurring {
	return {
		id,
		txnDate,
		description,
		paidInPence: 0,
		withdrawnPence: amountPence,
		flowType: 'Operating Expense',
		category: 'Fees & OpEx',
		supplier: '',
		costBehavior: 'Fixed',
		...overrides
	};
}

function makeCredit(
	id: string,
	txnDate: string,
	description: string,
	amountPence: number,
	overrides: Partial<BankTxnForRecurring> = {}
): BankTxnForRecurring {
	return {
		id,
		txnDate,
		description,
		paidInPence: amountPence,
		withdrawnPence: 0,
		flowType: 'Operating Expense',
		category: 'Fees & OpEx',
		supplier: '',
		costBehavior: 'Fixed',
		...overrides
	};
}

describe('calendar-date pure Gregorian math (DST / BST / GMT immune)', () => {
	it('handles leap years and month-end clamping accurately', () => {
		expect(isLeapYear(2024)).toBe(true);
		expect(isLeapYear(2025)).toBe(false);
		expect(isLeapYear(2028)).toBe(true);
		expect(isLeapYear(1900)).toBe(false);
		expect(isLeapYear(2000)).toBe(true);

		expect(daysInMonth(2025, 2)).toBe(28);
		expect(daysInMonth(2024, 2)).toBe(29);
		expect(daysInMonth(2026, 4)).toBe(30);

		// Jan 31 -> Feb 28 (non-leap) -> Mar 31 (anchor preserved!)
		expect(addMonthsClamped('2025-01-31', 1, 31)).toBe('2025-02-28');
		expect(addMonthsClamped('2025-01-31', 2, 31)).toBe('2025-03-31');
		expect(addMonthsClamped('2025-01-31', 3, 31)).toBe('2025-04-30');

		// Leap year Jan 31 -> Feb 29 -> Mar 31
		expect(addMonthsClamped('2024-01-31', 1, 31)).toBe('2024-02-29');
		expect(addMonthsClamped('2024-01-31', 2, 31)).toBe('2024-03-31');
		expect(addMonthsClamped('2028-01-31', 1, 31)).toBe('2028-02-29');
	});

	it('is immune to UK BST spring-forward (2026-03-29) and GMT fall-back (2026-10-25)', () => {
		// Spring forward: 2026-03-29 (23h day in Europe/London)
		expect(diffDays('2026-03-28', '2026-03-30')).toBe(2);
		expect(addDays('2026-03-28', 1)).toBe('2026-03-29');
		expect(addDays('2026-03-29', 1)).toBe('2026-03-30');
		expect(dayOfWeek('2026-03-29')).toBe(0); // Sunday

		// Fall back: 2026-10-25 (25h day in Europe/London)
		expect(diffDays('2026-10-24', '2026-10-26')).toBe(2);
		expect(addDays('2026-10-24', 1)).toBe('2026-10-25');
		expect(addDays('2026-10-25', 1)).toBe('2026-10-26');
		expect(dayOfWeek('2026-10-25')).toBe(0); // Sunday
	});
});

describe('normalizeMerchantKey & collision prevention', () => {
	it('strips volatile UK bank prefixes, dates, card last-4, and auth/ref codes', () => {
		const a = normalizeMerchantKey('DD BRITISH GAS ENERGY REF 88441234 15/01/26');
		const b = normalizeMerchantKey('DIRECT DEBIT BRITISH GAS ENERGY REF 99110022 15FEB26');
		const c = normalizeMerchantKey('BGC British Gas Energy ****1234 2026-03-15');
		expect(a).toBe(b);
		expect(b).toBe(c);

		const soA = normalizeMerchantKey('SO LANDLORD PROPERTY LTD AUTH 123456');
		const soB = normalizeMerchantKey('STANDING ORDER LANDLORD PROPERTY 01/04/26');
		expect(soA).toBe(soB);

		const fpA = normalizeMerchantKey('FP BIFFA WASTE CD 4321 INV-90881');
		const fpB = normalizeMerchantKey('TFR BIFFA WASTE CARD 9999 INV-90992');
		expect(fpA).toBe(fpB);
	});

	it('never merges HMRC PAYE, HMRC VAT, and HMRC CORP TAX into one bucket', () => {
		const paye = normalizeMerchantKey('DD HMRC PAYE 123PE00123456 19/02/26');
		const vat = normalizeMerchantKey('DD HMRC VAT 987654321 07/02/26');
		const corp = normalizeMerchantKey('FP HMRC CORP TAX REF 4455667788 01/03/26');
		const corpFull = normalizeMerchantKey('BGC HMRC CORPORATION TAX 123456789');

		expect(paye).toContain('HMRC');
		expect(paye).toContain('PAYE');
		expect(vat).toContain('VAT');
		expect(corp).toContain('CORP');
		expect(corp).toContain('TAX');
		expect(corp).toBe(corpFull);

		expect(paye).not.toBe(vat);
		expect(paye).not.toBe(corp);
		expect(vat).not.toBe(corp);
	});

	it('splits two separate equipment leases from the same provider with distinct fixed amounts', () => {
		const txns: BankTxnForRecurring[] = [
			makeDebit('e1', '2026-01-10', 'DD COFFEE TECH LEASE REF 10001', 15000),
			makeDebit('e2', '2026-02-10', 'DD COFFEE TECH LEASE REF 10002', 15000),
			makeDebit('e3', '2026-03-10', 'DD COFFEE TECH LEASE REF 10003', 15000),
			makeDebit('g1', '2026-01-18', 'DD COFFEE TECH LEASE REF 20001', 42000),
			makeDebit('g2', '2026-02-18', 'DD COFFEE TECH LEASE REF 20002', 42000),
			makeDebit('g3', '2026-03-18', 'DD COFFEE TECH LEASE REF 20003', 42000)
		];

		const res = detectRecurringBills(txns, [], '2026-03-25');
		expect(res.activeBills).toHaveLength(2);
		const amounts = res.activeBills.map((b) => b.amountPence).sort((a, b) => a - b);
		expect(amounts).toEqual([15000, 42000]);
	});
});

describe('ft_recurring_bill_rules strict override precedence & idempotency', () => {
	const baseHistory: BankTxnForRecurring[] = [
		makeDebit('t1', '2026-01-15', 'DD OCTOPUS ENERGY REF 11111', 160000, {
			category: 'Utilities & Waste'
		}),
		makeDebit('t2', '2026-02-15', 'DD OCTOPUS ENERGY REF 22222', 165000, {
			category: 'Utilities & Waste'
		}),
		makeDebit('t3', '2026-03-15', 'DD OCTOPUS ENERGY REF 33333', 170000, {
			category: 'Utilities & Waste'
		})
	];

	it('permanently suppresses ignored rules even when ref numbers and dates change', () => {
		const rules: RecurringBillRule[] = [
			{
				merchantKey: 'DD OCTOPUS ENERGY REF 99999 01/01/26',
				displayName: 'Octopus Energy',
				status: 'ignored',
				cadence: null,
				amountPence: null,
				dueDay: null,
				anchorDate: null,
				category: null,
				flowType: 'Operating Expense',
				isFixed: true,
				notes: 'User suppressed'
			}
		];

		const res = detectRecurringBills(baseHistory, rules, '2026-03-20');
		expect(res.activeBills).toHaveLength(0);
		expect(res.lapsedBills).toHaveLength(0);
		expect(res.ignoredKeys.has('OCTOPUS ENERGY')).toBe(true);
	});

	it('active manual overrides deterministically beat inferred amount, cadence, dueDay, and category', () => {
		const rules: RecurringBillRule[] = [
			{
				id: 'rule-1',
				merchantKey: 'OCTOPUS ENERGY',
				displayName: 'Octopus Fixed Tariff',
				status: 'active',
				cadence: 'quarterly',
				amountPence: 495000,
				dueDay: 28,
				anchorDate: '2026-03-28',
				category: 'Utilities - Fixed Contract',
				flowType: 'Operating Expense',
				isFixed: true,
				notes: 'New negotiated tariff'
			}
		];

		const first = detectRecurringBills(baseHistory, rules, '2026-03-20');
		const second = detectRecurringBills(baseHistory, rules, '2026-03-20');
		expect(second).toEqual(first);

		expect(first.activeBills).toHaveLength(1);
		const bill = first.activeBills[0];
		expect(bill?.displayName).toBe('Octopus Fixed Tariff');
		expect(bill?.cadence).toBe('quarterly');
		expect(bill?.amountPence).toBe(495000);
		expect(bill?.dueDay).toBe(28);
		expect(bill?.category).toBe('Utilities - Fixed Contract');
		expect(bill?.hasManualOverride).toBe(true);
		expect(bill?.source).toBe('rule_override');
	});

	it('materializes rule-only active bills when 0 historical transactions exist', () => {
		const rules: RecurringBillRule[] = [
			{
				id: 'rule-rent',
				merchantKey: 'GLASGOW LANDLORD',
				displayName: 'Quarterly Shop Rent',
				status: 'active',
				cadence: 'quarterly',
				amountPence: 700000,
				dueDay: 25,
				anchorDate: '2026-03-25',
				category: 'Rent & Property',
				flowType: 'Operating Expense',
				isFixed: true,
				notes: 'New lease'
			}
		];

		const res = detectRecurringBills([], rules, '2026-03-01');
		expect(res.activeBills).toHaveLength(1);
		expect(res.activeBills[0]?.source).toBe('rule_only');
		expect(res.activeBills[0]?.amountPence).toBe(700000);
	});
});

describe('cadence occurrence projection (5-week months, fortnightly, 4-weekly, month-end clamping)', () => {
	it('projects 5 Fridays in May 2026 for a weekly bill', () => {
		// May 2026 Fridays: 1, 8, 15, 22, 29
		const dates = projectBillOccurrencesInMonth(
			{
				cadence: 'weekly',
				anchorDate: '2026-04-03', // Friday
				dueDay: 3,
				status: 'active'
			},
			'2026-05'
		);
		expect(dates).toEqual(['2026-05-01', '2026-05-08', '2026-05-15', '2026-05-22', '2026-05-29']);
		expect(dates).toHaveLength(5);
	});

	it('projects 3 occurrences in May 2026 for a fortnightly bill anchored on May 1', () => {
		const dates = projectBillOccurrencesInMonth(
			{
				cadence: 'fortnightly',
				anchorDate: '2026-05-01',
				dueDay: 1,
				status: 'active'
			},
			'2026-05'
		);
		expect(dates).toEqual(['2026-05-01', '2026-05-15', '2026-05-29']);
		expect(dates).toHaveLength(3);
	});

	it('projects 13 annual occurrences for a 4-weekly bill (2 in at least one month)', () => {
		let total = 0;
		for (let m = 1; m <= 12; m++) {
			const ym = `2026-${String(m).padStart(2, '0')}`;
			total += projectBillOccurrencesInMonth(
				{
					cadence: 'four_weekly',
					anchorDate: '2026-01-02',
					dueDay: 2,
					status: 'active'
				},
				ym
			).length;
		}
		expect(total).toBe(13);
	});

	it('clamps monthly day 31 to Feb 28 (2025) and Feb 29 (2024 leap year) then returns to Mar 31', () => {
		const bill = {
			cadence: 'monthly' as const,
			anchorDate: '2025-01-31',
			dueDay: 31,
			status: 'active' as const
		};
		expect(projectBillOccurrencesInMonth(bill, '2025-02')).toEqual(['2025-02-28']);
		expect(projectBillOccurrencesInMonth(bill, '2025-03')).toEqual(['2025-03-31']);
		expect(projectBillOccurrencesInMonth(bill, '2025-04')).toEqual(['2025-04-30']);
		expect(projectBillOccurrencesInMonth({ ...bill, anchorDate: '2024-01-31' }, '2024-02')).toEqual(
			['2024-02-29']
		);
	});
});

describe('settlement drift, bounced DDs, variable outliers, step-changes, staleness & cold start', () => {
	it('handles ±4 day month-boundary settlement drift without double or missed payments', () => {
		const txns: BankTxnForRecurring[] = [
			makeDebit('s1', '2026-01-01', 'DD SQUARE POS', 4900),
			makeDebit('s2', '2026-01-30', 'DD SQUARE POS', 4900), // Feb 1 cleared early on Jan 30
			makeDebit('s3', '2026-03-02', 'DD SQUARE POS', 4900), // Mar 1 weekend drift to Mar 2
			makeDebit('s4', '2026-04-01', 'DD SQUARE POS', 4900),
			makeDebit('s5', '2026-04-30', 'DD SQUARE POS', 4900) // May 1 early settlement on Apr 30!
		];

		const res = detectRecurringBills(txns, [], '2026-05-10');
		expect(res.activeBills).toHaveLength(1);
		const bill = res.activeBills[0]!;
		expect(bill.cadence).toBe('monthly');
		expect(bill.dueDay).toBe(1);

		// Occurrence '2026-05-01' already cleared via '2026-04-30' early settlement
		expect(
			hasOccurrenceClearedInMonth(bill, '2026-05-01', txns, '2026-05-10', res.bouncedTxnIds)
		).toBe(true);
	});

	it('excludes bounced DD + reversal within 5 days and keeps retry as single occurrence', () => {
		const txns: BankTxnForRecurring[] = [
			makeDebit('d1', '2026-01-10', 'DD BIFFA WASTE', 20000),
			makeDebit('d2', '2026-02-10', 'DD BIFFA WASTE', 20000), // bounced
			makeCredit('c2', '2026-02-12', 'UNPAID DD BIFFA WASTE', 20000), // reversal within 2 days
			makeDebit('d2r', '2026-02-14', 'DD BIFFA WASTE', 20000), // retry within 4 days
			makeDebit('d3', '2026-03-10', 'DD BIFFA WASTE', 20000)
		];

		const filtered = filterBouncedAndReversedDebits(txns);
		expect(filtered.bouncedTxnIds.has('d2')).toBe(true);
		expect(filtered.bouncedTxnIds.has('c2')).toBe(true);
		expect(filtered.cleanTxns).toHaveLength(3);

		const res = detectRecurringBills(txns, [], '2026-03-20');
		expect(res.activeBills).toHaveLength(1);
		expect(res.activeBills[0]?.cadence).toBe('monthly');
		expect(res.activeBills[0]?.amountPence).toBe(20000);
		expect(res.activeBills[0]?.occurrenceCount).toBe(3);
	});

	it('resists one-off outlier catch-up bills via median and adopts genuine step-changes', () => {
		// One-off catch-up spike of £650 in a £180-£190 series (sorted median of [18000,18200,18400,18500,18800,65000] = 18450)
		const withOutlier = estimateRobustAmountPence([18000, 18500, 65000, 18200, 18800, 18400]);
		expect(withOutlier.stepChangeDetected).toBe(false);
		expect(withOutlier.amountPence).toBe(18450);

		// Genuine step-change (rent hike from £2,000 -> £2,500 sustained for 2 months)
		const stepChange = estimateRobustAmountPence([200000, 200000, 200000, 250000, 250000]);
		expect(stepChange.stepChangeDetected).toBe(true);
		expect(stepChange.amountPence).toBe(250000);
	});

	it('moves lapsed/cancelled subscriptions out of active projections after staleness cutoff', () => {
		const txns: BankTxnForRecurring[] = [
			makeDebit('sub1', '2025-10-05', 'DD OLD SAAS SUB', 4900),
			makeDebit('sub2', '2025-11-05', 'DD OLD SAAS SUB', 4900),
			makeDebit('sub3', '2025-12-05', 'DD OLD SAAS SUB', 4900)
		];

		// As of 2026-04-01 (>65 days stale for monthly)
		const res = detectRecurringBills(txns, [], '2026-04-01');
		expect(res.activeBills).toHaveLength(0);
		expect(res.lapsedBills).toHaveLength(1);
		expect(res.lapsedBills[0]?.status).toBe('lapsed');
		expect(projectBillOccurrencesInMonth(res.lapsedBills[0]!, '2026-04')).toEqual([]);
	});

	it('handles cold start (0 or 1 month of transactions) without crashing or hallucinating bills', () => {
		expect(detectRecurringBills([], [], '2026-03-01').activeBills).toEqual([]);

		const oneMonth: BankTxnForRecurring[] = [
			makeDebit('only1', '2026-02-10', 'POS COFFEE MACHINE SETUP', 450000)
		];
		const res = detectRecurringBills(oneMonth, [], '2026-03-01');
		expect(res.activeBills).toEqual([]);
		expect(res.lapsedBills).toEqual([]);
	});

	it('excludes internal transfers, credit-card settlements, and director drawings from recurring detection', () => {
		const txns: BankTxnForRecurring[] = [
			makeDebit('tr1', '2026-01-05', 'INTERNAL TRANSFER TO SAVINGS', 300000),
			makeDebit('tr2', '2026-02-05', 'INTERNAL TRANSFER TO SAVINGS', 300000),
			makeDebit('tr3', '2026-03-05', 'INTERNAL TRANSFER TO SAVINGS', 300000),
			makeDebit('cc1', '2026-01-20', 'AMEX CREDIT CARD PAYMENT', 120000),
			makeDebit('cc2', '2026-02-20', 'AMEX CREDIT CARD PAYMENT', 120000),
			makeDebit('cc3', '2026-03-20', 'AMEX CREDIT CARD PAYMENT', 120000),
			makeDebit('dr1', '2026-01-28', 'DIRECTOR DRAWINGS', 230000, {
				flowType: 'Non-Operating Outflow'
			}),
			makeDebit('dr2', '2026-02-28', 'DIRECTOR DRAWINGS', 230000, {
				flowType: 'Non-Operating Outflow'
			})
		];

		const res = detectRecurringBills(txns, [], '2026-03-31');
		expect(res.activeBills).toEqual([]);
	});
});
