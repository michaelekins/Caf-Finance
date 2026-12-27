/**
 * Pure domain math & formatting helpers for the Smart Par Ordering & Margin Leakage Loop.
 *
 * Strictly pure, synchronous, and deterministic: zero I/O, zero Date.now()/new Date(),
 * zero floating-point currency storage (all money values are integer pence).
 */

export type DeliveryWindowKey = 'mon_wed' | 'thu_sun' | 'weekly';
export type OrderSessionStatus = 'draft' | 'sent' | 'received';
export type InventoryCategory =
	'dairy' | 'coffee' | 'bakery' | 'kitchen' | 'packaging' | 'beverages' | 'other';
export type StorageZone = 'Walk-in Fridge' | 'Dry Store' | 'Counter' | 'Freezer' | 'Bar';
export type CogsStatus = 'healthy' | 'watch' | 'high' | 'insufficient_data';
export type PriceHistorySource = 'manual' | 'receipt_checkin' | 'supplier_invoice' | 'starter_seed';
export type OrderChannel = 'whatsapp' | 'sms' | 'email' | 'portal' | 'phone' | 'in_person';

export const DELIVERY_WINDOWS: ReadonlyArray<{
	key: DeliveryWindowKey;
	label: string;
	shortLabel: string;
}> = [
	{ key: 'mon_wed', label: 'Mon–Wed', shortLabel: 'Mon–Wed' },
	{ key: 'thu_sun', label: 'Thu–Sun', shortLabel: 'Thu–Sun' },
	{ key: 'weekly', label: 'Weekly', shortLabel: 'Weekly' }
];

export const DEFAULT_STORAGE_ZONES: readonly StorageZone[] = [
	'Walk-in Fridge',
	'Counter',
	'Dry Store',
	'Freezer',
	'Bar'
];

export const INVENTORY_CATEGORIES: ReadonlyArray<{ key: InventoryCategory; label: string }> = [
	{ key: 'dairy', label: 'Dairy & Plant Milk' },
	{ key: 'coffee', label: 'Coffee & Tea' },
	{ key: 'bakery', label: 'Bakery & Pastry' },
	{ key: 'kitchen', label: 'Kitchen & Savoury' },
	{ key: 'packaging', label: 'Packaging & Cups' },
	{ key: 'beverages', label: 'Cold Drinks' },
	{ key: 'other', label: 'Other' }
];

export const UK_CAFE_COGS_BAND = {
	healthyMinPct: 25,
	healthyMaxPct: 32,
	watchMaxPct: 36
} as const;

export const DEFAULT_PRICE_CREEP_THRESHOLD_PCT = 3;

function round1(value: number): number {
	return Math.round(value * 10) / 10;
}

function round2(value: number): number {
	return Math.round(value * 100) / 100;
}

function round3(value: number): number {
	return Math.round(value * 1000) / 1000;
}

function nonNegFinite(value: number): number {
	return Number.isFinite(value) && value > 0 ? value : 0;
}

function nonNegIntPence(value: number): number {
	if (!Number.isFinite(value)) return 0;
	return Math.max(0, Math.round(value));
}

export function gbpToPence(value: string | number | null | undefined): number {
	if (value === null || value === undefined || value === '') return 0;
	if (typeof value === 'number') {
		return Number.isFinite(value) ? Math.max(0, Math.round(value * 100)) : 0;
	}
	const cleaned = value.replace(/[£,\s]/g, '');
	if (!cleaned) return 0;
	const parsed = Number(cleaned);
	return Number.isFinite(parsed) ? Math.max(0, Math.round(parsed * 100)) : 0;
}

export function formatPence(
	pence: number | null | undefined,
	options?: { signed?: boolean }
): string {
	const safe = typeof pence === 'number' && Number.isFinite(pence) ? Math.round(pence) : 0;
	const abs = Math.abs(safe);
	const pounds = Math.floor(abs / 100);
	const rem = String(abs % 100).padStart(2, '0');
	const formattedPounds = pounds.toLocaleString('en-GB');
	const prefix = safe < 0 ? '-£' : options?.signed && safe > 0 ? '+£' : '£';
	return `${prefix}${formattedPounds}.${rem}`;
}

export interface OrderSuggestionInput {
	onHandUnits: number;
	targetParUnits: number;
	packSize: number;
}

export interface OrderSuggestionResult {
	deficitUnits: number;
	suggestedPacks: number;
	projectedPostOrderUnits: number;
}

