import { json } from '@sveltejs/kit';
import { hasPermission } from '#lib/permissions';
import { requireAuth, toStoreActor } from '#lib/server/auth/guards';
import { formatServerTiming } from '#lib/server/resilience';
import { andonStore } from '#lib/server/stores';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = async ({ locals, url }) => {
	const start = performance.now();
	const ctx = requireAuth(locals, url.pathname);
	const actor = toStoreActor(ctx.user);
	const branchId = locals.activeBranch || '';

	const andonData = await andonStore.getAndonBoard(actor, branchId);
	const durMs = performance.now() - start;

	return json(
		{
			branchId,
			fridgeAlertCount: andonData.fridgeAlertCount,
			thresholds: andonData.thresholds,
			signals: andonData.signals,
			navCounts: andonData.board.navCounts,
			totalCritical: andonData.board.totalCritical,
			totalCaution: andonData.board.totalCaution,
			totalActive: andonData.board.totalActive,
			totalControls: andonData.board.totalControls,
			canResolve: hasPermission(ctx.user, 'andon', 'resolve')
		},
		{
			headers: {
				'cache-control': 'private, no-store',
				'server-timing': formatServerTiming([{ name: 'andon', durMs }])
			}
		}
	);
};
