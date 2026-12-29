import { fail, redirect } from '@sveltejs/kit';
import type { Actions, PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ locals }) => {
	if (locals.user && locals.session) {
		redirect(303, '/');
	}
	return { registrationDisabled: true };
};

export const actions: Actions = {
	default: async () => {
		return fail(403, {
			error:
				'Self-registration is disabled. Please ask your café manager or director to create your account in Team & Roles.'
		});
	}
};