export function calculateOrderSuggestion(input: OrderSuggestionInput): OrderSuggestionResult {
	const safeOnHand = nonNegFinite(input.onHandUnits);
	const safePar = nonNegFinite(input.targetParUnits);
	const safePack = Number.isFinite(input.packSize) && input.packSize > 0 ? input.packSize : 1;

	const deficitUnits = round3(Math.max(0, safePar - safeOnHand));
	const suggestedPacks = deficitUnits <= 0 ? 0 : Math.ceil(deficitUnits / safePack - 1e-9);
	const projectedPostOrderUnits = round3(safeOnHand + suggestedPacks * safePack);

	return {
		deficitUnits,
		suggestedPacks,
		projectedPostOrderUnits
	};
}

export interface ValuationLineInput {
	onHandUnits: number;
	packSize: number;
	unitCostPence: number;
}

export function calculateStockValuationPence(lines: readonly ValuationLineInput[]): number {
	let total = 0;
	for (const line of lines) {
		const onHand = nonNegFinite(line.onHandUnits);
		const packSize = Number.isFinite(line.packSize) && line.packSize > 0 ? line.packSize : 1;
		const costPence = nonNegIntPence(line.unitCostPence);
		if (onHand <= 0 || costPence <= 0) continue;
		total += Math.round((onHand / packSize) * costPence);
	}
	return total;
}

export interface RollingCogsInput {
	openingStockPence: number;
	purchasesPence: number;
	closingStockPence: number;
	netSalesPence: number;
	snapshotCount?: number;
}

export interface RollingCogsResult {
	cogsPence: number;
	cogsPercent: number | null;
	grossMarginPercent: number | null;
	status: CogsStatus;
}

export function calculateRollingCogsPercent(input: RollingCogsInput): RollingCogsResult {
	const opening = nonNegIntPence(input.openingStockPence);
	const purchases = nonNegIntPence(input.purchasesPence);
	const closing = nonNegIntPence(input.closingStockPence);
	const netSales = nonNegIntPence(input.netSalesPence);

	const cogsPence = opening + purchases - closing;

	if (
		netSales <= 0 ||
		(input.snapshotCount !== undefined && input.snapshotCount < 2) ||
		cogsPence < 0
	) {
		return {
			cogsPence,
			cogsPercent: null,
			grossMarginPercent: null,
			status: 'insufficient_data'
		};
	}

	const cogsPercent = round1((cogsPence / netSales) * 100);
	const grossMarginPercent = round1(100 - cogsPercent);
	const status: CogsStatus =
		cogsPercent > UK_CAFE_COGS_BAND.watchMaxPct
			? 'high'
			: cogsPercent > UK_CAFE_COGS_BAND.healthyMaxPct
				? 'watch'
				: 'healthy';

	return {
		cogsPence,
		cogsPercent,
		grossMarginPercent,
		status
	};
}

export interface PriceCreepInput {
	previousCostPence: number;
	newCostPence: number;
	avgWeeklyPacks: number;
	thresholdPercent?: number;
}

export interface PriceCreepResult {
	isAlert: boolean;
	deltaPence: number;
	pctChange: number;
	weeklyImpactPence: number;
	monthlyImpactPence: number;
	annualisedImpactPence: number;
}

export function detectPriceCreep(input: PriceCreepInput): PriceCreepResult {
	const prev = nonNegIntPence(input.previousCostPence);
	const next = nonNegIntPence(input.newCostPence);
	const threshold =
		input.thresholdPercent !== undefined && Number.isFinite(input.thresholdPercent)
			? input.thresholdPercent
			: DEFAULT_PRICE_CREEP_THRESHOLD_PCT;
	const weeklyPacks = nonNegFinite(input.avgWeeklyPacks);

	if (prev <= 0) {
		return {
			isAlert: false,
			deltaPence: 0,
			pctChange: 0,
			weeklyImpactPence: 0,
			monthlyImpactPence: 0,
			annualisedImpactPence: 0
		};
	}

	const deltaPence = next - prev;
	const pctChange = round2((deltaPence / prev) * 100);
	const isAlert = pctChange >= threshold;
	const weeklyImpactPence = Math.round(deltaPence * weeklyPacks);
	const annualisedImpactPence = weeklyImpactPence * 52;
	const monthlyImpactPence = Math.round(annualisedImpactPence / 12);

	return {
		isAlert,
		deltaPence,
		pctChange,
		weeklyImpactPence,
		monthlyImpactPence,
		annualisedImpactPence
	};
}

