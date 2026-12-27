/**
 * Pure, zero-dependency UK EPOS / Sage / Square / Zettle / ICRTouch / Goodtill
 * PLU product export parser & deterministic UK café classifier.
 *
 * Strictly pure, synchronous, zero I/O, zero `any`.
 */

export type TillPluCategoryKey =
	| 'coffee_dairy'
	| 'coffee_alt_milk'
	| 'coffee_black'
	| 'tea_soft'
	| 'pastries_bakery'
	| 'hot_kitchen'
	| 'retail_packaged'
	| 'ignore';

export const TILL_PLU_CATEGORIES: ReadonlyArray<{
	key: TillPluCategoryKey;
	label: string;
	shortLabel: string;
	usesMilk: boolean;
}> = [
	{ key: 'coffee_dairy', label: 'Coffee (Dairy Milk)', shortLabel: 'Dairy Coffee', usesMilk: true },
	{
		key: 'coffee_alt_milk',
		label: 'Coffee (Oat / Alt Milk)',
		shortLabel: 'Alt-Milk Coffee',
		usesMilk: true
	},
	{
		key: 'coffee_black',
		label: 'Black Coffee & Espresso',
		shortLabel: 'Black Coffee',
		usesMilk: false
	},
	{ key: 'tea_soft', label: 'Tea & Soft Drinks', shortLabel: 'Tea / Soft', usesMilk: false },
	{ key: 'pastries_bakery', label: 'Pastries & Bakery', shortLabel: 'Bakery', usesMilk: false },
	{ key: 'hot_kitchen', label: 'Hot Kitchen & Brunch', shortLabel: 'Kitchen', usesMilk: false },
	{ key: 'retail_packaged', label: 'Retail & Packaged', shortLabel: 'Retail', usesMilk: false },
	{ key: 'ignore', label: 'Ignore / Non-Stock', shortLabel: 'Ignore', usesMilk: false }
];

const MONTH_MAP: Record<string, string> = {
	jan: '01',
	feb: '02',
	mar: '03',
	apr: '04',
	may: '05',
	jun: '06',
	jul: '07',
	aug: '08',
	sep: '09',
	sept: '09',
	oct: '10',
	nov: '11',
	dec: '12'
};

export function normalizePluName(raw: string): string {
	return raw
		.replace(/^\uFEFF/, '')
		.trim()
		.toLowerCase()
		.replace(/\s+/g, ' ');
}

function isValidCalendarDate(year: number, month: number, day: number): boolean {
	if (year < 1990 || year > 2100 || month < 1 || month > 12 || day < 1 || day > 31) return false;
	const dt = new Date(Date.UTC(year, month - 1, day));
	return dt.getUTCFullYear() === year && dt.getUTCMonth() === month - 1 && dt.getUTCDate() === day;
}

/**
 * Parses UK/ISO dates: `YYYY-MM-DD`, `DD/MM/YYYY`, `DD-MM-YYYY`, `DD-MMM-YYYY`, `DD MMM YYYY`.
 */
export function parseUkDateToIso(raw: string): string | null {
	const clean = raw
		.trim()
		.replace(/^["']|["']$/g, '')
		.trim();
	if (!clean) return null;

	// Strip trailing time portion if present (e.g. "20/12/2026 09:15:00" or "2026-12-20T09:15:00Z")
	const datePart = (clean.split(/[T ]/)[0] ?? clean).trim();

	// 1. ISO YYYY-MM-DD or YYYY/MM/DD
	const isoMatch = datePart.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})$/);
	if (isoMatch) {
		const y = Number(isoMatch[1]);
		const m = Number(isoMatch[2]);
		const d = Number(isoMatch[3]);
		if (!isValidCalendarDate(y, m, d)) return null;
		return `${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
	}

	// 2. UK DD/MM/YYYY or DD-MM-YYYY
	const ukMatch = datePart.match(/^(\d{1,2})[-/](\d{1,2})[-/](\d{2,4})$/);
	if (ukMatch) {
		const d = Number(ukMatch[1]);
		const m = Number(ukMatch[2]);
		let y = Number(ukMatch[3]);
		if (y < 100) y += 2000;
		if (!isValidCalendarDate(y, m, d)) return null;
		return `${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
	}

	// 3. DD-MMM-YYYY or DD MMM YYYY (e.g. 20-Dec-2026, 20 Dec 2026)
	const namedMatch = clean.match(/^(\d{1,2})[-\s]([A-Za-z]{3,4})[-\s](\d{2,4})$/);
	if (namedMatch) {
		const d = Number(namedMatch[1]);
		const monStr = (namedMatch[2] ?? '').toLowerCase();
		const monIso = MONTH_MAP[monStr];
		if (!monIso) return null;
		let y = Number(namedMatch[3]);
		if (y < 100) y += 2000;
		const m = Number(monIso);
		if (!isValidCalendarDate(y, m, d)) return null;
		return `${String(y).padStart(4, '0')}-${monIso}-${String(d).padStart(2, '0')}`;
	}

	return null;
}

