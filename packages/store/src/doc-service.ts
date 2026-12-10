// list_docs and read_doc_ast: what an agent can read about the workspace. Both only read index.sqlite, state.sqlite and
// (through a reader the caller passes in) the document's bytes.
import { parseDocumentAst, type DocAstNode, type ParsedDocumentAst } from './ast.ts';
import { BragiToolError } from './errors.ts';
import { normalizeSearchText, sha256Hex, type DialectProfile } from './model.ts';
import type { Store } from './open.ts';

export interface DocRecord {
  doc_id: string;
  source_id: string;
  relative_path: string;
  dialect_profile: DialectProfile;
  title: string;
  slug: string;
  run_key: string | null;
  root_realpath: string | null;
  content_hash: string;
  frontmatter_json: string;
}

/** How the caller gets a document's bytes. Services never open source files themselves. */
export interface DocBytesReader {
  /** The source file as it is now. */
  original(doc: DocRecord): Promise<Uint8Array>;
  /** The author's current, not yet finished version as whole-file bytes, or null when there is none. */
  authorDraft?(doc: DocRecord, original: Uint8Array): Promise<{ bytes: Uint8Array; revision: string | null } | null>;
}

export type DocView = 'original' | 'author_draft';

const DOC_COLUMNS = `d.doc_id, d.source_id, d.relative_path, d.dialect_profile, d.title, d.slug, d.run_key, s.root_realpath, d.content_hash, d.frontmatter_json`;

function knownIds(store: Store, column: 'doc_id' | 'slug'): string[] {
  return (store.db.prepare(`SELECT ${column} AS id FROM documents WHERE deleted_at IS NULL AND ${column} <> '' ORDER BY updated_ms DESC, doc_id LIMIT 50`).all() as { id: string }[]).map(r => r.id);
}

/** A live document by doc_id or by slug (an alias first, then documents.slug). UNKNOWN_DOC with known ids otherwise. */
export function findDocument(store: Store, ref: { doc_id?: string; slug?: string }): DocRecord {
  let docId = ref.doc_id;
  if (docId === undefined && ref.slug !== undefined) {
    const alias = store.db.prepare('SELECT doc_id FROM state.doc_aliases WHERE alias = ?').get(`slug:${ref.slug}`) as { doc_id: string } | undefined;
    const bySlug = alias ? undefined : store.db.prepare('SELECT doc_id FROM documents WHERE slug = ? AND deleted_at IS NULL ORDER BY updated_ms DESC LIMIT 1').get(ref.slug) as { doc_id: string } | undefined;
    docId = alias?.doc_id ?? bySlug?.doc_id;
  }
  const row = docId === undefined ? undefined
    : store.db.prepare(`SELECT ${DOC_COLUMNS} FROM documents d JOIN sources s ON s.source_id = d.source_id WHERE d.doc_id = ? AND d.deleted_at IS NULL`).get(docId) as DocRecord | undefined;
  if (row) return { ...row };
  const bySlug = ref.doc_id === undefined;
  throw new BragiToolError('UNKNOWN_DOC', `No document ${bySlug ? `with slug "${ref.slug}"` : ref.doc_id}`, { known_ids: knownIds(store, bySlug ? 'slug' : 'doc_id') });
}

export interface DocVersion { view: DocView; bytes: Uint8Array; base_hash: string; base_revision: string | null }

/** The bytes an agent works on. `author_draft` is the author's unfinished version when there is one, else the source. */
export async function loadDocVersion(reader: DocBytesReader, doc: DocRecord, view: DocView): Promise<DocVersion> {
  const original = await reader.original(doc);
  const draft = view === 'author_draft' && reader.authorDraft ? await reader.authorDraft(doc, original) : null;
  const bytes = draft?.bytes ?? original;
  return { view, bytes, base_hash: sha256Hex(bytes), base_revision: draft?.revision ?? null };
}

// list_docs

export const DOC_STAGES = ['writing', 'finished', 'awaiting-decision', 'awaiting-confirm', 'awaiting-pr', 'pr-unknown', 'gate-ci', 'merge-ready', 'published'] as const;
export type DocStage = typeof DOC_STAGES[number];

export interface ListDocsQuery {
  query?: string;
  source_id?: string;
  folder?: string;
  stage?: DocStage;
  has_pending_proposals?: boolean;
  updated_since?: string;
  order?: 'updated_desc' | 'title_asc' | 'relevance';
  /** 1–200, default 50. */
  limit?: number;
  cursor?: string;
}
export interface ListDocsItem {
  doc_id: string;
  title: string;
  source_id: string;
  relative_path: string;
  dialect_profile: DialectProfile;
  content_hash: string;
  byte_size: number;
  updated_at: string;
  stage: string | null;
  slug_aliases: string[];
  pending_proposals: number;
  snippet?: string;
}
export interface ListDocsResult { items: ListDocsItem[]; next_cursor: string | null; total_estimate: number }

