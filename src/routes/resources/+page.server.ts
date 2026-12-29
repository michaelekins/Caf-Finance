import { error, fail, isHttpError } from '@sveltejs/kit';
import { hasPermission } from '#lib/permissions';
import {
	requireActiveBranch,
	requireAuth,
	requirePermission,
	toStoreActor
} from '#lib/server/auth/guards';
import { resourcesStore } from '#lib/server/stores';
import type { Actions, PageServerLoad } from './$types';

function mapActionError(action: string, err: unknown) {
	if (isHttpError(err)) {
		return fail(err.status, {
			action,
			error: err.body?.message ?? 'Action could not be completed'
		});
	}
	return fail(400, {
		action,
		error: err instanceof Error ? err.message : 'An unexpected error occurred'
	});
}

export const load: PageServerLoad = async ({ locals, url }) => {
	const ctx = requireAuth(locals, url.pathname);
	const actor = toStoreActor(ctx.user);
	const branchId = requireActiveBranch(ctx);

	const canInventory = hasPermission(ctx.user, 'inventory', 'readQty');
	const canCount = hasPermission(ctx.user, 'inventory', 'count');
	const canManagePar = hasPermission(ctx.user, 'inventory', 'managePar');
	const canCost = hasPermission(ctx.user, 'inventory', 'readCost');
	const canCommitments = hasPermission(ctx.user, 'commitments', 'read');
	const canManageCommitments = hasPermission(ctx.user, 'commitments', 'manage');
	const canMarketIntel = hasPermission(ctx.user, 'marketIntel', 'read');
	const canManageMarketIntel = hasPermission(ctx.user, 'marketIntel', 'manage');

	if (!canInventory && !canCommitments && !canMarketIntel) {
		error(403, 'You do not have permission to access Resources');
	}

	const [inventory, commitments, observations] = await Promise.all([
		canInventory ? resourcesStore.listInventory(actor, branchId) : Promise.resolve([]),
		canCommitments ? resourcesStore.listCommitments(actor) : Promise.resolve([]),
		canMarketIntel ? resourcesStore.listPriceObservations(actor) : Promise.resolve([])
	]);

	return {
		branchId,
		canInventory,
		canCount,
		canManagePar,
		canCost,
		canCommitments,
		canManageCommitments,
		canMarketIntel,
		canManageMarketIntel,
		inventory,
		commitments,
		observations
	};
};

export const actions: Actions = {
	updateCount: async ({ locals, request, url }) => {
		const ctx = requirePermission(locals, 'inventory', 'count', url.pathname);
		const actor = toStoreActor(ctx.user);
		const branchId = requireActiveBranch(ctx);
		const form = await request.formData();
		const itemId = String(form.get('itemId') ?? '').trim();
		const currentQty = Number(form.get('currentQty') ?? 0);
		if (!itemId) return fail(400, { action: 'updateCount', error: 'Missing item ID' });
		if (!Number.isFinite(currentQty) || currentQty < 0) {
			return fail(400, { action: 'updateCount', error: 'Quantity must be a non-negative number' });
		}
		try {
			await resourcesStore.updateStockCount(actor, branchId, itemId, currentQty);
			return {
				ok: true,
				action: 'updateCount',
				success: `Stock count updated to ${currentQty}.`
			};
		} catch (err) {
			return mapActionError('updateCount', err);
		}
	},

	addInventoryItem: async ({ locals, request, url }) => {
		const ctx = requirePermission(locals, 'inventory', 'managePar', url.pathname);
		const actor = toStoreActor(ctx.user);
		const branchId = requireActiveBranch(ctx);
		const form = await request.formData();
		const name = String(form.get('name') ?? '').trim();
		if (!name) return fail(400, { action: 'addInventoryItem', error: 'Item name is required' });
		const rawCost = String(form.get('unitCostGbp') ?? '').trim();
		try {
			await resourcesStore.createInventoryItem(actor, {
				branchId,
				name,
				category: String(form.get('category') ?? 'General'),
				unitOfMeasure: String(form.get('unitOfMeasure') ?? 'unit'),
				currentQty: Number(form.get('currentQty') ?? 0),
				parLevel: Number(form.get('parLevel') ?? 0),
				reorderPoint: Number(form.get('reorderPoint') ?? 0),
				unitCostGbp: rawCost !== '' ? Number(rawCost) : null
			});
			return {
				ok: true,
				action: 'addInventoryItem',
				success: `Added stock item "${name}".`
			};
		} catch (err) {
			return mapActionError('addInventoryItem', err);
		}
	},

	addCommitment: async ({ locals, request, url }) => {
		const ctx = requirePermission(locals, 'commitments', 'manage', url.pathname);
		const actor = toStoreActor(ctx.user);
		const branchId = requireActiveBranch(ctx);
		const form = await request.formData();
		const title = String(form.get('title') ?? '').trim();
		const counterparty = String(form.get('counterparty') ?? '').trim();
		if (!title || !counterparty) {
			return fail(400, {
				action: 'addCommitment',
				error: 'Title and counterparty are required'
			});
		}
		try {
			await resourcesStore.createCommitment(actor, {
				branchId,
				category: String(form.get('category') ?? 'lease') as
					'lease' | 'utility' | 'insurance' | 'equipment_finance' | 'software' | 'other',
				title,
				counterparty,
				monthlyCostGbp: Number(form.get('monthlyCostGbp') ?? 0),
				renewalDate: String(form.get('renewalDate') ?? '').trim() || null,
				breakClauseDate: String(form.get('breakClauseDate') ?? '').trim() || null,
				noticeDays: Number(form.get('noticeDays') ?? 30),
				autoRenews: form.get('autoRenews') === 'on'
			});
			return {
				ok: true,
				action: 'addCommitment',
				success: `Added commitment "${title}".`
			};
		} catch (err) {
			return mapActionError('addCommitment', err);
		}
	},

	addObservation: async ({ locals, request, url }) => {
		const ctx = requirePermission(locals, 'marketIntel', 'manage', url.pathname);
		const actor = toStoreActor(ctx.user);
		const form = await request.formData();
		const entityName = String(form.get('entityName') ?? '').trim();
		const itemLabel = String(form.get('itemLabel') ?? '').trim();
		if (!entityName || !itemLabel) {
			return fail(400, {
				action: 'addObservation',
				error: 'Entity and item label are required'
			});
		}
		try {
			await resourcesStore.recordPriceObservation(actor, {
				source: String(form.get('source') ?? 'competitor_scrape') as
					'supplier_invoice' | 'competitor_scrape' | 'market_benchmark' | 'manual',
				entityName,
				itemLabel,
				observedPriceGbp: Number(form.get('observedPriceGbp') ?? 0),
				unitLabel: String(form.get('unitLabel') ?? 'unit')
			});
			return {
				ok: true,
				action: 'addObservation',
				success: `Logged price observation for "${itemLabel}".`
			};
		} catch (err) {
			return mapActionError('addObservation', err);
		}
	}
};