export function parseMoneyToPence(raw: string): number {
	const clean = raw
		.replace(/[£$€,\s]/g, '')
		.replace(/GBP/gi, '')
		.trim();
	if (!clean) return 0;
	const parsed = Number(clean);
	if (!Number.isFinite(parsed) || parsed < 0) return 0;
	return Math.round(parsed * 100);
}

export function parseQty(raw: string): number {
	const clean = raw.replace(/[,\s]/g, '').trim();
	if (!clean) return 0;
	const parsed = Number(clean);
	if (!Number.isFinite(parsed) || parsed < 0) return 0;
	return Math.round(parsed);
}

export function detectDelimiter(lines: readonly string[]): ',' | ';' | '\t' {
	const sample = lines.slice(0, 10);
	const counts = {
		',': 0,
		';': 0,
		'\t': 0
	};
	for (const line of sample) {
		if (!line.trim()) continue;
		let inQuotes = false;
		for (let i = 0; i < line.length; i++) {
			const ch = line[i];
			if (ch === '"') {
				inQuotes = !inQuotes;
			} else if (!inQuotes) {
				if (ch === ',') counts[',']++;
				else if (ch === ';') counts[';']++;
				else if (ch === '\t') counts['\t']++;
			}
		}
	}
	if (counts['\t'] >= counts[','] && counts['\t'] >= counts[';'] && counts['\t'] > 0) return '\t';
	if (counts[';'] > counts[',']) return ';';
	return ',';
}

export function splitDelimitedLine(line: string, delimiter: ',' | ';' | '\t'): string[] {
	const fields: string[] = [];
	let current = '';
	let inQuotes = false;

	for (let i = 0; i < line.length; i++) {
		const ch = line[i]!;
		if (ch === '"') {
			if (inQuotes && line[i + 1] === '"') {
				current += '"';
				i++;
			} else {
				inQuotes = !inQuotes;
			}
		} else if (ch === delimiter && !inQuotes) {
			fields.push(current.trim());
			current = '';
		} else {
			current += ch;
		}
	}
	fields.push(current.trim());
	return fields;
}

const DATE_ALIASES = ['date', 'sale_date', 'trading_date', 'business_date', 'day'];
const ITEM_ALIASES = [
	'plu',
	'plu_name',
	'item',
	'product',
	'product_name',
	'description',
	'menu_item',
	'item_name',
	'name'
];
const QTY_ALIASES = ['qty', 'quantity', 'units', 'units_sold', 'count', 'sold', 'total_qty'];
const NET_ALIASES = [
	'net',
	'net_sales',
	'net_amount',
	'total_net',
	'sales',
	'amount',
	'gross',
	'gross_sales',
	'total'
];

function normalizeHeader(raw: string): string {
	return raw
		.replace(/^\uFEFF/, '')
		.trim()
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, '_')
		.replace(/^_+|_+$/g, '');
}

function findHeaderIndex(headers: readonly string[], aliases: readonly string[]): number {
	for (const alias of aliases) {
		const exact = headers.indexOf(alias);
		if (exact !== -1) return exact;
	}
	for (const alias of aliases) {
		const partial = headers.findIndex((h) => h.includes(alias));
		if (partial !== -1) return partial;
	}
	return -1;
}

function isSummaryOrFooterLabel(label: string): boolean {
	const norm = normalizePluName(label);
	if (!norm) return true;
	return (
		norm === 'total' ||
		norm === 'totals' ||
		norm === 'grand total' ||
		norm === 'subtotal' ||
		norm === 'sub total' ||
		norm === 'sub-total' ||
		norm === 'vat' ||
		norm === 'vat total' ||
		norm === 'report total' ||
		norm.startsWith('total ') ||
		norm.startsWith('subtotal ') ||
		norm.startsWith('grand total') ||
		norm.startsWith('summary')
	);
}

export interface ParsedTillRow {
	saleDate: string;
	rawPluName: string;
	normalizedPluName: string;
	unitsSold: number;
	netSalesPence: number;
}

export interface ParsedTillExportResult {
	delimiter: ',' | ';' | '\t';
	headersFound: string[];
	rows: ParsedTillRow[];
	skippedRows: number;
	dateRangeStart: string | null;
	dateRangeEnd: string | null;
	errors: string[];
}

