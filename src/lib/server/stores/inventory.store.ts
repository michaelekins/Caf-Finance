import { createHash } from 'node:crypto';
import { error } from '@sveltejs/kit';
import { and, asc, desc, eq, gte, inArray, isNull } from 'drizzle-orm';
import { parseNumeric, round2, snapToSundayISO } from '#lib/domain/calculations';
import {
	DEFAULT_ITEM_DEMAND_LINKS,
	STARTER_CAFE_ITEMS,
	calculateImplicitYieldRatio,
	calculateOrderSuggestion,
	calculateParNudgeHint,
	calculateRollingCogsPercent,
	calculateSmartParRecommendation,
	calculateSpendRatio,
	calculateStockValuationPence,
	calculateTillPriceBumpAdvice,
	detectPriceCreep,
	formatTillPriceUpdateBrief,
	getWindowLabel,
	scaleParForVolumeTier,
	type CafeVolumeTier,
	type DeliveryWindowKey,
	type ImplicitYieldResult,
	type OrderChannel,
	type OrderSessionStatus,
	type ParNudgeHint,
	type PriceHistorySource,
	type RollingCogsResult,
	type SmartParRecommendation,
	type TillPriceBumpAdvice
} from '#lib/domain/inventory';
import { generateSampleUkCafeTillCsv } from '#lib/domain/till-fixtures';
import {
	TILL_PLU_CATEGORIES,
	applyPluMappings,
	normalizePluName,
	parseTillProductExport,
	type SavedPluRule,
	type TillPluCategoryKey
} from '#lib/domain/till-parser';
import type { BranchId } from '#lib/domain/types';
import { hasPermission } from '#lib/permissions';
import { assertStoreAccess } from '#lib/server/auth/guards';
import { db, schema } from '#lib/server/db';
import { writeAuditLog } from './audit';
import type { StoreActor } from './types';

function sha256Text(text: string): string {
	return createHash('sha256').update(text, 'utf8').digest('hex');
}

function getIsoWeekdayKey(dateIso: string): 'mon_wed' | 'thu_sun' {
	const d = new Date(`${dateIso}T12:00:00Z`);
	const day = d.getUTCDay(); // 0=Sun,1=Mon,2=Tue,3=Wed,4=Thu,5=Fri,6=Sat
	return day === 1 || day === 2 || day === 3 ? 'mon_wed' : 'thu_sun';
}

function parseVolumeTier(raw: string | null | undefined): CafeVolumeTier {
	if (raw === 'quiet' || raw === 'busy') return raw;
	return 'steady';
}

function parsePluCategoryKey(raw: string): TillPluCategoryKey {
	const match = TILL_PLU_CATEGORIES.find((c) => c.key === raw);
	return match?.key ?? 'ignore';
}

type DbTx = Parameters<Parameters<typeof db.transaction>[0]>[0];

async function ensureDefaultDemandLinks(tx: DbTx, branchId: BranchId): Promise<void> {
	const items = await tx
		.select({ id: schema.inventoryItems.id, name: schema.inventoryItems.name })
		.from(schema.inventoryItems)
		.where(eq(schema.inventoryItems.branchId, branchId));
	const byName = new Map(items.map((i) => [i.name, i.id]));

	for (const def of DEFAULT_ITEM_DEMAND_LINKS) {
		const itemId = byName.get(def.itemName);
		if (!itemId) continue;
		for (const categoryKey of def.categoryKeys) {
			await tx
				.insert(schema.inventoryItemDemandLinks)
				.values({
					branchId,
					itemId,
					categoryKey,
					benchmarkUnitsPer100SalesMin: def.benchmarkUnitsPer100Min.toFixed(2),
					benchmarkUnitsPer100SalesMax: def.benchmarkUnitsPer100Max.toFixed(2),
					servingsPerPack: def.servingsPerPack.toFixed(2)
				})
				.onConflictDoNothing({
					target: [
						schema.inventoryItemDemandLinks.branchId,
						schema.inventoryItemDemandLinks.itemId,
						schema.inventoryItemDemandLinks.categoryKey
					]
				});
		}
	}
}

async function recomputeTillCategorySalesForDates(
	tx: DbTx,
	branchId: BranchId,
	saleDates: readonly string[]
): Promise<number> {
	const uniqueDates = [...new Set(saleDates.filter(Boolean))];
	if (uniqueDates.length === 0) return 0;

	const [rawRows, mappingRows] = await Promise.all([
		tx
			.select()
			.from(schema.tillRawPluDaily)
			.where(
				and(
					eq(schema.tillRawPluDaily.branchId, branchId),
					inArray(schema.tillRawPluDaily.saleDate, uniqueDates)
				)
			),
		tx.select().from(schema.tillPluMappings).where(eq(schema.tillPluMappings.branchId, branchId))
	]);

	const exactMap = new Map<string, { categoryKey: TillPluCategoryKey; milkMultiplier: number }>();
	const containsRules: Array<{
		normalizedPluName: string;
		categoryKey: TillPluCategoryKey;
		milkMultiplier: number;
	}> = [];
	for (const m of mappingRows) {
		const cat = parsePluCategoryKey(m.categoryKey);
		const mult = parseNumeric(m.milkMultiplier) || 1;
		if (m.matchMode === 'contains') {
			containsRules.push({
				normalizedPluName: m.normalizedPluName,
				categoryKey: cat,
				milkMultiplier: mult
			});
		} else {
			exactMap.set(m.normalizedPluName, { categoryKey: cat, milkMultiplier: mult });
		}
	}

	const totals = new Map<
		string,
		{ saleDate: string; categoryKey: string; unitsSold: number; netSalesPence: number }
	>();
	for (const r of rawRows) {
		const rule =
			exactMap.get(r.normalizedPluName) ??
			containsRules.find((c) => r.normalizedPluName.includes(c.normalizedPluName)) ??
			null;
		if (!rule || rule.categoryKey === 'ignore') continue;

		const key = `${r.saleDate}::${rule.categoryKey}`;
		const existing = totals.get(key);
		if (existing) {
			existing.unitsSold += Math.max(0, r.unitsSold);
			existing.netSalesPence += Math.max(0, r.netSalesPence);
		} else {
			totals.set(key, {
				saleDate: r.saleDate,
				categoryKey: rule.categoryKey,
				unitsSold: Math.max(0, r.unitsSold),
				netSalesPence: Math.max(0, r.netSalesPence)
			});
		}
	}

	await tx
		.delete(schema.tillCategorySales)
		.where(
			and(
				eq(schema.tillCategorySales.branchId, branchId),
				inArray(schema.tillCategorySales.saleDate, uniqueDates)
			)
		);

	if (totals.size > 0) {
		await tx.insert(schema.tillCategorySales).values(
			[...totals.values()].map((t) => ({
				branchId,
				saleDate: t.saleDate,
				categoryKey: t.categoryKey,
				unitsSold: t.unitsSold,
				netSalesPence: t.netSalesPence,
				source: 'plu_import'
			}))
		);
	}

	return totals.size;
}

function toIsoDate(d: Date): string {
	return d.toISOString().slice(0, 10);
}

function daysAgoDate(days: number): Date {
	return new Date(Date.now() - days * 86_400_000);
}

function parseWindowKey(raw: string): DeliveryWindowKey {
	if (raw === 'mon_wed' || raw === 'thu_sun' || raw === 'weekly') return raw;
	return 'mon_wed';
}

function parseOrderStatus(raw: string): OrderSessionStatus {
	if (raw === 'sent' || raw === 'received') return raw;
	return 'draft';
}

function parsePriceSource(raw: string): PriceHistorySource {
	if (
		raw === 'receipt_checkin' ||
		raw === 'supplier_invoice' ||
		raw === 'starter_seed' ||
		raw === 'manual'
	) {
		return raw;
	}
	return 'manual';
}

export interface InventoryItemView {
	id: string;
	branchId: string;
	supplierId: string | null;
	supplierName: string;
	name: string;
	category: string;
	storageZone: string;
	sortOrder: number;
	baseUnit: string;
	packSize: number;
	packLabel: string;
	currentQty: number;
	currentUnitCostPence: number | null;
	active: boolean;
	lastCountedAt: string | null;
	parTargets: {
		mon_wed: number;
		thu_sun: number;
		weekly: number;
	};
	avgWeeklyPacks: number;
	parNudgeHint: {
		mon_wed: ParNudgeHint | null;
		thu_sun: ParNudgeHint | null;
	};
}

export interface InventorySupplierView {
	id: string;
	name: string;
	supplierGroup: 'food' | 'nonfood';
	orderingChannel: string;
	orderPhone: string;
	orderEmail: string;
	notes: string;
	leadTimeDays: number;
}

export interface StockOrderLineView {
	id: string;
	itemId: string;
	itemName: string;
	packLabel: string;
	baseUnit: string;
	packSize: number;
	onHandUnits: number;
	targetParUnitsSnapshot: number;
	suggestedPacks: number;
	orderedPacks: number;
	unitCostPenceSnapshot: number | null;
	receivedUnitCostPence: number | null;
}

export interface StockOrderSessionView {
	id: string;
	supplierId: string;
	supplierName: string;
	windowKey: DeliveryWindowKey;
	windowLabel: string;
	status: OrderSessionStatus;
	orderedAt: string | null;
	receivedAt: string | null;
	notes: string;
	totalEstimatedPence: number | null;
	stockValuationPence: number | null;
	totalPacks: number;
	lineCount: number;
	createdByName: string;
	createdAt: string;
	lines: StockOrderLineView[];
}

export interface PriceCreepAlertView {
	id: string;
	itemId: string;
	itemName: string;
	packLabel: string;
	supplierName: string;
	previousCostPence: number;
	newCostPence: number;
	pctChange: number;
	avgWeeklyPacks: number;
	estimatedVolume: boolean;
	weeklyImpactPence: number;
	monthlyImpactPence: number;
	annualisedImpactPence: number;
	source: PriceHistorySource;
	recordedAt: string;
}

export interface WeeklyTillSalesPoint {
	weekEnding: string;
	netSalesPence: number;
	foodPurchasesPence: number;
	coffeeDrinksUnits: number;
}

export interface WeeklyUsageRatioPoint {
	weekEnding: string;
	netSalesPence: number;
	orderedSpendPence: number | null;
	spendPer1000GbpSalesPence: number | null;
	unitsOrdered: number;
	coffeeDrinksUnits: number;
	unitsPer100CoffeeDrinks: number | null;
}

export interface RollingTillSalesSummary {
	rolling4WeekNetSalesPence: number;
	rolling4WeekFoodPurchasesPence: number;
	rolling4WeekCoffeeDrinksUnits: number;
	hasCategorySales: boolean;
	salesTrendFactor: number;
	weeklySeries: WeeklyTillSalesPoint[];
}

export interface TillImportRunView {
	id: string;
	sourceType: string;
	filename: string;
	dateRangeStart: string | null;
	dateRangeEnd: string | null;
	rowsProcessed: number;
	unmappedPluCount: number;
	status: string;
	importedAt: string;
}

export interface TillUnmappedPluView {
	id: string;
	rawPluName: string;
	normalizedPluName: string;
	totalUnitsSeen: number;
	lastSeenDate: string | null;
	suggestedCategoryKey: string | null;
}

export interface ItemYieldMetricView {
	itemId: string;
	itemName: string;
	baseUnit: string;
	packLabel: string;
	linkedCategories: string[];
	linkedSalesUnits: number;
	benchmarkMinPer100: number;
	benchmarkMaxPer100: number;
	consumedUnits: number;
	basis: ImplicitYieldResult['basis'];
	actualPer100: number | null;
	status: ImplicitYieldResult['status'];
	excessUnits: number;
	estimatedWeeklyLeakagePence: number | null;
}

