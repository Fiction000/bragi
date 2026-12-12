// Copy Table SQLite repository over index.sqlite v3 (main.copy_*_index) and state.sqlite v2 (state.copy_*).
// JSON columns are stored and returned as strings so this layer has no dependency on copy parser modules.
import { BragiToolError } from './errors.ts';
import { transaction } from './migrate.ts';
import { generateUlid, normalizeSearchText, sha256Hex } from './model.ts';
import type { Store } from './open.ts';
import { ftsPhrase, MIN_FTS_CHARS } from './queries.ts';

export const COPY_ENTRY_FLAG_STALE = 1 << 0;
export const COPY_ENTRY_FLAG_UNTRANSLATED = 1 << 1;
export const COPY_ENTRY_FLAG_READONLY = 1 << 2;

export const MAX_COPY_SNAPSHOT_BYTES = 2 * 1024 * 1024;
export const MAX_COPY_SHOT_BYTES = 8 * 1024 * 1024;
export const DEFAULT_COPY_PAGE_LIMIT = 200;
export const MAX_COPY_PAGE_LIMIT = 1000;
export const DEFAULT_COPY_EDIT_LIMIT = 50;
export const MAX_COPY_EDIT_LIMIT = 200;

export type CopyIndexAdapter = 'xcstrings' | 'json';
export type CopyAdapterKind = 'xcstrings' | 'json' | 'snapshot';
export type CopyBaseKind = 'file' | 'snapshot';
export type CopySnapshotStatus = 'active' | 'superseded';
export type CopyShotOrigin = 'repo' | 'snapshot';
export type CopyShotMime = 'image/png' | 'image/jpeg' | 'image/webp';
export type CopyChangeSetMode = 'pr' | 'webhook';
export type CopyChangeSetStatus = 'draft' | 'submitted' | 'written_back' | 'failed' | 'discarded';
export type CopyEditEventKind = 'edit' | 'undo' | 'submit' | 'written_back' | 'conflict_resolved';
export type CopyEditActor = 'author' | 'external';

const INDEX_ADAPTERS: ReadonlySet<string> = new Set(['xcstrings', 'json']);
const ALL_ADAPTERS: ReadonlySet<string> = new Set(['xcstrings', 'json', 'snapshot']);
const BASE_KINDS: ReadonlySet<string> = new Set(['file', 'snapshot']);
const SHOT_ORIGINS: ReadonlySet<string> = new Set(['repo', 'snapshot']);
const SHOT_MIMES: ReadonlySet<string> = new Set(['image/png', 'image/jpeg', 'image/webp']);
const EDIT_KINDS: ReadonlySet<string> = new Set(['edit', 'undo', 'submit', 'written_back', 'conflict_resolved']);
const EDIT_ACTORS: ReadonlySet<string> = new Set(['author', 'external']);

const invalid = (path: string, message: string) =>
  new BragiToolError('SCHEMA_INVALID', `${path}: ${message}`, { issues: [{ path, message }] });

const escapeLike = (s: string) => s.replace(/[\\%_]/g, c => `\\${c}`);

const clampLimit = (limit: unknown, fallback: number, max = 500) =>
  (typeof limit === 'number' && Number.isFinite(limit) ? Math.min(Math.max(Math.trunc(limit), 1), max) : fallback);

function isSafeRepoRelPath(relPath: string): boolean {
  if (relPath.length === 0 || relPath.startsWith('/') || relPath.includes('\\') || relPath.includes('\u0000') || /^[A-Za-z]:/.test(relPath)) {
    return false;
  }
  return relPath.split('/').every(seg => seg.length > 0 && seg !== '.' && seg !== '..');
}

function encodeEntryCursor(ord: number, entryId: string): string {
  return Buffer.from(JSON.stringify([ord, entryId])).toString('base64url');
}

function decodeEntryCursor(cursor: string): [number, string] {
  try {
    const parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as unknown;
    if (Array.isArray(parsed) && parsed.length === 2 && Number.isSafeInteger(parsed[0]) && typeof parsed[1] === 'string' && parsed[1].length > 0) {
      return [parsed[0], parsed[1]];
    }
  } catch { /* fall through */ }
  throw new RangeError('cursor must be a valid copy entry page cursor');
}

function isUniqueConstraintError(error: unknown): boolean {
  const code = (error as { errcode?: unknown } | null)?.errcode;
  if (code === 2067 || code === 1555) return true;
  return error instanceof Error && /UNIQUE constraint failed/i.test(error.message);
}

function runInTx<T>(store: Store, work: () => T): T {
  if (store.db.isTransaction) return work();
  let result!: T;
  transaction(store.db, () => { result = work(); });
  return result;
}

// ---- Index: copy_catalogs_index & copy_entries_index -------------------------------------------------------------------

