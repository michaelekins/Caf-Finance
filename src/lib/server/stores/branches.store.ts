import { error } from '@sveltejs/kit';
import { asc, eq, sql } from 'drizzle-orm';
import type { BranchId } from '#lib/domain/types';
import { isValidBranchSlug, slugifyBranchName } from '#lib/permissions';
import { assertStoreAccess } from '#lib/server/auth/guards';
import { db, schema, type BranchRow } from '#lib/server/db';
import { TtlCache } from '#lib/server/resilience';
import { writeAuditLog } from './audit';
import type { StoreActor } from './types';

const BRANCHES_CACHE_TTL_MS = 60_000;
const branchesCache = new TtlCache<BranchRow[]>(BRANCHES_CACHE_TTL_MS, 4);

export function clearBranchesCache(): void {
	branchesCache.clear();
}

async function loadAllBranchesCached(): Promise<BranchRow[]> {
	return branchesCache.getOrLoad('all', () =>
		db.select().from(schema.branches).orderBy(asc(schema.branches.name))
	);
}

export interface PublicBranchSummary {
	id: string;
	name: string;
	companyName: string;
	location: string;
}

export interface BranchRecordCounts {
	coldUnits: number;
	tempReadings: number;
	correctiveActions: number;
	weeklyTempVerifications: number;
	staffSignoffs: number;
	wdbWeeks: number;
	wdbPettyCash: number;
	wdbGoodsReceived: number;
	rotaEntries: number;
	checkCompletions: number;
	inventoryItems: number;
	purchaseOrders: number;
	supplierInvoices: number;
	tillDevices: number;
	otherRecords: number;
}

export interface BranchWithStats extends BranchRow {
	userCount: number;
	recordCounts: BranchRecordCounts;
	totalOperationalRecords: number;
}

export interface CreateBranchInput {
	id?: string;
	name: string;
	companyName: string;
	location: string;
	premises?: string;
	firstAider?: string;
	fireAssembly?: string;
	shutoffs?: string;
	localEho?: string;
	nearestAe?: string;
	gasEmergency?: string;
}

export interface UpdateBranchInput {
	name: string;
	companyName: string;
	location: string;
	premises?: string;
	firstAider?: string;
	fireAssembly?: string;
	shutoffs?: string;
	localEho?: string;
	nearestAe?: string;
	gasEmergency?: string;
}

const DEFAULT_EMERGENCY_PLACEHOLDER = 'TBC — update in Branches';

/**
 * Unauthenticated branch list for sign-in / sign-up screens.
 */
export async function listPublicBranches(): Promise<PublicBranchSummary[]> {
	const rows = await loadAllBranchesCached();
	return rows.map((b) => ({
		id: b.id,
		name: b.name,
		companyName: b.companyName,
		location: b.location
	}));
}

export async function listBranchIds(): Promise<BranchId[]> {
	const rows = await loadAllBranchesCached();
	return [...rows.map((r) => r.id)].sort();
}

export async function branchExists(branchId: string): Promise<boolean> {
	const clean = branchId.trim().toLowerCase();
	if (!clean || clean === 'all') return false;
	const rows = await loadAllBranchesCached();
	return rows.some((r) => r.id === clean);
}

export async function listBranches(actor: StoreActor): Promise<BranchRow[]> {
	assertStoreAccess(actor);
	const rows = await loadAllBranchesCached();
	if (actor.branchAccess === 'all') {
		return rows;
	}
	if (!actor.branchAccess) return [];
	return rows.filter((r) => r.id === actor.branchAccess);
}

export async function getBranchById(
	actor: StoreActor,
	branchId: BranchId
): Promise<BranchRow | null> {
	assertStoreAccess(actor, { branchId });
	const rows = await loadAllBranchesCached();
	return rows.find((r) => r.id === branchId) ?? null;
}

function toCountMap(rows: { branchId: string; count: number }[]): Map<string, number> {
	const map = new Map<string, number>();
	for (const r of rows) {
		map.set(r.branchId, r.count);
	}
	return map;
}

