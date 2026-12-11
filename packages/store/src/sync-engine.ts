// The SyncEngine: the only writer of index.sqlite and the only subscriber to source changes. It compares the index with
// the sources (hashing only files whose mtime or size changed), applies OS deltas as they come, and indexes Bragi's own
// writes at once through refresh(). Source files are only ever read.
//
// Every write to the index runs on one serial queue, so a reconcile, a batch of deltas and a refresh never interleave.
// doc_id follows a file across moves (ADR-003): the path alias first when the index was rebuilt, otherwise a file that
// vanished in the same pass with the same external id, then the same content hash, then the same inode.
import type { DocumentChange, FileDelta, FileStat, ReconcileResult, SyncEngine } from './contracts.ts';
import { extractIndexedFields, type IndexedFields } from './extract.ts';
import { isCorruption, transaction } from './migrate.ts';
import { generateDocId, pathKeyFor, type CanonicalDocument, type DocId, type DocumentQueue, type Sha256Hex, type SourceId } from './model.ts';
import type { Store } from './open.ts';
import type { DatabaseSync } from './sqlite.ts';
import type { StatementSync } from 'node:sqlite';
import { SourceError, type ReadResult, type SourceAdapter } from './source-adapter.ts';

export interface SyncSource {
  adapter: SourceAdapter;
  /** e.g. pathToFileURL(root).href; stored in sources.source_uri. */
  source_uri: string;
  root_realpath?: string | null;
  scope?: unknown;
}

export interface SyncEngineOptions {
  store: Store;
  sources: SyncSource[];
  /** Subscribe to each adapter's watch_or_sync() on start(). Default true. */
  watch?: boolean;
  /** Documents written per transaction during a reconcile, so readers are never held for long. Default 500. */
  batchSize?: number;
  /** Files read at once. Default 16. */
  readConcurrency?: number;
  now?: () => Date;
  /** Errors from background work (watcher batches, the first reconcile). Default: ignored. */
  onError?: (error: unknown) => void;
}

/** The contract, plus close(): stop() under the name the rest of the store uses. */
export interface SyncEngineHandle extends SyncEngine { close(): Promise<void> }

export class SyncEngineClosedError extends Error {
  constructor() { super('The SyncEngine is stopped'); this.name = 'SyncEngineClosedError'; }
}

export const DEFAULT_SYNC_BATCH_SIZE = 500;
export const DEFAULT_READ_CONCURRENCY = 16;
const FTS_HASH_SIZE = 16 * 1024 * 1024;
/** Room between neighbouring name_rank values. */
const RANK_SPACING = 1 << 16;

interface Row {
  doc_id: DocId;
  relative_path: string;
  path_key: string;
  external_id: string | null;
  content_hash: string;
  byte_size: number;
  mtime_ns: bigint;
  inode_dev: bigint | null;
  inode_ino: bigint | null;
  deleted_at: string | null;
  folder: string;
  queue: DocumentQueue;
  title: string;
}

/** A file found at a path, with its stat when the listing or the delta carried one. */
interface Seen { rel: string; key: string; stat?: FileStat }
interface Read { rel: string; key: string; result: ReadResult; fields: IndexedFields }

type Op =
  | { kind: 'write'; row: Row | null; doc_id: DocId; read: Read; actor: DocumentChange['actor']; evict?: DocId }
  | { kind: 'stat'; row: Row; stat: FileStat }
  | { kind: 'delete'; row: Row };

interface Ctx { source: SyncSource; source_id: SourceId; caseInsensitive: boolean }

const ROW_COLUMNS = 'doc_id, relative_path, path_key, external_id, content_hash, byte_size, mtime_ns, inode_dev, inode_ino, deleted_at, folder, queue, title';

function toRow(r: Record<string, unknown>): Row {
  return {
    doc_id: r.doc_id as DocId, relative_path: r.relative_path as string, path_key: r.path_key as string, external_id: r.external_id as string | null,
    content_hash: r.content_hash as string, byte_size: Number(r.byte_size), mtime_ns: BigInt(r.mtime_ns as bigint),
    inode_dev: r.inode_dev === null ? null : BigInt(r.inode_dev as bigint), inode_ino: r.inode_ino === null ? null : BigInt(r.inode_ino as bigint),
    deleted_at: r.deleted_at as string | null, folder: r.folder as string, queue: r.queue as DocumentQueue, title: r.title as string,
  };
}

