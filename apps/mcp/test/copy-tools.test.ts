import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import {
  deriveCatalogId,
  deriveEntryId,
  getOrCreateDraftChangeSet,
  openStore,
  replaceCopyEntriesIndex,
  sha256Hex,
  transitionCopyChangeSet,
  upsertCopyCatalogIndex,
  upsertCopyChange,
  COPY_ENTRY_FLAG_STALE,
  COPY_ENTRY_FLAG_UNTRANSLATED,
} from '@wle/store';
import { createStoreAccess } from '../src/store-access.ts';
import { registerTools } from '../src/tools.ts';

const mcpPkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8')) as { version: string };
const WORKSPACE_KEY = 'c'.repeat(32);
const NOW = '2026-12-12T00:00:00.000Z';
const LEGACY = ['get_candidates', 'get_context', 'get_draft', 'get_recurrence', 'list_drafts', 'propose_decision', 'submit_draft'];
const AGENT = ['get_user_edits_since', 'list_docs', 'propose_decision_v2', 'propose_patch', 'read_doc_ast', 'record_review_result'];
const COPY = ['get_copy_changes', 'list_copy_catalogs', 'read_copy_catalog', 'report_copy_writeback', 'submit_copy_snapshot'];

// Valid 1x1 transparent PNG
const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
);

const closers = new WeakMap<TestContext, Array<() => unknown>>();
const onClose = (t: TestContext, close: () => unknown) => closers.get(t)!.push(close);

async function setup(t: TestContext) {
  const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'wle-mcp-copy-')));
  closers.set(t, []);
  t.after(async () => {
    for (const close of closers.get(t)!.reverse()) await close();
    await rm(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  });
  const drafts = path.join(dir, 'drafts');
  const stateDir = path.join(dir, 'state');
  await mkdir(drafts, { recursive: true });
  const store = openStore({ stateDir, workspaceKey: WORKSPACE_KEY });
  store.close();
  return { dir, drafts, stateDir };
}

async function connectStdio(t: TestContext, args: string[], extraEnv: Record<string, string>) {
  const env = Object.fromEntries(Object.entries(process.env).filter((e): e is [string, string] => typeof e[1] === 'string' && !e[0].startsWith('BRAGI_')));
  const client = new Client({ name: 'test', version: '0' });
  await client.connect(new StdioClientTransport({ command: 'node', args: [path.resolve('src/server.ts'), ...args], env: { ...env, ...extraEnv }, stderr: 'pipe' }));
  onClose(t, () => client.close());
  return client;
}

async function connectInMemory(t: TestContext, env: NodeJS.ProcessEnv, draftsRoot: string) {
  const access = createStoreAccess({ env, draftsRoot });
  const server = new McpServer({ name: 'writing-local-editor', version: mcpPkg.version });
  registerTools(server, { options: { draftsRoot }, store: access });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  const client = new Client({ name: 'test', version: '0' });
  await client.connect(clientSide);
  onClose(t, async () => { await client.close(); access.close(); });
  return client;
}

type Result = { isError?: boolean; content: { text: string }[]; structuredContent?: any };
const call = async (client: Client, name: string, args: Record<string, unknown>) => (await client.callTool({ name, arguments: args })) as Result;
const ok = (r: Result) => { assert.ok(!r.isError, r.content[0].text); assert.deepEqual(JSON.parse(r.content[0].text), r.structuredContent); return r.structuredContent; };
const errorOf = (r: Result) => { assert.equal(r.isError, true, r.content[0].text); assert.equal(r.structuredContent, undefined); return JSON.parse(r.content[0].text).error; };

