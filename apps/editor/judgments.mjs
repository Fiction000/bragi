// Judgments distilled at finish (T0 of the growth loop).
// After the writer finishes, the blocks they changed are paired and an agent proposes 0-3 judgments the next draft
// should keep. Each one is written as a PROPOSAL (proposed_by: Bragi); only a person adopts it into the ledger, from
// the finish screen or the proposals page. The result is kept in 05_final/editor/<target>/judgments.json so a reload
// shows the same thing and a failure can be retried. The finish itself never waits for or depends on this.
import { promises as fs } from 'node:fs';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { collectReviewFeedback } from './review.mjs';
import { storedTitle, withArticleTitle } from './src/provenance.mjs';
import { cliEnv } from './providers/child-env.mjs';
import { ProviderError, failureFields, isErrorKind, kindFromText } from './providers/errors.mjs';
import { buildDistillPrompt, createExample, editPairs, examplesDirFor, loadLedger, loadProposals, parseDistillOutput, proposeDecision, proposalsDirFor, today } from '@wle/core';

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
async function knownFor(ledgerDir, proposalsDir, medium, draft) {
  const fits = m => m.scope === 'global' || (m.scope === 'medium' && m.medium === medium) || (m.scope === 'draft' && m.draft === draft);
  const { decisions } = await loadLedger(ledgerDir);
  const { proposals } = await loadProposals(proposalsDir);
  return [
    ...decisions.filter(d => d.meta.status === 'active' && fits(d.meta)).map(d => ({ id: d.meta.id, status: 'active', scope: d.meta.scope, medium: d.meta.medium, body: d.body })),
    ...proposals.filter(p => p.meta.status === 'pending' && fits(p.meta)).map(p => ({ id: p.meta.id, status: 'pending', scope: p.meta.scope, medium: p.meta.medium, body: p.body })),
  ];
}

