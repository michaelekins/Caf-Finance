import { describe, expect, it } from 'vitest';
import {
	buildOrderDispatchLinks,
	calculateImplicitYieldRatio,
	calculateOrderSuggestion,
	calculateParNudgeHint,
	calculateRollingCogsPercent,
	calculateSmartParRecommendation,
	calculateSpendRatio,
	calculateStockValuationPence,
	calculateTillPriceBumpAdvice,
	detectPriceCreep,
	formatPence,
	formatSupplierOrderMessage,
	formatTillPriceUpdateBrief,
	gbpToPence,
	getDefaultDeliveryWindow,
	normalizeUkPhoneDigits,
	roundUpToUkTillIncrementPence,
	scaleParForVolumeTier,
	STARTER_CAFE_ITEMS
} from '../../src/lib/server/inventory/calculations';

describe('calculateOrderSuggestion', () => {
	it('suggests exact ceiling packs from zero stock', () => {
		const res = calculateOrderSuggestion({ onHandUnits: 0, targetParUnits: 25, packSize: 6 });
		expect(res).toEqual({
			deficitUnits: 25,
			suggestedPacks: 5,
			projectedPostOrderUnits: 30
		});
	});

	it('returns zero packs when stock is at or over par', () => {
		expect(calculateOrderSuggestion({ onHandUnits: 12, targetParUnits: 12, packSize: 6 })).toEqual({
			deficitUnits: 0,
			suggestedPacks: 0,
			projectedPostOrderUnits: 12
		});
		expect(calculateOrderSuggestion({ onHandUnits: 20, targetParUnits: 12, packSize: 6 })).toEqual({
			deficitUnits: 0,
			suggestedPacks: 0,
			projectedPostOrderUnits: 20
		});
	});

	it('handles fractional pack sizes and avoids floating-point off-by-one', () => {
		const exact = calculateOrderSuggestion({
			onHandUnits: 0.3,
			targetParUnits: 0.9,
			packSize: 0.2
		});
		expect(exact.deficitUnits).toBe(0.6);
		expect(exact.suggestedPacks).toBe(3);
		expect(exact.projectedPostOrderUnits).toBe(0.9);

		const partial = calculateOrderSuggestion({
			onHandUnits: 0.2,
			targetParUnits: 1,
			packSize: 0.3
		});
		expect(partial.deficitUnits).toBe(0.8);
		expect(partial.suggestedPacks).toBe(3);
		expect(partial.projectedPostOrderUnits).toBe(1.1);
	});

	it('guards against negative or invalid pack sizes and on-hand values', () => {
		const res = calculateOrderSuggestion({ onHandUnits: -5, targetParUnits: 10, packSize: 0 });
		expect(res).toEqual({
			deficitUnits: 10,
			suggestedPacks: 10,
			projectedPostOrderUnits: 10
		});
	});
});

describe('calculateStockValuationPence', () => {
	it('computes integer-pence valuation from shelf units and pack sizes', () => {
		const total = calculateStockValuationPence([
			{ onHandUnits: 10, packSize: 2, unitCostPence: 165 }, // 5 packs * 165p = 825p
			{ onHandUnits: 3, packSize: 6, unitCostPence: 1080 }, // 0.5 pack * 1080p = 540p
			{ onHandUnits: 0, packSize: 1, unitCostPence: 1650 } // 0p
		]);
		expect(total).toBe(1365);
	});
});

