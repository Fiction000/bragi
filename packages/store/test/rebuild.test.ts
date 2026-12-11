import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import { stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { generateDocId, INDEX_SCHEMA_VERSION, loadSqlite, openStore, sourceIdFor, StoreError, upsertDocAlias, type Store } from '../src/index.ts';
import { tmpdir } from './helpers.ts';

const KEY = 'f'.repeat(32);
const NOW = '2026-12-11T00:00:00.000Z';
const isCode = (code: string) => (e: unknown) => e instanceof StoreError && e.code === code;
const open = (file: string) => new (loadSqlite().DatabaseSync)(file);
const count = (s: Store, table: string) => (s.db.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n;

async function seeded(busyTimeoutMs = 50) {
  const stateDir = path.join(await tmpdir(), 'state');
  const s = openStore({ stateDir, workspaceKey: KEY, busyTimeoutMs });
  s.db.prepare(`INSERT INTO sources (source_id, kind, source_uri, dialect_profile, capabilities_json, created_at, updated_at)
    VALUES (?, 'local_fs', 'file:///v', 'plain', '{}', ?, ?)`).run(sourceIdFor('file:///v'), NOW, NOW);
  s.bumpIndexVersion();
  upsertDocAlias(s.db, { alias: 'slug:kept', doc_id: generateDocId(), origin: 'auto' });
  return s;
}

/** The store is still open and answers queries; its index rows and state are what they were. */
function assertUntouched(s: Store) {
  assert.equal(s.getIndexVersion(), 1);
  assert.equal(count(s, 'sources'), 1);
  assert.equal(count(s, 'state.doc_aliases'), 1);
}

test('rebuildIndex: another connection writing to index.sqlite makes it STORE_BUSY; nothing is deleted and the store stays usable', async () => {
  const s = await seeded();
  const ino = (await stat(s.paths.index)).ino;
  const other = open(s.paths.index);
  other.exec('BEGIN IMMEDIATE');
  try {
    assert.throws(() => s.rebuildIndex(), isCode('STORE_BUSY'));
  } finally {
    other.exec('ROLLBACK');
    other.close();
  }
  assert.equal((await stat(s.paths.index)).ino, ino);
  assertUntouched(s);
  s.close();
});

test('rebuildIndex: while another process holds the workspace lock it is STORE_BUSY and the store stays usable', async () => {
  const s = await seeded();
  const lock = open(s.paths.indexLock);
  lock.exec('BEGIN EXCLUSIVE');
  try {
    assert.throws(() => s.rebuildIndex(), isCode('STORE_BUSY'));
  } finally {
    lock.exec('ROLLBACK');
    lock.close();
  }
  assertUntouched(s);
  s.close();
});

test('rebuildIndex: empties the index in place (same file, version 0) and leaves state.sqlite alone', async () => {
  const s = await seeded();
  const ino = (await stat(s.paths.index)).ino;
  s.rebuildIndex();
  assert.equal((await stat(s.paths.index)).ino, ino);
  assert.equal(s.getIndexVersion(), 0);
  assert.equal(count(s, 'sources'), 0);
  assert.equal(count(s, 'state.doc_aliases'), 1);
  assert.deepEqual(
    Object.fromEntries((s.db.prepare('SELECT key, value FROM schema_meta').all() as { key: string; value: string }[]).map(r => [r.key, r.value])),
    { kind: 'index', schema_version: String(INDEX_SCHEMA_VERSION), workspace_key: KEY },
  );
  s.bumpIndexVersion();
  s.close();
  const again = openStore({ stateDir: s.paths.stateDir, workspaceKey: KEY });
  assert.equal(again.indexRebuilt, false);
  assert.equal(again.getIndexVersion(), 1);
  again.close();
});

test('rebuildIndex: an index damaged on disk is recreated, and the store keeps working on the new file', async () => {
  const s = await seeded();
  s.db.exec('PRAGMA main.wal_checkpoint(TRUNCATE)');
  await writeFile(s.paths.index, Buffer.alloc(8192, 0x5a));
  s.rebuildIndex();
  assert.equal(s.getIndexVersion(), 0);
  assert.equal(count(s, 'sources'), 0);
  assert.equal(count(s, 'state.doc_aliases'), 1);
  s.close();
});

test('backupState: a lock on state.sqlite is STORE_BUSY, no backup file is left, and the store stays usable', async () => {
  const s = await seeded();
  // While the store's own connection is attached to state.sqlite in WAL mode, no other connection can take a lock that
  // stops it reading. So the same VACUUM runs on a connection whose `state` is a rollback-journal file that another
  // connection holds exclusively: a real SQLITE_BUSY, which also leaves an empty output file behind.
  const held = path.join(path.dirname(s.paths.stateDir), 'held.sqlite');
  const seed = open(held);
  seed.exec('CREATE TABLE t (x INTEGER)');
  seed.close();
  const blocked = open(':memory:');
  blocked.prepare('ATTACH DATABASE ? AS state').run(held);
  blocked.prepare('SELECT count(*) FROM state.t').get();
  const holder = open(held);
  holder.exec('BEGIN EXCLUSIVE; INSERT INTO t VALUES (1);');
  const db = s.db;
  const prepare = db.prepare.bind(db);
  Object.defineProperty(db, 'prepare', { configurable: true, value: (sql: string) => (sql.startsWith('VACUUM') ? blocked : { prepare }).prepare(sql) });
  try {
    assert.throws(() => s.backupState(), isCode('STORE_BUSY'));
  } finally {
    delete (db as { prepare?: unknown }).prepare;
    blocked.close();
    holder.exec('ROLLBACK');
    holder.close();
  }
  assert.deepEqual(readdirSync(s.paths.backups), []);
  assertUntouched(s);
  s.close();
});

test('an index written before titles followed the first level-1 heading (schema 1) is rebuilt once on open', async () => {
  const dir = await tmpdir('wle-v1-');
  const s = openStore({ stateDir: dir, workspaceKey: KEY });
  s.db.prepare("UPDATE schema_meta SET value = '1' WHERE key = 'schema_version'").run();
  s.close();
  const again = openStore({ stateDir: dir, workspaceKey: KEY });
  assert.equal(again.indexRebuilt, true);
  again.close();
  const third = openStore({ stateDir: dir, workspaceKey: KEY });
  assert.equal(third.indexRebuilt, false);
  third.close();
});
