// Copy Table Core Services shared by the MCP server and the Bragi CLI (design §3.2, §5.1).
// Uses only @wle/store's SQLite copy repository and validateSnapshotCatalog: never writes repository files.
import { randomBytes } from 'node:crypto';
import { chmodSync, closeSync, constants as fsConstants, existsSync, fsyncSync, mkdirSync, openSync, renameSync, rmSync, writeSync } from 'node:fs';
import path from 'node:path';
import {
  BragiToolError,
  COPY_CATALOG_SCHEMA,
  COPY_ENTRY_FLAG_STALE,
  COPY_ENTRY_FLAG_UNTRANSLATED,
  getActiveCopySnapshot,
  getCopyCatalogIndex,
  listCopyCatalogsIndex,
  listCopyChanges,
  listCopyEntryMeta,
  MAX_SNAPSHOT_BYTES,
  normalizeSearchText,
  queryCopyEntriesIndex,
  recordCopyEditEvent,
  sha256Hex,
  submitCopySnapshot,
  toJsonPointer,
  transaction,
  transitionCopyChangeSet,
  upsertCopyShot,
  validateSnapshotCatalog,
  type CopyAdapterKind,
  type CopyBase,
  type CopyCatalog,
  type CopyCatalogId,
  type CopyChangeSetRow,
  type CopyEntry,
  type CopyEntryId,
  type CopyEntryIndexRow,
  type CopyEntryMetaRow,
  type CopyGroup,
  type CopyShotMime,
  type CopySnapshotRow,
  type CopySourceRef,
  type CopyText,
  type Store,
} from '@wle/store';

export const MAX_SNAPSHOT_SHOT_BYTES = 2 * 1024 * 1024;
export const MAX_SNAPSHOT_SCREENSHOTS = 200;

const CATALOG_ID_RE = /^cat_[0-9a-f]{16}$/;
const ENTRY_ID_RE = /^ce_[0-9a-f]{24}$/;
const CHANGE_SET_ID_RE = /^cx_[0-9A-HJKMNP-TV-Z]{26}$/;
const SOURCE_KEY_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/;
const GIT_SHA_RE = /^[0-9a-f]{4,64}$/i;
const AGENT_RE = /^[A-Za-z0-9._:@/-]{1,80}$/;
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
const ALLOWED_ADAPTERS: ReadonlySet<string> = new Set(['xcstrings', 'json', 'snapshot']);
const ALLOWED_ONLY: ReadonlySet<string> = new Set(['changed', 'untranslated', 'stale']);
const ALLOWED_CHANGE_STATUSES: ReadonlySet<string> = new Set(['submitted', 'written_back', 'failed']);
const ALLOWED_SHOT_MIMES: ReadonlySet<string> = new Set(['image/png', 'image/jpeg', 'image/webp']);
const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;

const invalid = (fieldPath: string, message: string) =>
  new BragiToolError('SCHEMA_INVALID', `${fieldPath}: ${message}`, { issues: [{ path: fieldPath, message }] });

function encodeCursor(parts: readonly (string | number)[]): string {
  return Buffer.from(JSON.stringify(parts), 'utf8').toString('base64url');
}

function decodeStringCursor(cursor: string): string {
  try {
    const parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as unknown;
    if (Array.isArray(parsed) && parsed.length === 1 && typeof parsed[0] === 'string' && parsed[0].length > 0) {
      return parsed[0];
    }
  } catch { /* fall through */ }
  throw invalid('cursor', 'invalid pagination cursor');
}

function decodePairCursor(cursor: string): [string, string] {
  try {
    const parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as unknown;
    if (Array.isArray(parsed) && parsed.length === 2 && typeof parsed[0] === 'string' && typeof parsed[1] === 'string') {
      return [parsed[0], parsed[1]];
    }
  } catch { /* fall through */ }
  throw invalid('cursor', 'invalid pagination cursor');
}

function decodeIndexCursor(cursor: string): [number, string] {
  try {
    const parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as unknown;
    if (Array.isArray(parsed) && parsed.length === 2 && Number.isSafeInteger(parsed[0]) && typeof parsed[1] === 'string' && parsed[1].length > 0) {
      return [parsed[0], parsed[1]];
    }
  } catch { /* fall through */ }
  throw invalid('cursor', 'invalid pagination cursor');
}

function parseJsonSafe<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try { return JSON.parse(raw) as T; } catch { return fallback; }
}

function detectImageMime(bytes: Uint8Array): CopyShotMime | null {
  if (bytes.byteLength >= 8 &&
    bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47 &&
    bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a) {
    return 'image/png';
  }
  if (bytes.byteLength >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'image/jpeg';
  }
  if (bytes.byteLength >= 12 &&
    bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 &&
    bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) {
    return 'image/webp';
  }
  return null;
}

function ensurePrivateDir(dir: string): void {
  const created = mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (created !== undefined && process.platform !== 'win32') chmodSync(dir, 0o700);
}