export async function listBranchesWithStats(actor: StoreActor): Promise<BranchWithStats[]> {
	assertStoreAccess(actor, { resource: 'branches', action: 'manage' });

	const [
		branches,
		userCounts,
		coldUnitCounts,
		tempReadingCounts,
		correctiveCounts,
		verifCounts,
		signoffCounts,
		wdbWeekCounts,
		pettyCashCounts,
		goodsCounts,
		rotaCounts,
		checkCompletionCounts,
		checkTemplateCounts,
		shiftPatternCounts,
		inventoryItemCounts,
		purchaseOrderCounts,
		supplierInvoiceCounts,
		tillDeviceCounts,
		andonResolutionCounts,
		commitmentCounts
	] = await Promise.all([
		db.select().from(schema.branches).orderBy(asc(schema.branches.name)),
		db
			.select({ branchId: schema.user.branchAccess, count: sql<number>`count(*)::int` })
			.from(schema.user)
			.groupBy(schema.user.branchAccess),
		db
			.select({ branchId: schema.coldUnits.branchId, count: sql<number>`count(*)::int` })
			.from(schema.coldUnits)
			.groupBy(schema.coldUnits.branchId),
		db
			.select({ branchId: schema.tempReadings.branchId, count: sql<number>`count(*)::int` })
			.from(schema.tempReadings)
			.groupBy(schema.tempReadings.branchId),
		db
			.select({ branchId: schema.correctiveActions.branchId, count: sql<number>`count(*)::int` })
			.from(schema.correctiveActions)
			.groupBy(schema.correctiveActions.branchId),
		db
			.select({
				branchId: schema.weeklyTempVerifications.branchId,
				count: sql<number>`count(*)::int`
			})
			.from(schema.weeklyTempVerifications)
			.groupBy(schema.weeklyTempVerifications.branchId),
		db
			.select({ branchId: schema.staffSignoffs.branchId, count: sql<number>`count(*)::int` })
			.from(schema.staffSignoffs)
			.groupBy(schema.staffSignoffs.branchId),
		db
			.select({ branchId: schema.wdbWeeks.branchId, count: sql<number>`count(*)::int` })
			.from(schema.wdbWeeks)
			.groupBy(schema.wdbWeeks.branchId),
		db
			.select({ branchId: schema.wdbPettyCash.branchId, count: sql<number>`count(*)::int` })
			.from(schema.wdbPettyCash)
			.groupBy(schema.wdbPettyCash.branchId),
		db
			.select({ branchId: schema.wdbGoodsReceived.branchId, count: sql<number>`count(*)::int` })
			.from(schema.wdbGoodsReceived)
			.groupBy(schema.wdbGoodsReceived.branchId),
		db
			.select({ branchId: schema.rotaEntries.branchId, count: sql<number>`count(*)::int` })
			.from(schema.rotaEntries)
			.groupBy(schema.rotaEntries.branchId),
		db
			.select({ branchId: schema.checkCompletions.branchId, count: sql<number>`count(*)::int` })
			.from(schema.checkCompletions)
			.groupBy(schema.checkCompletions.branchId),
		db
			.select({ branchId: schema.checkTemplates.branchId, count: sql<number>`count(*)::int` })
			.from(schema.checkTemplates)
			.groupBy(schema.checkTemplates.branchId),
		db
			.select({ branchId: schema.shiftPatterns.branchId, count: sql<number>`count(*)::int` })
			.from(schema.shiftPatterns)
			.groupBy(schema.shiftPatterns.branchId),
		db
			.select({ branchId: schema.inventoryItems.branchId, count: sql<number>`count(*)::int` })
			.from(schema.inventoryItems)
			.groupBy(schema.inventoryItems.branchId),
		db
			.select({ branchId: schema.purchaseOrders.branchId, count: sql<number>`count(*)::int` })
			.from(schema.purchaseOrders)
			.groupBy(schema.purchaseOrders.branchId),
		db
			.select({ branchId: schema.supplierInvoices.branchId, count: sql<number>`count(*)::int` })
			.from(schema.supplierInvoices)
			.groupBy(schema.supplierInvoices.branchId),
		db
			.select({ branchId: schema.tillDevices.branchId, count: sql<number>`count(*)::int` })
			.from(schema.tillDevices)
			.groupBy(schema.tillDevices.branchId),
		db
			.select({ branchId: schema.andonResolutions.branchId, count: sql<number>`count(*)::int` })
			.from(schema.andonResolutions)
			.groupBy(schema.andonResolutions.branchId),
		db
			.select({ branchId: schema.businessCommitments.branchId, count: sql<number>`count(*)::int` })
			.from(schema.businessCommitments)
			.groupBy(schema.businessCommitments.branchId)
	]);

	const usersMap = toCountMap(userCounts);
	const coldMap = toCountMap(coldUnitCounts);
	const tempMap = toCountMap(tempReadingCounts);
	const corrMap = toCountMap(correctiveCounts);
	const verifMap = toCountMap(verifCounts);
	const signoffMap = toCountMap(signoffCounts);
	const wdbMap = toCountMap(wdbWeekCounts);
	const pcMap = toCountMap(pettyCashCounts);
	const goodsMap = toCountMap(goodsCounts);
	const rotaMap = toCountMap(rotaCounts);
	const checkCompMap = toCountMap(checkCompletionCounts);
	const checkTplMap = toCountMap(
		checkTemplateCounts.filter((r): r is { branchId: string; count: number } => Boolean(r.branchId))
	);
	const shiftMap = toCountMap(
		shiftPatternCounts.filter((r): r is { branchId: string; count: number } => Boolean(r.branchId))
	);
	const invMap = toCountMap(inventoryItemCounts);
	const poMap = toCountMap(purchaseOrderCounts);
	const invcMap = toCountMap(supplierInvoiceCounts);
	const tillMap = toCountMap(tillDeviceCounts);
	const andonMap = toCountMap(andonResolutionCounts);
	const commitMap = toCountMap(
		commitmentCounts.filter((r): r is { branchId: string; count: number } => Boolean(r.branchId))
	);

	return branches.map((b) => {
		const recordCounts: BranchRecordCounts = {
			coldUnits: coldMap.get(b.id) ?? 0,
			tempReadings: tempMap.get(b.id) ?? 0,
			correctiveActions: corrMap.get(b.id) ?? 0,
			weeklyTempVerifications: verifMap.get(b.id) ?? 0,
			staffSignoffs: signoffMap.get(b.id) ?? 0,
			wdbWeeks: wdbMap.get(b.id) ?? 0,
			wdbPettyCash: pcMap.get(b.id) ?? 0,
			wdbGoodsReceived: goodsMap.get(b.id) ?? 0,
			rotaEntries: rotaMap.get(b.id) ?? 0,
			checkCompletions: checkCompMap.get(b.id) ?? 0,
			inventoryItems: invMap.get(b.id) ?? 0,
			purchaseOrders: poMap.get(b.id) ?? 0,
			supplierInvoices: invcMap.get(b.id) ?? 0,
			tillDevices: tillMap.get(b.id) ?? 0,
			otherRecords:
				(checkTplMap.get(b.id) ?? 0) +
				(shiftMap.get(b.id) ?? 0) +
				(andonMap.get(b.id) ?? 0) +
				(commitMap.get(b.id) ?? 0)
		};

		const totalOperationalRecords = Object.values(recordCounts).reduce((sum, n) => sum + n, 0);

		return {
			...b,
			userCount: usersMap.get(b.id) ?? 0,
			recordCounts,
			totalOperationalRecords
		};
	});
}

