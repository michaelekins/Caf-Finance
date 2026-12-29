import fs from 'node:fs';
import path from 'node:path';
import dotenv from 'dotenv';
import postgres from 'postgres';
import { resolvePostgresSsl } from '../src/lib/server/db/ssl';

const ROOT = path.resolve(import.meta.dirname, '..');
const PROD_ENV_PATH = path.join(ROOT, '.env.prod');
const LOCAL_ENV_PATH = path.join(ROOT, '.env');
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);
const BATCH_SIZE = 500;

function readEnvFile(filePath: string): Record<string, string> {
	if (!fs.existsSync(filePath)) return {};
	return dotenv.parse(fs.readFileSync(filePath, 'utf8'));
}

function quoteIdent(ident: string): string {
	return `"${ident.replace(/"/g, '""')}"`;
}

function redactUrl(rawUrl: string): string {
	try {
		const u = new URL(rawUrl);
		return `${u.protocol}//${u.username}:****@${u.hostname}:${u.port || '5432'}${u.pathname}`;
	} catch {
		return '<invalid-url>';
	}
}

function assertLocalTarget(rawUrl: string): void {
	let parsed: URL;
	try {
		parsed = new URL(rawUrl);
	} catch {
		throw new Error('Target DATABASE_URL is not a valid URL.');
	}
	if (!LOCAL_HOSTS.has(parsed.hostname.toLowerCase())) {
		throw new Error(
			`Refusing to overwrite non-local database host "${parsed.hostname}". Target must be localhost/127.0.0.1.`
		);
	}
}

async function getPublicTableColumns(sql: postgres.Sql): Promise<Map<string, string[]>> {
	const rows = await sql<{ table_name: string; column_name: string }[]>`
		SELECT c.table_name, c.column_name
		FROM information_schema.columns c
		JOIN information_schema.tables t
		  ON t.table_schema = c.table_schema
		 AND t.table_name = c.table_name
		WHERE c.table_schema = 'public'
		  AND t.table_type = 'BASE TABLE'
		  AND c.is_generated = 'NEVER'
		ORDER BY c.table_name, c.ordinal_position
	`;
	const map = new Map<string, string[]>();
	for (const row of rows) {
		const list = map.get(row.table_name) ?? [];
		list.push(row.column_name);
		map.set(row.table_name, list);
	}
	return map;
}

