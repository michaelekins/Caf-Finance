import { beforeEach, describe, expect, it, vi } from 'vitest';

const { dbSelectMock, dbDeleteMock, getSessionMock } = vi.hoisted(() => {
	const makeChain = () => {
		const result: unknown[] = [];
		const chain: Record<string, unknown> = {
			from: () => chain,
			where: () => chain,
			orderBy: () => chain,
			limit: () => Promise.resolve(result),
			then: (resolve: (v: unknown) => void) => Promise.resolve(result).then(resolve)
		};
		return chain;
	};
	return {
		dbSelectMock: vi.fn(() => makeChain()),
		dbDeleteMock: vi.fn(() => ({ where: vi.fn(() => Promise.resolve()) })),
		getSessionMock: vi.fn()
	};
});

vi.mock('$env/dynamic/private', () => ({ env: process.env }));
vi.mock('$app/env', () => ({ building: false }));
vi.mock('$app/server', () => ({ getRequestEvent: () => undefined }));

vi.mock('#lib/server/db', async (importOriginal) => {
	const orig = (await importOriginal()) as { db: Record<string, unknown> } & Record<
		string,
		unknown
	>;
	return {
		...orig,
		db: {
			...orig.db,
			select: dbSelectMock,
			delete: dbDeleteMock
		}
	};
});

vi.mock('#lib/server/auth', async (importOriginal) => {
	const orig = (await importOriginal()) as Record<string, unknown>;
	return {
		...orig,
		auth: {
			api: {
				getSession: getSessionMock
			}
		}
	};
});

vi.mock('#lib/server/auth/index', async (importOriginal) => {
	const orig = (await importOriginal()) as Record<string, unknown>;
	return {
		...orig,
		auth: {
			api: {
				getSession: getSessionMock
			}
		}
	};
});

import { DEFAULT_ANDON_THRESHOLDS, summarizeAndonBoard } from '#lib/domain/andon';
import { AUTH_USER_ADDITIONAL_FIELDS } from '#lib/server/auth/index';
import {
	hasSessionTokenCookie,
	resolveSessionFromHeaders,
	SESSION_CUSTOM_USER_FIELDS
} from '#lib/server/auth/session';
import { SERVERLESS_DB_DEFAULTS } from '#lib/server/db/config';
import * as resilience from '#lib/server/resilience';
import { formatServerTiming, TtlCache, withTimeout } from '#lib/server/resilience';
import {
	andonStore,
	branchesStore,
	checksStore,
	financeStore,
	fridgeStore,
	hsStore,
	inventoryStore,
	settingsStore,
	wdbStore
} from '#lib/server/stores';
import { FALLBACK_ORGANISATION_SETTINGS } from '#lib/server/stores/settings.store';
import { load as layoutLoad } from '../../src/routes/+layout.server';
import { load as homeLoad } from '../../src/routes/+page.server';
import { GET as getAndonApi } from '../../src/routes/api/andon/+server';

const ADMIN_USER = {
	id: 'user-admin',
	name: 'Admin User',
	displayName: 'Admin',
	email: 'admin@example.test',
	emailVerified: true,
	image: null,
	role: 'admin' as const,
	branchAccess: 'all' as const,
	jobTitle: 'Director',
	phone: '',
	active: true,
	banned: false,
	customPermissions: {}
};

const ADMIN_SESSION = {
	id: 'sess-1',
	token: 'tok-1',
	userId: 'user-admin',
	expiresAt: new Date(Date.now() + 3_600_000),
	impersonatedBy: null
};

