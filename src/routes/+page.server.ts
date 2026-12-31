import { parseNumeric } from '#lib/domain/calculations';
import { computeDataFreshnessFeeds } from '#lib/domain/finance-periods';
import { buildRoleFocusQueue, evaluateStockLevelSignal } from '#lib/domain/focus';
import { getAllowedFinanceTabs, hasPermission } from '#lib/permissions';
import { requireActiveBranch, requireAuth, toStoreActor } from '#lib/server/auth/guards';
import { withTimeout } from '#lib/server/resilience';
import {
	branchesStore,
	checksStore,
	financeStore,
	fridgeStore,
	hsStore,
	inventoryStore,
	wdbStore
} from '#lib/server/stores';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ locals, url }) => {
	const ctx = requireAuth(locals, url.pathname);
	const actor = toStoreActor(ctx.user);
	const branchId = requireActiveBranch(ctx);

	const canFridge = hasPermission(ctx.user, 'fridge', 'read');
	const canSignoff = hasPermission(ctx.user, 'signoff', 'read');
	const canManual = hasPermission(ctx.user, 'manual', 'read');
	const canWdb = hasPermission(ctx.user, 'wdb', 'read');
	const canFinancePnl = hasPermission(ctx.user, 'finance', 'pnl');
	const canChecks = hasPermission(ctx.user, 'checks', 'read');
	const canInventory = hasPermission(ctx.user, 'inventory', 'readQty');
	const allowedFinanceTabs = getAllowedFinanceTabs(ctx.user);
	const todayIso = new Date().toISOString().slice(0, 10);

	// Single parallel wave — no `await parent()` waterfall, no duplicate store calls.
	const [
		branch,
		fridgeSnap,
		signoffStats,
		handbookStats,
		latestWdb,
		financeSnapshot,
		checksSnap,
		inventoryMarginSummary
	] = await Promise.all([
		branchesStore.getBranchById(actor, branchId),
		canFridge ? fridgeStore.getHomeFridgeSnapshot(actor, branchId) : Promise.resolve(null),
		canSignoff
			? hsStore.getSignoffStats(actor, branchId)
			: Promise.resolve({ total: 0, verified: 0, pending: 0 }),
		canManual ? hsStore.getHandbookStats(actor) : Promise.resolve({ passed: 0, total: 10 }),
		canWdb ? wdbStore.getLatestWdbSummaryForHome(actor, branchId) : Promise.resolve(null),
		canFinancePnl ? financeStore.getFinanceHomeSnapshot(actor) : Promise.resolve(null),
		canChecks
			? checksStore.getChecksSummarySnapshot(actor, branchId, todayIso)
			: Promise.resolve(null),
		canInventory
			? withTimeout(inventoryStore.getDashboardMarginSummary(actor, branchId), null, {
					timeoutMs: 2500,
					operationName: 'home.inventoryMarginSummary'
				})
			: Promise.resolve(null)
	]);

	const stockStats = inventoryMarginSummary?.stockLevelStats;
	const stockSignal =
		stockStats && stockStats.totalTrackedItems > 0
			? evaluateStockLevelSignal({
					branchId,
					periodKey: todayIso,
					totalTrackedItems: stockStats.totalTrackedItems,
					outOfStockCount: stockStats.outOfStockCount,
					belowReorderCount: stockStats.belowReorderCount
				})
			: null;

	const focusQueue = buildRoleFocusQueue(stockSignal ? [stockSignal] : [], ctx.user.role);
	const dataFreshness =
		canFinancePnl || canWdb
			? computeDataFreshnessFeeds(
					{
						latestBankDate: financeSnapshot?.latestBankTxnDate ?? null,
						latestPayrollDate: financeSnapshot?.latestVerifiedPayrollDate ?? null,
						latestWdbDate: latestWdb?.weekEnding ?? null
					},
					todayIso
				)
			: [];

	return {
		branch,
		fridgeSummary: fridgeSnap?.summary ?? null,
		weeklyCorrectiveActionsCount: fridgeSnap?.weeklyCorrectiveActionsCount ?? 0,
		fridgeWeekVerified: fridgeSnap?.weekVerified ?? false,
		latestWdb: latestWdb
			? {
					branchId: latestWdb.branchId,
					weekEnding: latestWdb.weekEnding,
					grossSales: parseNumeric(latestWdb.grossSales),
					netSales: parseNumeric(latestWdb.netSales),
					foodGpPct: parseNumeric(latestWdb.foodGpPct),
					cashVariance: parseNumeric(latestWdb.cashVariance),
					rotaActualHrs: parseNumeric(latestWdb.rotaActualHrs)
				}
			: null,
		financeSnapshot,
		dataFreshness,
		signoffStats,
		handbookStats,
		checksSummary: checksSnap?.summary ?? null,
		todayChecks: checksSnap?.todayChecks ?? [],
		stockSignal,
		focusQueue,
		inventoryMarginSummary,
		allowedFinanceTabCount: allowedFinanceTabs.length
	};
};