export interface InventoryWorkspaceData {
	branchId: BranchId;
	canReadCost: boolean;
	canCount: boolean;
	canManagePar: boolean;
	canManageSuppliers: boolean;
	onboarding: {
		cafeVolumeTier: CafeVolumeTier;
		completedAt: string | null;
		targetGrossMarginPct: number;
	};
	suppliers: InventorySupplierView[];
	items: InventoryItemView[];
	sessions: StockOrderSessionView[];
	priceCreepAlerts: PriceCreepAlertView[];
	smartParRecommendations: Record<
		string,
		{ mon_wed: SmartParRecommendation; thu_sun: SmartParRecommendation }
	>;
	yieldMetrics: ItemYieldMetricView[];
	priceBumpBrief: {
		items: TillPriceBumpAdvice[];
		briefText: string;
		totalAnnualisedProtectedPence: number;
		targetGrossMarginPct: number;
	} | null;
	tillImports: TillImportRunView[];
	unmappedPlus: TillUnmappedPluView[];
	pluMappingCount: number;
	rollingCogs:
		| (RollingCogsResult & {
				openingStockPence: number;
				purchasesPence: number;
				closingStockPence: number;
				netSalesPence: number;
				snapshotCount: number;
				purchasesSource: 'wdb_goods' | 'order_sessions' | 'none';
				openingDate: string | null;
				closingDate: string | null;
		  })
		| null;
	tillSalesSummary: RollingTillSalesSummary;
	usageRatios: WeeklyUsageRatioPoint[];
	counts: {
		activeItems: number;
		draftSessions: number;
		sentSessions: number;
		receivedSessions: number;
		priceCreepAlertCount: number;
		unmappedPluCount: number;
	};
}

export interface DashboardMarginSummary {
	canReadCost: boolean;
	trackedItemsCount: number;
	openSentOrdersCount: number;
	snapshotCount: number;
	rollingCogsPercent: number | null;
	grossMarginPercent: number | null;
	cogsStatus: RollingCogsResult['status'];
	priceCreepAlertCount: number;
	topPriceCreep: {
		itemName: string;
		pctChange: number;
		annualisedImpactPence: number;
	} | null;
	stockLevelStats: {
		totalTrackedItems: number;
		outOfStockCount: number;
		belowReorderCount: number;
	};
}

function isCoffeeCategory(categoryKey: string): boolean {
	const norm = categoryKey.trim().toLowerCase();
	return (
		norm.includes('coffee') ||
		norm.includes('espresso') ||
		norm.includes('latte') ||
		norm.includes('flat_white') ||
		norm.includes('cappuccino') ||
		norm.includes('hot_drink')
	);
}

/**
 * Strictly read-only till sales helper pulling rolling Net Sales from `wdb_weeks`
 * and optional drink/category counts from `till_category_sales`.
 */
export async function getRollingTillSalesSummary(
	actor: StoreActor,
	branchId: BranchId,
	weeksCount = 8
): Promise<RollingTillSalesSummary> {
	assertStoreAccess(actor, { resource: 'inventory', action: 'readQty', branchId });

	const safeWeeks = Math.max(4, Math.min(12, Math.floor(weeksCount)));
	const cutoffIso = toIsoDate(daysAgoDate(safeWeeks * 7));

	const [wdbRows, categoryRows] = await Promise.all([
		db
			.select({
				weekEnding: schema.wdbWeeks.weekEnding,
				netSales: schema.wdbWeeks.netSales,
				foodPurchases: schema.wdbWeeks.foodPurchases
			})
			.from(schema.wdbWeeks)
			.where(and(eq(schema.wdbWeeks.branchId, branchId), eq(schema.wdbWeeks.hasSales, true)))
			.orderBy(desc(schema.wdbWeeks.weekEnding))
			.limit(safeWeeks),
		db
			.select({
				saleDate: schema.tillCategorySales.saleDate,
				categoryKey: schema.tillCategorySales.categoryKey,
				unitsSold: schema.tillCategorySales.unitsSold,
				netSalesPence: schema.tillCategorySales.netSalesPence
			})
			.from(schema.tillCategorySales)
			.where(
				and(
					eq(schema.tillCategorySales.branchId, branchId),
					gte(schema.tillCategorySales.saleDate, cutoffIso)
				)
			)
	]);

	const coffeeByWeek = new Map<string, number>();
	for (const row of categoryRows) {
		if (!isCoffeeCategory(row.categoryKey)) continue;
		const we = snapToSundayISO(row.saleDate);
		coffeeByWeek.set(we, (coffeeByWeek.get(we) ?? 0) + Math.max(0, row.unitsSold));
	}

	const canReadCost = hasPermission(actor, 'inventory', 'readCost');
	const weeklySeries: WeeklyTillSalesPoint[] = wdbRows
		.map((w) => ({
			weekEnding: w.weekEnding,
			netSalesPence: Math.max(0, Math.round(parseNumeric(w.netSales) * 100)),
			foodPurchasesPence: canReadCost
				? Math.max(0, Math.round(parseNumeric(w.foodPurchases) * 100))
				: 0,
			coffeeDrinksUnits: coffeeByWeek.get(w.weekEnding) ?? 0
		}))
		.sort((a, b) => a.weekEnding.localeCompare(b.weekEnding));

	const last4 = weeklySeries.slice(-4);
	const rolling4WeekNetSalesPence = last4.reduce((sum, w) => sum + w.netSalesPence, 0);
	const rolling4WeekFoodPurchasesPence = canReadCost
		? last4.reduce((sum, w) => sum + w.foodPurchasesPence, 0)
		: 0;
	const rolling4WeekCoffeeDrinksUnits = last4.reduce((sum, w) => sum + w.coffeeDrinksUnits, 0);

	// Compare last 2 weeks vs overall window average for gentle par-nudge scaling
	let salesTrendFactor = 1;
	if (weeklySeries.length >= 4) {
		const overallAvg = weeklySeries.reduce((s, w) => s + w.netSalesPence, 0) / weeklySeries.length;
		const recent2 = weeklySeries.slice(-2);
		const recentAvg = recent2.reduce((s, w) => s + w.netSalesPence, 0) / recent2.length;
		if (overallAvg > 0 && recentAvg > 0) {
			salesTrendFactor = Math.max(0.75, Math.min(1.35, round2(recentAvg / overallAvg)));
		}
	}

	return {
		rolling4WeekNetSalesPence,
		rolling4WeekFoodPurchasesPence,
		rolling4WeekCoffeeDrinksUnits,
		hasCategorySales: categoryRows.length > 0,
		salesTrendFactor,
		weeklySeries
	};
}

