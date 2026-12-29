import { error } from '@sveltejs/kit';
import { hasPermission } from '#lib/permissions';
import { requireAuth } from '#lib/server/auth/guards';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ locals, url }) => {
	const ctx = requireAuth(locals, url.pathname + url.search);
	const canWdbEdit = hasPermission(ctx.user, 'wdb', 'edit');
	const canImportBank = hasPermission(ctx.user, 'finance', 'importBankCsv');
	const canPayroll = hasPermission(ctx.user, 'finance', 'payroll');
	const canMenu = hasPermission(ctx.user, 'finance', 'menu');

	if (!canWdbEdit && !canImportBank && !canPayroll && !canMenu) {
		error(403, 'You do not have permission to access the Import Hub');
	}

	const rawTab = url.searchParams.get('tab');
	const initialTab: 'bank' | 'daily' | 'payroll' | 'menu' | null =
		rawTab === 'bank' || rawTab === 'daily' || rawTab === 'payroll' || rawTab === 'menu'
			? rawTab
			: null;

	return {
		initialTab,
		canWdbEdit,
		canImportBank,
		canPayroll,
		canMenu
	};
};
