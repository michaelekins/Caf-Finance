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

describe('UI Consistency Guardrails', () => {
	const svelteFiles = walk(path.resolve('src'), ['.svelte']);

	it('forbids thick single-side borders on rounded boxes', () => {
		expect(svelteFiles.length).toBeGreaterThan(0);
		for (const file of svelteFiles) {
			const src = fs.readFileSync(file, 'utf-8');
			// Check static class="..." attributes for rounded-(lg|xl|2xl) paired with an unprefixed border-[lrtb]-[24]
			const bad =
				/class="[^"]*\brounded-(?:lg|xl|2xl)\b[^"]*(?<![:-])\bborder-[lrtb]-[24]\b[^"]*"/.test(src);
			expect(
				bad,
				`${path.relative(process.cwd(), file)} combines rounded corners with a thick single-side border; use uniform 1px border instead`
			).toBe(false);
		}
	});

	it('forbids raw Unicode UI glyphs and emojis in Svelte templates', () => {
		const forbiddenGlyphs = /[✓✗✕⚠🚀✨✅]/u;
		expect(svelteFiles.length).toBeGreaterThan(0);
		for (const file of svelteFiles) {
			const src = fs.readFileSync(file, 'utf-8');
			expect(
				forbiddenGlyphs.test(src),
				`${path.relative(process.cwd(), file)} contains raw Unicode UI glyphs/emojis; use @lucide/svelte icons instead`
			).toBe(false);
		}
	});

	it('forbids raw text-red-600 secondary links/buttons', () => {
		expect(svelteFiles.length).toBeGreaterThan(0);
		for (const file of svelteFiles) {
			const src = fs.readFileSync(file, 'utf-8');
			expect(
				/\btext-red-600\b/.test(src),
				`${path.relative(process.cwd(), file)} uses raw text-red-600; use semantic tokens or neutral bordered pill with hover:bg-rose-50`
			).toBe(false);
		}
	});

	it('forbids legacy Svelte 4 export let syntax', () => {
		expect(svelteFiles.length).toBeGreaterThan(0);
		for (const file of svelteFiles) {
			const src = fs.readFileSync(file, 'utf-8');
			expect(
				/\bexport\s+let\b/.test(src),
				`${path.relative(process.cwd(), file)} uses legacy export let; use Svelte 5 $props() instead`
			).toBe(false);
		}
	});

	it('forbids unapproved lint or compiler suppressions across src/', () => {
		const allFiles = walk(path.resolve('src'), ['.ts', '.js', '.svelte']);
		expect(allFiles.length).toBeGreaterThan(0);
		for (const file of allFiles) {
			const src = fs.readFileSync(file, 'utf-8');
			expect(
				/(svelte-ignore|@ts-ignore|eslint-disable)/.test(src),
				`${path.relative(process.cwd(), file)} contains a compiler/lint suppression`
			).toBe(false);
		}
	});
});