export function parseTillProductExport(
	rawText: string,
	options?: { fallbackDate?: string | null }
): ParsedTillExportResult {
	const cleaned = rawText.replace(/^\uFEFF/, '');
	const allLines = cleaned.split(/\r?\n/);
	const nonEmptyLines = allLines.filter((l) => l.trim().length > 0);
	const errors: string[] = [];

	if (nonEmptyLines.length === 0) {
		return {
			delimiter: ',',
			headersFound: [],
			rows: [],
			skippedRows: 0,
			dateRangeStart: null,
			dateRangeEnd: null,
			errors: ['Export file is empty.']
		};
	}

	const delimiter = detectDelimiter(nonEmptyLines);

	// Scan first 12 lines to locate the true header row (handles Sage/ICRTouch report titles above headers)
	let headerLineIdx = -1;
	let headersNorm: string[] = [];
	let itemIdx = -1;
	let qtyIdx = -1;
	let dateIdx = -1;
	let netIdx = -1;

	const scanLimit = Math.min(12, nonEmptyLines.length);
	for (let i = 0; i < scanLimit; i++) {
		const cols = splitDelimitedLine(nonEmptyLines[i]!, delimiter);
		const norm = cols.map(normalizeHeader);
		const candidateItem = findHeaderIndex(norm, ITEM_ALIASES);
		const candidateQty = findHeaderIndex(norm, QTY_ALIASES);
		if (candidateItem !== -1 && candidateQty !== -1) {
			headerLineIdx = i;
			headersNorm = norm;
			itemIdx = candidateItem;
			qtyIdx = candidateQty;
			dateIdx = findHeaderIndex(norm, DATE_ALIASES);
			netIdx = findHeaderIndex(norm, NET_ALIASES);
			break;
		}
	}

	if (headerLineIdx === -1) {
		return {
			delimiter,
			headersFound: splitDelimitedLine(nonEmptyLines[0]!, delimiter),
			rows: [],
			skippedRows: nonEmptyLines.length,
			dateRangeStart: null,
			dateRangeEnd: null,
			errors: ['Could not find required product/PLU and quantity columns in export header.']
		};
	}

	const fallbackIso = options?.fallbackDate ? parseUkDateToIso(options.fallbackDate) : null;
	if (dateIdx === -1 && !fallbackIso) {
		return {
			delimiter,
			headersFound: headersNorm,
			rows: [],
			skippedRows: nonEmptyLines.length - headerLineIdx - 1,
			dateRangeStart: null,
			dateRangeEnd: null,
			errors: [
				'No date column found in file. Pass a trading date override (YYYY-MM-DD) for single-day exports.'
			]
		};
	}

	const aggregated = new Map<string, ParsedTillRow>();
	let skippedRows = 0;

	for (let i = headerLineIdx + 1; i < nonEmptyLines.length; i++) {
		const cols = splitDelimitedLine(nonEmptyLines[i]!, delimiter);
		const rawName = (cols[itemIdx] ?? '').trim();
		if (isSummaryOrFooterLabel(rawName)) {
			skippedRows++;
			continue;
		}

		const rawDate = dateIdx !== -1 ? (cols[dateIdx] ?? '') : '';
		const saleDate = dateIdx !== -1 ? parseUkDateToIso(rawDate) : fallbackIso;
		if (!saleDate) {
			if (isSummaryOrFooterLabel(cols[0] ?? '')) {
				skippedRows++;
				continue;
			}
			skippedRows++;
			continue;
		}

		const unitsSold = parseQty(cols[qtyIdx] ?? '0');
		const netSalesPence = netIdx !== -1 ? parseMoneyToPence(cols[netIdx] ?? '0') : 0;
		if (unitsSold <= 0 && netSalesPence <= 0) {
			skippedRows++;
			continue;
		}

		const normalizedPluName = normalizePluName(rawName);
		const aggKey = `${saleDate}::${normalizedPluName}`;
		const existing = aggregated.get(aggKey);
		if (existing) {
			existing.unitsSold += unitsSold;
			existing.netSalesPence += netSalesPence;
		} else {
			aggregated.set(aggKey, {
				saleDate,
				rawPluName: rawName,
				normalizedPluName,
				unitsSold,
				netSalesPence
			});
		}
	}

	const rows = [...aggregated.values()].sort((a, b) =>
		a.saleDate === b.saleDate
			? a.normalizedPluName.localeCompare(b.normalizedPluName)
			: a.saleDate.localeCompare(b.saleDate)
	);

	const dateRangeStart = rows[0]?.saleDate ?? null;
	const dateRangeEnd = rows[rows.length - 1]?.saleDate ?? null;

	return {
		delimiter,
		headersFound: headersNorm,
		rows,
		skippedRows,
		dateRangeStart,
		dateRangeEnd,
		errors
	};
}