/** Writes a content-addressed screenshot blob under `<storeDir>/copy-shots/<sha256>`. */
function writeShotBlob(storeDir: string, sha256: string, bytes: Uint8Array): string {
  const shotsDir = path.join(path.resolve(storeDir), 'copy-shots');
  ensurePrivateDir(shotsDir);
  const target = path.join(shotsDir, sha256);
  if (existsSync(target)) return `copy-shots/${sha256}`;
  const tmp = path.join(shotsDir, `.${sha256}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`);
  let fd: number | null = null;
  try {
    fd = openSync(tmp, fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY, 0o600);
    let offset = 0;
    while (offset < bytes.byteLength) {
      offset += writeSync(fd, bytes, offset, bytes.byteLength - offset);
    }
    fsyncSync(fd);
    closeSync(fd);
    fd = null;
    renameSync(tmp, target);
  } finally {
    if (fd !== null) { try { closeSync(fd); } catch { /* ignore */ } }
    rmSync(tmp, { force: true });
  }
  return `copy-shots/${sha256}`;
}

function runInTx<T>(store: Store, work: () => T): T {
  if (store.db.isTransaction) return work();
  let out!: T;
  transaction(store.db, () => { out = work(); });
  return out;
}

// ---- 1. listCopyCatalogsService -----------------------------------------------------------------------------------------

export interface ListCopyCatalogsInput {
  source_key?: string;
  adapter?: CopyAdapterKind;
  limit?: number;
  cursor?: string;
}

export interface CopyCatalogSummary {
  catalog_id: CopyCatalogId;
  label: string;
  adapter: CopyAdapterKind;
  entry_count: number;
  locales: string[];
  base: CopyBase;
}

export interface ListCopyCatalogsResult {
  items: CopyCatalogSummary[];
  next_cursor: string | null;
}

export function listCopyCatalogsService(store: Store, input: ListCopyCatalogsInput = {}): ListCopyCatalogsResult {
  const limit = input.limit ?? 50;
  if (!Number.isInteger(limit) || limit < 1 || limit > 200) {
    throw invalid('limit', 'must be an integer from 1 to 200');
  }
  if (input.adapter !== undefined && !ALLOWED_ADAPTERS.has(input.adapter)) {
    throw invalid('adapter', 'must be xcstrings, json, or snapshot');
  }
  const afterId = input.cursor !== undefined ? decodeStringCursor(input.cursor) : null;

  const byId = new Map<string, CopyCatalogSummary>();

  if (input.adapter === undefined || input.adapter === 'xcstrings' || input.adapter === 'json') {
    const indexed = listCopyCatalogsIndex(store, {
      ...(input.source_key !== undefined ? { source_key: input.source_key } : {}),
      ...(input.adapter !== undefined ? { adapter: input.adapter } : {}),
    });
    for (const row of indexed) {
      const meta = parseJsonSafe<Record<string, unknown>>(row.meta_json, {});
      const label = typeof meta.label === 'string' && meta.label.length > 0 ? meta.label : row.source_key;
      const locales = Array.isArray(meta.locales)
        ? meta.locales.filter((v): v is string => typeof v === 'string')
        : typeof meta.sourceLanguage === 'string' ? [meta.sourceLanguage] : [];
      const branch = typeof meta.branch === 'string' ? meta.branch : null;
      byId.set(row.catalog_id, {
        catalog_id: row.catalog_id as CopyCatalogId,
        label,
        adapter: row.adapter,
        entry_count: row.entry_count,
        locales,
        base: { kind: 'file', content_hash: row.content_hash, git_sha: row.git_sha, branch },
      });
    }
  }

  if (input.adapter === undefined || input.adapter === 'snapshot') {
    const where = [`status = 'active'`];
    const params: string[] = [];
    if (input.source_key !== undefined) {
      where.push('source_key = ?');
      params.push(input.source_key);
    }
    const snapshots = store.db.prepare(
      `SELECT * FROM state.copy_snapshots WHERE ${where.join(' AND ')} ORDER BY created_at DESC, snapshot_id DESC`,
    ).all(...params) as unknown as CopySnapshotRow[];
    const seenSnapCatalogs = new Set<string>();
    for (const row of snapshots) {
      if (seenSnapCatalogs.has(row.catalog_id)) continue;
      seenSnapCatalogs.add(row.catalog_id);
      const parsed = parseJsonSafe<Partial<CopyCatalog>>(row.catalog_json, {});
      const label = typeof parsed.label === 'string' && parsed.label.length > 0 ? parsed.label : row.source_key;
      const locales = Array.isArray(parsed.locales) ? parsed.locales.filter((v): v is string => typeof v === 'string') : [];
      const entryCount = Array.isArray(parsed.entries) ? parsed.entries.length : 0;
      if (!byId.has(row.catalog_id)) {
        byId.set(row.catalog_id, {
          catalog_id: row.catalog_id as CopyCatalogId,
          label,
          adapter: 'snapshot',
          entry_count: entryCount,
          locales,
          base: {
            kind: 'snapshot',
            snapshot_id: row.snapshot_id,
            repo_sha: row.repo_sha,
            submitted_by: row.submitted_by,
            submitted_at: row.created_at,
          },
        });
      }
    }
  }

  const sorted = [...byId.values()].sort((a, b) => a.catalog_id.localeCompare(b.catalog_id));
  const filtered = afterId === null ? sorted : sorted.filter(item => item.catalog_id > afterId);
  const page = filtered.slice(0, limit);
  const next_cursor = filtered.length > limit && page.length > 0 ? encodeCursor([page[page.length - 1]!.catalog_id]) : null;
  return { items: page, next_cursor };
}