export async function getInventoryWorkspaceData(
	actor: StoreActor,
	branchId: BranchId
): Promise<InventoryWorkspaceData> {
	assertStoreAccess(actor, { resource: 'inventory', action: 'readQty', branchId });

	const canReadCost = hasPermission(actor, 'inventory', 'readCost');
	const canCount = hasPermission(actor, 'inventory', 'count');
	const canManagePar = hasPermission(actor, 'inventory', 'managePar');
	const canManageSuppliers =
		hasPermission(actor, 'inventory', 'manageSuppliers') ||
		hasPermission(actor, 'procurement', 'manageCatalogue');

	const eightWeeksAgo = daysAgoDate(56);
	const fourWeeksAgo = daysAgoDate(28);

	const [
		supplierRows,
		itemRows,
		sessionRows,
		priceHistoryRows,
		tillSalesSummary,
		settingsRows,
		demandLinkRows,
		tillImportRows,
		unmappedPluRows,
		pluMappingRows,
		catSales8wRows
	] = await Promise.all([
		db
			.select()
			.from(schema.orgSuppliers)
			.where(eq(schema.orgSuppliers.active, true))
			.orderBy(asc(schema.orgSuppliers.sortOrder), asc(schema.orgSuppliers.name)),
		db
			.select()
			.from(schema.inventoryItems)
			.where(eq(schema.inventoryItems.branchId, branchId))
			.orderBy(
				asc(schema.inventoryItems.storageZone),
				asc(schema.inventoryItems.sortOrder),
				asc(schema.inventoryItems.name)
			),
		db
			.select()
			.from(schema.stockOrderSessions)
			.where(eq(schema.stockOrderSessions.branchId, branchId))
			.orderBy(desc(schema.stockOrderSessions.createdAt))
			.limit(60),
		canReadCost
			? db
					.select()
					.from(schema.inventoryPriceHistory)
					.where(eq(schema.inventoryPriceHistory.branchId, branchId))
					.orderBy(desc(schema.inventoryPriceHistory.recordedAt))
					.limit(80)
			: Promise.resolve([]),
		getRollingTillSalesSummary(actor, branchId, 8),
		db
			.select()
			.from(schema.branchInventorySettings)
			.where(eq(schema.branchInventorySettings.branchId, branchId))
			.limit(1)
			.catch(() => []),
		db
			.select()
			.from(schema.inventoryItemDemandLinks)
			.where(eq(schema.inventoryItemDemandLinks.branchId, branchId))
			.catch(() => []),
		db
			.select()
			.from(schema.tillImportRuns)
			.where(eq(schema.tillImportRuns.branchId, branchId))
			.orderBy(desc(schema.tillImportRuns.importedAt))
			.limit(15)
			.catch(() => []),
		db
			.select()
			.from(schema.tillUnmappedPlus)
			.where(
				and(
					eq(schema.tillUnmappedPlus.branchId, branchId),
					isNull(schema.tillUnmappedPlus.resolvedAt)
				)
			)
			.orderBy(desc(schema.tillUnmappedPlus.totalUnitsSeen))
			.catch(() => []),
		db
			.select({ id: schema.tillPluMappings.id })
			.from(schema.tillPluMappings)
			.where(eq(schema.tillPluMappings.branchId, branchId))
			.catch(() => []),
		db
			.select()
			.from(schema.tillCategorySales)
			.where(
				and(
					eq(schema.tillCategorySales.branchId, branchId),
					gte(schema.tillCategorySales.saleDate, toIsoDate(eightWeeksAgo))
				)
			)
			.catch(() => [])
	]);

	const itemIds = itemRows.map((i) => i.id);
	const sessionIds = sessionRows.map((s) => s.id);

	const [parTargetRows, sessionLineRows] = await Promise.all([
		itemIds.length > 0
			? db
					.select()
					.from(schema.inventoryParTargets)
					.where(inArray(schema.inventoryParTargets.itemId, itemIds))
			: Promise.resolve([]),
		sessionIds.length > 0
			? db
					.select()
					.from(schema.stockOrderLines)
					.where(inArray(schema.stockOrderLines.sessionId, sessionIds))
			: Promise.resolve([])
	]);

	const supplierById = new Map(supplierRows.map((s) => [s.id, s]));
	const itemById = new Map(itemRows.map((i) => [i.id, i]));

	const parsByItem = new Map<string, { mon_wed: number; thu_sun: number; weekly: number }>();
	for (const pt of parTargetRows) {
		const cur = parsByItem.get(pt.itemId) ?? { mon_wed: 0, thu_sun: 0, weekly: 0 };
		const key = parseWindowKey(pt.windowKey);
		cur[key] = parseNumeric(pt.targetParUnits);
		parsByItem.set(pt.itemId, cur);
	}

	const linesBySession = new Map<string, typeof sessionLineRows>();
	for (const line of sessionLineRows) {
		const list = linesBySession.get(line.sessionId) ?? [];
		list.push(line);
		linesBySession.set(line.sessionId, list);
	}

	// Calculate rolling 4-week ordered pack velocity per item & per window
	const packsOrdered4wByItem = new Map<string, number>();
	const packsByItemWindow = new Map<string, { total: number; count: number }>();
	const orderedByWeek = new Map<string, { spendPence: number; units: number }>();

	for (const sess of sessionRows) {
		if (sess.status === 'draft') continue;
		const refDate = sess.orderedAt ?? sess.createdAt;
		const lines = linesBySession.get(sess.id) ?? [];

		if (refDate >= eightWeeksAgo) {
			const we = snapToSundayISO(toIsoDate(refDate));
			const bucket = orderedByWeek.get(we) ?? { spendPence: 0, units: 0 };
			bucket.spendPence += Math.max(0, sess.totalEstimatedPence);
			for (const l of lines) {
				if (l.orderedPacks > 0) {
					bucket.units += l.orderedPacks * (parseNumeric(l.packSizeSnapshot) || 1);
				}
			}
			orderedByWeek.set(we, bucket);
		}

		if (refDate >= fourWeeksAgo) {
			for (const l of lines) {
				if (l.orderedPacks <= 0) continue;
				packsOrdered4wByItem.set(
					l.itemId,
					(packsOrdered4wByItem.get(l.itemId) ?? 0) + l.orderedPacks
				);
				const wkKey = `${l.itemId}:${sess.windowKey}`;
				const entry = packsByItemWindow.get(wkKey) ?? { total: 0, count: 0 };
				entry.total += l.orderedPacks;
				entry.count += 1;
				packsByItemWindow.set(wkKey, entry);
			}
		}
	}

	const items: InventoryItemView[] = itemRows.map((row) => {
		const packSize = parseNumeric(row.packSize) || 1;
		const fallbackPar = parseNumeric(row.parLevel);
		const pars = parsByItem.get(row.id) ?? {
			mon_wed: fallbackPar,
			thu_sun: fallbackPar,
			weekly: fallbackPar
		};
		const total4wPacks = packsOrdered4wByItem.get(row.id) ?? 0;
		const avgWeeklyPacks = round2(total4wPacks / 4);

		const monWedStat = packsByItemWindow.get(`${row.id}:mon_wed`);
		const thuSunStat = packsByItemWindow.get(`${row.id}:thu_sun`);

		const monWedHint =
			monWedStat && monWedStat.count >= 2
				? calculateParNudgeHint({
						targetParUnits: pars.mon_wed,
						packSize,
						avgOrderedPacksPerWindow: monWedStat.total / monWedStat.count,
						salesTrendFactor: tillSalesSummary.salesTrendFactor
					})
				: null;
		const thuSunHint =
			thuSunStat && thuSunStat.count >= 2
				? calculateParNudgeHint({
						targetParUnits: pars.thu_sun,
						packSize,
						avgOrderedPacksPerWindow: thuSunStat.total / thuSunStat.count,
						salesTrendFactor: tillSalesSummary.salesTrendFactor
					})
				: null;

		const costPence =
			row.currentUnitCostPence > 0
				? row.currentUnitCostPence
				: row.unitCostGbp
					? Math.round(parseNumeric(row.unitCostGbp) * 100)
					: 0;

		return {
			id: row.id,
			branchId: row.branchId,
			supplierId: row.supplierId,
			supplierName: row.supplierId
				? (supplierById.get(row.supplierId)?.name ?? 'Unassigned')
				: 'Unassigned',
			name: row.name,
			category: row.category,
			storageZone: row.storageZone || 'Dry Store',
			sortOrder: row.sortOrder,
			baseUnit: row.baseUnit || row.unitOfMeasure || 'each',
			packSize,
			packLabel: row.packLabel || `1 ${row.baseUnit || row.unitOfMeasure || 'unit'}`,
			currentQty: parseNumeric(row.currentQty),
			currentUnitCostPence: canReadCost ? costPence : null,
			active: row.active,
			lastCountedAt: row.lastCountedAt ? row.lastCountedAt.toISOString() : null,
			parTargets: pars,
			avgWeeklyPacks,
			parNudgeHint: {
				mon_wed: monWedHint,
				thu_sun: thuSunHint
			}
		};
	});

	const sessions: StockOrderSessionView[] = sessionRows.map((sess) => {
		const lines = linesBySession.get(sess.id) ?? [];
		return {
			id: sess.id,
			supplierId: sess.supplierId,
			supplierName: supplierById.get(sess.supplierId)?.name ?? 'Supplier',
			windowKey: parseWindowKey(sess.windowKey),
			windowLabel: sess.windowLabel || getWindowLabel(sess.windowKey),
			status: parseOrderStatus(sess.status),
			orderedAt: sess.orderedAt ? sess.orderedAt.toISOString() : null,
			receivedAt: sess.receivedAt ? sess.receivedAt.toISOString() : null,
			notes: sess.notes,
			totalEstimatedPence: canReadCost ? sess.totalEstimatedPence : null,
			stockValuationPence: canReadCost ? sess.stockValuationPence : null,
			totalPacks: lines.reduce((sum, l) => sum + l.orderedPacks, 0),
			lineCount: lines.filter((l) => l.orderedPacks > 0).length,
			createdByName: sess.createdByName,
			createdAt: sess.createdAt.toISOString(),
			lines: lines.map((l) => {
				const item = itemById.get(l.itemId);
				return {
					id: l.id,
					itemId: l.itemId,
					itemName: item?.name ?? 'Unknown Item',
					packLabel: item?.packLabel ?? 'pack',
					baseUnit: item?.baseUnit ?? 'unit',
					packSize: parseNumeric(l.packSizeSnapshot) || 1,
					onHandUnits: parseNumeric(l.onHandUnits),
					targetParUnitsSnapshot: parseNumeric(l.targetParUnitsSnapshot),
					suggestedPacks: l.suggestedPacks,
					orderedPacks: l.orderedPacks,
					unitCostPenceSnapshot: canReadCost ? l.unitCostPenceSnapshot : null,
					receivedUnitCostPence: canReadCost ? l.receivedUnitCostPence : null
				};
			})
		};
	});

	// Build price-creep alerts (>= 3.0% increase) strictly for users with cost visibility
	const priceCreepAlerts: PriceCreepAlertView[] = [];
	if (canReadCost) {
		for (const ph of priceHistoryRows) {
			const pctVal = parseNumeric(ph.pctChange);
			if (pctVal < 3) continue;
			const item = itemById.get(ph.itemId);
			const total4w = packsOrdered4wByItem.get(ph.itemId) ?? 0;
			const avgWeeklyPacks = total4w > 0 ? round2(total4w / 4) : 1;
			const creep = detectPriceCreep({
				previousCostPence: ph.previousCostPence,
				newCostPence: ph.unitCostPence,
				avgWeeklyPacks,
				thresholdPercent: 3
			});
			if (!creep.isAlert) continue;

			priceCreepAlerts.push({
				id: ph.id,
				itemId: ph.itemId,
				itemName: item?.name ?? 'Unknown Item',
				packLabel: item?.packLabel ?? 'pack',
				supplierName: ph.supplierId
					? (supplierById.get(ph.supplierId)?.name ?? 'Supplier')
					: 'Unassigned',
				previousCostPence: ph.previousCostPence,
				newCostPence: ph.unitCostPence,
				pctChange: creep.pctChange,
				avgWeeklyPacks,
				estimatedVolume: total4w === 0,
				weeklyImpactPence: creep.weeklyImpactPence,
				monthlyImpactPence: creep.monthlyImpactPence,
				annualisedImpactPence: creep.annualisedImpactPence,
				source: parsePriceSource(ph.source),
				recordedAt: ph.recordedAt.toISOString()
			});
		}
	}

	// Build rolling 4-week CoGS % from completed stock snapshots + WDB sales/purchases
	let rollingCogs: InventoryWorkspaceData['rollingCogs'] = null;
	if (canReadCost) {
		const completedSnapshots = sessionRows
			.filter((s) => (s.status === 'sent' || s.status === 'received') && s.stockValuationPence > 0)
			.filter((s) => (s.orderedAt ?? s.createdAt) >= fourWeeksAgo)
			.sort(
				(a, b) => (a.orderedAt ?? a.createdAt).getTime() - (b.orderedAt ?? b.createdAt).getTime()
			);

		const openingSnap = completedSnapshots[0] ?? null;
		const closingSnap =
			completedSnapshots.length >= 2
				? (completedSnapshots[completedSnapshots.length - 1] ?? null)
				: null;

		const openingStockPence = openingSnap?.stockValuationPence ?? 0;
		const closingStockPence = closingSnap?.stockValuationPence ?? 0;

		const sessionPurchasesPence = completedSnapshots.reduce(
			(sum, s) => sum + Math.max(0, s.totalEstimatedPence),
			0
		);
		const useWdbPurchases = tillSalesSummary.rolling4WeekFoodPurchasesPence > 0;
		const purchasesPence = useWdbPurchases
			? tillSalesSummary.rolling4WeekFoodPurchasesPence
			: sessionPurchasesPence;
		const purchasesSource: 'wdb_goods' | 'order_sessions' | 'none' = useWdbPurchases
			? 'wdb_goods'
			: sessionPurchasesPence > 0
				? 'order_sessions'
				: 'none';

		const calc = calculateRollingCogsPercent({
			openingStockPence,
			purchasesPence,
			closingStockPence,
			netSalesPence: tillSalesSummary.rolling4WeekNetSalesPence,
			snapshotCount: completedSnapshots.length
		});

		rollingCogs = {
			...calc,
			openingStockPence,
			purchasesPence,
			closingStockPence,
			netSalesPence: tillSalesSummary.rolling4WeekNetSalesPence,
			snapshotCount: completedSnapshots.length,
			purchasesSource,
			openingDate: openingSnap
				? (openingSnap.orderedAt ?? openingSnap.createdAt).toISOString()
				: null,
			closingDate: closingSnap
				? (closingSnap.orderedAt ?? closingSnap.createdAt).toISOString()
				: null
		};
	}

	const usageRatios: WeeklyUsageRatioPoint[] = tillSalesSummary.weeklySeries.map((pt) => {
		const ordered = orderedByWeek.get(pt.weekEnding) ?? { spendPence: 0, units: 0 };
		const ratio = calculateSpendRatio({
			spendPence: ordered.spendPence,
			netSalesPence: pt.netSalesPence,
			unitsOrdered: ordered.units,
			coffeeDrinksUnits: pt.coffeeDrinksUnits
		});
		return {
			weekEnding: pt.weekEnding,
			netSalesPence: pt.netSalesPence,
			orderedSpendPence: canReadCost ? ordered.spendPence : null,
			spendPer1000GbpSalesPence: canReadCost ? ratio.spendPer1000GbpSalesPence : null,
			unitsOrdered: round2(ordered.units),
			coffeeDrinksUnits: pt.coffeeDrinksUnits,
			unitsPer100CoffeeDrinks: ratio.unitsPer100CoffeeDrinks
		};
	});

	const onboardingRow = settingsRows[0] ?? null;
	const targetGrossMarginPct = onboardingRow
		? parseNumeric(onboardingRow.targetGrossMarginPct)
		: 70;
	const onboarding = {
		cafeVolumeTier: parseVolumeTier(onboardingRow?.cafeVolumeTier),
		completedAt: onboardingRow?.inventoryOnboardingCompletedAt
			? onboardingRow.inventoryOnboardingCompletedAt.toISOString()
			: null,
		targetGrossMarginPct: targetGrossMarginPct > 0 ? targetGrossMarginPct : 70
	};

	// Group demand links by item
	const linksByItem = new Map<string, typeof demandLinkRows>();
	for (const dl of demandLinkRows) {
		const arr = linksByItem.get(dl.itemId) ?? [];
		arr.push(dl);
		linksByItem.set(dl.itemId, arr);
	}

	// Build Smart Par Recommendations & Yield Metrics
	const smartParRecommendations: InventoryWorkspaceData['smartParRecommendations'] = {};
	const yieldMetrics: ItemYieldMetricView[] = [];
	const servingsByItemId = new Map<string, number>();

	for (const item of items) {
		const itemLinks = linksByItem.get(item.id) ?? [];
		const linkedCatSet = new Set(itemLinks.map((l) => l.categoryKey));
		const firstLink = itemLinks[0] ?? null;
		if (firstLink) {
			servingsByItemId.set(item.id, parseNumeric(firstLink.servingsPerPack) || 10);
		}

		// Split linked category sales into Mon–Wed vs Thu–Sun windows over last 8 weeks
		const salesByWeekWindow = {
			mon_wed: new Map<string, number>(),
			thu_sun: new Map<string, number>()
		};
		let linkedSales4w = 0;
		const fourWeeksIso = toIsoDate(fourWeeksAgo);
		for (const cs of catSales8wRows) {
			if (!linkedCatSet.has(cs.categoryKey)) continue;
			const wk = getIsoWeekdayKey(cs.saleDate);
			const we = snapToSundayISO(cs.saleDate);
			salesByWeekWindow[wk].set(we, (salesByWeekWindow[wk].get(we) ?? 0) + cs.unitsSold);
			if (cs.saleDate >= fourWeeksIso) {
				linkedSales4w += cs.unitsSold;
			}
		}

		const buildRec = (wk: 'mon_wed' | 'thu_sun'): SmartParRecommendation => {
			const winEntries = [...salesByWeekWindow[wk].entries()].sort((a, b) =>
				a[0].localeCompare(b[0])
			);
			const weeksOfTillData = winEntries.length;
			const splitIdx = Math.max(1, Math.floor(weeksOfTillData / 2));
			const priorSlice = weeksOfTillData >= 2 ? winEntries.slice(0, splitIdx) : [];
			const recentSlice = weeksOfTillData >= 2 ? winEntries.slice(-splitIdx) : winEntries;
			const avgRecentSales =
				recentSlice.length > 0
					? recentSlice.reduce((s, [, v]) => s + v, 0) / recentSlice.length
					: 0;
			const avgPriorSales =
				priorSlice.length > 0 ? priorSlice.reduce((s, [, v]) => s + v, 0) / priorSlice.length : 0;

			const ordStat = packsByItemWindow.get(`${item.id}:${wk}`);
			const weeksOfOrderData = ordStat?.count ?? 0;
			const avgOrderedUnitsPerWindow =
				ordStat && ordStat.count > 0 ? (ordStat.total * item.packSize) / ordStat.count : 0;

			const catLabels = itemLinks.map((l) => l.categoryKey.replace(/_/g, ' '));
			return calculateSmartParRecommendation({
				windowKey: wk,
				currentParUnits: item.parTargets[wk],
				packSize: item.packSize,
				baseUnit: item.baseUnit,
				weeksOfOrderData,
				avgOrderedUnitsPerWindow,
				weeksOfTillData,
				avgCategorySalesPerWindow: avgRecentSales,
				priorCategorySalesPerWindow: avgPriorSales,
				linkedCategoryLabel: catLabels.length > 0 ? catLabels[0] : 'sales'
			});
		};

		smartParRecommendations[item.id] = {
			mon_wed: buildRec('mon_wed'),
			thu_sun: buildRec('thu_sun')
		};

		if (firstLink && linkedCatSet.size > 0) {
			const recentSnaps = sessionRows
				.filter((s) => s.status !== 'draft' && (s.orderedAt ?? s.createdAt) >= fourWeeksAgo)
				.sort(
					(a, b) => (a.orderedAt ?? a.createdAt).getTime() - (b.orderedAt ?? b.createdAt).getTime()
				);
			let openingOnHand = 0;
			let closingOnHand = 0;
			let hasStockSnapshots = false;
			if (recentSnaps.length >= 2) {
				const openLines = linesBySession.get(recentSnaps[0]!.id) ?? [];
				const closeLines = linesBySession.get(recentSnaps[recentSnaps.length - 1]!.id) ?? [];
				const openMatch = openLines.find((l) => l.itemId === item.id);
				const closeMatch = closeLines.find((l) => l.itemId === item.id);
				if (openMatch && closeMatch) {
					openingOnHand = parseNumeric(openMatch.onHandUnits);
					closingOnHand = parseNumeric(closeMatch.onHandUnits);
					hasStockSnapshots = true;
				}
			}

			const orderedUnits4w = (packsOrdered4wByItem.get(item.id) ?? 0) * item.packSize;
			const rawCostPence = itemById.get(item.id)?.currentUnitCostPence ?? 0;

			const yieldRes = calculateImplicitYieldRatio({
				openingOnHandUnits: openingOnHand,
				orderedUnits: orderedUnits4w,
				closingOnHandUnits: closingOnHand,
				hasStockSnapshots,
				linkedSalesUnits: linkedSales4w,
				benchmarkMinPer100: parseNumeric(firstLink.benchmarkUnitsPer100SalesMin),
				benchmarkMaxPer100: parseNumeric(firstLink.benchmarkUnitsPer100SalesMax),
				packSize: item.packSize,
				unitCostPence: canReadCost ? rawCostPence : 0,
				weeksCovered: 4
			});

			yieldMetrics.push({
				itemId: item.id,
				itemName: item.name,
				baseUnit: item.baseUnit,
				packLabel: item.packLabel,
				linkedCategories: [...linkedCatSet],
				linkedSalesUnits: linkedSales4w,
				benchmarkMinPer100: parseNumeric(firstLink.benchmarkUnitsPer100SalesMin),
				benchmarkMaxPer100: parseNumeric(firstLink.benchmarkUnitsPer100SalesMax),
				consumedUnits: yieldRes.consumedUnits,
				basis: yieldRes.basis,
				actualPer100: yieldRes.actualPer100,
				status: yieldRes.status,
				excessUnits: yieldRes.excessUnits,
				estimatedWeeklyLeakagePence: canReadCost ? yieldRes.estimatedWeeklyLeakagePence : null
			});
		}
	}

	// Build Next Till Price-Update Sheet (strictly gated by inventory:readCost)
	let priceBumpBrief: InventoryWorkspaceData['priceBumpBrief'] = null;
	if (canReadCost && priceCreepAlerts.length > 0) {
		// Deduplicate to latest alert per item
		const seenItems = new Set<string>();
		const adviceItems: TillPriceBumpAdvice[] = [];
		for (const alert of priceCreepAlerts) {
			if (seenItems.has(alert.itemId)) continue;
			seenItems.add(alert.itemId);
			adviceItems.push(
				calculateTillPriceBumpAdvice({
					itemName: alert.itemName,
					supplierName: alert.supplierName,
					previousCostPence: alert.previousCostPence,
					newCostPence: alert.newCostPence,
					pctChange: alert.pctChange,
					servingsPerPack: servingsByItemId.get(alert.itemId) ?? 10,
					avgWeeklyPacks: alert.avgWeeklyPacks,
					targetGrossMarginPct: onboarding.targetGrossMarginPct
				})
			);
		}
		const totalAnnualisedProtectedPence = adviceItems.reduce(
			(s, i) => s + i.annualisedMarginProtectedPence,
			0
		);
		const briefText = formatTillPriceUpdateBrief({
			cafeName: 'Spill The Beans',
			branchName: branchId,
			dateIso: toIsoDate(new Date()),
			targetGrossMarginPct: onboarding.targetGrossMarginPct,
			items: adviceItems
		});
		priceBumpBrief = {
			items: adviceItems,
			briefText,
			totalAnnualisedProtectedPence,
			targetGrossMarginPct: onboarding.targetGrossMarginPct
		};
	}

	return {
		branchId,
		canReadCost,
		canCount,
		canManagePar,
		canManageSuppliers,
		onboarding,
		suppliers: supplierRows.map((s) => ({
			id: s.id,
			name: s.name,
			supplierGroup: s.supplierGroup,
			orderingChannel: s.orderingChannel,
			orderPhone: s.orderPhone,
			orderEmail: s.orderEmail,
			notes: s.notes,
			leadTimeDays: s.leadTimeDays
		})),
		items,
		sessions,
		priceCreepAlerts,
		smartParRecommendations,
		yieldMetrics,
		priceBumpBrief,
		tillImports: tillImportRows.map((r) => ({
			id: r.id,
			sourceType: r.sourceType,
			filename: r.filename,
			dateRangeStart: r.dateRangeStart,
			dateRangeEnd: r.dateRangeEnd,
			rowsProcessed: r.rowsProcessed,
			unmappedPluCount: r.unmappedPluCount,
			status: r.status,
			importedAt: r.importedAt.toISOString()
		})),
		unmappedPlus: unmappedPluRows.map((u) => ({
			id: u.id,
			rawPluName: u.rawPluName,
			normalizedPluName: u.normalizedPluName,
			totalUnitsSeen: u.totalUnitsSeen,
			lastSeenDate: u.lastSeenDate,
			suggestedCategoryKey: u.suggestedCategoryKey
		})),
		pluMappingCount: pluMappingRows.length,
		rollingCogs,
		tillSalesSummary,
		usageRatios,
		counts: {
			activeItems: items.filter((i) => i.active).length,
			draftSessions: sessions.filter((s) => s.status === 'draft').length,
			sentSessions: sessions.filter((s) => s.status === 'sent').length,
			receivedSessions: sessions.filter((s) => s.status === 'received').length,
			priceCreepAlertCount: priceCreepAlerts.length,
			unmappedPluCount: unmappedPluRows.length
		}
	};
}