export interface PluClassification {
	categoryKey: TillPluCategoryKey;
	milkMultiplier: number;
	reason: string;
}

const ALT_MILK_RE = /\b(oat|oatly|soya|soy|almond|coconut|plant|minor figures)\b/i;
const MILKY_COFFEE_RE =
	/\b(latte|flat\s*white|fw|cappuccino|capp|mocha|cortado|piccolo|macchiato|chai|babyccino|hot\s*choc(?:olate)?)\b/i;
const BLACK_COFFEE_RE =
	/\b(americano|espresso|long\s*black|batch\s*brew|filter|v60|pour\s*over|ristretto|lungo|cold\s*brew)\b/i;
const BAKERY_RE =
	/\b(croissant|pain\s*au|danish|cinnamon|muffin|brownie|scone|cake|traybake|flapjack|sourdough|toast|pastry|bun|cookie|shortbread|loaf|bagel|brioche)\b/i;
const KITCHEN_RE =
	/\b(bacon|sausage|egg|roll|bap|toastie|panini|soup|brunch|avocado|avo|breakfast|porridge|granola|sandwich|wrap|salad|quiche|focaccia)\b/i;
const TEA_SOFT_RE =
	/\b(tea|earl\s*grey|peppermint|chamomile|green\s*tea|matcha|coke|cola|fanta|sprite|water|juice|san\s*pellegrino|pellegrino|smoothie|lemonade|kombucha|irn\s*bru)\b/i;
const RETAIL_RE = /\b(beans?\s*250g|beans?\s*1kg|retail|tote|keepcup|mug|gift\s*card|voucher)\b/i;

const LARGE_CUP_RE = /\b(large|lrg|lg|12\s*oz|16\s*oz|tall|grande)\b/i;
const SMALL_MILK_RE = /\b(cortado|piccolo|macchiato)\b/i;
const BABYCCINO_RE = /\bbabyccino\b/i;

/**
 * Deterministic UK café starter PLU classifier.
 * Priority: Alt-milk coffee BEFORE dairy coffee so "Lrg Oat Latte" maps cleanly to `coffee_alt_milk`.
 */
export function classifyPluName(rawName: string): PluClassification | null {
	const clean = normalizePluName(rawName);
	if (!clean) return null;

	if (RETAIL_RE.test(clean)) {
		return { categoryKey: 'retail_packaged', milkMultiplier: 0, reason: 'Retail item cue' };
	}

	const isAltMilk = ALT_MILK_RE.test(clean);
	const isMilkyCoffee = MILKY_COFFEE_RE.test(clean);

	if (isAltMilk && isMilkyCoffee) {
		const mult = LARGE_CUP_RE.test(clean)
			? 1.35
			: SMALL_MILK_RE.test(clean)
				? 0.6
				: BABYCCINO_RE.test(clean)
					? 0.4
					: 1.0;
		return {
			categoryKey: 'coffee_alt_milk',
			milkMultiplier: mult,
			reason: 'Alt-milk milky coffee'
		};
	}

	if (isMilkyCoffee) {
		const mult = LARGE_CUP_RE.test(clean)
			? 1.35
			: SMALL_MILK_RE.test(clean)
				? 0.6
				: BABYCCINO_RE.test(clean)
					? 0.4
					: 1.0;
		return {
			categoryKey: 'coffee_dairy',
			milkMultiplier: mult,
			reason: 'Dairy milky coffee'
		};
	}

	if (isAltMilk && /\b(matcha|chai|hot\s*choc|iced|coffee)\b/i.test(clean)) {
		return {
			categoryKey: 'coffee_alt_milk',
			milkMultiplier: LARGE_CUP_RE.test(clean) ? 1.35 : 1.0,
			reason: 'Alt-milk hot drink'
		};
	}

	if (BLACK_COFFEE_RE.test(clean)) {
		return { categoryKey: 'coffee_black', milkMultiplier: 0, reason: 'Black coffee / espresso' };
	}

	if (BAKERY_RE.test(clean)) {
		return { categoryKey: 'pastries_bakery', milkMultiplier: 0, reason: 'Bakery / pastry' };
	}

	// Check tea/soft drinks BEFORE kitchen so "English Breakfast Tea" maps to tea_soft
	if (TEA_SOFT_RE.test(clean)) {
		return { categoryKey: 'tea_soft', milkMultiplier: 0, reason: 'Tea or cold drink' };
	}

	if (KITCHEN_RE.test(clean)) {
		return { categoryKey: 'hot_kitchen', milkMultiplier: 0, reason: 'Kitchen / brunch item' };
	}

	return null;
}