export async function createBranch(
	actor: StoreActor,
	input: CreateBranchInput
): Promise<BranchRow> {
	assertStoreAccess(actor, { resource: 'branches', action: 'manage' });

	const name = input.name.trim();
	const companyName = input.companyName.trim();
	const location = input.location.trim();

	if (!name) error(400, 'Branch name is required');
	if (!companyName) error(400, 'Company name is required');
	if (!location) error(400, 'Location is required');

	const rawSlug = input.id?.trim().toLowerCase() || slugifyBranchName(name);
	if (!isValidBranchSlug(rawSlug)) {
		error(
			400,
			'Branch slug ID must contain only lowercase letters, numbers, and single hyphens (and cannot be "all")'
		);
	}

	const [existing] = await db
		.select({ id: schema.branches.id })
		.from(schema.branches)
		.where(eq(schema.branches.id, rawSlug))
		.limit(1);

	if (existing) {
		error(409, `A branch with slug ID "${rawSlug}" already exists`);
	}

	const [created] = await db
		.insert(schema.branches)
		.values({
			id: rawSlug,
			name,
			companyName,
			location,
			premises: input.premises?.trim() || `${companyName}, ${location}`,
			firstAider: input.firstAider?.trim() || DEFAULT_EMERGENCY_PLACEHOLDER,
			fireAssembly: input.fireAssembly?.trim() || DEFAULT_EMERGENCY_PLACEHOLDER,
			shutoffs: input.shutoffs?.trim() || DEFAULT_EMERGENCY_PLACEHOLDER,
			localEho: input.localEho?.trim() || DEFAULT_EMERGENCY_PLACEHOLDER,
			nearestAe: input.nearestAe?.trim() || DEFAULT_EMERGENCY_PLACEHOLDER,
			gasEmergency: input.gasEmergency?.trim() || '0800 111 999'
		})
		.returning();

	if (!created) throw new Error('Failed to create branch.');
	clearBranchesCache();
	await writeAuditLog({
		actor,
		eventType: 'branch_created',
		severity: 'admin',
		branch: created.id,
		targetName: created.name,
		detail: `Created branch "${created.name}" (${created.id}) — ${created.companyName}`
	});

	return created;
}

