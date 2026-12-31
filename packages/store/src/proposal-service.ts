// propose_patch and propose_decision_v2: the only things an agent can add. A text patch is a row in state.proposals that
// waits for the author; a decision candidate is a P-*.md written by the caller's legacy proposeDecision. Neither touches
// the manuscript or the ledger.
import path from 'node:path';
import { containsForbiddenMarkupChange, parseDocumentAst, utf8OffsetOf } from './ast.ts';
import { isBlockProtected, validateWriteForDialect } from './dialect.ts';
import { findDocument, loadDocVersion, type DocBytesReader, type DocRecord, type DocVersion } from './doc-service.ts';
import { encodeUtf8, inspectEncoding, verifyEncodingPreserved } from './encoding.ts';
import { BragiToolError } from './errors.ts';
import { transaction } from './migrate.ts';
import { generateUlid, sha256Hex } from './model.ts';
import type { Store } from './open.ts';
import { SourceError } from './source-adapter.ts';

export const PATCH_CATEGORIES = ['auto', 'decision', 'style', 'fact', 'structure'] as const;
export interface ProposePatchInput { doc_id: string; base_hash: string; node_id?: string; section_id?: string; range?: { utf8_start?: number; utf8_end?: number; utf16_start: number; utf16_end: number }; expected_before: string; replacement: string; rationale: string; author_agent: string; category: typeof PATCH_CATEGORIES[number]; finding_ref?: string; review_result_id?: string; idempotency_key: string }
export interface PatchAnchor { section_id: string; section_sha: string; node_id: string; utf8_start: number; utf8_end: number; utf16_start: number; utf16_end: number }
export type ProposalStatus = 'pending' | 'accepted' | 'rejected' | 'stale' | 'superseded';
export interface ProposePatchResult { proposal_id: string; status: ProposalStatus; created: boolean; anchor: PatchAnchor; superseded: string[] }
export interface ProposeOptions { limits?: Partial<typeof DEFAULT_PROPOSE_LIMITS>; now?: () => Date }
export const DEFAULT_PROPOSE_LIMITS = { maxPendingPerDoc: 200, maxPerAgentPerMinute: 60 };

/** JSON with sorted keys and no undefined members, so the same request always hashes the same. */
const stableJson = (value: unknown): string => Array.isArray(value) ? `[${value.map(stableJson).join(',')}]`
  : value && typeof value === 'object' ? `{${Object.entries(value).filter(([, v]) => v !== undefined).sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, v]) => `${JSON.stringify(k)}:${stableJson(v)}`).join(',')}}`
  : JSON.stringify(value);
export const requestHashOf = ({ idempotency_key: _, ...rest }: { idempotency_key: string }) => sha256Hex(stableJson(rest));

/** Step 8: the same key and request is the earlier answer; the same key with another request is a conflict. */
function replay(store: Store, input: ProposePatchInput, requestHash: string): ProposePatchResult | null {
  const row = store.db.prepare(`SELECT proposal_id, status, request_hash, section_id, section_sha, node_id, utf8_start, utf8_end, utf16_start, utf16_end
    FROM state.proposals WHERE author_agent = ? AND idempotency_key = ? AND kind = 'text_patch'`).get(input.author_agent, input.idempotency_key) as (PatchAnchor & { proposal_id: string; status: ProposalStatus; request_hash: string }) | undefined;
  if (!row) return null;
  if (row.request_hash !== requestHash) throw new BragiToolError('IDEMPOTENCY_CONFLICT', 'This idempotency_key was already used for a different request');
  const { proposal_id, status, request_hash: _, ...anchor } = row;
  return { proposal_id, status, created: false, anchor: { ...anchor }, superseded: [] };
}

const count = (store: Store, sql: string, ...params: string[]) => (store.db.prepare(sql).get(...params) as { n: number }).n;

/**
 * Queues a text patch after the protocol's nine acceptance checks, in order; a failure throws a BragiToolError and writes
 * nothing. A retry with the same key returns its earlier answer first, even if the document moved on since.
 */
export async function proposePatch(store: Store, reader: DocBytesReader, input: ProposePatchInput, opts: ProposeOptions = {}): Promise<ProposePatchResult> {
  const checked = await checkPatch(store, reader, input);
  if ('created' in checked) return checked;
  let result!: ProposePatchResult;
  transaction(store.db, () => { result = commitPatch(store, checked, opts); });
  return result;
}

export type CheckedPatch = Awaited<ReturnType<typeof checkPatch>>;

/** A document read once and parsed, for checking several patches against the same version. */
export interface LoadedDoc { doc: DocRecord; version: DocVersion; ast: ReturnType<typeof parseDocumentAst> }