/**
 * Lightweight 1-wave dashboard summary (2–4 targeted queries instead of the 13-query workspace loader).
 */
export async function getDashboardMarginSummary(
	actor: StoreActor,
	branchId: BranchId
): Promise<DashboardMarginSummary> {
	assertStoreAccess(actor, { resource: 'inventory', action: 'readQty', branchId });

	const canReadCost = hasPermission(actor, 'inventory', 'readCost');
	const fourWeeksAgo = daysAgoDate(28);

	const [activeItemRows, recentSessions, priceHistoryRows, wdbRows] = await Promise.all([
		db
			.select({
				id: schema.inventoryItems.id,
				name: schema.inventoryItems.name,
				currentQty: schema.inventoryItems.currentQty,
				reorderPoint: schema.inventoryItems.reorderPoint
			})
			.from(schema.inventoryItems)
			.where(
				and(eq(schema.inventoryItems.branchId, branchId), eq(schema.inventoryItems.active, true))
			),
		db
			.select({
				status: schema.stockOrderSessions.status,
				orderedAt: schema.stockOrderSessions.orderedAt,
				createdAt: schema.stockOrderSessions.createdAt,
				totalEstimatedPence: schema.stockOrderSessions.totalEstimatedPence,
				stockValuationPence: schema.stockOrderSessions.stockValuationPence
			})
			.from(schema.stockOrderSessions)
			.where(eq(schema.stockOrderSessions.branchId, branchId))
			.orderBy(desc(schema.stockOrderSessions.createdAt))
			.limit(40),
		canReadCost
			? db
					.select({
						itemId: schema.inventoryPriceHistory.itemId,
						previousCostPence: schema.inventoryPriceHistory.previousCostPence,
						unitCostPence: schema.inventoryPriceHistory.unitCostPence,
						pctChange: schema.inventoryPriceHistory.pctChange
					})
					.from(schema.inventoryPriceHistory)
					.where(eq(schema.inventoryPriceHistory.branchId, branchId))
					.orderBy(desc(schema.inventoryPriceHistory.recordedAt))
					.limit(50)
			: Promise.resolve([]),
		canReadCost
			? db
					.select({
						netSales: schema.wdbWeeks.netSales,
						foodPurchases: schema.wdbWeeks.foodPurchases
					})
					.from(schema.wdbWeeks)
					.where(and(eq(schema.wdbWeeks.branchId, branchId), eq(schema.wdbWeeks.hasSales, true)))
					.orderBy(desc(schema.wdbWeeks.weekEnding))
					.limit(4)
			: Promise.resolve([])
	]);

	let outOfStockCount = 0;
	let belowReorderCount = 0;
	const itemNameById = new Map<string, string>();
	for (const item of activeItemRows) {
		itemNameById.set(item.id, item.name);
		const qty = parseNumeric(item.currentQty);
		const reorder = parseNumeric(item.reorderPoint);
		if (qty <= 0) outOfStockCount++;
		else if (qty <= reorder) belowReorderCount++;
	}

	const openSentOrdersCount = recentSessions.filter((s) => s.status === 'sent').length;

	let snapshotCount = 0;
	let rollingCogsPercent: number | null = null;
	let grossMarginPercent: number | null = null;
	let cogsStatus: RollingCogsResult['status'] = 'insufficient_data';
	let priceCreepAlertCount = 0;
	let topPriceCreep: DashboardMarginSummary['topPriceCreep'] = null;

	if (canReadCost) {
		const completedSnapshots = recentSessions
			.filter((s) => (s.status === 'sent' || s.status === 'received') && s.stockValuationPence > 0)
			.filter((s) => (s.orderedAt ?? s.createdAt) >= fourWeeksAgo)
			.sort(
				(a, b) => (a.orderedAt ?? a.createdAt).getTime() - (b.orderedAt ?? b.createdAt).getTime()
			);

		snapshotCount = completedSnapshots.length;
		const openingStockPence = completedSnapshots[0]?.stockValuationPence ?? 0;
		const closingStockPence =
			completedSnapshots.length >= 2
				? (completedSnapshots[completedSnapshots.length - 1]?.stockValuationPence ?? 0)
				: 0;
		const sessionPurchasesPence = completedSnapshots.reduce(
			(sum, s) => sum + Math.max(0, s.totalEstimatedPence),
			0
		);
		const wdbNetSalesPence = wdbRows.reduce(
			(sum, w) => sum + Math.max(0, Math.round(parseNumeric(w.netSales) * 100)),
			0
		);
		const wdbFoodPurchasesPence = wdbRows.reduce(
			(sum, w) => sum + Math.max(0, Math.round(parseNumeric(w.foodPurchases) * 100)),
			0
		);
		const purchasesPence =
			wdbFoodPurchasesPence > 0 ? wdbFoodPurchasesPence : sessionPurchasesPence;

		const calc = calculateRollingCogsPercent({
			openingStockPence,
			purchasesPence,
			closingStockPence,
			netSalesPence: wdbNetSalesPence,
			snapshotCount
		});
		rollingCogsPercent = calc.cogsPercent;
		grossMarginPercent = calc.grossMarginPercent;
		cogsStatus = calc.status;

		for (const ph of priceHistoryRows) {
			if (parseNumeric(ph.pctChange) < 3) continue;
			const creep = detectPriceCreep({
				previousCostPence: ph.previousCostPence,
				newCostPence: ph.unitCostPence,
				avgWeeklyPacks: 1,
				thresholdPercent: 3
			});
			if (!creep.isAlert) continue;
			priceCreepAlertCount++;
			if (!topPriceCreep) {
				topPriceCreep = {
					itemName: itemNameById.get(ph.itemId) ?? 'Unknown Item',
					pctChange: creep.pctChange,
					annualisedImpactPence: creep.annualisedImpactPence
				};
			}
		}
	}

	return {
		canReadCost,
		trackedItemsCount: activeItemRows.length,
		openSentOrdersCount,
		snapshotCount,
		rollingCogsPercent,
		grossMarginPercent,
		cogsStatus,
		priceCreepAlertCount,
		topPriceCreep,
		stockLevelStats: {
			totalTrackedItems: activeItemRows.length,
			outOfStockCount,
			belowReorderCount
		}
	};
}