export interface OrderMessageLine {
	itemName: string;
	packLabel: string;
	orderedPacks: number;
}

export interface FormatSupplierOrderInput {
	supplierName: string;
	cafeName: string;
	deliveryWindowLabel: string;
	lines: readonly OrderMessageLine[];
	notes?: string;
}

export function formatSupplierOrderMessage(input: FormatSupplierOrderInput): string {
	const activeLines = input.lines.filter(
		(l) => Number.isFinite(l.orderedPacks) && Math.floor(l.orderedPacks) > 0
	);
	if (activeLines.length === 0) return '';

	const totalPacks = activeLines.reduce((sum, l) => sum + Math.floor(l.orderedPacks), 0);
	const cleanSupplier = input.supplierName.trim() || 'Team';
	const cleanCafe = input.cafeName.trim() || 'Spill The Beans';
	const cleanWindow = input.deliveryWindowLabel.trim();

	const header: string[] = [
		`Hi ${cleanSupplier},`,
		`Order for ${cleanCafe}${cleanWindow ? ` (${cleanWindow})` : ''}:`,
		''
	];

	const items = activeLines.map((l) => {
		const qty = Math.floor(l.orderedPacks);
		const pack = l.packLabel.trim();
		return `- ${qty} x ${l.itemName.trim()}${pack ? ` (${pack})` : ''}`;
	});

	const summary: string[] = [
		'',
		`Total: ${totalPacks} pack${totalPacks === 1 ? '' : 's'} across ${activeLines.length} item${activeLines.length === 1 ? '' : 's'}.`
	];

	const cleanNotes = input.notes?.trim();
	if (cleanNotes) {
		summary.push(`Notes: ${cleanNotes}`);
	}
	summary.push('Please confirm delivery. Thank you!');

	return [...header, ...items, ...summary].join('\n');
}

export function normalizeUkPhoneDigits(phone: string): string {
	const digits = phone.replace(/[^0-9]/g, '');
	if (!digits) return '';
	if (digits.startsWith('00')) return digits.slice(2);
	if (digits.startsWith('0')) return `44${digits.slice(1)}`;
	return digits;
}

export interface OrderDispatchLinks {
	whatsappUrl: string | null;
	mailtoUrl: string | null;
	smsUrl: string | null;
}

export function buildOrderDispatchLinks(input: {
	channel?: string;
	phone?: string;
	email?: string;
	subject: string;
	message: string;
}): OrderDispatchLinks {
	if (!input.message.trim()) {
		return { whatsappUrl: null, mailtoUrl: null, smsUrl: null };
	}

	const encodedMsg = encodeURIComponent(input.message);
	const digits = input.phone ? normalizeUkPhoneDigits(input.phone) : '';
	const whatsappUrl = digits
		? `https://wa.me/${digits}?text=${encodedMsg}`
		: `https://wa.me/?text=${encodedMsg}`;

	const cleanEmail = input.email?.trim() ?? '';
	const mailtoUrl = cleanEmail
		? `mailto:${encodeURIComponent(cleanEmail)}?subject=${encodeURIComponent(input.subject)}&body=${encodedMsg}`
		: `mailto:?subject=${encodeURIComponent(input.subject)}&body=${encodedMsg}`;

	const smsDigits = input.phone?.replace(/[^0-9+]/g, '') ?? '';
	const smsUrl = smsDigits ? `sms:${smsDigits}?body=${encodedMsg}` : `sms:?body=${encodedMsg}`;

	return { whatsappUrl, mailtoUrl, smsUrl };
}

/**
 * Resolves the default cover window from JS weekday index (0=Sun, 1=Mon, ... 6=Sat).
 * Sun–Tue prepares Mon–Wed delivery cover; Wed–Sat prepares Thu–Sun weekend cover.
 */
export function getDefaultDeliveryWindow(dayOfWeek: number): {
	windowKey: DeliveryWindowKey;
	windowLabel: string;
} {
	if (dayOfWeek === 0 || dayOfWeek === 1 || dayOfWeek === 2) {
		return { windowKey: 'mon_wed', windowLabel: 'Mon–Wed' };
	}
	return { windowKey: 'thu_sun', windowLabel: 'Thu–Sun' };
}

