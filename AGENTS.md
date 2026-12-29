# Spill The Beans (`Caf-Finance`) — Repository Engineering Guide

Synced with `C:\Source\Playbook` defaults and tailored to this stack (**SvelteKit 3**, **Svelte 5 runes**, **Drizzle ORM**, **PostgreSQL**, **Better Auth**, **Vitest**, **Playwright**).

## Engineering Defaults

- **Challenge the frame upfront:** If a simpler or sturdier solution exists, say so once upfront before implementing.
- **OS-aware shell commands:** Use `;` in Windows PowerShell 5.1 and `&&` in Linux/macOS bash/zsh.
- **British English by default:** Use UK British English (`customise`, `organise`, `colour`, `centre`, `cancelled`) in user-facing copy.
- **Clean git commits:** Imperative subject (`<= 50` chars) with body wrapped cleanly (`<= 72` chars).
- **Functional core, imperative shell:** Keep pure deterministic logic in `src/lib/core/` and `src/lib/domain/`; keep I/O, auth, and DB queries in `src/lib/server/stores/` and route handlers. Annotate unavoidable violations with `// ARCH-EXCEPTION[<maxim>]: <reason> | Plan: <remediation>`.
- **Visual identity:** Follow [GEMINI.md](./GEMINI.md) for the Deep Espresso-Pine & Botanical Sage palette and semantic status tokens.
- **CLI output compression:** Use compact flags (`--reporter=dot`, `--silent=passed-only`, `-q`) on passing checks; inspect full logs only on failure.

## Verification

Run the full verification suite before finishing:

- `npm run verify` (`svelte-check`, Prettier, ESLint, and Vitest unit + guardrail suites)
- `npx playwright test` (full E2E suite against real PostgreSQL using isolated role fixtures in `tests/e2e/fixtures.ts`)

> Mechanically enforced invariants (store-only DB boundary, WCAG 3 APCA contrast, functional core purity, bounded server `fetch()` timeouts, UI consistency rules, and `ARCH-EXCEPTION` syntax) live in `eslint.config.js`, `tests/unit/architecture-guardrails.test.ts`, and `tests/unit/ui-consistency-guardrails.test.ts`.