function makeSnapshotCatalog(overrides: Record<string, unknown> = {}) {
  const literal1 = 'プロフィールと連絡先へ';
  const literal2 = '404 の案内文';
  return {
    schema: 'bragi.copy-catalog/1',
    label: 'sample-site',
    adapter: 'snapshot',
    source_language: 'ja',
    locales: ['ja'],
    base: {
      kind: 'snapshot',
      snapshot_id: '',
      repo_sha: '8d14070',
      submitted_by: 'copy-agent',
      submitted_at: NOW,
    },
    groups: [
      { id: 'home', label: 'トップ', order: 0 },
      { id: 'error', label: 'エラー', order: 1 },
    ],
    entries: [
      {
        label: 'トップ・プロフィールへのリンク',
        group: 'home',
        locales: { ja: { unit: { value: literal1, state: 'translated', pointer: '' }, pointer: '' } },
        placeholders: [],
        sourceRef: {
          kind: 'code',
          file: 'src/pages/index.astro',
          line: 82,
          column: 82,
          end_line: 82,
          end_column: 93,
          literal_hash: sha256Hex(literal1),
          context_before: '<span>',
          context_after: '</span>',
          quote: 'jsx_text',
        },
      },
      {
        label: '404 の案内文',
        group: 'error',
        locales: { ja: { unit: { value: literal2, state: 'new', pointer: '' }, pointer: '' } },
        placeholders: [],
        sourceRef: {
          kind: 'code',
          file: 'src/pages/404.astro',
          line: 32,
          column: 10,
          end_line: 32,
          end_column: 25,
          literal_hash: sha256Hex(literal2),
          context_before: '<p>',
          context_after: '</p>',
          quote: 'jsx_text',
        },
      },
    ],
    ...overrides,
  };
}

