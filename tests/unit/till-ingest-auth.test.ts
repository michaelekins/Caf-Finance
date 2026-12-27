import 'dotenv/config';
import postgres from 'postgres';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Expose real Node process.env & non-building flag for SvelteKit virtual modules only
// (zero mocking of hooks.server.ts, till-ingest-auth.ts, inventoryStore, or POST handler)
vi.mock('$env/dynamic/private', () => ({ env: process.env }));
vi.mock('$app/env', () => ({ building: false }));
vi.mock('$app/server', () => ({ getRequestEvent: () => undefined }));

import { handle } from '../../src/hooks.server';
import {
	extractBearerHeaderState,
	findConflictingBranchRequest,
	isPublicTillIngestPath,
	timingSafeTokenEqual,
	verifyEnvTillIngestBearer
} from '../../src/lib/server/auth/till-ingest-auth';
import { inventoryStore } from '../../src/lib/server/stores';
import { POST } from '../../src/routes/api/inventory/till-plu-import/+server';

const VALID_CSV = 'Date,Product,Qty,Net\n20/12/2026,Flat White Reg,10,34.00\n';

type PostEvent = Parameters<typeof POST>[0];
type HandleInput = Parameters<typeof handle>[0];

function makePostEvent(params: {
	url?: string;
	headers?: Record<string, string>;
	body?: unknown;
	formData?: FormData;
	locals?: Partial<App.Locals>;
}): PostEvent {
	const urlStr = params.url ?? 'http://localhost:5173/api/inventory/till-plu-import';
	const headers = new Headers(params.headers ?? {});
	let request: Request;
	if (params.formData) {
		request = new Request(urlStr, {
			method: 'POST',
			headers,
			body: params.formData
		});
	} else {
		if (!headers.has('content-type')) {
			headers.set('content-type', 'application/json');
		}
		request = new Request(urlStr, {
			method: 'POST',
			headers,
			body: JSON.stringify(params.body ?? { rawText: VALID_CSV, filename: 'test.csv' })
		});
	}
	return {
		request,
		url: new URL(urlStr),
		locals: {
			user: null,
			session: null,
			activeBranch: '',
			...params.locals
		}
	} as unknown as PostEvent;
}

function makeHandleInput(urlStr: string, headers: Record<string, string> = {}) {
	const request = new Request(urlStr, { method: 'POST', headers });
	const resolve = vi.fn(
		async () => new Response(JSON.stringify({ reached: true }), { status: 200 })
	);
	const event = {
		request,
		url: new URL(urlStr),
		locals: { user: null, session: null, activeBranch: '' },
		cookies: { get: () => undefined }
	};
	return {
		input: { event, resolve } as unknown as HandleInput,
		resolve
	};
}

