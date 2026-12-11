// Read queries over the index for lists, their counts and search. Each list order walks one composite index, so a page
// costs the same at 100 documents or 10,000 and SQLite never sorts in a temporary B-tree.
import { normalizeSearchText, type DocId, type DocumentQueue, type SourceId } from './model.ts';
import type { Store } from './open.ts';

export interface IndexRow {
  doc_id: DocId;
  source_id: SourceId;
  relative_path: string;
  title: string;
  folder: string;
  file_name: string;
  slug: string;
  stage: string | null;
  queue: DocumentQueue;
  waiting_on: string | null;
  updated_ms: number;
  word_count: number;
  summary: string;
  placeholders: number;
  finished: boolean;
  edited: boolean;
  archived: boolean;
  run_key: string | null;
  open_decisions: number;
}

export type IndexOrder = 'updated_desc' | 'name_asc';

export interface IndexPageQuery {
  source_id: SourceId;
  queue?: DocumentQueue;
  /** Documents directly in this folder ('' is the root). */
  folder?: string;
  stage?: string;
  order?: IndexOrder;
  /** 1–1000. Default 100. */
  limit?: number;
  /** next_cursor from the previous page of the same query. */
  cursor?: string | null;
}

export interface IndexPage { rows: IndexRow[]; next_cursor: string | null }

export const MAX_PAGE_SIZE = 1000;

const ROW_SQL = `d.rowid AS rid, d.doc_id, d.source_id, d.relative_path, d.title, d.folder, d.file_name, d.slug, d.stage, d.queue, d.waiting_on, d.updated_ms,
  d.word_count, d.summary, json_array_length(d.placeholders_json) AS placeholders, d.finished, d.edited, d.archived, d.run_key, d.open_decisions, d.name_rank`;

type Raw = Record<string, unknown>;
const toIndexRow = (r: Raw): IndexRow => ({
  doc_id: r.doc_id as DocId, source_id: r.source_id as SourceId, relative_path: r.relative_path as string, title: r.title as string, folder: r.folder as string,
  file_name: r.file_name as string, slug: r.slug as string, stage: r.stage as string | null, queue: r.queue as DocumentQueue, waiting_on: r.waiting_on as string | null,
  updated_ms: Number(r.updated_ms), word_count: Number(r.word_count), summary: r.summary as string, placeholders: Number(r.placeholders),
  finished: Number(r.finished) === 1, edited: Number(r.edited) === 1, archived: Number(r.archived) === 1, run_key: r.run_key as string | null,
  open_decisions: Number(r.open_decisions),
});

/** The statement and parameters of one page; exported so tests can EXPLAIN exactly what runs. */
export function indexPageSql(q: IndexPageQuery): { sql: string; params: Array<string | number> } {
  const order = q.order ?? 'updated_desc';
  const limit = q.limit ?? 100;
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_PAGE_SIZE) throw new RangeError(`limit must be an integer from 1 to ${MAX_PAGE_SIZE}`);
  if (q.folder !== undefined && q.queue !== undefined) throw new RangeError('filter by folder or by queue, not both');
  if (q.folder !== undefined && order !== 'updated_desc') throw new RangeError('a folder lists by updated_desc');
  const where = ['d.source_id = ?', 'd.deleted_at IS NULL'];
  const params: Array<string | number> = [q.source_id];
  if (q.queue !== undefined) { where.push('d.queue = ?'); params.push(q.queue); }
  if (q.folder !== undefined) { where.push('d.folder = ?'); params.push(q.folder); }
  if (q.stage !== undefined) { where.push('d.stage = ?'); params.push(q.stage); }
  const after = q.cursor ? decodeCursor(q.cursor, order) : null;
  // Rows tie-break on rowid, the last column of every index entry, so the order is total and needs no extra sort.
  if (after && order === 'updated_desc') { where.push('(d.updated_ms < ? OR (d.updated_ms = ? AND d.rowid > ?))'); params.push(after[0], after[0], after[1]); }
  if (after && order === 'name_asc') { where.push('(d.name_rank > ? OR (d.name_rank = ? AND d.rowid > ?))'); params.push(after[0], after[0], after[1]); }
  const by = order === 'updated_desc' ? 'd.updated_ms DESC, d.rowid' : 'd.name_rank, d.rowid';
  params.push(limit + 1);
  return { sql: `SELECT ${ROW_SQL} FROM documents d WHERE ${where.join(' AND ')} ORDER BY ${by} LIMIT ?`, params };
}

function decodeCursor(cursor: string, order: IndexOrder): [number, number] {
  try {
    const v = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as unknown;
    if (Array.isArray(v) && v.length === 3 && v[0] === order && Number.isSafeInteger(v[1]) && Number.isSafeInteger(v[2])) return [v[1], v[2]];
  } catch { /* fall through */ }
  throw new RangeError('cursor does not belong to this order');
}

