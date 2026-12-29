import { E2E_ROLE_ACCOUNTS, expect, test } from './fixtures';
import { signInAs, signOut } from './helpers';

test.describe('Authentication & Session Lifecycle', () => {
	test('redirects unauthenticated visitors from / to /auth/sign-in', async ({ page }) => {
		await page.goto('/');
		await expect(page).toHaveURL(/\/auth\/sign-in/);
		await expect(page.getByRole('heading', { name: /Sign in to your account/i })).toBeVisible();
	});

	test('shows clear error message on invalid password without signing in', async ({ page }) => {
		await page.goto('/auth/sign-in');
		await page.locator('#email').fill(E2E_ROLE_ACCOUNTS.admin.email);
		await page.locator('#password').fill('WrongPassword999!');
		await page.getByRole('button', { name: 'Sign In', exact: true }).click();

		await expect(page).toHaveURL(/\/auth\/sign-in/);
		await expect(page.getByRole('alert')).toBeVisible();
		await expect(page.locator('aside')).toHaveCount(0);
	});

	test('allows Admin sign-in, persists across reload, and revokes session on Sign Out', async ({
		page
	}) => {
		await signInAs(page, E2E_ROLE_ACCOUNTS.admin.email, E2E_ROLE_ACCOUNTS.admin.password);
		await expect(page).toHaveURL(/\/$/);
		await expect(
			page.getByRole('heading', {
				name: new RegExp(`Welcome back, ${E2E_ROLE_ACCOUNTS.admin.displayName}`, 'i')
			})
		).toBeVisible();

		// Session persists across hard reload
		await page.reload();
		await expect(page).toHaveURL(/\/$/);
		await expect(
			page.getByRole('heading', {
				name: new RegExp(`Welcome back, ${E2E_ROLE_ACCOUNTS.admin.displayName}`, 'i')
			})
		).toBeVisible();

		// Sign out revokes session and redirects to sign-in
		await signOut(page);
		await expect(page).toHaveURL(/\/auth\/sign-in/);

		// Subsequent access to / is redirected back to sign-in
		await page.goto('/');
		await expect(page).toHaveURL(/\/auth\/sign-in/);
	});

	test('open self-registration (/auth/sign-up) is disabled', async ({ page, request }) => {
		await page.goto('/auth/sign-up', { waitUntil: 'networkidle' });
		await expect(
			page.getByRole('heading', { name: /Self-registration is disabled/i })
		).toBeVisible();

		const signUpPost = await request.post('/auth/sign-up', {
			maxRedirects: 0,
			form: {
				name: 'E2E Blocked User',
				email: `e2e-blocked-${Date.now()}@spillthebeans.test`,
				password: 'E2eStaffPass2026!',
				confirmPassword: 'E2eStaffPass2026!'
			}
		});
		expect(signUpPost.status()).toBe(403);
	});
});
