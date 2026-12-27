import { describe, expect, it } from 'vitest';
import {
	applyPluMappings,
	classifyPluName,
	detectDelimiter,
	parseMoneyToPence,
	parseTillProductExport,
	parseUkDateToIso
} from '../../src/lib/domain/till-parser';
import { generateSampleUkCafeTillCsv } from '../../src/lib/domain/till-fixtures';

describe('parseUkDateToIso & parseMoneyToPence', () => {
	it('parses ISO, UK slash, UK dash, and named-month dates and rejects invalid ones', () => {
		expect(parseUkDateToIso('2026-12-26')).toBe('2026-12-26');
		expect(parseUkDateToIso('26/12/2026')).toBe('2026-12-26');
		expect(parseUkDateToIso('5/4/26')).toBe('2026-04-05');
		expect(parseUkDateToIso('20-Dec-2026')).toBe('2026-12-20');
		expect(parseUkDateToIso('03 Jan 2027')).toBe('2027-01-03');
		expect(parseUkDateToIso('20/12/2026 09:45:00')).toBe('2026-12-20');
		expect(parseUkDateToIso('31/02/2026')).toBeNull();
		expect(parseUkDateToIso('not-a-date')).toBeNull();
	});

	it('parses currency strings safely into integer pence', () => {
		expect(parseMoneyToPence('£142.80')).toBe(14280);
		expect(parseMoneyToPence('1,234.56')).toBe(123456);
		expect(parseMoneyToPence('GBP 3.40')).toBe(340);
		expect(parseMoneyToPence('')).toBe(0);
		expect(parseMoneyToPence('-10.00')).toBe(0);
	});
});

describe('parseTillProductExport', () => {
	it('auto-detects comma, semicolon, and tab delimiters', () => {
		expect(detectDelimiter(['Date,Product,Qty,Net', '20/12/2026,Latte,10,35.00'])).toBe(',');
		expect(detectDelimiter(['Date;Product;Qty;Net', '20/12/2026;Latte;10;35.00'])).toBe(';');
		expect(detectDelimiter(['Date\tProduct\tQty\tNet', '20/12/2026\tLatte\t10\t35.00'])).toBe('\t');
	});

	it('handles BOM, preamble lines, UK dates, £ currency, quoted fields, and skips totals', () => {
		const raw = [
			'\uFEFFSpill The Beans - Product Sales Export',
			'Period: Dec 2026',
			'',
			'Trading Date;Product Name;Qty Sold;Net Sales',
			'20/12/2026;"Flat White, Reg";42;£142.80',
			'20/12/2026;Flat White, Reg;8;£27.20',
			'20/12/2026;Lrg Oat Latte;15;£64.50',
			'Grand Total;;65;£234.50',
			'VAT;;0;£39.08'
		].join('\r\n');

		const res = parseTillProductExport(raw);
		expect(res.errors).toHaveLength(0);
		expect(res.delimiter).toBe(';');
		expect(res.dateRangeStart).toBe('2026-12-20');
		expect(res.dateRangeEnd).toBe('2026-12-20');
		expect(res.rows).toHaveLength(2);

		const fw = res.rows.find((r) => r.normalizedPluName === 'flat white, reg');
		expect(fw?.unitsSold).toBe(50);
		expect(fw?.netSalesPence).toBe(17000);
		expect(res.skippedRows).toBe(2);
	});

	it('supports single-day exports without a date column when fallbackDate is supplied', () => {
		const tsv = 'PLU\tQuantity\tAmount\nCappuccino\t30\t105.00\n';
		const missing = parseTillProductExport(tsv);
		expect(missing.rows).toHaveLength(0);
		expect(missing.errors[0]).toMatch(/date column/i);

		const withFallback = parseTillProductExport(tsv, { fallbackDate: '2026-12-21' });
		expect(withFallback.rows).toHaveLength(1);
		expect(withFallback.rows[0]?.saleDate).toBe('2026-12-21');
	});
});

describe('classifyPluName & applyPluMappings', () => {
	it('prioritises alt-milk coffees over dairy coffees and assigns cup multipliers', () => {
		expect(classifyPluName('Lrg Oat Latte')).toMatchObject({
			categoryKey: 'coffee_alt_milk',
			milkMultiplier: 1.35
		});
		expect(classifyPluName('Soya Flat White')).toMatchObject({
			categoryKey: 'coffee_alt_milk',
			milkMultiplier: 1.0
		});
		expect(classifyPluName('Flat White Reg')).toMatchObject({
			categoryKey: 'coffee_dairy',
			milkMultiplier: 1.0
		});
		expect(classifyPluName('Cortado')).toMatchObject({
			categoryKey: 'coffee_dairy',
			milkMultiplier: 0.6
		});
		expect(classifyPluName('12oz Cappuccino')).toMatchObject({
			categoryKey: 'coffee_dairy',
			milkMultiplier: 1.35
		});
		expect(classifyPluName('Double Espresso')).toMatchObject({
			categoryKey: 'coffee_black',
			milkMultiplier: 0
		});
		expect(classifyPluName('All Butter Croissant')).toMatchObject({
			categoryKey: 'pastries_bakery'
		});
		expect(classifyPluName('Bacon Roll')).toMatchObject({
			categoryKey: 'hot_kitchen'
		});
		expect(classifyPluName('English Breakfast Tea')).toMatchObject({
			categoryKey: 'tea_soft'
		});
		expect(classifyPluName('Mystery Special #4')).toBeNull();
	});

	it('applies saved rules first and routes unknown items to unmapped queue', () => {
		const csv = generateSampleUkCafeTillCsv('2026-12-26', 1);
		const parsed = parseTillProductExport(csv);
		const applied = applyPluMappings(parsed.rows, [
			{
				normalizedPluName: 'house yuzu tonic',
				matchMode: 'exact',
				categoryKey: 'tea_soft',
				milkMultiplier: 0
			}
		]);

		expect(applied.unmappedPlus.map((u) => u.normalizedPluName)).toEqual(['mystery special #4']);
		expect(applied.categoryDailyTotals.length).toBeGreaterThan(0);
	});
});
