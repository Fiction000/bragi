import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { loadSqlite, openStore, sourceIdFor, StoreError, upsertDocAlias, generateDocId, type Store } from '../src/index.ts';
import { tmpdir } from './helpers.ts';

const KEY = 'e'.repeat(32);
const NOW = '2026-12-11T00:00:00.000Z';
const isBusy = (e: unknown) => e instanceof StoreError && e.code === 'STORE_BUSY';

async function seeded() {
  const stateDir = path.join(await tmpdir(), 'state');
  const s = openStore({ stateDir, workspaceKey: KEY });
  s.db.prepare(`INSERT INTO sources (source_id, kind, source_uri, dialect_profile, capabilities_json, created_at, updated_at)
    VALUES (?, 'local_fs', 'file:///v', 'plain', '{}', ?, ?)`).run(sourceIdFor('file:///v'), NOW, NOW);
  s.bumpIndexVersion();
  upsertDocAlias(s.db, { alias: 'slug:kept', doc_id: generateDocId(), origin: 'auto' });
  s.close();
  return { stateDir, index: path.join(stateDir, `${KEY}.index.sqlite`), state: path.join(stateDir, `${KEY}.state.sqlite`) };
}

const counts = (s: Store) => ({
  sources: (s.db.prepare('SELECT count(*) AS n FROM sources').get() as { n: number }).n,
  version: s.getIndexVersion(),
  aliases: (s.db.prepare('SELECT count(*) AS n FROM state.doc_aliases').get() as { n: number }).n,
});

/**
 * Holds `file` the way another process in exclusive locking mode does. In WAL a plain write transaction does not block
 * readers, so this is the lock that makes even quick_check report SQLITE_BUSY.
 */
function holdLock(file: string) {
  const db = new (loadSqlite().DatabaseSync)(file);
  db.exec('PRAGMA locking_mode = EXCLUSIVE; BEGIN EXCLUSIVE; CREATE TABLE IF NOT EXISTS lock_probe (x INTEGER) STRICT;');
  return () => { db.exec('ROLLBACK'); db.close(); };
}

test('busy: a locked index.sqlite is reported as STORE_BUSY and nothing is deleted or rebuilt', async () => {
  const { stateDir, index } = await seeded();
  const before = await readFile(index);
  const release = holdLock(index);
  try {
    assert.throws(() => openStore({ stateDir, workspaceKey: KEY, busyTimeoutMs: 50 }), isBusy);
  } finally {
    release();
  }
  assert.deepEqual(await readFile(index), before);
  const s = openStore({ stateDir, workspaceKey: KEY });
  assert.equal(s.indexRebuilt, false);
  assert.deepEqual(counts(s), { sources: 1, version: 1, aliases: 1 });
  s.close();
});

test('busy: a locked state.sqlite is STORE_BUSY, not STATE_CORRUPT, and stays as it was', async () => {
  const { stateDir, state } = await seeded();
  const before = await readFile(state);
  const release = holdLock(state);
  try {
    assert.throws(() => openStore({ stateDir, workspaceKey: KEY, busyTimeoutMs: 50 }), isBusy);
  } finally {
    release();
  }
  assert.deepEqual(await readFile(state), before);
  const s = openStore({ stateDir, workspaceKey: KEY });
  assert.deepEqual(counts(s), { sources: 1, version: 1, aliases: 1 });
  s.close();
});

test('busy: a lock released within busyTimeoutMs is waited out; the index is kept', async () => {
  const { stateDir, index } = await seeded();
  // The holder must be another process: openStore is synchronous and would block an in-process release.
  const child = spawn(process.execPath, ['--input-type=module', '-e', `
    const db = new (process.getBuiltinModule('node:sqlite').DatabaseSync)(${JSON.stringify(index)});
    db.exec('PRAGMA locking_mode = EXCLUSIVE; BEGIN EXCLUSIVE; CREATE TABLE IF NOT EXISTS lock_probe (x INTEGER) STRICT;');
    process.stdout.write('locked\\n');
    setTimeout(() => { db.exec('ROLLBACK'); db.close(); }, 300);
  `], { stdio: ['ignore', 'pipe', 'ignore'] });
  const exited = new Promise(resolve => child.on('exit', resolve));
  await new Promise<void>((resolve, reject) => {
    child.stdout.on('data', (d: Buffer) => { if (d.toString().includes('locked')) resolve(); });
    child.on('exit', code => reject(new Error(`lock holder exited early (${code})`)));
  });
  const started = Date.now();
  const s = openStore({ stateDir, workspaceKey: KEY, busyTimeoutMs: 10_000 });
  assert.ok(Date.now() - started >= 100, 'openStore waited for the lock');
  assert.equal(s.indexRebuilt, false);
  assert.deepEqual(counts(s), { sources: 1, version: 1, aliases: 1 });
  s.close();
  await exited;
});
