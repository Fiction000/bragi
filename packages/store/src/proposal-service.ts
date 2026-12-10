// propose_patch and propose_decision_v2: the only things an agent can add. A text patch is a row in state.proposals that
// waits for the author; a decision candidate is a P-*.md file written by the caller's legacy proposeDecision. Neither
// touches the manuscript or the ledger.
import path from 'node:path';
import { containsForbiddenMarkupChange, parseDocumentAst, utf8OffsetOf, type DocAstNode } from './ast.ts';
import { isBlockProtected, validateWriteForDialect } from './dialect.ts';
import { findDocument, loadDocVersion, type DocBytesReader } from './doc-service.ts';
import { encodeUtf8, inspectEncoding, verifyEncodingPreserved } from './encoding.ts';
import { BragiToolError } from './errors.ts';
import { transaction } from './migrate.ts';
import { generateUlid, sha256Hex } from './model.ts';
import type { Store } from './open.ts';
import { SourceError } from './source-adapter.ts';

export const PATCH_CATEGORIES = ['auto', 'decision', 'style', 'fact', 'structure'] as const;
export type PatchCategory = typeof PATCH_CATEGORIES[number];

export interface ProposePatchInput {
  doc_id: string;
  base_hash: string;
  node_id?: string;
  section_id?: string;
  range?: { utf8_start?: number; utf8_end?: number; utf16_start: number; utf16_end: number };
  expected_before: string;
  replacement: string;
  rationale: string;
  author_agent: string;
  category: PatchCategory;
  finding_ref?: string;
  review_result_id?: string;
  idempotency_key: string;
}
export interface PatchAnchor { section_id: string; section_sha: string; node_id: string; utf8_start: number; utf8_end: number; utf16_start: number; utf16_end: number }
export type ProposalStatus = 'pending' | 'accepted' | 'rejected' | 'stale' | 'superseded';
export interface ProposePatchResult { proposal_id: string; status: ProposalStatus; created: boolean; anchor: PatchAnchor; superseded: string[] }

export interface ProposeLimits { maxPendingPerDoc: number; maxPerAgentPerMinute: number }
export const DEFAULT_PROPOSE_LIMITS: ProposeLimits = { maxPendingPerDoc: 200, maxPerAgentPerMinute: 60 };
export interface ProposeOptions { limits?: Partial<ProposeLimits>; now?: () => Date }

