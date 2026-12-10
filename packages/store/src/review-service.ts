// record_review_result: a copy-review result as data. The review is one row in state.review_results; only `auto`
// findings with a patch are queued, each through the same checks as propose_patch. `decision` and `needs_input`
// findings change meaning or need the author, so they never become patches.
import type { DocBytesReader } from './doc-service.ts';
import { BragiToolError, toBragiToolError } from './errors.ts';
import { transaction } from './migrate.ts';
import { generateUlid } from './model.ts';
import type { Store } from './open.ts';
import { checkPatch, commitPatch, loadForPatch, requestHashOf, type CheckedPatch, type ProposeOptions } from './proposal-service.ts';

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

/** The earlier answer for the same key and request, or IDEMPOTENCY_CONFLICT for another request on the key. */
function replay(store: Store, input: RecordReviewInput, requestHash: string): RecordReviewResult | null {
  const earlier = store.db.prepare('SELECT review_result_id, request_hash, findings_json FROM state.review_results WHERE author_agent = ? AND idempotency_key = ?')
    .get(input.author_agent, input.idempotency_key) as { review_result_id: string; request_hash: string; findings_json: string } | undefined;
  if (!earlier) return null;
  if (earlier.request_hash !== requestHash) throw new BragiToolError('IDEMPOTENCY_CONFLICT', 'This idempotency_key was already used for a different review');
  const stored = JSON.parse(earlier.findings_json) as StoredFinding[];
  return { review_result_id: earlier.review_result_id, created: false, proposals: stored.flatMap(f => (f.outcome ? [f.outcome] : [])) };
}

const rejected = (finding_id: string, error_code: string): ReviewProposalOutcome => ({ finding_id, result: 'rejected', error_code });

/**
 * The checks read the document, so they run first. The review row and every queued patch are then written in one
 * transaction: a failure leaves neither, and a retry or a concurrent call with the same key gets the one answer.
 */
export async function recordReviewResult(store: Store, reader: DocBytesReader, input: RecordReviewInput, opts: ProposeOptions = {}): Promise<RecordReviewResult> {
  const requestHash = requestHashOf(input as unknown as { idempotency_key: string } & Record<string, unknown>);
  const earlier = replay(store, input, requestHash);
  if (earlier) return earlier;

  // One read for the whole review: every finding is checked against this version, even if the file moves meanwhile.
  const loaded = await loadForPatch(store, reader, input.doc_id);
  const { doc, version } = loaded;
  if (input.base_hash !== version.base_hash) throw new BragiToolError('STALE_BASE_HASH', 'The document changed since it was reviewed; read it again', { current_hash: version.base_hash });

  const review_result_id = generateUlid('rr_');
  const checked: Array<{ finding: ReviewFinding; patch?: CheckedPatch; outcome?: ReviewProposalOutcome }> = [];
  for (const finding of input.findings) {
    if (!finding.patch) checked.push({ finding });
    else if (finding.category !== 'auto') checked.push({ finding, outcome: rejected(finding.id, 'SCHEMA_INVALID') });
    else {
      try {
        checked.push({ finding, patch: await checkPatch(store, reader, {
          doc_id: doc.doc_id, base_hash: input.base_hash, section_id: finding.patch.section_id, expected_before: finding.patch.expected_before,
          replacement: finding.patch.replacement, rationale: finding.message || finding.id, author_agent: input.author_agent, category: 'auto',
          finding_ref: finding.id, review_result_id, idempotency_key: `${input.idempotency_key}:${finding.id}`,
        }, loaded) });
      } catch (error) { checked.push({ finding, outcome: rejected(finding.id, toBragiToolError(error).code) }); }
    }
  }

  let result!: RecordReviewResult;
  transaction(store.db, () => {
    const raced = replay(store, input, requestHash);
    if (raced) { result = raced; return; }
    const findings: StoredFinding[] = checked.map(({ finding, patch, outcome }) => {
      if (patch) {
        try {
          const queued = 'created' in patch ? patch : commitPatch(store, patch, opts);
          outcome = { finding_id: finding.id, result: 'queued', proposal_id: queued.proposal_id };
        } catch (error) {
          // A refusal (a limit, a key conflict) rejects this finding; anything else rolls the whole review back.
          if (!(error instanceof BragiToolError)) throw error;
          outcome = rejected(finding.id, error.code);
        }
      }
      return outcome ? { ...finding, outcome } : finding;
    });
    store.db.prepare(`INSERT INTO state.review_results (review_result_id, doc_id, base_hash, report_ref, status, author_agent, request_id, summary,
        findings_json, questions_json, idempotency_key, request_hash, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      review_result_id, doc.doc_id, input.base_hash, input.report_ref ?? null, input.status, input.author_agent, input.request_id ?? null, input.summary,
      JSON.stringify(findings), JSON.stringify(input.questions), input.idempotency_key, requestHash, new Date().toISOString());
    result = { review_result_id, created: true, proposals: findings.flatMap(f => (f.outcome ? [f.outcome] : [])) };
  });
  return result;
}