describe('till-ingest-auth helpers (real crypto & path matching, zero mocks)', () => {
	it('fails closed on empty or whitespace tokens and rejects 1-char near-matches', () => {
		expect(timingSafeTokenEqual('', '')).toBe(false);
		expect(timingSafeTokenEqual('   ', '   ')).toBe(false);
		expect(timingSafeTokenEqual('secret-token-123', '')).toBe(false);
		expect(timingSafeTokenEqual('', 'secret-token-123')).toBe(false);
		expect(timingSafeTokenEqual('secret-token-123', 'secret-token-124')).toBe(false);
		expect(timingSafeTokenEqual('secret-token-123', 'secret-token-1234')).toBe(false);
		expect(timingSafeTokenEqual('secret-token-123', 'secret-token-123')).toBe(true);
	});

	it('enforces exact path matching in isPublicTillIngestPath and blocks prefix spoofing', () => {
		const validHeaders = new Headers({ authorization: 'Bearer my-secret-token' });
		const emptyBearer = new Headers({ authorization: 'Bearer   ' });
		const noAuth = new Headers();

		expect(isPublicTillIngestPath('/api/inventory/till-plu-import', validHeaders)).toBe(true);
		expect(isPublicTillIngestPath('/api/inventory/till-plu-import', emptyBearer)).toBe(false);
		expect(isPublicTillIngestPath('/api/inventory/till-plu-import', noAuth)).toBe(false);
		expect(isPublicTillIngestPath('/api/inventory/till-plu-import-admin', validHeaders)).toBe(
			false
		);
		expect(isPublicTillIngestPath('/api/inventory/till-plu-import/', validHeaders)).toBe(false);
		expect(isPublicTillIngestPath('/api/inventory/till-plu-import/extra', validHeaders)).toBe(
			false
		);
		expect(isPublicTillIngestPath('/api/inventory/till-category-sales', validHeaders)).toBe(false);
	});

	it('extracts Bearer header presence even when empty and flags cross-branch conflicts', () => {
		expect(extractBearerHeaderState(new Headers())).toEqual({ present: false, token: null });
		expect(extractBearerHeaderState(new Headers({ authorization: 'Bearer ' }))).toEqual({
			present: true,
			token: null
		});
		expect(
			verifyEnvTillIngestBearer('tok-abc', { TILL_API_TOKEN: 'tok-abc', TILL_INGEST_BRANCH_ID: '' })
		).toMatchObject({ matched: true, ok: false, status: 503 });
		expect(findConflictingBranchRequest('battlefield', ['battlefield', null, ''])).toBeNull();
		expect(findConflictingBranchRequest('battlefield', ['shawlands'])).toBe('shawlands');
	});
});

describe('real hooks.server.ts handle() export', () => {
	it('allows POST /api/inventory/till-plu-import with non-empty Bearer through to resolve', async () => {
		const { input, resolve } = makeHandleInput(
			'http://localhost:5173/api/inventory/till-plu-import',
			{
				authorization: 'Bearer valid-format-token'
			}
		);
		const res = await handle(input);
		expect(res.status).toBe(200);
		expect(resolve).toHaveBeenCalledTimes(1);
	});

	it('blocks prefix-spoofed paths and empty Bearer header with 401 without calling resolve', async () => {
		const blockedCases: Array<{ url: string; headers: Record<string, string> }> = [
			{
				url: 'http://localhost:5173/api/inventory/till-plu-import-admin',
				headers: { authorization: 'Bearer valid-format-token' }
			},
			{
				url: 'http://localhost:5173/api/inventory/till-plu-import/',
				headers: { authorization: 'Bearer valid-format-token' }
			},
			{
				url: 'http://localhost:5173/api/inventory/till-plu-import',
				headers: { authorization: 'Bearer   ' }
			},
			{
				url: 'http://localhost:5173/api/inventory/till-plu-import',
				headers: {}
			}
		];

		for (const tc of blockedCases) {
			const { input, resolve } = makeHandleInput(tc.url, tc.headers);
			const res = await handle(input);
			expect(res.status, `Expected 401 for ${tc.url}`).toBe(401);
			expect(resolve).not.toHaveBeenCalled();
		}
	});
});

