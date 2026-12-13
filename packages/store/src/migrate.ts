import { randomBytes } from 'node:crypto';
import { closeSync, constants, existsSync, linkSync, openSync, readFileSync, rmSync, statSync, unlinkSync, writeSync } from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from './sqlite.ts';
import { INDEX_DDL, INDEX_SCHEMA_VERSION, STATE_MIGRATIONS, STATE_SCHEMA_VERSION } from './schema.ts';

export type StoreErrorCode = 'STATE_CORRUPT' | 'STATE_SCHEMA_UNSUPPORTED' | 'STORE_BUSY' | 'STORE_CLOSED';

export class StoreError extends Error {
  readonly code: StoreErrorCode;
  constructor(code: StoreErrorCode, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'StoreError';
    this.code = code;
  }
}

/** quick_check found damage. */
class IntegrityError extends Error {}

const errcode = (error: unknown) => (error as { errcode?: unknown } | null)?.errcode;
const primary = (error: unknown) => { const code = errcode(error); return typeof code === 'number' ? code & 0xff : undefined; };

/** SQLITE_BUSY or SQLITE_LOCKED (extended codes such as BUSY_RECOVERY share the low byte): another connection holds the file. */
export const isLockError = (error: unknown) => primary(error) === 5 || primary(error) === 6;

/** The file itself is damaged or not a database: SQLITE_CORRUPT, SQLITE_NOTADB, or quick_check reporting problems. */
export const isCorruption = (error: unknown) => error instanceof IntegrityError || primary(error) === 11 || primary(error) === 26;

export function transaction(db: DatabaseSync, work: () => void, mode: 'IMMEDIATE' | 'EXCLUSIVE' = 'IMMEDIATE') {
  db.exec(`BEGIN ${mode}`);
  try { work(); db.exec('COMMIT'); }
  catch (error) {
    // SQLite may already have rolled back (SQLITE_FULL, SQLITE_IOERR, ...); the original error is what matters.
    try { db.exec('ROLLBACK'); } catch { /* no transaction left to roll back */ }
    throw error;
  }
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
  if (rows.length !== 1 || rows[0]!.quick_check !== 'ok') throw new IntegrityError(`quick_check: ${rows.map(r => r.quick_check).join('; ')}`);
}

/** Whether an index file can be used as is: intact, ours, and of this schema version. */
export function indexIsCurrent(db: DatabaseSync, workspaceKey: string): boolean {
  quickCheck(db);
  const meta = schemaMeta(db);
  return meta?.get('kind') === 'index' && meta.get('workspace_key') === workspaceKey && meta.get('schema_version') === String(INDEX_SCHEMA_VERSION);
}

function writeIndexSchema(db: DatabaseSync, workspaceKey: string) {
  db.exec(INDEX_DDL);
  const put = db.prepare('INSERT INTO schema_meta (key, value) VALUES (?, ?)');
  put.run('schema_version', String(INDEX_SCHEMA_VERSION));
  put.run('kind', 'index');
  put.run('workspace_key', workspaceKey);
}

/** Creates the index schema in an empty file. Does nothing if another connection created it while this one waited. */
export function createIndex(db: DatabaseSync, workspaceKey: string) {
  transaction(db, () => {
    if (schemaMeta(db)) return;
    writeIndexSchema(db, workspaceKey);
  });
}

/** Every index table, children before the tables they reference. */
const INDEX_TABLES = [
  'copy_entries_fts', 'copy_entries_rowmap', 'copy_entries_index', 'copy_catalogs_index',
  'documents_fts', 'documents_rowmap', 'ast_nodes', 'sync_state', 'decisions_index', 'folder_counts', 'documents', 'sources', 'index_meta', 'schema_meta',
];

/**
 * Empties the index in place, in one exclusive transaction: the file and every open connection to it stay valid, and
 * index_version starts again at 0. Touches only `main`, never the attached state.
 */
export function resetIndex(db: DatabaseSync, workspaceKey: string) {
  transaction(db, () => {
    for (const table of INDEX_TABLES) db.exec(`DROP TABLE IF EXISTS main.${table}`);
    writeIndexSchema(db, workspaceKey);
  }, 'EXCLUSIVE');
}