/** JSON with sorted keys and no undefined members, so the same request always hashes the same. */
function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.entries(value).filter(([, v]) => v !== undefined).sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, v]) => `${JSON.stringify(k)}:${stableJson(v)}`).join(',')}}`;
  }
  return JSON.stringify(value);
}
export const requestHashOf = ({ idempotency_key: _, ...rest }: { idempotency_key: string } & Record<string, unknown>) => sha256Hex(stableJson(rest));

interface ProposalRow extends PatchAnchor { proposal_id: string; status: ProposalStatus; request_hash: string }

function existingByKey(store: Store, author: string, key: string): ProposalRow | undefined {
  const row = store.db.prepare(`SELECT proposal_id, status, request_hash, section_id, section_sha, node_id, utf8_start, utf8_end, utf16_start, utf16_end
    FROM state.proposals WHERE author_agent = ? AND idempotency_key = ?`).get(author, key) as ProposalRow | undefined;
  return row && { ...row };
}

/** Step 8: the same key with the same request is the earlier answer; the same key with another request is a conflict. */
function replay(row: ProposalRow | undefined, requestHash: string): ProposePatchResult | null {
  if (!row) return null;
  if (row.request_hash !== requestHash) throw new BragiToolError('IDEMPOTENCY_CONFLICT', 'This idempotency_key was already used for a different request');
  const { proposal_id, status, section_id, section_sha, node_id, utf8_start, utf8_end, utf16_start, utf16_end } = row;
  return { proposal_id, status, created: false, anchor: { section_id, section_sha, node_id, utf8_start, utf8_end, utf16_start, utf16_end }, superseded: [] };
}

function occurrences(text: string, quote: string, from: number, to: number): number[] {
  const hits: number[] = [];
  for (let i = text.indexOf(quote, from); i >= 0 && i + quote.length <= to; i = text.indexOf(quote, i + quote.length)) hits.push(i);
  return hits;
}

const dialectError = (error: unknown) => {
  if (error instanceof SourceError && (error.code === 'DIALECT_VIOLATION' || error.code === 'ENCODING_CHANGED')) return new BragiToolError(error.code, error.message, { cause: error });
  return error;
};

/**
 * Queues a text patch after the nine acceptance checks of the protocol, in order. Any failure throws a BragiToolError
 * and writes nothing. The manuscript is never written: acceptance happens only in the editor, by the author.
 */
export async function proposePatch(store: Store, reader: DocBytesReader, input: ProposePatchInput, opts: ProposeOptions = {}): Promise<ProposePatchResult> {
  const limits = { ...DEFAULT_PROPOSE_LIMITS, ...opts.limits };
  const now = opts.now ?? (() => new Date());
  const requestHash = requestHashOf(input as unknown as { idempotency_key: string } & Record<string, unknown>);
  // A retry of a request that already went through gets its answer even if the document moved on since.
  const earlier = replay(existingByKey(store, input.author_agent, input.idempotency_key), requestHash);
  if (earlier) return earlier;

  // 1. The document exists and is not deleted.
  const doc = findDocument(store, { doc_id: input.doc_id });
  // 2. The agent read the version the author has now.
  const version = await loadDocVersion(reader, doc, 'author_draft');
  if (input.base_hash !== version.base_hash) {
    throw new BragiToolError('STALE_BASE_HASH', 'The document changed since it was read; read it again', { current_hash: version.base_hash });
  }
  const { bytes } = version;
  const ast = parseDocumentAst(bytes, doc.dialect_profile);
  const { text } = ast;

  // 3. The quote occurs exactly once where it is looked for: the node, the section, or the whole file after the BOM.
  let from = ast.encoding.bom ? 1 : 0, to = text.length;
  if (input.section_id !== undefined) {
    const section = ast.sections.find(s => s.section_id === input.section_id);
    if (!section) throw new BragiToolError('QUOTE_NOT_FOUND', `No section ${input.section_id} in this version`);
    from = section.utf16_start; to = section.utf16_end;
  }
  if (input.node_id !== undefined) {
    const node = ast.nodes.find(n => n.node_id === input.node_id);
    if (!node) throw new BragiToolError('QUOTE_NOT_FOUND', `No node ${input.node_id} in this version`);
    from = Math.max(from, node.range.utf16_start); to = Math.min(to, node.range.utf16_end);
  }
  const hits = occurrences(text, input.expected_before, from, to);
  if (hits.length === 0) throw new BragiToolError('QUOTE_NOT_FOUND', 'expected_before does not occur in the target');
  if (hits.length > 1) throw new BragiToolError('QUOTE_NOT_UNIQUE', `expected_before occurs ${hits.length} times; quote more of the text or give section_id`);
  const utf16_start = hits[0], utf16_end = utf16_start + input.expected_before.length;
  const utf8_start = utf8OffsetOf(text, utf16_start), utf8_end = utf8_start + Buffer.byteLength(input.expected_before, 'utf8');

  // 4. A range, when given, is exactly where the quote is, in UTF-16 and (when given) UTF-8.
  const r = input.range;
  if (r && (r.utf16_start !== utf16_start || r.utf16_end !== utf16_end || (r.utf8_start !== undefined && r.utf8_start !== utf8_start) || (r.utf8_end !== undefined && r.utf8_end !== utf8_end))) {
    throw new BragiToolError('RANGE_MISMATCH', `The quote is at utf16 ${utf16_start}-${utf16_end} (utf8 ${utf8_start}-${utf8_end}), not where range says`);
  }

  // 5. Not the frontmatter, and no protected node.
  if (utf16_start < ast.body_offset.utf16) throw new BragiToolError('PROTECTED_NODE', 'The frontmatter cannot be changed by a patch');
  const touched = ast.nodes.filter(n => n.range.utf16_start < utf16_end && utf16_start < n.range.utf16_end);
  const locked = touched.find(n => !n.editable);
  if (locked) throw new BragiToolError('PROTECTED_NODE', `The quote touches a protected ${locked.type} (${locked.protected_reason ?? 'not editable'})`);

  // 6. The result keeps the dialect's rules and the file's encoding.
  const replacementBytes = encodeUtf8(input.replacement, false);
  const after = new Uint8Array(utf8_start + replacementBytes.length + (bytes.length - utf8_end));
  after.set(bytes.subarray(0, utf8_start));
  after.set(replacementBytes, utf8_start);
  after.set(bytes.subarray(utf8_end), utf8_start + replacementBytes.length);
  try {
    validateWriteForDialect({ beforeBytes: bytes, afterBytes: after, profile: doc.dialect_profile, relativePath: doc.relative_path });
    verifyEncodingPreserved(inspectEncoding(bytes), after);
  } catch (error) { throw dialectError(error); }
  const adds = isBlockProtected(input.replacement, doc.dialect_profile);
  if (adds) throw new BragiToolError('DIALECT_VIOLATION', `The replacement adds a protected construct (${adds})`);

  // 7. Prose stays prose.
  const markup = containsForbiddenMarkupChange(input.expected_before, input.replacement);
  if (markup) throw new BragiToolError('SCHEMA_INVALID', `The replacement turns text into markup (${markup}); propose wording only`, { issues: [{ path: 'replacement', message: `adds ${markup}` }] });

  const node: DocAstNode | undefined = touched.filter(n => n.range.utf16_start <= utf16_start).at(-1) ?? touched[0];
  const section = ast.sections.reduce((found, s) => (s.utf16_start <= utf16_start ? s : found), ast.sections[0]);
  const anchor: PatchAnchor = { section_id: section.section_id, section_sha: section.section_sha, node_id: node?.node_id ?? '', utf8_start, utf8_end, utf16_start, utf16_end };

  let result: ProposePatchResult | undefined;
  transaction(store.db, () => {
    // 8 again, under the write lock: a concurrent retry may have just inserted it.
    const raced = replay(existingByKey(store, input.author_agent, input.idempotency_key), requestHash);
    if (raced) { result = raced; return; }
    // 9. Volume limits.
    const pending = (store.db.prepare(`SELECT count(*) AS n FROM state.proposals WHERE doc_id = ? AND kind = 'text_patch' AND status = 'pending'`).get(doc.doc_id) as { n: number }).n;
    if (pending >= limits.maxPendingPerDoc) throw new BragiToolError('RATE_LIMITED', `This document already has ${pending} pending proposals`);
    const at = now();
    const recent = (store.db.prepare('SELECT count(*) AS n FROM state.proposals WHERE author_agent = ? AND created_at > ?').get(input.author_agent, new Date(at.getTime() - 60_000).toISOString()) as { n: number }).n;
    if (recent >= limits.maxPerAgentPerMinute) throw new BragiToolError('RATE_LIMITED', `${input.author_agent} made ${recent} proposals in the last minute`);

    const proposal_id = generateUlid('pt_');
    const stamp = at.toISOString();
    store.db.prepare(`INSERT INTO state.proposals (proposal_id, kind, canonical, doc_id, base_hash, base_revision, section_id, section_sha, node_id,
        utf8_start, utf8_end, utf16_start, utf16_end, expected_before, replacement, rationale, category, author_agent, review_result_id, finding_ref,
        idempotency_key, request_hash, status, created_at, updated_at)
      VALUES (?, 'text_patch', 'sqlite', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)`).run(
      proposal_id, doc.doc_id, version.base_hash, version.base_revision, anchor.section_id, anchor.section_sha, anchor.node_id,
      utf8_start, utf8_end, utf16_start, utf16_end, input.expected_before, input.replacement, input.rationale, input.category, input.author_agent,
      input.review_result_id ?? null, input.finding_ref ?? null, input.idempotency_key, requestHash, stamp, stamp);
    // The same author's earlier pending patch over the same text is replaced by this one.
    const superseded = (store.db.prepare(`UPDATE state.proposals SET status = 'superseded', superseded_by = ?, updated_at = ?
      WHERE doc_id = ? AND author_agent = ? AND kind = 'text_patch' AND status = 'pending' AND proposal_id <> ?
        AND ((base_hash = ? AND utf16_start < ? AND ? < utf16_end) OR expected_before = ?)
      RETURNING proposal_id`).all(proposal_id, stamp, doc.doc_id, input.author_agent, proposal_id, version.base_hash, utf16_end, utf16_start, input.expected_before) as { proposal_id: string }[])
      .map(row => row.proposal_id).sort();
    result = { proposal_id, status: 'pending', created: true, anchor, superseded };
  });
  return result!;
}

// propose_decision_v2

export interface DecisionEvidence { kind: 'proposal' | 'review_finding' | 'user_edit' | 'report_question'; ref: string }
export interface DecisionCheck { type: 'none' | 'regex'; pattern?: string; message?: string }
export interface ProposeDecisionV2Input {
  slug: string;
  proposed_by: string;
  body: string;
  kind: string;
  source: string;
  scope: 'draft' | 'medium' | 'global';
  doc_id?: string;
  draft?: string;
  medium?: string;
  check?: DecisionCheck;
  evidence?: DecisionEvidence[];
}
/** What @wle/core's proposeDecisionFor() takes and returns, as far as this service uses it. */
export interface LegacyDecisionInput { slug: string; proposed_by: string; body: string; kind: string; source: string; scope: string; draft?: string; medium?: string; check?: { type: 'none' } | { type: 'regex'; pattern: string; message?: string } }
export type LegacyProposeDecision = (input: LegacyDecisionInput) => Promise<{ created: boolean; proposal: { meta: { id: string; status: string; scope: string }; file: string } }>;
export interface ProposeDecisionV2Result { proposal_id: string; created: boolean; status: string; scope: string; file: string }

function legacyError(error: unknown): BragiToolError {
  if (error instanceof BragiToolError) return error;
  const issues = (error as { issues?: unknown }).issues;
  if (Array.isArray(issues)) {
    return new BragiToolError('SCHEMA_INVALID', 'The candidate does not fit the ledger schema; nothing was written', {
      issues: issues.map((i: { path?: unknown[]; message?: string }) => ({ path: (i.path ?? []).join('.'), message: String(i.message ?? '') })), cause: error,
    });
  }
  const message = error instanceof Error ? error.message : String(error);
  if (/unknown draft/i.test(message)) return new BragiToolError('UNKNOWN_DOC', message, { cause: error });
  if (typeof (error as { code?: unknown }).code === 'string') return new BragiToolError('INTERNAL', message, { cause: error });
  return new BragiToolError('SCHEMA_INVALID', message, { cause: error });
}

const STATE_OF: Record<string, ProposalStatus> = { pending: 'pending', adopted: 'accepted', rejected: 'rejected' };

/**
 * Writes a decision candidate (P-*.md) through the legacy proposeDecision, never the ledger. `doc_id` names the article
 * for scope=draft; `evidence` is kept in state.proposals (the P-*.md schema has no place for it).
 */
export async function proposeDecisionV2(store: Store, proposeLegacy: LegacyProposeDecision, input: ProposeDecisionV2Input): Promise<ProposeDecisionV2Result> {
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
  const check = input.check === undefined ? undefined
    : input.check.type === 'regex' ? { type: 'regex' as const, pattern: input.check.pattern ?? '', message: input.check.message } : { type: 'none' as const };
  let outcome: Awaited<ReturnType<LegacyProposeDecision>>;
  try {
    outcome = await proposeLegacy({ slug: input.slug, proposed_by: input.proposed_by, body: input.body, kind: input.kind, source: input.source, scope: input.scope, draft, medium: input.medium, check });
  } catch (error) { throw legacyError(error); }
  const { meta, file } = outcome.proposal;

  if (input.evidence?.length) {
    transaction(store.db, () => {
      const stamp = new Date().toISOString();
      const row = store.db.prepare('SELECT evidence_json FROM state.proposals WHERE proposal_id = ?').get(meta.id) as { evidence_json: string } | undefined;
      const seen = new Map<string, DecisionEvidence>();
      for (const e of [...(row ? JSON.parse(row.evidence_json) as DecisionEvidence[] : []), ...input.evidence!]) seen.set(`${e.kind}\0${e.ref}`, { kind: e.kind, ref: e.ref });
      const evidence = JSON.stringify([...seen.values()]);
      if (row) { store.db.prepare('UPDATE state.proposals SET evidence_json = ?, updated_at = ? WHERE proposal_id = ?').run(evidence, stamp, meta.id); return; }
      const status = STATE_OF[meta.status] ?? 'pending';
      store.db.prepare(`INSERT INTO state.proposals (proposal_id, kind, canonical, doc_id, rationale, category, author_agent, evidence_json, idempotency_key,
          request_hash, status, resolved_at, created_at, updated_at)
        VALUES (?, 'decision', 'file', ?, ?, 'decision', ?, ?, ?, ?, ?, ?, ?, ?)`).run(
        meta.id, input.doc_id ?? null, input.body, input.proposed_by, evidence, `decision:${meta.id}`,
        sha256Hex(stableJson(input)), status, status === 'pending' ? null : stamp, stamp, stamp);
    });
  }
  return { proposal_id: meta.id, created: outcome.created, status: meta.status, scope: meta.scope, file: path.basename(file) };
}
