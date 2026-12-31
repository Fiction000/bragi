// Judgments distilled at finish (T0 of the growth loop).
// After the writer finishes, the blocks they changed are paired and an agent proposes 0-3 judgments the next draft
// should keep. Each one is written as a PROPOSAL (proposed_by: Bragi); only a person adopts it into the ledger, from
// the finish screen or the proposals page. The result is kept in 05_final/editor/<target>/judgments.json so a reload
// shows the same thing and a failure can be retried. The finish itself never waits for or depends on this.
import { promises as fs } from 'node:fs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { collectReviewFeedback } from './review.mjs';
import { storedTitle, withArticleTitle } from './src/provenance.mjs';
import { ProviderError, failureFields, isErrorKind } from './providers/errors.mjs';
import { asRuns, runToEnd } from './providers/runs.mjs';
import { buildDistillPrompt, createExample, editPairs, examplesDirFor, loadLedger, loadProposals, parseDistillOutput, proposeDecision, proposalsDirFor, sameMedium, today } from '@wle/core';

const FILE = 'judgments.json';
const running = new Map();

/** True when a finish-time judgment distillation is currently running under `articleDir`. */
export function hasActiveDistill(articleDir) {
  for (const file of running.keys()) {
    if (file === articleDir || file.startsWith(articleDir + path.sep)) return true;
  }
  return false;
}

const fileFor = (runDir, targetId) => path.join(runDir, '05_final', 'editor', targetId, FILE);

async function readJson(file) {
  try { return JSON.parse(await fs.readFile(file, 'utf8')); } catch (e) { if (e.code === 'ENOENT') return null; throw e; }
}

async function writeJson(file, value) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  await fs.writeFile(temp, `${JSON.stringify(value, null, 2)}\n`);
  // Windows refuses to replace a file another handle is reading (the finish screen polls it): try again briefly.
  for (let attempt = 0; ; attempt++) {
    try { return await fs.rename(temp, file); }
    catch (e) {
      if (!['EPERM', 'EACCES', 'EBUSY'].includes(e.code) || attempt >= 20) { await fs.rm(temp, { force: true }); throw e; }
      await new Promise(r => setTimeout(r, 25 * (attempt + 1)));
    }
  }
}

/** Judgments that already apply here: active ledger decisions and pending proposals, global or for this medium or draft. */
async function knownFor(ledgerDir, proposalsDir, medium, draft, mediumAliases) {
  const fits = m => m.scope === 'global' || (m.scope === 'medium' && sameMedium(m.medium, medium, mediumAliases)) || (m.scope === 'draft' && m.draft === draft);
  const { decisions } = await loadLedger(ledgerDir);
  const { proposals } = await loadProposals(proposalsDir);
  return [
    ...decisions.filter(d => d.meta.status === 'active' && fits(d.meta)).map(d => ({ id: d.meta.id, status: 'active', scope: d.meta.scope, medium: d.meta.medium, register: d.meta.register, body: d.body })),
    ...proposals.filter(p => p.meta.status === 'pending' && fits(p.meta)).map(p => ({ id: p.meta.id, status: 'pending', scope: p.meta.scope, medium: p.meta.medium, register: p.meta.register, body: p.body })),
  ];
}

