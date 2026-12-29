import { expect, test } from './fixtures';

test.describe('Day-One Migrated Legacy Financial & Operational Data Verification', () => {
	test('/finance/pnl renders migrated TTM (Nov 2025–Oct 2026) Money In & Out KPIs and monthly matrix', async ({
		adminPage
	}) => {
		await adminPage.goto('/finance/pnl');
		await expect(adminPage.getByRole('button', { name: /^12M Full$/i })).toBeVisible();
		await expect(
			adminPage.getByText(/Last 12 Full Months \(Nov 25 – Oct 26\)/i).first()
		).toBeVisible();
		await expect(adminPage.getByText('Trading Money In', { exact: true })).toBeVisible();
		await expect(adminPage.locator('table').first()).toBeVisible();
		await expect(adminPage.locator('tbody tr').first()).toBeVisible();
	});

	test('/finance/wdb renders 61+ migrated WDB weeks and hourly sales heatmap', async ({
		adminPage
	}) => {
		await adminPage.goto('/finance/wdb', { waitUntil: 'networkidle' });
		await expect(
			adminPage.locator('option', { hasText: /All Branches \(6[1-9] wks\)/ })
		).toBeAttached();
		await expect(adminPage.getByText(/Heatmap|Hourly/i).first()).toBeVisible();
	});

	test('/finance/menu renders all 64 migrated menu items', async ({ adminPage }) => {
		await adminPage.goto('/finance/menu', { waitUntil: 'networkidle' });
		await expect(adminPage.getByText('Menu Items Priced')).toBeVisible();
		await expect(adminPage.getByText('64 / 64')).toBeVisible();
	});

	test('/finance/debt renders 7 migrated creditors and 60-month payoff simulator', async ({
		adminPage
	}) => {
		await adminPage.goto('/finance/debt', { waitUntil: 'networkidle' });
		await expect(adminPage.getByText('Total Company Debt')).toBeVisible();
		await expect(adminPage.getByText(/7 creditors/i)).toBeVisible();
		await expect(adminPage.getByRole('button', { name: /Highest Interest/i })).toBeVisible();
	});

	test('/finance/payroll renders 27 payroll runs and 10 holiday balances (£8,608.44)', async ({
		adminPage
	}) => {
		await adminPage.goto('/finance/payroll', { waitUntil: 'networkidle' });
		await expect(adminPage.getByText(/All Tax Years \(27 runs\)/i)).toBeAttached();
		await expect(adminPage.getByText('£8,608.44').first()).toBeVisible();
	});

	test('/finance/ledger renders 1,612 migrated RBS bank transactions with working search filter', async ({
		adminPage
	}) => {
		await adminPage.goto('/finance/ledger', { waitUntil: 'networkidle' });
		await expect(adminPage.getByText('Matching Transactions')).toBeVisible();
		await expect(adminPage.getByText('1,612', { exact: true }).first()).toBeVisible();

		// Apply a live search filter and confirm server-side filtering narrows results
		await adminPage.locator('input[name="q"]').fill('RBS');
		await adminPage.getByRole('button', { name: 'Apply' }).click();
		await expect(adminPage).toHaveURL(/q=RBS/);
		await expect(adminPage.getByText('1,612', { exact: true })).toHaveCount(0);
	});

	test('/finance/bookkeeping renders 12-point verification matrix (CHK-01..CHK-12) and balanced Trial Balance across GL accounts', async ({
		adminPage
	}) => {
		await adminPage.goto('/finance/bookkeeping', { waitUntil: 'networkidle' });
		await expect(adminPage.getByText('BALANCED', { exact: true })).toBeVisible();
		await expect(adminPage.getByText(/\d+\s+UK FRS 105 GL accounts active/i)).toBeVisible();
		await expect(adminPage.getByText('CHK-01', { exact: true })).toBeVisible();
		await expect(adminPage.getByText('CHK-12', { exact: true })).toBeVisible();

		// Switch to Trial Balance sub-tab and confirm DR === CR table renders
		await adminPage.getByRole('button', { name: /^Trial Balance$/i }).click();
		await expect(adminPage.locator('table').first()).toBeVisible();
	});

	test('/finance/audit renders 14 RBS statements, closing £8,507.62, and 5 excluded files', async ({
		adminPage
	}) => {
		await adminPage.goto('/finance/audit', { waitUntil: 'networkidle' });
		await expect(adminPage.getByText('14 Statements', { exact: true })).toBeVisible();
		await expect(adminPage.getByText('100% Penny Exact')).toBeVisible();
		await expect(adminPage.getByText('£8,507.62').first()).toBeVisible();
		await expect(adminPage.getByText('5 Files', { exact: true })).toBeVisible();
	});
});
