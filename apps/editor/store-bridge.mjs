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
  createLocalFsAdapter,
  createSyncEngine,
  DEFAULT_MAX_BATCH_SIZE,
  DEFAULT_MAX_FILE_BYTES,
  detectDialectProfile,
  enqueueWebhookEvent,
  generateDocId,
  openStore,
  pathKeyFor,
  reconcileEditLogOnStartup,
  recordUserEdit,
  resolveDocIdByAlias,
  sha256Hex,
  sourceIdFor,
  threeWayBlockDiff,
  transaction,
  upsertDocAlias,
  webhookIdempotencyKey,
  workspaceKeyFor,
} from '@wle/core';

const DECISION_KIND = { accepted: 'accept_patch', rejected: 'reject_patch' };
// The webhook envelope refuses anything that reads like a path; a title with a slash is simply left out.
const pathLike = value => typeof value !== 'string' || value === '' || /[/\\]/.test(value) || /^[A-Za-z]:/.test(value) || value === '.' || value === '..' || value.startsWith('~');
const statusError = (status, message) => Object.assign(new Error(message), { status });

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
  let engine = null;
  let closed = false;
  // One close for every caller: a second close() waits for the first instead of answering before it is done.
  let closing = null;
  let rootReal = null;
  let sourceId = null;
  let workspaceKey = null;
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
    workspaceKey = workspaceKeyFor(rootReal);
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

  // Who the event is about, by name only: the workspace's key and folder name, the document's title and slug.
  const envelopeNames = (workspaceName, docMeta) => {
    const doc = {
      ...(!pathLike(docMeta?.title) ? { title: docMeta.title } : {}),
      ...(!pathLike(docMeta?.slug) ? { slug: docMeta.slug } : {}),
    };
    return { workspace: { id: workspaceKey, name: pathLike(workspaceName) ? path.basename(rootReal) : workspaceName }, ...(Object.keys(doc).length ? { doc } : {}) };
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

    /**
     * The document's pending text_patch proposals, shaped like the editor's own suggestions. A store that cannot be read
     * shows none: the editor's suggestions.json still works without it.
     */
    listPendingPatchProposals({ relativePath, slug }, { strict = false } = {}) {
      try {
        const s = ensureOpen();
        if (!s) { if (strict) throw statusError(503, "Store is closed"); return []; }
        const docId = resolveDocId(s, { relativePath, slug });
        return s.db.prepare(`SELECT proposal_id, expected_before, replacement, rationale, category, author_agent, finding_ref, review_result_id, created_at
            FROM state.proposals WHERE doc_id = ? AND kind = 'text_patch' AND status = 'pending' ORDER BY created_at, proposal_id`).all(docId)
          .map(row => ({
            id: row.proposal_id,
            quote: row.expected_before,
            replacement: row.replacement,
            rationale: row.rationale,
            category: row.category,
            author_agent: row.author_agent,
            author: row.author_agent,
            status: 'pending',
            source: 'store_proposal',
            created_at: row.created_at,
            ...(row.finding_ref ? { finding_ref: row.finding_ref } : {}),
            ...(row.review_result_id ? { review_result_id: row.review_result_id } : {}),
          }));
      } catch (error) {
        onWarning?.('listPendingPatchProposals', error);
        // The editor list goes on without them; a caller about to resolve one (strict) learns the store is unavailable.
        if (strict) throw error.status ? error : statusError(503, 'The proposal store could not be read');
        return [];
      }
    },

    /**
     * Accepts or rejects one pending text_patch proposal of this document. One IMMEDIATE transaction moves the proposal,
     * logs the author's accept_patch / reject_patch edit and queues the proposal.accepted / proposal.rejected webhook, so
     * none of them exists without the others. Throws { status: 409 } when the proposal is not pending (any more).
     */
    resolvePatchProposal({ proposalId, decision, resolvedBy = 'author', appliedHash = null, reason, workspaceName, docMeta, relativePath, slug, runRef, beforeText = '', afterText = '', beforeHash, afterHash, durableRef }) {
      if (!DECISION_KIND[decision]) throw statusError(400, 'decision must be accepted or rejected');
      const s = ensureOpen();
      if (!s) throw statusError(503, 'Store is closed');
      const docId = resolveDocId(s, { relativePath, slug });
      const now = new Date().toISOString();
      let event = null;
      transaction(s.db, () => {
        const row = s.db.prepare(`SELECT author_agent, category, finding_ref FROM state.proposals WHERE proposal_id = ? AND doc_id = ? AND kind = 'text_patch'`).get(proposalId, docId);
        if (!row) throw statusError(409, 'No such proposal for this document');
        const { changes } = s.db.prepare(`UPDATE state.proposals SET status = ?, resolved_by = ?, resolved_at = ?, applied_hash = ?, updated_at = ?
            WHERE proposal_id = ? AND kind = 'text_patch' AND status = 'pending'`)
          .run(decision, resolvedBy, now, decision === 'accepted' ? appliedHash : null, now, proposalId);
        if (changes === 0) throw statusError(409, 'Proposal is no longer pending');
        event = recordUserEdit(s, {
          doc_id: docId,
          run_ref: runRef,
          kind: DECISION_KIND[decision],
          before_hash: beforeHash ?? sha256Hex(beforeText),
          after_hash: afterHash ?? sha256Hex(afterText),
          pairs: computeBlockEditPairs(beforeText, afterText),
          proposal_id: proposalId,
          actor: 'author',
          durable_ref: durableRef,
          occurred_at: now,
        });
        const event_type = `proposal.${decision}`;
        enqueueWebhookEvent(s, {
          event: event_type,
          doc_id: docId,
          ...envelopeNames(workspaceName, docMeta),
          actor: 'author',
          occurred_at: now,
          idempotency_key: webhookIdempotencyKey({ event: event_type, proposal_id: proposalId }),
          data: {
            proposal_id: proposalId,
            decision,
            author_agent: row.author_agent,
            category: row.category,
            ...(row.finding_ref ? { finding_ref: row.finding_ref } : {}),
            ...(decision === 'accepted' && appliedHash ? { applied_hash: appliedHash } : {}),
            ...(typeof reason === 'string' && reason.trim() ? { reason: reason.trim().slice(0, 1000) } : {}),
          },
        });
      });
      return { proposal_id: proposalId, status: decision, doc_id: docId, event };
    },

    /**
     * Queues one webhook event about a document of this workspace, for every endpoint that subscribes (or `endpointId`
     * only). `idempotency(doc_id)` names the happening (webhookIdempotencyKey's input), so asking twice queues it once.
     * Throws { status: 503 } when the store is closed.
     */
    enqueueDocEvent({ relativePath, slug, event, idempotency, data, docMeta, workspaceName, mcp, actor = 'author', endpointId }) {
      const s = ensureOpen();
      if (!s) throw statusError(503, 'Store is closed');
      let out;
      transaction(s.db, () => {
        const doc_id = resolveDocId(s, { relativePath, slug });
        out = { doc_id, ...enqueueWebhookEvent(s, {
          event, doc_id, ...envelopeNames(workspaceName, docMeta), actor, ...(mcp ? { mcp } : {}),
          idempotency_key: webhookIdempotencyKey(idempotency(doc_id)), data, ...(endpointId ? { endpoint_id: endpointId } : {}),
        }) };
      });
      return out;
    },

    /**
     * Every recorded review (state.review_results) by the slug of the article it is about: the slug the editor filed the
     * document under, else `slugForPath` of its indexed path. Shaped as scanDrafts and getRecurrence take them. A store
     * that cannot be read gives none, so the list is never lost for it.
     */
    listReviewResults({ slugForPath = null } = {}) {
      const out = new Map();
      try {
        const s = ensureOpen();
        if (!s) return out;
        const rows = s.db.prepare(`SELECT r.review_result_id, r.status, r.created_at, r.findings_json, r.questions_json, d.relative_path,
            (SELECT substr(a.alias, 6) FROM state.doc_aliases a WHERE a.doc_id = r.doc_id AND a.alias LIKE 'slug:%' ORDER BY a.created_at DESC LIMIT 1) AS slug
          FROM state.review_results r LEFT JOIN documents d ON d.doc_id = r.doc_id ORDER BY r.created_at, r.review_result_id`).all();
        for (const row of rows) {
          const slug = row.slug ?? (row.relative_path && slugForPath ? slugForPath(row.relative_path) : null);
          if (!slug) continue;
          const list = out.get(slug) ?? [];
          list.push({ review_result_id: row.review_result_id, status: row.status, created_at: row.created_at, findings: JSON.parse(row.findings_json), questions: JSON.parse(row.questions_json) });
          out.set(slug, list);
        }
      } catch (error) { onWarning?.('listReviewResults', error); }
      return out;
    },

    buildConflictDiff({ baseText, externalText, authorText }) {
      return threeWayBlockDiff({ baseText, externalText, authorText });
    },

    /**
     * The workspace index kept current by a SyncEngine on this bridge's one Store connection (never a second openStore on the
     * same files). Started on first use: the index answers at once from what it holds, the first reconcile runs behind it.
     */
    syncEngine() {
      const s = ensureOpen();
      if (!s) return null;
      if (!engine) {
        const adapter = createLocalFsAdapter({ rootPath: rootReal, dialectProfile: resolvedProfile, caseInsensitivePaths: caseInsensitive });
        engine = createSyncEngine({ store: s, sources: [{ adapter, source_uri: pathToFileURL(rootReal).href, root_realpath: rootReal }], onError: error => onWarning('sync', error) });
        engine.start().catch(error => onWarning('sync', error));
      }
      return engine;
    },

    /** Every live indexed file of the workspace: path, title, write time and the 〔…〕 marks left in it. */
    indexedDocs() {
      const s = ensureOpen();
      if (!s) return [];
      return s.db.prepare('SELECT relative_path, title, updated_ms, placeholders_json FROM documents WHERE source_id = ? AND deleted_at IS NULL').all(sourceId)
        .map(r => ({ rel: r.relative_path, title: r.title, updatedMs: Number(r.updated_ms), marks: JSON.parse(r.placeholders_json) }));
    },

    /** Where the documents an index change names are now (deleted ones left out). */
    pathsOf(docIds) {
      const s = ensureOpen();
      if (!s || docIds.length === 0) return [];
      const get = s.db.prepare('SELECT relative_path FROM documents WHERE doc_id = ? AND deleted_at IS NULL');
      return docIds.map(id => get.get(id)?.relative_path).filter(Boolean);
    },

    store: () => ensureOpen(),
    sourceId: () => (ensureOpen(), sourceId),
    workspaceKey: () => (ensureOpen(), workspaceKey),

    /** Stops the SyncEngine (its watcher and running step) before the store it writes to is closed. */
    close() {
      if (closing) return closing;
      closed = true;
      const s = store, e = engine;
      store = null; engine = null;
      closing = e ? e.close().catch(() => {}).finally(() => s?.close()) : Promise.resolve(s?.close());
      return closing;
    },
  };
}
