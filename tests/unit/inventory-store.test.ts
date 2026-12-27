import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { StoreActor } from '#lib/server/auth/guards';

const { mockDbTransaction, mockDbSelect } = vi.hoisted(() => ({
	mockDbTransaction: vi.fn(),
	mockDbSelect: vi.fn()
}));

vi.mock('#lib/server/db', () => ({
	db: {
		select: mockDbSelect,
		transaction: mockDbTransaction,
		insert: vi.fn(),
		update: vi.fn(),
		delete: vi.fn()
	},
	schema: {
		orgSuppliers: { id: 'id', name: 'name', active: 'active', sortOrder: 'sort_order' },
		inventoryItems: {
			id: 'id',
			branchId: 'branch_id',
			storageZone: 'storage_zone',
			sortOrder: 'sort_order',
			name: 'name',
			active: 'active'
		},
		inventoryParTargets: { itemId: 'item_id', windowKey: 'window_key' },
		stockOrderSessions: {
			id: 'id',
			branchId: 'branch_id',
			supplierId: 'supplier_id',
			createdAt: 'created_at'
		},
		stockOrderLines: { id: 'id', sessionId: 'session_id', itemId: 'item_id' },
		inventoryPriceHistory: { id: 'id', branchId: 'branch_id', recordedAt: 'recorded_at' },
		wdbWeeks: {
			branchId: 'branch_id',
			hasSales: 'has_sales',
			weekEnding: 'week_ending',
			netSales: 'net_sales',
			foodPurchases: 'food_purchases'
		},
		tillCategorySales: {
			branchId: 'branch_id',
			saleDate: 'sale_date',
			categoryKey: 'category_key',
			unitsSold: 'units_sold',
			netSalesPence: 'net_sales_pence'
		},
		tillImportRuns: {
			id: 'id',
			branchId: 'branch_id',
			fileSha256: 'file_sha256',
			rowsProcessed: 'rows_processed',
			unmappedPluCount: 'unmapped_plu_count',
			dateRangeStart: 'date_range_start',
			dateRangeEnd: 'date_range_end',
			importedAt: 'imported_at'
		},
		tillPluMappings: { branchId: 'branch_id', normalizedPluName: 'normalized_plu_name' },
		tillRawPluDaily: {
			branchId: 'branch_id',
			saleDate: 'sale_date',
			normalizedPluName: 'normalized_plu_name'
		},
		tillUnmappedPlus: {
			id: 'id',
			branchId: 'branch_id',
			normalizedPluName: 'normalized_plu_name',
			resolvedAt: 'resolved_at',
			totalUnitsSeen: 'total_units_seen'
		},
		inventoryItemDemandLinks: { branchId: 'branch_id', itemId: 'item_id' },
		branchInventorySettings: { branchId: 'branch_id' }
	}
}));

vi.mock('#lib/server/stores/audit', () => ({
	writeAuditLog: vi.fn(() => Promise.resolve())
}));

import * as inventoryStore from '#lib/server/stores/inventory.store';

const adminActor: StoreActor = {
	id: 'u-admin',
	name: 'Graeme',
	email: 'admin@example.com',
	role: 'admin',
	branchAccess: 'all',
	active: true,
	customPermissions: {}
};

const managerBfActor: StoreActor = {
	id: 'u-mgr-bf',
	name: 'Callum',
	email: 'mgr@example.com',
	role: 'manager',
	branchAccess: 'battlefield',
	active: true,
	customPermissions: {}
};

const staffBfActor: StoreActor = {
	id: 'u-staff-bf',
	name: 'Alex',
	email: 'staff@example.com',
	role: 'staff',
	branchAccess: 'battlefield',
	active: true,
	customPermissions: {}
};

async function expectHttpStatus(promise: Promise<unknown>, expectedStatus: number) {
	let caught: unknown;
	try {
		await promise;
	} catch (err) {
		caught = err;
	}
	expect(caught).toBeDefined();
	const httpErr = caught as { status?: number };
	expect(httpErr.status).toBe(expectedStatus);
}

beforeEach(() => {
	vi.clearAllMocks();
});