export function getWindowLabel(windowKey: string): string {
	const match = DELIVERY_WINDOWS.find((w) => w.key === windowKey);
	return match?.label ?? windowKey;
}

export interface ParNudgeInput {
	targetParUnits: number;
	packSize: number;
	avgOrderedPacksPerWindow: number;
	salesTrendFactor: number;
}

export interface ParNudgeHint {
	direction: 'increase' | 'decrease';
	suggestedParUnits: number;
	message: string;
}

export function calculateParNudgeHint(input: ParNudgeInput): ParNudgeHint | null {
	const par = nonNegFinite(input.targetParUnits);
	const pack = Number.isFinite(input.packSize) && input.packSize > 0 ? input.packSize : 1;
	const avgPacks = nonNegFinite(input.avgOrderedPacksPerWindow);
	const trend =
		Number.isFinite(input.salesTrendFactor) &&
		input.salesTrendFactor > 0.5 &&
		input.salesTrendFactor < 2
			? input.salesTrendFactor
			: 1;

	if (par <= 0 || avgPacks <= 0) return null;

	const impliedUnits = avgPacks * pack * trend;
	const ratio = impliedUnits / par;

	if (ratio >= 1.15) {
		const suggested = Math.ceil(impliedUnits / pack) * pack;
		if (suggested <= par) return null;
		return {
			direction: 'increase',
			suggestedParUnits: round3(suggested),
			message: `Recent demand suggests par ~${round3(suggested)}`
		};
	}

	if (ratio <= 0.75) {
		const suggested = Math.max(pack, Math.floor(impliedUnits / pack) * pack);
		if (suggested >= par) return null;
		return {
			direction: 'decrease',
			suggestedParUnits: round3(suggested),
			message: `Low recent orders — consider par ~${round3(suggested)}`
		};
	}

	return null;
}

export interface SpendRatioInput {
	spendPence: number;
	netSalesPence: number;
	unitsOrdered?: number;
	coffeeDrinksUnits?: number;
}

export interface SpendRatioResult {
	spendPer1000GbpSalesPence: number | null;
	unitsPer100CoffeeDrinks: number | null;
}

export function calculateSpendRatio(input: SpendRatioInput): SpendRatioResult {
	const spend = nonNegIntPence(input.spendPence);
	const netSales = nonNegIntPence(input.netSalesPence);
	const unitsOrdered = nonNegFinite(input.unitsOrdered ?? 0);
	const coffeeDrinks = nonNegFinite(input.coffeeDrinksUnits ?? 0);

	// £1,000 = 100,000 pence
	const spendPer1000GbpSalesPence = netSales > 0 ? Math.round((spend * 100_000) / netSales) : null;
	const unitsPer100CoffeeDrinks =
		coffeeDrinks > 0 ? round1((unitsOrdered * 100) / coffeeDrinks) : null;

	return {
		spendPer1000GbpSalesPence,
		unitsPer100CoffeeDrinks
	};
}

export interface StarterCafeItemDef {
	supplierName: string;
	supplierChannel: OrderChannel;
	supplierGroup: 'food' | 'nonfood';
	name: string;
	category: InventoryCategory;
	storageZone: StorageZone;
	sortOrder: number;
	baseUnit: string;
	packSize: number;
	packLabel: string;
	unitCostPence: number;
	monWedPar: number;
	thuSunPar: number;
}