async function main() {
	const prodEnv = readEnvFile(PROD_ENV_PATH);
	const localEnv = readEnvFile(LOCAL_ENV_PATH);

	const prodUrl = process.env.PROD_DATABASE_URL ?? prodEnv.DATABASE_URL ?? prodEnv.DIRECT_URL;
	const localUrl = process.env.LOCAL_DATABASE_URL ?? localEnv.DATABASE_URL ?? localEnv.DIRECT_URL;

	if (!prodUrl) {
		throw new Error('Missing production DATABASE_URL in .env.prod (or PROD_DATABASE_URL).');
	}
	if (!localUrl) {
		throw new Error('Missing local DATABASE_URL in .env (or LOCAL_DATABASE_URL).');
	}

	assertLocalTarget(localUrl);

	console.log(`Source (prod):  ${redactUrl(prodUrl)}`);
	console.log(`Target (local): ${redactUrl(localUrl)}`);

	const prodSql = postgres(prodUrl, {
		ssl: resolvePostgresSsl(prodUrl),
		prepare: false,
		fetch_types: false,
		max: 3,
		connect_timeout: 15
	});

	const localSql = postgres(localUrl, {
		ssl: resolvePostgresSsl(localUrl),
		prepare: false,
		fetch_types: false,
		max: 3,
		connect_timeout: 10
	});

	try {
		const [prodColsMap, localColsMap] = await Promise.all([
			getPublicTableColumns(prodSql),
			getPublicTableColumns(localSql)
		]);

		const localTables = [...localColsMap.keys()].sort();
		const sharedTables = localTables.filter((t) => prodColsMap.has(t));
		const localOnlyTables = localTables.filter((t) => !prodColsMap.has(t));
		const prodOnlyTables = [...prodColsMap.keys()].filter((t) => !localColsMap.has(t)).sort();

		console.log(
			`\nSchema summary: ${sharedTables.length} shared tables, ${localOnlyTables.length} local-only, ${prodOnlyTables.length} prod-only`
		);
		if (localOnlyTables.length > 0) {
			console.log(`  Local-only (will be emptied): ${localOnlyTables.join(', ')}`);
		}
		if (prodOnlyTables.length > 0) {
			console.log(`  Prod-only (skipped): ${prodOnlyTables.join(', ')}`);
		}

		// Read all shared tables from prod first (read-only) before modifying local
		console.log('\nReading data from production...');
		const tablePayloads: Array<{
			table: string;
			columns: string[];
			jsonRows: string[];
		}> = [];

		for (const table of sharedTables) {
			const prodCols = new Set(prodColsMap.get(table)!);
			const localCols = localColsMap.get(table)!;
			const commonCols = localCols.filter((c) => prodCols.has(c));

			const missingInProd = localCols.filter((c) => !prodCols.has(c));
			const extraInProd = [...prodCols].filter((c) => !localCols.includes(c));
			if (missingInProd.length > 0 || extraInProd.length > 0) {
				console.log(
					`  Note [${table}]: ${missingInProd.length ? `local-only cols (${missingInProd.join(', ')}) will use defaults` : ''}${missingInProd.length && extraInProd.length ? '; ' : ''}${extraInProd.length ? `prod-only cols (${extraInProd.join(', ')}) skipped` : ''}`
				);
			}

			const colListSql = commonCols.map(quoteIdent).join(', ');
			const rows = await prodSql.unsafe<{ row_json: string }[]>(
				`SELECT to_jsonb(t)::text AS row_json FROM (SELECT ${colListSql} FROM "public".${quoteIdent(table)}) t`
			);

			tablePayloads.push({
				table,
				columns: commonCols,
				jsonRows: rows.map((r) => r.row_json)
			});
		}

		const totalProdRows = tablePayloads.reduce((sum, p) => sum + p.jsonRows.length, 0);
		console.log(
			`Fetched ${totalProdRows.toLocaleString()} total rows across ${sharedTables.length} tables.`
		);

		// Apply everything inside one local transaction
		console.log('\nWriting data into local database...');
		await localSql.begin(async (tx) => {
			await tx.unsafe(`SET LOCAL session_replication_role = 'replica'`);

			if (localTables.length > 0) {
				const truncateTargets = localTables.map((t) => `"public".${quoteIdent(t)}`).join(', ');
				await tx.unsafe(`TRUNCATE TABLE ${truncateTargets} RESTART IDENTITY CASCADE`);
			}

			for (const { table, columns, jsonRows } of tablePayloads) {
				if (jsonRows.length === 0) continue;

				const colListSql = columns.map(quoteIdent).join(', ');
				const tableIdent = `"public".${quoteIdent(table)}`;

				for (let i = 0; i < jsonRows.length; i += BATCH_SIZE) {
					const batchJson = `[${jsonRows.slice(i, i + BATCH_SIZE).join(',')}]`;
					await tx.unsafe(
						`INSERT INTO ${tableIdent} (${colListSql}) SELECT ${colListSql} FROM jsonb_populate_recordset(NULL::${tableIdent}, $1::text::jsonb)`,
						[batchJson]
					);
				}
			}

			// Reset any public sequences to match max column values
			const sequences = await tx<{ seq: string; tbl: string; col: string }[]>`
				SELECT
					s.relname AS seq,
					t.relname AS tbl,
					a.attname AS col
				FROM pg_class s
				JOIN pg_depend d ON d.objid = s.oid AND d.deptype = 'a'
				JOIN pg_class t ON t.oid = d.refobjid
				JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = d.refobjsubid
				JOIN pg_namespace n ON n.oid = s.relnamespace
				WHERE s.relkind = 'S' AND n.nspname = 'public'
			`;
			for (const s of sequences) {
				await tx.unsafe(
					`SELECT setval(pg_get_serial_sequence('"public".${quoteIdent(s.tbl)}', '${s.col.replace(/'/g, "''")}'), COALESCE((SELECT MAX(${quoteIdent(s.col)}) FROM "public".${quoteIdent(s.tbl)}), 1), true)`
				);
			}

			await tx.unsafe(`SET LOCAL session_replication_role = 'origin'`);
		});

		// Verify counts
		console.log('\nVerification (non-empty tables):');
		let totalLocalRows = 0;
		let mismatches = 0;
		for (const { table, jsonRows } of tablePayloads) {
			const [countRow] = await localSql.unsafe<{ count: string }[]>(
				`SELECT COUNT(*)::text AS count FROM "public".${quoteIdent(table)}`
			);
			const localCount = Number(countRow?.count ?? 0);
			totalLocalRows += localCount;
			if (localCount !== jsonRows.length) {
				console.error(`  MISMATCH ${table}: prod=${jsonRows.length}, local=${localCount}`);
				mismatches++;
			} else if (localCount > 0) {
				console.log(`  ${table}: ${localCount.toLocaleString()} rows`);
			}
		}

		if (mismatches > 0) {
			throw new Error(`Verification failed with ${mismatches} table count mismatch(es).`);
		}

		console.log(`\n✓ Done! Copied ${totalLocalRows.toLocaleString()} rows from prod to local.`);
	} finally {
		await Promise.allSettled([prodSql.end(), localSql.end()]);
	}
}

main().catch((err) => {
	console.error('\n✗ Failed to pull prod data:', err);
	process.exit(1);
});