export async function loadStarterCafeSet(
	actor: StoreActor,
	branchId: BranchId
): Promise<{ createdItems: number; totalStarterItems: number }> {
	assertStoreAccess(actor, { resource: 'inventory', action: 'managePar', branchId });
	const canWriteCost = hasPermission(actor, 'inventory', 'readCost');

	let createdItems = 0;

	await db.transaction(async (tx) => {
		// 1. Ensure starter suppliers exist
		const uniqueSuppliers = new Map<
			string,
			{ name: string; channel: OrderChannel; group: 'food' | 'nonfood' }
		>();
		for (const def of STARTER_CAFE_ITEMS) {
			if (!uniqueSuppliers.has(def.supplierName)) {
				uniqueSuppliers.set(def.supplierName, {
					name: def.supplierName,
					channel: def.supplierChannel,
					group: def.supplierGroup
				});
			}
		}

		for (const sup of uniqueSuppliers.values()) {
			await tx
				.insert(schema.orgSuppliers)
				.values({
					name: sup.name,
					supplierGroup: sup.group,
					orderingChannel: sup.channel
				})
				.onConflictDoNothing({ target: schema.orgSuppliers.name });
		}

		const allSuppliers = await tx.select().from(schema.orgSuppliers);
		const supplierByName = new Map(allSuppliers.map((s) => [s.name, s]));

		// 2. Insert starter items & mon_wed / thu_sun par targets idempotently
		for (const def of STARTER_CAFE_ITEMS) {
			const supplier = supplierByName.get(def.supplierName);
			const costPence = canWriteCost ? def.unitCostPence : 0;

			const [inserted] = await tx
				.insert(schema.inventoryItems)
				.values({
					branchId,
					supplierId: supplier?.id ?? null,
					name: def.name,
					category: def.category,
					storageZone: def.storageZone,
					sortOrder: def.sortOrder,
					unitOfMeasure: def.baseUnit,
					baseUnit: def.baseUnit,
					packSize: def.packSize.toFixed(3),
					packLabel: def.packLabel,
					currentUnitCostPence: costPence,
					unitCostGbp: canWriteCost ? (costPence / 100).toFixed(2) : null,
					parLevel: def.thuSunPar.toFixed(2),
					reorderPoint: Math.round(def.monWedPar * 0.4).toFixed(2),
					active: true
				})
				.onConflictDoNothing({
					target: [schema.inventoryItems.branchId, schema.inventoryItems.name]
				})
				.returning({ id: schema.inventoryItems.id });

			let targetItemId = inserted?.id;
			if (targetItemId) {
				createdItems++;
			} else {
				const [existing] = await tx
					.select({ id: schema.inventoryItems.id })
					.from(schema.inventoryItems)
					.where(
						and(
							eq(schema.inventoryItems.branchId, branchId),
							eq(schema.inventoryItems.name, def.name)
						)
					)
					.limit(1);
				targetItemId = existing?.id;
			}

			if (targetItemId) {
				await tx
					.insert(schema.inventoryParTargets)
					.values([
						{
							itemId: targetItemId,
							windowKey: 'mon_wed',
							windowLabel: 'Mon–Wed',
							targetParUnits: def.monWedPar.toFixed(3)
						},
						{
							itemId: targetItemId,
							windowKey: 'thu_sun',
							windowLabel: 'Thu–Sun',
							targetParUnits: def.thuSunPar.toFixed(3)
						}
					])
					.onConflictDoNothing({
						target: [schema.inventoryParTargets.itemId, schema.inventoryParTargets.windowKey]
					});
			}
		}

		await ensureDefaultDemandLinks(tx, branchId);
	});

	await writeAuditLog({
		actor,
		eventType: 'inventory_starter_loaded',
		severity: 'info',
		branch: branchId,
		targetName: 'Café Essentials Starter Set',
		detail: `Loaded starter set (${createdItems} new items added out of ${STARTER_CAFE_ITEMS.length})`
	});

	return { createdItems, totalStarterItems: STARTER_CAFE_ITEMS.length };
}

export interface UpsertInventoryItemInput {
	id?: string | null;
	branchId: BranchId;
	supplierId?: string | null;
	name: string;
	category: string;
	storageZone: string;
	sortOrder?: number;
	baseUnit: string;
	packSize: number;
	packLabel: string;
	currentUnitCostPence?: number | null;
	monWedPar: number;
	thuSunPar: number;
	active?: boolean;
}

export async function upsertInventoryItem(
	actor: StoreActor,
	input: UpsertInventoryItemInput
): Promise<{ id: string; priceCreepTriggered: boolean }> {
	assertStoreAccess(actor, {
		resource: 'inventory',
		action: 'managePar',
		branchId: input.branchId
	});

	const cleanName = input.name.trim();
	if (!cleanName) {
		error(400, 'Item name is required.');
	}
	if (!Number.isFinite(input.packSize) || input.packSize <= 0) {
		error(400, 'Pack size must be greater than zero.');
	}
	if (!Number.isFinite(input.monWedPar) || input.monWedPar < 0) {
		error(400, 'Mon–Wed par target must be zero or positive.');
	}
	if (!Number.isFinite(input.thuSunPar) || input.thuSunPar < 0) {
		error(400, 'Thu–Sun par target must be zero or positive.');
	}

	const wantsCostUpdate =
		input.currentUnitCostPence !== undefined && input.currentUnitCostPence !== null;
	if (wantsCostUpdate) {
		assertStoreAccess(actor, {
			resource: 'inventory',
			action: 'readCost',
			branchId: input.branchId
		});
		if (!Number.isInteger(input.currentUnitCostPence) || (input.currentUnitCostPence ?? 0) < 0) {
			error(400, 'Pack cost must be a non-negative integer in pence.');
		}
	}

	const cleanZone = input.storageZone.trim() || 'Dry Store';
	const cleanUnit = input.baseUnit.trim() || 'each';
	const cleanLabel = input.packLabel.trim() || `${input.packSize} ${cleanUnit}`;
	const cleanCategory = input.category.trim() || 'other';
	const safeSortOrder = Number.isFinite(input.sortOrder) ? Math.round(input.sortOrder!) : 0;

	let itemId = input.id?.trim() || '';
	let priceCreepTriggered = false;

	await db.transaction(async (tx) => {
		if (itemId) {
			const [existing] = await tx
				.select()
				.from(schema.inventoryItems)
				.where(
					and(
						eq(schema.inventoryItems.id, itemId),
						eq(schema.inventoryItems.branchId, input.branchId)
					)
				)
				.limit(1);
			if (!existing) {
				error(404, 'Inventory item not found.');
			}

			const nextCostPence = wantsCostUpdate
				? (input.currentUnitCostPence ?? 0)
				: existing.currentUnitCostPence;

			await tx
				.update(schema.inventoryItems)
				.set({
					supplierId:
						input.supplierId === undefined ? existing.supplierId : input.supplierId || null,
					name: cleanName,
					category: cleanCategory,
					storageZone: cleanZone,
					sortOrder: safeSortOrder,
					unitOfMeasure: cleanUnit,
					baseUnit: cleanUnit,
					packSize: input.packSize.toFixed(3),
					packLabel: cleanLabel,
					currentUnitCostPence: nextCostPence,
					unitCostGbp: wantsCostUpdate ? (nextCostPence / 100).toFixed(2) : existing.unitCostGbp,
					parLevel: Math.max(input.monWedPar, input.thuSunPar).toFixed(2),
					active: input.active ?? existing.active,
					updatedAt: new Date()
				})
				.where(eq(schema.inventoryItems.id, itemId));

			if (
				wantsCostUpdate &&
				existing.currentUnitCostPence > 0 &&
				nextCostPence !== existing.currentUnitCostPence
			) {
				const creep = detectPriceCreep({
					previousCostPence: existing.currentUnitCostPence,
					newCostPence: nextCostPence,
					avgWeeklyPacks: 1
				});
				priceCreepTriggered = creep.isAlert;
				await tx.insert(schema.inventoryPriceHistory).values({
					branchId: input.branchId,
					itemId,
					supplierId:
						input.supplierId === undefined ? existing.supplierId : input.supplierId || null,
					unitCostPence: nextCostPence,
					previousCostPence: existing.currentUnitCostPence,
					pctChange: creep.pctChange.toFixed(2),
					source: 'manual',
					recordedBy: actor.id
				});
			}
		} else {
			const costPence = wantsCostUpdate ? (input.currentUnitCostPence ?? 0) : 0;
			const [created] = await tx
				.insert(schema.inventoryItems)
				.values({
					branchId: input.branchId,
					supplierId: input.supplierId || null,
					name: cleanName,
					category: cleanCategory,
					storageZone: cleanZone,
					sortOrder: safeSortOrder,
					unitOfMeasure: cleanUnit,
					baseUnit: cleanUnit,
					packSize: input.packSize.toFixed(3),
					packLabel: cleanLabel,
					currentUnitCostPence: costPence,
					unitCostGbp: wantsCostUpdate ? (costPence / 100).toFixed(2) : null,
					parLevel: Math.max(input.monWedPar, input.thuSunPar).toFixed(2),
					reorderPoint: Math.round(input.monWedPar * 0.4).toFixed(2),
					active: input.active ?? true
				})
				.returning({ id: schema.inventoryItems.id });

			if (!created) throw new Error('Failed to create inventory item.');
			itemId = created.id;
		}

		// Upsert Mon–Wed & Thu–Sun par targets
		for (const target of [
			{ key: 'mon_wed', label: 'Mon–Wed', val: input.monWedPar },
			{ key: 'thu_sun', label: 'Thu–Sun', val: input.thuSunPar }
		]) {
			await tx
				.insert(schema.inventoryParTargets)
				.values({
					itemId,
					windowKey: target.key,
					windowLabel: target.label,
					targetParUnits: target.val.toFixed(3),
					updatedAt: new Date()
				})
				.onConflictDoUpdate({
					target: [schema.inventoryParTargets.itemId, schema.inventoryParTargets.windowKey],
					set: {
						windowLabel: target.label,
						targetParUnits: target.val.toFixed(3),
						updatedAt: new Date()
					}
				});
		}
	});

	return { id: itemId, priceCreepTriggered };
}

