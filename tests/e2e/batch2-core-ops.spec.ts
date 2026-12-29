import { createHash } from 'node:crypto';
import { expect, reloadAndAssert, test, withTestDb } from './fixtures';
import { gotoHydrated } from './helpers';

const E2E_BRANCH = 'battlefield';
// Isolated future Sundays so Batch 2 never collides with Batch 1 (2099-01) or seeded data
const E2E_WDB_WEEK = '2099-02-15'; // Mon 2099-02-09 .. Sun 2099-02-15
const E2E_TILL_WED_DATE = '2099-02-11'; // Wed of E2E_WDB_WEEK
const E2E_TILL_THU_DATE = '2099-02-12'; // Thu of E2E_WDB_WEEK
const E2E_TILL_FRI_DATE = '2099-02-13'; // Fri of E2E_WDB_WEEK
const E2E_PROC_INVOICE_DATE = '2099-02-18'; // Wed of WE 2099-02-22
const E2E_PROC_WEEK = '2099-02-22'; // Mon 2099-02-16 .. Sun 2099-02-22

const E2E_TILL_TOKEN = 'stb_till_e2e_batch2_core_ops_token_20990215';
const E2E_TILL_NAME = '[E2E] Batch2 Test Till';
const E2E_INV_NUMBER = 'E2E-B2-INV-001';
const E2E_INV_ITEM_NAME = '[E2E] Batch2 Oat Barista Milk';
const E2E_SUPPLIER_NAME = '[E2E] Batch2 Dairy Supplier';

async function cleanupBatch2Data(): Promise<void> {
	await withTestDb(async (sql) => {
		// Clean up procurement test data
		await sql`
			DELETE FROM stock_movements
			WHERE branch_id = ${E2E_BRANCH}
				AND (notes LIKE ${`%${E2E_INV_NUMBER}%`} OR inventory_item_id IN (
					SELECT id FROM inventory_items WHERE branch_id = ${E2E_BRANCH} AND name = ${E2E_INV_ITEM_NAME}
				))
		`;
		await sql`
			DELETE FROM price_observations
			WHERE entity_name = ${E2E_SUPPLIER_NAME} OR item_label = ${E2E_INV_ITEM_NAME}
		`;
		await sql`
			DELETE FROM inventory_price_history
			WHERE branch_id = ${E2E_BRANCH}
				AND item_id IN (SELECT id FROM inventory_items WHERE branch_id = ${E2E_BRANCH} AND name = ${E2E_INV_ITEM_NAME})
		`;
		await sql`
			DELETE FROM supplier_invoice_lines
			WHERE invoice_id IN (
				SELECT id FROM supplier_invoices WHERE branch_id = ${E2E_BRANCH} AND invoice_number = ${E2E_INV_NUMBER}
			)
		`;
		await sql`
			DELETE FROM supplier_invoices
			WHERE branch_id = ${E2E_BRANCH} AND invoice_number = ${E2E_INV_NUMBER}
		`;
		await sql`
			DELETE FROM supplier_sku_aliases
			WHERE supplier_id IN (SELECT id FROM org_suppliers WHERE name = ${E2E_SUPPLIER_NAME})
		`;
		await sql`
			DELETE FROM supplier_products
			WHERE supplier_id IN (SELECT id FROM org_suppliers WHERE name = ${E2E_SUPPLIER_NAME})
		`;
		await sql`
			DELETE FROM supplier_aliases
			WHERE supplier_id IN (SELECT id FROM org_suppliers WHERE name = ${E2E_SUPPLIER_NAME})
				OR alias_name LIKE '[E2E]%'
		`;
		await sql`
			DELETE FROM inventory_items
			WHERE branch_id = ${E2E_BRANCH} AND name = ${E2E_INV_ITEM_NAME}
		`;
		await sql`
			DELETE FROM org_suppliers
			WHERE name = ${E2E_SUPPLIER_NAME}
		`;

		// Clean up WDB & Rota test weeks
		const weekIds = await sql<{ id: string }[]>`
			SELECT id FROM wdb_weeks
			WHERE branch_id = ${E2E_BRANCH}
				AND week_ending IN (${E2E_WDB_WEEK}, ${E2E_PROC_WEEK})
		`;
		for (const w of weekIds) {
			await sql`DELETE FROM wdb_petty_cash WHERE wdb_week_id = ${w.id}`;
			await sql`DELETE FROM wdb_wastage WHERE wdb_week_id = ${w.id}`;
			await sql`DELETE FROM wdb_refunds WHERE wdb_week_id = ${w.id}`;
			await sql`DELETE FROM wdb_goods_received WHERE wdb_week_id = ${w.id}`;
			await sql`DELETE FROM rota_entries WHERE wdb_week_id = ${w.id}`;
			await sql`DELETE FROM wdb_weeks WHERE id = ${w.id}`;
		}

		// Clean up Till device
		await sql`DELETE FROM till_devices WHERE name = ${E2E_TILL_NAME}`;
	});
}

