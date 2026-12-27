import { isHttpError, json } from '@sveltejs/kit';
import { z } from 'zod';
import { requireApiAuth, toStoreActor } from '#lib/server/auth/guards';
import {
	extractBearerHeaderState,
	findConflictingBranchRequest,
	verifyEnvTillIngestBearer
} from '#lib/server/auth/till-ingest-auth';
import { inventoryStore, tillsStore } from '#lib/server/stores';
import type { RequestHandler } from './$types';

const jsonSchema = z.object({
	rawText: z.string().min(1, 'rawText is required'),
	filename: z.string().trim().max(200).optional(),
	fallbackDate: z
		.string()
		.regex(/^\d{4}-\d{2}-\d{2}$/, 'fallbackDate must be YYYY-MM-DD')
		.nullable()
		.optional(),
	sourceType: z.enum(['csv_upload', 'cli_script', 'z_report_hook']).optional(),
	branchId: z.string().trim().min(1).optional()
});

/**
 * POST /api/inventory/till-plu-import
 * Read-only ingestion endpoint for raw Sage / Square / Zettle / ICRTouch / Goodtill PLU exports.
 * Supports either authenticated browser session (`inventory:managePar`) or branch-pinned Bearer token
 * (`TILL_API_TOKEN` + `TILL_INGEST_BRANCH_ID`, or `till_devices` token `stb_till_...`).
 * NEVER writes back to any till system.
 */
export const POST: RequestHandler = async ({ locals, request, url }) => {
	const bearerState = extractBearerHeaderState(request.headers);
	let targetBranchId: string;
	let actor = null as ReturnType<typeof toStoreActor> | null;
	let deviceMeta: { deviceId: string; deviceName: string; branchId: string } | null = null;

	if (bearerState.present) {
		if (!bearerState.token) {
			return json({ error: 'Missing Bearer token.' }, { status: 401 });
		}

		const envAuth = verifyEnvTillIngestBearer(bearerState.token, {
			TILL_API_TOKEN: process.env.TILL_API_TOKEN,
			TILL_INGEST_BRANCH_ID: process.env.TILL_INGEST_BRANCH_ID
		});

		if (envAuth.matched) {
			if (!envAuth.ok) {
				return json({ error: envAuth.error }, { status: envAuth.status });
			}
			targetBranchId = envAuth.branchId;
			deviceMeta = {
				deviceId: 'env-till-ingest',
				deviceName: envAuth.deviceName,
				branchId: envAuth.branchId
			};
		} else if (bearerState.token.startsWith(tillsStore.TILL_TOKEN_PREFIX)) {
			const dbAuth = await tillsStore.authenticateTillToken(bearerState.token);
			if (!dbAuth) {
				return json({ error: 'Invalid or revoked till token.' }, { status: 401 });
			}
			targetBranchId = dbAuth.device.branchId;
			deviceMeta = {
				deviceId: dbAuth.device.id,
				deviceName: dbAuth.device.name,
				branchId: dbAuth.device.branchId
			};
		} else {
			return json({ error: 'Invalid or unconfigured till Bearer token.' }, { status: 401 });
		}
	} else {
		try {
			const ctx = requireApiAuth(locals);
			actor = toStoreActor(ctx.user);
			targetBranchId = ctx.activeBranch;
		} catch (err) {
			if (isHttpError(err)) {
				return json({ error: err.body?.message ?? 'Unauthorized' }, { status: err.status });
			}
			throw err;
		}
	}

	const contentType = request.headers.get('content-type') ?? '';
	let rawText: string;
	let filename = 'till-export.csv';
	let fallbackDate: string | null = null;
	let requestedBodyBranchId: string | null = null;
	let sourceType: 'csv_upload' | 'cli_script' | 'z_report_hook' = deviceMeta
		? 'cli_script'
		: 'csv_upload';

	try {
		if (contentType.includes('multipart/form-data')) {
			const fd = await request.formData();
			const file = fd.get('file');
			if (!(file instanceof File)) {
				return json({ error: 'Missing CSV/TSV file upload.' }, { status: 400 });
			}
			rawText = await file.text();
			filename = file.name || 'till-export.csv';
			const rawFallback = String(fd.get('fallbackDate') ?? '').trim();
			fallbackDate = rawFallback || null;
			const reqBranch = String(fd.get('branchId') ?? '').trim();
			if (reqBranch) requestedBodyBranchId = reqBranch;
		} else if (contentType.includes('text/csv') || contentType.includes('text/plain')) {
			rawText = await request.text();
		} else {
			const body = jsonSchema.safeParse(await request.json());
			if (!body.success) {
				return json(
					{ error: body.error.issues[0]?.message ?? 'Invalid PLU import payload.' },
					{ status: 400 }
				);
			}
			rawText = body.data.rawText;
			filename = body.data.filename || 'till-export.csv';
			fallbackDate = body.data.fallbackDate ?? null;
			if (body.data.sourceType) sourceType = body.data.sourceType;
			if (body.data.branchId) requestedBodyBranchId = body.data.branchId;
		}

		// Cross-branch isolation for Bearer tokens: reject any conflicting branchId in query, header, or body
		if (deviceMeta) {
			const conflict = findConflictingBranchRequest(deviceMeta.branchId, [
				url.searchParams.get('branchId'),
				request.headers.get('x-branch-id'),
				requestedBodyBranchId
			]);
			if (conflict) {
				return json(
					{
						error: `Cross-branch write denied: token is pinned to "${deviceMeta.branchId}", not "${conflict}".`
					},
					{ status: 403 }
				);
			}
		} else if (requestedBodyBranchId) {
			targetBranchId = requestedBodyBranchId;
		}

		if (!rawText.trim()) {
			return json({ error: 'Export file content is empty.' }, { status: 400 });
		}

		const result = deviceMeta
			? await inventoryStore.importTillPluExportFromDevice(deviceMeta, {
					rawText,
					filename,
					fallbackDate,
					sourceType
				})
			: await inventoryStore.importTillPluExport(actor!, {
					branchId: targetBranchId,
					rawText,
					filename,
					fallbackDate,
					sourceType
				});

		return json({ ok: true, ...result }, { status: 200 });
	} catch (err) {
		if (isHttpError(err)) {
			return json({ error: err.body?.message ?? 'Import rejected.' }, { status: err.status });
		}
		return json(
			{ error: err instanceof Error ? err.message : 'Failed to import till PLU export.' },
			{ status: 400 }
		);
	}
};