describe('POST /api/inventory/till-plu-import adversarial security & real happy-path', () => {
	const origToken = process.env.TILL_API_TOKEN;
	const origBranch = process.env.TILL_INGEST_BRANCH_ID;

	beforeEach(() => {
		delete process.env.TILL_API_TOKEN;
		delete process.env.TILL_INGEST_BRANCH_ID;
	});

	afterEach(() => {
		vi.restoreAllMocks();
		if (origToken === undefined) delete process.env.TILL_API_TOKEN;
		else process.env.TILL_API_TOKEN = origToken;
		if (origBranch === undefined) delete process.env.TILL_INGEST_BRANCH_ID;
		else process.env.TILL_INGEST_BRANCH_ID = origBranch;
	});

	it('fails closed with 401 when TILL_API_TOKEN is unset/empty and Authorization: Bearer is sent', async () => {
		const spy = vi.spyOn(inventoryStore, 'importTillPluExportFromDevice');

		const resEmpty = await POST(makePostEvent({ headers: { authorization: 'Bearer ' } }));
		expect(resEmpty.status).toBe(401);

		const resNonEmpty = await POST(
			makePostEvent({ headers: { authorization: 'Bearer some-random-token' } })
		);
		expect(resNonEmpty.status).toBe(401);
		expect(spy).not.toHaveBeenCalled();
	});

	it('rejects wrong token and 1-char near-match token with 401', async () => {
		process.env.TILL_API_TOKEN = 'live-secret-token-9999';
		process.env.TILL_INGEST_BRANCH_ID = 'battlefield';
		const spy = vi.spyOn(inventoryStore, 'importTillPluExportFromDevice');

		const resWrong = await POST(
			makePostEvent({ headers: { authorization: 'Bearer completely-wrong' } })
		);
		expect(resWrong.status).toBe(401);

		const resNearMatch = await POST(
			makePostEvent({ headers: { authorization: 'Bearer live-secret-token-9998' } })
		);
		expect(resNearMatch.status).toBe(401);
		expect(spy).not.toHaveBeenCalled();
	});

	it('fails closed with 503 if TILL_API_TOKEN matches but TILL_INGEST_BRANCH_ID is missing', async () => {
		process.env.TILL_API_TOKEN = 'live-secret-token-9999';
		const spy = vi.spyOn(inventoryStore, 'importTillPluExportFromDevice');

		const res = await POST(
			makePostEvent({ headers: { authorization: 'Bearer live-secret-token-9999' } })
		);
		expect(res.status).toBe(503);
		expect(spy).not.toHaveBeenCalled();
	});

	it('rejects cross-branch writes via JSON body, query param, header, AND multipart/form-data with 403 and zero store writes', async () => {
		process.env.TILL_API_TOKEN = 'live-secret-token-9999';
		process.env.TILL_INGEST_BRANCH_ID = 'battlefield';
		const spy = vi.spyOn(inventoryStore, 'importTillPluExportFromDevice');

		const resBody = await POST(
			makePostEvent({
				headers: { authorization: 'Bearer live-secret-token-9999' },
				body: { rawText: VALID_CSV, branchId: 'shawlands' }
			})
		);
		expect(resBody.status).toBe(403);

		const resQuery = await POST(
			makePostEvent({
				url: 'http://localhost:5173/api/inventory/till-plu-import?branchId=shawlands',
				headers: { authorization: 'Bearer live-secret-token-9999' },
				body: { rawText: VALID_CSV }
			})
		);
		expect(resQuery.status).toBe(403);

		const resHeader = await POST(
			makePostEvent({
				headers: {
					authorization: 'Bearer live-secret-token-9999',
					'x-branch-id': 'shawlands'
				},
				body: { rawText: VALID_CSV }
			})
		);
		expect(resHeader.status).toBe(403);

		const fd = new FormData();
		fd.set('file', new File([VALID_CSV], 'tamper.csv', { type: 'text/csv' }));
		fd.set('branchId', 'shawlands');
		const resMultipart = await POST(
			makePostEvent({
				headers: { authorization: 'Bearer live-secret-token-9999' },
				formData: fd
			})
		);
		expect(resMultipart.status).toBe(403);
		expect(spy).not.toHaveBeenCalled();
	});

	it('accepts valid Bearer token (both omitted and matching branchId) against real store/DB and cleans up', async () => {
		const dbUrl = process.env.DIRECT_URL ?? process.env.DATABASE_URL;
		expect(
			dbUrl,
			'DATABASE_URL / DIRECT_URL must be configured for real happy-path test'
		).toBeTruthy();

		process.env.TILL_API_TOKEN = 'live-secret-token-happy-2026';
		process.env.TILL_INGEST_BRANCH_ID = 'battlefield';

		const testDate = '2098-07-11';
		const csvA = `Trading Date,Product Name,Qty Sold,Net Sales\n11/07/2098,Flat White Reg,7,£23.80\n`;
		const csvB = `Trading Date,Product Name,Qty Sold,Net Sales\n11/07/2098,Flat White Reg,9,£30.60\n`;
		const sql = postgres(dbUrl!, { max: 1 });

		try {
			await sql`DELETE FROM till_category_sales WHERE branch_id = 'battlefield' AND sale_date = ${testDate}`;
			await sql`DELETE FROM till_raw_plu_daily WHERE branch_id = 'battlefield' AND sale_date = ${testDate}`;
			await sql`DELETE FROM till_import_runs WHERE branch_id = 'battlefield' AND filename IN ('happy-bearer-a.csv', 'happy-bearer-b.csv')`;

			// 1. Valid Bearer with no branchId
			const res1 = await POST(
				makePostEvent({
					headers: { authorization: 'Bearer live-secret-token-happy-2026' },
					body: { rawText: csvA, filename: 'happy-bearer-a.csv' }
				})
			);
			expect(res1.status).toBe(200);
			const body1 = (await res1.json()) as { ok: boolean; status: string; rowsProcessed: number };
			expect(body1.ok).toBe(true);
			expect(body1.rowsProcessed).toBe(1);

			// 2. Valid Bearer with matching branchId in body, query, and header -> 200 (not false 403)
			const res2 = await POST(
				makePostEvent({
					url: 'http://localhost:5173/api/inventory/till-plu-import?branchId=battlefield',
					headers: {
						authorization: 'Bearer live-secret-token-happy-2026',
						'x-branch-id': 'battlefield'
					},
					body: { rawText: csvB, filename: 'happy-bearer-b.csv', branchId: 'battlefield' }
				})
			);
			expect(res2.status).toBe(200);
			const body2 = (await res2.json()) as { ok: boolean; rowsProcessed: number };
			expect(body2.ok).toBe(true);
			expect(body2.rowsProcessed).toBe(1);

			const [catRow] = await sql<{ units_sold: number }[]>`
				SELECT units_sold FROM till_category_sales
				WHERE branch_id = 'battlefield' AND sale_date = ${testDate} AND category_key = 'coffee_dairy'
			`;
			expect(catRow?.units_sold).toBe(9);
		} finally {
			await sql`DELETE FROM till_category_sales WHERE branch_id = 'battlefield' AND sale_date = ${testDate}`;
			await sql`DELETE FROM till_raw_plu_daily WHERE branch_id = 'battlefield' AND sale_date = ${testDate}`;
			await sql`DELETE FROM till_import_runs WHERE branch_id = 'battlefield' AND filename IN ('happy-bearer-a.csv', 'happy-bearer-b.csv')`;
			await sql`DELETE FROM audit_logs WHERE branch = 'battlefield' AND target_name IN ('happy-bearer-a.csv', 'happy-bearer-b.csv')`;
			await sql.end();
		}
	});

	it('returns 401 for unauthenticated requests (no cookie, no Bearer)', async () => {
		const res = await POST(makePostEvent({}));
		expect(res.status).toBe(401);
	});

	it('returns 403 for authenticated staff role without inventory:managePar permission', async () => {
		const res = await POST(
			makePostEvent({
				locals: {
					user: {
						id: 'u-staff',
						name: 'Frontline Staff',
						displayName: 'Staff',
						email: 'staff@spillthebeans.local',
						emailVerified: true,
						image: null,
						role: 'staff',
						branchAccess: 'battlefield',
						jobTitle: 'Barista',
						phone: '',
						active: true,
						banned: false,
						customPermissions: {}
					},
					session: {
						id: 's-staff',
						token: 'tok',
						userId: 'u-staff',
						expiresAt: new Date(Date.now() + 60_000),
						impersonatedBy: null
					},
					activeBranch: 'battlefield'
				}
			})
		);
		expect(res.status).toBe(403);
	});
});