test.describe('Batch 2: Core Ops Data-Loss Fixes (WDB, Procurement & Rota)', () => {
	test.beforeAll(async () => {
		await cleanupBatch2Data();
	});

	test.afterAll(async () => {
		await cleanupBatch2Data();
	});

	test('WDB: Daily close figures + Completed By survive Quick Petty Cash without tab jump, atomic petty cash update preserves UUID, and reload persists', async ({
		managerPage
	}) => {
		// Open /wdb WITHOUT ?tab= in URL so we prove clicking Close Day updates URL and never jumps back to summary
		await gotoHydrated(managerPage, `/wdb?week=${E2E_WDB_WEEK}`);

		// Switch to Close Day tab via button click
		await managerPage.getByRole('button', { name: 'Close Day', exact: true }).click();
		await expect(managerPage.locator('#close-sales-vat')).toBeVisible();
		expect(managerPage.url()).toContain('tab=close');

		// Edit Completed By in hero header
		const completedByName = 'E2E Batch2 Manager';
		await managerPage.locator('#wdb-completed-by').fill(completedByName);

		// Enter unsaved daily close figures for Monday (default day on empty week)
		await managerPage.locator('#close-sales-vat').fill('480.00');
		await managerPage.locator('#close-sales-nonvat').fill('120.00');
		await managerPage.locator('#close-card').fill('400.00');
		await managerPage.locator('#close-cash-banked').fill('185.00');

		// Submit Quick Petty Cash BEFORE saving daily figures!
		const initialPcDesc = '[E2E] Emergency Oat Milk';
		await managerPage.locator('#close-pc-desc').fill(initialPcDesc);
		const pcCostInput = managerPage.locator('form[action^="?/addPettyCash"] input[name="cost"]');
		await pcCostInput.fill('15.00');
		await managerPage
			.locator('form[action^="?/addPettyCash"]')
			.getByRole('button', { name: /Add/i })
			.click();

		// Assert: stayed on Close Day tab (did NOT jump to summary!)
		await expect(managerPage.locator('#close-sales-vat')).toBeVisible({ timeout: 15_000 });
		expect(managerPage.url()).toContain('tab=close');

		// Assert: petty cash receipt appeared AND unsaved daily figures & Completed By were NOT wiped!
		await expect(managerPage.getByText(initialPcDesc, { exact: true })).toBeVisible();
		await expect(managerPage.locator('#close-sales-vat')).toHaveValue('480');
		await expect(managerPage.locator('#close-sales-nonvat')).toHaveValue('120');
		await expect(managerPage.locator('#close-card')).toHaveValue('400');
		await expect(managerPage.locator('#close-cash-banked')).toHaveValue('185');
		await expect(managerPage.locator('#wdb-completed-by')).toHaveValue(completedByName);

		// Capture petty cash row UUID before in-place update
		const originalPcId = await withTestDb(async (sql) => {
			const [row] = await sql<{ id: string }[]>`
				SELECT id FROM wdb_petty_cash
				WHERE branch_id = ${E2E_BRANCH}
					AND week_ending = ${E2E_WDB_WEEK}
					AND description = ${initialPcDesc}
				LIMIT 1
			`;
			return row?.id ?? null;
		});
		expect(originalPcId).toBeTruthy();

		// Now save the daily close figures
		await managerPage.getByRole('button', { name: /Save Mon Till & Cash/i }).click();
		await expect(managerPage.getByText(/Saved WBD sales/i)).toBeVisible({ timeout: 15_000 });

		// Reload and assert daily figures, Completed By, and petty cash persisted
		await reloadAndAssert(managerPage, async (page) => {
			await expect(page.locator('#close-sales-vat')).toHaveValue('480');
			await expect(page.locator('#close-sales-nonvat')).toHaveValue('120');
			await expect(page.locator('#close-card')).toHaveValue('400');
			await expect(page.locator('#close-cash-banked')).toHaveValue('185');
			await expect(page.locator('#wdb-completed-by')).toHaveValue(completedByName);
			await expect(page.getByText(initialPcDesc, { exact: true })).toBeVisible();
		});

		// Navigate to Full Weekly Sheet -> Petty Cash and update the receipt in-place
		await managerPage.getByRole('button', { name: 'Full Weekly Sheet', exact: true }).click();
		await managerPage.getByRole('button', { name: 'Petty Cash', exact: true }).click();
		await expect(managerPage.getByText(initialPcDesc, { exact: true })).toBeVisible();

		await managerPage
			.getByRole('button', { name: /Edit receipt/i })
			.first()
			.click();
		const updatedPcDesc = '[E2E] Emergency Oat Milk (Updated)';
		const editForm = managerPage.locator('form[action^="?/updatePettyCash"]').first();
		await editForm.locator('input[name="description"]').fill(updatedPcDesc);
		await editForm.locator('input[name="cost"]').fill('18.50');
		await editForm.getByRole('button', { name: /Save/i }).click();
		await expect(managerPage.getByText(/Updated petty cash receipt/i)).toBeVisible({
			timeout: 15_000
		});

		// Reload and assert updated petty cash persisted AND kept the exact same UUID
		await reloadAndAssert(managerPage, async (page) => {
			await expect(page.getByText(updatedPcDesc, { exact: true })).toBeVisible();
			await expect(page.getByText('£18.50').first()).toBeVisible();
		});

		const updatedPcRow = await withTestDb(async (sql) => {
			const rows = await sql<{ id: string; description: string; cost: string }[]>`
				SELECT id, description, cost::text AS cost
				FROM wdb_petty_cash
				WHERE branch_id = ${E2E_BRANCH} AND week_ending = ${E2E_WDB_WEEK}
			`;
			return rows;
		});
		expect(updatedPcRow).toHaveLength(1);
		expect(updatedPcRow[0]?.id).toBe(originalPcId);
		expect(updatedPcRow[0]?.description).toBe(updatedPcDesc);
	});

	test('WDB Till Sync: POST /api/integrations/till/z-report persists day figures and handles concurrent day pushes safely', async ({
		managerPage,
		request
	}) => {
		// Seed a till device token bound to battlefield
		const tokenHash = createHash('sha256').update(E2E_TILL_TOKEN).digest('hex');
		await withTestDb(async (sql) => {
			await sql`
				INSERT INTO till_devices (branch_id, name, token_prefix, token_hash, active)
				VALUES (${E2E_BRANCH}, ${E2E_TILL_NAME}, ${E2E_TILL_TOKEN.slice(0, 15)}, ${tokenHash}, true)
			`;
		});

		// Push Wednesday Z-report
		const wedRes = await request.post('/api/integrations/till/z-report', {
			headers: { Authorization: `Bearer ${E2E_TILL_TOKEN}` },
			data: {
				date: E2E_TILL_WED_DATE,
				branchHint: E2E_BRANCH,
				salesVat: 612.4,
				salesNonVat: 88.6,
				cardTakings: 520.0
			}
		});
		expect(wedRes.status()).toBe(200);
		const wedJson = await wedRes.json();
		expect(wedJson.ok).toBe(true);
		expect(wedJson.dayKey).toBe('Wed');

		// Push Thursday and Friday concurrently to verify FOR UPDATE row locking prevents lost updates
		const [thuRes, friRes] = await Promise.all([
			request.post('/api/integrations/till/z-report', {
				headers: { Authorization: `Bearer ${E2E_TILL_TOKEN}` },
				data: {
					date: E2E_TILL_THU_DATE,
					branchHint: E2E_BRANCH,
					salesVat: 333.0,
					salesNonVat: 44.0,
					cardTakings: 250.0
				}
			}),
			request.post('/api/integrations/till/z-report', {
				headers: { Authorization: `Bearer ${E2E_TILL_TOKEN}` },
				data: {
					date: E2E_TILL_FRI_DATE,
					branchHint: E2E_BRANCH,
					salesVat: 777.0,
					salesNonVat: 55.0,
					cardTakings: 600.0
				}
			})
		]);
		expect(thuRes.status()).toBe(200);
		expect(friRes.status()).toBe(200);

		// Open /wdb on Close Day tab and assert Wed, Thu, Fri all persisted
		await gotoHydrated(managerPage, `/wdb?week=${E2E_WDB_WEEK}&tab=close`);
		await managerPage.getByRole('button', { name: /Wed/i }).click();
		await expect(managerPage.locator('#close-sales-vat')).toHaveValue('612.4');
		await expect(managerPage.locator('#close-sales-nonvat')).toHaveValue('88.6');
		await expect(managerPage.locator('#close-card')).toHaveValue('520');

		await managerPage.getByRole('button', { name: /Thu/i }).click();
		await expect(managerPage.locator('#close-sales-vat')).toHaveValue('333');

		await managerPage.getByRole('button', { name: /Fri/i }).click();
		await expect(managerPage.locator('#close-sales-vat')).toHaveValue('777');
	});

	test('Procurement: Verify & post invoice atomically creates wdb_weeks + wdb_goods_received + stock_movements; spot count & alias errors surface cleanly', async ({
		managerPage
	}) => {
		// Seed supplier, inventory item, and a needs_review invoice (with NO wdb_weeks row for E2E_PROC_WEEK!)
		const seeded = await withTestDb(async (sql) => {
			const [sup] = await sql<{ id: string }[]>`
				INSERT INTO org_suppliers (name, supplier_group, ordering_channel, active)
				VALUES (${E2E_SUPPLIER_NAME}, 'food', 'whatsapp', true)
				RETURNING id
			`;
			const [item] = await sql<{ id: string }[]>`
				INSERT INTO inventory_items (
					branch_id, supplier_id, name, category, unit_of_measure,
					current_qty, par_level, reorder_point, unit_cost_gbp, active
				) VALUES (
					${E2E_BRANCH}, ${sup!.id}, ${E2E_INV_ITEM_NAME}, 'Food & Drink', 'case',
					'2.00', '10.00', '4.00', '18.00', true
				)
				RETURNING id
			`;
			const [inv] = await sql<{ id: string }[]>`
				INSERT INTO supplier_invoices (
					branch_id, supplier_id, supplier_name_raw, invoice_number,
					invoice_date, delivery_date, source, status,
					net_total_gbp, vat_total_gbp, gross_total_gbp, storage_provider
				) VALUES (
					${E2E_BRANCH}, ${sup!.id}, ${E2E_SUPPLIER_NAME}, ${E2E_INV_NUMBER},
					${E2E_PROC_INVOICE_DATE}, ${E2E_PROC_INVOICE_DATE}, 'upload', 'needs_review',
					'90.00', '0.00', '90.00', 'none'
				)
				RETURNING id
			`;
			await sql`
				INSERT INTO supplier_invoice_lines (
					invoice_id, line_number, supplier_sku, raw_description,
					inventory_item_id, quantity, pack_description, pack_units,
					base_unit, unit_price_gbp, base_unit_price_gbp, vat_rate_pct, line_total_gbp
				) VALUES (
					${inv!.id}, 1, 'OAT-6X1L', ${E2E_INV_ITEM_NAME},
					${item!.id}, '5.000', '6x1L', '6.000',
					'case', '18.0000', '3.0000', '0.00', '90.00'
				)
			`;
			return { supplierId: sup!.id, itemId: item!.id, invoiceId: inv!.id };
		});

		await gotoHydrated(managerPage, '/orders');

		// Find our invoice row and click Verify
		const invRow = managerPage.locator('tr', { hasText: E2E_INV_NUMBER });
		await expect(invRow).toBeVisible();
		await invRow.getByRole('button', { name: 'Verify', exact: true }).click();

		// Inside InvoiceVerifyDialog, click Verify & Post Invoice
		await expect(managerPage.getByText('Invoice & Delivery Verification')).toBeVisible();
		await managerPage.getByRole('button', { name: /Verify & Post Invoice/i }).click();

		// Modal closes after successful verification
		await expect(managerPage.getByText('Invoice & Delivery Verification')).toBeHidden({
			timeout: 15_000
		});

		// Reload /orders and assert invoice status is Posted
		await reloadAndAssert(managerPage, async (page) => {
			const reloadedRow = page.locator('tr', { hasText: E2E_INV_NUMBER });
			await expect(reloadedRow).toContainText('Posted');
		});

		// Verify DB stock_movements persisted (delivery_in of +5 => resultingQty 7)
		const movement = await withTestDb(async (sql) => {
			const [mv] = await sql<{ quantity_delta: string; resulting_qty: string }[]>`
				SELECT quantity_delta::text, resulting_qty::text
				FROM stock_movements
				WHERE branch_id = ${E2E_BRANCH}
					AND inventory_item_id = ${seeded.itemId}
					AND reference_id = ${seeded.invoiceId}
					AND movement_type = 'delivery_in'
				LIMIT 1
			`;
			return mv ?? null;
		});
		expect(movement).toBeTruthy();
		expect(Number(movement?.quantity_delta)).toBe(5);
		expect(Number(movement?.resulting_qty)).toBe(7);

		// Navigate to /wdb for E2E_PROC_WEEK (which did NOT exist before posting!) and reload
		await gotoHydrated(managerPage, `/wdb?week=${E2E_PROC_WEEK}&tab=goods`);
		await reloadAndAssert(managerPage, async (page) => {
			const supplierRow = page.locator('tr', { hasText: E2E_SUPPLIER_NAME });
			await expect(supplierRow).toBeVisible();
			await expect(supplierRow).toContainText('£90.00');
		});

		// Return to /orders to test Smart Order Pad spot count & Supplier Alias error handling
		await gotoHydrated(managerPage, '/orders');

		// Tab 2: Smart Order Pad -> select our supplier -> test spot count persistence + error UI
		await managerPage.getByRole('button', { name: /Smart Order Pad/i }).click();
		await managerPage.locator('select').first().selectOption(seeded.supplierId);
		const itemRow = managerPage.locator('tr', { hasText: E2E_INV_ITEM_NAME });
		await expect(itemRow).toBeVisible();

		const spotInput = itemRow.locator('input[placeholder="Count"]');
		// First test negative invalid value -> should surface real UI error
		await spotInput.fill('-3');
		await spotInput.blur();
		await expect(managerPage.getByRole('alert')).toContainText(/valid non-negative count/i);

		// Now test valid spot count -> persists across reload
		await spotInput.fill('6');
		await spotInput.blur();
		await expect(managerPage.getByRole('alert')).toHaveCount(0);

		const countedQtyDb = await withTestDb(async (sql) => {
			const [it] = await sql<{ current_qty: string }[]>`
				SELECT current_qty::text FROM inventory_items WHERE id = ${seeded.itemId} LIMIT 1
			`;
			return Number(it?.current_qty ?? 0);
		});
		expect(countedQtyDb).toBe(6);

		// Tab 4: Suppliers & Aliases -> open our supplier -> test alias failure surfaces error without clearing input
		await managerPage.getByRole('button', { name: /Suppliers & Aliases/i }).click();
		const supCard = managerPage.locator('div.rounded-2xl', { hasText: E2E_SUPPLIER_NAME }).first();
		await supCard.getByRole('button', { name: 'Configure', exact: true }).click();

		const aliasInput = supCard.locator('input[placeholder*="Add invoice/Dext alias"]');
		await expect(aliasInput).toBeVisible();

		// Clicking Add Alias with empty text shows explicit error and keeps editor open
		await supCard.getByRole('button', { name: 'Add Alias', exact: true }).click();
		await expect(supCard.getByRole('alert')).toContainText(/Alias cannot be empty/i);
		await expect(aliasInput).toBeVisible();

		// Intercept ?/addSupplierAlias with a devalue failure response -> verify deserialize() surfaces exact error AND does NOT clear input
		const testAlias = '[E2E] Batch2 Failing Alias';
		await aliasInput.fill(testAlias);
		await managerPage.route('**/orders?/addSupplierAlias', async (route) => {
			await route.fulfill({
				status: 200,
				contentType: 'application/json',
				body: JSON.stringify({
					type: 'failure',
					status: 400,
					data: JSON.stringify([{ error: 1 }, 'Simulated alias save failure'])
				})
			});
		});
		await supCard.getByRole('button', { name: 'Add Alias', exact: true }).click();
		await expect(supCard.getByRole('alert')).toContainText('Simulated alias save failure');
		await expect(aliasInput).toHaveValue(testAlias);
		await managerPage.unroute('**/orders?/addSupplierAlias');
	});

	test('Rota: Save shifts, rename staff member, reload, and verify zero duplicate ghost rows', async ({
		managerPage
	}) => {
		await gotoHydrated(managerPage, `/rota?week=${E2E_WDB_WEEK}&mode=edit`);

		// Clear any auto-populated rows or start fresh: click Add Staff Row if empty, or use first row
		// Let's make sure we have a clean single custom row by adding one and naming it distinctively
		const initialName = '[E2E] Alex Barista';
		const renamedName = '[E2E] Alex Senior Barista';

		await managerPage.getByRole('button', { name: /Add Staff Row/i }).click();
		const nameInputs = managerPage.locator('input[aria-label="Staff name"]');
		const lastIdx = (await nameInputs.count()) - 1;
		await nameInputs.nth(lastIdx).fill(initialName);

		const monShiftInput = managerPage.locator(`input[aria-label="${initialName} Mon shift"]`);
		await monShiftInput.fill('08:00-16:00');

		await managerPage.getByRole('button', { name: /Save Rota/i }).click();
		await expect(managerPage.getByText(/Saved .* staff schedule row/i)).toBeVisible({
			timeout: 15_000
		});

		// Reload #1: assert initialName and shift persisted
		await gotoHydrated(managerPage, `/rota?week=${E2E_WDB_WEEK}&mode=edit`);
		await reloadAndAssert(managerPage, async (page) => {
			await expect(page.locator(`input[aria-label="${initialName} Mon shift"]`)).toHaveValue(
				'08:00-16:00'
			);
		});

		// Rename the persisted staff row from initialName -> renamedName
		const targetNameInput = managerPage
			.locator('input[aria-label="Staff name"]')
			.filter({ hasText: /^$/ })
			.evaluateAll((els, target) => {
				const idx = els.findIndex((el) => (el as HTMLInputElement).value === target);
				return idx;
			}, initialName);
		const foundIdx = await targetNameInput;
		expect(foundIdx).toBeGreaterThanOrEqual(0);
		await managerPage.locator('input[aria-label="Staff name"]').nth(foundIdx).fill(renamedName);

		await managerPage.getByRole('button', { name: /Save Rota/i }).click();
		await expect(managerPage.getByText(/Saved .* staff schedule row/i)).toBeVisible({
			timeout: 15_000
		});

		// Reload #2: assert renamedName exists, shift preserved, and initialName is GONE
		await gotoHydrated(managerPage, `/rota?week=${E2E_WDB_WEEK}&mode=edit`);
		await reloadAndAssert(managerPage, async (page) => {
			await expect(page.locator(`input[aria-label="${renamedName} Mon shift"]`)).toHaveValue(
				'08:00-16:00'
			);
			await expect(page.locator(`input[aria-label="${initialName} Mon shift"]`)).toHaveCount(0);
		});

		// Direct DB assertion: renamedName exists and zero ghost rows with initialName remain
		const dbNames = await withTestDb(async (sql) => {
			const rows = await sql<{ staff_name: string }[]>`
				SELECT staff_name FROM rota_entries
				WHERE branch_id = ${E2E_BRANCH} AND week_ending = ${E2E_WDB_WEEK}
			`;
			return rows.map((r) => r.staff_name);
		});
		expect(dbNames).toContain(renamedName);
		expect(dbNames).not.toContain(initialName);
	});
});
