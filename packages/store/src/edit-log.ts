// state.user_edit_events: what the author (or an outside app) changed, block by block. Written after the durable file
// write succeeded; on startup a missing last record is rebuilt from the file itself.
import { generateUlid, sha256Hex, type DocId, type Sha256Hex } from './model.ts';
import type { Store } from './open.ts';

export type UserEditKind = 'save' | 'finish' | 'frontmatter' | 'accept_patch' | 'reject_patch' | 'external_change' | 'fork';
export type UserEditActor = 'author' | 'external';
export interface BlockEditPair { id: string; before: string; after: string }

export interface UserEditInput {
  doc_id: DocId | string;
  run_ref: string;
  kind: UserEditKind;
  before_hash: Sha256Hex;
  after_hash: Sha256Hex;
  pairs: BlockEditPair[];
  actor: UserEditActor;
  /** The durable file the edit lives in (e.g. the run's nat-final.md). */
  durable_ref: string;
  proposal_id?: string | null;
  /** Default: now. */
  occurred_at?: string;
}

export interface UserEditEvent {
  seq: number;
  event_id: string;
  cursor: string;
  doc_id: string;
  run_ref: string;
  kind: UserEditKind;
  actor: UserEditActor;
  before_hash: Sha256Hex;
  after_hash: Sha256Hex;
  occurred_at: string;
  proposal_id: string | null;
  durable_ref: string;
  pairs: BlockEditPair[];
}

export interface UserEditQuery {
  doc_id?: string;
  /** A previous `next_cursor` or event `cursor` (`ue:<seq>`); only later events are returned. */
  cursor?: string;
  /** Events after the latest one that produced this hash. Needs `doc_id`. */
  since_hash?: Sha256Hex;
  /** Convenience only: occurred_at is wall-clock time. Use `cursor` to follow the log exactly. */
  since_time?: string;
  kinds?: UserEditKind[];
  /** Include edits made outside Bragi. Default false. */
  include_external?: boolean;
  /** 1–200, default 50. */
  limit?: number;
}

const ACTORS: readonly UserEditActor[] = ['author', 'external'];
export const DEFAULT_USER_EDIT_LIMIT = 50;
export const MAX_USER_EDIT_LIMIT = 200;

const blocksOf = (text: string) => text.replace(/\r\n?/g, '\n').split(/\n{2,}/).map(b => b.trim()).filter(Boolean);

/** Changed blocks (blank-line separated) between two texts, in order; adjacent changed blocks form one pair. Same as editPairs() in @wle/core. */
export function computeBlockEditPairs(beforeText: string, afterText: string): BlockEditPair[] {
  const a = blocksOf(beforeText), b = blocksOf(afterText);
  const lcs: number[][] = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0));
  for (let i = a.length - 1; i >= 0; i--) for (let j = b.length - 1; j >= 0; j--)
    lcs[i][j] = a[i] === b[j] ? lcs[i + 1][j + 1] + 1 : Math.max(lcs[i + 1][j], lcs[i][j + 1]);
  const pairs: BlockEditPair[] = [];
  let del: string[] = [], ins: string[] = [];
  const flush = () => {
    if (del.length || ins.length) pairs.push({ id: `E${String(pairs.length).padStart(2, '0')}`, before: del.join('\n\n'), after: ins.join('\n\n') });
    del = []; ins = [];
  };
  for (let i = 0, j = 0; i < a.length || j < b.length;) {
    if (i < a.length && j < b.length && a[i] === b[j]) { flush(); i++; j++; }
    else if (j < b.length && (i >= a.length || lcs[i][j + 1] >= lcs[i + 1][j])) ins.push(b[j++]);
    else del.push(a[i++]);
  }
  flush();
  return pairs;
}

export function recordUserEdit(store: Store, input: UserEditInput): { seq: number; event_id: string; cursor: string } {
  if (!ACTORS.includes(input.actor)) throw new Error(`actor must be one of ${ACTORS.join(', ')}`);
  const event_id = generateUlid('ue_');
  const row = store.db.prepare(`INSERT INTO state.user_edit_events
      (event_id, doc_id, run_ref, kind, before_hash, after_hash, pairs_json, pairs_count, proposal_id, actor, occurred_at, durable_ref)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING seq`).get(
    event_id, input.doc_id, input.run_ref, input.kind, input.before_hash, input.after_hash, JSON.stringify(input.pairs), input.pairs.length,
    input.proposal_id ?? null, input.actor, input.occurred_at ?? new Date().toISOString(), input.durable_ref) as { seq: number };
  return { seq: row.seq, event_id, cursor: `ue:${row.seq}` };
}