// ---- 2. readCopyCatalogService ------------------------------------------------------------------------------------------

export type CopyCatalogFilterOnly = 'changed' | 'untranslated' | 'stale';

export interface ReadCopyCatalogInput {
  catalog_id: string;
  group?: string;
  query?: string;
  only?: CopyCatalogFilterOnly;
  limit?: number;
  cursor?: string;
}

export interface ReadCopyCatalogResult {
  catalog: CopyCatalog;
  next_cursor: string | null;
}

function applyEntryMeta(entry: CopyEntry, metaRow: CopyEntryMetaRow | undefined): CopyEntry {
  if (!metaRow) return entry;
  const out: CopyEntry = { ...entry };
  if (metaRow.group_id) out.group = metaRow.group_id;
  if (metaRow.max_chars_json) {
    const parsed = parseJsonSafe<Record<string, number> | null>(metaRow.max_chars_json, null);
    if (parsed && typeof parsed === 'object') out.maxChars = parsed;
  }
  if (metaRow.shot_id) {
    const rectObj = parseJsonSafe<Record<string, unknown> | null>(metaRow.shot_rect_json, null);
    const rect = rectObj && typeof rectObj.x === 'number' && typeof rectObj.y === 'number' && typeof rectObj.w === 'number' && typeof rectObj.h === 'number'
      ? { x: rectObj.x, y: rectObj.y, w: rectObj.w, h: rectObj.h }
      : undefined;
    out.screenshot = { ...(out.screenshot ?? {}), shot_id: metaRow.shot_id, ...(rect ? { rect } : {}) };
  }
  return out;
}

function draftChangedEntryIds(store: Store, catalogId: string): Set<string> {
  const rows = store.db.prepare(
    `SELECT DISTINCT c.entry_id FROM state.copy_changes c
     JOIN state.copy_change_sets cs ON cs.change_set_id = c.change_set_id
     WHERE cs.catalog_id = ? AND cs.status = 'draft'`,
  ).all(catalogId) as { entry_id: string }[];
  return new Set(rows.map(r => r.entry_id));
}

function entryMatchesQuery(entry: CopyEntry, needle: string): boolean {
  const parts: string[] = [entry.label, entry.group];
  for (const text of Object.values(entry.locales)) {
    if (!text) continue;
    if (text.unit?.value) parts.push(text.unit.value);
    if (text.plural) {
      for (const u of Object.values(text.plural)) if (u?.value) parts.push(u.value);
    }
    if (text.device) {
      for (const u of Object.values(text.device)) if (u?.value) parts.push(u.value);
    }
  }
  return normalizeSearchText(parts.join(' ')).includes(needle);
}

function isUntranslatedEntry(entry: CopyEntry, locales: readonly string[]): boolean {
  for (const loc of locales) {
    const text: CopyText | undefined = entry.locales[loc];
    if (!text || text.missing) return true;
    if (text.unit && (text.unit.state === 'new' || text.unit.state === 'needs_review')) return true;
  }
  return false;
}

function indexRowToEntry(
  row: CopyEntryIndexRow,
  adapter: 'xcstrings' | 'json',
  fileRel: string,
  metaByEntry: ReadonlyMap<string, CopyEntryMetaRow>,
): CopyEntry {
  const parsedPath = parseJsonSafe<(string | number)[]>(row.path_json, []);
  const pointer = toJsonPointer(parsedPath);
  const sourceRef: CopySourceRef = adapter === 'xcstrings'
    ? {
        kind: 'xcstrings',
        file: fileRel,
        key: typeof parsedPath[1] === 'string' ? parsedPath[1] : row.label,
        path: parsedPath.map(String),
        pointer,
        line: row.line_start,
      }
    : {
        kind: 'json',
        file: fileRel,
        path: parsedPath,
        pointer,
        line: row.line_start,
      };
  const parsedMeta = parseJsonSafe<CopyEntry['meta'] | null>(row.meta_json, null);
  const entry: CopyEntry = {
    id: row.entry_id as CopyEntryId,
    group: row.group_id,
    label: row.label,
    locales: parseJsonSafe<CopyEntry['locales']>(row.locales_json, {}),
    placeholders: parseJsonSafe<CopyEntry['placeholders']>(row.placeholders_json, []),
    sourceRef,
    ...(parsedMeta && Object.keys(parsedMeta).length > 0 ? { meta: parsedMeta } : {}),
    entry_hash: row.entry_hash,
  };
  return applyEntryMeta(entry, metaByEntry.get(row.entry_id));
}

