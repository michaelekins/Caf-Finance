import { eq } from 'drizzle-orm';
import { normalizeAppRole, normalizeBranchScope } from '#lib/permissions';
import { db, schema } from '#lib/server/db';
import type { AppSession, AppUser } from './guards';
import { auth } from './index';

function parseCustomPermissions(raw: unknown): Record<string, boolean> {
	if (!raw) return {};
	if (typeof raw === 'string') {
		try {
			const parsed = JSON.parse(raw) as unknown;
			if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
				const out: Record<string, boolean> = {};
				for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
					if (typeof v === 'boolean') out[k] = v;
				}
				return out;
			}
		} catch {
			return {};
		}
	}
	if (typeof raw === 'object' && !Array.isArray(raw)) {
		const out: Record<string, boolean> = {};
		for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
			if (typeof v === 'boolean') out[k] = v;
		}
		return out;
	}
	return {};
}

export interface ResolvedSessionResult {
	status: 'authenticated' | 'inactive' | 'anonymous';
	user: AppUser | null;
	session: AppSession | null;
}

const SESSION_COOKIE_PATTERN = /(?:^|;\s*)(?:__Secure-)?better-auth\.session_token=/;

export const SESSION_CUSTOM_USER_FIELDS = [
	'displayName',
	'branchAccess',
	'jobTitle',
	'phone',
	'active',
	'customPermissions'
] as const;

export function hasSessionTokenCookie(cookieHeader: string | null): boolean {
	if (!cookieHeader) return false;
	return SESSION_COOKIE_PATTERN.test(cookieHeader);
}

export async function resolveSessionFromHeaders(headers: Headers): Promise<ResolvedSessionResult> {
	if (!hasSessionTokenCookie(headers.get('cookie'))) {
		return { status: 'anonymous', user: null, session: null };
	}

	const result = await auth.api.getSession({ headers });
	if (!result?.user || !result?.session) {
		return { status: 'anonymous', user: null, session: null };
	}

	const rawUser = result.user as Record<string, unknown>;
	const active = rawUser.active !== false;
	const banned = rawUser.banned === true;

	if (!active || banned) {
		await db.delete(schema.session).where(eq(schema.session.id, result.session.id));
		return { status: 'inactive', user: null, session: null };
	}

	const displayName =
		typeof rawUser.displayName === 'string' && rawUser.displayName
			? rawUser.displayName
			: result.user.name;

	const appUser: AppUser = {
		id: result.user.id,
		name: result.user.name,
		displayName,
		email: result.user.email,
		emailVerified: Boolean(result.user.emailVerified),
		image: typeof result.user.image === 'string' ? result.user.image : null,
		role: normalizeAppRole(typeof rawUser.role === 'string' ? rawUser.role : undefined),
		branchAccess: normalizeBranchScope(
			typeof rawUser.branchAccess === 'string' ? rawUser.branchAccess : undefined
		),
		jobTitle: typeof rawUser.jobTitle === 'string' ? rawUser.jobTitle : 'Server / Barista',
		phone: typeof rawUser.phone === 'string' ? rawUser.phone : '',
		active,
		banned,
		customPermissions: parseCustomPermissions(rawUser.customPermissions)
	};

	const appSession: AppSession = {
		id: result.session.id,
		token: result.session.token,
		userId: result.session.userId,
		expiresAt: result.session.expiresAt,
		impersonatedBy:
			'impersonatedBy' in result.session && typeof result.session.impersonatedBy === 'string'
				? result.session.impersonatedBy
				: null
	};

	return { status: 'authenticated', user: appUser, session: appSession };
}
