import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { commandWords, runCli, type CliIo } from '../src/cli-commands.ts';
import {
  deriveCatalogId,
  getOrCreateDraftChangeSet,
  openStore,
  sha256Hex,
  transitionCopyChangeSet,
  upsertCopyChange,
  workspaceKeyFor,
} from '../src/index.ts';

const NOW = '2026-12-12T00:00:00.000Z';

async function setupWorkspace(t: { after: (fn: () => void | Promise<void>) => void }) {
  const tmp = realpathSync(await mkdtemp(path.join(os.tmpdir(), 'wle-copy-cli-')));
  const vault = path.join(tmp, 'vault');
  const stateDir = path.join(tmp, 'state');
  await mkdir(vault, { recursive: true });
  const store = openStore({ stateDir, workspaceKey: workspaceKeyFor(vault) });
  t.after(async () => {
    store.close();
    await rm(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });
  const common = ['--store-dir', stateDir, '--workspace-root', vault];
  const cli = async (argv: string[], env: Record<string, string> = {}) => {
    let out = '';
    let err = '';
    const io: CliIo = {
      stdout: { write: (c: string) => { out += c; } },
      stderr: { write: (c: string) => { err += c; } },
      env,
      isTTY: false,
      readLine: async () => null,
    };
    const code = await runCli(argv, io);
    return { code, out, err, json: () => JSON.parse(out) };
  };
  return { tmp, vault, stateDir, store, common, cli };
}

function sampleCatalog() {
  const literal = '設定を開く';
  return {
    schema: 'bragi.copy-catalog/1',
    label: 'sample-web',
    adapter: 'snapshot',
    source_language: 'ja',
    locales: ['ja'],
    base: {
      kind: 'snapshot',
      snapshot_id: '',
      repo_sha: 'abc1234',
      submitted_by: 'cli-agent',
      submitted_at: NOW,
    },
    groups: [{ id: 'main', label: 'メイン', order: 0 }],
    entries: [
      {
        label: '設定ボタン',
        group: 'main',
        locales: { ja: { unit: { value: literal, state: 'translated', pointer: '' }, pointer: '' } },
        placeholders: [],
        sourceRef: {
          kind: 'code',
          file: 'site/index.html',
          line: 12,
          column: 4,
          end_line: 12,
          end_column: 10,
          literal_hash: sha256Hex(literal),
          context_before: '<button>',
          context_after: '</button>',
          quote: 'jsx_text',
        },
      },
    ],
  };
}

test('bragi copy snapshot submit / list / read / changes / writeback end-to-end with exit codes', async t => {
  const w = await setupWorkspace(t);
  const snapFile = path.join(w.tmp, 'snapshot.json');
  await writeFile(snapFile, JSON.stringify(sampleCatalog()), 'utf8');

  // 1. snapshot submit
  const submitted = await w.cli([
    'copy', 'snapshot', 'submit',
    '--file', snapFile,
    '--source', 'sample-web',
    '--repo-sha', 'abc1234',
    '--agent', 'cli-agent',
    '--idempotency-key', 'cli-snap-0001',
    '--json',
    ...w.common,
  ]);
  assert.equal(submitted.code, 0, submitted.err);
  assert.equal(submitted.err, '');
  assert.equal(submitted.json().created, true);
  assert.equal(submitted.json().catalog_id, deriveCatalogId('sample-web', 'snapshot'));

  // Retry is idempotent (exit 0, created: false)
  const retry = await w.cli([
    'copy', 'snapshot', 'submit',
    '--file', snapFile,
    '--source', 'sample-web',
    '--repo-sha', 'abc1234',
    '--agent', 'cli-agent',
    '--idempotency-key', 'cli-snap-0001',
    '--json',
    ...w.common,
  ]);
  assert.equal(retry.code, 0, retry.err);
  assert.equal(retry.json().created, false);
  assert.equal(retry.json().snapshot_id, submitted.json().snapshot_id);

  // Conflict exits 4
  const conflict = await w.cli([
    'copy', 'snapshot', 'submit',
    '--file', snapFile,
    '--source', 'sample-web',
    '--repo-sha', 'def5678',
    '--agent', 'cli-agent',
    '--idempotency-key', 'cli-snap-0001',
    '--json',
    ...w.common,
  ]);
  assert.deepEqual([conflict.code, conflict.json().error.code], [4, 'IDEMPOTENCY_CONFLICT']);

  // Missing file exits 2
  const missingFile = await w.cli([
    'copy', 'snapshot', 'submit',
    '--file', path.join(w.tmp, 'nope.json'),
    '--source', 'sample-web',
    '--repo-sha', 'abc1234',
    '--agent', 'cli-agent',
    '--idempotency-key', 'cli-snap-0002',
    '--json',
    ...w.common,
  ]);
  assert.deepEqual([missingFile.code, missingFile.json().error.code], [2, 'USAGE']);

  // 2. copy list (JSON and human text)
  const listed = await w.cli(['copy', 'list', '--json', ...w.common]);
  assert.equal(listed.code, 0, listed.err);
  assert.equal(listed.json().items.length, 1);
  assert.equal(listed.json().items[0].catalog_id, submitted.json().catalog_id);

  const listedText = await w.cli(['copy', 'list', ...w.common]);
  assert.equal(listedText.code, 0, listedText.err);
  assert.match(listedText.out, /sample-web/);

  // 3. copy read (JSON, text, unknown -> exit 3)
  const read = await w.cli(['copy', 'read', submitted.json().catalog_id, '--json', ...w.common]);
  assert.equal(read.code, 0, read.err);
  assert.equal(read.json().catalog.entries.length, 1);
  const entry = read.json().catalog.entries[0];

  const readText = await w.cli(['copy', 'read', submitted.json().catalog_id, ...w.common]);
  assert.equal(readText.code, 0, readText.err);
  assert.match(readText.out, /設定ボタン/);

  const readUnknown = await w.cli(['copy', 'read', 'cat_0000000000000000', '--json', ...w.common]);
  assert.deepEqual([readUnknown.code, readUnknown.json().error.code], [3, 'NOT_FOUND']);

  // 4. Seed submitted change set -> copy changes -> copy writeback
  const { change_set: cs } = getOrCreateDraftChangeSet(w.store, {
    catalog_id: submitted.json().catalog_id,
    adapter: 'snapshot',
    base_kind: 'snapshot',
    base_ref: submitted.json().snapshot_id,
    base_git_sha: 'abc1234',
  });
  upsertCopyChange(w.store, {
    change_set_id: cs.change_set_id,
    entry_id: entry.id,
    locale: 'ja',
    before_value: '設定を開く',
    after_value: '設定',
    base_entry_hash: entry.entry_hash,
    source_ref_json: JSON.stringify(entry.sourceRef),
    check_json: JSON.stringify({ blocking: [], warnings: [] }),
  });
  transitionCopyChangeSet(w.store, { change_set_id: cs.change_set_id, to: 'submitted', mode: 'webhook' });

  const changes = await w.cli(['copy', 'changes', '--catalog', submitted.json().catalog_id, '--status', 'submitted', '--json', ...w.common]);
  assert.equal(changes.code, 0, changes.err);
  assert.equal(changes.json().change_sets.length, 1);
  assert.equal(changes.json().change_sets[0].change_set_id, cs.change_set_id);

  // 5. copy writeback
  const wb = await w.cli([
    'copy', 'writeback',
    '--change-set', cs.change_set_id,
    '--pr-url', 'https://github.com/example/sample-web/pull/7',
    '--applied', JSON.stringify([entry.id]),
    '--skipped', '[]',
    '--json',
    ...w.common,
  ]);
  assert.equal(wb.code, 0, wb.err);
  assert.deepEqual(wb.json(), { status: 'written_back', recorded: true });

  // Repeat writeback with same args is idempotent
  const wbAgain = await w.cli([
    'copy', 'writeback',
    '--change-set', cs.change_set_id,
    '--pr-url', 'https://github.com/example/sample-web/pull/7',
    '--applied', JSON.stringify([entry.id]),
    '--skipped', '[]',
    '--json',
    ...w.common,
  ]);
  assert.equal(wbAgain.code, 0, wbAgain.err);
  assert.deepEqual(wbAgain.json(), { status: 'written_back', recorded: false });

  // Bad --applied JSON exits 2
  const badApplied = await w.cli([
    'copy', 'writeback',
    '--change-set', cs.change_set_id,
    '--applied', '{bad',
    '--skipped', '[]',
    '--json',
    ...w.common,
  ]);
  assert.deepEqual([badApplied.code, badApplied.json().error.code], [2, 'USAGE']);

  assert.deepEqual(commandWords(['--catalog', 'cat_1', 'copy', 'changes']), ['copy', 'changes']);
});

test('bragi.ts dispatches copy group as a real child process', async t => {
  const w = await setupWorkspace(t);
  const run = promisify(execFile);
  const env = { ...process.env, BRAGI_CONFIG: '', BRAGI_VAULT: '', BRAGI_STORE_DIR: '', BRAGI_WORKSPACE_KEY: '', BRAGI_WORKSPACE_ROOT: '' };
  const res = await run(process.execPath, ['src/bragi.ts', 'copy', 'list', '--json', ...w.common], { env });
  assert.deepEqual(JSON.parse(res.stdout), { items: [], next_cursor: null });
  assert.equal(res.stderr, '');
});