export function readCopyCatalogService(store: Store, input: ReadCopyCatalogInput): ReadCopyCatalogResult {
  if (typeof input.catalog_id !== 'string' || !CATALOG_ID_RE.test(input.catalog_id)) {
    throw invalid('catalog_id', 'must match /^cat_[0-9a-f]{16}$/');
  }
  const limit = input.limit ?? 200;
  if (!Number.isInteger(limit) || limit < 1 || limit > 1000) {
    throw invalid('limit', 'must be an integer from 1 to 1000');
  }
  if (input.only !== undefined && !ALLOWED_ONLY.has(input.only)) {
    throw invalid('only', 'must be changed, untranslated, or stale');
  }

  const metaByEntry = new Map(listCopyEntryMeta(store, input.catalog_id).map(m => [m.entry_id, m]));
  const indexRow = getCopyCatalogIndex(store, input.catalog_id);

  if (indexRow) {
    const fileMeta = parseJsonSafe<Record<string, unknown>>(indexRow.meta_json, {});
    const label = typeof fileMeta.label === 'string' && fileMeta.label.length > 0 ? fileMeta.label : indexRow.source_key;
    const sourceLanguage = typeof fileMeta.sourceLanguage === 'string' ? fileMeta.sourceLanguage : 'ja';
    const locales = Array.isArray(fileMeta.locales)
      ? fileMeta.locales.filter((v): v is string => typeof v === 'string')
      : [sourceLanguage];
    const branch = typeof fileMeta.branch === 'string' ? fileMeta.branch : null;

    const groupRows = store.db.prepare('SELECT DISTINCT group_id FROM copy_entries_index WHERE catalog_id = ? ORDER BY group_id ASC')
      .all(input.catalog_id) as { group_id: string }[];
    const groups: CopyGroup[] = groupRows.map((g, i) => ({ id: g.group_id, label: g.group_id, order: i }));

    let entries: CopyEntry[];
    let next_cursor: string | null = null;

    if (input.only === 'changed') {
      const changedIds = draftChangedEntryIds(store, input.catalog_id);
      if (changedIds.size === 0) {
        entries = [];
      } else {
        const after = input.cursor !== undefined ? decodeIndexCursor(input.cursor) : null;
        const allRows = store.db.prepare('SELECT * FROM copy_entries_index WHERE catalog_id = ? ORDER BY ord ASC, entry_id ASC')
          .all(input.catalog_id) as unknown as CopyEntryIndexRow[];
        const needle = input.query?.trim() ? normalizeSearchText(input.query.trim()) : null;
        const matched: Array<{ ord: number; entry: CopyEntry }> = [];
        for (const row of allRows) {
          if (!changedIds.has(row.entry_id)) continue;
          const entry = indexRowToEntry(row, indexRow.adapter, indexRow.file_rel, metaByEntry);
          if (input.group !== undefined && entry.group !== input.group) continue;
          if (needle && !entryMatchesQuery(entry, needle)) continue;
          if (after && (row.ord < after[0] || (row.ord === after[0] && row.entry_id <= after[1]))) continue;
          matched.push({ ord: row.ord, entry });
        }
        const page = matched.slice(0, limit);
        entries = page.map(m => m.entry);
        next_cursor = matched.length > limit && page.length > 0
          ? encodeCursor([page[page.length - 1]!.ord, page[page.length - 1]!.entry.id])
          : null;
      }
    } else {
      const flags_all = input.only === 'stale'
        ? COPY_ENTRY_FLAG_STALE
        : input.only === 'untranslated'
          ? COPY_ENTRY_FLAG_UNTRANSLATED
          : undefined;
      if (input.cursor !== undefined) decodeIndexCursor(input.cursor);
      const queried = queryCopyEntriesIndex(store, {
        catalog_id: input.catalog_id,
        ...(input.group !== undefined ? { group_id: input.group } : {}),
        ...(flags_all !== undefined ? { flags_all } : {}),
        ...(input.query !== undefined ? { query: input.query } : {}),
        limit,
        ...(input.cursor !== undefined ? { cursor: input.cursor } : {}),
      });
      entries = queried.entries.map(r => indexRowToEntry(r, indexRow.adapter, indexRow.file_rel, metaByEntry));
      next_cursor = queried.next_cursor;
    }

    const catalog: CopyCatalog = {
      schema: COPY_CATALOG_SCHEMA,
      catalog_id: indexRow.catalog_id as CopyCatalogId,
      label,
      adapter: indexRow.adapter,
      source_language: sourceLanguage,
      locales,
      base: { kind: 'file', content_hash: indexRow.content_hash, git_sha: indexRow.git_sha, branch },
      groups,
      entries,
    };
    return { catalog, next_cursor };
  }

  const snap = getActiveCopySnapshot(store, input.catalog_id);
  if (!snap) {
    throw new BragiToolError('NOT_FOUND', `Copy catalog ${input.catalog_id} not found`);
  }

  const parsed = parseJsonSafe<CopyCatalog | null>(snap.catalog_json, null);
  if (!parsed) {
    throw new BragiToolError('INTERNAL', `Stored snapshot ${snap.snapshot_id} is corrupted`);
  }
  const after = input.cursor !== undefined ? decodeIndexCursor(input.cursor) : null;
  const changedIds = input.only === 'changed' ? draftChangedEntryIds(store, input.catalog_id) : null;
  const needle = input.query?.trim() ? normalizeSearchText(input.query.trim()) : null;

  const matched: Array<{ ord: number; entry: CopyEntry }> = [];
  for (let i = 0; i < parsed.entries.length; i++) {
    const entry = applyEntryMeta(parsed.entries[i]!, metaByEntry.get(parsed.entries[i]!.id));
    if (input.group !== undefined && entry.group !== input.group) continue;
    if (needle && !entryMatchesQuery(entry, needle)) continue;
    if (input.only === 'changed' && !changedIds!.has(entry.id)) continue;
    if (input.only === 'stale' && entry.meta?.extractionState !== 'stale') continue;
    if (input.only === 'untranslated' && !isUntranslatedEntry(entry, parsed.locales)) continue;
    if (after && (i < after[0] || (i === after[0] && entry.id <= after[1]))) continue;
    matched.push({ ord: i, entry });
  }

  const page = matched.slice(0, limit);
  const next_cursor = matched.length > limit && page.length > 0
    ? encodeCursor([page[page.length - 1]!.ord, page[page.length - 1]!.entry.id])
    : null;

  const catalog: CopyCatalog = {
    ...parsed,
    catalog_id: snap.catalog_id as CopyCatalogId,
    base: {
      kind: 'snapshot',
      snapshot_id: snap.snapshot_id,
      repo_sha: snap.repo_sha,
      submitted_by: snap.submitted_by,
      submitted_at: snap.created_at,
    },
    entries: page.map(m => m.entry),
  };
  return { catalog, next_cursor };
}

