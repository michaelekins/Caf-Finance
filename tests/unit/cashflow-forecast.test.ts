import { describe, expect, it } from 'vitest';
import {
	computeForecastProjection,
	deriveDataDrivenForecastModel,
	DEFAULT_FORECAST_LEVERS,
	hydrateHypotheticalPresets,
	HYPOTHETICAL_PRESETS,
	isNonOperatingOrTransfer,
	poundsToPence,
	projectHypothetical,
	resolveEffectiveForecastLevers,
	resolveOpeningBalancePence,
	type ForecastBaseMonth
} from '#lib/domain/cashflow-forecast';
import type { BankTxnForRecurring, RecurringBillRule } from '#lib/domain/recurring-bills';
import { autoClassifyBankRow } from '../../src/routes/finance/finance-meta';

function buildBaseMonths(startYear = 2026, count = 12): ForecastBaseMonth[] {
	const out: ForecastBaseMonth[] = [];
	for (let i = 0; i < count; i++) {
		const total = startYear * 12 + i;
		const y = Math.floor(total / 12);
		const m = (total % 12) + 1;
		const mm = String(m).padStart(2, '0');
		const isQuarterRent = ['03', '06', '09', '12'].includes(mm);
		out.push({
			month: `${y}-${mm}`,
			seasonalityIdx: 1,
			openingBalance: i === 0 ? 10000 : 0,
			projectedRevenue: 30000,
			cogsAndPackaging: 7950,
			payroll: 9000,
			rent: isQuarterRent ? 7000 : 0,
			utilitiesAndWaste: 1900,
			hmrcAndVat: 4200, // 2640 PAYE + 1560 VAT
			feesAndOpEx: 1200,
			directorTakeHome: 2300,
			hmrcPayeBaseline: 2640
		});
	}
	return out;
}