async function distill({ file, runDir, draftsRoot, target, draft, ledgerDir, proposalsDir, mediumAliases, agent, activity = null, sourceMarkdown, finalMarkdown, notes }) {
  const startedAt = new Date().toISOString();
  const done = async (pairs, candidates, recurrence, reviews = []) => {
    // `reviews` is only written when the writer decided on review proposals, so a result without them reads exactly as before.
    const reviewFeedback = reviews.length ? { applied: reviews.filter(r => r.status === 'applied').length, dismissed: reviews.filter(r => r.status === 'dismissed').length, withReason: reviews.filter(r => r.reason).length } : null;
    await writeJson(file, { status: 'done', draft, startedAt, finishedAt: new Date().toISOString(), pairs, candidates, recurrence, ...(reviewFeedback ? { reviewFeedback } : {}) });
    activity?.record('judgments_ready', { candidates: candidates.length, recurrence: recurrence.length, pairs });
  };
  try {
    const pairs = editPairs(sourceMarkdown, finalMarkdown);
    // What the writer did with the review's proposals: taken, or set aside with their reason. A draft changed only that way still teaches something.
    const reviews = await collectReviewFeedback(runDir, target.id).catch(() => []);
    // A review proposal cited as evidence reads like an edit pair: what it replaced and what the writer put in the text, which is
    // their own edit when they changed the proposal before taking it. What the agent offered is kept beside it whenever it is not the text.
    const byId = new Map([...pairs, ...reviews.map(r => ({ id: r.id, before: r.quote, after: r.status === 'applied' ? r.written ?? r.proposal : '', review: r.status, ...(r.status === 'dismissed' || r.written !== undefined ? { offered: r.proposal } : {}), ...(r.reason ? { reason: r.reason } : {}) }))].map(p => [p.id, p]));
    if (!pairs.length && !reviews.length) return await done(0, [], []);
    const known = await knownFor(ledgerDir, proposalsDir, target.medium, draft, mediumAliases);
    const prompt = buildDistillPrompt({ pairs, known, slug: draft, medium: target.medium, notes: notes.map(n => (typeof n === 'string' ? n : n?.text ?? n?.body ?? '')).filter(Boolean), reviews });
    // Through the same runs as every other call, so any provider distils and a stopped one stops here too.
    const key = `bragi-distill-${randomUUID()}`;
    const said = await runToEnd(agent, { input: prompt, idempotencyKey: key, conversationKey: key });
    let out;
    try { out = parseDistillOutput(said, { pairIds: [...pairs.map(p => p.id), ...reviews.map(r => r.id)], knownIds: known.map(k => k.id) }); }
    catch { throw new ProviderError('parse', agent.provider); }
    // runDir is a real path; a drafts root behind a symlink (macOS /var -> /private/var) must be one too, or the source climbs out with ../
    const source = path.relative(await fs.realpath(draftsRoot).catch(() => draftsRoot), runDir).split(path.sep).join('/');
    const candidates = [];
    for (const [i, c] of out.candidates.entries()) {
      const input = {
        proposed_by: 'Bragi', scope: c.scope, medium: c.scope === 'medium' ? target.medium : null, draft: null,
        kind: c.kind, layer: c.layer, register: c.register,
        ...(c.layer === 'audience' ? {
          evidence_status: c.evidence_status ?? 'inferred',
          ...(c.evidence_source ? { evidence_source: c.evidence_source } : {}),
          ...(c.evidence_date ? { evidence_date: c.evidence_date } : {}),
        } : {}),
        source: withArticleTitle(`drafts/${source}/${target.id}#${c.evidence.join(',')}`, target.title), body: c.rule,
      };
      // A later version of the same article may already hold this id with another text: take the next free one.
      let proposal;
      for (let n = 1; !proposal; n++) {
        const slug = `${draft.slice(0, 60)}-finish-${i + 1}${n > 1 ? `-${n}` : ''}`;
        try { ({ proposal } = await proposeDecision(proposalsDir, ledgerDir, { ...input, slug }, today())); }
        catch (e) { if (e.status !== 409 || n >= 9) throw e; }
      }
      if (candidates.some(x => x.proposalId === proposal.meta.id)) continue;
      candidates.push({
        proposalId: proposal.meta.id, scope: proposal.meta.scope, medium: proposal.meta.medium, register: proposal.meta.register, kind: proposal.meta.kind,
        ...(proposal.meta.layer ? { layer: proposal.meta.layer } : {}),
        ...(proposal.meta.evidence_status ? { evidence_status: proposal.meta.evidence_status } : {}),
        ...(proposal.meta.evidence_source ? { evidence_source: proposal.meta.evidence_source } : {}),
        ...(proposal.meta.evidence_date ? { evidence_date: proposal.meta.evidence_date } : {}),
        rule: proposal.body, why: c.why, evidence: c.evidence.map(id => byId.get(id)),
      });
    }
    const knownById = new Map(known.map(k => [k.id, k]));
    const recurrence = out.recurrence.map(r => ({ id: r.id, body: knownById.get(r.id).body, known: knownById.get(r.id).status, evidence: r.evidence.map(id => byId.get(id)) }));
    await done(pairs.length, candidates, recurrence, reviews);
  } catch (error) {
    // Only the kind of failure is kept: the file sits in the writer's drafts folder and the finish screen shows it.
    await writeJson(file, { status: 'failed', draft, startedAt, ...failureFields(error, agent.provider) });
  }
}

/**
 * Start distilling in the background (one at a time per target). Resolves once "working" is on disk, so a read right
 * after never sees the previous result. Returns 'started', or why not: 'working' when one is already running, 'done'
 * with unlessDone when a run finished between the caller's read and this start (checked while holding the slot).
 */
export async function startDistill({ unlessDone = false, ...options }) {
  const file = fileFor(options.runDir, options.target.id);
  if (running.has(file)) return 'working';
  running.set(file, null);
  try {
    if (unlessDone && (await readJson(file))?.status === 'done') { running.delete(file); return 'done'; }
    await writeJson(file, { status: 'working', draft: options.draft, startedAt: new Date().toISOString() });
  } catch (e) { running.delete(file); throw e; }
  running.set(file, distill({ ...options, agent: asRuns(options.agent, 'distill'), file })
    .catch(error => console.error('judgments: could not save the result', error))
    .finally(() => running.delete(file)));
  return 'started';
}

