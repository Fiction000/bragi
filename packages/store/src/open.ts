import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { createIndex, indexIsCurrent, isCorruption, isLockError, migrateState, quickCheck, StoreError } from './migrate.ts';
import { ulid } from './model.ts';
import { loadSqlite, type DatabaseSync } from './sqlite.ts';

export interface WorkspaceMeta {
  /** The workspace name shown to the author. */
  root_display?: string;
  /** The root's real path when last opened, so a moved folder can offer to keep its state. */
  last_root?: string;
}

export interface OpenStoreOptions {
  /** Bragi's own folder (Application Support/Bragi/state). Created 0700. Never the manuscript folder. */
  stateDir: string;
  /** workspaceKeyFor(): 32 lowercase hex characters. */
  workspaceKey: string;
  workspaceMeta?: WorkspaceMeta;
  /** Take a backupState() generation right after opening. */
  backupOnOpen?: boolean;
  /** How long to wait for another connection's lock before failing with STORE_BUSY. Default 5000. */
  busyTimeoutMs?: number;
}

export interface StorePaths { stateDir: string; index: string; state: string; meta: string; backups: string }

export interface Store {
  /** One connection: index.sqlite as main, state.sqlite attached as "state". */
  readonly db: DatabaseSync;
  readonly workspaceKey: string;
  readonly paths: StorePaths;
  /** index.sqlite was missing, damaged or from another schema version, and was created anew. */
  readonly indexRebuilt: boolean;
  getIndexVersion(): number;
  /** Increments index_meta.version and returns the new value. */
  bumpIndexVersion(): number;
  /** Deletes index.sqlite and creates it empty; state.sqlite is untouched. */
  rebuildIndex(): void;
  /** Copies state.sqlite into backups/ with VACUUM INTO and keeps the newest `maxGenerations` (default 7). Returns the new file. */
  backupState(opts?: { maxGenerations?: number }): string;
  close(): void;
}

const KEY_RE = /^[0-9a-f]{32}$/;
const DIR_MODE = 0o700;
export const DEFAULT_BUSY_TIMEOUT_MS = 5000;

const removeDatabaseFiles = (file: string) => { for (const f of [file, `${file}-wal`, `${file}-shm`, `${file}-journal`]) rmSync(f, { force: true }); };

function makePrivateDir(dir: string) {
  mkdirSync(dir, { recursive: true, mode: DIR_MODE });
  if (process.platform !== 'win32') chmodSync(dir, DIR_MODE);
}

/** Waits up to `ms` for another connection's lock. Set before anything reads the file, so a lock is never read as damage. */
const setBusyTimeout = (db: DatabaseSync, ms: number) => db.exec(`PRAGMA busy_timeout = ${ms}`);

const busy = (file: string, cause: unknown) =>
  new StoreError('STORE_BUSY', `${path.basename(file)} is locked by another connection; nothing was changed`, { cause });

/**
 * Checks and migrates state.sqlite on a connection of its own. A damaged file is reported and left exactly where it is;
 * a locked one is reported as busy.
 */
function prepareState(file: string, workspaceKey: string, busyTimeoutMs: number) {
  const { DatabaseSync } = loadSqlite();
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(file);
    setBusyTimeout(db, busyTimeoutMs);
    quickCheck(db);
    db.exec('PRAGMA journal_mode = WAL');
    migrateState(db, workspaceKey);
  } catch (error) {
    if (isLockError(error)) throw busy(file, error);
    if (isCorruption(error)) throw new StoreError('STATE_CORRUPT', `state.sqlite failed its integrity check and was left in place: ${file}`, { cause: error });
    throw error;
  } finally {
    db?.close();
  }
}

/**
 * Opens index.sqlite, replacing it only when it is damaged, not a database, or from another schema or workspace.
 * A locked file is reported as busy and never deleted. Returns the connection and whether the file was replaced.
 */
function openIndex(file: string, workspaceKey: string, replace: boolean, busyTimeoutMs: number): { db: DatabaseSync; replaced: boolean } {
  const { DatabaseSync } = loadSqlite();
  if (!replace && existsSync(file)) {
    let db: DatabaseSync | undefined;
    let current = false;
    try {
      db = new DatabaseSync(file);
      setBusyTimeout(db, busyTimeoutMs);
      current = indexIsCurrent(db, workspaceKey);
    } catch (error) {
      db?.close();
      if (isLockError(error)) throw busy(file, error);
      if (!isCorruption(error)) throw error;
      db = undefined;
    }
    if (current) return { db: db!, replaced: false };
    db?.close();
    replace = true;
  }
  if (replace) removeDatabaseFiles(file);
  const db = new DatabaseSync(file);
  try {
    setBusyTimeout(db, busyTimeoutMs);
    createIndex(db, workspaceKey);
  } catch (error) {
    db.close();
    throw isLockError(error) ? busy(file, error) : error;
  }
  return { db, replaced: replace };
}

