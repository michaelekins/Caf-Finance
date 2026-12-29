import { mergeAndonThresholds, summarizeAndonBoard, type AndonSignal } from '#lib/domain/andon';
import { getAllowedFinanceTabs, hasPermission } from '#lib/permissions';
import { toStoreActor } from '#lib/server/auth/guards';
import { withTimeout } from '#lib/server/resilience';
import { branchesStore, checksStore, settingsStore } from '#lib/server/stores';
import { FALLBACK_ORGANISATION_SETTINGS } from '#lib/server/stores/settings.store';
import type { LayoutServerLoad } from './$types';

const LAYOUT_QUERY_TIMEOUT_MS = 4000;

export const load: LayoutServerLoad = async ({ locals }) => {
	const user = locals.user;
	const session = locals.session;
	const activeBranch = locals.activeBranch;

	const emptyBoard = summarizeAndonBoard([]);

	if (!user || !session) {
		const org = await withTimeout(
			settingsStore.getOrganisationSettings(),
			FALLBACK_ORGANISATION_SETTINGS,
			{ timeoutMs: LAYOUT_QUERY_TIMEOUT_MS, operationName: 'layout.orgSettings' }
		);

		return {
			user: null,
			session: null,
			activeBranch,
			org: {
				orgName: org.orgName,
				tagline: org.tagline,
				currencyCode: org.currencyCode,
				currencySymbol: org.currencySymbol,
				locale: org.locale,
				exportPrefix: org.exportPrefix,
				complianceFramework: org.complianceFramework,
				handbookVersion: org.handbookVersion,
				certificationValidityDays: org.certificationValidityDays
			},
			branches: [],
			fridgeAlertCount: 0,
			openIssues: [],
			andon: {
				thresholds: mergeAndonThresholds(org.andonThresholds),
				signals: [] as AndonSignal[],
				navCounts: emptyBoard.navCounts,
				totalCritical: 0,
				totalCaution: 0,
				totalActive: 0,
				totalControls: 0,
				canResolve: false
			},
			navPermissions: {
				canFinance: false,
				canFinancePnl: false,
				canWdb: false,
				canInventory: false,
				canProcurement: false,
				canRota: false,
				canFridge: false,
				canChecks: false,
				canManual: false,
				canSignoff: false,
				canTraining: false,
				canTeam: false,
				canManageBranches: false,
				canSettings: false,
				canAuditLog: false
			}
		};
	}

	const actor = toStoreActor(user);

	// Single lightweight parallel wave: cached org settings, cached branches, and open issues only.
	// The full multi-domain Andon board is fetched asynchronously via GET /api/andon after first paint.
	const [org, branches, openIssues] = await Promise.all([
		withTimeout(settingsStore.getOrganisationSettings(), FALLBACK_ORGANISATION_SETTINGS, {
			timeoutMs: LAYOUT_QUERY_TIMEOUT_MS,
			operationName: 'layout.orgSettings'
		}),
		branchesStore.listBranches(actor),
		hasPermission(user, 'checks', 'inspect')
			? withTimeout(checksStore.listOpenTaskIssues(actor), [], {
					timeoutMs: LAYOUT_QUERY_TIMEOUT_MS,
					operationName: 'layout.openIssues'
				})
			: Promise.resolve([])
	]);

	const allowedFinanceTabs = getAllowedFinanceTabs(user);

	return {
		user,
		session: {
			id: session.id,
			userId: session.userId,
			expiresAt: session.expiresAt,
			impersonatedBy: session.impersonatedBy
		},
		activeBranch,
		org: {
			orgName: org.orgName,
			tagline: org.tagline,
			currencyCode: org.currencyCode,
			currencySymbol: org.currencySymbol,
			locale: org.locale,
			exportPrefix: org.exportPrefix,
			complianceFramework: org.complianceFramework,
			handbookVersion: org.handbookVersion,
			certificationValidityDays: org.certificationValidityDays
		},
		branches: branches.map((b) => ({
			id: b.id,
			name: b.name,
			location: b.location
		})),
		fridgeAlertCount: 0,
		openIssues,
		andon: {
			thresholds: mergeAndonThresholds(org.andonThresholds),
			signals: [],
			navCounts: emptyBoard.navCounts,
			totalCritical: 0,
			totalCaution: 0,
			totalActive: 0,
			totalControls: 0,
			canResolve: hasPermission(user, 'andon', 'resolve')
		},
		navPermissions: {
			canFinance: allowedFinanceTabs.length > 0,
			canFinancePnl: hasPermission(user, 'finance', 'pnl'),
			canWdb: hasPermission(user, 'wdb', 'read'),
			canInventory: hasPermission(user, 'inventory', 'readQty'),
			canProcurement: hasPermission(user, 'procurement', 'read'),
			canRota: hasPermission(user, 'rota', 'view'),
			canFridge: hasPermission(user, 'fridge', 'read'),
			canChecks: hasPermission(user, 'checks', 'read'),
			canManual: hasPermission(user, 'manual', 'read'),
			canSignoff: hasPermission(user, 'signoff', 'read'),
			canTraining: hasPermission(user, 'manual', 'read') || hasPermission(user, 'signoff', 'read'),
			canTeam: hasPermission(user, 'team', 'read'),
			canManageBranches: hasPermission(user, 'branches', 'manage'),
			canSettings: hasPermission(user, 'settings', 'manage'),
			canAuditLog: hasPermission(user, 'auditLog', 'read')
		}
	};
};