export async function toggleInventoryItemActive(
	actor: StoreActor,
	branchId: BranchId,
	itemId: string,
	active: boolean
): Promise<void> {
	assertStoreAccess(actor, { resource: 'inventory', action: 'managePar', branchId });
	await db
		.update(schema.inventoryItems)
		.set({ active, updatedAt: new Date() })
		.where(and(eq(schema.inventoryItems.id, itemId), eq(schema.inventoryItems.branchId, branchId)));
}

export async function reorderInventoryItem(
	actor: StoreActor,
	branchId: BranchId,
	itemId: string,
	direction: 'up' | 'down'
): Promise<void> {
	assertStoreAccess(actor, { resource: 'inventory', action: 'managePar', branchId });

	const rows = await db
		.select()
		.from(schema.inventoryItems)
		.where(
			and(eq(schema.inventoryItems.branchId, branchId), eq(schema.inventoryItems.active, true))
		)
		.orderBy(
			asc(schema.inventoryItems.storageZone),
			asc(schema.inventoryItems.sortOrder),
			asc(schema.inventoryItems.name)
		);

	const target = rows.find((r) => r.id === itemId);
	if (!target) error(404, 'Inventory item not found.');

	const sameZone = rows.filter((r) => r.storageZone === target.storageZone);
	const idx = sameZone.findIndex((r) => r.id === itemId);
	const swapIdx = direction === 'up' ? idx - 1 : idx + 1;
	if (swapIdx < 0 || swapIdx >= sameZone.length) return;

	const reordered = [...sameZone];
	const current = reordered[idx]!;
	const neighbor = reordered[swapIdx]!;
	reordered[idx] = neighbor;
	reordered[swapIdx] = current;

	await db.transaction(async (tx) => {
		for (let i = 0; i < reordered.length; i++) {
			const row = reordered[i]!;
			await tx
				.update(schema.inventoryItems)
				.set({ sortOrder: (i + 1) * 10, updatedAt: new Date() })
				.where(eq(schema.inventoryItems.id, row.id));
		}
	});
}

export async function createQuickSupplier(
	actor: StoreActor,
	input: {
		name: string;
		supplierGroup?: 'food' | 'nonfood';
		orderingChannel: 'whatsapp' | 'sms' | 'email';
		contactValue?: string;
		notes?: string;
	}
): Promise<{ id: string; name: string }> {
	const canManage =
		hasPermission(actor, 'inventory', 'manageSuppliers') ||
		hasPermission(actor, 'procurement', 'manageCatalogue');
	if (!canManage) {
		error(403, 'Forbidden: missing supplier management permission');
	}

	const cleanName = input.name.trim();
	if (!cleanName) error(400, 'Supplier name is required.');

	const contact = (input.contactValue ?? '').trim();
	const isEmail = input.orderingChannel === 'email';

	const [created] = await db
		.insert(schema.orgSuppliers)
		.values({
			name: cleanName,
			supplierGroup: input.supplierGroup ?? 'food',
			orderingChannel: input.orderingChannel,
			orderPhone: isEmail ? '' : contact,
			orderEmail: isEmail ? contact : '',
			notes: (input.notes ?? '').trim(),
			active: true
		})
		.onConflictDoNothing({ target: schema.orgSuppliers.name })
		.returning({ id: schema.orgSuppliers.id, name: schema.orgSuppliers.name });

	if (created) return created;

	const [existing] = await db
		.select({ id: schema.orgSuppliers.id, name: schema.orgSuppliers.name })
		.from(schema.orgSuppliers)
		.where(eq(schema.orgSuppliers.name, cleanName))
		.limit(1);
	if (!existing) throw new Error('Failed to create supplier.');
	return existing;
}

export interface SaveOrderSessionInput {
	sessionId?: string | null;
	branchId: BranchId;
	supplierId: string;
	windowKey: DeliveryWindowKey;
	status: 'draft' | 'sent';
	notes?: string;
	lines: ReadonlyArray<{
		itemId: string;
		onHandUnits: number;
		orderedPacks: number;
	}>;
}

export async function saveOrderSession(
	actor: StoreActor,
	input: SaveOrderSessionInput
): Promise<{ sessionId: string; status: OrderSessionStatus; totalPacks: number }> {
	assertStoreAccess(actor, { resource: 'inventory', action: 'count', branchId: input.branchId });

	if (!input.supplierId.trim()) {
		error(400, 'Please select a supplier.');
	}
	if (input.lines.length === 0) {
		error(400, 'No items provided for this order pass.');
	}

	const itemIds = [...new Set(input.lines.map((l) => l.itemId))];
	const [dbItems, dbPars, dbSupplier] = await Promise.all([
		db
			.select()
			.from(schema.inventoryItems)
			.where(
				and(
					eq(schema.inventoryItems.branchId, input.branchId),
					inArray(schema.inventoryItems.id, itemIds)
				)
			),
		db
			.select()
			.from(schema.inventoryParTargets)
			.where(
				and(
					inArray(schema.inventoryParTargets.itemId, itemIds),
					eq(schema.inventoryParTargets.windowKey, input.windowKey)
				)
			),
		db
			.select({ id: schema.orgSuppliers.id, name: schema.orgSuppliers.name })
			.from(schema.orgSuppliers)
			.where(eq(schema.orgSuppliers.id, input.supplierId))
			.limit(1)
	]);

	if (!dbSupplier[0]) {
		error(404, 'Supplier not found.');
	}

	const itemById = new Map(dbItems.map((i) => [i.id, i]));
	const parByItemId = new Map(dbPars.map((p) => [p.itemId, parseNumeric(p.targetParUnits)]));

	const computedLines = input.lines
		.map((l) => {
			const item = itemById.get(l.itemId);
			if (!item) return null;
			const onHandUnits = Number.isFinite(l.onHandUnits) && l.onHandUnits >= 0 ? l.onHandUnits : 0;
			const packSize = parseNumeric(item.packSize) || 1;
			const targetPar = parByItemId.get(item.id) ?? parseNumeric(item.parLevel);
			const suggestion = calculateOrderSuggestion({
				onHandUnits,
				targetParUnits: targetPar,
				packSize
			});
			const orderedPacks =
				Number.isFinite(l.orderedPacks) && l.orderedPacks >= 0
					? Math.floor(l.orderedPacks)
					: suggestion.suggestedPacks;
			const unitCostPence =
				item.currentUnitCostPence > 0
					? item.currentUnitCostPence
					: item.unitCostGbp
						? Math.round(parseNumeric(item.unitCostGbp) * 100)
						: 0;

			return {
				itemId: item.id,
				onHandUnits,
				targetParUnitsSnapshot: targetPar,
				packSizeSnapshot: packSize,
				suggestedPacks: suggestion.suggestedPacks,
				orderedPacks,
				unitCostPenceSnapshot: unitCostPence
			};
		})
		.filter((l): l is NonNullable<typeof l> => l !== null);

	if (computedLines.length === 0) {
		error(400, 'No valid inventory items found for this branch.');
	}

	const totalEstimatedPence = computedLines.reduce(
		(sum, l) => sum + l.orderedPacks * l.unitCostPenceSnapshot,
		0
	);
	const stockValuationPence = calculateStockValuationPence(
		computedLines.map((l) => ({
			onHandUnits: l.onHandUnits,
			packSize: l.packSizeSnapshot,
			unitCostPence: l.unitCostPenceSnapshot
		}))
	);
	const windowLabel = getWindowLabel(input.windowKey);
	const now = new Date();
	let sessionId = input.sessionId?.trim() || '';

	await db.transaction(async (tx) => {
		if (sessionId) {
			const [existing] = await tx
				.select({ id: schema.stockOrderSessions.id })
				.from(schema.stockOrderSessions)
				.where(
					and(
						eq(schema.stockOrderSessions.id, sessionId),
						eq(schema.stockOrderSessions.branchId, input.branchId)
					)
				)
				.limit(1);
			if (!existing) error(404, 'Order session not found.');

			await tx
				.update(schema.stockOrderSessions)
				.set({
					windowKey: input.windowKey,
					windowLabel,
					status: input.status,
					orderedAt: input.status === 'sent' ? now : null,
					notes: (input.notes ?? '').trim(),
					totalEstimatedPence,
					stockValuationPence,
					updatedAt: now
				})
				.where(eq(schema.stockOrderSessions.id, sessionId));

			await tx
				.delete(schema.stockOrderLines)
				.where(eq(schema.stockOrderLines.sessionId, sessionId));
		} else {
			const [created] = await tx
				.insert(schema.stockOrderSessions)
				.values({
					branchId: input.branchId,
					supplierId: input.supplierId,
					windowKey: input.windowKey,
					windowLabel,
					status: input.status,
					orderedAt: input.status === 'sent' ? now : null,
					notes: (input.notes ?? '').trim(),
					totalEstimatedPence,
					stockValuationPence,
					createdBy: actor.id,
					createdByName: actor.displayName || actor.name,
					createdAt: now,
					updatedAt: now
				})
				.returning({ id: schema.stockOrderSessions.id });

			if (!created) throw new Error('Failed to create stock order session.');
			sessionId = created.id;
		}

		await tx.insert(schema.stockOrderLines).values(
			computedLines.map((l) => ({
				sessionId,
				itemId: l.itemId,
				onHandUnits: l.onHandUnits.toFixed(3),
				targetParUnitsSnapshot: l.targetParUnitsSnapshot.toFixed(3),
				packSizeSnapshot: l.packSizeSnapshot.toFixed(3),
				suggestedPacks: l.suggestedPacks,
				orderedPacks: l.orderedPacks,
				unitCostPenceSnapshot: l.unitCostPenceSnapshot
			}))
		);

		// Sync latest physical shelf count back to inventory_items
		for (const l of computedLines) {
			await tx
				.update(schema.inventoryItems)
				.set({
					currentQty: l.onHandUnits.toFixed(2),
					lastCountedAt: now,
					updatedAt: now
				})
				.where(eq(schema.inventoryItems.id, l.itemId));
		}
	});

	const totalPacks = computedLines.reduce((sum, l) => sum + l.orderedPacks, 0);
	await writeAuditLog({
		actor,
		eventType: input.status === 'sent' ? 'inventory_order_sent' : 'inventory_order_draft',
		severity: 'info',
		branch: input.branchId,
		targetName: `${dbSupplier[0].name} (${windowLabel})`,
		detail: `Saved Walk & Order pass (${input.status}): ${totalPacks} packs across ${computedLines.length} counted items`
	});

	return { sessionId, status: input.status, totalPacks };
}

