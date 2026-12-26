# AGENTS.md — bragi

Local-first web editor, CLI, MCP server, and macOS desktop app (`bragi-cms` on npm) that turns human edits into plain Markdown style rules.
Requires Node.js >=22.18 (ESM, native TypeScript type stripping).

## Commands

Run tests with `BRAGI_*` environment variables unset; tests create isolated temp dirs.

```sh
# Install & develop
npm ci --ignore-scripts
npm start                                          # local editor at http://127.0.0.1:4317

# Build, typecheck, test (mirrors .github/workflows/ci.yml)
node scripts/check-release-version.mjs --manifests-only
npm run build                                      # builds @wle/editor, then scripts/build-dist.mjs
npm run typecheck                                  # 4 workspaces + benchmarks/tsconfig.json
npm test                                           # 4 workspaces + apps/desktop + test/*.test.mjs

# Targeted / optional checks
node --test packages/core/test/<name>.test.ts      # single TS test (same pattern for store/mcp)
node --test apps/editor/test/<name>.test.mjs       # single editor test
npm run test:e2e                                   # Playwright in @wle/editor (needs Chromium)
npm run pack:smoke                                 # scripts/smoke-pack.mjs
npm run benchmark                                  # node benchmarks/run.ts
npm run release:check-version -- --tag vX.Y.Z      # manifest + monotonic tag check

# Desktop wrapper (apps/desktop, separate lockfile; run `npm run build` first)
npm ci --ignore-scripts --prefix apps/desktop
npm run bundle --prefix apps/desktop               # writes apps/desktop/bundle/
npm run smoke:mcp --prefix apps/desktop            # isolated MCP registration & get_context check
```

## Architecture

- `packages/store` (`@wle/store`) — SQLite index, sync engine, path safety, source/copy adapters, outbox.
- `packages/core` (`@wle/core`) — scanner, decision ledger, proposals, review-report parser, `bragi` CLI, JSON schemas (`packages/core/contracts/*.schema.json`).
- `apps/editor` (`@wle/editor`) — local HTTP server (`server.mjs`) and React 19 + Vite + TipTap frontend.
- `apps/mcp` (`@wle/mcp`) — stdio and local HTTP MCP server.
- `apps/desktop` (`bragi-desktop`) — Electron macOS arm64 wrapper kept out of root `workspaces` so normal work skips downloading Electron.
- `dist/` (gitignored, built by `scripts/build-dist.mjs` via `esbuild`) — `bragi.mjs`, `mcp.mjs`, `server.mjs`, `index.mjs`, `contracts/*.schema.json`, and `dist/` (copied from `apps/editor/dist`).
- `apps/desktop/bundle/` (gitignored, built by `apps/desktop/build.mjs`) — `server.mjs`, `mcp.mjs`, `cli-path.cjs`, and `dist/`.

## Non-Obvious Invariants

- **Zero runtime dependencies on `bragi-cms`**: Root `package.json` has no `dependencies` field; `scripts/build-dist.mjs` bundles workspace deps (`smol-toml`, `yaml`, `zod`, `@modelcontextprotocol/sdk`) into `dist/`.
- **Manifest version alignment**: All 6 `package.json` files (root, `packages/core`, `packages/store`, `apps/editor`, `apps/mcp`, `apps/desktop`) must share one identical SemVer version (`check-release-version.mjs --manifests-only` runs first in CI).
- **Native TypeScript execution**: `packages/store`, `packages/core`, and `apps/mcp` run directly on Node 22.18+ with `"erasableSyntaxOnly": true` and `"allowImportingTsExtensions": true`. Use explicit `.ts`/`.mjs` extensions in relative imports and avoid `enum`, `namespace`, or constructor parameter properties.
- **Human-only decision ledger**: Local-first edits convert into plain Markdown style rules and examples, and only a human in the editor UI adopts or retires a ledger decision. Keep MCP and CLI read-only with respect to the decision ledger.
- **Desktop CI isolation**: `npm ci --ignore-scripts` and `apps/desktop` bundling + `smoke:mcp` run without downloading Electron. Run root `npm run build` before `npm run bundle --prefix apps/desktop` because it copies `apps/editor/dist`.
- **Cross-platform & line endings**: CI runs on `ubuntu-latest`, `macos-latest`, and `windows-latest`. Use `node:path` and handle `LF`/`CRLF`. `.gitattributes` enforces `LF` everywhere except `apps/editor/test/fixtures/corpus/*.md` (`-text`, byte-compared including CRLF cases).

## Do Not

- Do not add runtime `dependencies` to root `package.json` or commit generated `dist/` / `apps/desktop/bundle/` outputs.
- Do not add MCP tools or CLI flags that write directly to the decision ledger.
- Do not commit real manuscripts, personal local paths, internal hostnames, or credentials (use synthetic fixtures such as `example.com` and `/path/to/vault`).
- Do not skip `prepublishOnly` checks (`npm run build && npm run typecheck && npm test`) or `bundle` + `smoke:mcp` when changing `apps/desktop`.

## Reference Docs

- Setup & conventions: [README.md](README.md), [CONTRIBUTING.md](CONTRIBUTING.md), [SECURITY.md](SECURITY.md)
- Detailed specs: [docs/reference.md](docs/reference.md), [docs/webhooks.md](docs/webhooks.md)
- CI & release pipelines: [.github/workflows/ci.yml](.github/workflows/ci.yml), [.github/workflows/release.yml](.github/workflows/release.yml)
