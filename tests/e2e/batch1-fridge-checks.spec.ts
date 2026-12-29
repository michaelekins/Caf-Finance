import type { Page } from '@playwright/test';
import { expect, reloadAndAssert, test, withTestDb } from './fixtures';
import { E2E_FRIDGE_WEEK, gotoHydrated } from './helpers';

const E2E_BRANCH = 'battlefield';
const E2E_CHECKS_DATE = '2099-01-07'; // Wednesday of E2E_FRIDGE_WEEK (2099-01-05)
const E2E_STANDARD_TEMPLATE_TITLE = '[E2E] Batch1 Standard Opening Check';
const E2E_COLD_TEMPLATE_TITLE = '[E2E] Batch1 AM Cold Storage Check';

async function cleanupBatch1Data(): Promise<void> {
	await withTestDb(async (sql) => {
		await sql`
			DELETE FROM corrective_actions
			WHERE week_commencing = ${E2E_FRIDGE_WEEK}
				OR action_taken LIKE '[E2E]%'
		`;
		await sql`
			DELETE FROM temp_readings
			WHERE week_commencing = ${E2E_FRIDGE_WEEK}
		`;
		await sql`
			DELETE FROM weekly_temp_verifications
			WHERE week_commencing = ${E2E_FRIDGE_WEEK}
		`;
		await sql`
			DELETE FROM task_issues
			WHERE title IN (${E2E_STANDARD_TEMPLATE_TITLE}, ${E2E_COLD_TEMPLATE_TITLE})
		`;
		await sql`
			DELETE FROM check_completions
			WHERE check_date = ${E2E_CHECKS_DATE}
				AND template_id IN (
					SELECT id FROM check_templates
					WHERE title IN (${E2E_STANDARD_TEMPLATE_TITLE}, ${E2E_COLD_TEMPLATE_TITLE})
				)
		`;
		await sql`
			DELETE FROM check_templates
			WHERE title IN (${E2E_STANDARD_TEMPLATE_TITLE}, ${E2E_COLD_TEMPLATE_TITLE})
		`;
	});
}

async function dismissTutorialIfOpen(page: Page): Promise<void> {
	const tutorialDialog = page.locator('[role="dialog"][aria-labelledby="tutorial-title"]');
	if (await tutorialDialog.isVisible({ timeout: 1500 }).catch(() => false)) {
		const closeBtn = tutorialDialog
			.getByRole('button', { name: /Skip|Close|Got it|Finish/i })
			.first();
		if (await closeBtn.isVisible().catch(() => false)) {
			await closeBtn.click();
		} else {
			await tutorialDialog.getByRole('button').first().click();
		}
		await expect(tutorialDialog).toBeHidden({ timeout: 5000 });
	}
}