describe('calculateRollingCogsPercent', () => {
	it('classifies healthy UK café band (<= 32%)', () => {
		const res = calculateRollingCogsPercent({
			openingStockPence: 100_000,
			purchasesPence: 300_000,
			closingStockPence: 120_000,
			netSalesPence: 1_000_000,
			snapshotCount: 3
		});
		expect(res).toEqual({
			cogsPence: 280_000,
			cogsPercent: 28,
			grossMarginPercent: 72,
			status: 'healthy'
		});
	});

	it('classifies watch (>32% to 36%) and high (>36%) bands', () => {
		const watch = calculateRollingCogsPercent({
			openingStockPence: 100_000,
			purchasesPence: 340_000,
			closingStockPence: 100_000,
			netSalesPence: 1_000_000,
			snapshotCount: 2
		});
		expect(watch.status).toBe('watch');
		expect(watch.cogsPercent).toBe(34);
		expect(watch.grossMarginPercent).toBe(66);

		const high = calculateRollingCogsPercent({
			openingStockPence: 100_000,
			purchasesPence: 380_000,
			closingStockPence: 100_000,
			netSalesPence: 1_000_000,
			snapshotCount: 2
		});
		expect(high.status).toBe('high');
		expect(high.cogsPercent).toBe(38);
	});

	it('guards zero net sales and fewer than 2 stock snapshots', () => {
		const zeroSales = calculateRollingCogsPercent({
			openingStockPence: 50_000,
			purchasesPence: 100_000,
			closingStockPence: 40_000,
			netSalesPence: 0,
			snapshotCount: 4
		});
		expect(zeroSales.status).toBe('insufficient_data');
		expect(zeroSales.cogsPercent).toBeNull();

		const oneSnap = calculateRollingCogsPercent({
			openingStockPence: 50_000,
			purchasesPence: 100_000,
			closingStockPence: 40_000,
			netSalesPence: 500_000,
			snapshotCount: 1
		});
		expect(oneSnap.status).toBe('insufficient_data');
		expect(oneSnap.cogsPercent).toBeNull();
	});
});

describe('detectPriceCreep', () => {
	it('triggers alert at exact 3.0% boundary and not at 2.99%', () => {
		const exact = detectPriceCreep({
			previousCostPence: 1000,
			newCostPence: 1030,
			avgWeeklyPacks: 10
		});
		expect(exact.isAlert).toBe(true);
		expect(exact.pctChange).toBe(3);
		expect(exact.weeklyImpactPence).toBe(300);
		expect(exact.annualisedImpactPence).toBe(15_600);
		expect(exact.monthlyImpactPence).toBe(1300);

		const below = detectPriceCreep({
			previousCostPence: 10000,
			newCostPence: 10299,
			avgWeeklyPacks: 10
		});
		expect(below.isAlert).toBe(false);
		expect(below.pctChange).toBe(2.99);
	});

	it('does not alert on price reductions or zero prior cost', () => {
		expect(
			detectPriceCreep({ previousCostPence: 1000, newCostPence: 900, avgWeeklyPacks: 5 }).isAlert
		).toBe(false);
		expect(
			detectPriceCreep({ previousCostPence: 0, newCostPence: 500, avgWeeklyPacks: 5 })
		).toEqual({
			isAlert: false,
			deltaPence: 0,
			pctChange: 0,
			weeklyImpactPence: 0,
			monthlyImpactPence: 0,
			annualisedImpactPence: 0
		});
	});
});

describe('formatSupplierOrderMessage', () => {
	it('omits zero-quantity lines and includes summary and notes', () => {
		const msg = formatSupplierOrderMessage({
			supplierName: 'Grahams Dairy',
			cafeName: 'Spill The Beans — Battlefield',
			deliveryWindowLabel: 'Thu–Sun',
			lines: [
				{ itemName: 'Whole Milk 2L', packLabel: '2L bottle', orderedPacks: 12 },
				{ itemName: 'Skimmed Milk 2L', packLabel: '2L bottle', orderedPacks: 0 },
				{ itemName: 'Oat Milk 1L', packLabel: 'case of 6 × 1L', orderedPacks: 3 }
			],
			notes: 'Back porch before 7am'
		});

		expect(msg).toContain('Hi Grahams Dairy,');
		expect(msg).toContain('Order for Spill The Beans — Battlefield (Thu–Sun):');
		expect(msg).toContain('- 12 x Whole Milk 2L (2L bottle)');
		expect(msg).toContain('- 3 x Oat Milk 1L (case of 6 × 1L)');
		expect(msg).not.toContain('Skimmed Milk');
		expect(msg).toContain('Total: 15 packs across 2 items.');
		expect(msg).toContain('Notes: Back porch before 7am');
	});

	it('returns empty string when nothing is ordered', () => {
		const msg = formatSupplierOrderMessage({
			supplierName: 'Grahams',
			cafeName: 'Spill The Beans',
			deliveryWindowLabel: 'Mon–Wed',
			lines: [{ itemName: 'Whole Milk 2L', packLabel: '2L bottle', orderedPacks: 0 }]
		});
		expect(msg).toBe('');
	});
});