/** One page of a list, newest first or by name. */
export function listIndexPage(store: Store, q: IndexPageQuery): IndexPage {
  const { sql, params } = indexPageSql(q);
  const raw = store.db.prepare(sql).all(...params) as Raw[];
  const limit = q.limit ?? 100;
  const page = raw.slice(0, limit);
  const last = page[page.length - 1];
  const order = q.order ?? 'updated_desc';
  const next_cursor = raw.length > limit && last
    ? Buffer.from(JSON.stringify([order, Number(order === 'updated_desc' ? last.updated_ms : last.name_rank), Number(last.rid)])).toString('base64url')
    : null;
  return { rows: page.map(toIndexRow), next_cursor };
}

export interface FolderCount { folder: string; queue: DocumentQueue; n: number }

/** Live documents per folder and queue, read from folder_counts (kept by the SyncEngine on every write). */
export function folderCounts(store: Store, source_id: SourceId): FolderCount[] {
  return (store.db.prepare('SELECT folder, queue, n FROM folder_counts WHERE source_id = ? ORDER BY folder, queue').all(source_id) as Raw[])
    .map(r => ({ folder: r.folder as string, queue: r.queue as DocumentQueue, n: Number(r.n) }));
}

/** Live documents per queue. */
export function queueCounts(store: Store, source_id: SourceId): Record<DocumentQueue, number> {
  const out: Record<DocumentQueue, number> = { author: 0, agents: 0, rest: 0, published: 0, archived: 0 };
  for (const r of store.db.prepare('SELECT queue, sum(n) AS n FROM folder_counts WHERE source_id = ? GROUP BY queue').all(source_id) as Raw[]) {
    out[r.queue as DocumentQueue] = Number(r.n);
  }
  return out;
}

export interface IndexSearchQuery {
  query: string; source_id?: SourceId; /** 1–1000. Default 100. */ limit?: number;
  /** Documents directly in this folder ('' is the root). */ folder?: string; queue?: DocumentQueue; /** Rows to skip, for the next page. */ offset?: number;
}

export const MIN_FTS_CHARS = 3;
const escapeLike = (s: string) => s.replace(/[\\%_]/g, c => `\\${c}`);
/** One FTS5 string: whatever the author typed (quotes, operators, column names) is matched as text and never parsed. */
export const ftsPhrase = (s: string) => `"${s.replace(/"/g, '""')}"`;

/** The statement of one search; exported so tests can EXPLAIN it. */
export function indexSearchSql(q: IndexSearchQuery): { sql: string; params: Array<string | number> } | null {
  const text = q.query.trim();
  if (!text) return null;
  const limit = q.limit ?? 100;
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_PAGE_SIZE) throw new RangeError(`limit must be an integer from 1 to ${MAX_PAGE_SIZE}`);
  const where = ['d.deleted_at IS NULL'];
  const params: Array<string | number> = [];
  if (q.source_id !== undefined) { where.push('d.source_id = ?'); params.push(q.source_id); }
  if (q.folder !== undefined) { where.push('d.folder = ?'); params.push(q.folder); }
  if (q.queue !== undefined) { where.push('d.queue = ?'); params.push(q.queue); }
  const offset = q.offset ?? 0;
  if (!Number.isInteger(offset) || offset < 0) throw new RangeError('offset must be a whole number');
  const normalized = normalizeSearchText(text);
  const like = `%${escapeLike(normalized)}%`;
  // As typed and as normalized (NFKC can turn two characters into three, or three into two): each long enough goes to FTS.
  const phrases = [...new Set([text, normalized])].filter(s => [...s].length >= MIN_FTS_CHARS);
  if (!phrases.length) {
    // Trigrams need three characters; one or two match the title, folder and slug.
    where.push(`d.search_text LIKE ? ESCAPE '\\'`);
    params.push(like);
  } else {
    where.push(`(d.search_text LIKE ? ESCAPE '\\' OR d.doc_id IN (SELECT m.doc_id FROM documents_fts f JOIN documents_rowmap m ON m.fts_rowid = f.rowid WHERE documents_fts MATCH ?))`);
    params.push(like, phrases.map(ftsPhrase).join(' OR '));
  }
  params.push(limit, offset);
  return { sql: `SELECT ${ROW_SQL} FROM documents d WHERE ${where.join(' AND ')} ORDER BY d.updated_ms DESC, d.rowid LIMIT ? OFFSET ?`, params };
}

/** Documents whose title, folder or slug contains the text, or (three characters and up) whose body does. Newest first. */
export function searchIndex(store: Store, q: IndexSearchQuery): IndexRow[] {
  const built = indexSearchSql(q);
  if (!built) return [];
  return (store.db.prepare(built.sql).all(...built.params) as Raw[]).map(toIndexRow);
}
