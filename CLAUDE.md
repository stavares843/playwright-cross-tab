# CLAUDE.md

Playwright helpers and a `tabs` fixture for cross-tab consistency tests: act in one tab, check that the other tab follows.

## Commands

- `npm run build` cleans `dist/` and compiles `src/` with `tsc -p tsconfig.json`.
- `npm run typecheck` type-checks the specs and config with `tsc -p tsconfig.test.json`.
- `npm test` runs build, typecheck, then `playwright test` (Chromium only, specs in `test/`).
- `npm run test:stress` repeats the `@deadline` specs 25 times on 8 workers.
- `npm run demo` starts the demo notes app in `test/demo`.
- There is no lint script.

## CI

- `.github/workflows/ci.yml` runs on push to `main` and on pull requests.
- Matrix: Node 20, 22 and 24.
- Steps: `npm ci`, install Chromium (cached by Playwright version), `npm test`.

## Release

- Published to npm as `playwright-cross-tab` (0.1.0 on 2026-12-08, from her account). No release workflow yet.
- `prepublishOnly` runs `npm test`.

## Rules

- Source is TypeScript in `src/`. Do not edit `dist/`.
- The package ships both CommonJS (`src/index.ts`) and ESM (`src/index.mts`) entry points. Keep both exports in sync.
- The demo app in `test/demo` stays plain JavaScript.
- The suite runs every scenario against each demo `?mode=`. Scenarios must pass on `fixed`, `focus-only` and `broadcast` and fail on the buggy modes.