export interface SavedPluRule {
	normalizedPluName: string;
	matchMode: 'exact' | 'contains';
	categoryKey: TillPluCategoryKey;
	milkMultiplier: number;
}

export interface AppliedPluResult {
	matchedRows: Array<
		ParsedTillRow & { categoryKey: TillPluCategoryKey; milkMultiplier: number; isAuto: boolean }
	>;
	newAutoRules: Array<{
		rawPluName: string;
		normalizedPluName: string;
		categoryKey: TillPluCategoryKey;
		milkMultiplier: number;
	}>;
	unmappedPlus: Array<{
		rawPluName: string;
		normalizedPluName: string;
		totalUnitsSeen: number;
		lastSeenDate: string;
	}>;
	categoryDailyTotals: Array<{
		saleDate: string;
		categoryKey: TillPluCategoryKey;
		unitsSold: number;
		netSalesPence: number;
	}>;
}

export function applyPluMappings(
	rows: readonly ParsedTillRow[],
	savedRules: readonly SavedPluRule[]
): AppliedPluResult {
	const exactMap = new Map<string, SavedPluRule>();
	const containsRules: SavedPluRule[] = [];
	for (const r of savedRules) {
		if (r.matchMode === 'contains') containsRules.push(r);
		else exactMap.set(r.normalizedPluName, r);
	}

	const matchedRows: AppliedPluResult['matchedRows'] = [];
	const autoRulesMap = new Map<string, AppliedPluResult['newAutoRules'][number]>();
	const unmappedMap = new Map<string, AppliedPluResult['unmappedPlus'][number]>();
	const categoryDailyMap = new Map<string, AppliedPluResult['categoryDailyTotals'][number]>();

	for (const row of rows) {
		let rule: SavedPluRule | null = exactMap.get(row.normalizedPluName) ?? null;
		let isAuto = false;

		if (!rule) {
			rule = containsRules.find((r) => row.normalizedPluName.includes(r.normalizedPluName)) ?? null;
		}

		if (!rule) {
			const auto = classifyPluName(row.rawPluName);
			if (auto) {
				isAuto = true;
				rule = {
					normalizedPluName: row.normalizedPluName,
					matchMode: 'exact',
					categoryKey: auto.categoryKey,
					milkMultiplier: auto.milkMultiplier
				};
				if (!autoRulesMap.has(row.normalizedPluName)) {
					autoRulesMap.set(row.normalizedPluName, {
						rawPluName: row.rawPluName,
						normalizedPluName: row.normalizedPluName,
						categoryKey: auto.categoryKey,
						milkMultiplier: auto.milkMultiplier
					});
				}
			}
		}

		if (!rule) {
			const prev = unmappedMap.get(row.normalizedPluName);
			if (prev) {
				prev.totalUnitsSeen += row.unitsSold;
				if (row.saleDate > prev.lastSeenDate) prev.lastSeenDate = row.saleDate;
			} else {
				unmappedMap.set(row.normalizedPluName, {
					rawPluName: row.rawPluName,
					normalizedPluName: row.normalizedPluName,
					totalUnitsSeen: row.unitsSold,
					lastSeenDate: row.saleDate
				});
			}
			continue;
		}

		matchedRows.push({
			...row,
			categoryKey: rule.categoryKey,
			milkMultiplier: rule.milkMultiplier,
			isAuto
		});

		if (rule.categoryKey === 'ignore') continue;

		const key = `${row.saleDate}::${rule.categoryKey}`;
		const existingCat = categoryDailyMap.get(key);
		if (existingCat) {
			existingCat.unitsSold += row.unitsSold;
			existingCat.netSalesPence += row.netSalesPence;
		} else {
			categoryDailyMap.set(key, {
				saleDate: row.saleDate,
				categoryKey: rule.categoryKey,
				unitsSold: row.unitsSold,
				netSalesPence: row.netSalesPence
			});
		}
	}

	return {
		matchedRows,
		newAutoRules: [...autoRulesMap.values()],
		unmappedPlus: [...unmappedMap.values()].sort((a, b) => b.totalUnitsSeen - a.totalUnitsSeen),
		categoryDailyTotals: [...categoryDailyMap.values()].sort((a, b) =>
			a.saleDate === b.saleDate
				? a.categoryKey.localeCompare(b.categoryKey)
				: a.saleDate.localeCompare(b.saleDate)
		)
	};
}