const PENDING = `(SELECT count(*) FROM state.proposals p WHERE p.doc_id = d.doc_id AND p.kind = 'text_patch' AND p.status = 'pending')`;
const escapeLike = (s: string) => s.replace(/[\\%_]/g, c => `\\${c}`);

/** Searches the index: 3+ characters through documents_fts, 1–2 characters by LIKE on documents.search_text. */
export function listDocs(store: Store, query: ListDocsQuery = {}): ListDocsResult {
  const limit = query.limit ?? 50;
  if (!Number.isInteger(limit) || limit < 1 || limit > 200) throw new BragiToolError('SCHEMA_INVALID', 'limit must be an integer from 1 to 200');
  const q = query.query?.trim() ?? '';
  const fts = [...q].length >= 3;
  const where = ['d.deleted_at IS NULL'];
  const params: Array<string | number> = [];
  let from = 'documents d';
  if (fts) {
    from += ' JOIN documents_rowmap m ON m.doc_id = d.doc_id JOIN documents_fts f ON f.rowid = m.fts_rowid';
    where.push('documents_fts MATCH ?');
    params.push(`"${q.replace(/"/g, '""')}"`);
  } else if (q) {
    where.push(`d.search_text LIKE ? ESCAPE '\\'`);
    params.push(`%${escapeLike(normalizeSearchText(q))}%`);
  }
  if (query.source_id !== undefined) { where.push('d.source_id = ?'); params.push(query.source_id); }
  if (query.folder !== undefined) {
    const folder = query.folder.replace(/\\/g, '/').replace(/\/+$/, '');
    if (folder !== '') { where.push(`(d.folder = ? OR d.folder LIKE ? ESCAPE '\\')`); params.push(folder, `${escapeLike(folder)}/%`); }
  }
  if (query.stage !== undefined) { where.push('d.stage = ?'); params.push(query.stage); }
  if (query.has_pending_proposals !== undefined) where.push(`${PENDING} ${query.has_pending_proposals ? '>' : '='} 0`);
  if (query.updated_since !== undefined) {
    const ms = Date.parse(query.updated_since);
    if (Number.isNaN(ms)) throw new BragiToolError('SCHEMA_INVALID', 'updated_since must be an ISO 8601 date-time');
    where.push('d.updated_ms >= ?'); params.push(ms);
  }
  const order = query.order ?? 'updated_desc';
  const orderBy = order === 'title_asc' ? 'd.name_rank, d.title, d.doc_id'
    : order === 'relevance' && fts ? 'bm25(documents_fts), d.updated_ms DESC, d.doc_id' : 'd.updated_ms DESC, d.doc_id';

  const fingerprint = sha256Hex(JSON.stringify([q, query.source_id, query.folder, query.stage, query.has_pending_proposals, query.updated_since, order])).slice(0, 16);
  let offset = 0;
  if (query.cursor !== undefined) {
    let decoded: unknown;
    try { decoded = JSON.parse(Buffer.from(query.cursor, 'base64url').toString('utf8')); } catch { decoded = null; }
    const c = decoded as { o?: unknown; f?: unknown } | null;
    if (!c || !Number.isInteger(c.o) || (c.o as number) < 0 || c.f !== fingerprint) throw new BragiToolError('SCHEMA_INVALID', 'cursor does not belong to this query');
    offset = c.o as number;
  }

  const sqlWhere = where.join(' AND ');
  const rows = store.db.prepare(`SELECT d.doc_id, d.title, d.source_id, d.relative_path, d.dialect_profile, d.content_hash, d.byte_size, d.updated_ms,
      d.stage, d.slug, d.summary, ${PENDING} AS pending
    FROM ${from} WHERE ${sqlWhere} ORDER BY ${orderBy} LIMIT ? OFFSET ?`).all(...params, limit + 1, offset) as Array<{
    doc_id: string; title: string; source_id: string; relative_path: string; dialect_profile: DialectProfile; content_hash: string; byte_size: number;
    updated_ms: number; stage: string | null; slug: string; summary: string; pending: number }>;
  const total = (store.db.prepare(`SELECT count(*) AS n FROM ${from} WHERE ${sqlWhere}`).get(...params) as { n: number }).n;
  const page = rows.slice(0, limit);

  const aliases = new Map<string, Set<string>>();
  if (page.length) {
    const found = store.db.prepare(`SELECT doc_id, alias FROM state.doc_aliases WHERE alias LIKE 'slug:%' AND doc_id IN (${page.map(() => '?').join(', ')})`)
      .all(...page.map(r => r.doc_id)) as { doc_id: string; alias: string }[];
    for (const r of found) aliases.set(r.doc_id, (aliases.get(r.doc_id) ?? new Set()).add(r.alias.slice('slug:'.length)));
  }
  const items = page.map((r): ListDocsItem => {
    const slugs = new Set(aliases.get(r.doc_id) ?? []);
    if (r.slug) slugs.add(r.slug);
    return {
      doc_id: r.doc_id, title: r.title, source_id: r.source_id, relative_path: r.relative_path, dialect_profile: r.dialect_profile,
      content_hash: r.content_hash, byte_size: r.byte_size, updated_at: new Date(r.updated_ms).toISOString(), stage: r.stage,
      slug_aliases: [...slugs].sort(), pending_proposals: r.pending,
      ...(r.summary ? { snippet: [...r.summary].slice(0, 300).join('') } : {}),
    };
  });
  const next = rows.length > limit ? Buffer.from(JSON.stringify({ o: offset + limit, f: fingerprint })).toString('base64url') : null;
  return { items, next_cursor: next, total_estimate: total };
}