export const STARTER_CAFE_ITEMS: readonly StarterCafeItemDef[] = [
	{
		supplierName: 'Grahams',
		supplierChannel: 'whatsapp',
		supplierGroup: 'food',
		name: 'Whole Milk 2L',
		category: 'dairy',
		storageZone: 'Walk-in Fridge',
		sortOrder: 10,
		baseUnit: 'L',
		packSize: 2,
		packLabel: '2L bottle',
		unitCostPence: 165,
		monWedPar: 36,
		thuSunPar: 54
	},
	{
		supplierName: 'Grahams',
		supplierChannel: 'whatsapp',
		supplierGroup: 'food',
		name: 'Oat Milk 1L',
		category: 'dairy',
		storageZone: 'Walk-in Fridge',
		sortOrder: 20,
		baseUnit: 'L',
		packSize: 6,
		packLabel: 'case of 6 × 1L',
		unitCostPence: 1080,
		monWedPar: 18,
		thuSunPar: 24
	},
	{
		supplierName: 'Lomond Foods',
		supplierChannel: 'whatsapp',
		supplierGroup: 'food',
		name: 'Back Bacon',
		category: 'kitchen',
		storageZone: 'Walk-in Fridge',
		sortOrder: 30,
		baseUnit: 'kg',
		packSize: 2,
		packLabel: '2kg catering pack',
		unitCostPence: 1295,
		monWedPar: 4,
		thuSunPar: 8
	},
	{
		supplierName: 'Lomond Foods',
		supplierChannel: 'whatsapp',
		supplierGroup: 'food',
		name: 'Free-Range Eggs',
		category: 'kitchen',
		storageZone: 'Walk-in Fridge',
		sortOrder: 40,
		baseUnit: 'each',
		packSize: 30,
		packLabel: 'tray of 30',
		unitCostPence: 695,
		monWedPar: 90,
		thuSunPar: 150
	},
	{
		supplierName: 'Lomond Foods',
		supplierChannel: 'whatsapp',
		supplierGroup: 'food',
		name: 'All-Butter Croissants',
		category: 'bakery',
		storageZone: 'Counter',
		sortOrder: 10,
		baseUnit: 'each',
		packSize: 24,
		packLabel: 'box of 24',
		unitCostPence: 1680,
		monWedPar: 48,
		thuSunPar: 72
	},
	{
		supplierName: 'Lomond Foods',
		supplierChannel: 'whatsapp',
		supplierGroup: 'food',
		name: 'Sourdough Loaves',
		category: 'bakery',
		storageZone: 'Counter',
		sortOrder: 20,
		baseUnit: 'each',
		packSize: 1,
		packLabel: '800g loaf',
		unitCostPence: 295,
		monWedPar: 8,
		thuSunPar: 14
	},
	{
		supplierName: 'Italian Aroma',
		supplierChannel: 'whatsapp',
		supplierGroup: 'food',
		name: 'Espresso Beans 1kg',
		category: 'coffee',
		storageZone: 'Dry Store',
		sortOrder: 10,
		baseUnit: 'kg',
		packSize: 1,
		packLabel: '1kg bag',
		unitCostPence: 1650,
		monWedPar: 6,
		thuSunPar: 10
	},
	{
		supplierName: 'ABPAC Ltd',
		supplierChannel: 'email',
		supplierGroup: 'nonfood',
		name: '8oz Takeaway Cups',
		category: 'packaging',
		storageZone: 'Dry Store',
		sortOrder: 20,
		baseUnit: 'each',
		packSize: 500,
		packLabel: 'box of 500',
		unitCostPence: 3400,
		monWedPar: 1000,
		thuSunPar: 1500
	},
	{
		supplierName: 'ABPAC Ltd',
		supplierChannel: 'email',
		supplierGroup: 'nonfood',
		name: '12oz Takeaway Cups',
		category: 'packaging',
		storageZone: 'Dry Store',
		sortOrder: 30,
		baseUnit: 'each',
		packSize: 500,
		packLabel: 'box of 500',
		unitCostPence: 3900,
		monWedPar: 1000,
		thuSunPar: 1500
	}
];

// ============================================================================
// Volume Tiers, Demand Links, Smart Par Feedback, Yield Ratios & Price Bumps
// ============================================================================

export type CafeVolumeTier = 'quiet' | 'steady' | 'busy';

export const CAFE_VOLUME_TIERS: ReadonlyArray<{
	key: CafeVolumeTier;
	label: string;
	detail: string;
	multiplier: number;
}> = [
	{ key: 'quiet', label: 'Quiet', detail: '~80 coffees/day', multiplier: 0.65 },
	{ key: 'steady', label: 'Steady', detail: '~160 coffees/day', multiplier: 1.0 },
	{ key: 'busy', label: 'Busy', detail: '~260+ coffees/day', multiplier: 1.6 }
];

export function scaleParForVolumeTier(
	baseParUnits: number,
	packSize: number,
	tier: CafeVolumeTier
): number {
	const safePack = Number.isFinite(packSize) && packSize > 0 ? packSize : 1;
	const safeBase = nonNegFinite(baseParUnits);
	if (safeBase <= 0) return 0;
	const mult = CAFE_VOLUME_TIERS.find((t) => t.key === tier)?.multiplier ?? 1.0;
	const raw = safeBase * mult;
	return round3(Math.max(safePack, Math.round(raw / safePack) * safePack));
}

