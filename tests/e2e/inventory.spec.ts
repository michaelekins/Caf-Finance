import { expect, test, withTestDb } from './fixtures';
import { gotoHydrated } from './helpers';

test.describe('Smart Par Ordering, Till PLU Loop & RBAC', () => {
	test('Admin completes onboarding wizard, runs Walk & Order, imports raw till CSV, resolves unmapped PLU, and sees yield & price-update brief', async ({
		adminPage
	}) => {
		// Reset sample fixture import state so loading 6-week sample data always produces an unmapped PLU
		await withTestDb(async (sql) => {
			await sql`DELETE FROM till_import_runs WHERE branch_id = 'battlefield' AND filename = 'sample-uk-cafe-till-6weeks.csv'`;
			await sql`DELETE FROM till_unmapped_plus WHERE branch_id = 'battlefield' AND normalized_plu_name IN ('mystery special #4', 'house yuzu tonic')`;
			await sql`DELETE FROM till_plu_mappings WHERE branch_id = 'battlefield' AND normalized_plu_name IN ('mystery special #4', 'house yuzu tonic')`;
		});

		// 1. Launch Setup Wizard & complete onboarding
		await gotoHydrated(adminPage, '/inventory');
		await expect(adminPage.getByRole('heading', { name: /Walk & Order/i }).first()).toBeVisible();
		await adminPage.getByRole('button', { name: /Setup Wizard/i }).click();
		await expect(adminPage.getByText(/Get Walk & Order Ready/i)).toBeVisible();
		for (let i = 0; i < 4; i++) {
			await adminPage.getByRole('button', { name: /Next Step/i }).click();
		}
		await adminPage.getByRole('button', { name: /Finish & Open Walk & Order/i }).click();
		await expect(adminPage.getByRole('status')).toContainText(/Setup complete/i, {
			timeout: 15_000
		});

		// 2. Walk & Order pass: mark order sent & record >= 5% pack price jump on check-in
		const onHandInput = adminPage.locator('input[id^="onhand-"]').first();
		await expect(onHandInput).toBeVisible();
		await onHandInput.fill('2');
		await adminPage.getByRole('button', { name: /Copy Order & Mark Sent/i }).click();
		await expect(adminPage.getByRole('heading', { name: /Order marked sent for/i })).toBeVisible({
			timeout: 15_000
		});
		await expect(adminPage.locator('pre')).toContainText('Order for');

		await adminPage
			.getByRole('button', { name: /Receive \/ Check-In/i })
			.first()
			.click();
		const costInput = adminPage.getByLabel(/Received pack cost for/i).first();
		const prevCost = Number(await costInput.inputValue());
		const bumpedCost = (Math.max(1, prevCost) * 1.12).toFixed(2);
		await costInput.fill(bumpedCost);
		await adminPage.getByRole('button', { name: /Confirm Delivery Received/i }).click();
		await expect(adminPage.getByRole('status')).toContainText(/price-creep alert/i, {
			timeout: 15_000
		});

		// 3. Till & PLUs tab: load 6-week sample export & unconditionally resolve an unmapped PLU
		await gotoHydrated(adminPage, '/inventory?tab=till');
		await expect(
			adminPage.getByRole('heading', { name: /Read-Only Till PLU Export Importer/i })
		).toBeVisible();
		await adminPage.getByRole('button', { name: /Load 6-Week Sample Data/i }).click();
		await expect(adminPage.getByRole('status')).toContainText(/sample/i, {
			timeout: 15_000
		});

		const resolveBtn = adminPage.getByRole('button', { name: /Save & Backfill/i }).first();
		await expect(resolveBtn).toBeVisible();
		await resolveBtn.click();
		await expect(adminPage.getByRole('status')).toContainText(/backfilled/i, { timeout: 15_000 });

		// 4. Margin Insights: verify Price-Creep Alert, Next Till Price-Update Sheet & real Drink Yield numbers
		await gotoHydrated(adminPage, '/inventory?tab=insights');
		await expect(
			adminPage.getByRole('heading', { name: /Supplier Price-Creep Alerts/i })
		).toBeVisible();
		await expect(adminPage.getByText(/\+\d+\.\d+%/).first()).toBeVisible();
		await expect(
			adminPage.getByRole('heading', { name: /Next Till Price-Update Sheet/i })
		).toBeVisible();
		await expect(
			adminPage.getByRole('button', { name: /Copy Brief for Till Update/i })
		).toBeVisible();
		await expect(
			adminPage.getByRole('heading', { name: /Drink Yield & Waste Proxy/i })
		).toBeVisible();

		// Assert at least one linked yield card renders a concrete numeric rate AND explicit status pill
		const yieldSection = adminPage
			.locator('section')
			.filter({ has: adminPage.getByRole('heading', { name: /Drink Yield & Waste Proxy/i }) });
		const concreteYieldCard = yieldSection
			.locator('article')
			.filter({ hasText: /\d+(\.\d+)?\s*(L|kg|each)\s*\/\s*100\s*sales/i })
			.first();
		await expect(concreteYieldCard).toBeVisible();
		await expect(concreteYieldCard).toContainText(/(Efficient|Healthy|Leakage Watch|High Waste)/);
	});

	test('Manager without inventory:readCost sees Walk & Order and PLU mapping, never costs or Price-Update Sheet (DOM + __data.json wire check)', async ({
		managerPage
	}) => {
		const sentinelName = '[E2E] Sentinel Cost Milk 2L';
		const sentinelCostPence = 7777;

		try {
			await withTestDb(async (sql) => {
				const [sup] = await sql<{ id: string }[]>`
					SELECT id FROM org_suppliers WHERE name = 'Grahams' LIMIT 1
				`;
				expect(sup?.id).toBeTruthy();

				await sql`DELETE FROM inventory_items WHERE branch_id = 'battlefield' AND name = ${sentinelName}`;
				await sql`
					INSERT INTO inventory_items (
						branch_id, supplier_id, name, category, storage_zone, sort_order,
						unit_of_measure, base_unit, pack_size, pack_label,
						current_unit_cost_pence, unit_cost_gbp, par_level, reorder_point, active
					) VALUES (
						'battlefield', ${sup!.id}, ${sentinelName}, 'dairy', 'Walk-in Fridge', 998,
						'L', 'L', '2.000', '2L bottle', ${sentinelCostPence}, '77.77', '10.00', '4.00', true
					)
				`;
			});

			await gotoHydrated(managerPage, '/inventory');
			await expect(
				managerPage.getByRole('heading', { name: /Walk & Order/i }).first()
			).toBeVisible();
			await expect(managerPage.getByText(/\/pack/)).toHaveCount(0);

			// Wire-level RBAC check on serialized SvelteKit load endpoints
			for (const dataUrl of ['/inventory/__data.json', '/inventory/__data.json?tab=insights']) {
				const res = await managerPage.request.get(dataUrl);
				expect(res.status()).toBe(200);
				const rawJson = await res.text();
				// Confirm we received the real inventory payload containing our sentinel item
				expect(rawJson).toContain(sentinelName);
				// Confirm sentinel pack cost never leaks in pence or GBP
				expect(rawJson).not.toContain(String(sentinelCostPence));
				expect(rawJson).not.toContain('77.77');
				// Confirm restricted cost/margin keys & sentinel figures are stripped/nullified on the wire
				expect(rawJson).not.toContain('annualisedImpactPence');
				expect(rawJson).not.toContain('suggestedMenuBumpPence');
				expect(rawJson).not.toContain('"unitCostGbp"');
				// Parse SvelteKit devalue nodes (each node has its own 0-indexed data table)
				const parsed = JSON.parse(rawJson) as {
					nodes: Array<{ data?: unknown[] }>;
				};
				const nullGatedFields = [
					'currentUnitCostPence',
					'totalEstimatedPence',
					'cogsPercent',
					'grossMarginPercent',
					'orderedSpendPence',
					'spendPer1000GbpSalesPence'
				] as const;
				const zeroGatedFields = ['foodPurchasesPence', 'rolling4WeekFoodPurchasesPence'] as const;

				for (const node of parsed.nodes) {
					const table = node.data ?? [];
					for (const val of table) {
						if (!val || typeof val !== 'object' || Array.isArray(val)) continue;
						const rec = val as Record<string, unknown>;
						for (const field of nullGatedFields) {
							if (field in rec) {
								const idx = rec[field] as number;
								const resolved = idx >= 0 ? table[idx] : null;
								expect(resolved, `${dataUrl} leaked ${field}`).toBeNull();
							}
						}
						for (const field of zeroGatedFields) {
							if (field in rec) {
								const idx = rec[field] as number;
								const resolved = idx >= 0 ? table[idx] : 0;
								expect(resolved, `${dataUrl} leaked ${field}`).toBe(0);
							}
						}
					}
				}
			}

			await gotoHydrated(managerPage, '/inventory?tab=till');
			await expect(
				managerPage.getByRole('heading', { name: /Unmapped PLU Triage Queue/i })
			).toBeVisible();

			await gotoHydrated(managerPage, '/inventory?tab=insights');
			await expect(managerPage.getByText(/Cost & margin data is restricted/i)).toBeVisible();
			await expect(
				managerPage.getByRole('heading', { name: /Next Till Price-Update Sheet/i })
			).toHaveCount(0);
		} finally {
			await withTestDb(async (sql) => {
				await sql`DELETE FROM inventory_items WHERE branch_id = 'battlefield' AND name = ${sentinelName}`;
			});
		}
	});

	test('PLU import duplicate SHA-256 idempotency and unmapped PLU backfill exactness (real DB)', async ({
		adminPage
	}) => {
		const testDate = '2098-06-15';
		const csv = [
			'Trading Date,Product Name,Qty Sold,Net Sales',
			'15/06/2098,Flat White Reg,12,£40.80',
			'15/06/2098,E2E Mystery Brew 99,17,£59.50',
			'Grand Total,,29,£100.30'
		].join('\n');

		try {
			// Ensure clean slate for testDate
			await withTestDb(async (sql) => {
				await sql`DELETE FROM till_category_sales WHERE branch_id = 'battlefield' AND sale_date = ${testDate}`;
				await sql`DELETE FROM till_raw_plu_daily WHERE branch_id = 'battlefield' AND sale_date = ${testDate}`;
				await sql`DELETE FROM till_unmapped_plus WHERE branch_id = 'battlefield' AND normalized_plu_name = 'e2e mystery brew 99'`;
				await sql`DELETE FROM till_plu_mappings WHERE branch_id = 'battlefield' AND normalized_plu_name = 'e2e mystery brew 99'`;
				await sql`DELETE FROM till_import_runs WHERE branch_id = 'battlefield' AND filename = 'e2e-idempotency-test.csv'`;
			});

			// 1. First upload
			const res1 = await adminPage.request.post('/api/inventory/till-plu-import', {
				data: { rawText: csv, filename: 'e2e-idempotency-test.csv' }
			});
			expect(res1.status()).toBe(200);
			const body1 = (await res1.json()) as { status: string; duplicate: boolean };
			expect(body1.status).toBe('needs_mapping');
			expect(body1.duplicate).toBe(false);

			const unitsAfterFirst = await withTestDb(async (sql) => {
				const [row] = await sql<{ units_sold: number }[]>`
					SELECT units_sold FROM till_category_sales
					WHERE branch_id = 'battlefield' AND sale_date = ${testDate} AND category_key = 'coffee_dairy'
				`;
				return row?.units_sold;
			});
			expect(unitsAfterFirst).toBe(12);

			// 2. Exact duplicate upload -> duplicate_skipped & zero double-counting
			const res2 = await adminPage.request.post('/api/inventory/till-plu-import', {
				data: { rawText: csv, filename: 'e2e-idempotency-test.csv' }
			});
			expect(res2.status()).toBe(200);
			const body2 = (await res2.json()) as { status: string; duplicate: boolean };
			expect(body2.status).toBe('duplicate_skipped');
			expect(body2.duplicate).toBe(true);

			const unitsAfterDup = await withTestDb(async (sql) => {
				const [row] = await sql<{ units_sold: number }[]>`
					SELECT units_sold FROM till_category_sales
					WHERE branch_id = 'battlefield' AND sale_date = ${testDate} AND category_key = 'coffee_dairy'
				`;
				return row?.units_sold;
			});
			expect(unitsAfterDup).toBe(12);

			// 3. Resolve unmapped PLU -> coffee_dairy via UI & verify exact +17 backfill
			await gotoHydrated(adminPage, '/inventory?tab=till');
			const catSelect = adminPage.getByLabel('Category for E2E Mystery Brew 99');
			await expect(catSelect).toBeVisible();
			await catSelect.selectOption('coffee_dairy');
			await catSelect
				.locator('xpath=ancestor::form[1]')
				.getByRole('button', { name: /Save & Backfill/i })
				.click();
			await expect(adminPage.getByRole('status')).toContainText(/backfilled 1 day/i, {
				timeout: 15_000
			});

			const unitsAfterBackfill = await withTestDb(async (sql) => {
				const [row] = await sql<{ units_sold: number }[]>`
					SELECT units_sold FROM till_category_sales
					WHERE branch_id = 'battlefield' AND sale_date = ${testDate} AND category_key = 'coffee_dairy'
				`;
				return row?.units_sold;
			});
			expect(unitsAfterBackfill).toBe(29);

			// 4. Re-resolving the same PLU does not double-add
			const resaveRes = await adminPage.request.post('/inventory?/resolveUnmappedPlu', {
				form: {
					normalizedPluName: 'e2e mystery brew 99',
					categoryKey: 'coffee_dairy',
					milkMultiplier: '1.0'
				}
			});
			expect(resaveRes.status()).toBe(200);

			const unitsAfterResave = await withTestDb(async (sql) => {
				const [row] = await sql<{ units_sold: number }[]>`
					SELECT units_sold FROM till_category_sales
					WHERE branch_id = 'battlefield' AND sale_date = ${testDate} AND category_key = 'coffee_dairy'
				`;
				return row?.units_sold;
			});
			expect(unitsAfterResave).toBe(29);
		} finally {
			await withTestDb(async (sql) => {
				await sql`DELETE FROM till_category_sales WHERE branch_id = 'battlefield' AND sale_date = ${testDate}`;
				await sql`DELETE FROM till_raw_plu_daily WHERE branch_id = 'battlefield' AND sale_date = ${testDate}`;
				await sql`DELETE FROM till_unmapped_plus WHERE branch_id = 'battlefield' AND normalized_plu_name = 'e2e mystery brew 99'`;
				await sql`DELETE FROM till_plu_mappings WHERE branch_id = 'battlefield' AND normalized_plu_name = 'e2e mystery brew 99'`;
				await sql`DELETE FROM till_import_runs WHERE branch_id = 'battlefield' AND filename = 'e2e-idempotency-test.csv'`;
			});
		}
	});

	test('Check-in price-creep boundary: 2.9% produces no alert, 3.0% triggers alert with exact integer-pence annualised impact', async ({
		adminPage
	}) => {
		const itemName = '[E2E] Boundary Cream 2L';

		try {
			const { supId, itemId } = await withTestDb(async (sql) => {
				const [sup] = await sql<{ id: string }[]>`
					SELECT id FROM org_suppliers WHERE name = 'Grahams' LIMIT 1
				`;
				expect(sup?.id).toBeTruthy();

				await sql`DELETE FROM inventory_items WHERE branch_id = 'battlefield' AND name = ${itemName}`;
				const [item] = await sql<{ id: string }[]>`
					INSERT INTO inventory_items (
						branch_id, supplier_id, name, category, storage_zone, sort_order,
						unit_of_measure, base_unit, pack_size, pack_label,
						current_unit_cost_pence, unit_cost_gbp, par_level, reorder_point, active
					) VALUES (
						'battlefield', ${sup!.id}, ${itemName}, 'dairy', 'Walk-in Fridge', 999,
						'L', 'L', '2.000', '2L jug', 1000, '10.00', '10.00', '4.00', true
					)
					RETURNING id
				`;
				return { supId: sup!.id, itemId: item!.id };
			});

			// 1. Send 4-pack order and check in at £10.29 (+2.90% -> below 3.0% threshold, NO alert)
			const save1 = await adminPage.request.post('/inventory?/saveSession', {
				form: {
					payload: JSON.stringify({
						supplierId: supId,
						windowKey: 'mon_wed',
						status: 'sent',
						lines: [{ itemId, onHandUnits: 2, orderedPacks: 4 }]
					})
				}
			});
			expect(save1.status()).toBe(200);
			const sess1Id = await withTestDb(async (sql) => {
				const [sess] = await sql<{ id: string }[]>`
					SELECT id FROM stock_order_sessions
					WHERE branch_id = 'battlefield' AND supplier_id = ${supId} AND status = 'sent'
					ORDER BY created_at DESC LIMIT 1
				`;
				return sess!.id;
			});

			const recv1 = await adminPage.request.post('/inventory?/receiveSession', {
				form: {
					payload: JSON.stringify({
						sessionId: sess1Id,
						costUpdates: [{ itemId, unitCostGbp: '10.29' }]
					})
				}
			});
			expect(recv1.status()).toBe(200);
			const recv1Text = await recv1.text();
			expect(recv1Text).not.toMatch(/price-creep alert/i);

			await gotoHydrated(adminPage, '/inventory?tab=insights');
			await expect(adminPage.getByText(itemName)).toHaveCount(0);

			// 2. Reset item cost back to £10.00 (1000p), send 4-pack order, check in at £10.30 (exact +3.0%)
			await withTestDb(async (sql) => {
				await sql`
					UPDATE inventory_items
					SET current_unit_cost_pence = 1000, unit_cost_gbp = '10.00'
					WHERE id = ${itemId}
				`;
			});

			const save2 = await adminPage.request.post('/inventory?/saveSession', {
				form: {
					payload: JSON.stringify({
						supplierId: supId,
						windowKey: 'mon_wed',
						status: 'sent',
						lines: [{ itemId, onHandUnits: 2, orderedPacks: 4 }]
					})
				}
			});
			expect(save2.status()).toBe(200);
			const sess2Id = await withTestDb(async (sql) => {
				const [sess] = await sql<{ id: string }[]>`
					SELECT id FROM stock_order_sessions
					WHERE branch_id = 'battlefield' AND supplier_id = ${supId} AND status = 'sent'
					ORDER BY created_at DESC LIMIT 1
				`;
				return sess!.id;
			});

			const recv2 = await adminPage.request.post('/inventory?/receiveSession', {
				form: {
					payload: JSON.stringify({
						sessionId: sess2Id,
						costUpdates: [{ itemId, unitCostGbp: '10.30' }]
					})
				}
			});
			expect(recv2.status()).toBe(200);
			const recv2Text = await recv2.text();
			expect(recv2Text).toMatch(/1 price-creep alert/i);

			// Total ordered over 4w = 8 packs -> avgWeeklyPacks = 2.0 -> delta 30p * 2 * 52 = 3120p (£31.20/yr)
			await gotoHydrated(adminPage, '/inventory?tab=insights');
			const alertRow = adminPage
				.locator('div')
				.filter({ hasText: itemName })
				.filter({ hasText: '+3.0%' })
				.first();
			await expect(alertRow).toBeVisible();
			await expect(alertRow).toContainText('£31.20/yr');
		} finally {
			await withTestDb(async (sql) => {
				await sql`DELETE FROM inventory_items WHERE branch_id = 'battlefield' AND name = ${itemName}`;
			});
		}
	});

	test('Smart Par Nudge pill renders and 1-click Apply updates inventory_par_targets without wiping unsaved onHand counts', async ({
		adminPage
	}) => {
		const itemName = '[E2E] Smart Par Oat 1L';
		const categoryKey = 'e2e_smart_par_cat';

		try {
			const { supId, itemId } = await withTestDb(async (sql) => {
				const [sup] = await sql<{ id: string }[]>`
					SELECT id FROM org_suppliers WHERE name = 'Grahams' LIMIT 1
				`;
				expect(sup?.id).toBeTruthy();

				// Clean up any stale fixture rows
				await sql`DELETE FROM inventory_items WHERE branch_id = 'battlefield' AND name = ${itemName}`;
				await sql`DELETE FROM till_category_sales WHERE branch_id = 'battlefield' AND category_key = ${categoryKey}`;

				// Seed isolated item with par 20L for both mon_wed and thu_sun
				const [item] = await sql<{ id: string }[]>`
					INSERT INTO inventory_items (
						branch_id, supplier_id, name, category, storage_zone, sort_order,
						unit_of_measure, base_unit, pack_size, pack_label,
						current_unit_cost_pence, unit_cost_gbp, par_level, reorder_point, active
					) VALUES (
						'battlefield', ${sup!.id}, ${itemName}, 'dairy', 'Walk-in Fridge', 997,
						'L', 'L', '2.000', '2L carton', 220, '2.20', '20.00', '8.00', true
					)
					RETURNING id
				`;

				await sql`
					INSERT INTO inventory_par_targets (item_id, window_key, window_label, target_par_units)
					VALUES
						(${item!.id}, 'mon_wed', 'Mon–Wed Cover', '20.000'),
						(${item!.id}, 'thu_sun', 'Thu–Sun Cover', '20.000')
				`;

				await sql`
					INSERT INTO inventory_item_demand_links (
						branch_id, item_id, category_key,
						benchmark_units_per_100_sales_min, benchmark_units_per_100_sales_max
					) VALUES (
						'battlefield', ${item!.id}, ${categoryKey}, '18.00', '23.00'
					)
				`;

				// Seed 42 days (6 weeks) of growing till_category_sales:
				// Prior 3 weeks (days 22..42 ago) = 100 units/day; Recent 3 weeks (days 1..21 ago) = 130 units/day (+30%)
				// Baseline par 20 * 1.30 = 26L (+30%, high confidence)
				const today = new Date();
				for (let daysAgo = 1; daysAgo <= 42; daysAgo++) {
					const d = new Date(today);
					d.setUTCDate(d.getUTCDate() - daysAgo);
					const iso = d.toISOString().slice(0, 10);
					const units = daysAgo <= 21 ? 130 : 100;
					await sql`
						INSERT INTO till_category_sales (branch_id, sale_date, category_key, units_sold, net_sales_pence)
						VALUES ('battlefield', ${iso}, ${categoryKey}, ${units}, ${units * 350})
					`;
				}

				return { supId: sup!.id, itemId: item!.id };
			});

			await gotoHydrated(adminPage, '/inventory');

			// Ensure Grahams is selected
			const supplierSelect = adminPage.locator('#walk-supplier-select');
			await supplierSelect.selectOption(supId);

			// Locate our seeded item card
			const itemCard = adminPage.locator('article').filter({ hasText: itemName }).first();
			await expect(itemCard).toBeVisible();

			// Type an unsaved onHand count BEFORE clicking Apply
			const onHandInput = itemCard.locator('input[id^="onhand-"]');
			await onHandInput.fill('7.5');
			await expect(onHandInput).toHaveValue('7.5');

			// Assert Smart Par Nudge pill renders with a higher recommended par (> 20L) and click Apply
			await expect(itemCard).toContainText(/Till trend suggests\s*\d+L/i);
			const cardText = (await itemCard.textContent()) ?? '';
			const match = /Till trend suggests\s*(\d+)L/i.exec(cardText);
			expect(match?.[1], `Expected Smart Par suggestion in "${cardText}"`).toBeTruthy();
			const suggestedPar = Number(match![1]);
			expect(suggestedPar).toBeGreaterThan(20);

			await itemCard.getByRole('button', { name: /^Apply$/i }).click();

			// Verify UI updates par target to suggestedPar AND unsaved onHand count is preserved
			await expect(itemCard).toContainText(new RegExp(`Par ${suggestedPar}\\s*L`, 'i'), {
				timeout: 15_000
			});
			await expect(onHandInput).toHaveValue('7.5');

			// Verify live DB row in inventory_par_targets was updated to suggestedPar
			const hasUpdatedTarget = await withTestDb(async (sql) => {
				const updatedRows = await sql<{ window_key: string; target_par_units: string }[]>`
					SELECT window_key, target_par_units
					FROM inventory_par_targets
					WHERE item_id = ${itemId}
				`;
				return updatedRows.some((r) => Number(r.target_par_units) === suggestedPar);
			});
			expect(hasUpdatedTarget).toBe(true);
		} finally {
			await withTestDb(async (sql) => {
				await sql`DELETE FROM inventory_items WHERE branch_id = 'battlefield' AND name = ${itemName}`;
				await sql`DELETE FROM till_category_sales WHERE branch_id = 'battlefield' AND category_key = ${categoryKey}`;
			});
		}
	});
});
