/**
 * Read-only UK EPOS / Sage / Square / Zettle PLU export drop-folder & CLI ingest script.
 *
 * Never modifies or pushes prices back to any till system.
 *
 * Usage:
 *   npx tsx scripts/till-ingest.ts --file scripts/fixtures/sample-uk-cafe-till-6weeks.csv --dry-run
 *   npx tsx scripts/till-ingest.ts --watch-dir C:\TillExports --url https://your-app.netlify.app --token stb_till_...
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { applyPluMappings, parseTillProductExport } from '../src/lib/domain/till-parser';

function getArg(flag: string): string | null {
	const idx = process.argv.indexOf(flag);
	return idx !== -1 && process.argv[idx + 1] ? process.argv[idx + 1]! : null;
}

function sha256(text: string): string {
	return createHash('sha256').update(text, 'utf8').digest('hex');
}

function printDryRunSummary(filePath: string, text: string, fallbackDate: string | null): number {
	const hash = sha256(text);
	const parsed = parseTillProductExport(text, { fallbackDate });

	console.log('\n=== Till PLU Export Dry-Run Summary ===');
	console.log(`File:          ${filePath}`);
	console.log(`SHA-256:       ${hash}`);
	console.log(
		`Delimiter:     ${parsed.delimiter === '\t' ? 'TAB' : parsed.delimiter === ';' ? 'SEMICOLON' : 'COMMA'}`
	);
	console.log(`Headers:       ${parsed.headersFound.join(', ')}`);
	console.log(`Date Range:    ${parsed.dateRangeStart ?? '—'} to ${parsed.dateRangeEnd ?? '—'}`);
	console.log(
		`Parsed Rows:   ${parsed.rows.length} (skipped ${parsed.skippedRows} footer/blank rows)`
	);

	if (parsed.errors.length > 0) {
		console.log(`Errors:        ${parsed.errors.join(' | ')}`);
		return 1;
	}

	const applied = applyPluMappings(parsed.rows, []);
	const byCat = new Map<string, number>();
	for (const r of applied.categoryDailyTotals) {
		byCat.set(r.categoryKey, (byCat.get(r.categoryKey) ?? 0) + r.unitsSold);
	}

	console.log('\nMatched Categories (auto-classified):');
	for (const [cat, units] of [...byCat.entries()].sort((a, b) => b[1] - a[1])) {
		console.log(`  - ${cat.padEnd(18)} ${String(units).padStart(6)} units`);
	}

	console.log(`\nUnmapped PLUs (${applied.unmappedPlus.length}):`);
	if (applied.unmappedPlus.length === 0) {
		console.log('  (none)');
	} else {
		for (const u of applied.unmappedPlus) {
			console.log(
				`  - ${u.rawPluName.padEnd(28)} ${u.totalUnitsSeen} units (last ${u.lastSeenDate})`
			);
		}
	}
	console.log('=======================================\n');
	return 0;
}

async function postExportFile(params: {
	baseUrl: string;
	token: string | null;
	cookie: string | null;
	filename: string;
	rawText: string;
	fallbackDate: string | null;
}): Promise<{ ok: boolean; status: number; body: string }> {
	const headers: Record<string, string> = {
		'content-type': 'application/json'
	};
	if (params.token) headers.authorization = `Bearer ${params.token}`;
	if (params.cookie) headers.cookie = params.cookie;

	const res = await fetch(`${params.baseUrl}/api/inventory/till-plu-import`, {
		method: 'POST',
		headers,
		body: JSON.stringify({
			rawText: params.rawText,
			filename: params.filename,
			fallbackDate: params.fallbackDate,
			sourceType: 'cli_script'
		})
	});
	const body = await res.text();
	return { ok: res.ok, status: res.status, body };
}

function moveSafely(srcPath: string, destDir: string): string {
	fs.mkdirSync(destDir, { recursive: true });
	const base = path.basename(srcPath);
	let dest = path.join(destDir, base);
	if (fs.existsSync(dest)) {
		const ext = path.extname(base);
		const stem = path.basename(base, ext);
		dest = path.join(destDir, `${stem}.${Date.now()}${ext}`);
	}
	fs.renameSync(srcPath, dest);
	return dest;
}

async function main(): Promise<void> {
	const fileArg = getArg('--file');
	const watchDirArg = getArg('--watch-dir');
	const dryRun = process.argv.includes('--dry-run');
	const fallbackDate = getArg('--date');
	const baseUrl = (
		getArg('--url') ??
		process.env.BETTER_AUTH_URL ??
		'http://localhost:5173'
	).replace(/\/$/, '');
	const token = getArg('--token') ?? process.env.TILL_API_TOKEN ?? null;
	const cookie = getArg('--cookie') ?? null;

	if (!fileArg && !watchDirArg) {
		console.error('Specify --file <path> or --watch-dir <folder>.');
		process.exit(1);
	}

	if (fileArg) {
		const absPath = path.resolve(fileArg);
		const rawText = fs.readFileSync(absPath, 'utf8');
		if (dryRun) {
			const code = printDryRunSummary(absPath, rawText, fallbackDate);
			process.exit(code);
		}
		if (!token && !cookie) {
			throw new Error('Provide --token <stb_till_...> (or TILL_API_TOKEN) or --dry-run.');
		}
		const result = await postExportFile({
			baseUrl,
			token,
			cookie,
			filename: path.basename(absPath),
			rawText,
			fallbackDate
		});
		if (!result.ok) {
			throw new Error(`Upload failed (${result.status}): ${result.body}`);
		}
		console.log(`[till-ingest] Uploaded ${path.basename(absPath)}: ${result.body}`);
		return;
	}

	// Watch-dir single-pass sweep (safe for Windows Task Scheduler / cron)
	const dir = path.resolve(watchDirArg!);
	const entries = fs
		.readdirSync(dir, { withFileTypes: true })
		.filter((e) => e.isFile() && /\.(csv|tsv|txt)$/i.test(e.name));

	if (entries.length === 0) {
		console.log(`[till-ingest] No export files found in ${dir}`);
		return;
	}

	const processedDir = path.join(dir, 'processed');
	const failedDir = path.join(dir, 'failed');

	for (const entry of entries) {
		const absPath = path.join(dir, entry.name);
		const rawText = fs.readFileSync(absPath, 'utf8');
		if (dryRun) {
			printDryRunSummary(absPath, rawText, fallbackDate);
			continue;
		}
		if (!token && !cookie) {
			throw new Error('Provide --token <stb_till_...> (or TILL_API_TOKEN) or --dry-run.');
		}
		try {
			const result = await postExportFile({
				baseUrl,
				token,
				cookie,
				filename: entry.name,
				rawText,
				fallbackDate
			});
			if (result.ok) {
				const moved = moveSafely(absPath, processedDir);
				console.log(`[till-ingest] OK -> ${moved} | ${result.body}`);
			} else {
				const moved = moveSafely(absPath, failedDir);
				fs.writeFileSync(`${moved}.error.log`, `HTTP ${result.status}\n${result.body}\n`, 'utf8');
				console.error(`[till-ingest] FAILED (${result.status}) -> ${moved}`);
			}
		} catch (err) {
			const moved = moveSafely(absPath, failedDir);
			fs.writeFileSync(
				`${moved}.error.log`,
				`${err instanceof Error ? err.stack || err.message : String(err)}\n`,
				'utf8'
			);
			console.error(`[till-ingest] ERROR -> ${moved}`);
		}
	}
}

main().catch((err) => {
	console.error('[till-ingest] Fatal:', err instanceof Error ? err.message : err);
	process.exit(1);
});