export interface DefaultItemDemandLinkDef {
	itemName: string;
	categoryKeys: readonly string[];
	benchmarkUnitsPer100Min: number;
	benchmarkUnitsPer100Max: number;
	servingsPerPack: number;
}

export const DEFAULT_ITEM_DEMAND_LINKS: readonly DefaultItemDemandLinkDef[] = [
	{
		itemName: 'Whole Milk 2L',
		categoryKeys: ['coffee_dairy'],
		benchmarkUnitsPer100Min: 18,
		benchmarkUnitsPer100Max: 23,
		servingsPerPack: 10
	},
	{
		itemName: 'Oat Milk 1L',
		categoryKeys: ['coffee_alt_milk'],
		benchmarkUnitsPer100Min: 18,
		benchmarkUnitsPer100Max: 23,
		servingsPerPack: 30
	},
	{
		itemName: 'Espresso Beans 1kg',
		categoryKeys: ['coffee_dairy', 'coffee_alt_milk', 'coffee_black'],
		benchmarkUnitsPer100Min: 1.8,
		benchmarkUnitsPer100Max: 2.2,
		servingsPerPack: 55
	},
	{
		itemName: 'All-Butter Croissants',
		categoryKeys: ['pastries_bakery'],
		benchmarkUnitsPer100Min: 35,
		benchmarkUnitsPer100Max: 55,
		servingsPerPack: 24
	},
	{
		itemName: 'Back Bacon',
		categoryKeys: ['hot_kitchen'],
		benchmarkUnitsPer100Min: 4,
		benchmarkUnitsPer100Max: 8,
		servingsPerPack: 20
	}
];

export interface SmartParRecommendationInput {
	windowKey: DeliveryWindowKey;
	currentParUnits: number;
	packSize: number;
	baseUnit: string;
	weeksOfOrderData: number;
	avgOrderedUnitsPerWindow: number;
	weeksOfTillData: number;
	avgCategorySalesPerWindow: number;
	priorCategorySalesPerWindow: number;
	linkedCategoryLabel?: string;
}

export interface SmartParRecommendation {
	windowKey: DeliveryWindowKey;
	currentParUnits: number;
	recommendedParUnits: number;
	deltaUnits: number;
	deltaPct: number;
	confidence: 'low' | 'medium' | 'high';
	shouldNudge: boolean;
	reason: string;
}

export function calculateSmartParRecommendation(
	input: SmartParRecommendationInput
): SmartParRecommendation {
	const currentPar = nonNegFinite(input.currentParUnits);
	const pack = Number.isFinite(input.packSize) && input.packSize > 0 ? input.packSize : 1;
	const windowLabel = getWindowLabel(input.windowKey);
	const dataWeeks = Math.max(
		Math.floor(nonNegFinite(input.weeksOfOrderData)),
		Math.floor(nonNegFinite(input.weeksOfTillData))
	);

	const confidence: 'low' | 'medium' | 'high' =
		dataWeeks >= 4 ? 'high' : dataWeeks >= 2 ? 'medium' : 'low';

	if (currentPar <= 0 || confidence === 'low') {
		return {
			windowKey: input.windowKey,
			currentParUnits: currentPar,
			recommendedParUnits: currentPar,
			deltaUnits: 0,
			deltaPct: 0,
			confidence: 'low',
			shouldNudge: false,
			reason: 'Need at least 2 weeks of data before recommending par changes.'
		};
	}

	const hasTill = input.weeksOfTillData >= 2 && input.avgCategorySalesPerWindow > 0;
	const hasOrders = input.weeksOfOrderData >= 2 && input.avgOrderedUnitsPerWindow > 0;

	let targetRaw = currentPar;
	let reason = '';

	if (hasTill && input.priorCategorySalesPerWindow > 0) {
		const trendRatio = Math.max(
			0.65,
			Math.min(1.5, input.avgCategorySalesPerWindow / input.priorCategorySalesPerWindow)
		);
		targetRaw = currentPar * trendRatio;
		const pctTrend = Math.round((trendRatio - 1) * 100);
		const sign = pctTrend >= 0 ? '+' : '';
		const label = input.linkedCategoryLabel || 'linked sales';
		reason = `Last ${Math.min(8, Math.floor(input.weeksOfTillData))} ${windowLabel} windows averaged ${Math.round(input.avgCategorySalesPerWindow)} ${label} (${sign}${pctTrend}% vs prior baseline)`;
	} else if (hasOrders) {
		// Buffer orders by 10% above average consumed/ordered per window
		targetRaw = input.avgOrderedUnitsPerWindow * 1.1;
		reason = `Last ${Math.floor(input.weeksOfOrderData)} ${windowLabel} passes averaged ${round1(input.avgOrderedUnitsPerWindow)} ${input.baseUnit}`;
	} else if (hasTill) {
		return {
			windowKey: input.windowKey,
			currentParUnits: currentPar,
			recommendedParUnits: currentPar,
			deltaUnits: 0,
			deltaPct: 0,
			confidence,
			shouldNudge: false,
			reason: `Tracking ${Math.round(input.avgCategorySalesPerWindow)} ${input.linkedCategoryLabel || 'units'}/${windowLabel} — awaiting baseline trend.`
		};
	}

	// Snap to clean pack multiples
	const recommendedParUnits = round3(Math.max(pack, Math.round(targetRaw / pack) * pack));
	const deltaUnits = round3(recommendedParUnits - currentPar);
	const deltaPct = currentPar > 0 ? round1((deltaUnits / currentPar) * 100) : 0;
	const shouldNudge = Math.abs(deltaPct) >= 10 && deltaUnits !== 0;

	return {
		windowKey: input.windowKey,
		currentParUnits: currentPar,
		recommendedParUnits,
		deltaUnits,
		deltaPct,
		confidence,
		shouldNudge,
		reason
	};
}

