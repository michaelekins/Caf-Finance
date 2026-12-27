import 'dotenv/config';
import { expect, test, type Page } from '@playwright/test';
import { hashPassword } from 'better-auth/crypto';
import postgres from 'postgres';
import { gotoHydrated } from './helpers';

const E2E_MOBILE_EMAIL = 'e2e-mobile-admin@spillthebeans.test';
const E2E_MOBILE_PASSWORD = 'E2eMobileAdmin2026!';

test.use({ viewport: { width: 390, height: 844 }, hasTouch: true });

async function signInMobile(page: Page, email: string, password: string): Promise<void> {
	await page.goto('/auth/sign-in', { waitUntil: 'networkidle' });
	await page.locator('#email').fill(email);
	await page.locator('#password').fill(password);
	await Promise.all([
		page.waitForURL((url) => !url.pathname.startsWith('/auth/sign-in'), { timeout: 20_000 }),
		page.getByRole('button', { name: 'Sign In', exact: true }).click()
	]);
	await page.waitForLoadState('networkidle');
	await expect(page.locator('header').first()).toBeVisible();
}

async function ensureStarterItemsAndSelectLomond(
	page: Page,
	expectedMinCount = 4
): Promise<string> {
	await gotoHydrated(page, '/inventory');
	const loadBtn = page.getByRole('button', { name: /Load Café Essentials Starter Set/i });
	if (await loadBtn.isVisible().catch(() => false)) {
		await loadBtn.click();
		await expect(page.getByRole('status')).toContainText(/starter/i, { timeout: 15_000 });
	}
	const supplierSelect = page.locator('#walk-supplier-select');
	await expect(supplierSelect).toBeVisible();
	const lomondVal = await supplierSelect
		.locator('option')
		.filter({ hasText: /Lomond Foods/i })
		.first()
		.getAttribute('value');
	expect(lomondVal, 'Lomond Foods supplier option should exist').toBeTruthy();
	await supplierSelect.selectOption(lomondVal!);
	const count = await page.locator('[data-testid="walk-onhand-input"]').count();
	expect(count).toBeGreaterThanOrEqual(expectedMinCount);
	return lomondVal!;
}