describe('inventoryStore RBAC & boundary validation', () => {
	it('blocks staff from reading workspace, counting, or loading starter items', async () => {
		await expectHttpStatus(
			inventoryStore.getInventoryWorkspaceData(staffBfActor, 'battlefield'),
			403
		);
		await expectHttpStatus(inventoryStore.loadStarterCafeSet(staffBfActor, 'battlefield'), 403);
		await expectHttpStatus(
			inventoryStore.saveOrderSession(staffBfActor, {
				branchId: 'battlefield',
				supplierId: 'sup-1',
				windowKey: 'mon_wed',
				status: 'draft',
				lines: [{ itemId: 'item-1', onHandUnits: 2, orderedPacks: 1 }]
			}),
			403
		);
		expect(mockDbSelect).not.toHaveBeenCalled();
	});

	it('blocks Battlefield manager from accessing Shawlands inventory', async () => {
		await expectHttpStatus(
			inventoryStore.getInventoryWorkspaceData(managerBfActor, 'shawlands'),
			403
		);
		await expectHttpStatus(inventoryStore.loadStarterCafeSet(managerBfActor, 'shawlands'), 403);
		expect(mockDbSelect).not.toHaveBeenCalled();
	});

	it('blocks managers without inventory:readCost from setting unit cost pence', async () => {
		await expectHttpStatus(
			inventoryStore.upsertInventoryItem(managerBfActor, {
				branchId: 'battlefield',
				name: 'Whole Milk 2L',
				category: 'dairy',
				storageZone: 'Walk-in Fridge',
				baseUnit: 'L',
				packSize: 2,
				packLabel: '2L bottle',
				currentUnitCostPence: 165,
				monWedPar: 36,
				thuSunPar: 54
			}),
			403
		);
		expect(mockDbTransaction).not.toHaveBeenCalled();
	});

	it('rejects invalid item input before touching the database', async () => {
		await expectHttpStatus(
			inventoryStore.upsertInventoryItem(adminActor, {
				branchId: 'battlefield',
				name: '   ',
				category: 'dairy',
				storageZone: 'Walk-in Fridge',
				baseUnit: 'L',
				packSize: 2,
				packLabel: '2L bottle',
				monWedPar: 36,
				thuSunPar: 54
			}),
			400
		);
		await expectHttpStatus(
			inventoryStore.upsertInventoryItem(adminActor, {
				branchId: 'battlefield',
				name: 'Whole Milk 2L',
				category: 'dairy',
				storageZone: 'Walk-in Fridge',
				baseUnit: 'L',
				packSize: 0,
				packLabel: '2L bottle',
				monWedPar: 36,
				thuSunPar: 54
			}),
			400
		);
		await expectHttpStatus(
			inventoryStore.upsertInventoryItem(adminActor, {
				branchId: 'battlefield',
				name: 'Whole Milk 2L',
				category: 'dairy',
				storageZone: 'Walk-in Fridge',
				baseUnit: 'L',
				packSize: 2,
				packLabel: '2L bottle',
				currentUnitCostPence: 165.5,
				monWedPar: 36,
				thuSunPar: 54
			}),
			400
		);
		expect(mockDbTransaction).not.toHaveBeenCalled();
	});

	it('rejects empty order sessions before touching the database', async () => {
		await expectHttpStatus(
			inventoryStore.saveOrderSession(adminActor, {
				branchId: 'battlefield',
				supplierId: 'sup-1',
				windowKey: 'mon_wed',
				status: 'draft',
				lines: []
			}),
			400
		);
		expect(mockDbTransaction).not.toHaveBeenCalled();
	});

	it('skips duplicate till PLU imports idempotently via SHA-256 hash', async () => {
		mockDbSelect.mockReturnValueOnce({
			from: vi.fn(() => ({
				where: vi.fn(() => ({
					limit: vi.fn(() =>
						Promise.resolve([
							{
								id: 'run-existing',
								rowsProcessed: 42,
								unmappedPluCount: 1,
								dateRangeStart: '2026-11-15',
								dateRangeEnd: '2026-12-26'
							}
						])
					)
				}))
			}))
		});

		const res = await inventoryStore.importTillPluExport(adminActor, {
			branchId: 'battlefield',
			rawText: 'Date,Product,Qty,Net\n20/12/2026,Flat White,10,34.00\n',
			filename: 'dup.csv'
		});
		expect(res.duplicate).toBe(true);
		expect(res.status).toBe('duplicate_skipped');
		expect(res.runId).toBe('run-existing');
		expect(mockDbTransaction).not.toHaveBeenCalled();
	});

	it('blocks staff from importing PLUs, resolving mappings, or completing onboarding', async () => {
		await expectHttpStatus(
			inventoryStore.importTillPluExport(staffBfActor, {
				branchId: 'battlefield',
				rawText: 'Date,Product,Qty,Net\n20/12/2026,Latte,5,17.50\n'
			}),
			403
		);
		await expectHttpStatus(
			inventoryStore.resolveUnmappedPlu(staffBfActor, {
				branchId: 'battlefield',
				normalizedPluName: 'mystery special #4',
				categoryKey: 'hot_kitchen'
			}),
			403
		);
		await expectHttpStatus(
			inventoryStore.completeInventoryOnboarding(staffBfActor, {
				branchId: 'battlefield',
				cafeVolumeTier: 'steady'
			}),
			403
		);
		expect(mockDbSelect).not.toHaveBeenCalled();
	});
});
