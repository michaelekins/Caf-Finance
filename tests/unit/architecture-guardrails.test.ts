import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

function walk(dir: string, exts: string[], out: string[] = []): string[] {
	if (!fs.existsSync(dir)) return out;
	for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
		const full = path.join(dir, entry.name);
		if (entry.isDirectory()) walk(full, exts, out);
		else if (exts.some((ext) => entry.name.endsWith(ext))) out.push(full);
	}
	return out;
}

describe('Architecture Guardrails', () => {
	it('forbids direct node:fs imports in src/routes (encapsulate file I/O in src/lib/server/)', () => {
		const files = walk(path.resolve('src/routes'), ['.ts', '.js', '.svelte']);
		expect(files.length).toBeGreaterThan(0);
		for (const file of files) {
			const src = fs.readFileSync(file, 'utf-8');
			expect(
				/from\s+['"]node:fs(?:\/promises)?['"]/.test(src),
				`${path.relative(process.cwd(), file)} imports node:fs directly; encapsulate file I/O in src/lib/server/`
			).toBe(false);
		}
	});

	it('forbids production /api/mock/ routes in src/routes', () => {
		const files = walk(path.resolve('src/routes'), ['.ts', '.js', '.svelte']);
		expect(files.length).toBeGreaterThan(0);
		for (const file of files) {
			const rel = path.relative(process.cwd(), file).replaceAll('\\', '/');
			expect(
				rel.includes('/api/mock/'),
				`${rel} is a production mock route; intercept in the test harness instead`
			).toBe(false);
		}
	});

	it('requires bounded timeouts on all server-side fetch() calls', () => {
		const files = walk(path.resolve('src/lib/server'), ['.ts', '.js']).concat(
			walk(path.resolve('src/routes'), ['+server.ts', '+page.server.ts', '+layout.server.ts'])
		);
		expect(files.length).toBeGreaterThan(0);
		for (const file of files) {
			const src = fs.readFileSync(file, 'utf-8');
			for (const match of src.matchAll(/\bfetch\s*\(/g)) {
				const start = Math.max(0, match.index - 120);
				const window = src.slice(start, match.index + 500);
				const hasTimeout = /withTimeout\s*\(|AbortSignal\.timeout\s*\(|signal\s*:/.test(window);
				expect(
					hasTimeout,
					`${path.relative(process.cwd(), file)} has unbounded fetch(); pass signal: AbortSignal.timeout(...) or wrap in withTimeout()`
				).toBe(true);
			}
		}
	});

	it('enforces ARCH-EXCEPTION[<maxim>] format and Plan: when exceptions exist', () => {
		const files = walk(path.resolve('src'), ['.ts', '.js', '.svelte']);
		expect(files.length).toBeGreaterThan(0);
		for (const file of files) {
			const src = fs.readFileSync(file, 'utf-8');
			for (const line of src.split(/\r?\n/)) {
				if (!line.includes('ARCH-EXCEPTION')) continue;
				expect(
					/ARCH-EXCEPTION\[[^\]]+\]:\s*.+\|\s*Plan:\s*.+/.test(line),
					`${path.relative(process.cwd(), file)} has malformed ARCH-EXCEPTION; use ARCH-EXCEPTION[<maxim>]: <reason> | Plan: <remediation>`
				).toBe(true);
			}
		}
	});

	it('enforces functional core purity in src/lib/core/', () => {
		const files = walk(path.resolve('src/lib/core'), ['.ts', '.js']);
		expect(files.length).toBeGreaterThan(0);
		const forbiddenPatterns: Array<[RegExp, string]> = [
			[/\basync\b|\bPromise\b/, 'async/Promise'],
			[/\bfetch\s*\(/, 'fetch()'],
			[/from\s+['"]node:(fs|child_process|http|https|os|path)['"]/, 'Node I/O import'],
			[/import\s+(?!type\b)[^;]*from\s+['"](?:\$lib|#lib)\/server\//, 'runtime server import'],
			[
				/\b(?:Date\.now|Math\.random)\s*\(|\bnew\s+Date\s*\(\s*\)/,
				'non-deterministic clock/random'
			],
			[/\bprocess\.env\b|\bconsole\.(?:log|info|warn|error)\b/, 'process.env or console.*']
		];
		for (const file of files) {
			const src = fs.readFileSync(file, 'utf-8');
			// Strip block & line comments so JSDoc examples (e.g. "Never falls back to Date.now()") don't false-positive
			const codeOnly = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
			for (const [pattern, label] of forbiddenPatterns) {
				expect(
					pattern.test(codeOnly),
					`${path.relative(process.cwd(), file)} uses forbidden ${label} inside pure src/lib/core/`
				).toBe(false);
			}
		}
	});
});
