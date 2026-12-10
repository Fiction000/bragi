import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadSqlite, openStore, sourceIdFor, StoreError, STATE_SCHEMA_VERSION, type DatabaseSync } from '../src/index.ts';
import { createIndex, migrateState } from '../src/migrate.ts';
import { tmpdir } from './helpers.ts';

const KEY = 'f'.repeat(32);
const NOW = '2026-12-11T00:00:00.000Z';
const storeUrl = pathToFileURL(path.resolve(import.meta.dirname, '../src/index.ts')).href;
const isCode = (code: string) => (e: unknown) => e instanceof StoreError && e.code === code;
const open = (file: string) => new (loadSqlite().DatabaseSync)(file);

function runChild(body: string, onReady?: () => void): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise(resolve => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', body], { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d: Buffer) => { stdout += d; if (onReady && stdout.includes('ready\n')) { const f = onReady; onReady = undefined; f(); } });
    child.stderr.on('data', (d: Buffer) => { stderr += d; });
    child.on('exit', code => resolve({ code, stdout, stderr }));
  });
}

test('race: migrateState re-reads the version under its write lock, so a migration finished meanwhile is not run twice', async () => {
  const file = path.join(await tmpdir(), 'state.sqlite');
  const mine = open(file);
  const other = open(file);
  for (const db of [mine, other]) db.exec('PRAGMA busy_timeout = 5000');
  // The other process finishes the migration at the last moment before this one takes the write lock.
  let raced = false;
  const racing = new Proxy(mine, {
    get(target, key) {
      if (key === 'exec') return (sql: string) => {
        if (!raced && /^BEGIN/.test(sql)) { raced = true; migrateState(other, KEY); }
        return target.exec(sql);
      };
      const value = Reflect.get(target, key) as unknown;
      return typeof value === 'function' ? value.bind(target) : value;
    },
  }) as DatabaseSync;
  migrateState(racing, KEY);
  assert.ok(raced);
  assert.equal((mine.prepare(`SELECT value FROM schema_meta WHERE key = 'schema_version'`).get() as { value: string }).value, String(STATE_SCHEMA_VERSION));
  mine.close();
  other.close();
});

test('race: several processes opening one fresh state folder at once all succeed', async () => {
  const stateDir = path.join(await tmpdir(), 'state');
  const body = `
    import { openStore } from ${JSON.stringify(storeUrl)};
    const s = openStore({ stateDir: ${JSON.stringify(stateDir)}, workspaceKey: ${JSON.stringify(KEY)} });
    s.close();
    console.log('ok');
  `;
  const results = await Promise.all(Array.from({ length: 4 }, () => runChild(body)));
  for (const r of results) assert.deepEqual([r.code, r.stdout.trim()], [0, 'ok'], r.stderr);
  const s = openStore({ stateDir, workspaceKey: KEY });
  assert.equal(s.getIndexVersion(), 0);
  s.close();
});

async function seededWithCorruptIndex() {
  const stateDir = path.join(await tmpdir(), 'state');
  openStore({ stateDir, workspaceKey: KEY }).close();
  const index = path.join(stateDir, `${KEY}.index.sqlite`);
  await writeFile(index, Buffer.alloc(8192, 0x5a));
  return { stateDir, index, lock: path.join(stateDir, `${KEY}.index.lock`) };
}

/** What a process that won the rebuild does: a fresh index with one marker row. */
async function rebuildAsOtherProcess(index: string) {
  const { rmSync } = await import('node:fs');
  for (const f of [index, `${index}-wal`, `${index}-shm`, `${index}-journal`]) rmSync(f, { force: true });
  const db = open(index);
  createIndex(db, KEY);
  db.prepare(`INSERT INTO sources (source_id, kind, source_uri, dialect_profile, capabilities_json, created_at, updated_at)
    VALUES (?, 'local_fs', 'file:///marker', 'plain', '{}', ?, ?)`).run(sourceIdFor('file:///marker'), NOW, NOW);
  db.close();
  return (await stat(index)).ino;
}

function holdIndexLock(lock: string) {
  const db = open(lock);
  db.exec('BEGIN EXCLUSIVE');
  return () => { db.exec('ROLLBACK'); db.close(); };
}

