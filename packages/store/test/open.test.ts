import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, writeFileSync } from 'node:fs';
import { mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { generateDocId, generateUlid, loadSqlite, openStore, sourceIdFor, StoreError, upsertDocAlias, type Store } from '../src/index.ts';
import { tmpdir, treeHashes } from './helpers.ts';

const KEY = 'c'.repeat(32);
const NOW = '2026-12-11T00:00:00.000Z';
const STATE_TABLES = ['doc_aliases', 'doc_links', 'proposals', 'review_results', 'user_edit_events', 'webhook_endpoints', 'webhook_outbox', 'import_records'];

function fillState(s: Store) {
  const doc = generateDocId();
  upsertDocAlias(s.db, { alias: 'slug:first', doc_id: doc, origin: 'auto' });
  s.db.prepare(`INSERT INTO state.doc_links VALUES (?, ?, 'same_work', '著者', ?)`).run(doc, generateDocId(), NOW);
  s.db.prepare(`INSERT INTO state.proposals (proposal_id, kind, canonical, doc_id, base_hash, expected_before, replacement, rationale, category,
    author_agent, idempotency_key, request_hash, status, created_at, updated_at)
    VALUES (?, 'text_patch', 'sqlite', ?, ?, '前', '後', '理由', 'style', 'agent', 'k1', 'h', 'pending', ?, ?)`).run(generateUlid('pt_'), doc, 'a'.repeat(64), NOW, NOW);
  s.db.prepare(`INSERT INTO state.review_results (review_result_id, doc_id, base_hash, status, author_agent, summary, findings_json, questions_json, idempotency_key, request_hash, created_at)
    VALUES (?, ?, ?, 'ok', 'agent', '要約', '[]', '[]', 'k1', 'h', ?)`).run(generateUlid('rr_'), doc, 'a'.repeat(64), NOW);
  s.db.prepare(`INSERT INTO state.user_edit_events (event_id, doc_id, run_ref, kind, before_hash, after_hash, pairs_json, pairs_count, actor, occurred_at, durable_ref)
    VALUES (?, ?, 'run', 'save', 'b', 'a', '[]', 0, 'author', ?, 'nat-final.md')`).run(generateUlid('ue_'), doc, NOW);
  const we = generateUlid('we_');
  s.db.prepare(`INSERT INTO state.webhook_endpoints (endpoint_id, name, url_secret_ref, event_types_json, created_at) VALUES (?, 'orca', 'kc:orca', '[]', ?)`).run(we, NOW);
  s.db.prepare(`INSERT INTO state.webhook_outbox (event_id, endpoint_id, event_type, payload_json, idempotency_key, status, next_retry_at, created_at)
    VALUES ('e1', ?, 'review.requested', '{}', 'k1', 'pending', ?, ?)`).run(we, NOW, NOW);
  s.db.prepare(`INSERT INTO state.import_records (import_id, origin, origin_id, import_fingerprint, normalized_hash, origin_modified_at, doc_id, imported_hash, status, created_at)
    VALUES (?, 'apple_notes', 'x-coredata://1', 'fp', 'nh', ?, ?, 'ih', 'imported', ?)`).run(generateUlid('im_'), NOW, doc, NOW);
}

function dumpState(s: Store) {
  return Object.fromEntries(STATE_TABLES.map(t => [t, s.db.prepare(`SELECT * FROM state.${t} ORDER BY 1`).all().map(r => ({ ...r }))]));
}

function fillIndex(s: Store) {
  s.db.prepare(`INSERT INTO sources (source_id, kind, source_uri, dialect_profile, capabilities_json, created_at, updated_at)
    VALUES (?, 'local_fs', 'file:///v', 'plain', '{}', ?, ?)`).run(sourceIdFor('file:///v'), NOW, NOW);
  s.bumpIndexVersion();
}
const sourceCount = (s: Store) => (s.db.prepare(`SELECT count(*) AS n FROM sources`).get() as { n: number }).n;

async function seeded() {
  const stateDir = path.join(await tmpdir(), 'state');
  const s = openStore({ stateDir, workspaceKey: KEY });
  fillState(s);
  fillIndex(s);
  const before = dumpState(s);
  s.close();
  return { stateDir, before, indexFile: path.join(stateDir, `${KEY}.index.sqlite`), stateFile: path.join(stateDir, `${KEY}.state.sqlite`) };
}

test('open: lays out the state directory and applies the connection pragmas to both files', async () => {
  const stateDir = path.join(await tmpdir(), 'state');
  const s = openStore({ stateDir, workspaceKey: KEY, workspaceMeta: { root_display: 'Vault', last_root: '/srv/writer/Vault' } });
  assert.equal(s.indexRebuilt, false);
  assert.deepEqual((await readdir(stateDir)).filter(f => !/-(wal|shm|journal)$/.test(f)).sort(), ['backups', `${KEY}.index.lock`, `${KEY}.index.sqlite`, `${KEY}.json`, `${KEY}.state.sqlite`]);
  if (process.platform !== 'win32') assert.equal((await stat(stateDir)).mode & 0o777, 0o700);
  const p = (q: string) => Object.values(s.db.prepare(`PRAGMA ${q}`).get() as object)[0];
  assert.deepEqual(
    [p('main.journal_mode'), p('state.journal_mode'), p('main.synchronous'), p('state.synchronous'), p('foreign_keys'), p('busy_timeout'), p('temp_store'), p('main.cache_size'), p('state.cache_size')],
    ['wal', 'wal', 1, 2, 1, 5000, 2, -65536, -65536]);
  assert.equal(p('main.mmap_size'), 268435456);
  const meta = JSON.parse(await readFile(path.join(stateDir, `${KEY}.json`), 'utf8'));
  assert.deepEqual([meta.workspace_key, meta.root_display, meta.last_root, typeof meta.created_at], [KEY, 'Vault', '/srv/writer/Vault', 'string']);
  s.close();
  const again = openStore({ stateDir, workspaceKey: KEY, workspaceMeta: { root_display: 'Vault 2' } });
  const meta2 = JSON.parse(await readFile(path.join(stateDir, `${KEY}.json`), 'utf8'));
  assert.deepEqual([meta2.created_at, meta2.root_display, meta2.last_root], [meta.created_at, 'Vault 2', '/srv/writer/Vault']);
  again.close();
});

test('open: a deleted index.sqlite is rebuilt empty and every state row survives', async () => {
  const { stateDir, before, indexFile } = await seeded();
  await rm(indexFile);
  const s = openStore({ stateDir, workspaceKey: KEY });
  assert.equal(s.indexRebuilt, true);
  assert.deepEqual([sourceCount(s), s.getIndexVersion()], [0, 0]);
  assert.deepEqual(dumpState(s), before);
  s.close();
});

for (const [label, corrupt] of [
  ['random bytes over the whole file', (b: Buffer) => { for (let i = 0; i < b.length; i++) b[i] = (i * 2654435761) >>> 24; }],
  ['random bytes after the header page', (b: Buffer) => { for (let i = 4096; i < b.length; i++) b[i] = (i * 2654435761) >>> 24; }],
] as const) {
  test(`open: an index.sqlite with ${label} is rebuilt and every state row survives`, async () => {
    const { stateDir, before, indexFile } = await seeded();
    const bytes = await readFile(indexFile);
    corrupt(bytes);
    await writeFile(indexFile, bytes);
    await writeFile(`${indexFile}-wal`, 'not a wal');
    const s = openStore({ stateDir, workspaceKey: KEY });
    assert.equal(s.indexRebuilt, true);
    assert.equal(sourceCount(s), 0);
    assert.deepEqual(dumpState(s), before);
    s.close();
  });
}

test('open: directories it creates are private; existing ones keep their permissions', { skip: process.platform === 'win32' }, async () => {
  const { chmod } = await import('node:fs/promises');
  const parent = await tmpdir();
  await chmod(parent, 0o755);
  const stateDir = path.join(parent, 'made', 'state');
  openStore({ stateDir, workspaceKey: KEY }).close();
  const mode = async (d: string) => (await stat(d)).mode & 0o777;
  assert.deepEqual([await mode(parent), await mode(path.dirname(stateDir)), await mode(stateDir), await mode(path.join(stateDir, 'backups'))], [0o755, 0o700, 0o700, 0o700]);
  await chmod(stateDir, 0o750);
  openStore({ stateDir, workspaceKey: KEY }).close();
  assert.equal(await mode(stateDir), 0o750);
  const fresh = path.join(parent, 'fresh');
  const umask = process.umask(0o177);
  try { openStore({ stateDir: fresh, workspaceKey: KEY }).close(); } finally { process.umask(umask); }
  assert.deepEqual([await mode(fresh), await mode(path.join(fresh, 'backups'))], [0o700, 0o700]);
});

test('open: an index.sqlite from another schema version is rebuilt; rebuildIndex() does the same on demand', async () => {
  const { stateDir, before, indexFile } = await seeded();
  const { DatabaseSync } = loadSqlite();
  const raw = new DatabaseSync(indexFile);
  raw.exec(`UPDATE schema_meta SET value = '0' WHERE key = 'schema_version'`);
  raw.close();
  const s = openStore({ stateDir, workspaceKey: KEY });
  assert.equal(s.indexRebuilt, true);
  fillIndex(s);
  s.rebuildIndex();
  assert.deepEqual([sourceCount(s), s.getIndexVersion()], [0, 0]);
  assert.deepEqual(dumpState(s), before);
  s.close();
});

test('open: a corrupt state.sqlite fails closed and is left byte-for-byte in place', async () => {
  const { stateDir, stateFile } = await seeded();
  const bytes = await readFile(stateFile);
  for (let i = 4096; i < bytes.length; i++) bytes[i] = (i * 40503) >>> 8;
  await writeFile(stateFile, bytes);
  assert.throws(() => openStore({ stateDir, workspaceKey: KEY }), (e: unknown) => e instanceof StoreError && e.code === 'STATE_CORRUPT');
  assert.deepEqual(await readFile(stateFile), bytes);

  await writeFile(stateFile, Buffer.alloc(8192, 0x5a));
  assert.throws(() => openStore({ stateDir, workspaceKey: KEY }), (e: unknown) => e instanceof StoreError && e.code === 'STATE_CORRUPT');
  assert.deepEqual(await readFile(stateFile), Buffer.alloc(8192, 0x5a));
});

test('open: a state.sqlite written by a newer schema is refused, not migrated or replaced', async () => {
  const { stateDir, stateFile } = await seeded();
  const { DatabaseSync } = loadSqlite();
  const raw = new DatabaseSync(stateFile);
  raw.exec(`UPDATE schema_meta SET value = '99' WHERE key = 'schema_version'`);
  raw.close();
  assert.throws(() => openStore({ stateDir, workspaceKey: KEY }), (e: unknown) => e instanceof StoreError && e.code === 'STATE_SCHEMA_UNSUPPORTED');
});

test('open: backupState() writes a readable VACUUM INTO copy and keeps the newest generations', async () => {
  const stateDir = path.join(await tmpdir("o'brien-"), "st'ate");
  const s = openStore({ stateDir, workspaceKey: KEY, backupOnOpen: true });
  const backups = path.join(stateDir, 'backups');
  assert.equal((await readdir(backups)).length, 1);
  fillState(s);
  const made: string[] = [];
  for (let i = 0; i < 9; i++) made.push(s.backupState());
  const kept = (await readdir(backups)).sort();
  assert.equal(kept.length, 7);
  assert.deepEqual(kept, made.slice(-7).map(f => path.basename(f)).sort());
  const { DatabaseSync } = loadSqlite();
  const copy = new DatabaseSync(made.at(-1)!, { readOnly: true });
  assert.equal((copy.prepare(`SELECT count(*) AS n FROM proposals`).get() as { n: number }).n, 1);
  copy.close();
  s.backupState({ maxGenerations: 2 });
  assert.equal((await readdir(backups)).length, 2);
  s.close();
});

test('open: a backupState() that fails part way leaves no database, journal, WAL or SHM file behind', async () => {
  const stateDir = path.join(await tmpdir(), 'state');
  const s = openStore({ stateDir, workspaceKey: KEY });
  const db = s.db;
  const prepare = db.prepare.bind(db);
  db.prepare = ((sql: string) => {
    if (!sql.startsWith('VACUUM')) return prepare(sql);
    return { run(target: string) {
      for (const suffix of ['', '-journal', '-wal', '-shm']) writeFileSync(`${target}${suffix}`, 'partial');
      throw new Error('disk I/O error');
    } };
  }) as typeof db.prepare;
  assert.throws(() => s.backupState(), /disk I\/O error/);
  assert.deepEqual(await readdir(path.join(stateDir, 'backups')), []);
  s.close();
});

test('open: the manuscript folder is never touched', async () => {
  const base = await tmpdir();
  const vault = path.join(base, 'Vault');
  await mkdir(path.join(vault, 'notes'), { recursive: true });
  await writeFile(path.join(vault, 'notes', '原稿.md'), '# 題\n\n本文\n');
  await writeFile(path.join(vault, 'README.md'), 'hello');
  const before = await treeHashes(vault);
  const s = openStore({ stateDir: path.join(base, 'state'), workspaceKey: KEY, workspaceMeta: { last_root: vault }, backupOnOpen: true });
  fillState(s);
  fillIndex(s);
  s.backupState();
  s.rebuildIndex();
  s.close();
  assert.deepEqual(await treeHashes(vault), before);
  assert.ok(!existsSync(path.join(vault, '.bragi')));
});

test('open: close() is idempotent and a closed store refuses work', async () => {
  const s = openStore({ stateDir: path.join(await tmpdir(), 'state'), workspaceKey: KEY });
  s.close();
  s.close();
  assert.throws(() => s.bumpIndexVersion(), (e: unknown) => e instanceof StoreError && e.code === 'STORE_CLOSED');
});

test('open: refuses a workspace key that is not 32 lowercase hex characters', async () => {
  const stateDir = path.join(await tmpdir(), 'state');
  assert.throws(() => openStore({ stateDir, workspaceKey: '../escape' }), /workspaceKey/);
  assert.ok(!existsSync(stateDir));
});

test('open: a workspace json that parses to null, an array or a number is replaced, not a crash', async () => {
  const stateDir = path.join(await tmpdir(), 'state');
  openStore({ stateDir, workspaceKey: KEY }).close();
  for (const junk of ['null', '[1,2]', '42']) {
    await writeFile(path.join(stateDir, `${KEY}.json`), junk);
    openStore({ stateDir, workspaceKey: KEY, workspaceMeta: { root_display: 'V' } }).close();
    const meta = JSON.parse(await readFile(path.join(stateDir, `${KEY}.json`), 'utf8'));
    assert.deepEqual([meta.workspace_key, meta.root_display, typeof meta.created_at], [KEY, 'V', 'string'], junk);
  }
});