export interface ReceiveOrderSessionInput {
	branchId: BranchId;
	sessionId: string;
	costUpdates?: ReadonlyArray<{
		itemId: string;
		receivedUnitCostPence: number;
	}>;
}

export async function receiveOrderSession(
	actor: StoreActor,
	input: ReceiveOrderSessionInput
): Promise<{ priceChangesRecorded: number; priceCreepAlertsTriggered: number }> {
	assertStoreAccess(actor, { resource: 'inventory', action: 'count', branchId: input.branchId });

	const canUpdateCost = hasPermission(actor, 'inventory', 'readCost');
	const costUpdates = canUpdateCost ? (input.costUpdates ?? []) : [];
	if (!canUpdateCost && (input.costUpdates?.length ?? 0) > 0) {
		error(403, 'Forbidden: cost updates require inventory:readCost permission');
	}

	const [session] = await db
		.select()
		.from(schema.stockOrderSessions)
		.where(
			and(
				eq(schema.stockOrderSessions.id, input.sessionId),
				eq(schema.stockOrderSessions.branchId, input.branchId)
			)
		)
		.limit(1);

	if (!session) error(404, 'Order session not found.');

	let priceChangesRecorded = 0;
	let priceCreepAlertsTriggered = 0;
	const now = new Date();

	await db.transaction(async (tx) => {
		const sessionLines = await tx
			.select()
			.from(schema.stockOrderLines)
			.where(eq(schema.stockOrderLines.sessionId, session.id));

		const updateMap = new Map<string, number>();
		for (const u of costUpdates) {
			if (Number.isInteger(u.receivedUnitCostPence) && u.receivedUnitCostPence >= 0) {
				updateMap.set(u.itemId, u.receivedUnitCostPence);
			}
		}

		for (const line of sessionLines) {
			const revisedCost = updateMap.get(line.itemId);
			if (revisedCost === undefined) continue;

			await tx
				.update(schema.stockOrderLines)
				.set({ receivedUnitCostPence: revisedCost })
				.where(eq(schema.stockOrderLines.id, line.id));

			const [item] = await tx
				.select()
				.from(schema.inventoryItems)
				.where(eq(schema.inventoryItems.id, line.itemId))
				.limit(1);

			if (!item) continue;
			const previousCostPence =
				item.currentUnitCostPence > 0
					? item.currentUnitCostPence
					: item.unitCostGbp
						? Math.round(parseNumeric(item.unitCostGbp) * 100)
						: 0;

			if (revisedCost !== previousCostPence) {
				await tx
					.update(schema.inventoryItems)
					.set({
						currentUnitCostPence: revisedCost,
						unitCostGbp: (revisedCost / 100).toFixed(2),
						updatedAt: now
					})
					.where(eq(schema.inventoryItems.id, item.id));

				if (previousCostPence > 0) {
					const creep = detectPriceCreep({
						previousCostPence,
						newCostPence: revisedCost,
						avgWeeklyPacks: Math.max(1, line.orderedPacks)
					});
					await tx.insert(schema.inventoryPriceHistory).values({
						branchId: input.branchId,
						itemId: item.id,
						supplierId: item.supplierId ?? session.supplierId,
						unitCostPence: revisedCost,
						previousCostPence,
						pctChange: creep.pctChange.toFixed(2),
						source: 'receipt_checkin',
						recordedBy: actor.id,
						recordedAt: now
					});
					priceChangesRecorded++;
					if (creep.isAlert) priceCreepAlertsTriggered++;
				}
			}
		}

		await tx
			.update(schema.stockOrderSessions)
			.set({
				status: 'received',
				receivedAt: now,
				updatedAt: now
			})
			.where(eq(schema.stockOrderSessions.id, session.id));
	});

	await writeAuditLog({
		actor,
		eventType: 'inventory_order_received',
		severity: priceCreepAlertsTriggered > 0 ? 'warning' : 'info',
		branch: input.branchId,
		targetName: `Order ${session.id.slice(0, 8)}`,
		detail: `Checked in delivery (${priceChangesRecorded} pack cost change${priceChangesRecorded === 1 ? '' : 's'}, ${priceCreepAlertsTriggered} price-creep alert${priceCreepAlertsTriggered === 1 ? '' : 's'})`
	});

	return { priceChangesRecorded, priceCreepAlertsTriggered };
}

export interface TillCategorySaleInput {
	saleDate: string;
	categoryKey: string;
	unitsSold: number;
	netSalesPence: number;
	source?: string;
}

export async function importTillCategorySales(
	actor: StoreActor,
	branchId: BranchId,
	rows: readonly TillCategorySaleInput[]
): Promise<{ upserted: number }> {
	assertStoreAccess(actor, { resource: 'inventory', action: 'managePar', branchId });
	if (rows.length === 0) return { upserted: 0 };

	await db.transaction(async (tx) => {
		for (const row of rows) {
			await tx
				.insert(schema.tillCategorySales)
				.values({
					branchId,
					saleDate: row.saleDate,
					categoryKey: row.categoryKey.trim().toLowerCase(),
					unitsSold: Math.max(0, Math.round(row.unitsSold)),
					netSalesPence: Math.max(0, Math.round(row.netSalesPence)),
					source: (row.source ?? 'import').trim() || 'import'
				})
				.onConflictDoUpdate({
					target: [
						schema.tillCategorySales.branchId,
						schema.tillCategorySales.saleDate,
						schema.tillCategorySales.categoryKey
					],
					set: {
						unitsSold: Math.max(0, Math.round(row.unitsSold)),
						netSalesPence: Math.max(0, Math.round(row.netSalesPence)),
						source: (row.source ?? 'import').trim() || 'import'
					}
				});
		}
	});

	return { upserted: rows.length };
}

// ============================================================================
// Till PLU Ingestion Engine, Unmapped Triage, Smart Par & Onboarding Actions
// ============================================================================

export interface ImportTillPluInput {
	branchId: BranchId;
	rawText: string;
	filename?: string;
	fallbackDate?: string | null;
	sourceType?: 'csv_upload' | 'cli_script' | 'z_report_hook';
}

export interface ImportTillPluResult {
	status: 'completed' | 'needs_mapping' | 'duplicate_skipped';
	duplicate: boolean;
	runId: string;
	fileSha256: string;
	rowsProcessed: number;
	unmappedPluCount: number;
	autoRulesCreated: number;
	dateRangeStart: string | null;
	dateRangeEnd: string | null;
}

async function runTillPluImportCore(params: {
	branchId: BranchId;
	rawText: string;
	filename: string;
	fallbackDate: string | null;
	sourceType: 'csv_upload' | 'cli_script' | 'z_report_hook';
	importedByUserId: string | null;
	actorForAudit: StoreActor | null;
	deviceName?: string;
}): Promise<ImportTillPluResult> {
	const fileSha256 = sha256Text(params.rawText);

	const [existingRun] = await db
		.select({
			id: schema.tillImportRuns.id,
			rowsProcessed: schema.tillImportRuns.rowsProcessed,
			unmappedPluCount: schema.tillImportRuns.unmappedPluCount,
			dateRangeStart: schema.tillImportRuns.dateRangeStart,
			dateRangeEnd: schema.tillImportRuns.dateRangeEnd
		})
		.from(schema.tillImportRuns)
		.where(
			and(
				eq(schema.tillImportRuns.branchId, params.branchId),
				eq(schema.tillImportRuns.fileSha256, fileSha256)
			)
		)
		.limit(1);

	if (existingRun) {
		return {
			status: 'duplicate_skipped',
			duplicate: true,
			runId: existingRun.id,
			fileSha256,
			rowsProcessed: existingRun.rowsProcessed,
			unmappedPluCount: existingRun.unmappedPluCount,
			autoRulesCreated: 0,
			dateRangeStart: existingRun.dateRangeStart,
			dateRangeEnd: existingRun.dateRangeEnd
		};
	}

	const parsed = parseTillProductExport(params.rawText, { fallbackDate: params.fallbackDate });
	if (parsed.rows.length === 0) {
		error(400, parsed.errors[0] ?? 'No valid PLU sales rows found in export.');
	}

	const savedRows = await db
		.select()
		.from(schema.tillPluMappings)
		.where(eq(schema.tillPluMappings.branchId, params.branchId));

	const savedRules: SavedPluRule[] = savedRows.map((r) => ({
		normalizedPluName: r.normalizedPluName,
		matchMode: r.matchMode === 'contains' ? 'contains' : 'exact',
		categoryKey: parsePluCategoryKey(r.categoryKey),
		milkMultiplier: parseNumeric(r.milkMultiplier) || 1
	}));

	const applied = applyPluMappings(parsed.rows, savedRules);
	const status: 'completed' | 'needs_mapping' =
		applied.unmappedPlus.length > 0 ? 'needs_mapping' : 'completed';

	let runId = '';

	await db.transaction(async (tx) => {
		const [run] = await tx
			.insert(schema.tillImportRuns)
			.values({
				branchId: params.branchId,
				sourceType: params.sourceType,
				filename: params.filename.slice(0, 200),
				fileSha256,
				dateRangeStart: parsed.dateRangeStart,
				dateRangeEnd: parsed.dateRangeEnd,
				rowsProcessed: parsed.rows.length,
				unmappedPluCount: applied.unmappedPlus.length,
				status,
				importedBy: params.importedByUserId
			})
			.returning({ id: schema.tillImportRuns.id });

		if (!run) throw new Error('Failed to create till import run.');
		runId = run.id;

		// Save newly auto-classified rules
		for (const rule of applied.newAutoRules) {
			await tx
				.insert(schema.tillPluMappings)
				.values({
					branchId: params.branchId,
					rawPluName: rule.rawPluName,
					normalizedPluName: rule.normalizedPluName,
					matchMode: 'exact',
					categoryKey: rule.categoryKey,
					milkMultiplier: rule.milkMultiplier.toFixed(2),
					isAutoMatched: true
				})
				.onConflictDoNothing({
					target: [schema.tillPluMappings.branchId, schema.tillPluMappings.normalizedPluName]
				});
		}

		// Store raw daily PLUs so resolving unmapped items backfills instantly
		for (const row of parsed.rows) {
			await tx
				.insert(schema.tillRawPluDaily)
				.values({
					branchId: params.branchId,
					saleDate: row.saleDate,
					rawPluName: row.rawPluName,
					normalizedPluName: row.normalizedPluName,
					unitsSold: row.unitsSold,
					netSalesPence: row.netSalesPence,
					importRunId: runId
				})
				.onConflictDoUpdate({
					target: [
						schema.tillRawPluDaily.branchId,
						schema.tillRawPluDaily.saleDate,
						schema.tillRawPluDaily.normalizedPluName
					],
					set: {
						rawPluName: row.rawPluName,
						unitsSold: row.unitsSold,
						netSalesPence: row.netSalesPence,
						importRunId: runId
					}
				});
		}

		// Queue unmapped PLUs
		for (const u of applied.unmappedPlus) {
			const [existingUnmapped] = await tx
				.select()
				.from(schema.tillUnmappedPlus)
				.where(
					and(
						eq(schema.tillUnmappedPlus.branchId, params.branchId),
						eq(schema.tillUnmappedPlus.normalizedPluName, u.normalizedPluName)
					)
				)
				.limit(1);

			if (existingUnmapped) {
				await tx
					.update(schema.tillUnmappedPlus)
					.set({
						totalUnitsSeen: existingUnmapped.resolvedAt
							? u.totalUnitsSeen
							: existingUnmapped.totalUnitsSeen + u.totalUnitsSeen,
						lastSeenDate:
							!existingUnmapped.lastSeenDate || u.lastSeenDate > existingUnmapped.lastSeenDate
								? u.lastSeenDate
								: existingUnmapped.lastSeenDate,
						resolvedAt: null
					})
					.where(eq(schema.tillUnmappedPlus.id, existingUnmapped.id));
			} else {
				await tx.insert(schema.tillUnmappedPlus).values({
					branchId: params.branchId,
					rawPluName: u.rawPluName,
					normalizedPluName: u.normalizedPluName,
					totalUnitsSeen: u.totalUnitsSeen,
					lastSeenDate: u.lastSeenDate,
					suggestedCategoryKey: null,
					resolvedAt: null
				});
			}
		}

		await recomputeTillCategorySalesForDates(
			tx,
			params.branchId,
			parsed.rows.map((r) => r.saleDate)
		);
	});

	if (params.actorForAudit) {
		await writeAuditLog({
			actor: params.actorForAudit,
			eventType: 'till_plu_imported',
			severity: applied.unmappedPlus.length > 0 ? 'warning' : 'info',
			branch: params.branchId,
			targetName: params.filename,
			detail: `Imported ${parsed.rows.length} PLU rows (${applied.newAutoRules.length} auto-mapped, ${applied.unmappedPlus.length} unmapped)`
		});
	} else {
		await db.insert(schema.auditLogs).values({
			id: crypto.randomUUID(),
			occurredAt: new Date(),
			eventType: 'till_plu_imported',
			severity: applied.unmappedPlus.length > 0 ? 'warning' : 'info',
			actorUserId: null,
			actorName: `Till: ${params.deviceName ?? 'CLI Script'}`,
			actorRole: 'integration',
			branch: params.branchId,
			targetName: params.filename,
			detail: `Imported ${parsed.rows.length} PLU rows via CLI (${applied.unmappedPlus.length} unmapped)`
		});
	}

	return {
		status,
		duplicate: false,
		runId,
		fileSha256,
		rowsProcessed: parsed.rows.length,
		unmappedPluCount: applied.unmappedPlus.length,
		autoRulesCreated: applied.newAutoRules.length,
		dateRangeStart: parsed.dateRangeStart,
		dateRangeEnd: parsed.dateRangeEnd
	};
}

