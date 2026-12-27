/**
 * Generates a realistic 6-week UK café till PLU product export CSV fixture.
 *
 * Usage:
 *   npx tsx scripts/seed-till-fixtures.ts
 *   npx tsx scripts/seed-till-fixtures.ts --post --url http://localhost:5173 --token <stb_till_...>
 */
import fs from 'node:fs';
import path from 'node:path';
import { generateSampleUkCafeTillCsv } from '../src/lib/domain/till-fixtures';

function getArg(flag: string): string | null {
	const idx = process.argv.indexOf(flag);
	return idx !== -1 && process.argv[idx + 1] ? process.argv[idx + 1]! : null;
}

async function main(): Promise<void> {
	const weeks = Number(getArg('--weeks') ?? '6');
	const endDate = getArg('--end-date') ?? new Date().toISOString().slice(0, 10);
	const outPath = path.resolve(
		getArg('--out') ?? 'scripts/fixtures/sample-uk-cafe-till-6weeks.csv'
	);

	const csv = generateSampleUkCafeTillCsv(endDate, Number.isFinite(weeks) ? weeks : 6);
	fs.mkdirSync(path.dirname(outPath), { recursive: true });
	fs.writeFileSync(outPath, csv, 'utf8');

	const rowCount = csv.trim().split('\n').length - 1;
	console.log(`Generated fixture: ${outPath} (${rowCount} lines, ending ${endDate})`);

	if (process.argv.includes('--post')) {
		const baseUrl = (
			getArg('--url') ??
			process.env.BETTER_AUTH_URL ??
			'http://localhost:5173'
		).replace(/\/$/, '');
		const token = getArg('--token') ?? process.env.TILL_API_TOKEN;
		if (!token) {
			throw new Error('Missing --token or TILL_API_TOKEN for --post upload.');
		}
		const res = await fetch(`${baseUrl}/api/inventory/till-plu-import`, {
			method: 'POST',
			headers: {
				'content-type': 'application/json',
				authorization: `Bearer ${token}`
			},
			body: JSON.stringify({
				rawText: csv,
				filename: path.basename(outPath),
				sourceType: 'cli_script'
			})
		});
		const body = await res.text();
		if (!res.ok) {
			throw new Error(`Upload failed (${res.status}): ${body}`);
		}
		console.log(`Uploaded to ${baseUrl}: ${body}`);
	}
}

main().catch((err) => {
	console.error('[seed-till-fixtures] Error:', err instanceof Error ? err.message : err);
	process.exit(1);
});