/** Runs `work` over `items` with at most `limit` running at once, keeping the order of the results. */
async function mapLimit<T, R>(items: T[], limit: number, work: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const lane = async () => { while (next < items.length) { const i = next++; out[i] = await work(items[i]); } };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, lane));
  return out;
}

export function createSyncEngine(options: SyncEngineOptions): SyncEngineHandle {
  const { store } = options;
  const batchSize = options.batchSize ?? DEFAULT_SYNC_BATCH_SIZE;
  if (!Number.isInteger(batchSize) || batchSize < 1) throw new RangeError('batchSize must be a positive integer');
  const readConcurrency = options.readConcurrency ?? DEFAULT_READ_CONCURRENCY;
  const now = options.now ?? (() => new Date());
  const onError = options.onError ?? (() => {});
  const collator = new Intl.Collator('ja', { numeric: true });
  const ctxs = new Map<SourceId, Ctx>();
  for (const source of options.sources) {
    const source_id = source.adapter.source_id;
    if (ctxs.has(source_id)) throw new Error(`Two sources share ${source_id}`);
    ctxs.set(source_id, { source, source_id, caseInsensitive: source.adapter.capabilities.case_insensitive_paths });
  }

  const docListeners = new Set<(e: DocumentChange) => void>();
  const indexListeners = new Set<(e: { version: number; changed: DocId[] }) => void>();
  const emit = <E>(listeners: Set<(e: E) => void>, e: E) => { for (const l of [...listeners]) { try { l(e); } catch (error) { onError(error); } } };

  let starting: Promise<void> | null = null;
  let closed = false;
  let stopping: Promise<void> | null = null;
  let tail: Promise<unknown> = Promise.resolve();
  const unsubscribes: Array<() => Promise<void>> = [];
  // Deltas waiting for the queue, latest change per path; one drain task applies them all.
  const pendingDeltas = new Map<SourceId, Map<string, FileDelta>>();
  const overflowed = new Set<SourceId>();
  let drainQueued = false;

  let resolveReady!: (v: { documents: number; elapsedMs: number }) => void, rejectReady!: (e: unknown) => void;
  let resolveReconciled!: (v: ReconcileResult) => void, rejectReconciled!: (e: unknown) => void;
  const ready = new Promise<{ documents: number; elapsedMs: number }>((res, rej) => { resolveReady = res; rejectReady = rej; });
  const reconciled = new Promise<ReconcileResult>((res, rej) => { resolveReconciled = res; rejectReconciled = rej; });
  // Nobody may be waiting on these; a rejection must not surface as unhandled.
  ready.catch(() => {});
  reconciled.catch(() => {});

  const alive = () => { if (closed) throw new SyncEngineClosedError(); };

  /** Runs index work one task at a time. */
  function enqueue<T>(work: () => Promise<T>): Promise<T> {
    const run = tail.then(() => { alive(); return work(); });
    tail = run.catch(() => {});
    return run;
  }

  // Statements are prepared once per connection (rebuildIndex() may replace it). Integers read back as BigInt: mtime_ns
  // and FTS5's own rowids pass 2^53, and node:sqlite throws rather than round them.
  let cache = new Map<string, StatementSync>();
  let cachedDb: DatabaseSync | null = null;
  const sql = (text: string) => {
    const db = store.db;
    if (db !== cachedDb) { cache = new Map(); cachedDb = db; }
    let s = cache.get(text);
    if (!s) { s = db.prepare(text); s.setReadBigInts(true); cache.set(text, s); }
    return s;
  };

  function loadRows(ctx: Ctx, keys: string[] | null): Map<string, Row> {
    const rows = new Map<string, Row>();
    if (keys === null) {
      for (const r of sql(`SELECT ${ROW_COLUMNS} FROM documents WHERE source_id = ?`).all(ctx.source_id)) { const row = toRow(r); rows.set(row.path_key, row); }
      return rows;
    }
    const one = sql(`SELECT ${ROW_COLUMNS} FROM documents WHERE source_id = ? AND path_key = ?`);
    for (const key of new Set(keys)) { const r = one.get(ctx.source_id, key); if (r) rows.set(key, toRow(r)); }
    return rows;
  }

  async function readOne(ctx: Ctx, seen: Seen): Promise<Read | 'missing' | 'unreadable'> {
    let result: ReadResult;
    try { result = await ctx.source.adapter.read(seen.rel); }
    catch (error) {
      if (error instanceof SourceError && error.code === 'NOT_FOUND') return 'missing';
      // Too large, a symlink, unreadable: the index keeps whatever it had for this path.
      if (error instanceof SourceError) return 'unreadable';
      throw error;
    }
    return { rel: seen.rel, key: seen.key, result, fields: extractIndexedFields(result.bytes, seen.rel, ctx.source.adapter.capabilities.dialect, result.encoding) };
  }

  const adjustCount = (source_id: SourceId, folder: string, queue: string, by: number) => {
    if (by > 0) sql('INSERT INTO folder_counts (source_id, folder, queue, n) VALUES (?, ?, ?, ?) ON CONFLICT DO UPDATE SET n = n + excluded.n').run(source_id, folder, queue, by);
    else {
      sql('UPDATE folder_counts SET n = max(n + ?, 0) WHERE source_id = ? AND folder = ? AND queue = ?').run(by, source_id, folder, queue);
      sql('DELETE FROM folder_counts WHERE source_id = ? AND folder = ? AND queue = ? AND n = 0').run(source_id, folder, queue);
    }
  };

  function dropFts(doc_id: DocId) {
    const map = sql('SELECT fts_rowid FROM documents_rowmap WHERE doc_id = ?').get(doc_id) as { fts_rowid: number } | undefined;
    if (!map) return;
    sql('DELETE FROM documents_fts WHERE rowid = ?').run(map.fts_rowid);
    sql('DELETE FROM documents_rowmap WHERE doc_id = ?').run(doc_id);
  }

  function putFts(doc_id: DocId, f: IndexedFields, known: boolean) {
    if (known) dropFts(doc_id);
    const { fts_rowid } = sql('INSERT INTO documents_rowmap (doc_id) VALUES (?) RETURNING fts_rowid').get(doc_id) as { fts_rowid: number };
    sql('INSERT INTO documents_fts (rowid, title, headings, body) VALUES (?, ?, ?, ?)').run(fts_rowid, f.title, f.headings, f.body);
  }

  /** Applies one op inside the caller's transaction. Returns whether the list changed. */
  function apply(ctx: Ctx, op: Op, stamp: string): boolean {
    const { source_id } = ctx;
    if (op.kind === 'stat') {
      // Same bytes, new stat (a touch, or our own write seen again): kept so the next pass skips it; nothing to show.
      sql('UPDATE documents SET mtime_ns = ?, byte_size = ?, inode_dev = ?, inode_ino = ? WHERE doc_id = ?')
        .run(op.stat.mtime_ns, op.stat.size, op.stat.dev, op.stat.ino, op.row.doc_id);
      return false;
    }
    if (op.kind === 'delete') {
      sql('UPDATE documents SET deleted_at = ?, indexed_at = ? WHERE doc_id = ?').run(stamp, stamp, op.row.doc_id);
      dropFts(op.row.doc_id);
      adjustCount(source_id, op.row.folder, op.row.queue, -1);
      return true;
    }
    const { row, doc_id, read } = op;
    // The deleted document that held this path gives it up (UNIQUE path_key); its FTS row went when it was deleted.
    if (op.evict) sql('DELETE FROM documents WHERE doc_id = ? AND deleted_at IS NOT NULL').run(op.evict);
    const f = read.fields, st = read.result.stat, enc = read.result.encoding ?? f.encoding;
    const queue: DocumentQueue = row?.queue ?? 'author';
    const values = [
      read.rel, read.key, f.external_id, ctx.source.adapter.capabilities.dialect, f.title, read.result.content_hash, st.size, st.mtime_ns, st.dev, st.ino,
      enc.bom ? 1 : 0, enc.eol, enc.trailingNewlines, JSON.stringify(f.frontmatter), f.folder, Number(st.mtime_ns / 1_000_000n), stamp, f.file_name, f.slug,
      JSON.stringify(f.placeholders), f.word_count, f.summary, f.search_text,
    ] as const;
    if (row) {
      sql(`UPDATE documents SET relative_path = ?, path_key = ?, external_id = ?, dialect_profile = ?, title = ?, content_hash = ?, byte_size = ?,
          mtime_ns = ?, inode_dev = ?, inode_ino = ?, enc_bom = ?, enc_eol = ?, enc_trailing_nl = ?, frontmatter_json = ?, folder = ?, updated_ms = ?,
          indexed_at = ?, file_name = ?, slug = ?, placeholders_json = ?, word_count = ?, summary = ?, search_text = ?, deleted_at = NULL
        WHERE doc_id = ?`).run(...values, doc_id);
      if (!row.deleted_at) adjustCount(source_id, row.folder, row.queue, -1);
    } else {
      sql(`INSERT INTO documents (relative_path, path_key, external_id, dialect_profile, title, content_hash, byte_size, mtime_ns, inode_dev, inode_ino,
          enc_bom, enc_eol, enc_trailing_nl, frontmatter_json, folder, updated_ms, indexed_at, file_name, slug, placeholders_json, word_count, summary,
          search_text, doc_id, source_id, stage, waiting_on, queue)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'writing', 'author', ?)`).run(...values, doc_id, source_id, queue);
    }
    adjustCount(source_id, f.folder, queue, 1);
    // A document new to the index has no FTS row to drop.
    putFts(doc_id, f, row !== null);
    // A moved document no longer answers for its old path: a new file there later must not inherit its doc_id.
    if (row && row.path_key !== read.key) sql('DELETE FROM state.doc_aliases WHERE alias = ? AND doc_id = ?').run(`path:${source_id}:${row.path_key}`, doc_id);
    // So a rebuilt index gives this file the same doc_id again (state.sqlite outlives index.sqlite).
    sql(`INSERT INTO state.doc_aliases (alias, doc_id, origin, created_at) VALUES (?, ?, ?, ?)
      ON CONFLICT (alias) DO UPDATE SET doc_id = excluded.doc_id WHERE doc_aliases.doc_id <> excluded.doc_id`)
      .run(`path:${source_id}:${read.key}`, doc_id, row && row.path_key !== read.key ? 'rename' : 'auto', stamp);
    return true;
  }

  /**
   * name_rank, kept inside the same transaction as the rows it orders: each live document's place under
   * Intl.Collator('ja', { numeric: true }), ties broken by path. Ranks are spaced apart, so a new or retitled document
   * takes a number between its neighbours and only its own row is written; when two neighbours have no number left
   * between them, every rank is written again. Only the order of the numbers means anything.
   */
  function ranker(source_id: SourceId) {
    interface Ranked { doc_id: string; title: string; path: string; rank: number }
    const order = (a: Ranked, b: Ranked) => collator.compare(a.title, b.title) || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
    let list: Ranked[] | null = null;
    const byId = new Map<string, Ranked>();
    const set = () => sql('UPDATE documents SET name_rank = ? WHERE doc_id = ?');
    const at = (e: Ranked) => { let lo = 0, hi = list!.length; while (lo < hi) { const mid = (lo + hi) >> 1; if (order(list![mid], e) < 0) lo = mid + 1; else hi = mid; } return lo; };
    const renumber = () => { list!.forEach((r, i) => { const want = (i + 1) * RANK_SPACING; if (r.rank !== want) { r.rank = want; set().run(want, r.doc_id); } }); };
    return {
      /** Reads the live order once; an order the numbers do not follow (an index from before, or damage) is renumbered. Returns whether it wrote. */
      load(): boolean {
        if (list) return false;
        list = (sql('SELECT doc_id, title, relative_path, name_rank FROM documents WHERE source_id = ? AND deleted_at IS NULL').all(source_id) as Array<Record<string, unknown>>)
          .map(r => ({ doc_id: r.doc_id as string, title: r.title as string, path: r.relative_path as string, rank: Number(r.name_rank) }));
        list.sort(order);
        for (const r of list) byId.set(r.doc_id, r);
        if (list.every((r, i) => i === 0 || list![i - 1].rank < r.rank)) return false;
        renumber();
        return true;
      },
      remove(doc_id: string) {
        const e = byId.get(doc_id);
        if (!list || !e) return;
        list.splice(at(e), 1);
        byId.delete(doc_id);
      },
      place(doc_id: string, title: string, path: string) {
        this.remove(doc_id);
        const e: Ranked = { doc_id, title, path, rank: 0 };
        const i = at(e);
        const prev = list![i - 1]?.rank, next = list![i]?.rank;
        list!.splice(i, 0, e);
        byId.set(doc_id, e);
        if (prev !== undefined && next !== undefined && next - prev < 2) { renumber(); return; }
        e.rank = prev === undefined ? (next === undefined ? RANK_SPACING : next - RANK_SPACING) : next === undefined ? prev + RANK_SPACING : Math.floor((prev + next) / 2);
        set().run(e.rank, doc_id);
      },
    };
  }

  /** folder_counts for one source, recounted from documents. */
  function recount(source_id: SourceId): boolean {
    const key = (rows: unknown[]) => JSON.stringify(rows, (_, v) => (typeof v === 'bigint' ? Number(v) : v));
    const want = sql('SELECT folder, queue, count(*) AS n FROM documents WHERE source_id = ? AND deleted_at IS NULL GROUP BY folder, queue ORDER BY folder, queue').all(source_id);
    const have = sql('SELECT folder, queue, n FROM folder_counts WHERE source_id = ? ORDER BY folder, queue').all(source_id);
    if (key(want) === key(have)) return false;
    sql('DELETE FROM folder_counts WHERE source_id = ?').run(source_id);
    sql(`INSERT INTO folder_counts (source_id, folder, queue, n)
      SELECT source_id, folder, queue, count(*) FROM documents WHERE source_id = ? AND deleted_at IS NULL GROUP BY folder, queue`).run(source_id);
    return true;
  }

  /**
   * Brings the index in line with what was seen. `present`: files found (with their stat when known). `absent`: paths
   * known to be gone; null means "everything of this source not in `present`" (a full listing).
   *
   * Files are read a batch ahead of the batch being written, so the disk and SQLite work at the same time. A new path is
   * written at once unless some document vanished in this pass (it may be that document moved); those wait for the end.
   */
  async function syncSeen(ctx: Ctx, present: Seen[], absent: string[] | null, opts: { full: boolean; bragi?: Map<string, Sha256Hex>; recount: boolean }) {
    // One entry per path_key (the last seen wins): on a case-insensitive source Foo.md and foo.md are one document.
    present = [...new Map(present.map(p => [p.key, p])).values()];
    const rows = loadRows(ctx, absent === null ? null : [...present.map(p => p.key), ...absent]);
    const toRead: Seen[] = [];
    const presentKeys = new Set<string>();
    for (const seen of present) {
      presentKeys.add(seen.key);
      const row = rows.get(seen.key);
      // Unchanged only if the spelling of the path is the same too: a case-only rename keeps the key and the stat.
      if (!opts.full && row && !row.deleted_at && row.relative_path === seen.rel && seen.stat
        && row.mtime_ns === seen.stat.mtime_ns && row.byte_size === seen.stat.size) continue;
      toRead.push(seen);
    }
    // Live documents whose file is not there: candidates for a move, deleted if nothing takes them.
    const pool = new Set<Row>();
    for (const row of rows.values()) if (!row.deleted_at && !presentKeys.has(row.path_key)) pool.add(row);
    const write = writer(ctx, opts.recount);
    const taken = new Set<DocId>();
    const deferred: Read[] = [];
    const actorOf = (read: Read) => (opts.bragi?.get(read.key) === read.result.content_hash ? 'bragi' : 'external');

    // ADR-003: a new path takes over a vanished document with the same external id, then the same bytes, then the same inode.
    const claim = (match: (r: Row) => boolean) => { for (const r of pool) if (match(r)) { pool.delete(r); return r; } return null; };
    const fresh = (read: Read): Op => {
      const { stat, content_hash } = read.result;
      const ext = read.fields.external_id;
      let moved = (ext ? claim(r => r.external_id === ext) : null) ?? claim(r => r.content_hash === content_hash)
        ?? claim(r => r.inode_ino !== null && r.inode_dev === stat.dev && r.inode_ino === stat.ino);
      let doc_id = moved?.doc_id;
      if (!doc_id) {
        // The path's own alias: the same file seen before this index was (re)built, or a document deleted earlier.
        const alias = sql('SELECT doc_id FROM state.doc_aliases WHERE alias = ?').get(`path:${ctx.source_id}:${read.key}`) as { doc_id: DocId } | undefined;
        if (alias && !taken.has(alias.doc_id)) {
          const existing = sql(`SELECT ${ROW_COLUMNS} FROM documents WHERE doc_id = ?`).get(alias.doc_id);
          if (!existing) doc_id = alias.doc_id;
          else {
            const r = toRow(existing);
            const vanished = [...pool].find(v => v.doc_id === r.doc_id);
            if (vanished) { pool.delete(vanished); moved = vanished; doc_id = r.doc_id; }
            else if (r.deleted_at) { moved = r; doc_id = r.doc_id; }
          }
        }
      }
      doc_id ??= generateDocId();
      taken.add(doc_id);
      const dead = rows.get(read.key);
      return { kind: 'write', row: moved ?? null, doc_id, read, actor: actorOf(read), evict: dead && dead.doc_id !== doc_id ? dead.doc_id : undefined };
    };

    let hashed = 0;
    const readBatch = (from: number) => {
      if (from >= toRead.length) return null;
      const p = mapLimit(toRead.slice(from, from + batchSize), readConcurrency, seen => readOne(ctx, seen));
      p.catch(() => {}); // awaited below; never left to surface as unhandled if this pass stops first
      return p;
    };
    let next = readBatch(0);
    try {
      for (let i = 0; next; i += batchSize) {
        const results = await next;
        alive();
        next = readBatch(i + batchSize);
        const ops: Op[] = [];
        results.forEach((r, j) => {
          const key = toRead[i + j].key;
          if (r === 'unreadable') return;
          if (r === 'missing') { const row = rows.get(key); if (row && !row.deleted_at) pool.add(row); return; }
          hashed++;
          const row = rows.get(key);
          // A path held only by a deleted document is new too: a live document moved here keeps its own doc_id.
          if (!row || row.deleted_at) { if (pool.size) deferred.push(r); else ops.push(fresh(r)); return; }
          // The same bytes: only the stat is kept, unless a full pass rewrites the derived fields (reporting no document change).
          if (!row.deleted_at && row.content_hash === r.result.content_hash && row.relative_path === r.rel && !opts.full) {
            if (row.mtime_ns !== r.result.stat.mtime_ns || row.byte_size !== r.result.stat.size) ops.push({ kind: 'stat', row, stat: r.result.stat });
            return;
          }
          taken.add(row.doc_id);
          ops.push({ kind: 'write', row, doc_id: row.doc_id, read: r, actor: actorOf(r) });
        });
        write(ops, false);
      }
    } catch (error) {
      // The batch read ahead is still running: let it finish, so no read outlives this pass (or a rebuild or stop after it).
      await next?.catch(() => {});
      throw error;
    }
    const ops = deferred.map(fresh);
    for (const row of pool) ops.push({ kind: 'delete', row });
    write(ops, true);
    return { hashed };
  }

  /**
   * Writes ops in transactions of `batchSize`. Each transaction places the names it changed in name_rank (and the final
   * one of a full listing checks the order and recounts the folders) before it bumps index_version, so a listener of
   * onIndexChanged never sees a row that is not yet in its place.
   */
  function writer(ctx: Ctx, recountAll: boolean) {
    const stamp = now().toISOString();
    const ranks = ranker(ctx.source_id);
    const reorders = (op: Op) => op.kind === 'delete'
      || (op.kind === 'write' && (!op.row || op.row.deleted_at !== null || op.row.title !== op.read.fields.title || op.row.relative_path !== op.read.rel));
    return (ops: Op[], final: boolean) => {
      for (let i = 0; i < ops.length || (i === 0 && final); i += batchSize) {
        alive();
        const chunk = ops.slice(i, i + batchSize);
        const last = final && i + batchSize >= ops.length;
        const changed: DocId[] = [];
        let moved = false;
        let version = 0;
        transaction(store.db, () => {
          // Read before this chunk's rows change, so the order loaded is the one the numbers were given for.
          if ((last && recountAll) || chunk.some(reorders)) moved = ranks.load();
          for (const op of chunk) {
            if (!apply(ctx, op, stamp)) continue;
            if (op.kind === 'delete') { changed.push(op.row.doc_id); ranks.remove(op.row.doc_id); continue; }
            if (op.kind !== 'write') continue;
            changed.push(op.doc_id);
            if (reorders(op)) ranks.place(op.doc_id, op.read.fields.title, op.read.rel);
          }
          if (last && recountAll && recount(ctx.source_id)) moved = true;
          if (changed.length || moved) version = store.bumpIndexVersion();
        });
        if (!changed.length && !moved) continue;
        emit(indexListeners, { version, changed });
        for (const op of chunk) {
          if (op.kind === 'delete') emit(docListeners, { doc_id: op.row.doc_id, before_hash: op.row.content_hash, after_hash: null, actor: 'external' });
          else if (op.kind === 'write') {
            const before = op.row && !op.row.deleted_at ? op.row.content_hash : null;
            if (before !== op.read.result.content_hash) emit(docListeners, { doc_id: op.doc_id, before_hash: before, after_hash: op.read.result.content_hash, actor: op.actor });
          }
        }
      }
    };
  }

  async function listAll(ctx: Ctx): Promise<Seen[]> {
    const seen: Seen[] = [];
    let cursor: string | null = null;
    do {
      alive();
      const page = await ctx.source.adapter.list(cursor, undefined, { stat: true });
      for (const item of page.items) {
        const rel = item.relative_path.normalize('NFC');
        seen.push({ rel, key: pathKeyFor(rel, { caseInsensitive: ctx.caseInsensitive }), stat: item.stat });
      }
      cursor = page.cursor;
    } while (cursor);
    return seen;
  }

  async function reconcileNow(full: boolean): Promise<ReconcileResult> {
    const started = performance.now();
    let scanned = 0, hashed = 0;
    for (const ctx of ctxs.values()) {
      const seen = await listAll(ctx);
      scanned += seen.length;
      hashed += (await syncSeen(ctx, seen, null, { full, recount: true })).hashed;
    }
    return { scanned, hashed, elapsedMs: performance.now() - started };
  }

  /** Runs `work`; when the index file turns out to be damaged, rebuilds it empty and compares everything again. */
  async function guarded<T>(work: () => Promise<T>, afterRebuild: (rebuilt: ReconcileResult) => T | Promise<T> = work): Promise<T> {
    try { return await work(); }
    catch (error) {
      if (!isCorruption(error) || closed) throw error;
      store.rebuildIndex();
      registerSources();
      return afterRebuild(await reconcileNow(true));
    }
  }

  async function drain() {
    drainQueued = false;
    for (const [source_id, deltas] of [...pendingDeltas]) {
      pendingDeltas.delete(source_id);
      const ctx = ctxs.get(source_id);
      if (!ctx) continue;
      const present: Seen[] = [];
      const absent: string[] = [];
      for (const d of deltas.values()) {
        const key = pathKeyFor(d.relative_path, { caseInsensitive: ctx.caseInsensitive });
        if (d.change === 'removed') absent.push(key);
        else present.push({ rel: d.relative_path.normalize('NFC'), key, stat: d.stat });
      }
      await syncSeen(ctx, present, absent, { full: false, recount: false });
    }
    // The OS dropped events for these sources: only a full listing can say what changed.
    for (const source_id of [...overflowed]) {
      overflowed.delete(source_id);
      const ctx = ctxs.get(source_id);
      if (ctx) await syncSeen(ctx, await listAll(ctx), null, { full: false, recount: true });
    }
  }

  function onDeltas(source_id: SourceId, deltas: FileDelta[]) {
    const ctx = ctxs.get(source_id);
    if (closed || !ctx) return;
    for (const d of deltas) {
      if (d.change === 'overflow') { overflowed.add(source_id); pendingDeltas.delete(source_id); continue; }
      if (overflowed.has(source_id)) continue;
      const map = pendingDeltas.get(source_id) ?? new Map<string, FileDelta>();
      pendingDeltas.set(source_id, map);
      // Keyed as the index keys paths, so two spellings of one file on a case-insensitive source are one change.
      const keyOf = (rel: string) => pathKeyFor(rel, { caseInsensitive: ctx.caseInsensitive });
      if (d.change === 'renamed' && d.previous_path) map.set(keyOf(d.previous_path), { source_id, relative_path: d.previous_path, change: 'removed' });
      map.set(keyOf(d.relative_path), d);
    }
    if (drainQueued) return;
    drainQueued = true;
    enqueue(() => guarded(drain)).catch(error => { if (!(error instanceof SyncEngineClosedError)) onError(error); });
  }

  function registerSources() {
    const stamp = now().toISOString();
    transaction(store.db, () => {
      // FTS5 buffers this much of a transaction's terms in memory before writing a segment (default 1 MB): fewer, larger
      // segments make a first index of thousands of files about a third faster and leave less to merge.
      sql(`INSERT INTO documents_fts (documents_fts, rank) VALUES ('hashsize', ${FTS_HASH_SIZE})`).run();
      for (const { source, source_id } of ctxs.values()) {
        const a = source.adapter;
        sql(`INSERT INTO sources (source_id, kind, source_uri, root_realpath, dialect_profile, scope_json, capabilities_json, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT (source_id) DO UPDATE SET root_realpath = excluded.root_realpath, dialect_profile = excluded.dialect_profile,
            scope_json = excluded.scope_json, capabilities_json = excluded.capabilities_json, updated_at = excluded.updated_at`)
          .run(source_id, a.kind, source.source_uri, source.root_realpath ?? null, a.capabilities.dialect, JSON.stringify(source.scope ?? null),
            JSON.stringify(a.capabilities), stamp, stamp);
      }
    });
  }

  function canonical(ctx: Ctx, doc_id: DocId): CanonicalDocument {
    const r = sql(`SELECT d.*, s.source_uri FROM documents d JOIN sources s USING (source_id) WHERE d.doc_id = ?`).get(doc_id) as Record<string, unknown>;
    const aliases = (sql(`SELECT alias FROM state.doc_aliases WHERE doc_id = ? AND alias LIKE 'slug:%'`).all(doc_id) as { alias: string }[]).map(a => a.alias.slice(5));
    return {
      doc_id, source_id: ctx.source_id, source_uri: r.source_uri as string, relative_path: r.relative_path as string,
      dialect_profile: r.dialect_profile as CanonicalDocument['dialect_profile'], content_hash: r.content_hash as string, byte_size: Number(r.byte_size),
      mtime_ns: BigInt(r.mtime_ns as bigint), inode: r.inode_dev === null || r.inode_ino === null ? null : { dev: BigInt(r.inode_dev as bigint), ino: BigInt(r.inode_ino as bigint) },
      encoding: { charset: 'utf-8', bom: Number(r.enc_bom) === 1, eol: r.enc_eol as 'lf' | 'crlf' | 'mixed', trailingNewlines: Number(r.enc_trailing_nl) },
      frontmatter_meta: JSON.parse(r.frontmatter_json as string), title: r.title as string,
      slug_aliases: [...new Set([r.slug as string, ...aliases])].filter(Boolean).sort(), indexed_at: r.indexed_at as string, deleted_at: r.deleted_at as string | null,
    };
  }

  /** start()'s one run: register the sources, open the watchers, then queue the first reconcile. */
  async function begin() {
    const t0 = performance.now();
    try {
      registerSources();
      const documents = Number((sql('SELECT count(*) AS n FROM documents WHERE deleted_at IS NULL').get() as { n: bigint }).n);
      if (options.watch ?? true) {
        for (const ctx of ctxs.values()) {
          if (!ctx.source.adapter.capabilities.supports_watch) continue;
          unsubscribes.push(await ctx.source.adapter.watch_or_sync(deltas => onDeltas(ctx.source_id, deltas)));
          if (closed) throw new SyncEngineClosedError();
        }
      }
      resolveReady({ documents, elapsedMs: performance.now() - t0 });
    } catch (error) {
      // No watcher outlives a start that failed or was stopped part way.
      await Promise.allSettled(unsubscribes.splice(0).map(off => off()));
      rejectReady(error);
      rejectReconciled(error);
      throw error;
    }
    // The lists answer from the index meanwhile; the first comparison with the sources runs behind them.
    enqueue(() => guarded(() => reconcileNow(false), rebuilt => rebuilt)).then(resolveReconciled, error => {
      rejectReconciled(error);
      if (!(error instanceof SyncEngineClosedError)) onError(error);
    });
  }

  const engine: SyncEngineHandle = {
    ready,
    reconciled,
    async start() {
      alive();
      starting ??= begin();
      return starting;
    },
    stop() {
      // Every caller, first or later, waits for the same shutdown: start() settled, watchers closed and the running step finished.
      stopping ??= (async () => {
        closed = true;
        pendingDeltas.clear();
        overflowed.clear();
        await starting?.catch(() => {});
        await Promise.allSettled(unsubscribes.splice(0).map(off => off()));
        // A task already running stops at its next check; wait for it so nothing writes after stop() returns.
        await tail;
        rejectReady(new SyncEngineClosedError());
        rejectReconciled(new SyncEngineClosedError());
      })();
      return stopping;
    },
    close() { return engine.stop(); },
    refresh({ source_id, relative_path, expected_hash }) {
      const ctx = ctxs.get(source_id);
      if (!ctx) return Promise.reject(new SourceError('NOT_FOUND', `Unknown source ${source_id}`, { source_id }));
      return enqueue(() => guarded(async () => {
        const rel = relative_path.normalize('NFC');
        const key = pathKeyFor(rel, { caseInsensitive: ctx.caseInsensitive });
        // No stat given, so the file is read now; the OS event for the same write then finds mtime and size unchanged.
        await syncSeen(ctx, [{ rel, key }], [], { full: false, bragi: new Map([[key, expected_hash]]), recount: false });
        const row = loadRows(ctx, [key]).get(key);
        if (!row || row.deleted_at) throw new SourceError('NOT_FOUND', `${rel} does not exist`, { relative_path: rel });
        return canonical(ctx, row.doc_id);
      }));
    },
    reconcile(opts) {
      // After a rebuild the full comparison just run is the answer; running it again would only repeat it.
      return enqueue(() => guarded(() => reconcileNow(Boolean(opts?.full)), rebuilt => rebuilt));
    },
    version: () => store.getIndexVersion(),
    onDocumentChanged(listener) { docListeners.add(listener); return () => { docListeners.delete(listener); }; },
    onIndexChanged(listener) { indexListeners.add(listener); return () => { indexListeners.delete(listener); }; },
  };

  return engine;
}