/**
 * The schema version of a state file, 0 when it is empty. Refuses files this build must not touch: a newer Bragi's,
 * another workspace's, or one with tables that is not a Bragi state file. Reads only.
 */
export function stateVersion(db: DatabaseSync, workspaceKey: string): number {
  const meta = schemaMeta(db);
  if (!meta) {
    if (tableCount(db) > 0) throw new StoreError('STATE_SCHEMA_UNSUPPORTED', 'state.sqlite has tables but no schema_meta');
    return 0;
  }
  if (meta.get('kind') !== 'state' || meta.get('workspace_key') !== workspaceKey) {
    throw new StoreError('STATE_SCHEMA_UNSUPPORTED', 'state.sqlite belongs to another workspace or is not a state file');
  }
  const version = Number(meta.get('schema_version'));
  if (!Number.isInteger(version) || version < 1 || version > STATE_SCHEMA_VERSION) {
    throw new StoreError('STATE_SCHEMA_UNSUPPORTED', `state.sqlite schema_version ${meta.get('schema_version')} is not supported (this build: ${STATE_SCHEMA_VERSION})`);
  }
  return version;
}

export interface MigrateStateOptions {
  now?: () => Date;
  /** Max ms to wait for another process's migration lock before failing with STORE_BUSY. Default 10000. */
  lockTimeoutMs?: number;
  /** Age in ms after which an abandoned migration lock file may be reclaimed. Default 60000. */
  staleLockMs?: number;
}

const DEFAULT_LOCK_TIMEOUT_MS = 10_000;
const DEFAULT_STALE_LOCK_MS = 60_000;
const SLEEP_BUF = new Int32Array(new SharedArrayBuffer(4));
const sleepSync = (ms: number) => { Atomics.wait(SLEEP_BUF, 0, 0, ms); };

function mainDatabaseFile(db: DatabaseSync): string | null {
  const rows = db.prepare('PRAGMA database_list').all() as Array<{ name: string; file: string }>;
  const file = rows.find(r => r.name === 'main')?.file ?? '';
  return file.length > 0 ? file : null;
}

function isPidDead(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code === 'ESRCH';
  }
}

function tryReclaimStaleLock(lockPath: string, staleLockMs: number): boolean {
  let st;
  try { st = statSync(lockPath); } catch { return false; }
  let deadPid = false;
  try {
    const parsed = JSON.parse(readFileSync(lockPath, 'utf8')) as { pid?: unknown };
    if (typeof parsed?.pid === 'number') deadPid = isPidDead(parsed.pid);
  } catch { /* unreadable or partial lock; fall back to mtime age */ }
  if (!deadPid && Date.now() - st.mtimeMs < staleLockMs) return false;
  try { unlinkSync(lockPath); return true; } catch { return false; }
}

export interface MigrationLockHooks {
  openLock?: (lockPath: string) => number;
  platform?: NodeJS.Platform;
  sleep?: (ms: number) => void;
}

export function withMigrationLock<T>(
  file: string,
  work: () => T,
  options?: MigrateStateOptions,
  hooks?: MigrationLockHooks,
): T {
  const lockPath = `${file}.migrate.lock`;
  const timeoutMs = options?.lockTimeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS;
  const staleLockMs = options?.staleLockMs ?? DEFAULT_STALE_LOCK_MS;
  const platform = hooks?.platform ?? process.platform;
  const openLock = hooks?.openLock ?? ((p: string) => openSync(p, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600));
  const sleep = hooks?.sleep ?? sleepSync;
  const deadline = Date.now() + timeoutMs;
  let acquired = false;
  for (let attempt = 0; ; attempt++) {
    try {
      const fd = openLock(lockPath);
      try {
        writeSync(fd, JSON.stringify({ pid: process.pid, createdAt: Date.now() }));
      } finally {
        closeSync(fd);
      }
      acquired = true;
      break;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      // On Windows NTFS, concurrent openSync(O_CREAT|O_EXCL) while another process is unlinking the lock file
      // can return EPERM (STATUS_DELETE_PENDING), EBUSY, or EACCES transiently.
      const retryable = code === 'EEXIST' || (platform === 'win32' && (code === 'EPERM' || code === 'EBUSY' || code === 'EACCES'));
      if (!retryable) throw error;
      if (code === 'EEXIST' && tryReclaimStaleLock(lockPath, staleLockMs)) continue;
      if (Date.now() >= deadline) {
        throw new StoreError('STORE_BUSY', `${path.basename(file)} migration lock is held by another connection; nothing was changed`, { cause: error });
      }
      sleep(Math.min(5 + attempt * 5, 25));
    }
  }
  try {
    return work();
  } finally {
    if (acquired) rmSync(lockPath, { force: true, maxRetries: 5, retryDelay: 20 });
  }
}

