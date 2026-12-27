import { fail } from '@sveltejs/kit';
import {
	gbpToPence,
	getDefaultDeliveryWindow,
	type CafeVolumeTier,
	type DeliveryWindowKey
} from '#lib/domain/inventory';
import { TILL_PLU_CATEGORIES, type TillPluCategoryKey } from '#lib/domain/till-parser';
import { requireActiveBranch, requirePermission, toStoreActor } from '#lib/server/auth/guards';
import { branchesStore, inventoryStore } from '#lib/server/stores';
import type { Actions, PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ locals, url }) => {
	const ctx = requirePermission(locals, 'inventory', 'readQty', url.pathname + url.search);
	const actor = toStoreActor(ctx.user);
	const branchId = requireActiveBranch(ctx);

	const [workspace, branch] = await Promise.all([
		inventoryStore.getInventoryWorkspaceData(actor, branchId),
		branchesStore.getBranchById(actor, branchId)
	]);

	const defaultWindow = getDefaultDeliveryWindow(new Date().getDay());

	return {
		branchId,
		branchName: branch?.name ?? branchId,
		workspace,
		defaultWindow
	};
};

export const actions: Actions = {
	loadStarterSet: async ({ locals, url }) => {
		const ctx = requirePermission(locals, 'inventory', 'managePar', url.pathname);
		const actor = toStoreActor(ctx.user);
		const branchId = requireActiveBranch(ctx);

		try {
			const res = await inventoryStore.loadStarterCafeSet(actor, branchId);
			return {
				ok: true,
				action: 'loadStarterSet',
				message:
					res.createdItems > 0
						? `Added ${res.createdItems} starter items with Mon–Wed & Thu–Sun par levels.`
						: 'All starter café items are already loaded for this branch.'
			};
		} catch (err) {
			return fail(400, {
				error: err instanceof Error ? err.message : 'Failed to load starter items.'
			});
		}
	},

	saveItem: async ({ locals, request, url }) => {
		const ctx = requirePermission(locals, 'inventory', 'managePar', url.pathname);
		const actor = toStoreActor(ctx.user);
		const branchId = requireActiveBranch(ctx);

		try {
			const fd = await request.formData();
			const id = String(fd.get('id') ?? '').trim() || null;
			const name = String(fd.get('name') ?? '').trim();
			const supplierId = String(fd.get('supplierId') ?? '').trim() || null;
			const category = String(fd.get('category') ?? 'other').trim();
			const storageZone = String(fd.get('storageZone') ?? 'Dry Store').trim();
			const sortOrder = Number(fd.get('sortOrder') ?? 0);
			const baseUnit = String(fd.get('baseUnit') ?? 'each').trim();
			const packSize = Number(fd.get('packSize') ?? 1);
			const packLabel = String(fd.get('packLabel') ?? '').trim();
			const monWedPar = Number(fd.get('monWedPar') ?? 0);
			const thuSunPar = Number(fd.get('thuSunPar') ?? 0);
			const rawCostGbp = String(fd.get('unitCostGbp') ?? '').trim();
			const currentUnitCostPence = rawCostGbp !== '' ? gbpToPence(rawCostGbp) : undefined;

			const res = await inventoryStore.upsertInventoryItem(actor, {
				id,
				branchId,
				supplierId,
				name,
				category,
				storageZone,
				sortOrder: Number.isFinite(sortOrder) ? sortOrder : 0,
				baseUnit,
				packSize,
				packLabel,
				currentUnitCostPence,
				monWedPar,
				thuSunPar
			});

			return {
				ok: true,
				action: 'saveItem',
				itemId: res.id,
				message: res.priceCreepTriggered
					? `Saved "${name}". Price-creep alert logged (up 3% or more).`
					: `Saved "${name}".`
			};
		} catch (err) {
			return fail(400, {
				error: err instanceof Error ? err.message : 'Failed to save inventory item.'
			});
		}
	},

	toggleItemActive: async ({ locals, request, url }) => {
		const ctx = requirePermission(locals, 'inventory', 'managePar', url.pathname);
		const actor = toStoreActor(ctx.user);
		const branchId = requireActiveBranch(ctx);

		try {
			const fd = await request.formData();
			const itemId = String(fd.get('itemId') ?? '').trim();
			const active = String(fd.get('active') ?? 'true') === 'true';
			if (!itemId) return fail(400, { error: 'Missing item ID.' });
			await inventoryStore.toggleInventoryItemActive(actor, branchId, itemId, active);
			return {
				ok: true,
				action: 'toggleItemActive',
				message: active ? 'Item restored to active walk sheet.' : 'Item archived.'
			};
		} catch (err) {
			return fail(400, {
				error: err instanceof Error ? err.message : 'Failed to update item status.'
			});
		}
	},

	reorderItem: async ({ locals, request, url }) => {
		const ctx = requirePermission(locals, 'inventory', 'managePar', url.pathname);
		const actor = toStoreActor(ctx.user);
		const branchId = requireActiveBranch(ctx);

		try {
			const fd = await request.formData();
			const itemId = String(fd.get('itemId') ?? '').trim();
			const direction = String(fd.get('direction') ?? 'up') === 'down' ? 'down' : 'up';
			if (!itemId) return fail(400, { error: 'Missing item ID.' });
			await inventoryStore.reorderInventoryItem(actor, branchId, itemId, direction);
			return { ok: true, action: 'reorderItem' };
		} catch (err) {
			return fail(400, {
				error: err instanceof Error ? err.message : 'Failed to reorder item.'
			});
		}
	},

	createSupplier: async ({ locals, request, url }) => {
		const ctx = requirePermission(locals, 'inventory', 'managePar', url.pathname);
		const actor = toStoreActor(ctx.user);

		try {
			const fd = await request.formData();
			const name = String(fd.get('name') ?? '').trim();
			const rawChannel = String(fd.get('orderingChannel') ?? 'whatsapp').trim();
			const orderingChannel: 'whatsapp' | 'sms' | 'email' =
				rawChannel === 'email' || rawChannel === 'sms' ? rawChannel : 'whatsapp';
			const contactValue = String(fd.get('contactValue') ?? '').trim();
			const notes = String(fd.get('notes') ?? '').trim();
			const supplierGroup: 'food' | 'nonfood' =
				String(fd.get('supplierGroup') ?? 'food') === 'nonfood' ? 'nonfood' : 'food';

			const sup = await inventoryStore.createQuickSupplier(actor, {
				name,
				supplierGroup,
				orderingChannel,
				contactValue,
				notes
			});
			return {
				ok: true,
				action: 'createSupplier',
				supplierId: sup.id,
				message: `Supplier "${sup.name}" ready.`
			};
		} catch (err) {
			return fail(400, {
				error: err instanceof Error ? err.message : 'Failed to create supplier.'
			});
		}
	},

	saveSession: async ({ locals, request, url }) => {
		const ctx = requirePermission(locals, 'inventory', 'count', url.pathname);
		const actor = toStoreActor(ctx.user);
		const branchId = requireActiveBranch(ctx);

		try {
			const fd = await request.formData();
			const payloadRaw = String(fd.get('payload') ?? '');
			if (!payloadRaw) return fail(400, { error: 'Missing order session payload.' });

			const parsed = JSON.parse(payloadRaw) as {
				sessionId?: string | null;
				supplierId?: string;
				windowKey?: string;
				status?: string;
				notes?: string;
				lines?: Array<{ itemId?: string; onHandUnits?: number; orderedPacks?: number }>;
			};

			const windowKey: DeliveryWindowKey =
				parsed.windowKey === 'thu_sun' || parsed.windowKey === 'weekly'
					? parsed.windowKey
					: 'mon_wed';
			const status: 'draft' | 'sent' = parsed.status === 'sent' ? 'sent' : 'draft';
			const lines = (parsed.lines ?? [])
				.filter((l): l is { itemId: string; onHandUnits: number; orderedPacks: number } =>
					Boolean(l.itemId)
				)
				.map((l) => ({
					itemId: String(l.itemId),
					onHandUnits: Number(l.onHandUnits) || 0,
					orderedPacks: Number(l.orderedPacks) || 0
				}));

			const res = await inventoryStore.saveOrderSession(actor, {
				sessionId: parsed.sessionId ?? null,
				branchId,
				supplierId: String(parsed.supplierId ?? ''),
				windowKey,
				status,
				notes: parsed.notes ?? '',
				lines
			});

			return {
				ok: true,
				action: 'saveSession',
				sessionId: res.sessionId,
				status: res.status,
				totalPacks: res.totalPacks,
				message:
					res.status === 'sent'
						? `Order marked sent (${res.totalPacks} packs) and shelf count saved.`
						: `Draft saved (${lines.length} items counted).`
			};
		} catch (err) {
			return fail(400, {
				error: err instanceof Error ? err.message : 'Failed to save order session.'
			});
		}
	},

	receiveSession: async ({ locals, request, url }) => {
		const ctx = requirePermission(locals, 'inventory', 'count', url.pathname);
		const actor = toStoreActor(ctx.user);
		const branchId = requireActiveBranch(ctx);

		try {
			const fd = await request.formData();
			const payloadRaw = String(fd.get('payload') ?? '');
			if (!payloadRaw) return fail(400, { error: 'Missing check-in payload.' });

			const parsed = JSON.parse(payloadRaw) as {
				sessionId?: string;
				costUpdates?: Array<{ itemId?: string; unitCostGbp?: string | number }>;
			};
			if (!parsed.sessionId) return fail(400, { error: 'Missing order session ID.' });

			const costUpdates = (parsed.costUpdates ?? [])
				.filter((u) => Boolean(u.itemId) && String(u.unitCostGbp ?? '').trim() !== '')
				.map((u) => ({
					itemId: String(u.itemId),
					receivedUnitCostPence: gbpToPence(u.unitCostGbp)
				}));

			const res = await inventoryStore.receiveOrderSession(actor, {
				branchId,
				sessionId: parsed.sessionId,
				costUpdates
			});

			return {
				ok: true,
				action: 'receiveSession',
				message:
					res.priceCreepAlertsTriggered > 0
						? `Delivery checked in. ${res.priceCreepAlertsTriggered} price-creep alert${res.priceCreepAlertsTriggered === 1 ? '' : 's'} triggered.`
						: `Delivery checked in (${res.priceChangesRecorded} price update${res.priceChangesRecorded === 1 ? '' : 's'}).`
			};
		} catch (err) {
			return fail(400, {
				error: err instanceof Error ? err.message : 'Failed to check in delivery.'
			});
		}
	},

	completeOnboarding: async ({ locals, request, url }) => {
		const ctx = requirePermission(locals, 'inventory', 'managePar', url.pathname);
		const actor = toStoreActor(ctx.user);
		const branchId = requireActiveBranch(ctx);

		try {
			const fd = await request.formData();
			const rawTier = String(fd.get('cafeVolumeTier') ?? 'steady').trim();
			const cafeVolumeTier: CafeVolumeTier =
				rawTier === 'quiet' || rawTier === 'busy' ? rawTier : 'steady';
			const rawGm = Number(fd.get('targetGrossMarginPct') ?? 70);
			const applyTierScaling = String(fd.get('applyTierScaling') ?? 'true') === 'true';

			const res = await inventoryStore.completeInventoryOnboarding(actor, {
				branchId,
				cafeVolumeTier,
				targetGrossMarginPct: Number.isFinite(rawGm) ? rawGm : 70,
				applyTierScaling
			});
			return {
				ok: true,
				action: 'completeOnboarding',
				message: `Setup complete (${cafeVolumeTier} café profile, ${res.itemsConfigured} starter items scaled). Ready to walk & order.`
			};
		} catch (err) {
			return fail(400, {
				error: err instanceof Error ? err.message : 'Failed to complete onboarding.'
			});
		}
	},

	loadDemoTillData: async ({ locals, url }) => {
		const ctx = requirePermission(locals, 'inventory', 'managePar', url.pathname);
		const actor = toStoreActor(ctx.user);
		const branchId = requireActiveBranch(ctx);

		try {
			const res = await inventoryStore.loadDemoTillFixture(actor, branchId);
			return {
				ok: true,
				action: 'loadDemoTillData',
				message: res.duplicate
					? 'Sample 6-week café export was already imported (duplicate skipped).'
					: `Imported ${res.rowsProcessed} sample rows (${res.autoRulesCreated} auto-mapped, ${res.unmappedPluCount} unmapped PLU${res.unmappedPluCount === 1 ? '' : 's'} queued).`
			};
		} catch (err) {
			return fail(400, {
				error: err instanceof Error ? err.message : 'Failed to load demo till export.'
			});
		}
	},

	resolveUnmappedPlu: async ({ locals, request, url }) => {
		const ctx = requirePermission(locals, 'inventory', 'managePar', url.pathname);
		const actor = toStoreActor(ctx.user);
		const branchId = requireActiveBranch(ctx);

		try {
			const fd = await request.formData();
			const normalizedPluName = String(fd.get('normalizedPluName') ?? '').trim();
			const rawCat = String(fd.get('categoryKey') ?? '').trim();
			const validCat = TILL_PLU_CATEGORIES.find((c) => c.key === rawCat);
			if (!validCat) {
				return fail(400, { error: 'Please select a valid category.' });
			}
			const rawMult = String(fd.get('milkMultiplier') ?? '').trim();
			const milkMultiplier = rawMult !== '' ? Number(rawMult) : undefined;

			const res = await inventoryStore.resolveUnmappedPlu(actor, {
				branchId,
				normalizedPluName,
				categoryKey: validCat.key as TillPluCategoryKey,
				milkMultiplier
			});
			return {
				ok: true,
				action: 'resolveUnmappedPlu',
				message: `Mapped "${normalizedPluName}" to ${validCat.shortLabel} and backfilled ${res.backfilledDates} day${res.backfilledDates === 1 ? '' : 's'}.`
			};
		} catch (err) {
			return fail(400, {
				error: err instanceof Error ? err.message : 'Failed to resolve PLU mapping.'
			});
		}
	},

	applyRecommendedPar: async ({ locals, request, url }) => {
		const ctx = requirePermission(locals, 'inventory', 'managePar', url.pathname);
		const actor = toStoreActor(ctx.user);
		const branchId = requireActiveBranch(ctx);

		try {
			const fd = await request.formData();
			const itemId = String(fd.get('itemId') ?? '').trim();
			const rawWin = String(fd.get('windowKey') ?? 'mon_wed').trim();
			const windowKey: DeliveryWindowKey =
				rawWin === 'thu_sun' || rawWin === 'weekly' ? rawWin : 'mon_wed';
			const targetParUnits = Number(fd.get('targetParUnits'));
			if (!itemId || !Number.isFinite(targetParUnits) || targetParUnits < 0) {
				return fail(400, { error: 'Invalid par recommendation parameters.' });
			}
			await inventoryStore.applyRecommendedPar(actor, {
				branchId,
				itemId,
				windowKey,
				targetParUnits
			});
			return {
				ok: true,
				action: 'applyRecommendedPar',
				message: `Updated ${windowKey === 'thu_sun' ? 'Thu–Sun' : 'Mon–Wed'} par target to ${targetParUnits}.`
			};
		} catch (err) {
			return fail(400, {
				error: err instanceof Error ? err.message : 'Failed to apply recommended par.'
			});
		}
	}
};
