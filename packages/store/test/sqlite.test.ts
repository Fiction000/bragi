import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import path from 'node:path';
import { tmpdir } from './helpers.ts';

const storeUrl = pathToFileURL(path.resolve(import.meta.dirname, '../src/index.ts')).href;

function runChild(body: string) {
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', body], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return r;
}

test('sqlite: opening a store in a fresh process writes nothing to stderr', async () => {
  const dir = await tmpdir();
  const r = runChild(`
    import { openStore } from ${JSON.stringify(storeUrl)};
    const s = openStore({ stateDir: ${JSON.stringify(path.join(dir, 'state'))}, workspaceKey: 'a'.repeat(32) });
    s.close();
    console.log('opened');
  `);
  assert.equal(r.stdout.trim(), 'opened');
  assert.equal(r.stderr, '');
});

test('sqlite: only the SQLite ExperimentalWarning is silenced; other warnings still reach stderr', () => {
  const r = runChild(`
    import { loadSqlite } from ${JSON.stringify(storeUrl)};
    process.emitWarning('before load', 'ExperimentalWarning');
    loadSqlite();
    process.emitWarning('unrelated feature is experimental', 'ExperimentalWarning');
    process.emitWarning('old api', 'DeprecationWarning');
    process.emitWarning('plain warning');
  `);
  assert.doesNotMatch(r.stderr, /SQLite is an experimental feature/);
  for (const shown of ['before load', 'unrelated feature is experimental', 'old api', 'plain warning']) assert.match(r.stderr, new RegExp(shown));
});

test('sqlite: a bare node:sqlite import on this Node is the warning the loader exists to hide (control)', (t) => {
  const r = runChild(`process.getBuiltinModule('node:sqlite');`);
  if (!/SQLite is an experimental feature/.test(r.stderr)) return t.skip(`Node ${process.version} does not warn; the suppression is proven on Node 22`);
  // On Node 22 the control warns, so the empty-stderr test above is load-bearing.
  assert.match(r.stderr, /ExperimentalWarning/);
});

test('sqlite: the bundled SQLite has FTS5 with the trigram tokenizer and contentless delete', async () => {
  const { loadSqlite } = await import('../src/index.ts');
  const db = new (loadSqlite().DatabaseSync)(':memory:');
  db.exec(`CREATE VIRTUAL TABLE f USING fts5(body, tokenize = 'trigram case_sensitive 0', content = '', contentless_delete = 1)`);
  db.prepare('INSERT INTO f(rowid, body) VALUES (?, ?)').run(1, '今日の編集記録を残す');
  assert.deepEqual(db.prepare(`SELECT rowid FROM f WHERE f MATCH '"編集記"'`).all().map(r => r.rowid), [1]);
  db.close();
});