export async function updateBranch(
	actor: StoreActor,
	branchId: BranchId,
	input: UpdateBranchInput
): Promise<BranchRow> {
	assertStoreAccess(actor, { resource: 'branches', action: 'manage' });

	const name = input.name.trim();
	const companyName = input.companyName.trim();
	const location = input.location.trim();

	if (!name) error(400, 'Branch name is required');
	if (!companyName) error(400, 'Company name is required');
	if (!location) error(400, 'Location is required');

	const [existing] = await db
		.select()
		.from(schema.branches)
		.where(eq(schema.branches.id, branchId))
		.limit(1);

	if (!existing) {
		error(404, `Branch "${branchId}" not found`);
	}

	const [updated] = await db
		.update(schema.branches)
		.set({
			name,
			companyName,
			location,
			premises: input.premises?.trim() || existing.premises,
			firstAider: input.firstAider?.trim() || existing.firstAider,
			fireAssembly: input.fireAssembly?.trim() || existing.fireAssembly,
			shutoffs: input.shutoffs?.trim() || existing.shutoffs,
			localEho: input.localEho?.trim() || existing.localEho,
			nearestAe: input.nearestAe?.trim() || existing.nearestAe,
			gasEmergency: input.gasEmergency?.trim() || existing.gasEmergency,
			updatedAt: new Date()
		})
		.where(eq(schema.branches.id, branchId))
		.returning();

	if (!updated) throw new Error('Branch not found.');
	clearBranchesCache();
	await writeAuditLog({
		actor,
		eventType: 'branch_updated',
		severity: 'admin',
		branch: updated.id,
		targetName: updated.name,
		detail: `Updated branch "${updated.name}" (${updated.id})`
	});

	return updated;
}