describe('SSR query budget & waterfall prevention', () => {
	beforeEach(() => {
		vi.clearAllMocks();
		branchesStore.clearBranchesCache();
		settingsStore.clearSettingsCache();
		andonStore.clearAndonCache();
	});

	it('performs zero DB or auth queries when no session cookie is present', async () => {
		const res = await resolveSessionFromHeaders(new Headers());
		expect(res).toEqual({ status: 'anonymous', user: null, session: null });
		expect(getSessionMock).not.toHaveBeenCalled();
		expect(dbSelectMock).not.toHaveBeenCalled();
	});

	it('does not issue a redundant schema.user query after auth.api.getSession()', async () => {
		getSessionMock.mockResolvedValueOnce({
			user: {
				id: 'u1',
				name: 'Owner',
				displayName: 'Owner',
				email: 'owner@example.test',
				emailVerified: true,
				image: null,
				role: 'admin',
				branchAccess: 'all',
				jobTitle: 'Director',
				phone: '',
				active: true,
				banned: false,
				customPermissions: '{}'
			},
			session: ADMIN_SESSION
		});

		const headers = new Headers({ cookie: 'better-auth.session_token=abc123' });
		const res = await resolveSessionFromHeaders(headers);

		expect(res.status).toBe('authenticated');
		expect(res.user?.role).toBe('admin');
		expect(getSessionMock).toHaveBeenCalledTimes(1);
		expect(dbSelectMock).not.toHaveBeenCalled();
	});

	it('root +layout.server.ts never calls andonStore.getAndonBoard() on authenticated loads', async () => {
		const andonSpy = vi.spyOn(andonStore, 'getAndonBoard');
		const settingsSpy = vi
			.spyOn(settingsStore, 'getOrganisationSettings')
			.mockResolvedValueOnce(FALLBACK_ORGANISATION_SETTINGS);
		const branchesSpy = vi.spyOn(branchesStore, 'listBranches').mockResolvedValueOnce([]);
		const issuesSpy = vi.spyOn(checksStore, 'listOpenTaskIssues').mockResolvedValueOnce([]);

		try {
			const data = await layoutLoad({
				locals: { user: ADMIN_USER, session: ADMIN_SESSION, activeBranch: 'battlefield' }
			} as Parameters<typeof layoutLoad>[0]);

			expect(andonSpy).not.toHaveBeenCalled();
			expect(data?.andon.signals).toEqual([]);
			expect(data?.andon.canResolve).toBe(true);
		} finally {
			andonSpy.mockRestore();
			settingsSpy.mockRestore();
			branchesSpy.mockRestore();
			issuesSpy.mockRestore();
		}
	});

	it('home +page.server.ts runs in a single wave without awaiting parent() or heavy loaders', async () => {
		const parentMock = vi.fn();
		const branchSpy = vi.spyOn(branchesStore, 'getBranchById').mockResolvedValueOnce(null);
		const fridgeSnapSpy = vi.spyOn(fridgeStore, 'getHomeFridgeSnapshot').mockResolvedValueOnce({
			summary: {
				branchId: 'battlefield',
				weekCommencing: '2026-12-28',
				todayDayKey: 'tue',
				totalUnits: 4,
				amLogged: 4,
				pmLogged: 2,
				alertCount: 0,
				criticalCount: 0,
				cautionCount: 0
			},
			weeklyCorrectiveActionsCount: 0,
			weekVerified: true
		});
		const fridgeWeekSpy = vi.spyOn(fridgeStore, 'getFridgeWeekData');
		const signoffStatsSpy = vi
			.spyOn(hsStore, 'getSignoffStats')
			.mockResolvedValueOnce({ total: 5, verified: 4, pending: 1 });
		const handbookStatsSpy = vi
			.spyOn(hsStore, 'getHandbookStats')
			.mockResolvedValueOnce({ passed: 8, total: 10 });
		const manualListSpy = vi.spyOn(hsStore, 'listManualSections');
		const wdbSpy = vi.spyOn(wdbStore, 'getLatestWdbSummaryForHome').mockResolvedValueOnce(null);
		const finSnapSpy = vi.spyOn(financeStore, 'getFinanceHomeSnapshot').mockResolvedValueOnce({
			closingBalance: 12000,
			latestStatementPeriod: '2026-12-01',
			latestBankTxnDate: '2026-12-01',
			latestVerifiedPayrollDate: '2026-12-01',
			statementCount: 12
		});
		const pnlFullSpy = vi.spyOn(financeStore, 'getPnlOverview');
		const checksSnapSpy = vi.spyOn(checksStore, 'getChecksSummarySnapshot').mockResolvedValueOnce({
			todayChecks: [],
			summary: {
				totalActiveTemplates: 6,
				completedTodayCount: 4,
				attentionCount: 0,
				pendingVerificationCount: 1,
				awaitingInspectionCount: 0,
				reworkCount: 0,
				orphanedCount: 0
			}
		});
		const checksDashSpy = vi.spyOn(checksStore, 'getChecksDashboard');
		const marginSpy = vi.spyOn(inventoryStore, 'getDashboardMarginSummary').mockResolvedValueOnce({
			canReadCost: true,
			trackedItemsCount: 20,
			openSentOrdersCount: 1,
			snapshotCount: 2,
			rollingCogsPercent: 28.5,
			grossMarginPercent: 71.5,
			cogsStatus: 'healthy',
			priceCreepAlertCount: 0,
			topPriceCreep: null,
			stockLevelStats: { totalTrackedItems: 20, outOfStockCount: 0, belowReorderCount: 1 }
		});

		try {
			const data = await homeLoad({
				locals: { user: ADMIN_USER, session: ADMIN_SESSION, activeBranch: 'battlefield' },
				url: new URL('http://localhost:5173/'),
				parent: parentMock
			} as unknown as Parameters<typeof homeLoad>[0]);

			expect(parentMock).not.toHaveBeenCalled();
			expect(fridgeWeekSpy).not.toHaveBeenCalled();
			expect(manualListSpy).not.toHaveBeenCalled();
			expect(pnlFullSpy).not.toHaveBeenCalled();
			expect(checksDashSpy).not.toHaveBeenCalled();
			expect(data?.financeSnapshot?.closingBalance).toBe(12000);
			expect(data?.signoffStats).toEqual({ total: 5, verified: 4, pending: 1 });
			expect(data?.handbookStats).toEqual({ passed: 8, total: 10 });
		} finally {
			branchSpy.mockRestore();
			fridgeSnapSpy.mockRestore();
			fridgeWeekSpy.mockRestore();
			signoffStatsSpy.mockRestore();
			handbookStatsSpy.mockRestore();
			manualListSpy.mockRestore();
			wdbSpy.mockRestore();
			finSnapSpy.mockRestore();
			pnlFullSpy.mockRestore();
			checksSnapSpy.mockRestore();
			checksDashSpy.mockRestore();
			marginSpy.mockRestore();
		}
	});

	it('inventoryStore.getDashboardMarginSummary() stays within a 4-query budget', async () => {
		const summary = await inventoryStore.getDashboardMarginSummary(
			{
				id: ADMIN_USER.id,
				name: ADMIN_USER.name,
				email: ADMIN_USER.email,
				role: 'admin',
				branchAccess: 'all',
				active: true,
				customPermissions: {}
			},
			'battlefield'
		);

		expect(dbSelectMock.mock.calls.length).toBeLessThanOrEqual(4);
		expect(summary.canReadCost).toBe(true);
		expect(summary.stockLevelStats).toEqual({
			totalTrackedItems: 0,
			outOfStockCount: 0,
			belowReorderCount: 0
		});
	});

	it('sizes SERVERLESS_DB_DEFAULTS.max to absorb a parallel SSR wave without queueing', () => {
		expect(SERVERLESS_DB_DEFAULTS.max).toBeGreaterThanOrEqual(8);
		expect(SERVERLESS_DB_DEFAULTS.max).toBeLessThanOrEqual(15);
	});

	it('uses at least a 3500ms timeout budget in +layout.server.ts for cross-region cold starts', async () => {
		const timeoutSpy = vi.spyOn(resilience, 'withTimeout');
		const settingsSpy = vi
			.spyOn(settingsStore, 'getOrganisationSettings')
			.mockResolvedValue(FALLBACK_ORGANISATION_SETTINGS);
		const branchesSpy = vi.spyOn(branchesStore, 'listBranches').mockResolvedValueOnce([]);
		const issuesSpy = vi.spyOn(checksStore, 'listOpenTaskIssues').mockResolvedValueOnce([]);

		try {
			await layoutLoad({
				locals: { user: null, session: null, activeBranch: '' }
			} as Parameters<typeof layoutLoad>[0]);

			await layoutLoad({
				locals: { user: ADMIN_USER, session: ADMIN_SESSION, activeBranch: 'battlefield' }
			} as Parameters<typeof layoutLoad>[0]);

			expect(timeoutSpy).toHaveBeenCalledTimes(3);
			for (const call of timeoutSpy.mock.calls) {
				const opts = call[2];
				expect(opts?.timeoutMs).toBeGreaterThanOrEqual(3500);
			}
		} finally {
			timeoutSpy.mockRestore();
			settingsSpy.mockRestore();
			branchesSpy.mockRestore();
			issuesSpy.mockRestore();
		}
	});

	it('GET /api/andon returns Cache-Control: private, no-store (no max-age)', async () => {
		const andonSpy = vi.spyOn(andonStore, 'getAndonBoard').mockResolvedValueOnce({
			thresholds: DEFAULT_ANDON_THRESHOLDS,
			signals: [],
			board: summarizeAndonBoard([]),
			fridgeAlertCount: 0
		});

		try {
			const response = await getAndonApi({
				locals: { user: ADMIN_USER, session: ADMIN_SESSION, activeBranch: 'battlefield' },
				url: new URL('http://localhost:5173/api/andon')
			} as Parameters<typeof getAndonApi>[0]);

			const cacheControl = response.headers.get('cache-control');
			expect(cacheControl).toBe('private, no-store');
			expect(cacheControl).not.toContain('max-age');
		} finally {
			andonSpy.mockRestore();
		}
	});

	it('matches __Secure-better-auth.session_token in production and short-circuits unrelated cookies', async () => {
		expect(hasSessionTokenCookie(null)).toBe(false);
		expect(hasSessionTokenCookie('stb_branch=battlefield')).toBe(false);
		expect(hasSessionTokenCookie('better-auth.session_token=dev123')).toBe(true);
		expect(
			hasSessionTokenCookie('stb_branch=battlefield; __Secure-better-auth.session_token=prod123')
		).toBe(true);

		const unrelatedRes = await resolveSessionFromHeaders(
			new Headers({ cookie: 'stb_branch=battlefield' })
		);
		expect(unrelatedRes).toEqual({ status: 'anonymous', user: null, session: null });
		expect(getSessionMock).not.toHaveBeenCalled();

		getSessionMock.mockResolvedValueOnce({
			user: {
				id: 'u-prod',
				name: 'Prod Owner',
				displayName: 'Prod Owner',
				email: 'prod@example.test',
				emailVerified: true,
				image: null,
				role: 'admin',
				branchAccess: 'all',
				jobTitle: 'Director',
				phone: '',
				active: true,
				banned: false,
				customPermissions: '{}'
			},
			session: ADMIN_SESSION
		});

		const prodRes = await resolveSessionFromHeaders(
			new Headers({ cookie: 'stb_branch=battlefield; __Secure-better-auth.session_token=prod123' })
		);
		expect(prodRes.status).toBe('authenticated');
		expect(getSessionMock).toHaveBeenCalledTimes(1);
		expect(dbSelectMock).not.toHaveBeenCalled();
	});

	it('exposes every custom user field read by session.ts in Better Auth additionalFields', () => {
		const configuredFields = Object.keys(AUTH_USER_ADDITIONAL_FIELDS);
		for (const field of SESSION_CUSTOM_USER_FIELDS) {
			expect(
				configuredFields,
				`Custom field "${field}" read by session.ts must be declared in AUTH_USER_ADDITIONAL_FIELDS`
			).toContain(field);
		}
	});
});