describe('deriveDataDrivenForecastModel conservation & mid-month stitching', () => {
	it('enforces zero double-counting: recurring + residual variable baseline reconciles with trailing outflow', () => {
		const txns: BankTxnForRecurring[] = [];
		const months = ['2026-01', '2026-02', '2026-03', '2026-04'];
		let idSeq = 1;

		// Variable COGS: £6,000/mo split across ad-hoc non-recurring suppliers
		const variableSuppliers: ReadonlyArray<readonly [string, string, number]> = [
			['2026-01', 'POS SUPPLIER ALPHA', 350_000],
			['2026-01', 'POS SUPPLIER BETA', 250_000],
			['2026-02', 'POS SUPPLIER GAMMA', 350_000],
			['2026-02', 'POS SUPPLIER DELTA', 250_000],
			['2026-03', 'POS SUPPLIER EPSILON', 350_000],
			['2026-03', 'POS SUPPLIER ZETA', 250_000],
			['2026-04', 'POS SUPPLIER ETA', 350_000],
			['2026-04', 'POS SUPPLIER THETA', 250_000]
		];
		for (const [ym, desc, amt] of variableSuppliers) {
			txns.push({
				id: `cogs-${idSeq++}`,
				txnDate: `${ym}-18`,
				description: desc,
				paidInPence: 0,
				withdrawnPence: amt,
				flowType: 'Operating Expense',
				category: 'Cost of Goods Sold'
			});
		}

		for (const ym of months) {
			// Revenue: £25,000/mo
			txns.push({
				id: `rev-${idSeq++}`,
				txnDate: `${ym}-15`,
				description: 'TYL CARD SETTLEMENT',
				paidInPence: 2_500_000,
				withdrawnPence: 0,
				flowType: 'Operating Income',
				category: 'Card Takings'
			});
			// Recurring bill: Octopus Energy £1,500/mo
			txns.push({
				id: `util-${idSeq++}`,
				txnDate: `${ym}-10`,
				description: `DD OCTOPUS ENERGY REF ${10000 + idSeq}`,
				paidInPence: 0,
				withdrawnPence: 150_000,
				flowType: 'Operating Expense',
				category: 'Utilities & Waste'
			});
			// Recurring bill: Square POS £50/mo
			txns.push({
				id: `pos-${idSeq++}`,
				txnDate: `${ym}-05`,
				description: 'DD SQUARE UK',
				paidInPence: 0,
				withdrawnPence: 5_000,
				flowType: 'Operating Expense',
				category: 'Fees & OpEx'
			});
		}

		// Trailing avg outflow = £1,500 + £50 + £3,500 + £2,500 = £7,550 (755,000p)
		const model = deriveDataDrivenForecastModel({
			transactions: txns,
			recurringRules: [],
			debts: [],
			asOfDate: '2026-05-01',
			openingBalancePence: 1_000_000
		});

		expect(model.trailingAvgMonthlyOpExPence).toBe(755_000);
		expect(model.trailingAvgRecurringMonthlyPence).toBe(155_000);
		expect(model.residualVariableMonthlyOpExPence).toBe(600_000);
		expect(model.trailingAvgRecurringMonthlyPence + model.residualVariableMonthlyOpExPence).toBe(
			model.trailingAvgMonthlyOpExPence
		);

		// Future month (2026-06) total outflows must equal exactly £7,550.00 (no double-counting!)
		const june = model.baseMonths.find((m) => m.month === '2026-06')!;
		const juneTotal =
			poundsToPence(june.cogsAndPackaging) +
			poundsToPence(june.payroll) +
			poundsToPence(june.rent) +
			poundsToPence(june.utilitiesAndWaste) +
			poundsToPence(june.hmrcAndVat) +
			poundsToPence(june.feesAndOpEx);
		expect(juneTotal).toBe(755_000);
	});

	it('stitches mid-month correctly: skips already-paid & early-settled bills, projects upcoming bills, pro-rates variable', () => {
		const rules: RecurringBillRule[] = [
			{
				id: 'r-early',
				merchantKey: 'SQUARE UK',
				displayName: 'Square POS',
				status: 'active',
				cadence: 'monthly',
				amountPence: 5_000,
				dueDay: 1,
				anchorDate: '2026-01-01',
				category: 'Fees & OpEx',
				flowType: 'Operating Expense',
				isFixed: true,
				notes: ''
			},
			{
				id: 'r-mid',
				merchantKey: 'BIFFA WASTE',
				displayName: 'Biffa Waste',
				status: 'active',
				cadence: 'monthly',
				amountPence: 20_000,
				dueDay: 12,
				anchorDate: '2026-01-12',
				category: 'Utilities & Waste',
				flowType: 'Operating Expense',
				isFixed: true,
				notes: ''
			},
			{
				id: 'r-upcoming',
				merchantKey: 'OCTOPUS ENERGY',
				displayName: 'Octopus Energy',
				status: 'active',
				cadence: 'monthly',
				amountPence: 150_000,
				dueDay: 25,
				anchorDate: '2026-01-25',
				category: 'Utilities & Waste',
				flowType: 'Operating Expense',
				isFixed: true,
				notes: ''
			}
		];

		const txns: BankTxnForRecurring[] = [
			// Trailing April revenue £31,000 -> £1,000/day in May (31 days)
			{
				id: 'apr-rev',
				txnDate: '2026-04-20',
				description: 'TYL CARD SETTLEMENT',
				paidInPence: 3_100_000,
				withdrawnPence: 0,
				flowType: 'Operating Income',
				category: 'Card Takings'
			},
			// Early settlement on April 30 for Square POS due May 1
			{
				id: 'sq-early',
				txnDate: '2026-04-30',
				description: 'DD SQUARE UK',
				paidInPence: 0,
				withdrawnPence: 5_000,
				flowType: 'Operating Expense',
				category: 'Fees & OpEx'
			},
			// May cleared transactions up to 2026-05-15
			{
				id: 'may-rev',
				txnDate: '2026-05-10',
				description: 'TYL CARD SETTLEMENT',
				paidInPence: 1_400_000,
				withdrawnPence: 0,
				flowType: 'Operating Income',
				category: 'Card Takings'
			},
			{
				id: 'may-biffa',
				txnDate: '2026-05-12',
				description: 'DD BIFFA WASTE',
				paidInPence: 0,
				withdrawnPence: 20_000,
				flowType: 'Operating Expense',
				category: 'Utilities & Waste'
			}
		];

		const model = deriveDataDrivenForecastModel({
			transactions: txns,
			recurringRules: rules,
			debts: [],
			asOfDate: '2026-05-15',
			openingBalancePence: 500_000
		});

		const stitch = model.currentMonthStitch!;
		expect(stitch).not.toBeNull();
		expect(stitch.daysElapsed).toBe(15);
		expect(stitch.daysRemaining).toBe(16);
		expect(stitch.daysInMonth).toBe(31);
		expect(stitch.actualClearedRevenuePence).toBe(1_400_000);
		expect(stitch.actualClearedOpExPence).toBe(20_000);
		// Only Octopus Energy (due May 25) should be injected — Square (early-settled Apr 30) and Biffa (paid May 12) skipped!
		expect(stitch.projectedUpcomingBillKeys).toEqual(['OCTOPUS ENERGY@2026-05-25']);
		expect(stitch.skippedAlreadyPaidBillKeys).toContain('SQUARE@2026-05-01');
		expect(stitch.skippedAlreadyPaidBillKeys).toContain('BIFFA WASTE@2026-05-12');
		expect(stitch.remainingRecurringBillsPence).toBe(150_000);
		// Pro-rated variable revenue for 16/31 days of £31,000 = £16,000
		expect(stitch.proratedVariableRevenuePence).toBe(1_600_000);
	});

	it('handles cold start (0 transactions, no rules) safely without NaN or division by zero', () => {
		const model = deriveDataDrivenForecastModel({
			transactions: [],
			recurringRules: [],
			debts: [],
			asOfDate: '2026-05-01',
			openingBalancePence: 0
		});
		expect(model.coldStartFallbackUsed).toBe(true);
		expect(model.baseMonths).toHaveLength(12);
		for (const m of model.baseMonths) {
			expect(Number.isFinite(m.projectedRevenue)).toBe(true);
			expect(Number.isFinite(m.openingBalance)).toBe(true);
			expect(m.projectedRevenue).toBe(0);
		}
	});
});

