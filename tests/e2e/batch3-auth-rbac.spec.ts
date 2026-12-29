import { createHash, randomBytes } from 'node:crypto';
import { E2E_ROLE_ACCOUNTS, expect, reloadAndAssert, test, withTestDb } from './fixtures';

test.describe('Batch 3 — Auth Hardening, RBAC Fixes & Multi-Branch Isolation', () => {
	test('Unauthenticated access: pages redirect 303 to sign-in, APIs return 401 JSON, and open self-registration is blocked', async ({
		request,
		page
	}) => {
		// Protected page routes redirect 303 to /auth/sign-in
		for (const route of ['/', '/fridge', '/wdb', '/team', '/orders', '/import', '/resources']) {
			const res = await request.get(route, { maxRedirects: 0 });
			expect(res.status(), `Expected 303 redirect on ${route}`).toBe(303);
			expect(res.headers()['location']).toContain('/auth/sign-in');
		}

		// Protected API routes (including procurement & WDB scanners) return 401 JSON (never 303 redirect)
		const postApis = [
			'/api/branch',
			'/api/procurement/scan-delivery',
			'/api/procurement/dext-import',
			'/api/procurement/process-queue',
			'/api/wdb/scan-invoice',
			'/api/wdb/scan-receipt',
			'/api/staff-documents/process-queue'
		];
		for (const endpoint of postApis) {
			const res = await request.post(endpoint, { maxRedirects: 0 });
			expect(res.status(), `Expected 401 JSON on POST ${endpoint}`).toBe(401);
			expect(res.headers()['content-type'] ?? '').toContain('application/json');
		}

		const getInvoiceFile = await request.get(
			'/api/procurement/invoices/00000000-0000-0000-0000-000000000000/file',
			{ maxRedirects: 0 }
		);
		expect(getInvoiceFile.status()).toBe(401);
		expect(getInvoiceFile.headers()['content-type'] ?? '').toContain('application/json');

		// Open self-registration is disabled on both /auth/sign-up and Better Auth /api/auth/sign-up/email
		await page.goto('/auth/sign-up', { waitUntil: 'networkidle' });
		await expect(
			page.getByRole('heading', { name: /Self-registration is disabled/i })
		).toBeVisible();

		const rogueEmail = `e2e-rogue-${Date.now()}@spillthebeans.test`;
		const signUpPost = await request.post('/auth/sign-up', {
			maxRedirects: 0,
			form: {
				name: 'Rogue User',
				email: rogueEmail,
				password: 'RoguePassword2026!',
				confirmPassword: 'RoguePassword2026!',
				branchAccess: 'battlefield'
			}
		});
		expect(signUpPost.status()).toBe(403);

		const betterAuthSignUp = await request.post('/api/auth/sign-up/email', {
			maxRedirects: 0,
			data: {
				name: 'Rogue User',
				email: rogueEmail,
				password: 'RoguePassword2026!'
			}
		});
		expect(betterAuthSignUp.status()).toBeGreaterThanOrEqual(400);

		const createdCount = await withTestDb(async (sql) => {
			const rows = await sql`SELECT id FROM "user" WHERE email = ${rogueEmail}`;
			return rows.length;
		});
		expect(createdCount).toBe(0);
	});

	test('Staff role: blocked from restricted pages, actions, and APIs (403)', async ({
		staffPage
	}) => {
		// Page routes blocked with 403
		const forbiddenPages = [
			'/wdb',
			'/finance/pnl',
			'/finance/wdb',
			'/team',
			'/branches',
			'/settings',
			'/inventory',
			'/import',
			'/resources'
		];
		for (const route of forbiddenPages) {
			const res = await staffPage.goto(route);
			expect(res?.status(), `Expected 403 for staff on ${route}`).toBe(403);
		}

		// Restricted form actions blocked with 403
		const fridgeVerifyRes = await staffPage.request.post('/fridge?/verifyWeek', {
			form: { weekCommencing: '2099-01-05', probeCalibrated: 'on' }
		});
		expect(fridgeVerifyRes.status()).toBe(403);

		const checksTemplateRes = await staffPage.request.post('/checks?/createTemplate', {
			form: { title: 'Unauthorized Check', category: 'Opening' }
		});
		expect(checksTemplateRes.status()).toBe(403);

		const verifyInvoiceRes = await staffPage.request.post('/orders?/verifyInvoice', {
			form: { payload: '{}' }
		});
		expect(verifyInvoiceRes.status()).toBe(403);

		// Under-scoped API endpoints return 403 JSON for staff
		const queueRes = await staffPage.request.post('/api/staff-documents/process-queue', {
			data: {}
		});
		expect(queueRes.status()).toBe(403);

		const wdbScanRes = await staffPage.request.post('/api/wdb/scan-invoice');
		expect(wdbScanRes.status()).toBe(403);
	});

	test('Manager role: blocked from admin-only permissions and admin profiles, but can edit own-branch staff contract profile', async ({
		managerPage
	}) => {
		// Blocked from admin-only pages
		for (const route of ['/branches', '/settings', '/finance/bookkeeping', '/finance/audit']) {
			const res = await managerPage.goto(route);
			expect(res?.status(), `Expected 403 for manager on ${route}`).toBe(403);
		}

		// Blocked from finance:bookkeepingPost, finance:importBankCsv, auditLog:read, procurement:importHistory
		const postJeRes = await managerPage.request.post('/finance/bookkeeping?/postManualJe', {
			form: { entryDate: '2026-01-01', memo: 'Unauthorized' }
		});
		expect(postJeRes.status()).toBe(403);

		const importCsvRes = await managerPage.request.post('/finance/audit?/importCsv', {
			form: { csvText: 'Date,Type,Description,Value\n01/01/2026,POS,Test,10.00' }
		});
		expect(importCsvRes.status()).toBe(403);

		const importStmtRes = await managerPage.request.post('/api/finance/import-statement', {
			data: { format: 'csv', rawText: 'Date,Value' }
		});
		expect(importStmtRes.status()).toBe(403);

		const auditExportRes = await managerPage.request.get('/api/export/audit-logs?format=csv');
		expect(auditExportRes.status()).toBe(403);

		const procQueueRes = await managerPage.request.post('/api/procurement/process-queue', {
			data: { branchId: 'battlefield' }
		});
		expect(procQueueRes.status()).toBe(403);

		// inventory:readCost — Manager can view /resources (has inventory:readQty) but Unit Cost column is hidden
		const resourcesRes = await managerPage.goto('/resources', { waitUntil: 'networkidle' });
		expect(resourcesRes?.status()).toBe(200);
		await expect(managerPage.getByRole('columnheader', { name: /Unit Cost/i })).toHaveCount(0);

		// On /team, <PermissionEditor> is hidden from Managers in Add Team Member modal
		await managerPage.goto('/team', { waitUntil: 'networkidle' });
		await managerPage.getByRole('button', { name: /Add Team Member/i }).click();
		await expect(managerPage.locator('input[name="hasPermissionEditor"]')).toHaveCount(0);
		await managerPage.getByRole('button', { name: 'Cancel', exact: true }).click();

		// Manager is strictly blocked from editing or uploading docs to an Admin profile
		const adminId = E2E_ROLE_ACCOUNTS.admin.id;
		const editAdminRes = await managerPage.request.post(`/team/${adminId}?/updateContractProfile`, {
			form: {
				contractType: 'salaried',
				minWeeklyHrs: '40',
				defaultRoleLabel: 'Manager',
				schedulingNotes: 'Should be rejected'
			}
		});
		expect(editAdminRes.status()).toBe(403);

		const uploadAdminDocRes = await managerPage.request.post(`/team/${adminId}?/uploadDocument`, {
			multipart: {
				documentType: 'contract',
				title: 'Unauthorized Upload',
				file: {
					name: 'fake-contract.pdf',
					mimeType: 'application/pdf',
					buffer: Buffer.from('%PDF-1.4\n%test\n')
				}
			}
		});
		expect(uploadAdminDocRes.status()).toBe(403);

		// Manager SUCCEEDS on ?/updateContractProfile for own-branch staff and it persists across reload
		const staffId = E2E_ROLE_ACCOUNTS.staff.id;
		const uniqueNote = `E2E-MGR-NOTE-${Date.now()}`;
		try {
			await managerPage.goto(`/team/${staffId}`, { waitUntil: 'networkidle' });
			await managerPage.getByRole('tab', { name: /Contract & Documents/i }).click();

			const notesInput = managerPage.locator('#sp-notes');
			await expect(notesInput).toBeVisible();
			await notesInput.fill(uniqueNote);

			await Promise.all([
				managerPage.waitForResponse(
					(r) => r.url().includes('?/updateContractProfile') && r.status() === 200
				),
				managerPage.getByRole('button', { name: /Save Contractual Profile/i }).click()
			]);

			await expect(managerPage.getByRole('status')).toContainText(
				/Updated contractual & rota scheduling profile/i
			);

			await reloadAndAssert(managerPage, async (p) => {
				await p.getByRole('tab', { name: /Contract & Documents/i }).click();
				await expect(p.locator('#sp-notes')).toHaveValue(uniqueNote);
			});
		} finally {
			await withTestDb(async (sql) => {
				await sql`UPDATE "user" SET scheduling_profile = NULL WHERE id = ${staffId}`;
			});
		}
	});

	test('Admin can edit customPermissions on an existing user via /team/[userId] and changes persist across reload', async ({
		adminPage
	}) => {
		const staffId = E2E_ROLE_ACCOUNTS.staff.id;

		// Ensure clean starting state
		await withTestDb(async (sql) => {
			await sql`UPDATE "user" SET custom_permissions = '{}'::jsonb WHERE id = ${staffId}`;
		});

		try {
			await adminPage.goto(`/team/${staffId}`, { waitUntil: 'networkidle' });
			await adminPage.getByRole('tab', { name: /Account & Access/i }).click();

			const wdbReadCheckbox = adminPage.locator('input[name="perm_wdb_read"]');
			await expect(wdbReadCheckbox).toBeVisible();
			await expect(wdbReadCheckbox).not.toBeChecked();

			await wdbReadCheckbox.check();
			await Promise.all([
				adminPage.waitForResponse((r) => r.url().includes('?/updateAccount') && r.status() === 200),
				adminPage.getByRole('button', { name: /Save Account Details/i }).click()
			]);
			await expect(adminPage.getByRole('status')).toContainText(/Updated account details/i);

			await reloadAndAssert(adminPage, async (p) => {
				await p.getByRole('tab', { name: /Account & Access/i }).click();
				await expect(p.locator('input[name="perm_wdb_read"]')).toBeChecked();
			});

			// Verify directly in DB
			const savedPerms = await withTestDb(async (sql) => {
				const rows = await sql`SELECT custom_permissions FROM "user" WHERE id = ${staffId}`;
				return rows[0]?.custom_permissions as Record<string, boolean> | undefined;
			});
			expect(savedPerms?.['wdb:read']).toBe(true);
		} finally {
			await withTestDb(async (sql) => {
				await sql`UPDATE "user" SET custom_permissions = '{}'::jsonb WHERE id = ${staffId}`;
			});
		}
	});

	test('Multi-branch isolation: single-branch user cannot switch or mutate another branch; Till Bearer token cannot spoof branchHint', async ({
		managerPage,
		request
	}) => {
		// Manager is locked to battlefield — cannot switch to shawlands
		const switchRes = await managerPage.request.post('/api/branch', {
			data: { branch: 'shawlands' }
		});
		expect(switchRes.status()).toBe(403);

		// Manager cannot mutate shawlands procurement / inventory records
		const crossBranchSpotCount = await managerPage.request.post('/orders?/spotCount', {
			form: {
				branchId: 'shawlands',
				inventoryItemId: '00000000-0000-0000-0000-000000000000',
				countedQty: '5'
			}
		});
		expect(crossBranchSpotCount.status()).toBe(403);

		// Till Bearer token bound to battlefield cannot spoof shawlands via branchHint
		const rawToken = `stb_till_e2e_${randomBytes(16).toString('hex')}`;
		const tokenHash = createHash('sha256').update(rawToken).digest('hex');
		const tokenPrefix = rawToken.slice(0, 14);
		let deviceId = '';

		try {
			deviceId = await withTestDb(async (sql) => {
				const rows = await sql`
					INSERT INTO till_devices (branch_id, name, token_hash, token_prefix, active)
					VALUES ('battlefield', 'E2E Isolation Till', ${tokenHash}, ${tokenPrefix}, true)
					RETURNING id
				`;
				return String(rows[0]?.id ?? '');
			});

			const spoofRes = await request.post('/api/integrations/till/z-report', {
				headers: {
					Authorization: `Bearer ${rawToken}`
				},
				data: {
					date: '2099-01-06',
					branchHint: 'shawlands',
					salesVat: 120.5,
					salesNonVat: 45.0,
					cardTakings: 140.0,
					cashTakings: 25.5
				}
			});
			expect(spoofRes.status()).toBe(409);
			const body = (await spoofRes.json()) as { error?: string };
			expect(body.error ?? '').toMatch(/branch|battlefield|shawlands/i);
		} finally {
			if (deviceId) {
				await withTestDb(async (sql) => {
					await sql`DELETE FROM till_devices WHERE id = ${deviceId}`;
				});
			}
		}
	});

	test('Quiz integrity: crafted <6 answer or duplicate questionId ?/submitQuiz payload is rejected', async ({
		staffPage
	}) => {
		const quizMeta = await withTestDb(async (sql) => {
			const sections = await sql`SELECT id FROM manual_sections ORDER BY sort_order ASC LIMIT 1`;
			const sectionId = String(sections[0]?.id ?? '');
			const questions = await sql`
				SELECT id, correct_option_index
				FROM manual_quiz_questions
				WHERE section_id = ${sectionId}
				LIMIT 2
			`;
			return {
				sectionId,
				q1: String(questions[0]?.id ?? ''),
				q1Correct: Number(questions[0]?.correct_option_index ?? 0)
			};
		});

		expect(quizMeta.sectionId).toBeTruthy();
		expect(quizMeta.q1).toBeTruthy();

		const beforeCount = await withTestDb(async (sql) => {
			const rows = await sql`
				SELECT count(*)::int AS cnt FROM quiz_attempts
				WHERE user_id = ${E2E_ROLE_ACCOUNTS.staff.id} AND section_id = ${quizMeta.sectionId}
			`;
			return Number(rows[0]?.cnt ?? 0);
		});

		// 1. Fewer than 6 answers (1 answer) -> rejected with 400
		const shortPayload = [{ questionId: quizMeta.q1, selectedIndex: quizMeta.q1Correct }];
		const shortRes = await staffPage.request.post(`/manual/${quizMeta.sectionId}?/submitQuiz`, {
			form: { answersJson: JSON.stringify(shortPayload) }
		});
		expect(shortRes.status()).toBe(400);

		// 2. 6 answers with duplicate questionId -> rejected with 400
		const dupPayload = Array.from({ length: 6 }, () => ({
			questionId: quizMeta.q1,
			selectedIndex: quizMeta.q1Correct
		}));
		const dupRes = await staffPage.request.post(`/manual/${quizMeta.sectionId}?/submitQuiz`, {
			form: { answersJson: JSON.stringify(dupPayload) }
		});
		expect(dupRes.status()).toBe(400);

		// Confirm no quiz attempt was persisted
		const afterCount = await withTestDb(async (sql) => {
			const rows = await sql`
				SELECT count(*)::int AS cnt FROM quiz_attempts
				WHERE user_id = ${E2E_ROLE_ACCOUNTS.staff.id} AND section_id = ${quizMeta.sectionId}
			`;
			return Number(rows[0]?.cnt ?? 0);
		});
		expect(afterCount).toBe(beforeCount);
	});
});