export async function importTillPluExport(
	actor: StoreActor,
	input: ImportTillPluInput
): Promise<ImportTillPluResult> {
	assertStoreAccess(actor, {
		resource: 'inventory',
		action: 'managePar',
		branchId: input.branchId
	});
	return runTillPluImportCore({
		branchId: input.branchId,
		rawText: input.rawText,
		filename: input.filename ?? 'till-export.csv',
		fallbackDate: input.fallbackDate ?? null,
		sourceType: input.sourceType ?? 'csv_upload',
		importedByUserId: actor.id,
		actorForAudit: actor
	});
}

export async function importTillPluExportFromDevice(
	device: { deviceId: string; deviceName: string; branchId: BranchId },
	input: Omit<ImportTillPluInput, 'branchId'>
): Promise<ImportTillPluResult> {
	return runTillPluImportCore({
		branchId: device.branchId,
		rawText: input.rawText,
		filename: input.filename ?? 'till-export.csv',
		fallbackDate: input.fallbackDate ?? null,
		sourceType: input.sourceType ?? 'cli_script',
		importedByUserId: null,
		actorForAudit: null,
		deviceName: device.deviceName
	});
}

export async function resolveUnmappedPlu(
	actor: StoreActor,
	input: {
		branchId: BranchId;
		normalizedPluName: string;
		categoryKey: TillPluCategoryKey;
		milkMultiplier?: number;
	}
): Promise<{ backfilledDates: number }> {
	assertStoreAccess(actor, {
		resource: 'inventory',
		action: 'managePar',
		branchId: input.branchId
	});

	const validCat = TILL_PLU_CATEGORIES.some((c) => c.key === input.categoryKey);
	if (!validCat) error(400, 'Invalid PLU category.');

	const norm = normalizePluName(input.normalizedPluName);
	if (!norm) error(400, 'Missing PLU name.');

	const mult =
		input.milkMultiplier !== undefined &&
		Number.isFinite(input.milkMultiplier) &&
		input.milkMultiplier >= 0
			? input.milkMultiplier
			: input.categoryKey === 'coffee_dairy' || input.categoryKey === 'coffee_alt_milk'
				? 1.0
				: 0;

	let backfilledDates = 0;

	await db.transaction(async (tx) => {
		const [unmapped] = await tx
			.select()
			.from(schema.tillUnmappedPlus)
			.where(
				and(
					eq(schema.tillUnmappedPlus.branchId, input.branchId),
					eq(schema.tillUnmappedPlus.normalizedPluName, norm)
				)
			)
			.limit(1);

		await tx
			.insert(schema.tillPluMappings)
			.values({
				branchId: input.branchId,
				rawPluName: unmapped?.rawPluName ?? input.normalizedPluName,
				normalizedPluName: norm,
				matchMode: 'exact',
				categoryKey: input.categoryKey,
				milkMultiplier: mult.toFixed(2),
				isAutoMatched: false
			})
			.onConflictDoUpdate({
				target: [schema.tillPluMappings.branchId, schema.tillPluMappings.normalizedPluName],
				set: {
					categoryKey: input.categoryKey,
					milkMultiplier: mult.toFixed(2),
					isAutoMatched: false,
					updatedAt: new Date()
				}
			});

		if (unmapped) {
			await tx
				.update(schema.tillUnmappedPlus)
				.set({ resolvedAt: new Date() })
				.where(eq(schema.tillUnmappedPlus.id, unmapped.id));
		}

		const affectedRows = await tx
			.select({ saleDate: schema.tillRawPluDaily.saleDate })
			.from(schema.tillRawPluDaily)
			.where(
				and(
					eq(schema.tillRawPluDaily.branchId, input.branchId),
					eq(schema.tillRawPluDaily.normalizedPluName, norm)
				)
			);

		const dates = [...new Set(affectedRows.map((r) => r.saleDate))];
		backfilledDates = dates.length;
		if (dates.length > 0) {
			await recomputeTillCategorySalesForDates(tx, input.branchId, dates);
		}
	});

	await writeAuditLog({
		actor,
		eventType: 'till_plu_mapped',
		severity: 'info',
		branch: input.branchId,
		targetName: input.normalizedPluName,
		detail: `Mapped PLU "${input.normalizedPluName}" -> ${input.categoryKey} (backfilled ${backfilledDates} day${backfilledDates === 1 ? '' : 's'})`
	});

	return { backfilledDates };
}

export async function applyRecommendedPar(
	actor: StoreActor,
	input: {
		branchId: BranchId;
		itemId: string;
		windowKey: DeliveryWindowKey;
		targetParUnits: number;
	}
): Promise<void> {
	assertStoreAccess(actor, {
		resource: 'inventory',
		action: 'managePar',
		branchId: input.branchId
	});
	if (!Number.isFinite(input.targetParUnits) || input.targetParUnits < 0) {
		error(400, 'Recommended par target must be zero or positive.');
	}

	const [item] = await db
		.select()
		.from(schema.inventoryItems)
		.where(
			and(
				eq(schema.inventoryItems.id, input.itemId),
				eq(schema.inventoryItems.branchId, input.branchId)
			)
		)
		.limit(1);
	if (!item) error(404, 'Inventory item not found.');

	const windowLabel = getWindowLabel(input.windowKey);

	await db.transaction(async (tx) => {
		await tx
			.insert(schema.inventoryParTargets)
			.values({
				itemId: input.itemId,
				windowKey: input.windowKey,
				windowLabel,
				targetParUnits: input.targetParUnits.toFixed(3),
				updatedAt: new Date()
			})
			.onConflictDoUpdate({
				target: [schema.inventoryParTargets.itemId, schema.inventoryParTargets.windowKey],
				set: {
					windowLabel,
					targetParUnits: input.targetParUnits.toFixed(3),
					updatedAt: new Date()
				}
			});
	});

	await writeAuditLog({
		actor,
		eventType: 'inventory_par_applied',
		severity: 'info',
		branch: input.branchId,
		targetName: item.name,
		detail: `Applied Smart Par recommendation for ${windowLabel}: ${input.targetParUnits} ${item.baseUnit}`
	});
}

export async function completeInventoryOnboarding(
	actor: StoreActor,
	input: {
		branchId: BranchId;
		cafeVolumeTier: CafeVolumeTier;
		targetGrossMarginPct?: number;
		applyTierScaling?: boolean;
	}
): Promise<{ itemsConfigured: number }> {
	assertStoreAccess(actor, {
		resource: 'inventory',
		action: 'managePar',
		branchId: input.branchId
	});

	// Ensure starter set + demand links are present
	await loadStarterCafeSet(actor, input.branchId);

	let itemsConfigured = 0;
	const now = new Date();
	const targetGm =
		input.targetGrossMarginPct !== undefined &&
		Number.isFinite(input.targetGrossMarginPct) &&
		input.targetGrossMarginPct >= 0 &&
		input.targetGrossMarginPct < 95
			? input.targetGrossMarginPct
			: 70;

	await db.transaction(async (tx) => {
		if (input.applyTierScaling !== false) {
			const items = await tx
				.select()
				.from(schema.inventoryItems)
				.where(eq(schema.inventoryItems.branchId, input.branchId));

			for (const def of STARTER_CAFE_ITEMS) {
				const matched = items.find((i) => i.name === def.name);
				if (!matched) continue;
				const monWedScaled = scaleParForVolumeTier(
					def.monWedPar,
					def.packSize,
					input.cafeVolumeTier
				);
				const thuSunScaled = scaleParForVolumeTier(
					def.thuSunPar,
					def.packSize,
					input.cafeVolumeTier
				);

				for (const target of [
					{ key: 'mon_wed', label: 'Mon–Wed', val: monWedScaled },
					{ key: 'thu_sun', label: 'Thu–Sun', val: thuSunScaled }
				]) {
					await tx
						.insert(schema.inventoryParTargets)
						.values({
							itemId: matched.id,
							windowKey: target.key,
							windowLabel: target.label,
							targetParUnits: target.val.toFixed(3),
							updatedAt: now
						})
						.onConflictDoUpdate({
							target: [schema.inventoryParTargets.itemId, schema.inventoryParTargets.windowKey],
							set: {
								targetParUnits: target.val.toFixed(3),
								updatedAt: now
							}
						});
				}
				itemsConfigured++;
			}
		}

		await ensureDefaultDemandLinks(tx, input.branchId);

		await tx
			.insert(schema.branchInventorySettings)
			.values({
				branchId: input.branchId,
				cafeVolumeTier: input.cafeVolumeTier,
				inventoryOnboardingCompletedAt: now,
				targetGrossMarginPct: targetGm.toFixed(2),
				updatedAt: now
			})
			.onConflictDoUpdate({
				target: schema.branchInventorySettings.branchId,
				set: {
					cafeVolumeTier: input.cafeVolumeTier,
					inventoryOnboardingCompletedAt: now,
					targetGrossMarginPct: targetGm.toFixed(2),
					updatedAt: now
				}
			});
	});

	await writeAuditLog({
		actor,
		eventType: 'inventory_onboarding_completed',
		severity: 'info',
		branch: input.branchId,
		targetName: 'Smart Par Onboarding',
		detail: `Completed onboarding (${input.cafeVolumeTier} tier, ${itemsConfigured} starter items scaled)`
	});

	return { itemsConfigured };
}

export async function loadDemoTillFixture(
	actor: StoreActor,
	branchId: BranchId
): Promise<ImportTillPluResult> {
	assertStoreAccess(actor, { resource: 'inventory', action: 'managePar', branchId });
	const todayIso = toIsoDate(new Date());
	const csv = generateSampleUkCafeTillCsv(todayIso, 6);
	return importTillPluExport(actor, {
		branchId,
		rawText: csv,
		filename: 'sample-uk-cafe-till-6weeks.csv',
		sourceType: 'csv_upload'
	});
}