export async function deleteBranch(
	actor: StoreActor,
	branchId: BranchId,
	options?: { force?: boolean }
): Promise<{ deletedId: string; deletedName: string; deletedOperationalRecords: number }> {
	assertStoreAccess(actor, { resource: 'branches', action: 'manage' });

	const [target] = await db
		.select()
		.from(schema.branches)
		.where(eq(schema.branches.id, branchId))
		.limit(1);

	if (!target) {
		error(404, `Branch "${branchId}" not found`);
	}

	const totalBranches =
		(await db.select({ count: sql<number>`count(*)::int` }).from(schema.branches))[0]?.count ?? 0;

	if ((totalBranches ?? 0) <= 1) {
		error(400, 'Cannot delete the last remaining branch.');
	}

	const assignedUsers =
		(
			await db
				.select({ count: sql<number>`count(*)::int` })
				.from(schema.user)
				.where(eq(schema.user.branchAccess, branchId))
		)[0]?.count ?? 0;

	if ((assignedUsers ?? 0) > 0) {
		error(
			400,
			`Cannot delete branch while ${assignedUsers} user(s) are assigned to it. Reassign them in Team & Roles first.`
		);
	}

	const counts = await Promise.all([
		db
			.select({ count: sql<number>`count(*)::int` })
			.from(schema.coldUnits)
			.where(eq(schema.coldUnits.branchId, branchId)),
		db
			.select({ count: sql<number>`count(*)::int` })
			.from(schema.tempReadings)
			.where(eq(schema.tempReadings.branchId, branchId)),
		db
			.select({ count: sql<number>`count(*)::int` })
			.from(schema.correctiveActions)
			.where(eq(schema.correctiveActions.branchId, branchId)),
		db
			.select({ count: sql<number>`count(*)::int` })
			.from(schema.weeklyTempVerifications)
			.where(eq(schema.weeklyTempVerifications.branchId, branchId)),
		db
			.select({ count: sql<number>`count(*)::int` })
			.from(schema.staffSignoffs)
			.where(eq(schema.staffSignoffs.branchId, branchId)),
		db
			.select({ count: sql<number>`count(*)::int` })
			.from(schema.wdbWeeks)
			.where(eq(schema.wdbWeeks.branchId, branchId)),
		db
			.select({ count: sql<number>`count(*)::int` })
			.from(schema.wdbPettyCash)
			.where(eq(schema.wdbPettyCash.branchId, branchId)),
		db
			.select({ count: sql<number>`count(*)::int` })
			.from(schema.wdbGoodsReceived)
			.where(eq(schema.wdbGoodsReceived.branchId, branchId)),
		db
			.select({ count: sql<number>`count(*)::int` })
			.from(schema.rotaEntries)
			.where(eq(schema.rotaEntries.branchId, branchId)),
		db
			.select({ count: sql<number>`count(*)::int` })
			.from(schema.checkCompletions)
			.where(eq(schema.checkCompletions.branchId, branchId)),
		db
			.select({ count: sql<number>`count(*)::int` })
			.from(schema.checkTemplates)
			.where(eq(schema.checkTemplates.branchId, branchId)),
		db
			.select({ count: sql<number>`count(*)::int` })
			.from(schema.shiftPatterns)
			.where(eq(schema.shiftPatterns.branchId, branchId)),
		db
			.select({ count: sql<number>`count(*)::int` })
			.from(schema.inventoryItems)
			.where(eq(schema.inventoryItems.branchId, branchId)),
		db
			.select({ count: sql<number>`count(*)::int` })
			.from(schema.purchaseOrders)
			.where(eq(schema.purchaseOrders.branchId, branchId)),
		db
			.select({ count: sql<number>`count(*)::int` })
			.from(schema.supplierInvoices)
			.where(eq(schema.supplierInvoices.branchId, branchId)),
		db
			.select({ count: sql<number>`count(*)::int` })
			.from(schema.tillDevices)
			.where(eq(schema.tillDevices.branchId, branchId)),
		db
			.select({ count: sql<number>`count(*)::int` })
			.from(schema.andonResolutions)
			.where(eq(schema.andonResolutions.branchId, branchId)),
		db
			.select({ count: sql<number>`count(*)::int` })
			.from(schema.businessCommitments)
			.where(eq(schema.businessCommitments.branchId, branchId))
	]);

	const totalOperationalRecords = counts.reduce((sum, [row]) => sum + (row?.count ?? 0), 0);

	if (totalOperationalRecords > 0 && !options?.force) {
		error(
			409,
			`Branch "${target.name}" has ${totalOperationalRecords} operational record(s). Confirm force deletion to permanently remove all branch data.`
		);
	}

	await db.transaction(async (tx) => {
		// 1. CookSafe / Fridge & Sign-Offs
		await tx
			.delete(schema.correctiveActions)
			.where(eq(schema.correctiveActions.branchId, branchId));
		await tx.delete(schema.tempReadings).where(eq(schema.tempReadings.branchId, branchId));
		await tx
			.delete(schema.weeklyTempVerifications)
			.where(eq(schema.weeklyTempVerifications.branchId, branchId));
		await tx.delete(schema.coldUnits).where(eq(schema.coldUnits.branchId, branchId));
		await tx.delete(schema.staffSignoffs).where(eq(schema.staffSignoffs.branchId, branchId));

		// 2. WDB & Rota
		await tx.delete(schema.wdbPettyCash).where(eq(schema.wdbPettyCash.branchId, branchId));
		await tx.delete(schema.wdbGoodsReceived).where(eq(schema.wdbGoodsReceived.branchId, branchId));
		await tx.delete(schema.rotaEntries).where(eq(schema.rotaEntries.branchId, branchId));
		await tx.delete(schema.wdbWeeks).where(eq(schema.wdbWeeks.branchId, branchId));

		// 3. Daily Checks, Inspections, Issues & Shifts
		await tx.delete(schema.taskIssues).where(eq(schema.taskIssues.branchId, branchId));
		await tx.delete(schema.taskInspections).where(eq(schema.taskInspections.branchId, branchId));
		await tx.delete(schema.checkCompletions).where(eq(schema.checkCompletions.branchId, branchId));
		await tx.delete(schema.taskAssignments).where(eq(schema.taskAssignments.branchId, branchId));
		await tx.delete(schema.checkTemplates).where(eq(schema.checkTemplates.branchId, branchId));
		await tx.delete(schema.shiftPatterns).where(eq(schema.shiftPatterns.branchId, branchId));

		// 4. Andon & Business Commitments
		await tx.delete(schema.andonResolutions).where(eq(schema.andonResolutions.branchId, branchId));
		await tx
			.delete(schema.businessCommitments)
			.where(eq(schema.businessCommitments.branchId, branchId));

		// 5. Procurement & Inventory
		await tx.delete(schema.supplierInvoices).where(eq(schema.supplierInvoices.branchId, branchId));
		await tx.delete(schema.purchaseOrders).where(eq(schema.purchaseOrders.branchId, branchId));
		await tx.delete(schema.stockMovements).where(eq(schema.stockMovements.branchId, branchId));
		await tx
			.delete(schema.stockOrderSessions)
			.where(eq(schema.stockOrderSessions.branchId, branchId));
		await tx
			.delete(schema.inventoryPriceHistory)
			.where(eq(schema.inventoryPriceHistory.branchId, branchId));
		await tx
			.delete(schema.inventoryItemDemandLinks)
			.where(eq(schema.inventoryItemDemandLinks.branchId, branchId));
		await tx.delete(schema.inventoryItems).where(eq(schema.inventoryItems.branchId, branchId));
		await tx
			.delete(schema.branchInventorySettings)
			.where(eq(schema.branchInventorySettings.branchId, branchId));

		// 6. Till Devices & PLU Sync
		await tx.delete(schema.tillRawPluDaily).where(eq(schema.tillRawPluDaily.branchId, branchId));
		await tx.delete(schema.tillImportRuns).where(eq(schema.tillImportRuns.branchId, branchId));
		await tx.delete(schema.tillUnmappedPlus).where(eq(schema.tillUnmappedPlus.branchId, branchId));
		await tx.delete(schema.tillPluMappings).where(eq(schema.tillPluMappings.branchId, branchId));
		await tx
			.delete(schema.tillCategorySales)
			.where(eq(schema.tillCategorySales.branchId, branchId));
		await tx.delete(schema.tillDevices).where(eq(schema.tillDevices.branchId, branchId));

		// 7. Finally, delete the branch itself
		await tx.delete(schema.branches).where(eq(schema.branches.id, branchId));
	});
	clearBranchesCache();

	await writeAuditLog({
		actor,
		eventType: 'branch_deleted',
		severity: 'admin',
		branch: 'all',
		targetName: target.name,
		detail: `Deleted branch "${target.name}" (${target.id})${totalOperationalRecords > 0 ? ` along with ${totalOperationalRecords} operational record(s)` : ''}`
	});

	return {
		deletedId: target.id,
		deletedName: target.name,
		deletedOperationalRecords: totalOperationalRecords
	};
}