test.describe('Walk & Order Mobile Ergonomics & Offline Draft Recovery (390×844)', () => {
	test.beforeAll(async () => {
		const dbUrl = process.env.DIRECT_URL ?? process.env.DATABASE_URL;
		if (!dbUrl) throw new Error('Missing DATABASE_URL / DIRECT_URL for E2E mobile setup.');
		const sql = postgres(dbUrl, { max: 1 });
		try {
			const pwHash = await hashPassword(E2E_MOBILE_PASSWORD);
			const [u] = await sql<{ id: string }[]>`
				INSERT INTO "user" (
					"id", "name", "display_name", "email", "email_verified",
					"role", "branch_access", "job_title", "active", "banned"
				) VALUES (
					'e2e_usr_mobile_admin', 'E2E Mobile Admin', 'E2E Mobile', ${E2E_MOBILE_EMAIL}, true,
					'admin', 'all', 'Owner', true, false
				)
				ON CONFLICT ("email") DO UPDATE SET
					"role" = 'admin', "branch_access" = 'all', "active" = true, "banned" = false
				RETURNING "id"
			`;
			const userId = u!.id;
			await sql`
				INSERT INTO "account" ("id", "account_id", "provider_id", "user_id", "password")
				VALUES ('e2e_acc_mobile_admin', ${userId}, 'credential', ${userId}, ${pwHash})
				ON CONFLICT ("provider_id", "account_id") DO UPDATE SET "password" = ${pwHash}
			`;
		} finally {
			await sql.end();
		}
	});

	test('Mobile layout geometry with 10+ items: real vertical scroll, zero horizontal overflow, >=44px touch targets, and unoccluded final item above sticky bar', async ({
		page
	}) => {
		const dbUrl = process.env.DIRECT_URL ?? process.env.DATABASE_URL;
		if (!dbUrl) throw new Error('Missing DATABASE_URL / DIRECT_URL');
		const sql = postgres(dbUrl, { max: 1 });

		try {
			await signInMobile(page, E2E_MOBILE_EMAIL, E2E_MOBILE_PASSWORD);
			const lomondId = await ensureStarterItemsAndSelectLomond(page, 4);

			// Seed 7 temporary [E2E] items under Lomond Foods so >= 11 items force genuine vertical scroll
			for (let i = 1; i <= 7; i++) {
				const name = `[E2E] Mobile Scroll Item ${String(i).padStart(2, '0')}`;
				await sql`
					INSERT INTO inventory_items (
						branch_id, supplier_id, name, category, storage_zone, sort_order,
						unit_of_measure, base_unit, pack_size, pack_label,
						current_unit_cost_pence, unit_cost_gbp, par_level, reorder_point, active
					) VALUES (
						'battlefield', ${lomondId}, ${name}, 'kitchen', 'Walk-in Fridge', ${100 + i * 10},
						'each', 'each', '6.000', 'pack of 6', 450, '4.50', '18.00', '6.00', true
					)
					ON CONFLICT (branch_id, name) DO UPDATE SET active = true, supplier_id = ${lomondId}
				`;
			}

			await ensureStarterItemsAndSelectLomond(page, 10);

			// 1. Zero horizontal overflow at 390px viewport
			const metrics = await page.evaluate(() => ({
				scrollWidth: document.documentElement.scrollWidth,
				clientWidth: document.documentElement.clientWidth,
				scrollHeight: document.documentElement.scrollHeight,
				clientHeight: document.documentElement.clientHeight
			}));
			expect(
				metrics.scrollWidth,
				`Horizontal overflow detected (${metrics.scrollWidth}px > ${metrics.clientWidth}px)`
			).toBeLessThanOrEqual(metrics.clientWidth);

			// 2. Prove the list genuinely overflows vertically (scrollHeight > clientHeight + 150)
			expect(
				metrics.scrollHeight,
				`Expected genuine vertical overflow (${metrics.scrollHeight} <= ${metrics.clientHeight + 150})`
			).toBeGreaterThan(metrics.clientHeight + 150);

			// 3. Every visible +/- stepper button meets >= 44px × 44px touch target
			const steppers = page.locator('[data-testid="walk-stepper-btn"]');
			const stepperCount = await steppers.count();
			expect(stepperCount).toBeGreaterThanOrEqual(40);
			for (let i = 0; i < stepperCount; i++) {
				const box = await steppers.nth(i).boundingBox();
				expect(box, `Stepper #${i} should have a boundingBox`).not.toBeNull();
				expect(box!.width).toBeGreaterThanOrEqual(44);
				expect(box!.height).toBeGreaterThanOrEqual(44);
			}

			// 4. Every shelf-count input sets inputmode="decimal" and autocomplete="off"
			const inputs = page.locator('[data-testid="walk-onhand-input"]');
			const inputCount = await inputs.count();
			expect(inputCount).toBeGreaterThanOrEqual(10);
			for (let i = 0; i < inputCount; i++) {
				await expect(inputs.nth(i)).toHaveAttribute('inputmode', 'decimal');
				await expect(inputs.nth(i)).toHaveAttribute('autocomplete', 'off');
			}

			// 5. Scroll to maximum scrollTop, prove scrollTop > 0, then verify final item sits strictly above sticky bar
			const scrollTop = await page.evaluate(() => {
				window.scrollTo(0, document.documentElement.scrollHeight);
				return window.scrollY || document.documentElement.scrollTop;
			});
			expect(scrollTop, 'Page must actually scroll vertically').toBeGreaterThan(0);

			const stickyBar = page.locator('[data-testid="walk-sticky-bar"]');
			await expect(stickyBar).toBeVisible();
			const stickyBox = await stickyBar.boundingBox();
			expect(stickyBox).not.toBeNull();

			const lastInput = inputs.last();
			const lastInputBox = await lastInput.boundingBox();
			expect(lastInputBox).not.toBeNull();
			expect(
				lastInputBox!.y + lastInputBox!.height,
				'Final item onHand input must sit strictly above sticky action bar'
			).toBeLessThanOrEqual(stickyBox!.y);

			const lastPlusBtn = lastInput.locator('xpath=following-sibling::button[1]');
			const lastPlusBox = await lastPlusBtn.boundingBox();
			expect(lastPlusBox).not.toBeNull();
			expect(lastPlusBox!.y + lastPlusBox!.height).toBeLessThanOrEqual(stickyBox!.y);

			const beforeVal = Number(await lastInput.inputValue());
			await lastPlusBtn.click();
			await expect(lastInput).toHaveValue(String(beforeVal + 1));
		} finally {
			await sql`DELETE FROM inventory_items WHERE branch_id = 'battlefield' AND name LIKE '[E2E] Mobile Scroll Item %'`;
			await sql.end();
		}
	});

	test('Walk-in fridge genuine offline editing: counts, stepper, order override, note, discard draft, and post-submit clear with zero pageerrors', async ({
		page,
		context
	}) => {
		const pageErrors: string[] = [];
		page.on('pageerror', (err) => pageErrors.push(err.message));

		await signInMobile(page, E2E_MOBILE_EMAIL, E2E_MOBILE_PASSWORD);
		const lomondId = await ensureStarterItemsAndSelectLomond(page, 4);

		// Start with clean localStorage drafts
		await page.evaluate(() => {
			for (const k of Object.keys(localStorage)) {
				if (k.startsWith('caf_walk_draft:')) localStorage.removeItem(k);
			}
		});

		const inputs = page.locator('[data-testid="walk-onhand-input"]');
		const firstOrderQtyInput = page.locator('input[id^="orderqty-"]').first();
		const notesInput = page.locator('#order-notes-input');
		let draftKey: string;

		// 1. Go OFFLINE first, then perform real user edits while offline
		try {
			await context.setOffline(true);

			await inputs.nth(0).fill('1.5');
			await inputs.nth(1).fill('30');
			await inputs.nth(2).fill('12');
			// Tap the "+" stepper next to item #3 while offline -> 12 becomes 13
			await inputs.nth(2).locator('xpath=following-sibling::button[1]').click();
			await expect(inputs.nth(2)).toHaveValue('13');

			// Change an orderedPacks override and type a delivery note while offline
			await firstOrderQtyInput.fill('9');
			await notesInput.fill('Leave in walk-in porch before 7am');

			const stored = await page.evaluate((supId) => {
				const key = Object.keys(localStorage).find(
					(k) => k.startsWith('caf_walk_draft:') && k.includes(`:${supId}:`)
				);
				return key ? { key, raw: localStorage.getItem(key) } : null;
			}, lomondId);

			expect(
				stored,
				'Offline draft must be persisted in localStorage while offline'
			).not.toBeNull();
			draftKey = stored!.key;
			const parsed = JSON.parse(stored!.raw!) as {
				onHandInputs: Record<string, string>;
				orderOverrides: Record<string, number>;
				orderNotes: string;
			};
			expect(Object.values(parsed.onHandInputs)).toEqual(
				expect.arrayContaining(['1.5', '30', '13'])
			);
			expect(Object.values(parsed.orderOverrides)).toContain(9);
			expect(parsed.orderNotes).toBe('Leave in walk-in porch before 7am');
		} finally {
			await context.setOffline(false);
		}

		// 2. Reload online -> verify verbatim restoration of counts, override, and note
		await page.reload({ waitUntil: 'networkidle' });
		await page.locator('#walk-supplier-select').selectOption(lomondId);

		const restoredBanner = page.locator('[data-testid="offline-draft-banner"]');
		await expect(restoredBanner).toBeVisible();
		await expect(restoredBanner).toContainText(/Restored unsaved count from this device/i);

		const restoredInputs = page.locator('[data-testid="walk-onhand-input"]');
		await expect(restoredInputs.nth(0)).toHaveValue('1.5');
		await expect(restoredInputs.nth(1)).toHaveValue('30');
		await expect(restoredInputs.nth(2)).toHaveValue('13');
		await expect(page.locator('input[id^="orderqty-"]').first()).toHaveValue('9');
		await expect(page.locator('#order-notes-input')).toHaveValue(
			'Leave in walk-in porch before 7am'
		);

		// 3. Test "Discard draft": resets inputs and deletes localStorage key
		await restoredBanner.getByRole('button', { name: /Discard draft/i }).click();
		await expect(restoredBanner).toHaveCount(0);
		await expect(page.locator('#order-notes-input')).toHaveValue('');
		const afterDiscard = await page.evaluate((k) => localStorage.getItem(k), draftKey!);
		expect(afterDiscard).toBeNull();

		// 4. Repeat one offline count edit -> back online -> reload -> submit -> verify cleared & persisted
		try {
			await context.setOffline(true);
			await page.locator('[data-testid="walk-onhand-input"]').nth(0).fill('2.5');
		} finally {
			await context.setOffline(false);
		}

		await page.reload({ waitUntil: 'networkidle' });
		await page.locator('#walk-supplier-select').selectOption(lomondId);
		await expect(page.locator('[data-testid="walk-onhand-input"]').nth(0)).toHaveValue('2.5');

		await page.getByRole('button', { name: /Copy Order & Mark Sent/i }).click();
		await expect(page.getByRole('heading', { name: /Order marked sent for/i })).toBeVisible({
			timeout: 15_000
		});

		await page.reload({ waitUntil: 'networkidle' });
		const remaining = await page.evaluate((k) => localStorage.getItem(k), draftKey!);
		expect(remaining).toBeNull();
		expect(pageErrors, `Uncaught pageerrors: ${pageErrors.join(' | ')}`).toEqual([]);
	});
});