describe('computeForecastProjection & all 7 HYPOTHETICAL_PRESETS invariants', () => {
	const baseMonths = buildBaseMonths(2026, 12);

	it('runs all 7 canonical scenario presets with zero float drift and exact cumulative conservation', () => {
		expect(HYPOTHETICAL_PRESETS).toHaveLength(7);

		for (const preset of HYPOTHETICAL_PRESETS) {
			const rows = projectHypothetical(baseMonths, preset.levers);
			expect(rows).toHaveLength(12);

			const sumNetMovePence = rows.reduce((s, r) => s + poundsToPence(r.netCashMovement), 0);
			const openingPence = poundsToPence(rows[0]!.openingBalance);
			const closingPence = poundsToPence(rows.at(-1)!.closingBalance);
			expect(closingPence - openingPence).toBe(sumNetMovePence);

			for (const r of rows) {
				for (const val of [
					r.openingBalance,
					r.revenue,
					r.cogs,
					r.payroll,
					r.rent,
					r.utilities,
					r.hmrcAndVat,
					r.feesAndOpEx,
					r.debtService,
					r.totalOutflows,
					r.operatingCashProfit,
					r.directorDraw,
					r.netCashMovement,
					r.closingBalance
				]) {
					expect(Number.isFinite(val)).toBe(true);
					expect(Object.is(val, -0)).toBe(false);
				}
			}
		}
	});

	it('never shrinks fixed obligations (rent, debt service, fixed PAYE) when revenue drops', () => {
		const base = computeForecastProjection(baseMonths, {
			...DEFAULT_FORECAST_LEVERS,
			salesGrowthPct: 0,
			hmrcPayeMonthly: 2640,
			includeDebtService: true,
			debtServiceMonthly: 1200,
			directorDrawMonthly: 2300
		});

		const crashed = computeForecastProjection(baseMonths, {
			...DEFAULT_FORECAST_LEVERS,
			salesGrowthPct: -100,
			hmrcPayeMonthly: 2640,
			includeDebtService: true,
			debtServiceMonthly: 1200,
			directorDrawMonthly: 2300
		});

		for (let i = 0; i < 12; i++) {
			const b = base[i]!;
			const c = crashed[i]!;
			expect(c.revenue).toBe(0);
			expect(c.cogs).toBe(0);
			// Fixed obligations MUST stay intact even at -100% revenue!
			expect(c.rent).toBe(b.rent);
			expect(c.debtService).toBe(1200);
			expect(c.hmrcAndVat).toBeGreaterThanOrEqual(2640);
			expect(c.directorDraw).toBe(2300);
		}
	});

	it('applies growth multipliers flat relative to base months (never unintentionally compounded)', () => {
		const rows = computeForecastProjection(baseMonths, {
			...DEFAULT_FORECAST_LEVERS,
			salesGrowthPct: 10
		});
		// Every base month has 30,000 revenue -> every projected month must be 33,000 (not 33,000, 36,300, ...)
		for (const r of rows) {
			expect(r.revenue).toBe(33000);
		}
	});

	it('guards extreme boundary inputs (0%, -200%, +500%, NaN, Infinity, negative opening balance)', () => {
		const negStart = buildBaseMonths(2026, 12);
		negStart[0]!.openingBalance = -15250.55;

		const extreme = computeForecastProjection(negStart, {
			...DEFAULT_FORECAST_LEVERS,
			salesGrowthPct: -200,
			cogsPct: Number.NaN,
			payrollDeltaPct: Number.POSITIVE_INFINITY,
			quarterlyRent: 7000,
			directorDrawMonthly: -0
		});

		expect(extreme).toHaveLength(12);
		for (const r of extreme) {
			expect(r.revenue).toBe(0);
			expect(Number.isFinite(r.closingBalance)).toBe(true);
			expect(Object.is(r.directorDraw, -0)).toBe(false);
		}

		const spike = computeForecastProjection(negStart, {
			...DEFAULT_FORECAST_LEVERS,
			salesGrowthPct: 500
		});
		expect(spike[0]!.revenue).toBe(180000);

		expect(computeForecastProjection([], DEFAULT_FORECAST_LEVERS)).toEqual([]);
	});
});

