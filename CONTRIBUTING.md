# Contributing to Bragi

This guide covers local setup, testing, coding conventions, and the pull request process.

## Prerequisites

- **Node.js 22.18 or newer** (Bragi runs TypeScript directly using Node's native type stripping)
- **npm** (bundled with Node.js)
- **Git**
- Optional: **GitHub CLI (`gh`)** for PR status lookups, and **Playwright browsers** if you run UI end-to-end tests

## Development Setup

```sh
git clone https://github.com/Fiction000/bragi.git
cd bragi
npm ci --ignore-scripts
npm run build
```

Then start the local editor with `npm start` (`http://127.0.0.1:4317`).

`apps/desktop` is intentionally outside the root npm workspace so Electron is not downloaded during normal CLI, MCP, or editor work. To install and bundle the desktop wrapper:

```sh
npm ci --ignore-scripts --prefix apps/desktop
npm run bundle --prefix apps/desktop
```

## Repository Structure

| Path | Package / Role |
| --- | --- |
| `packages/store` | `@wle/store` — SQLite index, sync engine, path safety, source/copy adapters, outbox |
| `packages/core` | `@wle/core` — scanner, decision ledger, proposals, review-report parser, `bragi` CLI (`context`, `list`, `submit`, `connect`, `doctor`, `copy`, and more) |
| `apps/mcp` | `@wle/mcp` — stdio and local HTTP MCP server |
| `apps/editor` | `@wle/editor` — local HTTP server and React + Vite + TipTap frontend |
| `apps/desktop` | `bragi-desktop` — Electron shell around the editor and bundled MCP server |

## Running Checks and Tests

Run tests with `BRAGI_*` environment variables unset; suites that need specific settings configure isolated temporary folders themselves.

```sh
# Build the editor frontend
npm run build

# Typecheck all workspaces (@wle/store, @wle/core, @wle/editor, @wle/mcp)
npm run typecheck

# Run unit and integration tests across all workspaces and apps/desktop
npm test

# Bundle desktop server/MCP and run the isolated MCP registration smoke test
npm run bundle --prefix apps/desktop
npm run smoke:mcp --prefix apps/desktop
```

For browser end-to-end tests (requires Playwright browsers):

```sh
npx playwright install chromium
npm run test:e2e
```

To run a single test file while iterating:

```sh
node --test packages/core/test/doctor.test.ts
node --test apps/editor/test/settings.test.mjs
```

## Coding Conventions

- **Native TypeScript execution**: `packages/store`, `packages/core`, and `apps/mcp` execute directly under Node 22.18+ with `"erasableSyntaxOnly": true` and `"allowImportingTsExtensions": true`. Always include explicit `.ts` / `.mjs` extensions in relative imports and avoid non-erasable TypeScript syntax (`enum`, `namespace`, constructor parameter properties).
- **Strict typing and ESM**: All workspaces use `"type": "module"` and `"strict": true`. Keep `npm run typecheck` clean with zero errors.
- **Cross-platform compatibility**: CI runs on Ubuntu, macOS, and Windows. Use `node:path` instead of hard-coded `/` separators, avoid POSIX-only shell commands in code and tests, and handle both `LF` and `CRLF` line endings cleanly. `.gitattributes` enforces `LF` everywhere except the byte-compared Markdown corpus in `apps/editor/test/fixtures/corpus/`.
- **Core product invariant**: Only a human in the editor UI adopts or retires a decision in the ledger. Do not add MCP tools or CLI flags that write directly to the decision ledger.
- **Security and privacy hygiene**:
  - Use synthetic fixtures only (`example.com`, `example-org/sample-app`, `/path/to/vault`, invented articles). Never commit real manuscripts, personal local paths, internal hostnames, or real credentials.
  - Keep secret-containment tests using clearly labeled synthetic canary strings and never log secrets or raw environment dumps.

## Pull Request Process

1. Fork the repository and create a branch from `main`.
2. Make focused, well-scoped changes and add or update tests that cover your behavior (including regression tests for bug fixes).
3. Run `npm run build`, `npm run typecheck`, and `npm test` locally and confirm everything passes. If you touched `apps/desktop`, also run `npm run bundle --prefix apps/desktop` and `npm run smoke:mcp --prefix apps/desktop`.
4. Use clear commit messages and PR titles following Conventional Commits (e.g. `fix(core): handle Windows paths in bragi doctor`, `feat(editor): add keyboard shortcut for ledger filter`).
5. Fill out the pull request template with what changed, why, and how it was verified.
6. Ensure all 3-OS CI checks (`ubuntu-latest`, `macos-latest`, `windows-latest`) pass before requesting review.

## Security Issues

If you discover a security vulnerability, please follow [SECURITY.md](SECURITY.md) and report it privately via GitHub Security Advisories instead of opening a public issue or PR.

## License

By contributing to Bragi, you agree that your contributions will be licensed under the [MIT License](LICENSE).
