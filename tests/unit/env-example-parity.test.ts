import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = path.resolve(import.meta.dirname, '../..');

function collectSourceFiles(dir: string): string[] {
	const results: string[] = [];
	if (!fs.existsSync(dir)) return results;
	for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
		const full = path.join(dir, entry.name);
		if (entry.isDirectory()) {
			results.push(...collectSourceFiles(full));
		} else if (entry.isFile() && /\.(ts|js|svelte)$/.test(entry.name)) {
			results.push(full);
		}
	}
	return results;
}

describe('.env.example parity for TILL_* and INVENTORY_* env vars', () => {
	it('documents every TILL_* and INVENTORY_* env var referenced in src/ and scripts/', () => {
		const envExampleText = fs.readFileSync(path.join(ROOT, '.env.example'), 'utf8');
		const documentedKeys = new Set<string>();
		for (const line of envExampleText.split(/\r?\n/)) {
			const match = line.trim().match(/^([A-Z][A-Z0-9_]*)\s*=/);
			if (match?.[1]) documentedKeys.add(match[1]);
		}

		const files = [
			...collectSourceFiles(path.join(ROOT, 'src')),
			...collectSourceFiles(path.join(ROOT, 'scripts'))
		];

		const referenced = new Set<string>();
		const envRefRegex = /\b(?:process\.env|env)\.(TILL_[A-Z0-9_]+|INVENTORY_[A-Z0-9_]+)\b/g;

		for (const file of files) {
			const content = fs.readFileSync(file, 'utf8');
			for (const match of content.matchAll(envRefRegex)) {
				if (match[1]) referenced.add(match[1]);
			}
		}

		expect(referenced.size).toBeGreaterThan(0);
		const missing = [...referenced].filter((key) => !documentedKeys.has(key));
		expect(missing, `Missing env vars in .env.example: ${missing.join(', ')}`).toEqual([]);
	});
});