export async function updateBranchQuickRef(
	actor: StoreActor,
	branchId: BranchId,
	patch: Partial<
		Pick<
			BranchRow,
			| 'premises'
			| 'firstAider'
			| 'fireAssembly'
			| 'shutoffs'
			| 'localEho'
			| 'nearestAe'
			| 'gasEmergency'
		>
	>
): Promise<BranchRow> {
	assertStoreAccess(actor, { roles: ['admin', 'manager'], branchId });

	const [updated] = await db
		.update(schema.branches)
		.set({
			...patch,
			updatedAt: new Date()
		})
		.where(eq(schema.branches.id, branchId))
		.returning();

	await writeAuditLog({
		actor,
		eventType: 'branch_quickref_updated',
		severity: 'admin',
		branch: branchId,
		targetName: branchId,
		detail: `Updated site emergency & quick-reference details for ${branchId}`
	});

	if (!updated) throw new Error('Branch not found.');
	clearBranchesCache();
	return updated;
}

export async function recordBranchSwitch(actor: StoreActor, targetBranch: BranchId): Promise<void> {
	assertStoreAccess(actor, { branchId: targetBranch });
	await writeAuditLog({
		actor,
		eventType: 'branch_switch',
		severity: 'info',
		branch: targetBranch,
		targetName: targetBranch,
		detail: `Switched active workspace branch to ${targetBranch}`
	});
}