// ---- 3. submitCopySnapshotService ---------------------------------------------------------------------------------------

export interface SnapshotScreenshotInput {
  shot_ref: string;
  mime: string;
  base64: string;
}

export interface SubmitCopySnapshotServiceInput {
  source_key: string;
  repo_sha: string;
  catalog: unknown;
  author_agent: string;
  idempotency_key: string;
  screenshots?: SnapshotScreenshotInput[];
}

export interface SubmitCopySnapshotServiceResult {
  snapshot_id: string;
  catalog_id: CopyCatalogId;
  created: boolean;
  superseded: string[];
}

interface DecodedScreenshot {
  shot_ref: string;
  shot_id: string;
  mime: CopyShotMime;
  bytes: Uint8Array;
  sha256: string;
}

function measureCatalogBytes(catalog: unknown): number {
  if (catalog instanceof Uint8Array) return catalog.byteLength;
  if (typeof catalog === 'string') return Buffer.byteLength(catalog, 'utf8');
  let serialized: string;
  try {
    serialized = JSON.stringify(catalog) ?? '';
  } catch {
    throw invalid('catalog', 'must be JSON-serializable');
  }
  return Buffer.byteLength(serialized, 'utf8');
}

function decodeScreenshots(screenshots: readonly SnapshotScreenshotInput[] | undefined): DecodedScreenshot[] {
  if (screenshots === undefined) return [];
  if (!Array.isArray(screenshots)) throw invalid('screenshots', 'must be an array');
  if (screenshots.length > MAX_SNAPSHOT_SCREENSHOTS) {
    throw new BragiToolError('TOO_LARGE', `At most ${MAX_SNAPSHOT_SCREENSHOTS} screenshots are allowed per snapshot`);
  }
  const out: DecodedScreenshot[] = [];
  for (let i = 0; i < screenshots.length; i++) {
    const s = screenshots[i];
    const p = `screenshots[${i}]`;
    if (!s || typeof s !== 'object' || Array.isArray(s)) throw invalid(p, 'must be an object');
    if (typeof s.shot_ref !== 'string' || s.shot_ref.length === 0 || s.shot_ref.length > 128 || CONTROL_CHAR_RE.test(s.shot_ref)) {
      throw invalid(`${p}.shot_ref`, 'must be a non-empty string (1..128 chars) without control characters');
    }
    if (typeof s.mime !== 'string' || !ALLOWED_SHOT_MIMES.has(s.mime)) {
      throw invalid(`${p}.mime`, 'must be image/png, image/jpeg, or image/webp (SVG is forbidden)');
    }
    if (typeof s.base64 !== 'string' || s.base64.length === 0) {
      throw invalid(`${p}.base64`, 'must be a non-empty base64 string');
    }
    const compact = s.base64.replace(/\s+/g, '');
    if (compact.length === 0 || compact.length % 4 !== 0 || !BASE64_RE.test(compact)) {
      throw invalid(`${p}.base64`, 'must be valid base64');
    }
    // Check decoded upper bound before allocating large buffers.
    const estimatedBytes = Math.floor((compact.length * 3) / 4);
    if (estimatedBytes > MAX_SNAPSHOT_SHOT_BYTES + 3) {
      throw new BragiToolError('TOO_LARGE', `${p} exceeds ${MAX_SNAPSHOT_SHOT_BYTES} bytes`);
    }
    const bytes = Buffer.from(compact, 'base64');
    if (bytes.byteLength === 0) throw invalid(`${p}.base64`, 'must decode to non-empty image bytes');
    if (bytes.byteLength > MAX_SNAPSHOT_SHOT_BYTES) {
      throw new BragiToolError('TOO_LARGE', `${p} exceeds ${MAX_SNAPSHOT_SHOT_BYTES} bytes (${bytes.byteLength} bytes)`);
    }
    const detected = detectImageMime(bytes);
    if (!detected || detected !== s.mime) {
      throw invalid(`${p}.base64`, `image magic bytes do not match declared mime ${s.mime} (only PNG, JPEG, WebP are allowed)`);
    }
    const sha256 = sha256Hex(bytes);
    out.push({
      shot_ref: s.shot_ref,
      shot_id: `shot_${sha256.slice(0, 16)}`,
      mime: detected,
      bytes: new Uint8Array(bytes),
      sha256,
    });
  }
  return out;
}

