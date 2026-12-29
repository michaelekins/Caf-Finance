import { json } from '@sveltejs/kit';
import { requireActiveBranch, requireApiPermission } from '#lib/server/auth/guards';
import { processStaffDocumentExtractionQueue } from '#lib/server/contract-extractor';
import type { RequestHandler } from './$types';

export const POST: RequestHandler = async ({ locals, request }) => {
	const ctx = requireApiPermission(locals, 'team', 'editStaff');
	const branchId = requireActiveBranch(ctx);

	let documentId: string | undefined;
	try {
		const body = (await request.json()) as { documentId?: string };
		if (typeof body?.documentId === 'string' && body.documentId.trim()) {
			documentId = body.documentId.trim();
		}
	} catch {
		// empty body is fine — process all due jobs for active branch
	}

	const result = await processStaffDocumentExtractionQueue({
		documentId,
		branchId,
		staffOnly: ctx.user.role !== 'admin',
		limit: 3
	});
	return json({ ok: true, result });
};
