import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { createIndex, indexIsCurrent, isCorruption, isLockError, migrateState, quickCheck, resetIndex, stateVersion, StoreError } from './migrate.ts';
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

export interface StorePaths { stateDir: string; index: string; indexLock: string; state: string; meta: string; backups: string }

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

/** Creates `dir` (and any missing parents) as 0700. A directory that already exists keeps its permissions. */
function makePrivateDir(dir: string) {
  const created = mkdirSync(dir, { recursive: true, mode: DIR_MODE });
  // mode is filtered through the umask; parents a umask could narrow would have stopped mkdir already.
  if (created !== undefined && process.platform !== 'win32') chmodSync(dir, DIR_MODE);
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
    stateVersion(db, workspaceKey); // refuse a file this build must not touch before WAL rewrites its header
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
 * Runs `work` holding the workspace's index lock: an exclusive transaction on a small side database
 * (`<key>.index.lock`). The operating system drops the lock when its process dies, so a crash never leaves a stale lock
 * behind. Waits up to `busyTimeoutMs`, then fails with STORE_BUSY without having touched anything.
 */
function withIndexLock<T>(lockFile: string, busyTimeoutMs: number, work: () => T): T {
  const { DatabaseSync } = loadSqlite();
  const lock = new DatabaseSync(lockFile);
  try {
    setBusyTimeout(lock, busyTimeoutMs);
    try { lock.exec('BEGIN EXCLUSIVE'); } catch (error) { throw isLockError(error) ? busy(lockFile, error) : error; }
    try { return work(); } finally { lock.exec('ROLLBACK'); }
  } finally {
    lock.close();
  }
}

/** A connection to index.sqlite when it exists and is usable as is; null when it is missing, damaged or outdated. */
function openCurrentIndex(file: string, workspaceKey: string, busyTimeoutMs: number): DatabaseSync | null {
  if (!existsSync(file)) return null;
  const { DatabaseSync } = loadSqlite();
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(file);
    setBusyTimeout(db, busyTimeoutMs);
    if (indexIsCurrent(db, workspaceKey)) return db;
  } catch (error) {
    db?.close();
    if (isLockError(error)) throw busy(file, error);
    if (!isCorruption(error)) throw error;
    return null;
  }
  db.close();
  return null;
}

/**
 * Deletes index.sqlite and creates it empty. Callers hold the index lock and have established that the file is missing,
 * damaged, outdated or another workspace's; a merely locked file never gets here.
 */
function recreateIndex(file: string, workspaceKey: string, busyTimeoutMs: number): DatabaseSync {
  removeDatabaseFiles(file);
  const db = new (loadSqlite().DatabaseSync)(file);
  try {
    setBusyTimeout(db, busyTimeoutMs);
    createIndex(db, workspaceKey);
  } catch (error) {
    db.close();
    throw isLockError(error) ? busy(file, error) : error;
  }
  return db;
}

/**
 * Opens index.sqlite. Replacing it happens only under the index lock, and only after checking again that no other
 * process has already put a usable index in place while this one waited.
 */
function openIndex(paths: StorePaths, workspaceKey: string, busyTimeoutMs: number): { db: DatabaseSync; replaced: boolean } {
  const current = openCurrentIndex(paths.index, workspaceKey, busyTimeoutMs);
  if (current) return { db: current, replaced: false };
  return withIndexLock(paths.indexLock, busyTimeoutMs, () => {
    const db = openCurrentIndex(paths.index, workspaceKey, busyTimeoutMs);
    if (db) return { db, replaced: false };
    const existed = existsSync(paths.index);
    return { db: recreateIndex(paths.index, workspaceKey, busyTimeoutMs), replaced: existed };
  });
}

/** Applies the connection pragmas to index.sqlite and attaches state.sqlite. Closes `db` if that fails. */
function attachState(db: DatabaseSync, paths: StorePaths): DatabaseSync {
  let file = paths.index;
  try {
    db.exec(`
      PRAGMA main.journal_mode = WAL;
      PRAGMA main.synchronous = NORMAL;
      PRAGMA main.mmap_size = 268435456;
      PRAGMA main.cache_size = -65536;
      PRAGMA foreign_keys = ON;
      PRAGMA temp_store = MEMORY;
    `);
    file = paths.state;
    db.prepare('ATTACH DATABASE ? AS state').run(paths.state);
    db.exec(`
      PRAGMA state.journal_mode = WAL;
      PRAGMA state.synchronous = FULL;
      PRAGMA state.mmap_size = 268435456;
      PRAGMA state.cache_size = -65536;
    `);
  } catch (error) {
    db.close();
    throw isLockError(error) ? busy(file, error) : error;
  }
  return db;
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
  try {
    writeFileSync(tmp, `${JSON.stringify(meta, null, 2)}\n`, { mode: 0o600 });
    renameSync(tmp, file);
  } finally {
    rmSync(tmp, { force: true });
  }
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
    indexLock: path.join(stateDir, `${workspaceKey}.index.lock`),
    state: path.join(stateDir, `${workspaceKey}.state.sqlite`),
    meta: path.join(stateDir, `${workspaceKey}.json`),
    backups: path.join(stateDir, 'backups'),
  };
  makePrivateDir(stateDir);
  makePrivateDir(paths.backups);
  const stateExisted = existsSync(paths.state);
  // Under the workspace lock: switching to WAL and migrating need the file to themselves, and several processes opening
  // one fresh folder at once would otherwise race for that lock and lose with STORE_BUSY.
  withIndexLock(paths.indexLock, busyTimeoutMs, () => prepareState(paths.state, workspaceKey, busyTimeoutMs));
  const indexExisted = existsSync(paths.index);
  const first = openIndex(paths, workspaceKey, busyTimeoutMs);
  let db: DatabaseSync | null = attachState(first.db, paths);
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
      const current = live();
      withIndexLock(paths.indexLock, busyTimeoutMs, () => {
        try {
          resetIndex(current, workspaceKey);
        } catch (error) {
          if (isLockError(error)) throw busy(paths.index, error);
          if (!isCorruption(error)) throw error;
          // The file itself is damaged: replace it. From here until the new connection is ready the store is closed.
          current.close();
          db = null;
          db = attachState(recreateIndex(paths.index, workspaceKey, busyTimeoutMs), paths);
        }
      });
    },
    backupState({ maxGenerations = 7 } = {}) {
      if (!Number.isInteger(maxGenerations) || maxGenerations < 1) throw new Error('maxGenerations must be a positive integer');
      const prefix = `${workspaceKey}.state.`;
      const target = path.join(paths.backups, `${prefix}${ulid()}.sqlite`);
      // Bound as a parameter, so quotes or other characters in the path cannot change the statement.
      try {
        live().prepare('VACUUM state INTO ?').run(target);
      } catch (error) {
        removeDatabaseFiles(target);
        throw isLockError(error) ? busy(paths.state, error) : error;
      }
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
    // Under the workspace lock: on Windows, renaming onto a file another process is reading or renaming fails (EPERM).
    withIndexLock(paths.indexLock, busyTimeoutMs, () => writeMeta(paths.meta, workspaceKey, options.workspaceMeta));
    if (options.backupOnOpen) store.backupState();
  } catch (error) {
    store.close();
    throw error;
  }
  return store;
}