async function distill({ file, runDir, draftsRoot, target, draft, ledgerDir, proposalsDir, agent, activity = null, sourceMarkdown, finalMarkdown, notes }) {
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
    const known = await knownFor(ledgerDir, proposalsDir, target.medium, draft);
    const prompt = buildDistillPrompt({ pairs, known, slug: draft, medium: target.medium, notes: notes.map(n => (typeof n === 'string' ? n : n?.text ?? n?.body ?? '')).filter(Boolean), reviews });
    const said = await agent(prompt);
    let out;
    try { out = parseDistillOutput(said, { pairIds: [...pairs.map(p => p.id), ...reviews.map(r => r.id)], knownIds: known.map(k => k.id) }); }
    catch { throw new ProviderError('parse', agent.provider); }
    // runDir is a real path; a drafts root behind a symlink (macOS /var -> /private/var) must be one too, or the source climbs out with ../
    const source = path.relative(await fs.realpath(draftsRoot).catch(() => draftsRoot), runDir).split(path.sep).join('/');
    const candidates = [];
    for (const [i, c] of out.candidates.entries()) {
      const input = {
        proposed_by: 'Bragi', scope: c.scope, medium: c.scope === 'medium' ? target.medium : null, draft: null,
        kind: c.kind, source: withArticleTitle(`drafts/${source}/${target.id}#${c.evidence.join(',')}`, target.title), body: c.rule,
      };
      // A later version of the same article may already hold this id with another text: take the next free one.
      let proposal;
      for (let n = 1; !proposal; n++) {
        const slug = `${draft.slice(0, 60)}-finish-${i + 1}${n > 1 ? `-${n}` : ''}`;
        try { ({ proposal } = await proposeDecision(proposalsDir, ledgerDir, { ...input, slug }, today())); }
        catch (e) { if (e.status !== 409 || n >= 9) throw e; }
      }
      if (candidates.some(x => x.proposalId === proposal.meta.id)) continue;
      candidates.push({ proposalId: proposal.meta.id, scope: proposal.meta.scope, medium: proposal.meta.medium, kind: proposal.meta.kind, rule: proposal.body, why: c.why, evidence: c.evidence.map(id => byId.get(id)) });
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
  running.set(file, distill({ ...options, file })
    .catch(error => console.error('judgments: could not save the result', error))
    .finally(() => running.delete(file)));
  return 'started';
}

/** The saved result with each candidate's current proposal status (pending / adopted / rejected). */
export async function readJudgments(runDir, targetId, proposalsDir) {
  const file = fileFor(runDir, targetId);
  const saved = await readJson(file);
  if (!saved) return null;
  // "working" with no job in this process: the server stopped mid-run (only this process runs jobs for its drafts).
  if (saved.status === 'working' && !running.has(file)) return { status: 'failed', draft: saved.draft, startedAt: saved.startedAt, error: 'interrupted: the editor stopped while the agent was working', errorCode: 'cancelled' };
  // A failure saved by an older version kept the agent's own words: read back only its kind, never that text.
  if (saved.status === 'failed' && !isErrorKind(saved.errorCode)) return { status: 'failed', draft: saved.draft, startedAt: saved.startedAt, ...failureFields(new ProviderError('unknown')) };
  if (saved.status !== 'done' || !saved.candidates?.length) return saved;
  const { proposals } = await loadProposals(proposalsDir);
  const status = new Map(proposals.map(p => [p.meta.id, p.meta]));
  return { ...saved, candidates: saved.candidates.map(c => ({ ...c, status: status.get(c.proposalId)?.status ?? 'missing', adoptedAs: status.get(c.proposalId)?.adopted_as ?? null })) };
}

const MAX_KEPT_EVIDENCE = 5;

/**
 * When a finish-screen proposal is adopted, its Before → After evidence is kept as golden examples linked to the new decision.
 * The evidence is read from the article's own judgments.json (found through the proposal's source), never from the request.
 * Best effort: anything missing or unreadable means no example, and the adoption stands either way.
 */
export async function keepAdoptedEvidence({ draftsRoot, ledgerDir, proposal, decision }) {
  let source, candidate, evidence;
  try {
    if (!draftsRoot || !ledgerDir) return [];
    source = proposal.meta.source.replace(/\s*\(title:[^)]*\)\s*$/, '');
    const m = /^drafts\/(.+)\/([^/#]+)#[A-Za-z0-9,]+$/.exec(source);
    if (!m || m[1].split('/').some(part => part === '..' || part === '.' || part === '')) return [];
    const root = await fs.realpath(draftsRoot).catch(() => path.resolve(draftsRoot));
    const file = path.resolve(root, m[1], '05_final', 'editor', m[2], FILE);
    const rel = path.relative(root, file);
    if (rel.startsWith('..') || path.isAbsolute(rel)) return [];
    const saved = await readJson(file);
    candidate = saved?.candidates?.find(c => c.proposalId === proposal.meta.id);
    evidence = (candidate?.evidence ?? []).filter(e => e && typeof e.before === 'string' && typeof e.after === 'string' && e.review !== 'dismissed' && e.before.trim() !== e.after.trim());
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
        scope: d.scope, medium: d.medium, draft: d.draft, decided_by: d.decided_by, decided_at: d.decided_at,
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

/**
 * The Claude Code CLI as the agent: one isolated call (no settings, MCP, skills or tools), prompt on stdin.
 * BRAGI_DISTILL=claude turns it on; BRAGI_DISTILL_MODEL picks the model (default: the CLI's own).
 */
export const claudeArgs = model => ['-p', ...(model ? ['--model', model] : []), '--output-format', 'json', '--max-turns', '1', '--tools', '', '--setting-sources', '', '--strict-mcp-config', '--disable-slash-commands', '--system-prompt', 'Return only the JSON the user asks for.'];

/** cmd.exe joins arguments with spaces and drops empty ones: quote anything that is not a plain word. */
export const forWindowsShell = args => args.map(a => (/^[\w\-.:/\\=]+$/.test(a) ? a : `"${a.replace(/"/g, '""')}"`));

// With pictures the prompt goes in as one stream-json user message, which carries image blocks; the tools stay off.
const streamArgs = argv => [...argv.flatMap((arg, i) => (argv[i - 1] === '--output-format' ? ['stream-json'] : [arg])), '--verbose', '--input-format', 'stream-json'];
function lastResult(stdout) {
  const result = stdout.trim().split('\n').map(line => { try { return JSON.parse(line); } catch { return null; } }).filter(event => event?.type === 'result').at(-1);
  if (!result) throw new Error('no result event');
  return result;
}

const CLAUDE = 'claude-cli';
// cmd.exe answers 9009, and says so, when the command it was asked to start does not exist.
const NOT_FOUND_ON_WINDOWS = /is not recognized as an internal or external command/i;

/**
 * Failures are ProviderErrors of a fixed message: the CLI's stdout and stderr are read only to tell its kind
 * (not logged in, rate limited, …). Its environment is the allow-list in providers/child-env.mjs, never Bragi's keys.
 */
export function claudeCliAgent({ command = 'claude', model = '', args, timeoutMs = 300_000, env = process.env } = {}) {
  const plainArgv = args ?? claudeArgs(model);
  // On Windows the CLI is usually a .cmd shim, which Node only starts through cmd.exe; a real .exe is started directly.
  const shell = process.platform === 'win32' && !/\.exe$/i.test(command);
  // cmd.exe would still read these inside quotes; the command and model come from settings, so refuse rather than escape.
  if (shell && [command, ...plainArgv].some(a => /["%&|<>^!]/.test(a))) throw new Error('BRAGI_CLAUDE_BIN and BRAGI_DISTILL_MODEL may not contain " % & | < > ^ ! on Windows');
  const complete = (prompt, { images = [] } = {}) => new Promise((resolve, reject) => {
    // Read at each call, not once: the environment it comes from may change while the editor runs.
    const childEnv = cliEnv(env, ['CLAUDE_CONFIG_DIR']);
    const argv = images.length ? streamArgs(plainArgv) : plainArgv;
    let settled = false;
    const done = (fn, v) => { if (!settled) { settled = true; clearTimeout(timer); fn(v); } };
    const failed = kind => done(reject, new ProviderError(kind, CLAUDE));
    const child = shell
      ? spawn(forWindowsShell([command])[0], forWindowsShell(argv), { stdio: ['pipe', 'pipe', 'pipe'], cwd: process.env.TMPDIR || undefined, env: childEnv, shell: true })
      : spawn(command, argv, { stdio: ['pipe', 'pipe', 'pipe'], cwd: process.env.TMPDIR || undefined, env: childEnv });
    let stdout = '', stderr = '';
    // Through cmd.exe, child.kill() would stop only cmd.exe and leave the CLI running: end the whole tree.
    const stop = () => (shell && child.pid ? spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' }).on('error', () => child.kill()) : child.kill());
    const timer = setTimeout(() => { stop(); failed('timeout'); }, timeoutMs);
    child.stdout.on('data', d => { stdout += d; });
    child.stderr.on('data', d => { stderr += d; });
    // A CLI that exits before reading the prompt breaks the pipe; the exit code below says why.
    child.stdin.on('error', () => {});
    child.on('error', e => failed(e.code === 'ENOENT' ? 'not_installed' : 'unknown'));
    child.on('close', code => {
      if (code !== 0) {
        // Read for its kind only: a logged-out CLI says so on stdout and exits 1.
        if (shell && (code === 9009 || NOT_FOUND_ON_WINDOWS.test(stderr))) return failed('not_installed');
        return failed(kindFromText(`${stdout}\n${stderr}`));
      }
      let data;
      try { data = images.length ? lastResult(stdout) : JSON.parse(stdout); } catch { return failed('parse'); }
      if (data?.is_error) return failed(kindFromText(String(data.result ?? '')));
      if (data?.stop_reason === 'refusal') return failed('refused');
      if (data?.stop_reason === 'max_tokens') return failed('truncated');
      if (typeof data?.subtype === 'string' && data.subtype.startsWith('error')) return failed(data.subtype === 'error_max_turns' ? 'truncated' : 'unknown');
      done(resolve, String(data?.result ?? ''));
    });
    child.stdin.end(images.length ? `${JSON.stringify({ type: 'user', message: { role: 'user', content: [...images.map(image => ({ type: 'image', source: { type: 'base64', media_type: image.mediaType, data: image.data } })), { type: 'text', text: prompt }] } })}\n` : prompt);
  });
  complete.provider = CLAUDE;
  return complete;
}

export function distillFromEnv(env = process.env) {
  return env.BRAGI_DISTILL === 'claude' ? claudeCliAgent({ command: env.BRAGI_CLAUDE_BIN || 'claude', model: env.BRAGI_DISTILL_MODEL || '', env }) : null;
}
