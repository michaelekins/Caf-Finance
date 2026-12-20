import path from 'node:path';
import { defineConfig } from 'vitest/config';

export default defineConfig({
	resolve: {
		alias: {
			$lib: path.resolve(import.meta.dirname, 'src/lib'),
			'#lib': path.resolve(import.meta.dirname, 'src/lib')
		}
	},
	test: {
		environment: 'node',
		globals: false,
		include: ['src/**/*.{test,spec}.ts', 'tests/unit/**/*.{test,spec}.ts'],
		expect: {
			requireAssertions: true
		},
		testTimeout: 15_000,
		clearMocks: true,
		restoreMocks: true
	}
});
