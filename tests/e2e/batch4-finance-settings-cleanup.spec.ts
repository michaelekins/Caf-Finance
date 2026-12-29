import { expect, reloadAndAssert, test, withTestDb } from './fixtures';
import { gotoHydrated } from './helpers';

const E2E_BRANCH = 'battlefield';
const E2E_TEST_BRANCH_ID = 'e2e-batch4-branch';
const E2E_TEST_BRANCH_NAME = 'E2E Batch4 Branch';
const E2E_STMT_LABEL_1 = 'E2E-Batch4-Stmt-Part1';
const E2E_STMT_LABEL_2 = 'E2E-Batch4-Stmt-Part2';
const E2E_TXN_PREFIX = '[E2E-B4]';
const E2E_JE_REF = 'E2E-B4-JE-001';
const E2E_JE_MEMO = '[E2E-B4] Manual accrual test';
const E2E_HYPOTHETICAL_NAME = '[E2E-B4] Turnaround Lab';
const E2E_MENU_ITEM = '[E2E-B4] Batch4 Cortado';
const E2E_DEBT_CREDITOR = '[E2E-B4] Batch4 Test Loan';
const E2E_BANK_RULE_PATTERN = 'E2E_B4_INFLOW_TEST';
const E2E_RESOURCE_ITEM = '[E2E-B4] Batch4 Espresso Beans';

async function cleanupBatch4Data(): Promise<void> {
	await withTestDb(async (sql) => {
		// Bank transactions & statements
		await sql`DELETE FROM bank_transactions WHERE description LIKE ${`${E2E_TXN_PREFIX}%`}`;
		await sql`DELETE FROM bank_statements WHERE file_name IN (${E2E_STMT_LABEL_1}, ${E2E_STMT_LABEL_2})`;

		// Manual JE
		await sql`DELETE FROM journal_entries WHERE reference = ${E2E_JE_REF} OR memo = ${E2E_JE_MEMO}`;

		// Hypothetical scenario
		await sql`DELETE FROM forecast_scenarios WHERE name = ${E2E_HYPOTHETICAL_NAME}`;

		// Menu & Debt
		await sql`DELETE FROM menu_items WHERE item = ${E2E_MENU_ITEM}`;
		await sql`DELETE FROM company_debts WHERE creditor = ${E2E_DEBT_CREDITOR}`;

		// Settings bank rule
		await sql`DELETE FROM bank_classification_rules WHERE match_pattern = ${E2E_BANK_RULE_PATTERN}`;

		// Resources stock item
		await sql`DELETE FROM inventory_items WHERE branch_id = ${E2E_BRANCH} AND name = ${E2E_RESOURCE_ITEM}`;

		// Test branch (if left over from a failed run)
		await sql`DELETE FROM andon_resolutions WHERE branch_id = ${E2E_TEST_BRANCH_ID}`;
		await sql`DELETE FROM till_devices WHERE branch_id = ${E2E_TEST_BRANCH_ID}`;
		await sql`DELETE FROM inventory_items WHERE branch_id = ${E2E_TEST_BRANCH_ID}`;
		await sql`DELETE FROM check_templates WHERE branch_id = ${E2E_TEST_BRANCH_ID}`;
		await sql`DELETE FROM shift_patterns WHERE branch_id = ${E2E_TEST_BRANCH_ID}`;
		await sql`DELETE FROM business_commitments WHERE branch_id = ${E2E_TEST_BRANCH_ID}`;
		await sql`DELETE FROM branches WHERE id = ${E2E_TEST_BRANCH_ID}`;
	});
}

