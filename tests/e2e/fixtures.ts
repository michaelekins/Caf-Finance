import 'dotenv/config';
import path from 'node:path';
import { test as base, expect, type Page } from '@playwright/test';
import postgres from 'postgres';
import { resolvePostgresSsl } from '../../src/lib/server/db/ssl';

export type UserRole = 'admin' | 'manager' | 'staff';

export interface E2ERoleAccount {
	id: string;
	accountId: string;
	email: string;
	password: string;
	name: string;
	displayName: string;
	role: UserRole;
	branchAccess: string;
	jobTitle: string;
}

export const E2E_ROLE_ACCOUNTS: Record<UserRole, E2ERoleAccount> = {
	admin: {
		id: 'e2e_usr_role_admin',
		accountId: 'e2e_acc_role_admin',
		email: 'e2e-admin@spillthebeans.test',
		password: 'E2eAdminPass2026!',
		name: 'E2E Admin',
		displayName: 'E2E Admin',
		role: 'admin',
		branchAccess: 'all',
		jobTitle: 'Owner'
	},
	manager: {
		id: 'e2e_usr_role_manager',
		accountId: 'e2e_acc_role_manager',
		email: 'e2e-manager@spillthebeans.test',
		password: 'E2eManagerPass2026!',
		name: 'E2E Manager',
		displayName: 'E2E Manager',
		role: 'manager',
		branchAccess: 'battlefield',
		jobTitle: 'Café Manager'
	},
	staff: {
		id: 'e2e_usr_role_staff',
		accountId: 'e2e_acc_role_staff',
		email: 'e2e-staff@spillthebeans.test',
		password: 'E2eStaffPass2026!',
		name: 'E2E Staff',
		displayName: 'E2E Staff',
		role: 'staff',
		branchAccess: 'battlefield',
		jobTitle: 'Barista'
	}
};

const AUTH_DIR = path.resolve(import.meta.dirname, '../../test-results/.auth');

export const AUTH_STATE_PATHS: Record<UserRole, string> = {
	admin: path.join(AUTH_DIR, 'admin.json'),
	manager: path.join(AUTH_DIR, 'manager.json'),
	staff: path.join(AUTH_DIR, 'staff.json')
};

export interface RoleFixtures {
	adminPage: Page;
	managerPage: Page;
	staffPage: Page;
}

export const test = base.extend<RoleFixtures>({
	adminPage: async ({ browser }, use) => {
		const context = await browser.newContext({ storageState: AUTH_STATE_PATHS.admin });
		const page = await context.newPage();
		await use(page);
		await context.close();
	},
	managerPage: async ({ browser }, use) => {
		const context = await browser.newContext({ storageState: AUTH_STATE_PATHS.manager });
		const page = await context.newPage();
		await use(page);
		await context.close();
	},
	staffPage: async ({ browser }, use) => {
		const context = await browser.newContext({ storageState: AUTH_STATE_PATHS.staff });
		const page = await context.newPage();
		await use(page);
		await context.close();
	}
});

export { expect };

/**
 * Enforces the Reload Persistence Rule: reloads the page from the server/DB
 * and runs assertions against the freshly rendered DOM.
 */
export async function reloadAndAssert(
	page: Page,
	assertAfterReload: (p: Page) => Promise<void>
): Promise<void> {
	await page.reload({ waitUntil: 'networkidle' });
	await assertAfterReload(page);
}

/**
 * Executes a callback with a short-lived direct PostgreSQL client against
 * the real database (DIRECT_URL ?? DATABASE_URL) and closes it cleanly.
 */
export async function withTestDb<T>(fn: (sql: postgres.Sql) => Promise<T>): Promise<T> {
	const dbUrl = process.env.DIRECT_URL ?? process.env.DATABASE_URL;
	if (!dbUrl) {
		throw new Error('Missing DIRECT_URL or DATABASE_URL for E2E database access.');
	}
	const sql = postgres(dbUrl, {
		ssl: resolvePostgresSsl(dbUrl),
		max: 1,
		prepare: false,
		fetch_types: false
	});
	try {
		return await fn(sql);
	} finally {
		await sql.end();
	}
}