describe('Resilience primitives (TtlCache, withTimeout, Server-Timing)', () => {
	it('deduplicates concurrent cache loads and invalidates on clear()', async () => {
		const cache = new TtlCache<number>(10_000);
		let calls = 0;
		const loader = async () => {
			calls++;
			await new Promise((r) => setTimeout(r, 15));
			return calls;
		};

		const [a, b] = await Promise.all([cache.getOrLoad('k', loader), cache.getOrLoad('k', loader)]);
		expect(a).toBe(1);
		expect(b).toBe(1);
		expect(calls).toBe(1);

		cache.clear();
		const c = await cache.getOrLoad('k', loader);
		expect(c).toBe(2);
	});

	it('returns fallback when withTimeout expires', async () => {
		const slow = new Promise<string>((resolve) => setTimeout(() => resolve('late'), 200));
		const result = await withTimeout(slow, 'fallback', { timeoutMs: 15 });
		expect(result).toBe('fallback');
	});

	it('formats Server-Timing header cleanly', () => {
		expect(
			formatServerTiming([
				{ name: 'auth', durMs: 12.34 },
				{ name: 'total', durMs: 145.67, desc: 'SSR' }
			])
		).toBe('auth;dur=12.3, total;dur=145.7;desc="SSR"');
	});
});