export function submitCopySnapshotService(
  store: Store,
  storeDir: string,
  input: SubmitCopySnapshotServiceInput,
): SubmitCopySnapshotServiceResult {
  if (typeof input.source_key !== 'string' || !SOURCE_KEY_RE.test(input.source_key)) {
    throw invalid('source_key', 'must be 1..80 characters of letters, digits, ".", "_", "-"');
  }
  if (typeof input.repo_sha !== 'string' || !GIT_SHA_RE.test(input.repo_sha)) {
    throw invalid('repo_sha', 'must be a 4..64 char hex git SHA');
  }
  if (typeof input.author_agent !== 'string' || !AGENT_RE.test(input.author_agent)) {
    throw invalid('author_agent', 'must be a valid agent identifier (1..80 chars)');
  }
  if (typeof input.idempotency_key !== 'string' || input.idempotency_key.length === 0 || input.idempotency_key.length > 128) {
    throw invalid('idempotency_key', 'must be 1..128 characters');
  }

  // Enforce the 2 MiB snapshot payload limit before parsing/storing.
  const rawBytes = measureCatalogBytes(input.catalog);
  if (rawBytes > MAX_SNAPSHOT_BYTES) {
    throw new BragiToolError('TOO_LARGE', `Snapshot exceeds ${MAX_SNAPSHOT_BYTES} bytes (${rawBytes} bytes)`);
  }

  const validated = validateSnapshotCatalog(input.catalog, {
    sourceKey: input.source_key,
    rawByteLength: rawBytes,
    maxBytes: MAX_SNAPSHOT_BYTES,
  });

  const decodedShots = decodeScreenshots(input.screenshots);
  const catalogJson = JSON.stringify(validated);
  const catalogJsonBytes = Buffer.byteLength(catalogJson, 'utf8');
  if (catalogJsonBytes > MAX_SNAPSHOT_BYTES) {
    throw new BragiToolError('TOO_LARGE', `Validated snapshot exceeds ${MAX_SNAPSHOT_BYTES} bytes (${catalogJsonBytes} bytes)`);
  }
  const catalogHash = sha256Hex(catalogJson);
  const requestHash = sha256Hex(JSON.stringify({
    catalog_id: validated.catalog_id,
    source_key: input.source_key,
    repo_sha: input.repo_sha,
    catalog_hash: catalogHash,
    screenshots: decodedShots.map(s => [s.shot_ref, s.mime, s.sha256]),
  }));

  const res = runInTx(store, () => {
    const saved = submitCopySnapshot(store, {
      catalog_id: validated.catalog_id,
      source_key: input.source_key,
      repo_sha: input.repo_sha,
      catalog_json: catalogJson,
      catalog_hash: catalogHash,
      submitted_by: input.author_agent,
      idempotency_key: input.idempotency_key,
      request_hash: requestHash,
    });
    if (saved.created) {
      for (const shot of decodedShots) {
        const blob_ref = writeShotBlob(storeDir, shot.sha256, shot.bytes);
        upsertCopyShot(store, {
          shot_id: shot.shot_id,
          catalog_id: validated.catalog_id,
          origin: 'snapshot',
          blob_ref,
          mime: shot.mime,
          byte_size: shot.bytes.byteLength,
          sha256: shot.sha256,
        });
      }
    }
    return saved;
  });

  return {
    snapshot_id: res.snapshot.snapshot_id,
    catalog_id: res.snapshot.catalog_id as CopyCatalogId,
    created: res.created,
    superseded: res.superseded,
  };
}

// ---- 4. getCopyChangesService -------------------------------------------------------------------------------------------

export type AgentCopyChangeSetStatus = 'submitted' | 'written_back' | 'failed';

export interface GetCopyChangesInput {
  catalog_id?: string;
  change_set_id?: string;
  status?: AgentCopyChangeSetStatus;
  cursor?: string;
  limit?: number;
}

export interface CopyChangeItem {
  entry_id: string;
  locale: string;
  form: string;
  before_value: string | null;
  after_value: string;
  base_entry_hash: string;
  source_ref: unknown;
  check: unknown;
  updated_at: string;
}

export interface CopyChangeSetWithChanges {
  change_set_id: string;
  catalog_id: CopyCatalogId;
  adapter: CopyAdapterKind;
  base_kind: 'file' | 'snapshot';
  base_ref: string;
  base_git_sha: string | null;
  mode: 'pr' | 'webhook' | null;
  status: CopyChangeSetRow['status'];
  note: string | null;
  branch: string | null;
  pr_number: number | null;
  pr_url: string | null;
  result: unknown | null;
  created_at: string;
  submitted_at: string | null;
  closed_at: string | null;
  changes: CopyChangeItem[];
}

