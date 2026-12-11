// Thin adapter bridge between apps/editor and @wle/store (re-exported via @wle/core).
// Lazily opens and caches the workspace sidecar SQLite store outside the manuscript folder,
// manages plain source registration and doc_id aliases, records user_edit_events without ever
// blocking or rolling back durable file saves, and exposes 3-way conflict diffing.
import { realpathSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  computeBlockEditPairs,
  DEFAULT_MAX_BATCH_SIZE,
  DEFAULT_MAX_FILE_BYTES,
  detectDialectProfile,
  generateDocId,
  openStore,
  pathKeyFor,
  reconcileEditLogOnStartup,
  recordUserEdit,
  resolveDocIdByAlias,
  sha256Hex,
  sourceIdFor,
  threeWayBlockDiff,
  upsertDocAlias,
  workspaceKeyFor,
} from '@wle/core';

const inside = (parent, child) => child === parent || child.startsWith(parent + path.sep);

function realpathAllowMissingSync(target) {
  const rest = [];
  let cur = path.resolve(target);
  for (;;) {
    try { return path.join(realpathSync(cur), ...rest.reverse()); }
    catch (error) {
      if (error.code !== 'ENOENT') throw error;
      const parent = path.dirname(cur);
      if (parent === cur) return path.resolve(target);
      rest.push(path.basename(cur));
      cur = parent;
    }
  }
}

/**
 * Resolves the sidecar SQLite state directory, never inside a user manuscript folder.
 * Precedence: explicit storeDir -> env.BRAGI_STORE_DIR -> OS Application Support / state dir.
 */
export function resolveStoreDir({ storeDir, env = process.env, home, platform = process.platform } = {}) {
  if (typeof storeDir === 'string' && storeDir.trim()) return path.resolve(storeDir);
  if (typeof env?.BRAGI_STORE_DIR === 'string' && env.BRAGI_STORE_DIR.trim()) return path.resolve(env.BRAGI_STORE_DIR);
  const resolvedHome = home || (platform === 'win32' ? (env?.USERPROFILE || env?.HOME) : env?.HOME) || os.homedir();
  if (platform === 'darwin') return path.join(resolvedHome, 'Library', 'Application Support', 'Bragi', 'state');
  if (platform === 'win32') return path.join(env?.APPDATA || path.join(resolvedHome, 'AppData', 'Roaming'), 'Bragi', 'state');
  return path.join(env?.XDG_STATE_HOME || path.join(resolvedHome, '.local', 'state'), 'bragi', 'state');
}

function sourceKindOf(scope) {
  if (scope?.kind === 'github') return 'github';
  if (scope?.kind === 'sample') return 'sample';
  return 'local_fs';
}

/**
 * Creates a lazily opened sidecar Store bridge for one workspace.
 * Every write-side call (`recordEdit`, `reconcileEditLog`) catches SQLite/busy errors and warns
 * instead of throwing, so durable Markdown writes are never rolled back.
 */
/** Short default busy timeout so synchronous SQLite writes never stall HTTP handlers for seconds; edits stay durable in files. */
export const DEFAULT_BRIDGE_BUSY_TIMEOUT_MS = 250;