test('real stdio MCP server exposes 17 tools with store and 6 identical LEGACY tools without store; no forbidden names', async t => {
  const w = await setup(t);
  const args = ['--drafts-root', w.drafts];
  const withStore = await connectStdio(t, args, { BRAGI_STORE_DIR: w.stateDir, BRAGI_WORKSPACE_KEY: WORKSPACE_KEY });
  const tools = (await withStore.listTools()).tools;
  assert.equal(tools.length, 18);
  assert.deepEqual(tools.map(x => x.name).sort(), [...LEGACY, ...AGENT, ...COPY].sort());

  for (const name of tools.map(x => x.name)) {
    assert.doesNotMatch(name, /adopt|reject|retire|ledger|decide/, name);
  }
  for (const name of ['list_copy_catalogs', 'read_copy_catalog', 'get_copy_changes']) {
    assert.equal(tools.find(x => x.name === name)!.annotations?.readOnlyHint, true, name);
  }
  for (const name of ['submit_copy_snapshot', 'report_copy_writeback']) {
    assert.deepEqual(
      tools.find(x => x.name === name)!.annotations,
      { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      name,
    );
  }
  assert.ok(COPY.every(name => tools.find(x => x.name === name)!.outputSchema?.type === 'object'));

  const withoutStore = await connectStdio(t, args, {});
  const plainTools = (await withoutStore.listTools()).tools;
  assert.equal(plainTools.length, 7);
  assert.deepEqual(plainTools.map(x => x.name).sort(), LEGACY);
  assert.deepEqual(tools.filter(x => LEGACY.includes(x.name)), plainTools);
});

test('submit_copy_snapshot over stdio: idempotency, superseding, screenshot blob storage, list and read', async t => {
  const w = await setup(t);
  const client = await connectStdio(t, ['--drafts-root', w.drafts], { BRAGI_STORE_DIR: w.stateDir, BRAGI_WORKSPACE_KEY: WORKSPACE_KEY });

  const catalog = makeSnapshotCatalog();
  const submitArgs = {
    source_key: 'sample-site',
    repo_sha: '8d14070',
    catalog,
    author_agent: 'copy-agent',
    idempotency_key: 'snap-sample-0001',
    screenshots: [
      { shot_ref: 'home@ja-light', mime: 'image/png', base64: PNG_1X1.toString('base64') },
    ],
  };

  const first = ok(await call(client, 'submit_copy_snapshot', submitArgs));
  assert.equal(first.created, true);
  assert.match(first.snapshot_id, /^cs_[0-9A-HJKMNP-TV-Z]{26}$/);
  assert.equal(first.catalog_id, deriveCatalogId('sample-site', 'snapshot'));
  assert.deepEqual(first.superseded ?? [], []);

  // Screenshot saved content-addressed in copy-shots/<sha256> and registered in state.copy_shots
  const pngSha = sha256Hex(PNG_1X1);
  const blobPath = path.join(w.stateDir, 'copy-shots', pngSha);
  assert.equal((await stat(blobPath)).size, PNG_1X1.byteLength);
  assert.deepEqual(await readFile(blobPath), PNG_1X1);

  // Idempotent retry: same key + same payload => created: false, still 1 row
  const retry = ok(await call(client, 'submit_copy_snapshot', submitArgs));
  assert.equal(retry.created, false);
  assert.equal(retry.snapshot_id, first.snapshot_id);
  assert.equal(retry.catalog_id, first.catalog_id);

  // Same key + different payload => IDEMPOTENCY_CONFLICT
  const conflict = errorOf(await call(client, 'submit_copy_snapshot', {
    ...submitArgs,
    repo_sha: '9999999',
  }));
  assert.equal(conflict.code, 'IDEMPOTENCY_CONFLICT');

  // Verify 1 snapshot row and 1 shot row in SQLite
  const store = openStore({ stateDir: w.stateDir, workspaceKey: WORKSPACE_KEY });
  onClose(t, () => store.close());
  assert.equal((store.db.prepare('SELECT count(*) AS n FROM state.copy_snapshots').get() as { n: number }).n, 1);
  const shotRow = store.db.prepare('SELECT * FROM state.copy_shots WHERE sha256 = ?').get(pngSha) as Record<string, unknown>;
  assert.equal(shotRow.origin, 'snapshot');
  assert.equal(shotRow.mime, 'image/png');
  assert.equal(shotRow.blob_ref, `copy-shots/${pngSha}`);

  // New snapshot with new key supersedes previous active snapshot
  const second = ok(await call(client, 'submit_copy_snapshot', {
    ...submitArgs,
    repo_sha: '1234abc',
    idempotency_key: 'snap-sample-0002',
  }));
  assert.equal(second.created, true);
  assert.deepEqual(second.superseded, [first.snapshot_id]);

  // Also index a structured xcstrings catalog to verify list_copy_catalogs merges both
  const xcCatId = deriveCatalogId('sample-ios', 'SampleApp/Localizable.xcstrings');
  upsertCopyCatalogIndex(store, {
    catalog_id: xcCatId,
    source_key: 'sample-ios',
    adapter: 'xcstrings',
    file_rel: 'SampleApp/Localizable.xcstrings',
    content_hash: 'a'.repeat(64),
    git_sha: 'e16f7a6',
    entry_count: 1,
    meta_json: JSON.stringify({ label: 'サンプルアプリ', sourceLanguage: 'en', locales: ['ja', 'en'], version: '1.0', entry_count: 1, eol: 'lf', trailing_newline: true, drift_ranges: [] }),
  });
  const xcEntryId = deriveEntryId(xcCatId, ['strings', 'Settings']);
  replaceCopyEntriesIndex(store, xcCatId, [{
    entry_id: xcEntryId,
    ord: 0,
    path_json: JSON.stringify(['strings', 'Settings']),
    label: 'Settings',
    group_id: 'settings',
    entry_hash: 'b'.repeat(64),
    byte_start: 10,
    byte_end: 80,
    line_start: 5,
    locales_json: JSON.stringify({ ja: { unit: { value: '設定', state: 'translated', pointer: '/strings/Settings/localizations/ja/stringUnit/value' }, pointer: '/strings/Settings/localizations/ja' } }),
    placeholders_json: '[]',
    meta_json: JSON.stringify({ extractionState: 'stale', has_substitutions: false, has_device_variations: false, unknown_keys: [], source_language_missing: true, style: { colon: ' : ', indent_unit: 2, entry_indent: 4 } }),
    flags: COPY_ENTRY_FLAG_STALE | COPY_ENTRY_FLAG_UNTRANSLATED,
    search_text: 'Settings 設定',
  }]);

  const listedAll = ok(await call(client, 'list_copy_catalogs', {}));
  assert.equal(listedAll.items.length, 2);
  assert.equal(listedAll.next_cursor, null);

  const listedSnap = ok(await call(client, 'list_copy_catalogs', { adapter: 'snapshot' }));
  assert.deepEqual(listedSnap.items.map((i: any) => i.catalog_id), [first.catalog_id]);
  assert.equal(listedSnap.items[0].base.snapshot_id, second.snapshot_id);

  // Pagination on list_copy_catalogs
  const page1 = ok(await call(client, 'list_copy_catalogs', { limit: 1 }));
  assert.equal(page1.items.length, 1);
  assert.ok(page1.next_cursor);
  const page2 = ok(await call(client, 'list_copy_catalogs', { limit: 1, cursor: page1.next_cursor }));
  assert.equal(page2.items.length, 1);
  assert.equal(page2.next_cursor, null);

  // read_copy_catalog on snapshot with group, query, limit/cursor
  const readAll = ok(await call(client, 'read_copy_catalog', { catalog_id: first.catalog_id }));
  assert.equal(readAll.catalog.entries.length, 2);
  assert.equal(readAll.next_cursor, null);

  const readGroup = ok(await call(client, 'read_copy_catalog', { catalog_id: first.catalog_id, group: 'home' }));
  assert.equal(readGroup.catalog.entries.length, 1);
  assert.equal(readGroup.catalog.entries[0].group, 'home');

  const readQuery = ok(await call(client, 'read_copy_catalog', { catalog_id: first.catalog_id, query: '404' }));
  assert.equal(readQuery.catalog.entries.length, 1);

  const readPaged = ok(await call(client, 'read_copy_catalog', { catalog_id: first.catalog_id, limit: 1 }));
  assert.equal(readPaged.catalog.entries.length, 1);
  assert.ok(readPaged.next_cursor);
  const readPaged2 = ok(await call(client, 'read_copy_catalog', { catalog_id: first.catalog_id, limit: 1, cursor: readPaged.next_cursor }));
  assert.equal(readPaged2.catalog.entries.length, 1);
  assert.equal(readPaged2.next_cursor, null);

  // read_copy_catalog on indexed xcstrings with only=stale
  const readStale = ok(await call(client, 'read_copy_catalog', { catalog_id: xcCatId, only: 'stale' }));
  assert.equal(readStale.catalog.entries.length, 1);
  assert.equal(readStale.catalog.entries[0].id, xcEntryId);

  // Unknown catalog => NOT_FOUND
  const missing = errorOf(await call(client, 'read_copy_catalog', { catalog_id: 'cat_0000000000000000' }));
  assert.equal(missing.code, 'NOT_FOUND');
});

test('submit_copy_snapshot rejects >2 MiB payload, path traversal, duplicate entries, and SVG/spoofed screenshots', async t => {
  const w = await setup(t);
  const client = await connectInMemory(t, { BRAGI_STORE_DIR: w.stateDir, BRAGI_WORKSPACE_KEY: WORKSPACE_KEY }, w.drafts);

  // 1. Over 2 MiB catalog payload => TOO_LARGE
  const hugeEntries = Array.from({ length: 700 }, (_, i) => ({
    label: `entry-${i}`,
    group: 'bulk',
    locales: { ja: { unit: { value: 'あ'.repeat(1200), state: 'translated', pointer: '' }, pointer: '' } },
    placeholders: [],
    sourceRef: {
      kind: 'code',
      file: `src/page-${i}.astro`,
      line: i + 1,
      column: 1,
      end_line: i + 1,
      end_column: 10,
      literal_hash: sha256Hex(`val-${i}`),
      context_before: '',
      context_after: '',
      quote: '"',
    },
  }));
  const tooLarge = errorOf(await call(client, 'submit_copy_snapshot', {
    source_key: 'huge-app',
    repo_sha: 'abcdef1',
    catalog: makeSnapshotCatalog({ entries: hugeEntries }),
    author_agent: 'copy-agent',
    idempotency_key: 'snap-huge-0001',
  }));
  assert.equal(tooLarge.code, 'TOO_LARGE');

  // 2. Path traversal in sourceRef.file => SCHEMA_INVALID
  for (const badFile of ['../secret.astro', '/etc/passwd', 'src\\win.astro']) {
    const baseCat = makeSnapshotCatalog();
    baseCat.entries[0].sourceRef.file = badFile;
    const badPath = errorOf(await call(client, 'submit_copy_snapshot', {
      source_key: 'sample-site',
      repo_sha: '8d14070',
      catalog: baseCat,
      author_agent: 'copy-agent',
      idempotency_key: `snap-path-${sha256Hex(badFile).slice(0, 8)}`,
    }));
    assert.equal(badPath.code, 'SCHEMA_INVALID', badFile);
  }

  // 3. SVG screenshot (both declared image/svg+xml and spoofed as image/png) => SCHEMA_INVALID
  const svgBytes = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>', 'utf8');
  for (const mime of ['image/svg+xml', 'image/png']) {
    const badShot = errorOf(await call(client, 'submit_copy_snapshot', {
      source_key: 'sample-site',
      repo_sha: '8d14070',
      catalog: makeSnapshotCatalog(),
      author_agent: 'copy-agent',
      idempotency_key: `snap-svg-${mime.replace(/[^a-z]/g, '')}`,
      screenshots: [{ shot_ref: 'evil', mime, base64: svgBytes.toString('base64') }],
    }));
    assert.equal(badShot.code, 'SCHEMA_INVALID', mime);
  }

  // 4. Screenshot > 2 MiB => TOO_LARGE
  const bigPng = Buffer.concat([PNG_1X1, Buffer.alloc(2 * 1024 * 1024 + 16)]);
  const tooBigShot = errorOf(await call(client, 'submit_copy_snapshot', {
    source_key: 'sample-site',
    repo_sha: '8d14070',
    catalog: makeSnapshotCatalog(),
    author_agent: 'copy-agent',
    idempotency_key: 'snap-bigshot-0001',
    screenshots: [{ shot_ref: 'huge', mime: 'image/png', base64: bigPng.toString('base64') }],
  }));
  assert.equal(tooBigShot.code, 'TOO_LARGE');

  // 5. Duplicate entry (same file + line + literal_hash) => SCHEMA_INVALID
  const dupCat = makeSnapshotCatalog();
  dupCat.entries.push(structuredClone(dupCat.entries[0]));
  const dupRes = errorOf(await call(client, 'submit_copy_snapshot', {
    source_key: 'sample-site',
    repo_sha: '8d14070',
    catalog: dupCat,
    author_agent: 'copy-agent',
    idempotency_key: 'snap-dup-0001',
  }));
  assert.equal(dupRes.code, 'SCHEMA_INVALID');

  // 6. Mismatched MIME (PNG bytes declared as image/jpeg) => SCHEMA_INVALID
  const mimeMismatch = errorOf(await call(client, 'submit_copy_snapshot', {
    source_key: 'sample-site',
    repo_sha: '8d14070',
    catalog: makeSnapshotCatalog(),
    author_agent: 'copy-agent',
    idempotency_key: 'snap-mismatch-0001',
    screenshots: [{ shot_ref: 'mismatch', mime: 'image/jpeg', base64: PNG_1X1.toString('base64') }],
  }));
  assert.equal(mimeMismatch.code, 'SCHEMA_INVALID');

  // 7. More than 200 screenshots => TOO_LARGE
  const pngB64 = PNG_1X1.toString('base64');
  const tooManyShots = errorOf(await call(client, 'submit_copy_snapshot', {
    source_key: 'sample-site',
    repo_sha: '8d14070',
    catalog: makeSnapshotCatalog(),
    author_agent: 'copy-agent',
    idempotency_key: 'snap-manyshots-0001',
    screenshots: Array.from({ length: 201 }, (_, i) => ({ shot_ref: `s-${i}`, mime: 'image/png', base64: pngB64 })),
  }));
  assert.equal(tooManyShots.code, 'TOO_LARGE');

  // Verify nothing was saved in state.copy_snapshots or state.copy_shots
  const store = openStore({ stateDir: w.stateDir, workspaceKey: WORKSPACE_KEY });
  onClose(t, () => store.close());
  assert.equal((store.db.prepare('SELECT count(*) AS n FROM state.copy_snapshots').get() as { n: number }).n, 0);
  assert.equal((store.db.prepare('SELECT count(*) AS n FROM state.copy_shots').get() as { n: number }).n, 0);
});

test('get_copy_changes -> report_copy_writeback round-trip: idempotency, conflict, failed on all-skipped, and draft isolation', async t => {
  const w = await setup(t);
  const client = await connectStdio(t, ['--drafts-root', w.drafts], { BRAGI_STORE_DIR: w.stateDir, BRAGI_WORKSPACE_KEY: WORKSPACE_KEY });

  const snap = ok(await call(client, 'submit_copy_snapshot', {
    source_key: 'sample-site',
    repo_sha: '8d14070',
    catalog: makeSnapshotCatalog(),
    author_agent: 'copy-agent',
    idempotency_key: 'snap-wb-0001',
  }));
  const read = ok(await call(client, 'read_copy_catalog', { catalog_id: snap.catalog_id }));
  const entry = read.catalog.entries[0];

  const store = openStore({ stateDir: w.stateDir, workspaceKey: WORKSPACE_KEY });
  onClose(t, () => store.close());

  // Draft change set is NOT returned by get_copy_changes
  const { change_set: cs } = getOrCreateDraftChangeSet(store, {
    catalog_id: snap.catalog_id,
    adapter: 'snapshot',
    base_kind: 'snapshot',
    base_ref: snap.snapshot_id,
    base_git_sha: '8d14070',
    note: 'プロフィール導線を整える',
  });
  upsertCopyChange(store, {
    change_set_id: cs.change_set_id,
    entry_id: entry.id,
    locale: 'ja',
    before_value: 'プロフィールと連絡先へ',
    after_value: 'プロフィールと連絡先',
    base_entry_hash: entry.entry_hash,
    source_ref_json: JSON.stringify(entry.sourceRef),
    check_json: JSON.stringify({ blocking: [], warnings: [] }),
  });

  const beforeSubmit = ok(await call(client, 'get_copy_changes', { catalog_id: snap.catalog_id }));
  assert.equal(beforeSubmit.change_sets.length, 0, 'draft change sets are hidden from external agents');

  // read_copy_catalog with only=changed sees draft changes; only=untranslated sees 'new' entries
  const readChanged = ok(await call(client, 'read_copy_catalog', { catalog_id: snap.catalog_id, only: 'changed' }));
  assert.deepEqual(readChanged.catalog.entries.map((e: any) => e.id), [entry.id]);
  const readUntranslated = ok(await call(client, 'read_copy_catalog', { catalog_id: snap.catalog_id, only: 'untranslated' }));
  assert.equal(readUntranslated.catalog.entries.length, 1);
  assert.equal(readUntranslated.catalog.entries[0].group, 'error');

  // Calling report_copy_writeback on a draft is refused
  const onDraft = errorOf(await call(client, 'report_copy_writeback', {
    change_set_id: cs.change_set_id,
    author_agent: 'copy-agent',
    applied: [entry.id],
    skipped: [],
    idempotency_key: 'wb-draft-0001',
  }));
  assert.equal(onDraft.code, 'SCHEMA_INVALID');

  // Submit the change set
  transitionCopyChangeSet(store, { change_set_id: cs.change_set_id, to: 'submitted', mode: 'webhook' });

  const afterSubmit = ok(await call(client, 'get_copy_changes', { catalog_id: snap.catalog_id, status: 'submitted' }));
  assert.equal(afterSubmit.change_sets.length, 1);
  assert.equal(afterSubmit.change_sets[0].change_set_id, cs.change_set_id);
  assert.equal(afterSubmit.change_sets[0].changes.length, 1);
  assert.equal(afterSubmit.change_sets[0].changes[0].after_value, 'プロフィールと連絡先');

  // Report writeback success
  const wbArgs = {
    change_set_id: cs.change_set_id,
    author_agent: 'copy-agent',
    pr_url: 'https://github.com/example/sample-site/pull/99',
    commit_sha: 'deadbeef',
    applied: [entry.id],
    skipped: [],
    idempotency_key: 'wb-apply-0001',
  };
  const wb1 = ok(await call(client, 'report_copy_writeback', wbArgs));
  assert.deepEqual(wb1, { status: 'written_back', recorded: true });

  // Verify DB state and external edit event
  const csRow = store.db.prepare('SELECT status, pr_url, result_json FROM state.copy_change_sets WHERE change_set_id = ?').get(cs.change_set_id) as Record<string, string>;
  assert.equal(csRow.status, 'written_back');
  assert.equal(csRow.pr_url, wbArgs.pr_url);
  assert.deepEqual(JSON.parse(csRow.result_json).applied, [entry.id]);

  const events1 = store.db.prepare('SELECT kind, actor, pairs_json FROM state.copy_edit_events WHERE change_set_id = ?').all(cs.change_set_id) as Array<Record<string, string>>;
  assert.equal(events1.length, 1);
  assert.equal(events1[0].kind, 'written_back');
  assert.equal(events1[0].actor, 'external');

  // Idempotent retry => { status: 'written_back', recorded: false } and NO duplicate event
  const wbRetry = ok(await call(client, 'report_copy_writeback', wbArgs));
  assert.deepEqual(wbRetry, { status: 'written_back', recorded: false });
  const events2 = store.db.prepare('SELECT count(*) AS n FROM state.copy_edit_events WHERE change_set_id = ?').get(cs.change_set_id) as { n: number };
  assert.equal(events2.n, 1);

  // Same key + different payload => IDEMPOTENCY_CONFLICT
  const wbConflict = errorOf(await call(client, 'report_copy_writeback', {
    ...wbArgs,
    pr_url: 'https://github.com/example/sample-site/pull/100',
  }));
  assert.equal(wbConflict.code, 'IDEMPOTENCY_CONFLICT');

  // All-skipped => transitions to 'failed'
  const { change_set: cs2 } = getOrCreateDraftChangeSet(store, {
    catalog_id: snap.catalog_id,
    adapter: 'snapshot',
    base_kind: 'snapshot',
    base_ref: snap.snapshot_id,
    base_git_sha: '8d14070',
  });
  upsertCopyChange(store, {
    change_set_id: cs2.change_set_id,
    entry_id: entry.id,
    locale: 'ja',
    before_value: 'プロフィールと連絡先へ',
    after_value: '別の案',
    base_entry_hash: entry.entry_hash,
    source_ref_json: JSON.stringify(entry.sourceRef),
    check_json: JSON.stringify({ blocking: [], warnings: [] }),
  });
  transitionCopyChangeSet(store, { change_set_id: cs2.change_set_id, to: 'submitted', mode: 'webhook' });

  const wbFail = ok(await call(client, 'report_copy_writeback', {
    change_set_id: cs2.change_set_id,
    author_agent: 'copy-agent',
    applied: [],
    skipped: [{ entry_id: entry.id, reason: 'literal_hash mismatch' }],
    idempotency_key: 'wb-fail-0001',
  }));
  assert.deepEqual(wbFail, { status: 'failed', recorded: true });
  const wbFailRetry = ok(await call(client, 'report_copy_writeback', {
    change_set_id: cs2.change_set_id,
    author_agent: 'copy-agent',
    applied: [],
    skipped: [{ entry_id: entry.id, reason: 'literal_hash mismatch' }],
    idempotency_key: 'wb-fail-0001',
  }));
  assert.deepEqual(wbFailRetry, { status: 'failed', recorded: false });
});