describe('helpers & starter set', () => {
	it('normalises UK phone numbers and builds dispatch links', () => {
		expect(normalizeUkPhoneDigits('07700 900123')).toBe('447700900123');
		const links = buildOrderDispatchLinks({
			phone: '07700 900123',
			email: 'orders@example.com',
			subject: 'Order',
			message: 'Hi there'
		});
		expect(links.whatsappUrl).toContain('https://wa.me/447700900123?text=');
		expect(links.mailtoUrl).toContain('mailto:orders%40example.com?');
		expect(links.smsUrl).toContain('sms:07700900123?body=');
	});

	it('defaults delivery cover windows cleanly by weekday', () => {
		expect(getDefaultDeliveryWindow(0).windowKey).toBe('mon_wed');
		expect(getDefaultDeliveryWindow(1).windowKey).toBe('mon_wed');
		expect(getDefaultDeliveryWindow(2).windowKey).toBe('mon_wed');
		expect(getDefaultDeliveryWindow(3).windowKey).toBe('thu_sun');
		expect(getDefaultDeliveryWindow(6).windowKey).toBe('thu_sun');
	});

	it('computes spend ratio and handles zero division', () => {
		expect(
			calculateSpendRatio({
				spendPence: 28_000,
				netSalesPence: 100_000,
				unitsOrdered: 24,
				coffeeDrinksUnits: 200
			})
		).toEqual({
			spendPer1000GbpSalesPence: 28_000,
			unitsPer100CoffeeDrinks: 12
		});
		expect(calculateSpendRatio({ spendPence: 10_000, netSalesPence: 0 })).toEqual({
			spendPer1000GbpSalesPence: null,
			unitsPer100CoffeeDrinks: null
		});
	});

	it('computes subtle par nudge hints', () => {
		const up = calculateParNudgeHint({
			targetParUnits: 20,
			packSize: 2,
			avgOrderedPacksPerWindow: 13,
			salesTrendFactor: 1
		});
		expect(up?.direction).toBe('increase');
		expect(up?.suggestedParUnits).toBe(26);

		const steady = calculateParNudgeHint({
			targetParUnits: 20,
			packSize: 2,
			avgOrderedPacksPerWindow: 10,
			salesTrendFactor: 1
		});
		expect(steady).toBeNull();
	});

	it('converts pounds and formats integer pence safely', () => {
		expect(gbpToPence('16.50')).toBe(1650);
		expect(gbpToPence('£1,234.56')).toBe(123456);
		expect(formatPence(1650)).toBe('£16.50');
		expect(formatPence(-250)).toBe('-£2.50');
		expect(formatPence(123456, { signed: true })).toBe('+£1,234.56');
		expect(STARTER_CAFE_ITEMS.length).toBeGreaterThanOrEqual(9);
	});
});