export interface GetCopyChangesResult {
  change_sets: CopyChangeSetWithChanges[];
  next_cursor: string | null;
}

export function getCopyChangesService(store: Store, input: GetCopyChangesInput = {}): GetCopyChangesResult {
  if (input.catalog_id !== undefined && !CATALOG_ID_RE.test(input.catalog_id)) {
    throw invalid('catalog_id', 'must match /^cat_[0-9a-f]{16}$/');
  }
  if (input.change_set_id !== undefined && !CHANGE_SET_ID_RE.test(input.change_set_id)) {
    throw invalid('change_set_id', 'must be a valid cx_ ULID');
  }
  if (input.status !== undefined && !ALLOWED_CHANGE_STATUSES.has(input.status)) {
    throw invalid('status', 'must be submitted, written_back, or failed');
  }
  const limit = input.limit ?? 50;
  if (!Number.isInteger(limit) || limit < 1 || limit > 200) {
    throw invalid('limit', 'must be an integer from 1 to 200');
  }

  const where: string[] = [];
  const params: Array<string | number> = [];

  if (input.catalog_id !== undefined) {
    where.push('catalog_id = ?');
    params.push(input.catalog_id);
  }
  if (input.change_set_id !== undefined) {
    where.push('change_set_id = ?');
    params.push(input.change_set_id);
  }
  if (input.status !== undefined) {
    where.push('status = ?');
    params.push(input.status);
  } else {
    // External agents only read submitted/written_back/failed change sets, never unpublished drafts.
    where.push(`status IN ('submitted', 'written_back', 'failed')`);
  }
  if (input.cursor !== undefined) {
    const [lastCreatedAt, lastId] = decodePairCursor(input.cursor);
    where.push('(created_at < ? OR (created_at = ? AND change_set_id < ?))');
    params.push(lastCreatedAt, lastCreatedAt, lastId);
  }

  const rows = store.db.prepare(
    `SELECT * FROM state.copy_change_sets WHERE ${where.join(' AND ')} ORDER BY created_at DESC, change_set_id DESC LIMIT ?`,
  ).all(...params, limit + 1) as unknown as CopyChangeSetRow[];

  const page = rows.slice(0, limit);
  const next_cursor = rows.length > limit && page.length > 0
    ? encodeCursor([page[page.length - 1]!.created_at, page[page.length - 1]!.change_set_id])
    : null;

  const change_sets: CopyChangeSetWithChanges[] = page.map(cs => {
    const changes: CopyChangeItem[] = listCopyChanges(store, cs.change_set_id).map(c => ({
      entry_id: c.entry_id,
      locale: c.locale,
      form: c.form,
      before_value: c.before_value,
      after_value: c.after_value,
      base_entry_hash: c.base_entry_hash,
      source_ref: parseJsonSafe<unknown>(c.source_ref_json, null),
      check: parseJsonSafe<unknown>(c.check_json, null),
      updated_at: c.updated_at,
    }));
    return {
      change_set_id: cs.change_set_id,
      catalog_id: cs.catalog_id as CopyCatalogId,
      adapter: cs.adapter,
      base_kind: cs.base_kind,
      base_ref: cs.base_ref,
      base_git_sha: cs.base_git_sha,
      mode: cs.mode,
      status: cs.status,
      note: cs.note,
      branch: cs.branch,
      pr_number: cs.pr_number,
      pr_url: cs.pr_url,
      result: parseJsonSafe<unknown | null>(cs.result_json, null),
      created_at: cs.created_at,
      submitted_at: cs.submitted_at,
      closed_at: cs.closed_at,
      changes,
    };
  });

  return { change_sets, next_cursor };
}

// ---- 5. reportCopyWritebackService --------------------------------------------------------------------------------------

export interface SkippedCopyWriteback {
  entry_id: string;
  reason: string;
}

export interface ReportCopyWritebackInput {
  change_set_id: string;
  author_agent: string;
  pr_url?: string;
  commit_sha?: string;
  applied: string[];
  skipped: SkippedCopyWriteback[];
  idempotency_key: string;
}

export interface ReportCopyWritebackResult {
  status: 'written_back' | 'failed';
  recorded: boolean;
}

interface StoredWritebackResult {
  change_set_id: string;
  author_agent: string;
  pr_url: string | null;
  commit_sha: string | null;
  applied: string[];
  skipped: SkippedCopyWriteback[];
  idempotency_key: string;
  request_hash: string;
  status: 'written_back' | 'failed';
}

function validatePrUrl(prUrl: string): string {
  if (prUrl.length > 2048) throw invalid('pr_url', 'must be at most 2048 characters');
  let parsed: URL;
  try { parsed = new URL(prUrl); } catch { throw invalid('pr_url', 'must be a valid http or https URL'); }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw invalid('pr_url', 'must use http or https');
  }
  if (parsed.username || parsed.password) {
    throw invalid('pr_url', 'must not contain credentials');
  }
  return prUrl;
}