test.describe('Batch 4: Finance Persistence, Remaining P0s & Smoke Checks', () => {
	test.beforeAll(async () => {
		await cleanupBatch4Data();
	});

	test.afterAll(async () => {
		await cleanupBatch4Data();
	});

	test('Bank CSV import deduplicates overlapping re-imports with shifted row indices and records bank_statements metadata', async ({
		adminPage
	}) => {
		await gotoHydrated(adminPage, '/finance/audit');

		const csvBatch1 = [
			'Date,Description,Value,Balance',
			`2099-03-02,${E2E_TXN_PREFIX} Card Takings Day 1,500.00,1500.00`,
			`2099-03-03,${E2E_TXN_PREFIX} Milk Delivery,-120.00,1380.00`
		].join('\n');

		await adminPage.locator('input[name="stmtLabel"]').fill(E2E_STMT_LABEL_1);
		await adminPage.locator('textarea[name="csvText"]').fill(csvBatch1);
		await adminPage.getByRole('button', { name: /Import 2 Transactions/i }).click();

		await expect(adminPage.getByText(/2 new transactions inserted/i)).toBeVisible({
			timeout: 15_000
		});

		// Reload and verify bank_statements metadata row is visible in the Audit table
		await reloadAndAssert(adminPage, async (p) => {
			await expect(p.getByText(E2E_STMT_LABEL_1)).toBeVisible();
		});

		// Re-import an OVERLAPPING CSV where a new row is PREPENDED so the 2 existing rows shift indices (1->2, 2->3)
		const csvBatch2Overlap = [
			'Date,Description,Value,Balance',
			`2099-03-01,${E2E_TXN_PREFIX} Earlier Deposit,200.00,1000.00`,
			`2099-03-02,${E2E_TXN_PREFIX} Card Takings Day 1,500.00,1500.00`,
			`2099-03-03,${E2E_TXN_PREFIX} Milk Delivery,-120.00,1380.00`
		].join('\n');

		await adminPage.locator('input[name="stmtLabel"]').fill(E2E_STMT_LABEL_2);
		await adminPage.locator('textarea[name="csvText"]').fill(csvBatch2Overlap);
		await adminPage.getByRole('button', { name: /Import 3 Transactions/i }).click();

		await expect(
			adminPage.getByText(/1 new transactions inserted, 2 existing duplicates skipped/i)
		).toBeVisible({ timeout: 15_000 });

		// Verify exact count in DB (3 total, zero duplicates) and statement linkage
		const dbCheck = await withTestDb(async (sql) => {
			const txns = await sql<{ description: string; statement_id: string | null }[]>`
				SELECT description, statement_id
				FROM bank_transactions
				WHERE description LIKE ${`${E2E_TXN_PREFIX}%`}
				ORDER BY txn_date ASC
			`;
			const stmts = await sql<{ file_name: string; txn_count: number }[]>`
				SELECT file_name, txn_count
				FROM bank_statements
				WHERE file_name IN (${E2E_STMT_LABEL_1}, ${E2E_STMT_LABEL_2})
				ORDER BY file_name ASC
			`;
			return { txns, stmts };
		});

		expect(dbCheck.txns).toHaveLength(3);
		expect(dbCheck.txns.every((t) => Boolean(t.statement_id))).toBe(true);
		expect(dbCheck.stmts).toHaveLength(2);
	});

	test('Finance writes: post balanced manual JE -> reload, save & restore Hypothetical scenario -> reload, Menu & Debt CRUD -> reload', async ({
		adminPage
	}) => {
		// 1. Balanced Manual Journal Entry
		await gotoHydrated(adminPage, '/finance/bookkeeping');
		await adminPage.getByRole('button', { name: /Manual Entry/i }).click();

		const manualForm = adminPage.locator('form[action="?/postManualJe"]');
		await manualForm.locator('input[name="entryDate"]').fill('2099-03-15');
		await manualForm.locator('input[name="reference"]').fill(E2E_JE_REF);
		await manualForm.locator('input[name="memo"]').fill(E2E_JE_MEMO);

		const draftRows = manualForm.locator('tbody tr');
		await draftRows.nth(0).locator('select').selectOption({ index: 0 });
		await draftRows.nth(0).locator('input[type="number"]').nth(0).fill('123.45');
		await draftRows.nth(1).locator('select').selectOption({ index: 1 });
		await draftRows.nth(1).locator('input[type="number"]').nth(1).fill('123.45');

		const postBtn = manualForm.getByRole('button', { name: /Post Balanced Journal Entry/i });
		await expect(postBtn).toBeEnabled();
		await postBtn.click();

		await expect(adminPage.getByText(/Posted balanced manual journal/i)).toBeVisible({
			timeout: 15_000
		});

		await reloadAndAssert(adminPage, async (p) => {
			await p.getByRole('button', { name: /Trial Balance/i }).click();
			await expect(p.getByText(/Trial Balance Closing Totals/i)).toBeVisible();
			await p.getByRole('button', { name: /Journal & T-Accounts/i }).click();
			await expect(p.getByText(E2E_JE_REF)).toBeVisible();
		});

		// 2. Hypothetical Scenario Save & Restore
		await gotoHydrated(adminPage, '/finance/hypothetical');
		const hypForm = adminPage.locator('form[action="?/saveHypothetical"]');
		await hypForm.locator('input[name="name"]').fill(E2E_HYPOTHETICAL_NAME);

		const rentInput = adminPage
			.locator('label', { hasText: 'Quarterly Rent (£)' })
			.locator('input');
		await rentInput.fill('4750');
		await hypForm.getByRole('button', { name: /^Save$/i }).click();

		await expect(
			adminPage.getByText(`Saved hypothetical scenario "${E2E_HYPOTHETICAL_NAME}"`)
		).toBeVisible({
			timeout: 15_000
		});

		await reloadAndAssert(adminPage, async (p) => {
			const savedPill = p.getByRole('button', { name: E2E_HYPOTHETICAL_NAME, exact: true });
			await expect(savedPill).toBeVisible();
			const reloadedRent = p.locator('label', { hasText: 'Quarterly Rent (£)' }).locator('input');
			// Default preset initializes a different quarterly rent; clicking savedPill restores 4750
			await expect(reloadedRent).not.toHaveValue('4750');
			await savedPill.click();
			await expect(reloadedRent).toHaveValue('4750');
		});

		// 3. Menu Item CRUD
		await gotoHydrated(adminPage, '/finance/menu');
		await adminPage.getByRole('button', { name: /Add Menu Item/i }).click();
		const menuForm = adminPage.locator('form[action="?/upsertItem"]');
		await menuForm.locator('input[name="category"]').fill('Coffee');
		await menuForm.locator('input[name="item"]').fill(E2E_MENU_ITEM);
		await menuForm.locator('input[name="menuPriceIncVat"]').fill('3.80');
		await menuForm.locator('input[name="estIngredientCost"]').fill('0.75');
		await menuForm.getByRole('button', { name: /Save/i }).click();

		await expect(adminPage.getByText(E2E_MENU_ITEM, { exact: true })).toBeVisible({
			timeout: 15_000
		});

		await reloadAndAssert(adminPage, async (p) => {
			await expect(p.getByText(E2E_MENU_ITEM, { exact: true })).toBeVisible();
		});

		const menuRow = adminPage.locator('tr', { hasText: E2E_MENU_ITEM });
		await Promise.all([
			adminPage.waitForResponse((res) => res.url().includes('?/deleteItem') && res.status() < 400),
			menuRow.locator('form[action="?/deleteItem"] button[type="submit"]').click()
		]);
		await reloadAndAssert(adminPage, async (p) => {
			await expect(p.getByText(E2E_MENU_ITEM, { exact: true })).toHaveCount(0);
		});

		// 4. Debt Creditor CRUD
		await gotoHydrated(adminPage, '/finance/debt');
		await adminPage.getByRole('button', { name: /Add Creditor/i }).click();
		const debtForm = adminPage.locator('form[action="?/upsertDebt"]');
		await debtForm.locator('input[name="creditor"]').fill(E2E_DEBT_CREDITOR);
		await debtForm.locator('input[name="category"]').fill('Equipment');
		await debtForm.locator('input[name="status"]').fill('Active');
		await debtForm.locator('input[name="balance"]').fill('2500');
		await debtForm.locator('input[name="monthlyPayment"]').fill('250');
		await debtForm.locator('input[name="apr"]').fill('6.5');
		await debtForm.getByRole('button', { name: /Save Creditor/i }).click();

		await expect(adminPage.getByText(E2E_DEBT_CREDITOR, { exact: true })).toBeVisible({
			timeout: 15_000
		});

		await reloadAndAssert(adminPage, async (p) => {
			await expect(p.getByText(E2E_DEBT_CREDITOR, { exact: true })).toBeVisible();
		});

		const debtRow = adminPage.locator('tr', { hasText: E2E_DEBT_CREDITOR });
		await Promise.all([
			adminPage.waitForResponse((res) => res.url().includes('?/deleteDebt') && res.status() < 400),
			debtRow.locator('form[action="?/deleteDebt"] button[type="submit"]').click()
		]);
		await reloadAndAssert(adminPage, async (p) => {
			await expect(p.getByText(E2E_DEBT_CREDITOR, { exact: true })).toHaveCount(0);
		});
	});

	test('Settings: creating an inflow bank classification rule persists Operating Revenue (not Operating Expense)', async ({
		adminPage
	}) => {
		await gotoHydrated(adminPage, '/settings?tab=finance');

		const ruleForm = adminPage.locator('form[action="?/createBankRule"]');
		await ruleForm.locator('#rule-pattern').fill(E2E_BANK_RULE_PATTERN);
		await ruleForm.locator('#rule-dir').selectOption('inflow');
		await expect(ruleForm.locator('#rule-flow')).toHaveValue('Operating Revenue');
		await ruleForm.locator('#rule-cat').fill('Card Takings');
		await ruleForm.locator('#rule-sup').fill('E2E SumUp');
		await ruleForm.getByRole('button', { name: /Add Rule/i }).click();

		await expect(
			adminPage.getByText(`Added bank import rule "${E2E_BANK_RULE_PATTERN}"`)
		).toBeVisible({ timeout: 15_000 });

		await reloadAndAssert(adminPage, async (p) => {
			await p.getByRole('tab', { name: /Suppliers & Finance Rules/i }).click();
			const row = p.locator('tr', { hasText: E2E_BANK_RULE_PATTERN }).first();
			await expect(row).toBeVisible();
			await expect(row).toContainText('Money In');
			await expect(row).toContainText('Operating Revenue');
			await expect(row).not.toContainText('Operating Expense');
		});

		const dbRule = await withTestDb(async (sql) => {
			const [row] = await sql<{ direction: string; flow_type: string }[]>`
				SELECT direction, flow_type
				FROM bank_classification_rules
				WHERE match_pattern = ${E2E_BANK_RULE_PATTERN}
				LIMIT 1
			`;
			return row;
		});
		expect(dbRule?.direction).toBe('inflow');
		expect(dbRule?.flow_type).toBe('Operating Revenue');
		expect(dbRule?.flow_type).not.toBe('Operating Expense');
	});

	test('Resources: add item & update stock count shows feedback banner and persists across reload', async ({
		adminPage
	}) => {
		await gotoHydrated(adminPage, '/resources');

		const addForm = adminPage.locator('form[action="?/addInventoryItem"]');
		await addForm.locator('input[name="name"]').fill(E2E_RESOURCE_ITEM);
		await addForm.locator('input[name="category"]').fill('Coffee');
		await addForm.locator('input[name="parLevel"]').fill('20');
		await addForm.locator('input[name="reorderPoint"]').fill('8');
		await addForm.getByRole('button', { name: /\+ Add Stock Item/i }).click();

		await expect(
			adminPage.getByRole('status').filter({ hasText: `Added stock item "${E2E_RESOURCE_ITEM}"` })
		).toBeVisible({ timeout: 15_000 });

		const itemRow = adminPage.locator('tr', { hasText: E2E_RESOURCE_ITEM });
		await expect(itemRow).toBeVisible();

		await itemRow.locator('input[name="currentQty"]').fill('17.5');
		await itemRow.getByRole('button', { name: /^Save$/i }).click();

		await expect(
			adminPage.getByRole('status').filter({ hasText: /Stock count updated to 17\.5/i })
		).toBeVisible({ timeout: 15_000 });

		await reloadAndAssert(adminPage, async (p) => {
			const reloadedRow = p.locator('tr', { hasText: E2E_RESOURCE_ITEM });
			await expect(reloadedRow).toBeVisible();
			await expect(reloadedRow).toContainText('17.5');
		});
	});

	test('Branches: create branch, attach newer branch-scoped records, and force-delete cleanly without FK errors', async ({
		adminPage
	}) => {
		await gotoHydrated(adminPage, '/branches');

		await adminPage.getByRole('button', { name: /Add Branch/i }).click();
		const createForm = adminPage.locator('form[action="?/createBranch"]');
		await createForm.locator('#create-branch-name').fill(E2E_TEST_BRANCH_NAME);
		await createForm.locator('#create-branch-slug').fill(E2E_TEST_BRANCH_ID);
		await createForm.locator('#create-company-name').fill('Spill The Beans E2E Ltd');
		await createForm.locator('#create-location').fill('Glasgow E2E');
		await createForm.getByRole('button', { name: /Create Branch/i }).click();

		await expect(adminPage.getByText(E2E_TEST_BRANCH_NAME).first()).toBeVisible({
			timeout: 15_000
		});

		// Attach operational records across newer branch-scoped tables
		await withTestDb(async (sql) => {
			await sql`
				INSERT INTO till_devices (branch_id, name, token_prefix, token_hash, active)
				VALUES (${E2E_TEST_BRANCH_ID}, 'E2E Till 1', 'stb_e2e', ${`e2e_hash_${Date.now()}`}, true)
			`;
			await sql`
				INSERT INTO inventory_items (branch_id, name, category)
				VALUES (${E2E_TEST_BRANCH_ID}, 'E2E Branch Milk', 'Dairy')
			`;
			await sql`
				INSERT INTO check_templates (branch_id, title, category)
				VALUES (${E2E_TEST_BRANCH_ID}, 'E2E Branch Opening Check', 'Operations')
			`;
			await sql`
				INSERT INTO shift_patterns (branch_id, code, name)
				VALUES (${E2E_TEST_BRANCH_ID}, 'E2E_AM', 'E2E Morning Shift')
			`;
			await sql`
				INSERT INTO andon_resolutions (signal_id, branch_id, period_key, status, severity_at_log, action_taken, logged_by_name)
				VALUES ('e2e_sig', ${E2E_TEST_BRANCH_ID}, '2099-03', 'acknowledged', 'warning', 'E2E test note', 'E2E Admin')
			`;
			await sql`
				INSERT INTO business_commitments (branch_id, category, title, counterparty, monthly_cost_gbp)
				VALUES (${E2E_TEST_BRANCH_ID}, 'lease', 'E2E Lease', 'E2E Landlord', '1000.00')
			`;
		});

		await reloadAndAssert(adminPage, async (p) => {
			await expect(p.getByText(E2E_TEST_BRANCH_NAME).first()).toBeVisible();
		});

		// Open Delete modal for the test branch
		const branchCard = adminPage.locator('article', { hasText: E2E_TEST_BRANCH_NAME });
		await branchCard.getByRole('button', { name: /Delete/i }).click();

		const deleteForm = adminPage.locator('form[action="?/deleteBranch"]');
		await expect(deleteForm).toBeVisible();
		const forceCheckbox = deleteForm.locator('input[name="force"]');
		await expect(forceCheckbox).toBeVisible();
		await forceCheckbox.check();
		await deleteForm.getByRole('button', { name: /Delete Branch/i }).click();

		await expect(adminPage.getByText(/Deleted branch/i)).toBeVisible({ timeout: 15_000 });

		await reloadAndAssert(adminPage, async (p) => {
			await expect(p.locator('article', { hasText: E2E_TEST_BRANCH_NAME })).toHaveCount(0);
		});

		// Verify zero orphaned rows remain in DB
		const remaining = await withTestDb(async (sql) => {
			const [b] = await sql<
				{ count: number }[]
			>`SELECT count(*)::int AS count FROM branches WHERE id = ${E2E_TEST_BRANCH_ID}`;
			const [a] = await sql<
				{ count: number }[]
			>`SELECT count(*)::int AS count FROM andon_resolutions WHERE branch_id = ${E2E_TEST_BRANCH_ID}`;
			const [t] = await sql<
				{ count: number }[]
			>`SELECT count(*)::int AS count FROM till_devices WHERE branch_id = ${E2E_TEST_BRANCH_ID}`;
			const [i] = await sql<
				{ count: number }[]
			>`SELECT count(*)::int AS count FROM inventory_items WHERE branch_id = ${E2E_TEST_BRANCH_ID}`;
			return (b?.count ?? 0) + (a?.count ?? 0) + (t?.count ?? 0) + (i?.count ?? 0);
		});
		expect(remaining).toBe(0);
	});

	test('Smoke check: print routes and key /api/export/[resource] endpoints return 200', async ({
		adminPage
	}) => {
		const printPaths = ['/fridge/print', '/checks/print'];

		// Include an actual PO print route if any PO exists in DB
		const existingPoId = await withTestDb(async (sql) => {
			const [row] = await sql<{ id: string }[]>`SELECT id FROM purchase_orders LIMIT 1`;
			return row?.id ?? null;
		});
		if (existingPoId) {
			printPaths.push(`/orders/${existingPoId}/print`);
		}

		for (const path of printPaths) {
			const res = await adminPage.request.get(path);
			expect(res.status(), `Expected 200 for ${path}`).toBe(200);
		}

		const exportResources = [
			'fridge-readings',
			'checks',
			'menu',
			'debt',
			'ledger',
			'trial-balance',
			'journal',
			'verification',
			'audit-logs',
			'team'
		];

		for (const resource of exportResources) {
			const res = await adminPage.request.get(`/api/export/${resource}?format=csv`);
			expect(res.status(), `Expected 200 for /api/export/${resource}`).toBe(200);
			const contentDisposition = res.headers()['content-disposition'] ?? '';
			expect(contentDisposition).toContain('attachment');
		}
	});
});