export type YieldRatioStatus =
	'efficient' | 'healthy' | 'leakage_watch' | 'high_waste' | 'insufficient_data';

export interface ImplicitYieldInput {
	openingOnHandUnits: number;
	orderedUnits: number;
	closingOnHandUnits: number;
	hasStockSnapshots: boolean;
	linkedSalesUnits: number;
	benchmarkMinPer100: number;
	benchmarkMaxPer100: number;
	packSize: number;
	unitCostPence: number;
	weeksCovered: number;
}

export interface ImplicitYieldResult {
	consumedUnits: number;
	basis: 'stock_delta' | 'ordered_proxy';
	actualPer100: number | null;
	status: YieldRatioStatus;
	excessUnits: number;
	estimatedWeeklyLeakagePence: number | null;
}

export function calculateImplicitYieldRatio(input: ImplicitYieldInput): ImplicitYieldResult {
	const linkedSales = nonNegFinite(input.linkedSalesUnits);
	const minBand = nonNegFinite(input.benchmarkMinPer100);
	const maxBand = nonNegFinite(input.benchmarkMaxPer100);
	const safePack = Number.isFinite(input.packSize) && input.packSize > 0 ? input.packSize : 1;
	const weeks = Math.max(1, nonNegFinite(input.weeksCovered));

	const deltaUnits = round3(
		nonNegFinite(input.openingOnHandUnits) +
			nonNegFinite(input.orderedUnits) -
			nonNegFinite(input.closingOnHandUnits)
	);
	const useDelta = input.hasStockSnapshots && deltaUnits > 0;
	const basis: 'stock_delta' | 'ordered_proxy' = useDelta ? 'stock_delta' : 'ordered_proxy';
	const consumedUnits = useDelta ? deltaUnits : round3(nonNegFinite(input.orderedUnits));

	if (linkedSales <= 0 || consumedUnits <= 0 || maxBand <= 0) {
		return {
			consumedUnits,
			basis,
			actualPer100: null,
			status: 'insufficient_data',
			excessUnits: 0,
			estimatedWeeklyLeakagePence: null
		};
	}

	const actualPer100 = round1((consumedUnits * 100) / linkedSales);
	const expectedMaxUnits = (maxBand * linkedSales) / 100;
	const excessUnits = round3(Math.max(0, consumedUnits - expectedMaxUnits));

	let status: YieldRatioStatus;
	if (actualPer100 < minBand) status = 'efficient';
	else if (actualPer100 <= maxBand) status = 'healthy';
	else if (actualPer100 <= maxBand * 1.15) status = 'leakage_watch';
	else status = 'high_waste';

	const unitCost = nonNegIntPence(input.unitCostPence);
	const costPerBaseUnitPence = unitCost > 0 ? unitCost / safePack : 0;
	const estimatedWeeklyLeakagePence =
		unitCost > 0 && excessUnits > 0
			? Math.round((excessUnits * costPerBaseUnitPence) / weeks)
			: unitCost > 0
				? 0
				: null;

	return {
		consumedUnits,
		basis,
		actualPer100,
		status,
		excessUnits,
		estimatedWeeklyLeakagePence
	};
}