/** Steps 1 and 2: a live document and the version the author has now. */
export async function loadForPatch(store: Store, reader: DocBytesReader, doc_id: string): Promise<LoadedDoc> {
  const doc = findDocument(store, { doc_id });
  const version = await loadDocVersion(reader, doc, 'author_draft');
  return { doc, version, ast: parseDocumentAst(version.bytes, doc.dialect_profile) };
}

/** Checks 1–7 (and an early 8). Returns the earlier answer of a retry, or what commitPatch needs. Writes nothing. */
export async function checkPatch(store: Store, reader: DocBytesReader, input: ProposePatchInput, loaded?: LoadedDoc) {
  if (input.expected_before === '') throw new BragiToolError('SCHEMA_INVALID', 'expected_before must not be empty', { issues: [{ path: 'expected_before', message: 'empty' }] });
  if (input.idempotency_key.startsWith('decision:')) throw new BragiToolError('SCHEMA_INVALID', 'idempotency_key must not start with "decision:"', { issues: [{ path: 'idempotency_key', message: 'reserved prefix' }] });
  const requestHash = requestHashOf(input);
  const earlier = replay(store, input, requestHash);
  if (earlier) return earlier;

  const { doc, version: { bytes, base_hash, base_revision }, ast } = loaded ?? await loadForPatch(store, reader, input.doc_id);
  if (input.base_hash !== base_hash) throw new BragiToolError('STALE_BASE_HASH', 'The document changed since it was read; read it again', { current_hash: base_hash });
  const { text } = ast;

  // 3. The quote occurs exactly once in the node, the section, or the whole file after the BOM.
  let from = ast.encoding.bom ? 1 : 0, to = text.length;
  for (const [id, found] of [[input.section_id, ast.sections.find(s => s.section_id === input.section_id)], [input.node_id, ast.nodes.find(n => n.node_id === input.node_id)?.range]] as const) {
    if (id === undefined) continue;
    if (!found) throw new BragiToolError('QUOTE_NOT_FOUND', `No ${id} in this version`);
    from = Math.max(from, found.utf16_start); to = Math.min(to, found.utf16_end);
  }
  const hits: number[] = [];
  // Step by one code unit, so overlapping occurrences ("。。" in "。。。") count as two.
  for (let i = text.indexOf(input.expected_before, from); i >= 0 && i + input.expected_before.length <= to; i = text.indexOf(input.expected_before, i + 1)) hits.push(i);
  if (hits.length === 0) throw new BragiToolError('QUOTE_NOT_FOUND', 'expected_before does not occur in the target');
  if (hits.length > 1) throw new BragiToolError('QUOTE_NOT_UNIQUE', `expected_before occurs ${hits.length} times; quote more or give section_id`);
  const utf16_start = hits[0], utf16_end = utf16_start + input.expected_before.length;
  const utf8_start = utf8OffsetOf(text, utf16_start), utf8_end = utf8_start + Buffer.byteLength(input.expected_before, 'utf8');

  // 4. A given range is exactly where the quote is, in UTF-16 and UTF-8.
  const r = input.range;
  if (r && (r.utf16_start !== utf16_start || r.utf16_end !== utf16_end || (r.utf8_start ?? utf8_start) !== utf8_start || (r.utf8_end ?? utf8_end) !== utf8_end)) {
    throw new BragiToolError('RANGE_MISMATCH', `The quote is at utf16 ${utf16_start}-${utf16_end}, utf8 ${utf8_start}-${utf8_end}`);
  }

  // 5. Not the frontmatter, no protected node.
  if (utf16_start < ast.body_offset.utf16) throw new BragiToolError('PROTECTED_NODE', 'The frontmatter cannot be changed by a patch');
  const touched = ast.nodes.filter(n => n.range.utf16_start < utf16_end && utf16_start < n.range.utf16_end);
  const locked = touched.find(n => !n.editable);
  if (locked) throw new BragiToolError('PROTECTED_NODE', `The quote touches a protected ${locked.type} (${locked.protected_reason ?? 'not editable'})`);

  // 6. The result keeps the dialect's rules and the file's encoding, and adds no protected construct.
  const after = Buffer.concat([bytes.subarray(0, utf8_start), encodeUtf8(input.replacement, false), bytes.subarray(utf8_end)]);
  try {
    validateWriteForDialect({ beforeBytes: bytes, afterBytes: after, profile: doc.dialect_profile, relativePath: doc.relative_path });
    verifyEncodingPreserved(inspectEncoding(bytes), after);
  } catch (error) {
    if (error instanceof SourceError && (error.code === 'DIALECT_VIOLATION' || error.code === 'ENCODING_CHANGED')) throw new BragiToolError(error.code, error.message);
    throw error;
  }
  const adds = isBlockProtected(input.replacement, doc.dialect_profile);
  if (adds) throw new BragiToolError('DIALECT_VIOLATION', `The replacement adds a protected construct (${adds})`);

  // 7. Prose stays prose.
  const markup = containsForbiddenMarkupChange(input.expected_before, input.replacement);
  if (markup) throw new BragiToolError('SCHEMA_INVALID', `The replacement turns text into markup (${markup})`, { issues: [{ path: 'replacement', message: `adds ${markup}` }] });

  const node = touched.filter(n => n.range.utf16_start <= utf16_start).at(-1) ?? touched[0];
  const section = ast.sections.reduce((found, s) => (s.utf16_start <= utf16_start ? s : found), ast.sections[0]);
  const anchor: PatchAnchor = { section_id: section.section_id, section_sha: section.section_sha, node_id: node?.node_id ?? '', utf8_start, utf8_end, utf16_start, utf16_end };
  return { input, requestHash, doc_id: doc.doc_id, base_hash, base_revision, anchor };
}