/** The saved result with each candidate's current proposal status (pending / adopted / rejected). */
export async function readJudgments(runDir, targetId, proposalsDir) {
  const file = fileFor(runDir, targetId);
  let saved = await readJson(file);
  if (!saved) return null;
  // A run can end between that read and this check: read again before calling it interrupted.
  if (saved.status === 'working' && !running.has(file)) saved = (await readJson(file)) ?? saved;
  // "working" with no job in this process: the server stopped mid-run (only this process runs jobs for its drafts).
  if (saved.status === 'working' && !running.has(file)) return { status: 'failed', draft: saved.draft, startedAt: saved.startedAt, error: 'interrupted: the editor stopped while the agent was working', errorCode: 'cancelled' };
  // The rename can be visible before its promise settles. A retry is still locked out until the job releases its slot.
  if (saved.status === 'failed' && running.has(file)) return { status: 'working', draft: saved.draft, startedAt: saved.startedAt };
  // A failure saved by an older version kept the agent's own words: read back only its kind, never that text.
  if (saved.status === 'failed' && !isErrorKind(saved.errorCode)) return { status: 'failed', draft: saved.draft, startedAt: saved.startedAt, ...failureFields(new ProviderError('unknown')) };
  if (saved.status !== 'done' || !saved.candidates?.length) return saved;
  const { proposals } = await loadProposals(proposalsDir);
  const status = new Map(proposals.map(p => [p.meta.id, p.meta]));
  return { ...saved, candidates: saved.candidates.map(c => ({ ...c, status: status.get(c.proposalId)?.status ?? 'missing', adoptedAs: status.get(c.proposalId)?.adopted_as ?? null })) };
}

const MAX_KEPT_EVIDENCE = 5;

// The finish-screen candidate a proposal came from, read from the article's own judgments.json (found through the
// proposal's source), never from a request. Null when the source is not an article's, or anything is missing.
async function findCandidate({ draftsRoot, proposal }) {
  if (!draftsRoot) return null;
  const source = proposal.meta.source.replace(/\s*\(title:[^)]*\)\s*$/, '');
  const m = /^drafts\/(.+)\/([^/#]+)#[A-Za-z0-9,]+$/.exec(source);
  if (!m || m[2] === '.' || m[2] === '..' || m[1].split('/').some(part => part === '..' || part === '.' || part === '')) return null;
  const root = await fs.realpath(draftsRoot).catch(() => path.resolve(draftsRoot));
  const file = path.resolve(root, m[1], '05_final', 'editor', m[2], FILE);
  const rel = path.relative(root, file);
  if (rel.startsWith('..') || path.isAbsolute(rel)) return null;
  const saved = await readJson(file);
  const candidate = saved?.candidates?.find(c => c.proposalId === proposal.meta.id);
  return candidate ? { source, candidate } : null;
}

const pairsOf = candidate => (candidate?.evidence ?? []).filter(e => e && typeof e.before === 'string' && typeof e.after === 'string');

/** The edits a proposal rests on, for the proposals page to show beside it. Empty when there are none or they cannot be read. */
export async function proposalEvidence({ draftsRoot, proposal }) {
  try { return pairsOf((await findCandidate({ draftsRoot, proposal }))?.candidate); }
  catch { return []; }
}

/**
 * When a finish-screen proposal is adopted, its Before → After evidence is kept as golden examples linked to the new decision.
 * Best effort: anything missing or unreadable means no example, and the adoption stands either way.
 */
export async function keepAdoptedEvidence({ draftsRoot, ledgerDir, proposal, decision }) {
  let source, candidate, evidence;
  try {
    if (!draftsRoot || !ledgerDir) return [];
    const found = await findCandidate({ draftsRoot, proposal });
    if (!found) return [];
    ({ source, candidate } = found);
    evidence = pairsOf(candidate).filter(e => e.review !== 'dismissed' && e.before.trim() !== e.after.trim());
  } catch (error) {
    console.error('judgments: could not read the evidence to keep as examples', error);
    return [];
  }
  const d = decision.meta;
  const slugBase = d.id.replace(/^D-\d{4}-\d{2}-\d{2}-/, '').slice(0, 70);
  const kept = [];
  // One bad pair is skipped; the others, and the examples already written, still count.
  for (const [i, e] of evidence.slice(0, MAX_KEPT_EVIDENCE).entries()) {
    try {
      const { example } = await createExample(examplesDirFor(ledgerDir), {
        scope: d.scope, medium: d.medium, register: d.register, draft: d.draft, decided_by: d.decided_by, decided_at: d.decided_at,
        source, source_title: storedTitle(proposal.meta.source), linked_decision: d.id,
        before: e.before, after: e.after, why: typeof candidate.why === 'string' ? candidate.why.slice(0, 500) : null,
        slug: `${slugBase}-${String(e.id ?? i).toLowerCase().replace(/[^a-z0-9]/g, '') || i}`,
      });
      kept.push(example);
    } catch (error) {
      console.error('judgments: could not keep one evidence pair as an example', error);
    }
  }
  return kept;
}

export const judgmentsProposalsDir = (ledgerDir, proposalsDir) => proposalsDir ?? proposalsDirFor(ledgerDir);