export function reportCopyWritebackService(
  store: Store,
  input: ReportCopyWritebackInput,
): ReportCopyWritebackResult {
  if (typeof input.change_set_id !== 'string' || !CHANGE_SET_ID_RE.test(input.change_set_id)) {
    throw invalid('change_set_id', 'must be a valid cx_ ULID');
  }
  if (typeof input.author_agent !== 'string' || !AGENT_RE.test(input.author_agent)) {
    throw invalid('author_agent', 'must be a valid agent identifier (1..80 chars)');
  }
  if (typeof input.idempotency_key !== 'string' || input.idempotency_key.length === 0 || input.idempotency_key.length > 128) {
    throw invalid('idempotency_key', 'must be 1..128 characters');
  }
  const pr_url = input.pr_url !== undefined ? validatePrUrl(input.pr_url) : null;
  if (input.commit_sha !== undefined && (typeof input.commit_sha !== 'string' || !GIT_SHA_RE.test(input.commit_sha))) {
    throw invalid('commit_sha', 'must be a 4..64 char hex git SHA');
  }
  const commit_sha = input.commit_sha ?? null;

  if (!Array.isArray(input.applied) || input.applied.length > 5000) {
    throw invalid('applied', 'must be an array of at most 5000 entry IDs');
  }
  for (let i = 0; i < input.applied.length; i++) {
    if (typeof input.applied[i] !== 'string' || !ENTRY_ID_RE.test(input.applied[i]!)) {
      throw invalid(`applied[${i}]`, 'must match /^ce_[0-9a-f]{24}$/');
    }
  }
  if (!Array.isArray(input.skipped) || input.skipped.length > 5000) {
    throw invalid('skipped', 'must be an array of at most 5000 skipped items');
  }
  const skipped: SkippedCopyWriteback[] = [];
  for (let i = 0; i < input.skipped.length; i++) {
    const item = input.skipped[i];
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw invalid(`skipped[${i}]`, 'must be an object');
    }
    if (typeof item.entry_id !== 'string' || !ENTRY_ID_RE.test(item.entry_id)) {
      throw invalid(`skipped[${i}].entry_id`, 'must match /^ce_[0-9a-f]{24}$/');
    }
    if (typeof item.reason !== 'string' || item.reason.length === 0 || item.reason.length > 500) {
      throw invalid(`skipped[${i}].reason`, 'must be a non-empty string (1..500 chars)');
    }
    skipped.push({ entry_id: item.entry_id, reason: item.reason });
  }

  const targetStatus: 'written_back' | 'failed' = input.applied.length === 0 ? 'failed' : 'written_back';
  const normalizedPayload = {
    change_set_id: input.change_set_id,
    author_agent: input.author_agent,
    pr_url,
    commit_sha,
    applied: [...input.applied],
    skipped,
  };
  const requestHash = sha256Hex(JSON.stringify(normalizedPayload));
  const resultRecord: StoredWritebackResult = {
    ...normalizedPayload,
    idempotency_key: input.idempotency_key,
    request_hash: requestHash,
    status: targetStatus,
  };

  return runInTx(store, () => {
    const current = store.db.prepare('SELECT * FROM state.copy_change_sets WHERE change_set_id = ?')
      .get(input.change_set_id) as unknown as CopyChangeSetRow | undefined;
    if (!current) {
      throw new BragiToolError('NOT_FOUND', `Copy change set ${input.change_set_id} not found`);
    }

    // Idempotency check: same author_agent + idempotency_key replays without mutating or duplicating events.
    const existingResult = parseJsonSafe<Partial<StoredWritebackResult> | null>(current.result_json, null);
    if (
      (current.status === 'written_back' || current.status === 'failed') &&
      existingResult &&
      existingResult.author_agent === input.author_agent &&
      existingResult.idempotency_key === input.idempotency_key
    ) {
      if (existingResult.request_hash !== requestHash) {
        throw new BragiToolError('IDEMPOTENCY_CONFLICT', 'This idempotency_key was already used for a different writeback report');
      }
      return { status: current.status, recorded: false };
    }

    if (current.status !== 'submitted') {
      if (current.status === 'written_back' || current.status === 'failed') {
        throw new BragiToolError('IDEMPOTENCY_CONFLICT', `Copy change set ${input.change_set_id} already has a writeback result (${current.status})`);
      }
      throw invalid('change_set_id', `change set is ${current.status}, expected submitted`);
    }

    transitionCopyChangeSet(store, {
      change_set_id: input.change_set_id,
      to: targetStatus,
      pr_url,
      result_json: JSON.stringify(resultRecord),
    });

    const appliedSet = new Set(input.applied);
    const changes = listCopyChanges(store, input.change_set_id);
    const pairs = changes
      .filter(c => appliedSet.has(c.entry_id))
      .map((c, idx) => ({
        id: `E${String(idx).padStart(2, '0')}`,
        entry_id: c.entry_id,
        locale: c.locale,
        before: c.before_value ?? '',
        after: c.after_value,
      }));

    recordCopyEditEvent(store, {
      catalog_id: current.catalog_id,
      change_set_id: input.change_set_id,
      kind: 'written_back',
      pairs_json: JSON.stringify(pairs),
      actor: 'external',
    });

    return { status: targetStatus, recorded: true };
  });
}