interface EventRow { seq: number; event_id: string; doc_id: string; run_ref: string; kind: UserEditKind; actor: UserEditActor; before_hash: string;
  after_hash: string; occurred_at: string; proposal_id: string | null; durable_ref: string; pairs_json: string }

const toEvent = (r: EventRow): UserEditEvent => ({
  seq: r.seq, event_id: r.event_id, cursor: `ue:${r.seq}`, doc_id: r.doc_id, run_ref: r.run_ref, kind: r.kind, actor: r.actor,
  before_hash: r.before_hash, after_hash: r.after_hash, occurred_at: r.occurred_at, proposal_id: r.proposal_id, durable_ref: r.durable_ref,
  pairs: JSON.parse(r.pairs_json) as BlockEditPair[],
});

export function getUserEditsSince(store: Store, query: UserEditQuery): { events: UserEditEvent[]; next_cursor: string | null } {
  const limit = query.limit ?? DEFAULT_USER_EDIT_LIMIT;
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_USER_EDIT_LIMIT) throw new RangeError(`limit must be an integer from 1 to ${MAX_USER_EDIT_LIMIT}`);
  const where: string[] = [];
  const params: Array<string | number> = [];
  if (query.doc_id !== undefined) { where.push('doc_id = ?'); params.push(query.doc_id); }
  if (query.cursor !== undefined) {
    const m = /^ue:(\d+)$/.exec(query.cursor);
    if (!m) throw new RangeError('cursor must look like ue:<seq>');
    where.push('seq > ?'); params.push(Number(m[1]));
  }
  if (query.since_hash !== undefined) {
    if (query.doc_id === undefined) throw new RangeError('since_hash needs doc_id');
    const from = store.db.prepare('SELECT max(seq) AS seq FROM state.user_edit_events WHERE doc_id = ? AND after_hash = ?').get(query.doc_id, query.since_hash) as { seq: number | null };
    if (from.seq === null) throw new RangeError('since_hash is not a version this document was saved as');
    where.push('seq > ?'); params.push(from.seq);
  }
  if (query.since_time !== undefined) { where.push('occurred_at > ?'); params.push(query.since_time); }
  if (query.kinds?.length) { where.push(`kind IN (${query.kinds.map(() => '?').join(', ')})`); params.push(...query.kinds); }
  if (!query.include_external) where.push(`actor = 'author'`);
  const rows = store.db.prepare(`SELECT seq, event_id, doc_id, run_ref, kind, actor, before_hash, after_hash, occurred_at, proposal_id, durable_ref, pairs_json
    FROM state.user_edit_events ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY seq LIMIT ?`).all(...params, limit + 1) as unknown as EventRow[];
  const events = rows.slice(0, limit).map(toEvent);
  return { events, next_cursor: rows.length > limit ? events[events.length - 1].cursor : null };
}

export interface ReconcileEditLogInput {
  doc_id: string;
  run_ref: string;
  durable_ref: string;
  /** The durable file as it is now. */
  currentText: string;
  currentHash: Sha256Hex;
  /** The text the last recorded event ended at (or the run's source when nothing is recorded yet). */
  previousText: string;
}

/**
 * Adds the one `save` a crash dropped: when the newest event of this run does not end at the file's current hash, records
 * the difference. Does nothing when they already agree, so it can run on every start.
 */
export function reconcileEditLogOnStartup(store: Store, input: ReconcileEditLogInput): { seq: number; event_id: string; cursor: string } | null {
  const latest = store.db.prepare('SELECT after_hash FROM state.user_edit_events WHERE doc_id = ? AND run_ref = ? ORDER BY seq DESC LIMIT 1')
    .get(input.doc_id, input.run_ref) as { after_hash: string } | undefined;
  const before_hash = latest?.after_hash ?? sha256Hex(input.previousText);
  if (before_hash === input.currentHash) return null;
  return recordUserEdit(store, {
    doc_id: input.doc_id, run_ref: input.run_ref, kind: 'save', before_hash, after_hash: input.currentHash,
    pairs: computeBlockEditPairs(input.previousText, input.currentText), actor: 'author', durable_ref: input.durable_ref,
  });
}