export interface CopyCatalogIndexRow {
  catalog_id: string;
  source_key: string;
  adapter: CopyIndexAdapter;
  file_rel: string;
  content_hash: string;
  git_sha: string | null;
  entry_count: number;
  meta_json: string;
  indexed_at: string;
}

export interface UpsertCopyCatalogIndexInput {
  catalog_id: string;
  source_key: string;
  adapter: CopyIndexAdapter;
  file_rel: string;
  content_hash: string;
  git_sha?: string | null;
  entry_count: number;
  meta_json: string;
  indexed_at?: string;
}

export interface CopyEntryIndexRow {
  entry_id: string;
  catalog_id: string;
  ord: number;
  path_json: string;
  label: string;
  group_id: string;
  entry_hash: string;
  byte_start: number;
  byte_end: number;
  line_start: number;
  locales_json: string;
  placeholders_json: string;
  meta_json: string;
  flags: number;
  search_text: string;
}

export interface ReplaceCopyEntryIndexInput {
  entry_id: string;
  ord: number;
  path_json: string;
  label: string;
  group_id?: string;
  entry_hash: string;
  byte_start: number;
  byte_end: number;
  line_start: number;
  locales_json: string;
  placeholders_json: string;
  meta_json: string;
  flags?: number;
  search_text: string;
}

export interface QueryCopyEntriesIndexInput {
  catalog_id: string;
  group_id?: string;
  /** Every bit in this mask must be set in flags. */
  flags_all?: number;
  /** At least one bit in this mask must be set in flags. */
  flags_any?: number;
  /** None of the bits in this mask may be set in flags. */
  flags_none?: number;
  query?: string;
  /** 1-1000, default 200. */
  limit?: number;
  /** Cursor (`ord:<n>`) returned by a previous page. */
  cursor?: string | null;
  /** Row offset (ignored when cursor is set). */
  offset?: number;
}

export interface QueryCopyEntriesIndexResult {
  entries: CopyEntryIndexRow[];
  next_cursor: string | null;
  total: number;
}

export function upsertCopyCatalogIndex(store: Store, input: UpsertCopyCatalogIndexInput): CopyCatalogIndexRow {
  if (!input.catalog_id.startsWith('cat_')) throw invalid('catalog_id', 'must start with cat_');
  if (!INDEX_ADAPTERS.has(input.adapter)) throw invalid('adapter', 'must be xcstrings or json');
  if (input.content_hash.length !== 64) throw invalid('content_hash', 'must be 64 hex characters');
  const indexed_at = input.indexed_at ?? new Date().toISOString();
  store.db.prepare(`INSERT INTO copy_catalogs_index
      (catalog_id, source_key, adapter, file_rel, content_hash, git_sha, entry_count, meta_json, indexed_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (catalog_id) DO UPDATE SET
      source_key = excluded.source_key, adapter = excluded.adapter, file_rel = excluded.file_rel,
      content_hash = excluded.content_hash, git_sha = excluded.git_sha, entry_count = excluded.entry_count,
      meta_json = excluded.meta_json, indexed_at = excluded.indexed_at`)
    .run(input.catalog_id, input.source_key, input.adapter, input.file_rel, input.content_hash, input.git_sha ?? null, input.entry_count, input.meta_json, indexed_at);
  return getCopyCatalogIndex(store, input.catalog_id)!;
}

export function getCopyCatalogIndex(store: Store, catalogId: string): CopyCatalogIndexRow | null {
  const row = store.db.prepare('SELECT * FROM copy_catalogs_index WHERE catalog_id = ?').get(catalogId) as unknown as CopyCatalogIndexRow | undefined;
  return row ? { ...row } : null;
}

export function listCopyCatalogsIndex(store: Store, filter: { source_key?: string; adapter?: CopyIndexAdapter } = {}): CopyCatalogIndexRow[] {
  const where: string[] = [];
  const params: string[] = [];
  if (filter.source_key !== undefined) { where.push('source_key = ?'); params.push(filter.source_key); }
  if (filter.adapter !== undefined) { where.push('adapter = ?'); params.push(filter.adapter); }
  const sql = `SELECT * FROM copy_catalogs_index ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY source_key, file_rel, catalog_id`;
  return (store.db.prepare(sql).all(...params) as unknown as CopyCatalogIndexRow[]).map(r => ({ ...r }));
}