describe('autoClassifyBankRow non-operating hygiene', () => {
	it('classifies internal transfers, credit-card settlements, and director drawings as Non-Operating', () => {
		const tfrOut = autoClassifyBankRow('INTERNAL TFR TO SAVINGS', 0, 2000);
		expect(tfrOut.flowType).toBe('Non-Operating Outflow');
		expect(tfrOut.costBehavior).toBe('Non-Operating');

		// Crucial regression check: inflow with "CREDIT CARD" must NOT classify as Operating Card Takings!
		const ccRefund = autoClassifyBankRow('CREDIT CARD PAYMENT REFUND', 500, 0);
		expect(ccRefund.flowType).toBe('Non-Operating Inflow');

		const amex = autoClassifyBankRow('DD AMEX CHARGE CARD SETTLEMENT', 0, 1400);
		expect(amex.flowType).toBe('Non-Operating Outflow');
		expect(amex.category).toBe('Credit Card Settlement');

		const draw = autoClassifyBankRow('DIRECTOR DRAWINGS', 0, 2300);
		expect(draw.flowType).toBe('Non-Operating Outflow');
		expect(draw.category).toBe('Director Drawings');
	});

	it('treats card settlements direction-aware without relying on a POS provider allowlist', () => {
		// Unlisted incoming hospitality acquirers must classify as Operating Income
		const takepayments = autoClassifyBankRow('TAKEPAYMENTS CARD SETTLEMENT', 1250.5, 0);
		expect(takepayments.flowType).toBe('Operating Income');
		expect(takepayments.category).toBe('Card Takings');
		expect(
			isNonOperatingOrTransfer({
				id: 'in-tp',
				txnDate: '2026-05-01',
				description: 'TAKEPAYMENTS CARD SETTLEMENT',
				paidInPence: 125050,
				withdrawnPence: 0,
				flowType: 'Operating Income',
				category: 'Card Takings'
			})
		).toBe(false);

		const elavon = autoClassifyBankRow('ELAVON MERCHANT SETTLEMENT', 890, 0);
		expect(elavon.flowType).toBe('Operating Income');
		expect(
			isNonOperatingOrTransfer({
				id: 'in-el',
				txnDate: '2026-05-02',
				description: 'ELAVON MERCHANT SETTLEMENT',
				paidInPence: 89000,
				withdrawnPence: 0,
				flowType: 'Operating Income',
				category: 'Card Takings'
			})
		).toBe(false);

		const cardnet = autoClassifyBankRow('LLOYDS CARDNET SETTLEMENT', 640, 0);
		expect(cardnet.flowType).toBe('Operating Income');

		const barclaycardIn = autoClassifyBankRow('BARCLAYCARD SETTLEMENT', 450, 0);
		expect(barclaycardIn.flowType).toBe('Operating Income');
		expect(
			isNonOperatingOrTransfer({
				id: 'in-bc',
				txnDate: '2026-05-03',
				description: 'BARCLAYCARD SETTLEMENT',
				paidInPence: 45000,
				withdrawnPence: 0,
				flowType: 'Operating Income',
				category: 'Card Takings'
			})
		).toBe(false);

		// Outgoing card settlement debits must classify as Non-Operating Outflow
		const debitCardBill = autoClassifyBankRow('CARD SETTLEMENT', 0, 1800);
		expect(debitCardBill.flowType).toBe('Non-Operating Outflow');
		expect(debitCardBill.category).toBe('Credit Card Settlement');
		expect(
			isNonOperatingOrTransfer({
				id: 'out-cs',
				txnDate: '2026-05-10',
				description: 'CARD SETTLEMENT',
				paidInPence: 0,
				withdrawnPence: 180000,
				flowType: 'Operating Expense',
				category: 'Fees & OpEx'
			})
		).toBe(true);

		const barclaycardOut = autoClassifyBankRow('DD BARCLAYCARD CARD SETTLEMENT', 0, 950);
		expect(barclaycardOut.flowType).toBe('Non-Operating Outflow');
		expect(
			isNonOperatingOrTransfer({
				id: 'out-bc',
				txnDate: '2026-05-12',
				description: 'DD BARCLAYCARD CARD SETTLEMENT',
				paidInPence: 0,
				withdrawnPence: 95000,
				flowType: 'Operating Expense',
				category: 'Fees & OpEx'
			})
		).toBe(true);
	});
});