const UK_TILL_INCREMENTS_PENCE = [10, 15, 20, 25, 30, 40, 50, 75, 100] as const;

export function roundUpToUkTillIncrementPence(rawPence: number): number {
	const safe = nonNegFinite(rawPence);
	if (safe <= 0) return 0;
	for (const step of UK_TILL_INCREMENTS_PENCE) {
		if (safe <= step) return step;
	}
	return Math.ceil(safe / 10) * 10;
}

export interface TillPriceBumpInput {
	itemName: string;
	supplierName: string;
	previousCostPence: number;
	newCostPence: number;
	pctChange: number;
	servingsPerPack: number;
	avgWeeklyPacks: number;
	targetGrossMarginPct?: number;
}

export interface TillPriceBumpAdvice {
	itemName: string;
	supplierName: string;
	pctChange: number;
	extraCostPerPackPence: number;
	extraCostPerServingPence: number;
	minimumMenuBumpPence: number;
	suggestedMenuBumpPence: number;
	quarterlyMarginProtectedPence: number;
	annualisedMarginProtectedPence: number;
}

export function calculateTillPriceBumpAdvice(input: TillPriceBumpInput): TillPriceBumpAdvice {
	const deltaPackPence = Math.max(
		0,
		nonNegIntPence(input.newCostPence) - nonNegIntPence(input.previousCostPence)
	);
	const servings =
		Number.isFinite(input.servingsPerPack) && input.servingsPerPack > 0
			? input.servingsPerPack
			: 10;
	const weeklyPacks = Math.max(0.5, nonNegFinite(input.avgWeeklyPacks));
	const marginPct =
		input.targetGrossMarginPct !== undefined &&
		Number.isFinite(input.targetGrossMarginPct) &&
		input.targetGrossMarginPct >= 0 &&
		input.targetGrossMarginPct < 95
			? input.targetGrossMarginPct
			: 70;
	const cogsShare = (100 - marginPct) / 100;

	const extraCostPerServingPence = Math.round(deltaPackPence / servings);
	const rawMenuBump =
		cogsShare > 0 ? deltaPackPence / servings / cogsShare : extraCostPerServingPence;
	const suggestedMenuBumpPence = roundUpToUkTillIncrementPence(rawMenuBump);

	const weeklyServings = weeklyPacks * servings;
	const annualisedMarginProtectedPence = Math.round(suggestedMenuBumpPence * weeklyServings * 52);
	const quarterlyMarginProtectedPence = Math.round(annualisedMarginProtectedPence / 4);

	return {
		itemName: input.itemName,
		supplierName: input.supplierName,
		pctChange: round1(input.pctChange),
		extraCostPerPackPence: deltaPackPence,
		extraCostPerServingPence,
		minimumMenuBumpPence: Math.max(1, Math.ceil(rawMenuBump)),
		suggestedMenuBumpPence,
		quarterlyMarginProtectedPence,
		annualisedMarginProtectedPence
	};
}

export function formatTillPriceUpdateBrief(input: {
	cafeName: string;
	branchName: string;
	dateIso: string;
	targetGrossMarginPct: number;
	items: readonly TillPriceBumpAdvice[];
}): string {
	if (input.items.length === 0) return '';
	const totalAnnual = input.items.reduce((s, i) => s + i.annualisedMarginProtectedPence, 0);
	const lines = [
		`Till Price-Update Brief — ${input.cafeName} (${input.branchName})`,
		`Generated: ${input.dateIso} | Target GM: ${round1(input.targetGrossMarginPct)}%`,
		'Action: Update in EPOS back-office (read-only advisory — review before applying).',
		''
	];
	for (const item of input.items) {
		lines.push(
			`- ${item.itemName} (${item.supplierName}, +${item.pctChange.toFixed(1)}% pack cost): suggest +${formatPence(item.suggestedMenuBumpPence)} on linked menu items (est. ${formatPence(item.annualisedMarginProtectedPence)}/yr protected)`
		);
	}
	lines.push('');
	lines.push(`Total estimated annualised margin protected: ${formatPence(totalAnnual)}`);
	return lines.join('\n');
}