export function createStoreBridge({
  vaultRoot,
  dialectProfile = null,
  scope = null,
  storeDir = undefined,
  env = process.env,
  home = undefined,
  busyTimeoutMs = DEFAULT_BRIDGE_BUSY_TIMEOUT_MS,
  onWarning = (label, error) => console.warn(`store-bridge(${label}): ${error?.message ?? error}`),
}) {
  if (!vaultRoot) throw new Error('createStoreBridge requires vaultRoot');
  let store = null;
  let closed = false;
  let rootReal = null;
  let sourceId = null;
  let resolvedProfile = null;
  const caseInsensitive = process.platform === 'darwin' || process.platform === 'win32';

  const ensureOpen = () => {
    if (closed) return null;
    if (store) return store;
    rootReal = realpathSync(vaultRoot);
    const stateDir = resolveStoreDir({ storeDir, env, home });
    if (inside(rootReal, realpathAllowMissingSync(stateDir))) {
      throw new Error('Refusing to place SQLite store inside the manuscript folder');
    }
    const workspaceKey = workspaceKeyFor(rootReal);
    const opened = openStore({
      stateDir,
      workspaceKey,
      workspaceMeta: { root_display: path.basename(rootReal), last_root: rootReal },
      busyTimeoutMs,
    });
    try {
      resolvedProfile = dialectProfile ?? (scope?.kind === 'obsidian' ? 'obsidian' : detectDialectProfile(rootReal));
      const sourceUri = pathToFileURL(rootReal).href;
      sourceId = sourceIdFor(sourceUri);
      const kind = sourceKindOf(scope);
      const capabilities = {
        bidirectional: true,
        import_only: false,
        supports_watch: true,
        supports_history: kind === 'github',
        supports_pr: kind === 'github',
        dialect: resolvedProfile,
        max_batch_size: DEFAULT_MAX_BATCH_SIZE,
        max_file_bytes: DEFAULT_MAX_FILE_BYTES,
        case_insensitive_paths: caseInsensitive,
      };
      const now = new Date().toISOString();
      opened.db.prepare(`
        INSERT INTO sources (source_id, kind, source_uri, root_realpath, dialect_profile, scope_json, capabilities_json, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT (source_id) DO UPDATE SET
          kind = excluded.kind,
          root_realpath = excluded.root_realpath,
          dialect_profile = excluded.dialect_profile,
          scope_json = excluded.scope_json,
          capabilities_json = excluded.capabilities_json,
          updated_at = excluded.updated_at
      `).run(sourceId, kind, sourceUri, rootReal, resolvedProfile, JSON.stringify(scope ?? null), JSON.stringify(capabilities), now, now);
      store = opened;
      return store;
    } catch (error) {
      opened.close();
      throw error;
    }
  };

  const resolveDocId = (s, { relativePath, slug }) => {
    const normalizedRel = typeof relativePath === 'string' && relativePath ? relativePath.replace(/\\/g, '/').normalize('NFC') : null;
    const pKey = normalizedRel ? pathKeyFor(normalizedRel, { caseInsensitive }) : null;
    const pathAlias = pKey ? `path:${sourceId}:${pKey}` : null;
    const slugAlias = typeof slug === 'string' && slug ? `slug:${slug}` : null;

    let docId = null;
    if (pKey) {
      const existing = s.db.prepare('SELECT doc_id FROM documents WHERE source_id = ? AND path_key = ?').get(sourceId, pKey);
      if (existing?.doc_id) docId = existing.doc_id;
    }
    if (!docId && pathAlias) docId = resolveDocIdByAlias(s.db, pathAlias);
    if (!docId && slugAlias) docId = resolveDocIdByAlias(s.db, slugAlias);
    if (!docId) docId = generateDocId();

    if (pathAlias) upsertDocAlias(s.db, { alias: pathAlias, doc_id: docId, origin: 'auto' });
    if (slugAlias) upsertDocAlias(s.db, { alias: slugAlias, doc_id: docId, origin: 'auto' });
    return docId;
  };

  return {
    recordEdit({ relativePath, slug, runRef, kind, beforeText = '', afterText = '', beforeHash, afterHash, proposalId = null, actor = 'author', durableRef }) {
      try {
        const s = ensureOpen();
        if (!s) return null;
        const doc_id = resolveDocId(s, { relativePath, slug });
        const pairs = computeBlockEditPairs(beforeText, afterText);
        const before_hash = beforeHash ?? sha256Hex(beforeText);
        const after_hash = afterHash ?? sha256Hex(afterText);
        const result = recordUserEdit(s, {
          doc_id,
          run_ref: runRef,
          kind,
          before_hash,
          after_hash,
          pairs,
          proposal_id: proposalId ?? null,
          actor,
          durable_ref: durableRef,
        });
        return { ...result, doc_id };
      } catch (error) {
        onWarning?.('recordEdit', error);
        return null;
      }
    },

    reconcileEditLog({ relativePath, slug, runRef, durableRef, currentText, currentHash, previousText }) {
      try {
        const s = ensureOpen();
        if (!s) return undefined;
        const doc_id = resolveDocId(s, { relativePath, slug });
        return reconcileEditLogOnStartup(s, {
          doc_id,
          run_ref: runRef,
          durable_ref: durableRef,
          currentText,
          currentHash: currentHash ?? sha256Hex(currentText),
          previousText,
        });
      } catch (error) {
        onWarning?.('reconcileEditLog', error);
        return undefined;
      }
    },

    buildConflictDiff({ baseText, externalText, authorText }) {
      return threeWayBlockDiff({ baseText, externalText, authorText });
    },

    close() {
      closed = true;
      store?.close();
      store = null;
    },
  };
}
