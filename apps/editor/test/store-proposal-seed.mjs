// Queues text_patch proposals the way the MCP propose_patch tool does, into the sidecar store the editor opens for `root`.
// Shared by the unit tests and the E2E fixture.
import { readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { extractIndexedFields, generateDocId, openStore, pathKeyFor, proposePatch, sha256Hex, sourceIdFor, upsertWebhookEndpoint, workspaceKeyFor } from '@wle/core';

const caseInsensitive = process.platform === 'darwin' || process.platform === 'win32';

export function openWorkspaceStore(rootReal, storeDir) {
  return openStore({ stateDir: storeDir, workspaceKey: workspaceKeyFor(rootReal) });
}

/** The document row for `rel` (created once), as the index would hold it. */
function ensureDocument(store, rootReal, rel, bytes) {
  const sourceUri = pathToFileURL(rootReal).href;
  const sourceId = sourceIdFor(sourceUri);
  const now = new Date().toISOString();
  store.db.prepare(`INSERT INTO sources (source_id, kind, source_uri, root_realpath, dialect_profile, capabilities_json, created_at, updated_at)
    VALUES (?, 'local_fs', ?, ?, 'plain', '{}', ?, ?) ON CONFLICT (source_id) DO NOTHING`).run(sourceId, sourceUri, rootReal, now, now);
  const pathKey = pathKeyFor(rel, { caseInsensitive });
  const existing = store.db.prepare('SELECT doc_id FROM documents WHERE source_id = ? AND path_key = ?').get(sourceId, pathKey);
  if (existing) {
    store.db.prepare('UPDATE documents SET content_hash = ?, byte_size = ? WHERE doc_id = ?').run(sha256Hex(bytes), bytes.length, existing.doc_id);
    return existing.doc_id;
  }
  const docId = generateDocId();
  store.db.prepare(`INSERT INTO documents (doc_id, source_id, relative_path, path_key, dialect_profile, title, content_hash, byte_size, mtime_ns, enc_bom, enc_eol,
      frontmatter_json, folder, updated_ms, indexed_at, slug, run_key, search_text, summary)
    VALUES (?, ?, ?, ?, 'plain', ?, ?, ?, 1, 0, 'lf', '{"status":"ok","protectedKeys":[]}', '', 1000, ?, '', NULL, '', '')`).run(
    docId, sourceId, rel, pathKey, extractIndexedFields(bytes, rel, 'plain').title, sha256Hex(bytes), bytes.length, now);
  return docId;
}

/**
 * Queues one proposal per `patches` entry against the file as it is on disk now. Returns their ids and the doc_id.
 * `endpoint: true` also registers a webhook endpoint for proposal.accepted / proposal.rejected, so the outbox fills.
 */
export async function seedProposals({ root, storeDir, rel, patches, endpoint = true, agent = 'review-agent' }) {
  const rootReal = await realpath(root);
  const store = openWorkspaceStore(rootReal, storeDir);
  try {
    const bytes = await readFile(path.join(rootReal, rel));
    const docId = ensureDocument(store, rootReal, rel, bytes);
    if (endpoint) upsertWebhookEndpoint(store, { name: 'orca', url_secret_ref: 'keychain:orca-webhook', event_types: ['proposal.accepted', 'proposal.rejected'] });
    const reader = { original: async () => new Uint8Array(await readFile(path.join(rootReal, rel))) };
    const ids = [];
    for (const [index, patch] of patches.entries()) {
      const result = await proposePatch(store, reader, {
        doc_id: docId, base_hash: sha256Hex(bytes), expected_before: patch.expected_before, replacement: patch.replacement,
        rationale: patch.rationale ?? 'Tighter wording.', author_agent: agent, category: patch.category ?? 'style', idempotency_key: `seed-${index}-${patch.expected_before}`,
      });
      ids.push(result.proposal_id);
    }
    return { docId, ids };
  } finally {
    store.close();
  }
}

/** Reads rows back for assertions. */
export async function readProposalState({ root, storeDir }) {
  const store = openWorkspaceStore(await realpath(root), storeDir);
  try {
    return {
      proposals: store.db.prepare('SELECT proposal_id, status, resolved_by, resolved_at, applied_hash FROM state.proposals ORDER BY created_at, proposal_id').all().map(r => ({ ...r })),
      events: store.db.prepare('SELECT kind, proposal_id, before_hash, after_hash, pairs_count FROM state.user_edit_events ORDER BY seq').all().map(r => ({ ...r })),
      // A test may drop the outbox to make resolutions fail; then there is none to read.
      outbox: store.db.prepare(`SELECT name FROM state.sqlite_schema WHERE name = 'webhook_outbox'`).get()
        ? store.db.prepare('SELECT event_type, idempotency_key, payload_json FROM state.webhook_outbox ORDER BY created_at, event_id').all().map(r => ({ ...r, payload: JSON.parse(r.payload_json) }))
        : [],
    };
  } finally {
    store.close();
  }
}