/** Steps 8 (again, under the write lock) and 9, then the insert and supersede. Call it inside a write transaction. */
export function commitPatch(store: Store, checked: Exclude<CheckedPatch, ProposePatchResult>, opts: ProposeOptions = {}): ProposePatchResult {
  const { input, requestHash, doc_id, base_hash, base_revision, anchor } = checked;
  const { utf8_start, utf8_end, utf16_start, utf16_end } = anchor;
  const limits = { ...DEFAULT_PROPOSE_LIMITS, ...opts.limits };
  const raced = replay(store, input, requestHash);
  if (raced) return raced;
  const pending = count(store, `SELECT count(*) AS n FROM state.proposals WHERE doc_id = ? AND kind = 'text_patch' AND status = 'pending'`, doc_id);
  if (pending >= limits.maxPendingPerDoc) throw new BragiToolError('RATE_LIMITED', `This document already has ${pending} pending proposals`);
  const at = opts.now?.() ?? new Date();
  const recent = count(store, 'SELECT count(*) AS n FROM state.proposals WHERE author_agent = ? AND created_at > ?', input.author_agent, new Date(at.getTime() - 60_000).toISOString());
  if (recent >= limits.maxPerAgentPerMinute) throw new BragiToolError('RATE_LIMITED', `${input.author_agent} made ${recent} proposals in the last minute`);

  const proposal_id = generateUlid('pt_'), stamp = at.toISOString();
  store.db.prepare(`INSERT INTO state.proposals (proposal_id, kind, canonical, doc_id, base_hash, base_revision, section_id, section_sha, node_id,
      utf8_start, utf8_end, utf16_start, utf16_end, expected_before, replacement, rationale, category, author_agent, review_result_id, finding_ref,
      idempotency_key, request_hash, status, created_at, updated_at)
    VALUES (?, 'text_patch', 'sqlite', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)`).run(
    proposal_id, doc_id, base_hash, base_revision, anchor.section_id, anchor.section_sha, anchor.node_id, utf8_start, utf8_end, utf16_start, utf16_end,
    input.expected_before, input.replacement, input.rationale, input.category, input.author_agent, input.review_result_id ?? null, input.finding_ref ?? null,
    input.idempotency_key, requestHash, stamp, stamp);
  // This replaces the same author's pending patch over the same text: an overlapping range in this version, or the
  // same quote in the same section of an older one. The same words elsewhere in this version are another patch.
  const superseded = store.db.prepare(`UPDATE state.proposals SET status = 'superseded', superseded_by = ?, updated_at = ?
    WHERE doc_id = ? AND author_agent = ? AND kind = 'text_patch' AND status = 'pending' AND proposal_id <> ?
      AND ((base_hash = ? AND utf16_start < ? AND ? < utf16_end) OR (base_hash <> ? AND expected_before = ? AND section_id = ?)) RETURNING proposal_id`)
    .all(proposal_id, stamp, doc_id, input.author_agent, proposal_id, base_hash, utf16_end, utf16_start, base_hash, input.expected_before, anchor.section_id) as { proposal_id: string }[];
  return { proposal_id, status: 'pending', created: true, anchor, superseded: superseded.map(s => s.proposal_id).sort() };
}

// propose_decision_v2

