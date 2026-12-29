import { isHttpError, json } from '@sveltejs/kit';
import { requireActiveBranch, requireApiPermission, toStoreActor } from '#lib/server/auth/guards';
import { procurementStore } from '#lib/server/stores';
import type { RequestHandler } from './$types';

export const POST: RequestHandler = async ({ request, locals }) => {
	const ctx = requireApiPermission(locals, 'procurement', 'importHistory');
	const actor = toStoreActor(ctx.user);

	try {
		const body = (await request.json().catch(() => ({}))) as {
			branchId?: string;
			limit?: number;
		};
		const branchId = (body.branchId || '').trim() || requireActiveBranch(ctx);
		const limit = Number.isFinite(Number(body.limit)) ? Number(body.limit) : 5;

		const result = await procurementStore.processPendingInvoiceQueue(actor, branchId, limit);
		return json({ ok: true, result });
	} catch (err) {
		if (isHttpError(err)) {
			return json({ error: err.body?.message ?? 'Forbidden' }, { status: err.status });
		}
		return json(
			{ error: err instanceof Error ? err.message : 'Failed to process invoice queue.' },
			{ status: 500 }
		);
	}
};