export function replaceCopyEntriesIndex(store: Store, catalogId: string, entries: readonly ReplaceCopyEntryIndexInput[]): { count: number } {
  return runInTx(store, () => {
    if (!getCopyCatalogIndex(store, catalogId)) {
      throw new BragiToolError('NOT_FOUND', `Copy catalog ${catalogId} is not indexed`);
    }
    store.db.prepare(`DELETE FROM copy_entries_fts WHERE rowid IN (
      SELECT r.fts_rowid FROM copy_entries_rowmap r
      JOIN copy_entries_index e ON e.entry_id = r.entry_id
      WHERE e.catalog_id = ?
    )`).run(catalogId);
    store.db.prepare('DELETE FROM copy_entries_index WHERE catalog_id = ?').run(catalogId);

    const insertEntry = store.db.prepare(`INSERT INTO copy_entries_index
        (entry_id, catalog_id, ord, path_json, label, group_id, entry_hash, byte_start, byte_end, line_start, locales_json, placeholders_json, meta_json, flags, search_text)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    const insertRowmap = store.db.prepare('INSERT INTO copy_entries_rowmap (entry_id) VALUES (?) RETURNING fts_rowid');
    const insertFts = store.db.prepare('INSERT INTO copy_entries_fts (rowid, search_text) VALUES (?, ?)');

    for (const e of entries) {
      const normalized = normalizeSearchText(e.search_text);
      insertEntry.run(
        e.entry_id, catalogId, e.ord, e.path_json, e.label, e.group_id ?? 'ungrouped', e.entry_hash,
        e.byte_start, e.byte_end, e.line_start, e.locales_json, e.placeholders_json, e.meta_json, e.flags ?? 0, normalized,
      );
      const { fts_rowid } = insertRowmap.get(e.entry_id) as { fts_rowid: number };
      insertFts.run(fts_rowid, normalized);
    }
    store.db.prepare('UPDATE copy_catalogs_index SET entry_count = ? WHERE catalog_id = ?').run(entries.length, catalogId);
    return { count: entries.length };
  });
}

export function queryCopyEntriesIndex(store: Store, query: QueryCopyEntriesIndexInput): QueryCopyEntriesIndexResult {
  const limit = query.limit ?? DEFAULT_COPY_PAGE_LIMIT;
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_COPY_PAGE_LIMIT) {
    throw new RangeError(`limit must be an integer from 1 to ${MAX_COPY_PAGE_LIMIT}`);
  }
  const baseWhere: string[] = ['e.catalog_id = ?'];
  const baseParams: Array<string | number> = [query.catalog_id];

  if (query.group_id !== undefined) { baseWhere.push('e.group_id = ?'); baseParams.push(query.group_id); }
  if (query.flags_all !== undefined) { baseWhere.push('(e.flags & ?) = ?'); baseParams.push(query.flags_all, query.flags_all); }
  if (query.flags_any !== undefined) { baseWhere.push('(e.flags & ?) != 0'); baseParams.push(query.flags_any); }
  if (query.flags_none !== undefined) { baseWhere.push('(e.flags & ?) = 0'); baseParams.push(query.flags_none); }

  const text = query.query?.trim() ?? '';
  if (text.length > 0) {
    const normalized = normalizeSearchText(text);
    const like = `%${escapeLike(normalized)}%`;
    const phrases = [...new Set([text, normalized])].filter(s => [...s].length >= MIN_FTS_CHARS);
    if (phrases.length === 0) {
      baseWhere.push(`e.search_text LIKE ? ESCAPE '\\'`);
      baseParams.push(like);
    } else {
      baseWhere.push(`(e.search_text LIKE ? ESCAPE '\\' OR e.entry_id IN (SELECT m.entry_id FROM copy_entries_fts f JOIN copy_entries_rowmap m ON m.fts_rowid = f.rowid WHERE copy_entries_fts MATCH ?))`);
      baseParams.push(like, phrases.map(ftsPhrase).join(' OR '));
    }
  }

  const total = (store.db.prepare(`SELECT count(*) AS n FROM copy_entries_index e WHERE ${baseWhere.join(' AND ')}`).get(...baseParams) as { n: number }).n;

  const pageWhere = [...baseWhere];
  const pageParams = [...baseParams];
  let offsetClause = '';
  if (query.cursor !== undefined && query.cursor !== null) {
    const [lastOrd, lastEntryId] = decodeEntryCursor(query.cursor);
    pageWhere.push('(e.ord > ? OR (e.ord = ? AND e.entry_id > ?))');
    pageParams.push(lastOrd, lastOrd, lastEntryId);
  } else if (query.offset !== undefined) {
    if (!Number.isInteger(query.offset) || query.offset < 0) throw new RangeError('offset must be a non-negative integer');
    offsetClause = ' OFFSET ?';
    pageParams.push(limit + 1, query.offset);
  }
  if (!offsetClause) pageParams.push(limit + 1);

  const rows = store.db.prepare(`SELECT e.* FROM copy_entries_index e WHERE ${pageWhere.join(' AND ')} ORDER BY e.ord ASC, e.entry_id ASC LIMIT ?${offsetClause}`)
    .all(...pageParams) as unknown as CopyEntryIndexRow[];
  const page = rows.slice(0, limit).map(r => ({ ...r }));
  const next_cursor = rows.length > limit && page.length > 0 ? encodeEntryCursor(page[page.length - 1]!.ord, page[page.length - 1]!.entry_id) : null;
  return { entries: page, next_cursor, total };
}

// ---- State: copy_snapshots ---------------------------------------------------------------------------------------------

export interface CopySnapshotRow {
  snapshot_id: string;
  catalog_id: string;
  source_key: string;
  repo_sha: string;
  catalog_json: string;
  catalog_hash: string;
  submitted_by: string;
  idempotency_key: string;
  request_hash: string;
  status: CopySnapshotStatus;
  superseded_by: string | null;
  created_at: string;
}

export interface SubmitCopySnapshotInput {
  catalog_id: string;
  source_key: string;
  repo_sha: string;
  catalog_json: string;
  catalog_hash?: string;
  submitted_by: string;
  idempotency_key: string;
  request_hash?: string;
  created_at?: string;
}

export interface SubmitCopySnapshotResult {
  snapshot: CopySnapshotRow;
  created: boolean;
  superseded: string[];
}

export function submitCopySnapshot(store: Store, input: SubmitCopySnapshotInput): SubmitCopySnapshotResult {
  if (!input.catalog_id.startsWith('cat_')) throw invalid('catalog_id', 'must start with cat_');
  if (!input.source_key) throw invalid('source_key', 'must not be empty');
  if (!input.repo_sha) throw invalid('repo_sha', 'must not be empty');
  if (!input.submitted_by) throw invalid('submitted_by', 'must not be empty');
  if (!input.idempotency_key) throw invalid('idempotency_key', 'must not be empty');
  if (Buffer.byteLength(input.catalog_json, 'utf8') > MAX_COPY_SNAPSHOT_BYTES) {
    throw new BragiToolError('TOO_LARGE', `catalog_json exceeds ${MAX_COPY_SNAPSHOT_BYTES} bytes`);
  }
  const computedHash = sha256Hex(input.catalog_json);
  if (input.catalog_hash !== undefined && input.catalog_hash !== computedHash) {
    throw invalid('catalog_hash', 'does not match sha256 of catalog_json');
  }
  const catalog_hash = computedHash;
  const request_hash = input.request_hash ?? sha256Hex(JSON.stringify({
    catalog_id: input.catalog_id,
    source_key: input.source_key,
    repo_sha: input.repo_sha,
    catalog_hash,
  }));

  return runInTx(store, () => {
    const existing = store.db.prepare('SELECT * FROM state.copy_snapshots WHERE submitted_by = ? AND idempotency_key = ?')
      .get(input.submitted_by, input.idempotency_key) as unknown as CopySnapshotRow | undefined;
    if (existing) {
      if (existing.request_hash !== request_hash) {
        throw new BragiToolError('IDEMPOTENCY_CONFLICT', 'This idempotency_key was already used for a different snapshot request');
      }
      return { snapshot: { ...existing }, created: false, superseded: [] };
    }

    const snapshot_id = generateUlid('cs_');
    const created_at = input.created_at ?? new Date().toISOString();
    store.db.prepare(`INSERT INTO state.copy_snapshots
        (snapshot_id, catalog_id, source_key, repo_sha, catalog_json, catalog_hash, submitted_by, idempotency_key, request_hash, status, superseded_by, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', NULL, ?)`)
      .run(snapshot_id, input.catalog_id, input.source_key, input.repo_sha, input.catalog_json, catalog_hash, input.submitted_by, input.idempotency_key, request_hash, created_at);

    const supersededRows = store.db.prepare(`UPDATE state.copy_snapshots
        SET status = 'superseded', superseded_by = ?
      WHERE catalog_id = ? AND status = 'active' AND snapshot_id <> ?
      RETURNING snapshot_id`)
      .all(snapshot_id, input.catalog_id, snapshot_id) as { snapshot_id: string }[];

    const created = store.db.prepare('SELECT * FROM state.copy_snapshots WHERE snapshot_id = ?').get(snapshot_id) as unknown as CopySnapshotRow;
    return {
      snapshot: { ...created },
      created: true,
      superseded: supersededRows.map(r => r.snapshot_id).sort(),
    };
  });
}

export function getActiveCopySnapshot(store: Store, catalogId: string): CopySnapshotRow | null {
  const row = store.db.prepare(`SELECT * FROM state.copy_snapshots WHERE catalog_id = ? AND status = 'active' ORDER BY created_at DESC, snapshot_id DESC LIMIT 1`)
    .get(catalogId) as unknown as CopySnapshotRow | undefined;
  return row ? { ...row } : null;
}

export function listCopySnapshots(store: Store, query: { catalog_id?: string; status?: CopySnapshotStatus; limit?: number } = {}): CopySnapshotRow[] {
  const limit = clampLimit(query.limit, 50);
  const where: string[] = [];
  const params: Array<string | number> = [];
  if (query.catalog_id !== undefined) { where.push('catalog_id = ?'); params.push(query.catalog_id); }
  if (query.status !== undefined) { where.push('status = ?'); params.push(query.status); }
  params.push(limit);
  const sql = `SELECT * FROM state.copy_snapshots ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY created_at DESC, snapshot_id DESC LIMIT ?`;
  return (store.db.prepare(sql).all(...params) as unknown as CopySnapshotRow[]).map(r => ({ ...r }));
}

// ---- State: copy_shots & copy_entry_meta -------------------------------------------------------------------------------

export interface CopyShotRow {
  shot_id: string;
  catalog_id: string;
  origin: CopyShotOrigin;
  rel_path: string | null;
  blob_ref: string | null;
  mime: CopyShotMime;
  byte_size: number;
  sha256: string;
  created_at: string;
}

export interface UpsertCopyShotInput {
  shot_id: string;
  catalog_id: string;
  origin: CopyShotOrigin;
  rel_path?: string | null;
  blob_ref?: string | null;
  mime: CopyShotMime;
  byte_size: number;
  sha256: string;
  created_at?: string;
}

export function upsertCopyShot(store: Store, input: UpsertCopyShotInput): CopyShotRow {
  if (!input.shot_id.startsWith('shot_')) throw invalid('shot_id', 'must start with shot_');
  if (!SHOT_ORIGINS.has(input.origin)) throw invalid('origin', 'must be repo or snapshot');
  if (!SHOT_MIMES.has(input.mime)) throw invalid('mime', 'must be image/png, image/jpeg, or image/webp');
  if (!Number.isInteger(input.byte_size) || input.byte_size < 1 || input.byte_size > MAX_COPY_SHOT_BYTES) {
    throw invalid('byte_size', `must be an integer between 1 and ${MAX_COPY_SHOT_BYTES}`);
  }
  if (input.sha256.length !== 64) throw invalid('sha256', 'must be 64 hex characters');
  if (input.origin === 'repo' && (typeof input.rel_path !== 'string' || !isSafeRepoRelPath(input.rel_path))) {
    throw invalid('rel_path', 'must be a safe repo-relative POSIX path without leading slash or traversal');
  }
  const created_at = input.created_at ?? new Date().toISOString();
  store.db.prepare(`INSERT INTO state.copy_shots
      (shot_id, catalog_id, origin, rel_path, blob_ref, mime, byte_size, sha256, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (shot_id) DO UPDATE SET
      catalog_id = excluded.catalog_id, origin = excluded.origin, rel_path = excluded.rel_path,
      blob_ref = excluded.blob_ref, mime = excluded.mime, byte_size = excluded.byte_size, sha256 = excluded.sha256`)
    .run(input.shot_id, input.catalog_id, input.origin, input.rel_path ?? null, input.blob_ref ?? null, input.mime, input.byte_size, input.sha256, created_at);
  return getCopyShot(store, input.shot_id)!;
}

export function getCopyShot(store: Store, shotId: string): CopyShotRow | null {
  const row = store.db.prepare('SELECT * FROM state.copy_shots WHERE shot_id = ?').get(shotId) as unknown as CopyShotRow | undefined;
  return row ? { ...row } : null;
}

export interface CopyEntryMetaRow {
  catalog_id: string;
  entry_id: string;
  group_id: string | null;
  max_chars_json: string | null;
  shot_id: string | null;
  shot_rect_json: string | null;
  note: string | null;
  updated_at: string;
}

export interface UpsertCopyEntryMetaInput {
  catalog_id: string;
  entry_id: string;
  group_id?: string | null;
  max_chars_json?: string | null;
  shot_id?: string | null;
  shot_rect_json?: string | null;
  note?: string | null;
  updated_at?: string;
}

export function upsertCopyEntryMeta(store: Store, input: UpsertCopyEntryMetaInput): CopyEntryMetaRow {
  if (!input.entry_id.startsWith('ce_')) throw invalid('entry_id', 'must start with ce_');
  const updated_at = input.updated_at ?? new Date().toISOString();
  store.db.prepare(`INSERT INTO state.copy_entry_meta
      (catalog_id, entry_id, group_id, max_chars_json, shot_id, shot_rect_json, note, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (catalog_id, entry_id) DO UPDATE SET
      group_id = excluded.group_id, max_chars_json = excluded.max_chars_json, shot_id = excluded.shot_id,
      shot_rect_json = excluded.shot_rect_json, note = excluded.note, updated_at = excluded.updated_at`)
    .run(input.catalog_id, input.entry_id, input.group_id ?? null, input.max_chars_json ?? null, input.shot_id ?? null, input.shot_rect_json ?? null, input.note ?? null, updated_at);
  const row = store.db.prepare('SELECT * FROM state.copy_entry_meta WHERE catalog_id = ? AND entry_id = ?')
    .get(input.catalog_id, input.entry_id) as unknown as CopyEntryMetaRow;
  return { ...row };
}

export function listCopyEntryMeta(store: Store, catalogId: string): CopyEntryMetaRow[] {
  return (store.db.prepare('SELECT * FROM state.copy_entry_meta WHERE catalog_id = ? ORDER BY entry_id').all(catalogId) as unknown as CopyEntryMetaRow[])
    .map(r => ({ ...r }));
}

// ---- State: copy_change_sets & copy_changes ----------------------------------------------------------------------------

export interface CopyChangeSetRow {
  change_set_id: string;
  catalog_id: string;
  adapter: CopyAdapterKind;
  base_kind: CopyBaseKind;
  base_ref: string;
  base_git_sha: string | null;
  mode: CopyChangeSetMode | null;
  status: CopyChangeSetStatus;
  note: string | null;
  branch: string | null;
  pr_number: number | null;
  pr_url: string | null;
  result_json: string | null;
  created_at: string;
  submitted_at: string | null;
  closed_at: string | null;
}

export interface GetOrCreateDraftChangeSetInput {
  catalog_id: string;
  adapter: CopyAdapterKind;
  base_kind: CopyBaseKind;
  base_ref: string;
  base_git_sha?: string | null;
  note?: string | null;
  created_at?: string;
}

export interface CopyChangeRow {
  change_set_id: string;
  entry_id: string;
  locale: string;
  form: string;
  before_value: string | null;
  after_value: string;
  base_entry_hash: string;
  source_ref_json: string;
  check_json: string;
  updated_at: string;
}

export interface UpsertCopyChangeInput {
  change_set_id: string;
  entry_id: string;
  locale: string;
  form?: string;
  before_value?: string | null;
  after_value: string;
  base_entry_hash: string;
  source_ref_json: string;
  check_json: string;
  updated_at?: string;
}

export interface DeleteCopyChangeInput {
  change_set_id: string;
  entry_id: string;
  locale: string;
  form?: string;
}

export interface TransitionCopyChangeSetInput {
  change_set_id: string;
  to: CopyChangeSetStatus;
  mode?: CopyChangeSetMode | null;
  note?: string | null;
  branch?: string | null;
  pr_number?: number | null;
  pr_url?: string | null;
  result_json?: string | null;
  at?: string;
}

export interface ListCopyChangeSetsInput {
  catalog_id?: string;
  status?: CopyChangeSetStatus;
  limit?: number;
}

export function getOrCreateDraftChangeSet(store: Store, input: GetOrCreateDraftChangeSetInput): { change_set: CopyChangeSetRow; created: boolean } {
  if (!ALL_ADAPTERS.has(input.adapter)) throw invalid('adapter', 'must be xcstrings, json, or snapshot');
  if (!BASE_KINDS.has(input.base_kind)) throw invalid('base_kind', 'must be file or snapshot');
  if (!input.base_ref) throw invalid('base_ref', 'must not be empty');
  return runInTx(store, () => {
    const existing = store.db.prepare(`SELECT * FROM state.copy_change_sets WHERE catalog_id = ? AND status = 'draft'`)
      .get(input.catalog_id) as unknown as CopyChangeSetRow | undefined;
    if (existing) return { change_set: { ...existing }, created: false };

    const change_set_id = generateUlid('cx_');
    const created_at = input.created_at ?? new Date().toISOString();
    try {
      store.db.prepare(`INSERT INTO state.copy_change_sets
          (change_set_id, catalog_id, adapter, base_kind, base_ref, base_git_sha, status, note, created_at)
        VALUES (?, ?, ?, ?, ?, ?, 'draft', ?, ?)`)
        .run(change_set_id, input.catalog_id, input.adapter, input.base_kind, input.base_ref, input.base_git_sha ?? null, input.note ?? null, created_at);
    } catch (error) {
      if (isUniqueConstraintError(error)) {
        const raced = store.db.prepare(`SELECT * FROM state.copy_change_sets WHERE catalog_id = ? AND status = 'draft'`)
          .get(input.catalog_id) as unknown as CopyChangeSetRow | undefined;
        if (raced) return { change_set: { ...raced }, created: false };
      }
      throw error;
    }
    const created = store.db.prepare('SELECT * FROM state.copy_change_sets WHERE change_set_id = ?').get(change_set_id) as unknown as CopyChangeSetRow;
    return { change_set: { ...created }, created: true };
  });
}

function assertDraftChangeSet(store: Store, changeSetId: string): void {
  const row = store.db.prepare('SELECT status FROM state.copy_change_sets WHERE change_set_id = ?').get(changeSetId) as { status: CopyChangeSetStatus } | undefined;
  if (!row) throw new BragiToolError('NOT_FOUND', `Copy change set ${changeSetId} not found`);
  if (row.status !== 'draft') throw invalid('change_set_id', `change set is ${row.status}, only draft change sets can be modified`);
}

export function upsertCopyChange(store: Store, input: UpsertCopyChangeInput): CopyChangeRow {
  if (!input.entry_id.startsWith('ce_')) throw invalid('entry_id', 'must start with ce_');
  if (!input.locale) throw invalid('locale', 'must not be empty');
  if (input.base_entry_hash.length !== 64) throw invalid('base_entry_hash', 'must be 64 hex characters');
  const form = input.form ?? '';
  const updated_at = input.updated_at ?? new Date().toISOString();
  return runInTx(store, () => {
    assertDraftChangeSet(store, input.change_set_id);
    store.db.prepare(`INSERT INTO state.copy_changes
        (change_set_id, entry_id, locale, form, before_value, after_value, base_entry_hash, source_ref_json, check_json, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (change_set_id, entry_id, locale, form) DO UPDATE SET
        before_value = excluded.before_value, after_value = excluded.after_value, base_entry_hash = excluded.base_entry_hash,
        source_ref_json = excluded.source_ref_json, check_json = excluded.check_json, updated_at = excluded.updated_at`)
      .run(input.change_set_id, input.entry_id, input.locale, form, input.before_value ?? null, input.after_value, input.base_entry_hash, input.source_ref_json, input.check_json, updated_at);
    const row = store.db.prepare('SELECT * FROM state.copy_changes WHERE change_set_id = ? AND entry_id = ? AND locale = ? AND form = ?')
      .get(input.change_set_id, input.entry_id, input.locale, form) as unknown as CopyChangeRow;
    return { ...row };
  });
}

export function deleteCopyChange(store: Store, input: DeleteCopyChangeInput): boolean {
  const form = input.form ?? '';
  return runInTx(store, () => {
    assertDraftChangeSet(store, input.change_set_id);
    const { changes } = store.db.prepare('DELETE FROM state.copy_changes WHERE change_set_id = ? AND entry_id = ? AND locale = ? AND form = ?')
      .run(input.change_set_id, input.entry_id, input.locale, form);
    return Number(changes) > 0;
  });
}

export function listCopyChanges(store: Store, changeSetId: string): CopyChangeRow[] {
  return (store.db.prepare('SELECT * FROM state.copy_changes WHERE change_set_id = ? ORDER BY entry_id, locale, form').all(changeSetId) as unknown as CopyChangeRow[])
    .map(r => ({ ...r }));
}

export function transitionCopyChangeSet(store: Store, input: TransitionCopyChangeSetInput): CopyChangeSetRow {
  return runInTx(store, () => {
    const current = store.db.prepare('SELECT * FROM state.copy_change_sets WHERE change_set_id = ?')
      .get(input.change_set_id) as unknown as CopyChangeSetRow | undefined;
    if (!current) throw new BragiToolError('NOT_FOUND', `Copy change set ${input.change_set_id} not found`);

    const at = input.at ?? new Date().toISOString();
    const sets: string[] = ['status = ?'];
    const params: Array<string | number | null> = [input.to];

    if (input.mode !== undefined) { sets.push('mode = ?'); params.push(input.mode); }
    if (input.note !== undefined) { sets.push('note = ?'); params.push(input.note); }
    if (input.branch !== undefined) { sets.push('branch = ?'); params.push(input.branch); }
    if (input.pr_number !== undefined) { sets.push('pr_number = ?'); params.push(input.pr_number); }
    if (input.pr_url !== undefined) { sets.push('pr_url = ?'); params.push(input.pr_url); }
    if (input.result_json !== undefined) { sets.push('result_json = ?'); params.push(input.result_json); }
    if (input.to === 'submitted') { sets.push('submitted_at = ?'); params.push(at); }
    if (input.to === 'written_back' || input.to === 'discarded') { sets.push('closed_at = ?'); params.push(at); }

    params.push(input.change_set_id);
    // Enforcement of valid state transitions is owned by the SQLite trigger copy_change_sets_transition.
    store.db.prepare(`UPDATE state.copy_change_sets SET ${sets.join(', ')} WHERE change_set_id = ?`).run(...params);
    const updated = store.db.prepare('SELECT * FROM state.copy_change_sets WHERE change_set_id = ?')
      .get(input.change_set_id) as unknown as CopyChangeSetRow;
    return { ...updated };
  });
}

export function getCopyChangeSet(store: Store, changeSetId: string): CopyChangeSetRow | null {
  const row = store.db.prepare('SELECT * FROM state.copy_change_sets WHERE change_set_id = ?')
    .get(changeSetId) as unknown as CopyChangeSetRow | undefined;
  return row ? { ...row } : null;
}

export function listCopyChangeSets(store: Store, query: ListCopyChangeSetsInput = {}): CopyChangeSetRow[] {
  const limit = clampLimit(query.limit, 50);
  const where: string[] = [];
  const params: Array<string | number> = [];
  if (query.catalog_id !== undefined) { where.push('catalog_id = ?'); params.push(query.catalog_id); }
  if (query.status !== undefined) { where.push('status = ?'); params.push(query.status); }
  params.push(limit);
  const sql = `SELECT * FROM state.copy_change_sets ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY created_at DESC, change_set_id DESC LIMIT ?`;
  return (store.db.prepare(sql).all(...params) as unknown as CopyChangeSetRow[]).map(r => ({ ...r }));
}

// ---- State: copy_edit_events -------------------------------------------------------------------------------------------

export interface CopyEditEventRow {
  seq: number;
  event_id: string;
  cursor: string;
  catalog_id: string;
  change_set_id: string;
  kind: CopyEditEventKind;
  entry_id: string | null;
  locale: string | null;
  before_value: string | null;
  after_value: string | null;
  pairs_json: string;
  actor: CopyEditActor;
  occurred_at: string;
}

export interface RecordCopyEditEventInput {
  catalog_id: string;
  change_set_id: string;
  kind: CopyEditEventKind;
  entry_id?: string | null;
  locale?: string | null;
  before_value?: string | null;
  after_value?: string | null;
  pairs_json: string;
  actor: CopyEditActor;
  occurred_at?: string;
}

export interface CopyEditEventsQuery {
  catalog_id?: string;
  change_set_id?: string;
  /** Previous next_cursor or event cursor (`ue:<seq>`). */
  cursor?: string;
  since_time?: string;
  kinds?: readonly CopyEditEventKind[];
  /** Include external actor events. Default true; set false for author-only events. */
  include_external?: boolean;
  /** 1-200, default 50. */
  limit?: number;
}

interface RawCopyEditEventRow {
  seq: number;
  event_id: string;
  catalog_id: string;
  change_set_id: string;
  kind: CopyEditEventKind;
  entry_id: string | null;
  locale: string | null;
  before_value: string | null;
  after_value: string | null;
  pairs_json: string;
  actor: CopyEditActor;
  occurred_at: string;
}

const toCopyEditEvent = (r: RawCopyEditEventRow): CopyEditEventRow => ({
  ...r,
  cursor: `ue:${r.seq}`,
});

export function recordCopyEditEvent(store: Store, input: RecordCopyEditEventInput): { seq: number; event_id: string; cursor: string } {
  if (!EDIT_KINDS.has(input.kind)) throw invalid('kind', 'must be a valid copy edit event kind');
  if (!EDIT_ACTORS.has(input.actor)) throw invalid('actor', 'must be author or external');
  const event_id = generateUlid('ue_');
  const occurred_at = input.occurred_at ?? new Date().toISOString();
  const row = store.db.prepare(`INSERT INTO state.copy_edit_events
      (event_id, catalog_id, change_set_id, kind, entry_id, locale, before_value, after_value, pairs_json, actor, occurred_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING seq`)
    .get(
      event_id, input.catalog_id, input.change_set_id, input.kind,
      input.entry_id ?? null, input.locale ?? null, input.before_value ?? null, input.after_value ?? null,
      input.pairs_json, input.actor, occurred_at,
    ) as { seq: number };
  return { seq: row.seq, event_id, cursor: `ue:${row.seq}` };
}

export function getCopyEditEventsSince(store: Store, query: CopyEditEventsQuery = {}): { events: CopyEditEventRow[]; next_cursor: string | null } {
  const limit = query.limit ?? DEFAULT_COPY_EDIT_LIMIT;
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_COPY_EDIT_LIMIT) {
    throw new RangeError(`limit must be an integer from 1 to ${MAX_COPY_EDIT_LIMIT}`);
  }
  const where: string[] = [];
  const params: Array<string | number> = [];
  if (query.catalog_id !== undefined) { where.push('catalog_id = ?'); params.push(query.catalog_id); }
  if (query.change_set_id !== undefined) { where.push('change_set_id = ?'); params.push(query.change_set_id); }
  if (query.cursor !== undefined) {
    const m = /^ue:(\d+)$/.exec(query.cursor);
    if (!m) throw new RangeError('cursor must look like ue:<seq>');
    where.push('seq > ?');
    params.push(Number(m[1]));
  }
  if (query.since_time !== undefined) { where.push('occurred_at > ?'); params.push(query.since_time); }
  if (query.kinds?.length) {
    where.push(`kind IN (${query.kinds.map(() => '?').join(', ')})`);
    params.push(...query.kinds);
  }
  if (query.include_external === false) { where.push(`actor = 'author'`); }
  const rows = store.db.prepare(`SELECT seq, event_id, catalog_id, change_set_id, kind, entry_id, locale, before_value, after_value, pairs_json, actor, occurred_at
    FROM state.copy_edit_events ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY seq ASC LIMIT ?`)
    .all(...params, limit + 1) as unknown as RawCopyEditEventRow[];
  const events = rows.slice(0, limit).map(toCopyEditEvent);
  return { events, next_cursor: rows.length > limit && events.length > 0 ? events[events.length - 1]!.cursor : null };
}
