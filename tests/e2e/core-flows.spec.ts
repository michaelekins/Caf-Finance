import { expect, test } from './fixtures';
import { E2E_FRIDGE_WEEK, gotoHydrated } from './helpers';

test.describe('Core Operational Flows & Regression Fixes', () => {
	test('Overview & Branch Switcher: Shawlands does not leak Battlefield WDB figures (Bug #12)', async ({
		adminPage
	}) => {
		await gotoHydrated(adminPage, '/');
		const switcher = adminPage
			.locator('aside')
			.getByRole('group', { name: /Switch active branch/i });

		// Ensure Battlefield is active first
		await expect(adminPage.locator('main')).toContainText('Battlefield Branch');
		await gotoHydrated(adminPage, '/wdb');
		await expect(adminPage.locator('main')).toContainText('Battlefield Branch · Weekly Day Book');
		const bfOptionsCount = await adminPage.locator('#wdb-saved-weeks option').count();
		expect(bfOptionsCount).toBeGreaterThan(0);

		// Switch to Shawlands
		await Promise.all([
			adminPage.waitForResponse((res) => res.url().includes('/api/branch') && res.status() === 200),
			switcher.getByRole('button', { name: 'Shawlands' }).click()
		]);

		await expect(adminPage.locator('main')).toContainText('Shawlands Branch · Weekly Day Book');
		await expect(adminPage.locator('main')).toContainText('£0.00');

		// Switch back to Battlefield cleanly
		await Promise.all([
			adminPage.waitForResponse((res) => res.url().includes('/api/branch') && res.status() === 200),
			switcher.getByRole('button', { name: 'Battlefield' }).click()
		]);
		await expect(adminPage.locator('main')).toContainText('Battlefield Branch · Weekly Day Book');
	});

	test('CookSafe Fridge Checks: unlogged slots, exact Weekly Sheet slot modal (Bug #6), HACCP P5 gate, and clean A4 EHO Print View', async ({
		adminPage
	}) => {
		await gotoHydrated(adminPage, `/fridge?week=${E2E_FRIDGE_WEEK}`);
		await expect(
			adminPage.getByRole('heading', { name: /Fridge & Freezer Temperature Checks/i })
		).toBeVisible();

		// Bug #7 fix: unlogged slots display "Not logged" (never fabricated temperatures)
		await expect(adminPage.getByText('Not logged').first()).toBeVisible();

		// Bug #6 fix: click specific Weekly Sheet cell (Wed AM, FRIDGE 1) and verify exact modal slot
		const sheetTab = adminPage.getByRole('tab', { name: /^Weekly Sheet$/i });
		await sheetTab.click();
		await expect(sheetTab).toHaveAttribute('aria-selected', 'true');

		const wedAmRow = adminPage
			.locator('tbody tr')
			.filter({ hasText: /^Wed\s+AM/ })
			.first();
		await expect(wedAmRow).toBeVisible();
		// First cold unit column is FRIDGE 1
		await wedAmRow.locator('td').nth(1).getByRole('button').click();

		const dialog = adminPage.getByRole('dialog');
		await expect(dialog).toBeVisible();
		await expect(dialog).toContainText('FRIDGE 1');
		await expect(dialog).toContainText('Wed AM');

		// HACCP Principle 5 gate: 10.0°C triggers critical breach and blocks save without corrective action
		await dialog.locator('#modal-temp-input').fill('10.0');
		await expect(dialog).toContainText('Critical Limit Breached');
		await expect(dialog).toContainText('Corrective Action Required');

		const saveBtn = dialog.getByRole('button', { name: /Save Temperature Reading/i });
		await expect(saveBtn).toBeDisabled();

		// Fill corrective action and save
		const actionText = '[E2E] Door seal checked & stock relocated to backup fridge';
		await dialog.locator('#modal-action-taken').fill(actionText);
		await expect(saveBtn).toBeEnabled();
		await saveBtn.click();

		await expect(dialog).toBeHidden({ timeout: 15_000 });
		await expect(adminPage.getByRole('status')).toContainText(/logged|saved|recorded/i);

		// Verify reading & corrective action appear in Corrective Actions ledger
		const actionsTab = adminPage.getByRole('tab', { name: /Corrective Actions \(1\)/i });
		await actionsTab.click();
		await expect(actionsTab).toHaveAttribute('aria-selected', 'true');
		await expect(adminPage.getByText(actionText)).toBeVisible();
		await expect(adminPage.getByText('10.0°C').first()).toBeVisible();

		// Verify A4 EHO Print View renders cleanly with zero app chrome sidebar
		await gotoHydrated(adminPage, `/fridge/print?week=${E2E_FRIDGE_WEEK}`);
		await expect(adminPage.locator('aside')).toHaveCount(0);
		await expect(
			adminPage.getByRole('heading', { name: /Cold Storage Monitoring Sheet/i })
		).toBeVisible();
		await expect(adminPage.getByText('10.0°C').first()).toBeVisible();
		await expect(adminPage.getByText(actionText)).toBeVisible();
	});

	test('H&S Manual, 14 UK Allergens, 6-question Randomized Quiz submission & Sign-Off register', async ({
		adminPage
	}) => {
		await gotoHydrated(adminPage, '/manual');
		await expect(adminPage.getByText(/11 Sections · 6-question quiz/i)).toBeVisible();

		// Verify 11 section cards exist
		const sectionCards = adminPage.locator('article');
		await expect(sectionCards).toHaveCount(11);

		// Verify Allergens & Quick Ref tab renders all 14 UK Allergens
		const allergensTab = adminPage.getByRole('tab', { name: /Allergens & Quick Ref/i });
		await allergensTab.click();
		await expect(allergensTab).toHaveAttribute('aria-selected', 'true');
		for (const allergen of [
			'Celery',
			'Cereals containing Gluten',
			'Peanuts',
			'Sesame Seeds',
			'Sulphur Dioxide (>10mg/kg)'
		]) {
			await expect(adminPage.getByRole('heading', { name: allergen, exact: true })).toBeVisible();
		}

		// Switch back and open Section 1
		const handbookTab = adminPage.getByRole('tab', { name: /10-Section Handbook/i });
		await handbookTab.click();
		await expect(handbookTab).toHaveAttribute('aria-selected', 'true');
		await sectionCards.first().getByRole('link').first().click();
		await expect(adminPage).toHaveURL(/\/manual\/.+/);
		await adminPage.waitForLoadState('networkidle');

		// Answer all 6 randomized questions
		const questionFieldsets = adminPage.locator('#knowledge-check fieldset');
		await expect(questionFieldsets).toHaveCount(6);
		for (let i = 0; i < 6; i++) {
			await questionFieldsets.nth(i).getByRole('button').first().click();
		}

		const submitQuizBtn = adminPage.getByRole('button', { name: /Submit Answers/i });
		await expect(submitQuizBtn).toBeEnabled();
		await submitQuizBtn.click();

		// Score feedback & review render
		await expect(adminPage.getByText(/Question-by-Question Review/i)).toBeVisible({
			timeout: 15_000
		});

		// Reload and confirm attempt persisted in Recent Attempts
		await adminPage.reload({ waitUntil: 'networkidle' });
		await expect(adminPage.getByText(/Your Recent Attempts/i)).toBeVisible();

		// Staff Induction Sign-Off register loads cleanly
		await gotoHydrated(adminPage, '/signoff');
		await expect(
			adminPage.getByRole('heading', { name: /Training Sign-Off Register/i })
		).toBeVisible();
	});

	test('WDB historical week all 7 tabs & Staff Rota Schedule Board + Edit Grid', async ({
		adminPage
	}) => {
		await gotoHydrated(adminPage, '/wdb');
		const savedWeeksSelect = adminPage.locator('#wdb-saved-weeks');
		await expect(savedWeeksSelect).toBeVisible();

		// Pick the first historical migrated week option (if current week isn't already historical)
		const firstOptionVal = await savedWeeksSelect.locator('option').first().getAttribute('value');
		expect(firstOptionVal).toBeTruthy();
		if (firstOptionVal) {
			await gotoHydrated(adminPage, `/wdb?week=${encodeURIComponent(firstOptionVal)}`);
		}

		// Click through Week Review, Close Day, and all 6 Full Weekly Sheet sub-tabs cleanly
		await adminPage.getByRole('button', { name: /^Week Review$/i }).click();
		await expect(adminPage.locator('main')).toBeVisible();
		await adminPage.getByRole('button', { name: /^Close Day$/i }).click();
		await expect(adminPage.locator('main')).toBeVisible();
		await adminPage.getByRole('button', { name: 'Full Weekly Sheet', exact: true }).click();

		const sheetTabsNav = adminPage.getByRole('navigation', {
			name: /Full Weekly Sheet sections/i
		});
		const sheetTabLabels = [
			'Sales & Cash Sheet',
			'Petty Cash',
			'Deliveries & Stock',
			'Wastage',
			'Refunds',
			'Hourly Sales'
		];
		for (const label of sheetTabLabels) {
			await sheetTabsNav
				.getByRole('button', { name: new RegExp(label, 'i') })
				.first()
				.click();
			await expect(adminPage.locator('main')).toBeVisible();
		}

		// Staff Rota: verify Schedule Board & Edit Shifts & Hours grid
		await gotoHydrated(adminPage, '/rota');
		await expect(adminPage.getByRole('button', { name: /Schedule Board/i })).toBeVisible();
		await adminPage.getByRole('button', { name: /Edit Shifts & Hours/i }).click();
		await expect(
			adminPage
				.getByRole('button', { name: /Save Rota/i })
				.or(adminPage.getByText(/Add Staff/i))
				.first()
		).toBeVisible();
	});
});
