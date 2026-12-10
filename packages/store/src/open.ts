import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { createIndex, indexIsCurrent, migrateState, quickCheck, StoreError } from './migrate.ts';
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

const removeDatabaseFiles = (file: string) => { for (const f of [file, `${file}-wal`, `${file}-shm`, `${file}-journal`]) rmSync(f, { force: true }); };

function makePrivateDir(dir: string) {
  mkdirSync(dir, { recursive: true, mode: DIR_MODE });
  if (process.platform !== 'win32') chmodSync(dir, DIR_MODE);
}

/** Checks and migrates state.sqlite on a connection of its own. A damaged file is reported and left exactly where it is. */
function prepareState(file: string, workspaceKey: string) {
  const { DatabaseSync } = loadSqlite();
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(file);
    quickCheck(db);
  } catch (cause) {
    db?.close();
    throw new StoreError('STATE_CORRUPT', `state.sqlite failed its integrity check and was left in place: ${file}`, { cause });
  }
  try {
    db.exec('PRAGMA journal_mode = WAL');
    migrateState(db, workspaceKey);
  } finally {
    db.close();
  }
}

/** Opens index.sqlite, replacing it when it cannot be used. Returns the connection and whether it was replaced. */
function openIndex(file: string, workspaceKey: string, replace: boolean): { db: DatabaseSync; replaced: boolean } {
  const { DatabaseSync } = loadSqlite();
  if (!replace && existsSync(file)) {
    let db: DatabaseSync | undefined;
    try {
      db = new DatabaseSync(file);
      if (indexIsCurrent(db, workspaceKey)) return { db, replaced: false };
    } catch { /* damaged: replaced below */ }
    db?.close();
    replace = true;
  }
  if (replace) removeDatabaseFiles(file);
  const db = new DatabaseSync(file);
  try { createIndex(db, workspaceKey); } catch (error) { db.close(); throw error; }
  return { db, replaced: replace };
}

function connect(paths: StorePaths, workspaceKey: string, replaceIndex: boolean) {
  const { db, replaced } = openIndex(paths.index, workspaceKey, replaceIndex);
  try {
    db.exec('PRAGMA busy_timeout = 5000');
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
    throw error;
  }
  return { db, replaced };
}

function writeMeta(file: string, workspaceKey: string, given: WorkspaceMeta | undefined) {
  let previous: Record<string, unknown> = {};
  try { previous = JSON.parse(readFileSync(file, 'utf8')); } catch { /* first open, or unreadable: start over */ }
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
  prepareState(paths.state, workspaceKey);
  const indexExisted = existsSync(paths.index);
  let current = connect(paths, workspaceKey, false);
  let db: DatabaseSync | null = current.db;
  const indexRebuilt = current.replaced || (stateExisted && !indexExisted);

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
      current = connect(paths, workspaceKey, true);
      db = current.db;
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