test('race: while another process holds the rebuild lock, a damaged index is left alone (STORE_BUSY); its rebuilt index is then reused', async () => {
  const { stateDir, index, lock } = await seededWithCorruptIndex();
  const release = holdIndexLock(lock);
  let ino: bigint | number;
  try {
    assert.throws(() => openStore({ stateDir, workspaceKey: KEY, busyTimeoutMs: 50 }), isCode('STORE_BUSY'));
    assert.deepEqual(await readFile(index), Buffer.alloc(8192, 0x5a));
    ino = await rebuildAsOtherProcess(index);
  } finally {
    release();
  }
  const s = openStore({ stateDir, workspaceKey: KEY });
  assert.equal(s.indexRebuilt, false);
  assert.equal((s.db.prepare(`SELECT count(*) AS n FROM sources WHERE source_uri = 'file:///marker'`).get() as { n: number }).n, 1);
  assert.equal((await stat(index)).ino, ino);
  s.close();
});

test('race: a process that waited for the rebuild lock checks again and keeps the index the other process just built', async () => {
  const { stateDir, index, lock } = await seededWithCorruptIndex();
  const release = holdIndexLock(lock);
  let ino: bigint | number = 0;
  const child = runChild(`
    import { openStore } from ${JSON.stringify(storeUrl)};
    process.stdout.write('ready\\n');
    const s = openStore({ stateDir: ${JSON.stringify(stateDir)}, workspaceKey: ${JSON.stringify(KEY)}, busyTimeoutMs: 20000 });
    const n = s.db.prepare("SELECT count(*) AS n FROM sources WHERE source_uri = 'file:///marker'").get().n;
    console.log(JSON.stringify({ marker: n, rebuilt: s.indexRebuilt }));
    s.close();
  `, () => {
    // The child is now opening: it finds the damaged index and waits for the lock.
    setTimeout(async () => { ino = await rebuildAsOtherProcess(index); release(); }, 500);
  });
  const r = await child;
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout.trim().split('\n').at(-1)!), { marker: 1, rebuilt: false });
  assert.equal((await stat(index)).ino, ino);
});

for (const [label, ddl] of [
  ['from a newer Bragi', `CREATE TABLE schema_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;
    INSERT INTO schema_meta VALUES ('kind', 'state'), ('workspace_key', '${KEY}'), ('schema_version', '99');`],
  ['that is not a Bragi state file', `CREATE TABLE notes (body TEXT); INSERT INTO notes VALUES ('keep me');`],
  ['of another workspace', `CREATE TABLE schema_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;
    INSERT INTO schema_meta VALUES ('kind', 'state'), ('workspace_key', '${'0'.repeat(32)}'), ('schema_version', '1');`],
] as const) {
  test(`race: a state.sqlite ${label} is refused before anything, even its journal mode, is changed`, async () => {
    const stateDir = path.join(await tmpdir(), 'state');
    const { mkdirSync } = await import('node:fs');
    mkdirSync(stateDir, { recursive: true });
    const file = path.join(stateDir, `${KEY}.state.sqlite`);
    const raw = open(file);
    raw.exec(ddl);
    raw.close();
    const before = await readFile(file);
    assert.throws(() => openStore({ stateDir, workspaceKey: KEY }), isCode('STATE_SCHEMA_UNSUPPORTED'));
    assert.deepEqual(await readFile(file), before);
    const check = open(file);
    assert.equal((check.prepare('PRAGMA journal_mode').get() as { journal_mode: string }).journal_mode, 'delete');
    check.close();
  });
}

for (const [label, stub] of [['has no node:sqlite', '() => undefined'], ['has no process.getBuiltinModule', 'undefined']]) {
  test(`race: loadSqlite says so plainly when this runtime ${label}`, async () => {
    const r = await runChild(`
      process.getBuiltinModule = ${stub};
      const { loadSqlite } = await import(${JSON.stringify(storeUrl)});
      try { loadSqlite(); console.log('no error'); } catch (e) { console.log(e.message); }
    `);
    assert.match(r.stdout, /node:sqlite is not available/);
  });
}