test.describe('Batch 1: Fridge & Cold Storage + Checks E2E Persistence', () => {
	test.beforeAll(async () => {
		await cleanupBatch1Data();
		await withTestDb(async (sql) => {
			await sql`
				INSERT INTO check_templates (
					branch_id, title, category, frequency, check_type,
					inspection_mode, requires_corrective_action, sort_order, active
				) VALUES
					(
						${E2E_BRANCH}, ${E2E_STANDARD_TEMPLATE_TITLE}, 'Food Safety', 'daily', 'pass_fail',
						'none', true, 1, true
					),
					(
						${E2E_BRANCH}, ${E2E_COLD_TEMPLATE_TITLE}, 'Food Safety', 'per_shift', 'cold_storage',
						'none', true, 2, true
					)
			`;
		});
	});

	test.afterAll(async () => {
		await cleanupBatch1Data();
	});

	test('FR-02: Log in-range temperature reading and verify persistence after reload', async ({
		staffPage
	}) => {
		await gotoHydrated(staffPage, `/fridge?week=${E2E_FRIDGE_WEEK}&tab=checkin&day=Mon&shift=AM`);

		const unitCard = staffPage.getByRole('button', { name: /FRIDGE 1/i }).first();
		await expect(unitCard).toBeVisible();
		await unitCard.click();

		const dialog = staffPage.getByRole('dialog');
		await expect(dialog).toBeVisible();
		await expect(dialog).toContainText('FRIDGE 1');
		await expect(dialog).toContainText('Mon AM');

		await dialog.locator('#modal-temp-input').fill('3.4');
		await dialog.locator('#modal-time').fill('08:15');
		await dialog.locator('#modal-initials').fill('ST');
		await expect(dialog).toContainText('In Range');

		await dialog.getByRole('button', { name: /Save Temperature Reading/i }).click();
		await expect(dialog).toBeHidden({ timeout: 15_000 });
		await expect(staffPage.getByRole('status')).toContainText(/Logged FRIDGE 1/i);
		expect(staffPage.url(), 'URL must preserve ?week after form submission').toContain(
			E2E_FRIDGE_WEEK
		);

		await reloadAndAssert(staffPage, async (page) => {
			const reloadedCard = page.getByRole('button', { name: /FRIDGE 1/i }).first();
			await expect(reloadedCard).toContainText('3.4°C');
			await expect(reloadedCard).toContainText('08:15');
			await expect(reloadedCard).toContainText('ST');
		});
	});

	test('FR-03: Out-of-range temp with HACCP corrective action and re-edit produces zero duplicate corrective_actions', async ({
		staffPage
	}) => {
		await gotoHydrated(staffPage, `/fridge?week=${E2E_FRIDGE_WEEK}&tab=checkin&day=Tue&shift=AM`);

		const unitCard = staffPage.getByRole('button', { name: /FRIDGE 1/i }).first();
		await unitCard.click();

		const dialog = staffPage.getByRole('dialog');
		await expect(dialog).toBeVisible();

		// 1. Log initial Critical reading (9.8°C) with mandatory HACCP corrective action
		const initialAction = '[E2E] Door seal ajar; closed tightly and recheck scheduled';
		await dialog.locator('#modal-temp-input').fill('9.8');
		await dialog.locator('#modal-time').fill('08:30');
		await dialog.locator('#modal-initials').fill('ST');
		await expect(dialog).toContainText('Critical Limit Breached');

		const saveBtn = dialog.getByRole('button', { name: /Save Temperature Reading/i });
		await expect(saveBtn).toBeDisabled();

		await dialog.locator('#modal-action-taken').fill(initialAction);
		await dialog.locator('#modal-recheck-temp').fill('4.8');
		await expect(saveBtn).toBeEnabled();
		await saveBtn.click();
		await expect(dialog).toBeHidden({ timeout: 15_000 });

		// Reload #1: verify initial reading & corrective action persisted
		await reloadAndAssert(staffPage, async (page) => {
			await expect(page.getByRole('button', { name: /FRIDGE 1/i }).first()).toContainText('9.8°C');
			await expect(page.getByRole('tab', { name: /Corrective Actions \(1\)/i })).toBeVisible();
		});

		// 2. Re-edit the SAME Tue AM FRIDGE 1 reading to 10.4°C with updated action
		await staffPage
			.getByRole('button', { name: /FRIDGE 1/i })
			.first()
			.click();
		await expect(dialog).toBeVisible();
		const updatedAction =
			'[E2E] Updated: high-risk stock moved to backup fridge and engineer called';
		await dialog.locator('#modal-temp-input').fill('10.4');
		await dialog.locator('#modal-action-taken').fill(updatedAction);
		await dialog.locator('#modal-recheck-temp').fill('4.1');
		await dialog.getByRole('button', { name: /Save Temperature Reading/i }).click();
		await expect(dialog).toBeHidden({ timeout: 15_000 });

		// Reload #2: assert updated temp, updated action, and EXACTLY 1 corrective action (no duplicate!)
		await reloadAndAssert(staffPage, async (page) => {
			await expect(page.getByRole('button', { name: /FRIDGE 1/i }).first()).toContainText('10.4°C');
			const actionsTab = page.getByRole('tab', { name: /Corrective Actions \(1\)/i });
			await expect(actionsTab).toBeVisible();
			await actionsTab.click();
			await expect(page.getByText(updatedAction)).toBeVisible();
			await expect(page.getByText(initialAction)).toHaveCount(0);
		});

		// Direct DB assertion: exactly 1 corrective_actions row for this reading
		const dbCount = await withTestDb(async (sql) => {
			const [row] = await sql<{ count: string }[]>`
				SELECT COUNT(*)::text AS count
				FROM corrective_actions
				WHERE branch_id = ${E2E_BRANCH}
					AND week_commencing = ${E2E_FRIDGE_WEEK}
					AND day_key = 'Tue'
					AND shift = 'AM'
			`;
			return Number(row?.count ?? 0);
		});
		expect(
			dbCount,
			'Re-editing a Caution/Critical reading must update, not duplicate, corrective_actions'
		).toBe(1);
	});

	test('FR-03 error path: Invalid reading displays server error inside the open modal', async ({
		staffPage
	}) => {
		await gotoHydrated(staffPage, `/fridge?week=${E2E_FRIDGE_WEEK}&tab=checkin&day=Thu&shift=AM`);

		await staffPage
			.getByRole('button', { name: /FRIDGE 1/i })
			.first()
			.click();
		const dialog = staffPage.getByRole('dialog');
		await expect(dialog).toBeVisible();

		// 150.0°C is a valid number in HTML input, triggers critical action box, but fails server Zod max 100°C
		await dialog.locator('#modal-temp-input').fill('150.0');
		await dialog.locator('#modal-initials').fill('ST');
		await dialog
			.locator('#modal-action-taken')
			.fill('[E2E] Testing server validation inside modal');
		await dialog.getByRole('button', { name: /Save Temperature Reading/i }).click();

		// Modal must stay open AND render the error visibly inside the dialog
		await expect(dialog).toBeVisible();
		const modalAlert = dialog.locator('[data-testid="log-reading-modal-error"]');
		await expect(modalAlert).toBeVisible({ timeout: 10_000 });
		await expect(modalAlert).toContainText(/between -50°C and 100°C/i);
	});

	test('FR-04 & FR-05: Update cold unit label and submit weekly manager verification persist across reload', async ({
		managerPage
	}) => {
		await gotoHydrated(managerPage, `/fridge?week=${E2E_FRIDGE_WEEK}&tab=checkin&day=Mon&shift=AM`);

		// Capture original FRIDGE 1 name so we restore it cleanly
		const originalName = await withTestDb(async (sql) => {
			const [u] = await sql<{ name: string }[]>`
				SELECT name FROM cold_units
				WHERE branch_id = ${E2E_BRANCH} AND unit_slug = 'fridge-1'
				LIMIT 1
			`;
			return u?.name ?? 'Main Kitchen Prep';
		});
		const updatedName = `${originalName} [E2E]`;

		try {
			// FR-04: Open Tools & Export -> Customise Unit Names
			await managerPage.locator('summary', { hasText: /Tools & Export/i }).click();
			await managerPage.getByRole('button', { name: /Customise Unit Names/i }).click();

			const dialog = managerPage.getByRole('dialog');
			await expect(dialog).toBeVisible();

			const firstUnitNameInput = dialog.locator('#unit-name-0');
			await expect(firstUnitNameInput).toBeVisible();
			await firstUnitNameInput.fill(updatedName);
			await dialog.getByRole('button', { name: /Save Unit Labels/i }).click();
			await expect(dialog).toBeHidden({ timeout: 15_000 });

			await reloadAndAssert(managerPage, async (page) => {
				await expect(page.getByRole('heading', { name: updatedName })).toBeVisible();
			});

			// FR-05: Switch to Weekly Sheet tab and submit weekly verification
			await managerPage.getByRole('tab', { name: /Weekly Sheet/i }).click();
			const verifyNotes = `[E2E] Weekly HACCP audit complete for WC ${E2E_FRIDGE_WEEK}`;
			const probeCheckbox = managerPage.locator('input[name="probeCalibrated"]');
			await probeCheckbox.check();
			await managerPage.locator('#verify-notes').fill(verifyNotes);
			await managerPage
				.getByRole('button', { name: /Sign Off Weekly Sheet|Update Weekly Verification/i })
				.click();
			await expect(managerPage.getByRole('status')).toContainText(
				new RegExp(`Weekly CookSafe verification.*${E2E_FRIDGE_WEEK}`, 'i'),
				{
					timeout: 15_000
				}
			);

			// Reload on sheet tab and assert verification persisted from DB
			await gotoHydrated(managerPage, `/fridge?week=${E2E_FRIDGE_WEEK}&tab=sheet`);
			await reloadAndAssert(managerPage, async (page) => {
				await expect(page.getByText(/Verified by/i).first()).toBeVisible();
				await expect(page.locator('#verify-notes')).toHaveValue(verifyNotes);
				await expect(page.locator('input[name="probeCalibrated"]')).toBeChecked();
			});
		} finally {
			// Restore original unit name
			await withTestDb(async (sql) => {
				await sql`
					UPDATE cold_units
					SET name = ${originalName}
					WHERE branch_id = ${E2E_BRANCH} AND unit_slug = 'fridge-1'
				`;
			});
		}
	});

	test('FR-01 query param sync: ?tab, ?day, and ?shift stay reactive across navigations', async ({
		staffPage
	}) => {
		await gotoHydrated(staffPage, `/fridge?week=${E2E_FRIDGE_WEEK}&tab=checkin&day=Fri&shift=PM`);
		await expect(staffPage.getByRole('tab', { name: /Phone Check-In/i })).toHaveAttribute(
			'aria-selected',
			'true'
		);
		await expect(staffPage.getByText(/Fri\s+PM Progress/i)).toBeVisible();

		// Navigate to a different tab/day/shift via URL and verify state updates reactively
		await gotoHydrated(staffPage, `/fridge?week=${E2E_FRIDGE_WEEK}&tab=sheet&day=Wed&shift=AM`);
		await expect(staffPage.getByRole('tab', { name: /Weekly Sheet/i })).toHaveAttribute(
			'aria-selected',
			'true'
		);

		await gotoHydrated(staffPage, `/fridge?week=${E2E_FRIDGE_WEEK}&tab=actions&day=Mon&shift=AM`);
		await expect(staffPage.getByRole('tab', { name: /Corrective Actions/i })).toHaveAttribute(
			'aria-selected',
			'true'
		);
	});

	test('CK-02 & CK-03: Log standard check and cold-storage check, reload /checks, and verify synced reading on /fridge', async ({
		staffPage
	}) => {
		await gotoHydrated(staffPage, `/checks?date=${E2E_CHECKS_DATE}`);

		// CK-02: Expand and complete standard pass_fail check
		const stdCard = staffPage
			.locator('article')
			.filter({ hasText: E2E_STANDARD_TEMPLATE_TITLE })
			.first();
		await expect(stdCard).toBeVisible();
		await stdCard.locator('button[aria-expanded]').click();
		await dismissTutorialIfOpen(staffPage);

		await stdCard.locator('input[name="notes"]').fill('[E2E] Standard opening check passed');
		await stdCard.getByRole('button', { name: /Complete Task|Log Again/i }).click();
		await expect(staffPage.getByRole('status')).toContainText(/Task logged/i, { timeout: 15_000 });

		// CK-03: Expand and complete cold_storage check (atomic multi-unit temp_readings + check_completions)
		const coldCard = staffPage
			.locator('article')
			.filter({ hasText: E2E_COLD_TEMPLATE_TITLE })
			.first();
		await expect(coldCard).toBeVisible();
		await coldCard.locator('button[aria-expanded]').click();
		await dismissTutorialIfOpen(staffPage);

		const unitInputs = coldCard.locator('input[name^="unit_"]');
		await expect(unitInputs.first()).toBeVisible();
		await unitInputs.nth(0).fill('2.8');
		if ((await unitInputs.count()) > 1) {
			await unitInputs.nth(1).fill('3.2');
		}
		await coldCard.locator('input[name="notes"]').fill('[E2E] AM cold storage round complete');
		await coldCard.getByRole('button', { name: /Save AM Temps/i }).click();
		await expect(staffPage.getByRole('status')).toContainText(/Logged AM temperatures/i, {
			timeout: 15_000
		});

		// Reload /checks and assert BOTH check completions persisted from DB
		await reloadAndAssert(staffPage, async (page) => {
			const reloadedStd = page
				.locator('article')
				.filter({ hasText: E2E_STANDARD_TEMPLATE_TITLE })
				.first();
			await expect(reloadedStd).toContainText('PASS');

			const reloadedCold = page
				.locator('article')
				.filter({ hasText: E2E_COLD_TEMPLATE_TITLE })
				.first();
			await expect(reloadedCold).toContainText('PASS');
		});

		// Navigate to /fridge for Wed (2099-01-07) AM and assert the cold-storage temps persisted there too
		await gotoHydrated(staffPage, `/fridge?week=${E2E_FRIDGE_WEEK}&tab=checkin&day=Wed&shift=AM`);
		await expect(staffPage.getByRole('button', { name: /FRIDGE 1/i }).first()).toContainText(
			'2.8°C'
		);
		await expect(staffPage.getByRole('button', { name: /FRIDGE 2/i }).first()).toContainText(
			'3.2°C'
		);
	});
});