// read_doc_ast

export interface ReadDocAstQuery {
  doc_id?: string;
  slug?: string;
  include_text?: boolean;
  include_pending_proposals?: boolean;
  section_id?: string;
  view?: DocView;
}
export interface PendingTextPatch {
  proposal_id: string; author_agent: string; category: string; base_hash: string; section_id: string | null; node_id: string | null;
  utf16_start: number | null; utf16_end: number | null; expected_before: string; replacement: string; rationale: string; created_at: string;
}
export interface ReadDocAstResult {
  doc_id: string;
  base_hash: string;
  base_revision: string | null;
  view: DocView;
  encoding: { bom: boolean; eol: 'lf' | 'crlf' | 'mixed'; trailing_newlines: number };
  frontmatter: { present: boolean; status: 'ok' | 'readonly' | 'invalid'; raw: string; protected_keys: string[]; revision: string; values?: Record<string, unknown> };
  body_offset: { utf8: number; utf16: number };
  nodes: Array<Omit<DocAstNode, 'text'> & { text?: string }>;
  pending_proposals?: PendingTextPatch[];
}

export function pendingTextPatches(store: Store, docId: string): PendingTextPatch[] {
  return (store.db.prepare(`SELECT proposal_id, author_agent, category, base_hash, section_id, node_id, utf16_start, utf16_end, expected_before, replacement,
      rationale, created_at FROM state.proposals WHERE doc_id = ? AND kind = 'text_patch' AND status = 'pending' ORDER BY created_at, proposal_id`)
    .all(docId) as unknown as PendingTextPatch[]).map(r => ({ ...r }));
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

function frontmatterOf(doc: DocRecord, ast: ParsedDocumentAst): ReadDocAstResult['frontmatter'] {
  let meta: Record<string, unknown> = {};
  try { const parsed: unknown = JSON.parse(doc.frontmatter_json); if (isRecord(parsed)) meta = parsed; } catch { /* the index is a cache; fall back to defaults */ }
  const status = meta.status === 'readonly' || meta.status === 'invalid' ? meta.status : 'ok';
  const keys = Array.isArray(meta.protectedKeys) ? meta.protectedKeys.filter((k): k is string => typeof k === 'string') : [];
  return {
    present: ast.frontmatter.present, status, raw: ast.frontmatter.raw, protected_keys: keys,
    revision: sha256Hex(ast.frontmatter.raw).slice(0, 16), ...(isRecord(meta.values) ? { values: meta.values } : {}),
  };
}

export async function readDocAst(store: Store, reader: DocBytesReader, query: ReadDocAstQuery): Promise<ReadDocAstResult> {
  if ((query.doc_id === undefined) === (query.slug === undefined)) throw new BragiToolError('SCHEMA_INVALID', 'Give exactly one of doc_id or slug', { issues: [{ path: 'doc_id', message: 'exactly one of doc_id or slug' }] });
  const doc = findDocument(store, query);
  const version = await loadDocVersion(reader, doc, query.view ?? 'author_draft');
  const ast = parseDocumentAst(version.bytes, doc.dialect_profile);
  if (query.section_id !== undefined && !ast.sections.some(s => s.section_id === query.section_id)) {
    throw new BragiToolError('NOT_FOUND', `No section ${query.section_id} in this version; read the document again`);
  }
  const includeText = query.include_text ?? true;
  const nodes = ast.nodes.filter(n => query.section_id === undefined || n.section_id === query.section_id)
    .map(({ text, ...node }) => (includeText ? { ...node, text } : node));
  return {
    doc_id: doc.doc_id,
    base_hash: version.base_hash,
    base_revision: version.base_revision,
    view: version.view,
    encoding: { bom: ast.encoding.bom, eol: ast.encoding.eol, trailing_newlines: ast.encoding.trailingNewlines },
    frontmatter: frontmatterOf(doc, ast),
    body_offset: ast.body_offset,
    nodes,
    ...(query.include_pending_proposals ? { pending_proposals: pendingTextPatches(store, doc.doc_id) } : {}),
  };
}