function connect(paths: StorePaths, workspaceKey: string, replaceIndex: boolean, busyTimeoutMs: number) {
  const { db, replaced } = openIndex(paths.index, workspaceKey, replaceIndex, busyTimeoutMs);
  try {
    db.prepare('ATTACH DATABASE ? AS state').run(paths.state);
    db.exec(`
      PRAGMA main.journal_mode = WAL;
      PRAGMA state.journal_mode = WAL;
      PRAGMA main.synchronous = NORMAL;
      PRAGMA state.synchronous = FULL;
      PRAGMA foreign_keys = ON;
      PRAGMA temp_store = MEMORY;
      PRAGMA main.mmap_size = 268435456;
      PRAGMA state.mmap_size = 268435456;
      PRAGMA main.cache_size = -65536;
      PRAGMA state.cache_size = -65536;
    `);
  } catch (error) {
    db.close();
    throw isLockError(error) ? busy(paths.index, error) : error;
  }
  return { db, replaced };
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

function writeMeta(file: string, workspaceKey: string, given: WorkspaceMeta | undefined) {
  let previous: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'));
    if (isRecord(parsed)) previous = parsed;
  } catch { /* first open, or unreadable: start over */ }
  const now = new Date().toISOString();
  const meta = {
    workspace_key: workspaceKey,
    root_display: given?.root_display ?? previous.root_display ?? null,
    last_root: given?.last_root ?? previous.last_root ?? null,
    created_at: typeof previous.created_at === 'string' ? previous.created_at : now,
    updated_at: now,
  };
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(meta, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, file);
}

export function openStore(options: OpenStoreOptions): Store {
  const { workspaceKey } = options;
  if (!KEY_RE.test(workspaceKey)) throw new Error('workspaceKey must be 32 lowercase hex characters (workspaceKeyFor())');
  const busyTimeoutMs = options.busyTimeoutMs ?? DEFAULT_BUSY_TIMEOUT_MS;
  if (!Number.isInteger(busyTimeoutMs) || busyTimeoutMs < 0) throw new Error('busyTimeoutMs must be a non-negative integer');
  const stateDir = path.resolve(options.stateDir);
  const paths: StorePaths = {
    stateDir,
    index: path.join(stateDir, `${workspaceKey}.index.sqlite`),
    state: path.join(stateDir, `${workspaceKey}.state.sqlite`),
    meta: path.join(stateDir, `${workspaceKey}.json`),
    backups: path.join(stateDir, 'backups'),
  };
  makePrivateDir(stateDir);
  makePrivateDir(paths.backups);
  const stateExisted = existsSync(paths.state);
  prepareState(paths.state, workspaceKey, busyTimeoutMs);
  const indexExisted = existsSync(paths.index);
  const first = connect(paths, workspaceKey, false, busyTimeoutMs);
  let db: DatabaseSync | null = first.db;
  const indexRebuilt = first.replaced || (stateExisted && !indexExisted);

  const live = () => {
    if (!db) throw new StoreError('STORE_CLOSED', 'The store is closed');
    return db;
  };

  const store: Store = {
    get db() { return live(); },
    workspaceKey,
    paths,
    indexRebuilt,
    getIndexVersion: () => (live().prepare('SELECT version FROM index_meta WHERE id = 1').get() as { version: number }).version,
    bumpIndexVersion: () => (live().prepare('UPDATE index_meta SET version = version + 1 WHERE id = 1 RETURNING version').get() as { version: number }).version,
    rebuildIndex() {
      live().close();
      db = null;
      db = connect(paths, workspaceKey, true, busyTimeoutMs).db;
    },
    backupState({ maxGenerations = 7 } = {}) {
      if (!Number.isInteger(maxGenerations) || maxGenerations < 1) throw new Error('maxGenerations must be a positive integer');
      const prefix = `${workspaceKey}.state.`;
      const target = path.join(paths.backups, `${prefix}${ulid()}.sqlite`);
      // Bound as a parameter, so quotes or other characters in the path cannot change the statement.
      live().prepare('VACUUM state INTO ?').run(target);
      const generations = readdirSync(paths.backups).filter(f => f.startsWith(prefix) && f.endsWith('.sqlite')).sort();
      for (const old of generations.slice(0, -maxGenerations)) rmSync(path.join(paths.backups, old), { force: true });
      return target;
    },
    close() {
      db?.close();
      db = null;
    },
  };

  try {
    writeMeta(paths.meta, workspaceKey, options.workspaceMeta);
    if (options.backupOnOpen) store.backupState();
  } catch (error) {
    store.close();
    throw error;
  }
  return store;
}
