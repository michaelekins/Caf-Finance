import fs from 'node:fs';
import path from 'node:path';
import { test as setup } from '@playwright/test';
import { hashPassword } from 'better-auth/crypto';
import { AUTH_STATE_PATHS, E2E_ROLE_ACCOUNTS, withTestDb, type UserRole } from './fixtures';
import { signInAs } from './helpers';

const ROLES: readonly UserRole[] = ['admin', 'manager', 'staff'];

for (const role of ROLES) {
	setup(`authenticate as ${role}`, async ({ page }) => {
		const account = E2E_ROLE_ACCOUNTS[role];
		const statePath = AUTH_STATE_PATHS[role];
		fs.mkdirSync(path.dirname(statePath), { recursive: true });

		const pwHash = await hashPassword(account.password);
		await withTestDb(async (sql) => {
			const [u] = await sql<{ id: string }[]>`
				INSERT INTO "user" (
					"id", "name", "display_name", "email", "email_verified",
					"role", "branch_access", "job_title", "active", "banned"
				) VALUES (
					${account.id}, ${account.name}, ${account.displayName}, ${account.email}, true,
					${account.role}, ${account.branchAccess}, ${account.jobTitle}, true, false
				)
				ON CONFLICT ("email") DO UPDATE SET
					"name" = EXCLUDED."name",
					"display_name" = EXCLUDED."display_name",
					"role" = EXCLUDED."role",
					"branch_access" = EXCLUDED."branch_access",
					"job_title" = EXCLUDED."job_title",
					"active" = true,
					"banned" = false
				RETURNING "id"
			`;
			const userId = u!.id;
			await sql`
				INSERT INTO "account" ("id", "account_id", "provider_id", "user_id", "password")
				VALUES (${account.accountId}, ${userId}, 'credential', ${userId}, ${pwHash})
				ON CONFLICT ("provider_id", "account_id") DO UPDATE SET "password" = ${pwHash}
			`;
		});

		await signInAs(page, account.email, account.password);
		await page.context().storageState({ path: statePath });
	});
}