function backupCandidatePath(dir: string, stem: string, oldVersion: number, ts: string, suffix: number): string {
  return path.join(dir, suffix === 0 ? `${stem}.v${oldVersion}-${ts}.sqlite` : `${stem}.v${oldVersion}-${ts}-${suffix}.sqlite`);
}

/**
 * Writes a standalone VACUUM INTO backup to a caller-unique temp file and publishes it via atomic linkSync
 * (never overwriting or deleting any existing backup target). Only the temp file is removed in finally.
 */
export function backupBeforeForwardMigration(db: DatabaseSync, file: string, oldVersion: number, options?: MigrateStateOptions): string | null {
  if (!file || !existsSync(file)) return null;
  const dir = path.dirname(file);
  const stem = path.basename(file, '.sqlite');
  const ts = (options?.now?.() ?? new Date()).toISOString().replace(/[:.]/g, '-');
  const tmp = path.join(dir, `.${stem}.v${oldVersion}-${process.pid}-${randomBytes(6).toString('hex')}.tmp.sqlite`);
  try {
    db.prepare('VACUUM INTO ?').run(tmp);
    for (let i = 0; ; i++) {
      const candidate = backupCandidatePath(dir, stem, oldVersion, ts, i);
      try {
        linkSync(tmp, candidate);
        return candidate;
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code === 'EEXIST') continue;
        throw error;
      }
    }
  } finally {
    for (const f of [tmp, `${tmp}-wal`, `${tmp}-shm`, `${tmp}-journal`]) rmSync(f, { force: true, maxRetries: 5, retryDelay: 20 });
  }
}

function runStateMigrations(db: DatabaseSync, workspaceKey: string) {
  transaction(db, () => {
    for (let v = stateVersion(db, workspaceKey); v < STATE_SCHEMA_VERSION; v++) {
      db.exec(STATE_MIGRATIONS[v]!);
      const put = db.prepare('INSERT INTO schema_meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value');
      put.run('schema_version', String(v + 1));
      put.run('kind', 'state');
      put.run('workspace_key', workspaceKey);
    }
  });
}

/**
 * Brings state.sqlite up to STATE_SCHEMA_VERSION in one write transaction. Before a forward migration of an existing
 * file (v >= 1), serializes across processes via a sidecar lock file, re-checks stateVersion under that lock, and
 * writes one atomic VACUUM INTO backup beside the state file; if backup fails, the migration does not run.
 */
export function migrateState(db: DatabaseSync, workspaceKey: string, options?: MigrateStateOptions) {
  const before = stateVersion(db, workspaceKey);
  if (before === STATE_SCHEMA_VERSION) return;
  if (before === 0) {
    runStateMigrations(db, workspaceKey);
    return;
  }
  const file = mainDatabaseFile(db);
  if (!file || !existsSync(file)) {
    runStateMigrations(db, workspaceKey);
    return;
  }
  withMigrationLock(file, () => {
    const current = stateVersion(db, workspaceKey);
    if (current === STATE_SCHEMA_VERSION) return;
    if (current >= 1 && current < STATE_SCHEMA_VERSION) {
      backupBeforeForwardMigration(db, file, current, options);
    }
    runStateMigrations(db, workspaceKey);
  }, options);
}
