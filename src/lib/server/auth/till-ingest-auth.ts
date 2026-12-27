import { createHash, timingSafeEqual } from 'node:crypto';

export const TILL_PLU_IMPORT_PATH = '/api/inventory/till-plu-import';

/**
 * Constant-time token comparison using fixed-length SHA-256 digests so mismatched lengths
 * never throw RangeError and empty/whitespace tokens always fail closed.
 */
export function timingSafeTokenEqual(provided: string, expected: string): boolean {
	const cleanProvided = provided.trim();
	const cleanExpected = expected.trim();
	if (!cleanProvided || !cleanExpected) {
		return false;
	}
	const digestA = createHash('sha256').update(cleanProvided, 'utf8').digest();
	const digestB = createHash('sha256').update(cleanExpected, 'utf8').digest();
	return timingSafeEqual(digestA, digestB);
}

export interface BearerHeaderState {
	present: boolean;
	token: string | null;
}

/**
 * Distinguishes absent Authorization header from a present `Bearer` header (even if empty),
 * so malformed `Authorization: Bearer ` attempts fail closed instead of falling back to cookies.
 */
export function extractBearerHeaderState(headers: Headers): BearerHeaderState {
	const raw = headers.get('authorization');
	if (!raw) return { present: false, token: null };
	const match = raw.match(/^Bearer(?:\s+(.*))?$/i);
	if (!match) return { present: false, token: null };
	const token = (match[1] ?? '').trim();
	return { present: true, token: token || null };
}

/**
 * Exact path match (never prefix match) for allowing Bearer-authenticated till PLU drops
 * past cookie-only session gating in `hooks.server.ts`.
 */
export function isPublicTillIngestPath(pathname: string, headers: Headers): boolean {
	if (pathname !== TILL_PLU_IMPORT_PATH) return false;
	const state = extractBearerHeaderState(headers);
	return state.present && Boolean(state.token);
}

export type EnvTillBearerResult =
	| { matched: false; configured: boolean }
	| { matched: true; ok: true; branchId: string; deviceName: string }
	| { matched: true; ok: false; status: 503; error: string };

/**
 * Fail-closed verification against `TILL_API_TOKEN` + `TILL_INGEST_BRANCH_ID`.
 */
export function verifyEnvTillIngestBearer(
	rawToken: string,
	envVars: Record<string, string | undefined>
): EnvTillBearerResult {
	const configuredToken = (envVars.TILL_API_TOKEN ?? '').trim();
	if (!configuredToken) {
		return { matched: false, configured: false };
	}

	if (!timingSafeTokenEqual(rawToken, configuredToken)) {
		return { matched: false, configured: true };
	}

	const pinnedBranchId = (envVars.TILL_INGEST_BRANCH_ID ?? '').trim().toLowerCase();
	if (!pinnedBranchId || pinnedBranchId === 'all') {
		return {
			matched: true,
			ok: false,
			status: 503,
			error: 'TILL_INGEST_BRANCH_ID must be configured to a specific branch for Bearer ingestion.'
		};
	}

	return {
		matched: true,
		ok: true,
		branchId: pinnedBranchId,
		deviceName: 'Env Till Ingest'
	};
}

/**
 * Rejects any explicit cross-branch targeting attempt on a branch-pinned Bearer token.
 */
export function findConflictingBranchRequest(
	pinnedBranchId: string,
	candidates: readonly (string | null | undefined)[]
): string | null {
	const pinned = pinnedBranchId.trim().toLowerCase();
	for (const candidate of candidates) {
		const clean = (candidate ?? '').trim().toLowerCase();
		if (clean && clean !== pinned) {
			return clean;
		}
	}
	return null;
}
