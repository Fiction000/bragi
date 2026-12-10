// record_review_result: a copy-review result as data. The review is one row in state.review_results; only `auto`
// findings with a patch are queued, each through the same checks as propose_patch. `decision` and `needs_input`
// findings change meaning or need the author, so they never become patches.
import { findDocument, loadDocVersion, type DocBytesReader } from './doc-service.ts';
import { BragiToolError, toBragiToolError } from './errors.ts';
import { generateUlid } from './model.ts';
import type { Store } from './open.ts';
import { proposePatch, requestHashOf, type ProposeOptions } from './proposal-service.ts';

export interface ReviewFinding {
  id: string;
  category: 'auto' | 'decision' | 'needs_input';
  message: string;
  decision_ref?: string;
  patch?: { section_id?: string; expected_before: string; replacement: string };
}
export interface ReviewQuestion { id: string; question: string; options?: string[]; recommendation?: string }
export interface RecordReviewInput {
  doc_id: string;
  base_hash: string;
  request_id?: string;
  status: 'ok' | 'needs_input' | 'blocked';
  author_agent: string;
  summary: string;
  report_ref?: string;
  findings: ReviewFinding[];
  questions: ReviewQuestion[];
  idempotency_key: string;
}
export interface ReviewProposalOutcome { finding_id: string; result: 'queued' | 'rejected'; proposal_id?: string; error_code?: string }
export interface RecordReviewResult { review_result_id: string; created: boolean; proposals: ReviewProposalOutcome[] }

interface StoredFinding extends ReviewFinding { outcome?: ReviewProposalOutcome }

export async function recordReviewResult(store: Store, reader: DocBytesReader, input: RecordReviewInput, opts: ProposeOptions = {}): Promise<RecordReviewResult> {
  const requestHash = requestHashOf(input as unknown as { idempotency_key: string } & Record<string, unknown>);
  const earlier = store.db.prepare('SELECT review_result_id, request_hash, findings_json FROM state.review_results WHERE author_agent = ? AND idempotency_key = ?')
    .get(input.author_agent, input.idempotency_key) as { review_result_id: string; request_hash: string; findings_json: string } | undefined;
  if (earlier) {
    if (earlier.request_hash !== requestHash) throw new BragiToolError('IDEMPOTENCY_CONFLICT', 'This idempotency_key was already used for a different review');
    const stored = JSON.parse(earlier.findings_json) as StoredFinding[];
    return { review_result_id: earlier.review_result_id, created: false, proposals: stored.flatMap(f => (f.outcome ? [f.outcome] : [])) };
  }

  const doc = findDocument(store, { doc_id: input.doc_id });
  const version = await loadDocVersion(reader, doc, 'author_draft');
  if (input.base_hash !== version.base_hash) throw new BragiToolError('STALE_BASE_HASH', 'The document changed since it was reviewed; read it again', { current_hash: version.base_hash });

  const review_result_id = generateUlid('rr_');
  const findings: StoredFinding[] = [];
  for (const finding of input.findings) {
    if (!finding.patch) { findings.push(finding); continue; }
    if (finding.category !== 'auto') {
      findings.push({ ...finding, outcome: { finding_id: finding.id, result: 'rejected', error_code: 'SCHEMA_INVALID' } });
      continue;
    }
    let outcome: ReviewProposalOutcome;
    try {
      const queued = await proposePatch(store, reader, {
        doc_id: doc.doc_id, base_hash: input.base_hash, section_id: finding.patch.section_id, expected_before: finding.patch.expected_before,
        replacement: finding.patch.replacement, rationale: finding.message || finding.id, author_agent: input.author_agent, category: 'auto',
        finding_ref: finding.id, review_result_id, idempotency_key: `${input.idempotency_key}:${finding.id}`,
      }, opts);
      outcome = { finding_id: finding.id, result: 'queued', proposal_id: queued.proposal_id };
    } catch (error) {
      outcome = { finding_id: finding.id, result: 'rejected', error_code: toBragiToolError(error).code };
    }
    findings.push({ ...finding, outcome });
  }

  store.db.prepare(`INSERT INTO state.review_results (review_result_id, doc_id, base_hash, report_ref, status, author_agent, request_id, summary,
      findings_json, questions_json, idempotency_key, request_hash, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    review_result_id, doc.doc_id, input.base_hash, input.report_ref ?? null, input.status, input.author_agent, input.request_id ?? null, input.summary,
    JSON.stringify(findings), JSON.stringify(input.questions), input.idempotency_key, requestHash, new Date().toISOString());
  return { review_result_id, created: true, proposals: findings.flatMap(f => (f.outcome ? [f.outcome] : [])) };
}