export interface DecisionEvidence { kind: 'proposal' | 'review_finding' | 'user_edit' | 'report_question'; ref: string }
export interface ProposeDecisionV2Input {
  slug: string; proposed_by: string; body: string; kind: string; source: string; scope: 'draft' | 'medium' | 'global';
  layer?: 'voice' | 'style' | 'audience'; evidence_status?: 'observed' | 'inferred'; evidence_source?: string; evidence_date?: string;
  register?: string | string[] | null;
  doc_id?: string; draft?: string; medium?: string; check?: { type: 'none' | 'regex'; pattern?: string; message?: string }; evidence?: DecisionEvidence[];
}
/** What @wle/core's proposeDecisionFor() takes and returns, as far as this service uses it. */
export type LegacyDecisionInput = Omit<ProposeDecisionV2Input, 'doc_id' | 'evidence' | 'check'> & { check?: { type: 'none' } | { type: 'regex'; pattern: string; message?: string } };
export type LegacyProposeDecision = (input: LegacyDecisionInput) => Promise<{ created: boolean; proposal: { meta: { id: string; status: string; scope: string }; file: string } }>;

function legacyError(error: unknown): BragiToolError {
  const message = error instanceof Error ? error.message : String(error);
  const issues = (error as { issues?: Array<{ path?: unknown[]; message?: string }> }).issues;
  if (Array.isArray(issues)) {
    return new BragiToolError('SCHEMA_INVALID', 'The candidate does not fit the ledger schema; nothing was written', { issues: issues.map(i => ({ path: (i.path ?? []).join('.'), message: String(i.message) })) });
  }
  if (/unknown draft/i.test(message)) return new BragiToolError('UNKNOWN_DOC', message);
  return new BragiToolError(typeof (error as { code?: unknown }).code === 'string' ? 'INTERNAL' : 'SCHEMA_INVALID', message);
}

/** Writes a P-*.md through the legacy writer, never the ledger. `evidence` is kept in state.proposals (P-*.md has no place for it). */
export async function proposeDecisionV2(store: Store, proposeLegacy: LegacyProposeDecision, input: ProposeDecisionV2Input) {
  if ((input.evidence?.length ?? 0) > 10) throw new BragiToolError('SCHEMA_INVALID', 'At most 10 evidence entries');
  let draft = input.draft;
  if (input.doc_id !== undefined) {
    const doc = findDocument(store, { doc_id: input.doc_id });
    const alias = store.db.prepare(`SELECT alias FROM state.doc_aliases WHERE doc_id = ? AND alias LIKE 'slug:%' ORDER BY created_at, alias LIMIT 1`).get(doc.doc_id) as { alias: string } | undefined;
    const slug = doc.slug || alias?.alias.slice('slug:'.length);
    if (!slug) throw new BragiToolError('UNKNOWN_DOC', `Document ${doc.doc_id} has no article slug`);
    if (draft !== undefined && draft !== slug) throw new BragiToolError('SCHEMA_INVALID', `draft "${draft}" is not the article of ${doc.doc_id}`, { issues: [{ path: 'draft', message: 'does not match doc_id' }] });
    if (input.scope === 'draft') draft = slug;
  }
  const { doc_id: _, evidence, check, ...rest } = input;
  let outcome: Awaited<ReturnType<LegacyProposeDecision>>;
  try {
    outcome = await proposeLegacy({ ...rest, draft, check: check && (check.type === 'regex' ? { type: 'regex', pattern: check.pattern ?? '', message: check.message } : { type: 'none' }) });
  } catch (error) { throw legacyError(error); }
  const { meta, file } = outcome.proposal;

  if (evidence?.length) transaction(store.db, () => {
    const stamp = new Date().toISOString();
    const row = store.db.prepare('SELECT evidence_json FROM state.proposals WHERE proposal_id = ?').get(meta.id) as { evidence_json: string } | undefined;
    const merged = new Map([...(row ? JSON.parse(row.evidence_json || '[]') as DecisionEvidence[] : []), ...evidence].map(e => [`${e.kind}\0${e.ref}`, { kind: e.kind, ref: e.ref }]));
    const json = JSON.stringify([...merged.values()]);
    if (row) { store.db.prepare('UPDATE state.proposals SET evidence_json = ?, updated_at = ? WHERE proposal_id = ?').run(json, stamp, meta.id); return; }
    const status = meta.status === 'adopted' ? 'accepted' : meta.status === 'rejected' ? 'rejected' : 'pending';
    store.db.prepare(`INSERT INTO state.proposals (proposal_id, kind, canonical, doc_id, rationale, category, author_agent, evidence_json, idempotency_key,
        request_hash, status, resolved_at, created_at, updated_at) VALUES (?, 'decision', 'file', ?, ?, 'decision', ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      meta.id, input.doc_id ?? null, input.body, input.proposed_by, json, `decision:${meta.id}`, sha256Hex(stableJson(input)), status, status === 'pending' ? null : stamp, stamp, stamp);
  });
  return { proposal_id: meta.id, created: outcome.created, status: meta.status, scope: meta.scope, file: path.basename(file) };
}
