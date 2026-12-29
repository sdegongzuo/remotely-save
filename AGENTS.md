# AGENTS.md

Obsidian sync plugin (`remotely-save`, desktop + mobile single-file bundle).

## Verification Gate

Run every check before finishing any code change:

- `npm test` — all Mocha suites (`tests/**/*.ts`, `pro/tests/**/*.ts`) pass; add unit tests for new or modified logic.
- `npx tsc --noEmit --skipLibCheck` — zero TypeScript errors.
- `npm run build2` — production esbuild bundle (`main.js`, all 12 providers); use this rather than legacy webpack `npm run build`.
- `npm run build:s3` — S3-only bundle (`main.s3.js`); run whenever modifying providers, `esbuild.config.mjs`, `main.ts`, `settings.ts`, or `pro/src/sync.ts`.
- `npx @biomejs/biome check <touched-files>` — formatting and lint clean.

## Invariants

- **Persistence compatibility**: Keep existing `data.json` field names, obfuscation format, and IndexedDB store/key layouts backward-compatible across upgrades.
- **Cipher immutability**: Preserve exact OpenSSL and RClone ciphertext formats and key derivation algorithms; optimize implementation and concurrency only.
- **Startup cold path**: Obsidian mobile loads a single `main.js`. Keep top-level startup free of cloud SDK evaluation, settings UI evaluation, disk writes (`loadSettings()` writes only when dirty), and blocking IndexedDB I/O (`onload()` defers DB/status/cleanup to `onLayoutReady` and `ensureDBReady()`).
  - Pure default configs live in `src/defaultConfigs.ts`.
  - Providers load lazily in `src/fsGetter.ts`; settings UI loads lazily via `src/settingsTab.ts`.
- **Node testability**: `obsidian` has only type definitions in `node_modules` (runtime external). Any module imported by unit tests (e.g. `src/s3Client.ts`, `src/i18n.ts`, `src/encryptRClone.worker.ts`) must access `obsidian` or browser globals (`self`, `DOMParser`) lazily or behind runtime guards.
- **Package manager**: Prefer `pnpm` for dependency management.

## Context Pointers

- **Module boundaries & folder conventions** (purity outside `main.ts`, `misc.ts` leaf rule, trailing-`/` folder keys): read `docs/code_design.md`.
- **Remote storage & sync metadata design** (no remote sidecar metadata files; local `prevSync` tracking): read `docs/minimal_intrusive_design.md`.
- **Mobile / WebView dependency constraints** (browser-compatible packages only, no Node.js runtime built-ins): read `docs/browser_env_no_nodejs.md`.