describe('Smart Par recommendations, implicit yield & price-bump advisor', () => {
	it('suppresses nudges under low confidence or <10% delta and surfaces strong trends', () => {
		const low = calculateSmartParRecommendation({
			windowKey: 'thu_sun',
			currentParUnits: 40,
			packSize: 2,
			baseUnit: 'L',
			weeksOfOrderData: 1,
			avgOrderedUnitsPerWindow: 50,
			weeksOfTillData: 1,
			avgCategorySalesPerWindow: 220,
			priorCategorySalesPerWindow: 180
		});
		expect(low.confidence).toBe('low');
		expect(low.shouldNudge).toBe(false);

		const tiny = calculateSmartParRecommendation({
			windowKey: 'mon_wed',
			currentParUnits: 40,
			packSize: 2,
			baseUnit: 'L',
			weeksOfOrderData: 4,
			avgOrderedUnitsPerWindow: 38,
			weeksOfTillData: 4,
			avgCategorySalesPerWindow: 103,
			priorCategorySalesPerWindow: 100
		});
		expect(tiny.confidence).toBe('high');
		expect(tiny.shouldNudge).toBe(false);

		const strong = calculateSmartParRecommendation({
			windowKey: 'thu_sun',
			currentParUnits: 40,
			packSize: 2,
			baseUnit: 'L',
			weeksOfOrderData: 4,
			avgOrderedUnitsPerWindow: 48,
			weeksOfTillData: 6,
			avgCategorySalesPerWindow: 228,
			priorCategorySalesPerWindow: 190,
			linkedCategoryLabel: 'dairy coffees'
		});
		expect(strong.confidence).toBe('high');
		expect(strong.shouldNudge).toBe(true);
		expect(strong.recommendedParUnits).toBe(48);
		expect(strong.reason).toContain('dairy coffees');
	});

	it('classifies implicit yield ratios for stock delta and ordered proxy modes', () => {
		const healthy = calculateImplicitYieldRatio({
			openingOnHandUnits: 20,
			orderedUnits: 40,
			closingOnHandUnits: 18,
			hasStockSnapshots: true,
			linkedSalesUnits: 200,
			benchmarkMinPer100: 18,
			benchmarkMaxPer100: 23,
			packSize: 2,
			unitCostPence: 165,
			weeksCovered: 2
		});
		expect(healthy.basis).toBe('stock_delta');
		expect(healthy.actualPer100).toBe(21);
		expect(healthy.status).toBe('healthy');
		expect(healthy.estimatedWeeklyLeakagePence).toBe(0);

		const waste = calculateImplicitYieldRatio({
			openingOnHandUnits: 0,
			orderedUnits: 60,
			closingOnHandUnits: 0,
			hasStockSnapshots: false,
			linkedSalesUnits: 200,
			benchmarkMinPer100: 18,
			benchmarkMaxPer100: 23,
			packSize: 2,
			unitCostPence: 200,
			weeksCovered: 2
		});
		expect(waste.basis).toBe('ordered_proxy');
		expect(waste.actualPer100).toBe(30);
		expect(waste.status).toBe('high_waste');
		expect(waste.excessUnits).toBe(14);
		expect(waste.estimatedWeeklyLeakagePence).toBe(700);

		const noSales = calculateImplicitYieldRatio({
			openingOnHandUnits: 10,
			orderedUnits: 20,
			closingOnHandUnits: 5,
			hasStockSnapshots: true,
			linkedSalesUnits: 0,
			benchmarkMinPer100: 18,
			benchmarkMaxPer100: 23,
			packSize: 2,
			unitCostPence: 165,
			weeksCovered: 4
		});
		expect(noSales.status).toBe('insufficient_data');
	});

	it('rounds menu bumps to clean UK till increments and formats copyable brief', () => {
		expect(roundUpToUkTillIncrementPence(6)).toBe(10);
		expect(roundUpToUkTillIncrementPence(14)).toBe(15);
		expect(roundUpToUkTillIncrementPence(18)).toBe(20);
		expect(roundUpToUkTillIncrementPence(42)).toBe(50);

		const advice = calculateTillPriceBumpAdvice({
			itemName: 'Whole Milk 2L',
			supplierName: 'Grahams',
			previousCostPence: 165,
			newCostPence: 195,
			pctChange: 18.2,
			servingsPerPack: 10,
			avgWeeklyPacks: 20,
			targetGrossMarginPct: 70
		});
		expect(advice.extraCostPerServingPence).toBe(3);
		expect(advice.suggestedMenuBumpPence).toBe(10);
		expect(advice.annualisedMarginProtectedPence).toBe(10 * 200 * 52);

		const brief = formatTillPriceUpdateBrief({
			cafeName: 'Spill The Beans',
			branchName: 'battlefield',
			dateIso: '2026-12-26',
			targetGrossMarginPct: 70,
			items: [advice]
		});
		expect(brief).toContain('Whole Milk 2L');
		expect(brief).toContain('£0.10');
		expect(brief).toContain('read-only advisory');
	});

	it('scales starter pars cleanly to pack multiples across café volume tiers', () => {
		expect(scaleParForVolumeTier(36, 2, 'quiet')).toBe(24);
		expect(scaleParForVolumeTier(36, 2, 'steady')).toBe(36);
		expect(scaleParForVolumeTier(36, 2, 'busy')).toBe(58);
	});
});
