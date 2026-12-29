import { fail, isHttpError } from '@sveltejs/kit';
import { z } from 'zod';
import {
	normalizeStaffContractProfile,
	type ContractType,
	type StaffContractProfile
} from '#lib/domain/rota-ai';
import {
	DAY_KEYS,
	type AppRole,
	type AuditSeverity,
	type BranchScope,
	type DayKey
} from '#lib/domain/types';
import {
	CONFIGURABLE_PERMISSION_GROUPS,
	hasDefaultRolePermission,
	hasPermission,
	type PermissionSubject
} from '#lib/permissions';
import { requirePermission, toStoreActor } from '#lib/server/auth/guards';
import { branchesStore, teamStore } from '#lib/server/stores';
import type { Actions, PageServerLoad } from './$types';

const createUserSchema = z.object({
	name: z.string().trim().min(2, 'Full name is required'),
	displayName: z.string().trim().optional(),
	email: z.string().trim().email('Valid email address is required'),
	password: z.string().min(8, 'Password must be at least 8 characters'),
	role: z.enum(['admin', 'manager', 'staff']),
	branchAccess: z.string().trim().min(1, 'Branch access is required'),
	jobTitle: z.string().trim().optional(),
	phone: z.string().trim().optional()
});

function extractCustomPermissions(
	formData: FormData,
	actorSubject: PermissionSubject,
	targetRole: AppRole,
	existingCustomPermissions?: Record<string, boolean> | null
): Record<string, boolean> {
	const perms: Record<string, boolean> = { ...(existingCustomPermissions ?? {}) };
	if (formData.get('hasPermissionEditor') !== '1') {
		return perms;
	}
	for (const group of CONFIGURABLE_PERMISSION_GROUPS) {
		for (const item of group.items) {
			if (!hasPermission(actorSubject, item.resource, item.action)) {
				continue;
			}
			const compositeKey = `${item.resource}:${item.action}`;
			const fieldName = `perm_${item.resource}_${item.action}`;
			const isChecked = formData.get(fieldName) === 'on';
			const isDefault = hasDefaultRolePermission(targetRole, item.resource, item.action);
			if (isChecked && !isDefault) {
				perms[compositeKey] = true;
			} else if (!isChecked && isDefault) {
				perms[compositeKey] = false;
			} else {
				delete perms[compositeKey];
			}
		}
	}
	return perms;
}

function extractSchedulingProfile(formData: FormData): StaffContractProfile {
	const unavailableDays: DayKey[] = [];
	for (const day of DAY_KEYS) {
		if (formData.get(`unavail_${day}`) === 'on') {
			unavailableDays.push(day);
		}
	}
	const maxRaw = String(formData.get('maxWeeklyHrs') ?? '').trim();
	return normalizeStaffContractProfile({
		contractType: String(formData.get('contractType') ?? 'zero_hours') as ContractType,
		minWeeklyHrs: Number(formData.get('minWeeklyHrs') ?? 0),
		maxWeeklyHrs: maxRaw === '' ? null : Number(maxRaw),
		defaultRoleLabel: String(formData.get('defaultRoleLabel') ?? 'Server'),
		canOpen: formData.get('canOpen') === 'on',
		canClose: formData.get('canClose') === 'on',
		unavailableDays,
		schedulingNotes: String(formData.get('schedulingNotes') ?? '')
	});
}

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
	const ctx = requirePermission(locals, 'team', 'read', url.pathname);
	const actor = toStoreActor(ctx.user);
	const canViewAudit = hasPermission(ctx.user, 'auditLog', 'read');

	const severityParam = url.searchParams.get('severity') ?? '';
	const branchParam = url.searchParams.get('branch') ?? '';
	const searchParam = url.searchParams.get('q') ?? '';
	const tabParam = url.searchParams.get('tab') ?? 'members';

	const branches = await branchesStore.listBranches(actor);
	const validSeverities = new Set<AuditSeverity>(['info', 'warning', 'security', 'admin']);
	const validBranches = new Set<BranchScope>(['all', ...branches.map((b) => b.id)]);

	const [users, auditLogs] = await Promise.all([
		teamStore.listUsers(actor),
		canViewAudit
			? teamStore.listAuditLogs(actor, {
					severity: validSeverities.has(severityParam as AuditSeverity)
						? (severityParam as AuditSeverity)
						: undefined,
					branch: validBranches.has(branchParam as BranchScope)
						? (branchParam as BranchScope)
						: undefined,
					search: searchParam.trim() || undefined,
					limit: 250
				})
			: Promise.resolve([])
	]);

	const activeAdminCount = users.filter((u) => u.role === 'admin' && u.active).length;

	const initialTab: 'members' | 'audit' | 'matrix' =
		tabParam === 'audit' && canViewAudit ? 'audit' : tabParam === 'matrix' ? 'matrix' : 'members';

	return {
		users,
		branches: branches.map((b) => ({ id: b.id, name: b.name, location: b.location })),
		activeAdminCount,
		canViewAudit,
		auditLogs,
		auditFilters: {
			severity: severityParam,
			branch: branchParam,
			q: searchParam
		},
		initialTab
	};
};

export const actions: Actions = {
	createUser: async ({ locals, request }) => {
		const ctx = requirePermission(locals, 'team', 'createStaff');
		const actor = toStoreActor(ctx.user);
		const formData = await request.formData();

		const roleRaw = String(formData.get('role') ?? 'staff') as AppRole;
		const branchRaw = String(formData.get('branchAccess') ?? ctx.activeBranch) as BranchScope;

		const parsed = createUserSchema.safeParse({
			name: String(formData.get('name') ?? ''),
			displayName: String(formData.get('displayName') ?? ''),
			email: String(formData.get('email') ?? ''),
			password: String(formData.get('password') ?? ''),
			role: roleRaw,
			branchAccess: branchRaw,
			jobTitle: String(formData.get('jobTitle') ?? ''),
			phone: String(formData.get('phone') ?? '')
		});

		if (!parsed.success) {
			return fail(400, {
				action: 'createUser',
				error: parsed.error.issues[0]?.message ?? 'Invalid team member details'
			});
		}

		try {
			const customPermissions = extractCustomPermissions(formData, ctx.user, parsed.data.role);

			const schedulingProfile = extractSchedulingProfile(formData);

			const created = await teamStore.createUser(actor, {
				...parsed.data,
				customPermissions,
				schedulingProfile
			});

			return {
				action: 'createUser',
				success: `Created ${created.role} account for ${created.name}.`
			};
		} catch (err) {
			return mapActionError('createUser', err);
		}
	}
};
