import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadSqlite } from '../src/index.ts';
import { transaction } from '../src/migrate.ts';

test('migrate: when SQLite already rolled the transaction back, transaction() rethrows the original error', () => {
  const db = new (loadSqlite().DatabaseSync)(':memory:');
  db.exec('CREATE TABLE t (x INTEGER) STRICT');
  assert.throws(() => transaction(db, () => {
    db.exec('INSERT INTO t VALUES (1)');
    db.exec('ROLLBACK'); // what SQLite does by itself on SQLITE_FULL, SQLITE_IOERR and similar
    throw new Error('the original failure');
  }), /the original failure/);
  assert.equal((db.prepare('SELECT count(*) AS n FROM t').get() as { n: number }).n, 0);
  transaction(db, () => db.exec('INSERT INTO t VALUES (2)'));
  assert.equal((db.prepare('SELECT count(*) AS n FROM t').get() as { n: number }).n, 1);
  db.close();
});
