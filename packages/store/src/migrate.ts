import type { DatabaseSync } from './sqlite.ts';
import { INDEX_DDL, INDEX_SCHEMA_VERSION, STATE_MIGRATIONS, STATE_SCHEMA_VERSION } from './schema.ts';

export type StoreErrorCode = 'STATE_CORRUPT' | 'STATE_SCHEMA_UNSUPPORTED' | 'STORE_CLOSED';

export class StoreError extends Error {
  readonly code: StoreErrorCode;
  constructor(code: StoreErrorCode, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'StoreError';
    this.code = code;
  }
}

function transaction(db: DatabaseSync, work: () => void) {
  db.exec('BEGIN IMMEDIATE');
  try { work(); db.exec('COMMIT'); }
  catch (error) { db.exec('ROLLBACK'); throw error; }
}

/** schema_meta as a map, or null when the file has no schema_meta table. */
function schemaMeta(db: DatabaseSync): Map<string, string> | null {
  const exists = db.prepare(`SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'schema_meta'`).get();
  if (!exists) return null;
  return new Map((db.prepare('SELECT key, value FROM schema_meta').all() as { key: string; value: string }[]).map(r => [r.key, r.value]));
}

const tableCount = (db: DatabaseSync) => (db.prepare(`SELECT count(*) AS n FROM sqlite_schema`).get() as { n: number }).n;

/** Throws unless PRAGMA quick_check reports ok. A badly damaged file throws from the PRAGMA itself. */
export function quickCheck(db: DatabaseSync) {
  const rows = db.prepare('PRAGMA quick_check').all() as { quick_check: string }[];
  if (rows.length !== 1 || rows[0]!.quick_check !== 'ok') throw new Error(`quick_check: ${rows.map(r => r.quick_check).join('; ')}`);
}

/** Whether an index file can be used as is: intact, ours, and of this schema version. */
export function indexIsCurrent(db: DatabaseSync, workspaceKey: string): boolean {
  quickCheck(db);
  const meta = schemaMeta(db);
  return meta?.get('kind') === 'index' && meta.get('workspace_key') === workspaceKey && meta.get('schema_version') === String(INDEX_SCHEMA_VERSION);
}

/** Creates the index schema in an empty file. */
export function createIndex(db: DatabaseSync, workspaceKey: string) {
  transaction(db, () => {
    db.exec(INDEX_DDL);
    const put = db.prepare('INSERT INTO schema_meta (key, value) VALUES (?, ?)');
    put.run('schema_version', String(INDEX_SCHEMA_VERSION));
    put.run('kind', 'index');
    put.run('workspace_key', workspaceKey);
  });
}

/**
 * Brings state.sqlite up to STATE_SCHEMA_VERSION, one migration per transaction. Never drops or rewrites what it does
 * not recognize: a file from a newer Bragi, or one that is not a Bragi state file, is refused.
 */
export function migrateState(db: DatabaseSync, workspaceKey: string) {
  const meta = schemaMeta(db);
  if (!meta && tableCount(db) > 0) throw new StoreError('STATE_SCHEMA_UNSUPPORTED', 'state.sqlite has tables but no schema_meta');
  if (meta && (meta.get('kind') !== 'state' || meta.get('workspace_key') !== workspaceKey)) {
    throw new StoreError('STATE_SCHEMA_UNSUPPORTED', 'state.sqlite belongs to another workspace or is not a state file');
  }
  const from = meta ? Number(meta.get('schema_version')) : 0;
  if (!Number.isInteger(from) || (meta !== null && from < 1) || from > STATE_SCHEMA_VERSION) {
    throw new StoreError('STATE_SCHEMA_UNSUPPORTED', `state.sqlite schema_version ${meta?.get('schema_version')} is not supported (this build: ${STATE_SCHEMA_VERSION})`);
  }
  for (let v = from; v < STATE_SCHEMA_VERSION; v++) {
    transaction(db, () => {
      db.exec(STATE_MIGRATIONS[v]!);
      const put = db.prepare('INSERT INTO schema_meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value');
      put.run('schema_version', String(v + 1));
      put.run('kind', 'state');
      put.run('workspace_key', workspaceKey);
    });
  }
}
