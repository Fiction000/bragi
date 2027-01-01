import { createHash, randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { buildReviewInstruction, replacementInstruction, isStructuralOvercompletionKind, STRUCTURAL_OVERCOMPLETION_KINDS } from '@wle/core';
import { isEditInstruction } from './replacement.mjs';
import { replaceReviewQuote } from './src/review-diff.mjs';
import { resolveAgent } from './providers/registry.mjs';
import { withJudgments } from './brief.mjs';
import { withArticleTitle } from './src/provenance.mjs';
import { runFailure } from './providers/errors.mjs';

export { STRUCTURAL_OVERCOMPLETION_KINDS };
export const REVIEW_INSTRUCTION = buildReviewInstruction();

/** The section prompt every agent receives: the instruction, then the fixed section identity and its text. */
export const reviewInput = (instruction, section) => `${instruction}\n\n対象節 ${section.heading}\nsection_id=${section.section_id}\nsection_sha=${section.section_sha}\n\n${section.content}`;

const sha = value => createHash('sha256').update(value).digest('hex');
const sectionId = (index, heading) => `s-${sha(`${index}\0${heading}`).slice(0, 16)}`;

export function reviewSections(markdown) {
  const lines = markdown.split('\n');
  const sections = [];
  let current = null;
  let offset = 0;
  let fence = null;
  const flush = () => {
    if (!current) return;
    const content = current.lines.join('\n').replace(/[\r\n]+$/, '');
    sections.push({ index: current.index, heading: current.heading, section_id: sectionId(current.index, current.heading), content, start: current.start, end: current.start + content.length, section_sha: sha(content) });
  };
  for (const raw of lines) {
    // Rules see the line without its CR; content and offsets keep it (matching @wle/store splitSections).
    const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
    const marker = line.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
    if (fence) {
      const closing = line.match(/^ {0,3}(`{3,}|~{3,})[ \t]*$/);
      if (closing && closing[1][0] === fence.character && closing[1].length >= fence.length) fence = null;
      if (current) current.lines.push(raw);
      else if (line.trim()) current = { index: 0, heading: '本文', lines: [raw], start: offset };
      offset += raw.length + 1;
      continue;
    }
    if (marker && !(marker[1][0] === '`' && marker[2].includes('`'))) {
      fence = { character: marker[1][0], length: marker[1].length };
      if (current) current.lines.push(raw);
      else if (line.trim()) current = { index: 0, heading: '本文', lines: [raw], start: offset };
      offset += raw.length + 1;
      continue;
    }
    const heading = line.match(/^ {0,3}(#{1,6})(?:[ \t]+|$)(.*?)[ \t]*#*[ \t]*$/);
    if (heading) {
      flush();
      current = { index: sections.length, heading: line.trim() || '本文', lines: [raw], start: offset };
    } else if (current) current.lines.push(raw);
    else if (line.trim()) current = { index: 0, heading: '本文', lines: [raw], start: offset };
    offset += raw.length + 1;
  }
  flush();
  if (!sections.length) {
    const content = markdown;
    sections.push({ index: 0, heading: '本文', section_id: sectionId(0, '本文'), content, start: 0, end: content.length, section_sha: sha(content) });
  }
  return sections;
}

const exactKeys = (obj, keys) => obj && typeof obj === 'object' && !Array.isArray(obj) && Object.keys(obj).every(k => keys.includes(k)) && keys.every(k => Object.hasOwn(obj, k));
const allowedKeys = (obj, required, optional = []) => {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return false;
  const all = [...required, ...optional];
  return Object.keys(obj).every(k => all.includes(k)) && required.every(k => Object.hasOwn(obj, k));
};

const FINDING_REQUIRED_KEYS = ['finding_id', 'section_id', 'base_revision', 'anchor', 'category', 'rationale', 'proposal', 'decision_required', 'source_refs'];
const FINDING_OPTIONAL_KEYS = ['structural_kind'];

export function validateReviewResult(value, section) {
  if (!exactKeys(value, ['findings']) || !Array.isArray(value.findings) || value.findings.length > 30) return { valid: false, reason: 'findings must be an array' };
  const seen = new Set();
  for (const finding of value.findings) {
    const validStructuralKind = !Object.hasOwn(finding ?? {}, 'structural_kind') || finding.structural_kind === null || finding.structural_kind === undefined || isStructuralOvercompletionKind(finding.structural_kind);
    if (!allowedKeys(finding, FINDING_REQUIRED_KEYS, FINDING_OPTIONAL_KEYS) ||
        !validStructuralKind ||
        typeof finding.finding_id !== 'string' || !/^[a-zA-Z0-9_-]{1,80}$/.test(finding.finding_id) || seen.has(finding.finding_id) ||
        finding.section_id !== section.section_id || finding.base_revision !== section.section_sha ||
        !exactKeys(finding.anchor, ['quote', 'occurrence']) || typeof finding.anchor.quote !== 'string' || !finding.anchor.quote.trim() || finding.anchor.quote.length > 2000 || finding.anchor.occurrence !== 1 ||
        !['auto', 'decision'].includes(finding.category) || typeof finding.rationale !== 'string' || !finding.rationale.trim() || typeof finding.proposal !== 'string' || (finding.proposal !== '' && !finding.proposal.trim()) ||
        typeof finding.decision_required !== 'boolean' || (finding.category === 'auto' && finding.decision_required) ||
        !Array.isArray(finding.source_refs) || !finding.source_refs.every(ref => typeof ref === 'string' && ref.length <= 500)) return { valid: false, reason: 'finding does not match the review contract' };
    seen.add(finding.finding_id);
    const quoteCount = section.content.split(finding.anchor.quote).length - 1;
    if (quoteCount !== 1) return { valid: false, reason: 'anchor quote must occur exactly once' };
  }
  return usableFindings(value.findings);
}

function usableFindings(findings, decisions = []) {
  const usable = findings.filter(finding => finding && (decisions.some(item => item.findingId === finding.finding_id) || (typeof finding.proposal === 'string' && !isEditInstruction(finding.proposal))));
  if (findings.length && !usable.length) return { valid: false, reason: 'expected replacement text, received editing instructions' };
  return { valid: true, findings: usable };
}

/** `text` is what the writer put in place of the quote: the proposal, or their own edit of it. */
export function applyFinding(markdown, finding, text = finding.proposal) {
  const section = reviewSections(markdown).find(item => item.section_id === finding.section_id);
  if (!section || section.section_sha !== finding.base_revision) throw Object.assign(new Error('この節は変更されています'), { status: 409, code: 'stale', scope: 'section' });
  const pieces = section.content.split(finding.anchor.quote);
  // Only this proposal's own quote is gone or no longer unique: the others in the section are unaffected.
  if (pieces.length !== 2) throw Object.assign(new Error('提案の対象になった文が変わっています'), { status: 409, code: 'stale', scope: 'quote' });
  const start = section.start + pieces[0].length;
  const next = replaceReviewQuote(markdown, start, finding.anchor.quote.length, text);
  return { markdown: next, section: reviewSections(next).find(item => item.index === section.index && item.section_id === section.section_id) ?? null };
}

/**
 * The writer's own accept changes the section text, which would make every other open proposal look stale.
 * Follow that change: a proposal whose quote still occurs exactly once in the new section is moved onto its revision.
 * One whose quote the edit destroyed keeps its old revision, so it still refuses to apply.
 */
export function rebaseFindings(findings, decisions, section) {
  return findings.map(finding => {
    if (decisions.some(item => item.findingId === finding.finding_id)) return finding;
    return section.content.split(finding.anchor.quote).length - 1 === 1 ? { ...finding, base_revision: section.section_sha } : finding;
  });
}

export async function readReviewSession(runDir, targetId, sessionId) {
  if (!/^[a-f0-9]{32}$/.test(sessionId)) return null;
  try {
    const session = JSON.parse(await fs.readFile(path.join(runDir, '05_final', 'editor', targetId, 'reviews', `${sessionId}.json`), 'utf8'));
    // Reviews saved by older versions bypass the agent parser, including on a direct apply request.
    // Filtering drops editing instructions and non-string proposals on read; if updateReviewSession
    // later writes a mutated session back, the filtered findings or 'invalid' result replace the
    // original legacy findings on disk (one-way).
    if (session.result?.state === 'valid') {
      const checked = usableFindings(session.result.findings, session.decisions);
      session.result = checked.valid ? { ...session.result, findings: checked.findings } : { state: 'invalid', reason: checked.reason };
    }
    return session;
  } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

const MAX_FEEDBACK = 30;
const MAX_WRITTEN = 4000;

/**
 * What the writer decided on this article's review proposals: the ones taken and the ones set aside (with their own reason, when they gave one).
 * Cancelling or dropping a whole review is not a verdict on its proposals, so those bulk discards are left out.
 * Feeds the finish-time distillation; ids are R00, R01, … in the order the writer's sessions were created.
 */
export async function collectReviewFeedback(runDir, targetId) {
  const dir = path.join(runDir, '05_final', 'editor', targetId, 'reviews');
  let names;
  try { names = await fs.readdir(dir); } catch (error) { if (error.code === 'ENOENT') return []; throw error; }
  const sessions = [];
  for (const name of names.filter(item => item.endsWith('.json') && /^[a-f0-9]{32}/.test(item)).sort()) {
    try { sessions.push(JSON.parse(await fs.readFile(path.join(dir, name), 'utf8'))); } catch { /* a half-written or foreign file is not feedback */ }
  }
  sessions.sort((a, b) => String(a.createdAt ?? a.startedAt ?? '').localeCompare(String(b.createdAt ?? b.startedAt ?? '')));
  const feedback = [];
  for (const session of sessions) {
    if (session.result?.state !== 'valid' || !Array.isArray(session.decisions)) continue;
    for (const finding of session.result.findings ?? []) {
      const decision = session.decisions.find(item => item.findingId === finding.finding_id && ['applied', 'discarded'].includes(item.action) && !item.bulk);
      if (!decision) continue;
      const item = { id: `R${String(feedback.length).padStart(2, '0')}`, status: decision.action === 'applied' ? 'applied' : 'dismissed', quote: finding.anchor?.quote ?? '', proposal: finding.proposal ?? '', rationale: finding.rationale ?? '' };
      // Edited before it was taken: what the writer put in the text, which may be far from the proposal.
      if (decision.action === 'applied' && typeof decision.text === 'string') item.written = decision.text;
      if (decision.action === 'discarded' && typeof decision.reason === 'string' && decision.reason.trim()) item.reason = decision.reason.trim();
      feedback.push(item);
      if (feedback.length >= MAX_FEEDBACK) return feedback;
    }
  }
  return feedback;
}

export async function writeReviewSession(runDir, targetId, session) {
  const dir = path.join(runDir, '05_final', 'editor', targetId, 'reviews');
  await fs.mkdir(dir, { recursive: true });
  const file = path.join(dir, `${session.id}.json`);
  const temp = `${file}.${process.pid}.${randomUUID()}.tmp`;
  await fs.writeFile(temp, `${JSON.stringify(session, null, 2)}\n`, { mode: 0o600 });
  await fs.rename(temp, file);
}

const reviewSessionQueues = new Map();
const inside = (parent, child) => child === parent || child.startsWith(parent + path.sep);
const TERMINAL_REVIEW_STATUSES = ['failed', 'cancelled', 'interrupted', 'discarded'];
const DONE_REVIEW_STATUSES = ['completed', 'succeeded'];

function isActiveReviewSession(session) {
  if (!session || typeof session !== 'object' || typeof session.status !== 'string') return false;
  if (TERMINAL_REVIEW_STATUSES.includes(session.status)) return false;
  if (DONE_REVIEW_STATUSES.includes(session.status) && session.result) return false;
  return true;
}

/** True when any review session under `articleDir` has an in-flight queue write or an active non-terminal review. */
export async function hasActiveReviews(articleDir) {
  for (const file of reviewSessionQueues.keys()) {
    if (inside(articleDir, file)) return true;
  }
  let entries;
  try { entries = await fs.readdir(articleDir, { withFileTypes: true }); }
  catch (error) { if (error.code === 'ENOENT') return false; throw error; }
  const editorDirs = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
    if (entry.name === '05_final') {
      editorDirs.push(path.join(articleDir, '05_final', 'editor'));
    } else {
      editorDirs.push(path.join(articleDir, entry.name, '05_final', 'editor'));
    }
  }
  for (const editorDir of editorDirs) {
    let targets;
    try { targets = await fs.readdir(editorDir, { withFileTypes: true }); }
    catch (error) { if (error.code === 'ENOENT') continue; throw error; }
    for (const target of targets) {
      if (!target.isDirectory()) continue;
      const reviewsDir = path.join(editorDir, target.name, 'reviews');
      let names;
      try { names = await fs.readdir(reviewsDir); }
      catch (error) { if (error.code === 'ENOENT') continue; throw error; }
      for (const name of names) {
        if (!/^[a-f0-9]{32}\.json$/.test(name)) continue;
        let session;
        try { session = JSON.parse(await fs.readFile(path.join(reviewsDir, name), 'utf8')); }
        catch { continue; }
        if (isActiveReviewSession(session)) return true;
      }
    }
  }
  return false;
}

export async function updateReviewSession(runDir, targetId, sessionId, update, initial = null) {
  const file = path.join(runDir, '05_final', 'editor', targetId, 'reviews', `${sessionId}.json`);
  const previous = reviewSessionQueues.get(file) ?? Promise.resolve();
  let release;
  const current = new Promise(resolve => { release = resolve; });
  const queued = previous.then(() => current);
  reviewSessionQueues.set(file, queued);
  await previous;
  try {
    // readReviewSession already applies the legacy filter, so any mutating write persists it back.
    const session = await readReviewSession(runDir, targetId, sessionId) ?? initial;
    if (!session) return null;
    const before = JSON.stringify(session);
    const updated = await update(session);
    if (JSON.stringify(updated) !== before) await writeReviewSession(runDir, targetId, updated);
    return updated;
  } finally {
    release();
    if (reviewSessionQueues.get(file) === queued) reviewSessionQueues.delete(file);
  }
}

export function parseStructuredOutput(output, section) {
  let value;
  try { value = JSON.parse(output); } catch { return { valid: false, reason: 'レビュー結果を読み取れませんでした' }; }
  return validateReviewResult(value, section);
}

export function sessionIdFor(runId, targetId, section) { return sha(`${runId}\0${targetId}\0${section.section_id}\0${section.section_sha}`).slice(0, 32); }

export async function handleReviewApi({ req, res, apiPath, runDir, targets, currentDraft, saveDraft, readBody, send, slug, proposalOptions, activity = null, briefFor = async () => ({ count: 0, text: '' }) }) {
  if (!apiPath.startsWith('/api/reviews')) return false;
  const agent = resolveAgent();
  if (req.method === 'GET' && apiPath === '/api/reviews/enabled') return send(res, 200, { enabled: Boolean(agent), agent: agent?.name ?? null });
  if (!agent) return send(res, 503, { error: 'Agent API is not configured', code: 'agent_unconfigured' });
  const targetId = new URL(req.url, `http://${req.headers.host}`).searchParams.get('target') || '';
  const target = targets.get(targetId);
  if (!target) return send(res, 404, { error: 'Unknown target' });
  const current = async () => currentDraft(runDir, target);
  const sectionFor = async (state, sectionId) => reviewSections(state.markdown).find(section => section.section_id === sectionId);
  if (req.method === 'GET' && apiPath === '/api/reviews/sections') {
    const draft = await current();
    return send(res, 200, { revision: draft.revision, sections: reviewSections(draft.state.markdown).map(({ index, heading, section_id, section_sha }) => ({ index, heading, section_id, section_sha })) });
  }
  const refreshSessionState = async latest => {
    if (!latest.runId || ['failed', 'cancelled', 'interrupted', 'discarded'].includes(latest.status) || (['completed', 'succeeded'].includes(latest.status) && latest.result)) return latest;
    const runId = latest.runId;
    const status = await agent.get(runId);
    if (latest.runId !== runId || latest.status === 'discarded') return latest;
    const nextStatus = status.status ?? latest.status;
    const turn = latest.turns?.find(item => item.runId === runId);
    if (turn) turn.status = nextStatus;
    latest.status = nextStatus;
    if (['completed', 'succeeded'].includes(nextStatus)) {
      const output = typeof status.output === 'string' ? status.output : '';
      const section = { section_id: latest.section_id, section_sha: latest.section_sha, content: latest.section_content };
      const checked = parseStructuredOutput(output, section);
      latest.result = checked.valid ? { state: 'valid', findings: checked.findings } : { state: 'invalid', reason: checked.reason };
    } else if (['failed', 'cancelled', 'interrupted'].includes(nextStatus)) {
      // Keep the kind of failure, so the writer reads "log in" instead of only "failed". The agent's own words are not kept.
      latest.result = { state: 'failed', ...runFailure(status) };
    }
    return latest;
  };
  // review_ready is logged once per started review, after the session that says so has been saved.
  let ready = null;
  const refreshState = async latest => {
    ready = null;
    const wasValid = latest.result?.state === 'valid';
    const next = await refreshSessionState(latest);
    if (activity && !wasValid && next.result?.state === 'valid' && !next.readyLogged) { next.readyLogged = true; ready = next.result.findings.length; }
    return next;
  };
  const noteReady = () => { if (ready !== null) activity.record('review_ready', { findings: ready }); ready = null; };
  const refresh = async session => { const saved = await updateReviewSession(runDir, targetId, session.id, refreshState); noteReady(); return saved ?? session; };
  if (req.method === 'GET' && apiPath === '/api/reviews/session') {
    const draft = await current();
    const section = await sectionFor(draft.state, new URL(req.url, `http://${req.headers.host}`).searchParams.get('sectionId'));
    if (!section) return send(res, 404, { error: 'Unknown section' });
    // The newest review of this section decides: cancelling it hides every older one instead of letting one reappear.
    // Reviews of the text as it is now come first; reviews of other revisions only count when there is none.
    const dir = path.join(runDir, '05_final', 'editor', targetId, 'reviews');
    let newest = null;
    try {
      for (const name of await fs.readdir(dir)) {
        if (!name.endsWith('.json') || !/^[a-f0-9]{32}/.test(name)) continue;
        const candidate = JSON.parse(await fs.readFile(path.join(dir, name), 'utf8'));
        if (candidate.section_id !== section.section_id) continue;
        const rank = item => item.section_sha === section.section_sha ? 1 : 0;
        if (!newest || rank(candidate) > rank(newest) || (rank(candidate) === rank(newest) && candidate.createdAt > newest.createdAt)) newest = candidate;
      }
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
    if (!newest || newest.status === 'discarded') return send(res, 200, null);
    return send(res, 200, { ...(await refresh(newest)), stale: newest.section_sha !== section.section_sha });
  }
  if (req.method === 'POST' && apiPath === '/api/reviews/start') {
    const body = await readBody(req), draft = await current();
    if (typeof body.baseRevision !== 'string' || body.baseRevision !== draft.revision) return send(res, 409, { error: '本文が変わっています', code: 'stale' });
    const section = await sectionFor(draft.state, body.sectionId);
    if (!section) return send(res, 404, { error: 'Unknown section' });
    const id = sessionIdFor(path.basename(runDir), targetId, section);
    const instruction = REVIEW_INSTRUCTION;
    const brief = await briefFor(target);
    let responseStatus = 202;
    const initial = { id, targetId, section_id: section.section_id, section_sha: section.section_sha, section_content: section.content, heading: section.heading, conversationKey: `bragi-review-${id}`, runId: null, status: 'queued', result: null, decisions: [], turns: [], attempt: 0, createdAt: new Date().toISOString() };
    const session = await updateReviewSession(runDir, targetId, id, async latest => {
      latest = await refreshState(latest);
      // A review that finished with every proposal decided (or none to decide) is over; asking again starts a new one.
      const settled = latest.result?.state === 'valid' && (latest.result.findings ?? []).every(finding => latest.decisions.some(item => item.findingId === finding.finding_id));
      // A session that followed an accepted edit carries a different revision; after an undo it must not be handed back for the original one.
      if (latest.runId && latest.section_sha === section.section_sha && !(settled || ['failed', 'cancelled', 'interrupted', 'discarded'].includes(latest.status) || latest.result?.state === 'invalid')) { responseStatus = 200; return latest; }
      const attempt = (latest.attempt ?? 0) + 1;
      // A retry starts a fresh conversation, so an agent that replays history does not see the failed answer.
      const retryKey = attempt === 1 ? `bragi-review-${id}` : `bragi-review-${id}-a${attempt}`;
      const launched = await agent.start({ input: reviewInput(withJudgments(instruction, brief), section), idempotencyKey: attempt === 1 ? `bragi-review-${id}` : `bragi-review-${id}-retry-${attempt}`, conversationKey: retryKey });
      return { ...latest, id, targetId, section_id: section.section_id, section_sha: section.section_sha, section_content: section.content, heading: section.heading, conversationKey: retryKey, runId: launched.runId, status: launched.status, startedAt: new Date().toISOString(), result: null, decisions: [], turns: [], attempt, readyLogged: false, judgments: brief.count, createdAt: new Date().toISOString() };
    }, initial);
    noteReady();
    if (responseStatus === 202) {
      activity?.record('review_start');
      if (brief.count > 0) activity?.record('judgment_applied', { count: brief.count, via: 'review' });
    }
    return send(res, responseStatus, session);
  }
  const sessionMatch = apiPath.match(/^\/api\/reviews\/([a-f0-9]{32})(?:\/(events|apply|discard|talk|propose))?$/);
  if (!sessionMatch) return send(res, 404, { error: 'Not found' });
  const [, id, action] = sessionMatch;
  let session = await readReviewSession(runDir, targetId, id);
  if (!session) return send(res, 404, { error: 'Review session not found' });
  if (req.method === 'GET' && !action) return send(res, 200, await refresh(session));
  if (req.method === 'GET' && action === 'events') {
    // Agents without a live stream answer 204, which tells EventSource not to reconnect; the client polls instead.
    if (!agent.events) { res.writeHead(204); res.end(); return true; }
    const result = await agent.events(session.runId, req.headers['last-event-id'], res);
    return result.status === 200 ? true : send(res, result.status, { error: 'Agent event stream unavailable' });
  }
  if (req.method === 'POST' && action === 'apply') {
    const body = await readBody(req);
    if (body.text !== undefined && (typeof body.text !== 'string' || (body.text !== '' && !body.text.trim()) || body.text.length > MAX_WRITTEN)) return send(res, 400, { error: `Expected an empty string or 1-${MAX_WRITTEN} characters of text` });
    let outcome;
    try {
      await updateReviewSession(runDir, targetId, id, async latest => {
        if (latest.result?.state !== 'valid') { outcome = { status: 409, body: { error: '使えるレビュー結果がありません' } }; return latest; }
        const finding = latest.result.findings.find(item => item.finding_id === body.findingId);
        if (!finding || latest.decisions.some(item => item.findingId === finding.finding_id) || latest.status === 'discarded') { outcome = { status: 404, body: { error: 'Finding unavailable' } }; return latest; }
        const draft = await current();
        let applied;
        try { applied = applyFinding(draft.state.markdown, finding, body.text); }
        catch (error) {
          if (error.status !== 409) throw error;
          // The session still matches the document, so only this proposal fell behind (an accepted edit rewrote its quote): block just that card.
          const live = reviewSections(draft.state.markdown).find(item => item.section_id === finding.section_id);
          const scope = error.scope === 'section' && live && live.section_sha === latest.section_sha ? 'quote' : error.scope;
          outcome = { status: 409, body: { error: error.message, code: 'stale', scope } }; return latest;
        }
        const state = { ...draft.state, markdown: applied.markdown };
        const saved = await saveDraft(target, state, draft.revision);
        if (!saved.saved) { outcome = { status: 409, body: { error: '本文が変わっています', code: 'stale', revision: saved.revision } }; return latest; }
        latest.decisions.push({ findingId: finding.finding_id, action: 'applied', ...(body.text !== undefined && body.text !== finding.proposal ? { text: body.text } : {}), at: new Date().toISOString() });
        // The session follows the writer's own edit; the next /session lookup finds it by section and revision.
        // If the new text no longer parses into the same section (e.g. a proposal that added a heading), there is nothing to follow: the session goes stale as before.
        if (applied.section) {
          latest.section_sha = applied.section.section_sha;
          latest.section_content = applied.section.content;
          latest.result = { ...latest.result, findings: rebaseFindings(latest.result.findings, latest.decisions, applied.section) };
        }
        // The answer carries the session and whether it can still follow the text, so the panel needs no second read that could race with the section lookup.
        outcome = { status: 200, body: { revision: saved.revision, markdown: state.markdown, session: latest, stale: !applied.section } };
        return latest;
      });
    } catch (error) { if (error.status === 409) return send(res, 409, { error: error.message, code: 'stale' }); throw error; }
    if (outcome?.status === 200) activity?.record('finding_apply');
    return send(res, outcome?.status ?? 404, outcome?.body ?? { error: 'Review session not found' });
  }
  if (req.method === 'POST' && action === 'discard') {
    const body = await readBody(req);
    let discarded = 0;
    const noteDiscarded = () => { for (let i = 0; i < discarded; i++) activity?.record('finding_discard'); };
    if (body.discardAll === true) {
      let running = null;
      session = await updateReviewSession(runDir, targetId, id, latest => {
        discarded = 0;
        // A review thrown away while the agent still works on it is stopped, not left to run out its time.
        running = latest.runId && !latest.result && !['failed', 'cancelled', 'interrupted', 'discarded'].includes(latest.status) ? latest.runId : null;
        latest.status = 'discarded';
        const open = (latest.result?.findings ?? []).filter(item => !latest.decisions.some(decision => decision.findingId === item.finding_id));
        latest.decisions.push(...open.map(item => ({ findingId: item.finding_id, action: 'discarded', bulk: true, at: new Date().toISOString() })));
        discarded = open.length;
        return latest;
      });
      if (running) await agent.cancel(running).catch(() => {});
      noteDiscarded();
      return send(res, 200, session);
    }
    if (!session.result?.findings?.some(item => item.finding_id === body.findingId)) return send(res, 404, { error: 'Finding unavailable' });
    // Why it was set aside is optional; it is kept with the decision for the judgments that follow.
    const reason = typeof body.reason === 'string' ? body.reason.trim().slice(0, 500) : '';
    session = await updateReviewSession(runDir, targetId, id, latest => {
      discarded = 0;
      if (!latest.result?.findings?.some(item => item.finding_id === body.findingId) || latest.decisions.some(item => item.findingId === body.findingId)) return latest;
      latest.decisions.push({ findingId: body.findingId, action: 'discarded', ...(reason ? { reason } : {}), at: new Date().toISOString() });
      discarded = 1;
      return latest;
    });
    noteDiscarded();
    return send(res, 200, session);
  }
  if (req.method === 'POST' && action === 'talk') {
    const body = await readBody(req);
    if (typeof body.message !== 'string' || !body.message.trim() || body.message.length > 4000) return send(res, 400, { error: 'Message must be 1-4000 characters' });
    let rejected = false;
    session = await updateReviewSession(runDir, targetId, id, async latest => {
      if (latest.status === 'discarded') { rejected = true; return latest; }
      const turn = latest.turns.length;
      const launched = await agent.start({ input: reviewInput(`Continue the review conversation. The reviewed section is fixed to sha ${latest.section_sha}. Respond with the structured review JSON contract, and include any reply in rationale. ${replacementInstruction('proposal')} User: ${body.message}`, { heading: latest.heading, section_id: latest.section_id, section_sha: latest.section_sha, content: latest.section_content }), idempotencyKey: `bragi-review-${id}-a${latest.attempt}-talk-${turn}`, conversationKey: latest.conversationKey });
      latest.turns.push({ message: body.message, runId: launched.runId, status: launched.status, at: new Date().toISOString() });
      latest.runId = launched.runId; latest.status = launched.status; latest.startedAt = new Date().toISOString(); latest.result = null;
      return latest;
    });
    if (rejected) return send(res, 409, { error: 'Review session was discarded' });
    return send(res, 202, session);
  }
  if (req.method === 'POST' && action === 'propose') {
    const body = await readBody(req);
    const finding = session.result?.findings?.find(item => item.finding_id === body.findingId);
    if (!finding || !finding.decision_required || typeof body.answer !== 'string' || !body.answer.trim() || !session.turns?.some(turn => turn.runId === session.runId && ['completed', 'succeeded'].includes(turn.status))) return send(res, 400, { error: '相談のあとに、あなたの回答が必要です' });
    if (!proposalOptions) return send(res, 503, { error: 'Proposal storage is not configured' });
    const { proposeDecisionFor } = await import('@wle/core');
    const result = await proposeDecisionFor(proposalOptions, { slug: `${slug}-review-${finding.finding_id.toLowerCase()}`, proposed_by: 'Bragi review', body: body.answer.trim(), kind: 'phrasing', source: withArticleTitle(`drafts/${slug}/review-${id}.md#${finding.finding_id}`, target.title), scope: 'draft', draft: slug, check: { type: 'none' } });
    session = await updateReviewSession(runDir, targetId, id, latest => {
      latest.decisions.push({ findingId: finding.finding_id, action: 'proposed', proposalId: result.proposal.meta.id, created: result.created, at: new Date().toISOString() });
      return latest;
    });
    return send(res, 200, { created: result.created, proposal: result.proposal.meta });
  }
  return send(res, 404, { error: 'Not found' });
}