describe('zeroed defaults, preset hydration & opening balance resolution', () => {
	const baseMonths = buildBaseMonths(2026, 12);

	it('resolves opening balance in strict priority order without dropping valid balances to 0', () => {
		// 1. Latest statement wins over transactions and baseMonths
		expect(
			resolveOpeningBalancePence({
				statements: [{ newBalancePence: 120_000 }, { newBalancePence: 450_000 }],
				transactions: [{ balancePence: 999_999, paidInPence: 10_000, withdrawnPence: 0 }],
				baseMonths
			})
		).toBe(450_000);

		// 2a. Latest transaction running balance when no statements exist
		expect(
			resolveOpeningBalancePence({
				statements: [],
				transactions: [
					{ balancePence: 100_000, paidInPence: 100_000, withdrawnPence: 0 },
					{ balancePence: 275_000, paidInPence: 200_000, withdrawnPence: 25_000 }
				],
				baseMonths
			})
		).toBe(275_000);

		// 2b. Cumulative net sum when transactions carry no running balance (all 0)
		expect(
			resolveOpeningBalancePence({
				statements: [],
				transactions: [
					{ balancePence: 0, paidInPence: 500_000, withdrawnPence: 120_000 },
					{ balancePence: 0, paidInPence: 200_000, withdrawnPence: 80_000 }
				],
				baseMonths
			})
		).toBe(500_000);

		// 3. Fallback to baseMonths[0].openingBalance
		expect(
			resolveOpeningBalancePence({
				statements: [],
				transactions: [],
				baseMonths
			})
		).toBe(1_000_000);

		// 4. Empty everything -> 0
		expect(
			resolveOpeningBalancePence({
				statements: [],
				transactions: [],
				baseMonths: []
			})
		).toBe(0);
	});

	it('preserves real baselines when organisation_settings.default_forecast_levers is empty or partial', () => {
		const withEmpty = resolveEffectiveForecastLevers({
			baseMonths,
			orgDefaults: {},
			activeDebtMonthly: 650
		});
		expect(withEmpty.quarterlyRent).toBe(7000);
		expect(withEmpty.electricityMonthly + withEmpty.utilitiesOtherMonthly).toBe(1900);
		expect(withEmpty.directorDrawMonthly).toBe(2300);
		expect(withEmpty.hmrcPayeMonthly).toBe(2640);
		expect(withEmpty.debtServiceMonthly).toBe(650);

		const withPartial = resolveEffectiveForecastLevers({
			baseMonths,
			orgDefaults: { cogsPct: 24 },
			activeDebtMonthly: 0
		});
		expect(withPartial.cogsPct).toBe(24);
		expect(withPartial.quarterlyRent).toBe(7000);
		expect(withPartial.directorDrawMonthly).toBe(2300);
		expect(withPartial.hmrcPayeMonthly).toBe(2640);

		const hydrated = hydrateHypotheticalPresets(baseMonths);
		expect(hydrated).toHaveLength(7);
		for (const preset of hydrated) {
			expect(preset.levers.quarterlyRent).toBe(7000);
			expect(preset.levers.utilitiesMonthly).toBe(1900);
			expect(preset.levers.directorDrawMonthly).toBe(2300);
		}
	});
});
