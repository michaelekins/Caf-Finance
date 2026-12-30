import path from 'node:path';
import js from '@eslint/js';
import prettier from 'eslint-config-prettier';
import svelte from 'eslint-plugin-svelte';
import { defineConfig, includeIgnoreFile } from 'eslint/config';
import globals from 'globals';
import ts from 'typescript-eslint';
import wcag3 from './scripts/eslint-wcag3-apca.js';

const gitignorePath = path.resolve(import.meta.dirname, '.gitignore');

export default defineConfig(
	includeIgnoreFile(gitignorePath),
	{
		ignores: [
			'docs/**',
			'drizzle/**',
			'data/**',
			'2025-2026/**',
			'2026-2027/**',
			'98_Automation/**'
		]
	},
	js.configs.recommended,
	...ts.configs.recommended,
	...svelte.configs.recommended,
	prettier,
	...svelte.configs.prettier,
	{
		languageOptions: {
			globals: { ...globals.browser, ...globals.node }
		},
		rules: {
			'no-undef': 'off',
			'no-console': ['error', { allow: ['warn', 'error'] }],
			'svelte/no-navigation-without-resolve': 'off',
			'@typescript-eslint/no-explicit-any': 'error',
			'@typescript-eslint/consistent-type-imports': [
				'error',
				{ prefer: 'type-imports', fixStyle: 'inline-type-imports' }
			],
			'@typescript-eslint/no-unused-vars': [
				'error',
				{
					argsIgnorePattern: '^_',
					varsIgnorePattern: '^_',
					caughtErrorsIgnorePattern: '^_'
				}
			]
		}
	},
	{
		files: ['**/*.svelte', '**/*.svelte.ts', '**/*.svelte.js'],
		languageOptions: {
			parserOptions: {
				extraFileExtensions: ['.svelte'],
				parser: ts.parser
			}
		}
	},
	{
		// WCAG 3 APCA Perceptual Contrast enforced as error across the entire app
		files: ['src/**/*.{svelte,ts,js}'],
		plugins: {
			wcag3
		},
		rules: {
			'wcag3/apca-contrast': ['error', { minLc: 75 }]
		}
	},
	{
		// Store-Only DB Boundary: forbid direct DB/ORM imports outside stores, auth, and db layers
		files: ['src/**/*.{ts,js,svelte}'],
		ignores: ['src/lib/server/stores/**', 'src/lib/server/auth/**', 'src/lib/server/db/**'],
		rules: {
			'no-restricted-imports': [
				'error',
				{
					paths: [
						{
							name: 'drizzle-orm',
							message:
								'Direct Drizzle ORM imports are restricted to src/lib/server/stores/**, src/lib/server/auth/**, and src/lib/server/db/**.'
						},
						{
							name: 'postgres',
							message:
								'Direct postgres driver imports are restricted to src/lib/server/stores/**, src/lib/server/auth/**, and src/lib/server/db/**.'
						},
						{
							name: '$lib/server/db',
							message:
								'Import from a server store ($lib/server/stores/*) rather than $lib/server/db directly.'
						},
						{
							name: '#lib/server/db',
							message:
								'Import from a server store (#lib/server/stores/*) rather than #lib/server/db directly.'
						}
					],
					patterns: [
						{
							group: [
								'drizzle-orm/*',
								'$lib/server/db/*',
								'#lib/server/db/*',
								'**/server/db',
								'**/server/db/*'
							],
							message:
								'Direct DB/ORM imports are forbidden outside src/lib/server/{stores,auth,db}/**.'
						}
					]
				}
			]
		}
	},
	{
		// Functional Core Purity & Isolation (Playbook deterministic-guardrails Layer A)
		files: ['src/lib/core/**/*.{ts,js}'],
		rules: {
			'no-restricted-imports': [
				'error',
				{
					paths: [
						{ name: 'svelte', message: 'src/lib/core/** must remain framework-agnostic.' },
						{
							name: 'drizzle-orm',
							message: 'src/lib/core/** must not import DB/ORM modules.'
						},
						{ name: 'postgres', message: 'src/lib/core/** must not import DB drivers.' },
						{ name: 'node:fs', message: 'src/lib/core/** must not perform filesystem I/O.' },
						{
							name: 'node:child_process',
							message: 'src/lib/core/** must not spawn child processes.'
						},
						{ name: 'node:http', message: 'src/lib/core/** must not perform network I/O.' },
						{ name: 'node:https', message: 'src/lib/core/** must not perform network I/O.' },
						{ name: 'node:os', message: 'src/lib/core/** must not access OS APIs.' },
						{ name: 'node:path', message: 'src/lib/core/** must not access filesystem paths.' }
					],
					patterns: [
						{
							group: ['$lib/server/*', '#lib/server/*', '$app/*', '$env/*', 'svelte/*'],
							message: 'src/lib/core/** must remain pure and isolated from server/framework layers.'
						}
					]
				}
			],
			'no-restricted-syntax': [
				'error',
				{
					selector: 'FunctionDeclaration[async=true]',
					message: 'src/lib/core/** must be synchronous (no async functions).'
				},
				{
					selector: 'FunctionExpression[async=true]',
					message: 'src/lib/core/** must be synchronous (no async functions).'
				},
				{
					selector: 'ArrowFunctionExpression[async=true]',
					message: 'src/lib/core/** must be synchronous (no async functions).'
				},
				{
					selector: "NewExpression[callee.name='Promise']",
					message: 'src/lib/core/** must be synchronous (no Promise constructors).'
				},
				{
					selector: "CallExpression[callee.name='fetch']",
					message: 'src/lib/core/** must not call fetch().'
				},
				{
					selector: "NewExpression[callee.name='Date'][arguments.length=0]",
					message:
						'src/lib/core/** must not read wall-clock time via new Date(); pass a clock/date.'
				},
				{
					selector: "CallExpression[callee.object.name='Date'][callee.property.name='now']",
					message: 'src/lib/core/** must not call Date.now(); pass a clock/timestamp.'
				},
				{
					selector: "CallExpression[callee.object.name='Math'][callee.property.name='random']",
					message: 'src/lib/core/** must not call Math.random(); pass a deterministic seed.'
				},
				{
					selector: "MemberExpression[object.name='process'][property.name='env']",
					message: 'src/lib/core/** must not read process.env; pass configuration explicitly.'
				}
			]
		}
	},
	{
		// Root Layout Isolation: keep root +layout.server.ts free of slow AI/scanner/storage services
		files: ['src/routes/+layout.server.ts'],
		rules: {
			'no-restricted-imports': [
				'error',
				{
					patterns: [
						{
							group: [
								'**/bank-statement-importer*',
								'**/contract-extractor*',
								'**/dext-importer*',
								'**/document-scanner*',
								'**/invoice-storage*',
								'**/rota-ai*',
								'**/zread-scanner*'
							],
							message:
								'Root +layout.server.ts must not import slow external AI/scanner/storage services.'
						}
					]
				}
			]
		}
	},
	{
		// Allow console output in tests and CLI scripts, but keep strict typing (no-explicit-any stays error)
		files: ['**/*.test.ts', '**/*.spec.ts', 'tests/**/*.ts', 'scripts/**/*.{ts,js,mjs}'],
		rules: {
			'no-console': 'off'
		}
	}
);
