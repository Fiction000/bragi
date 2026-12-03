// Judgments distilled at finish (T0 of the growth loop).
// After the writer finishes, the blocks they changed are paired and an agent proposes 0-3 judgments the next draft
// should keep. Each one is written as a PROPOSAL (proposed_by: Bragi); only a person adopts it into the ledger, from
// the finish screen or the proposals page. The result is kept in 05_final/editor/<target>/judgments.json so a reload
// shows the same thing and a failure can be retried. The finish itself never waits for or depends on this.
import { promises as fs } from 'node:fs';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { buildDistillPrompt, editPairs, loadLedger, loadProposals, parseDistillOutput, proposeDecision, proposalsDirFor, today } from '@wle/core';

const FILE = 'judgments.json';
const running = new Map();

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

async function distill({ file, runDir, draftsRoot, target, draft, ledgerDir, proposalsDir, agent, sourceMarkdown, finalMarkdown, notes }) {
  const startedAt = new Date().toISOString();
  try {
    const pairs = editPairs(sourceMarkdown, finalMarkdown);
    const byId = new Map(pairs.map(p => [p.id, p]));
    if (!pairs.length) return await writeJson(file, { status: 'done', draft, startedAt, finishedAt: new Date().toISOString(), pairs: 0, candidates: [], recurrence: [] });
    const known = await knownFor(ledgerDir, proposalsDir, target.medium, draft);
    const prompt = buildDistillPrompt({ pairs, known, slug: draft, medium: target.medium, notes: notes.map(n => (typeof n === 'string' ? n : n?.text ?? n?.body ?? '')).filter(Boolean) });
    const out = parseDistillOutput(await agent(prompt), { pairIds: pairs.map(p => p.id), knownIds: known.map(k => k.id) });
    const source = path.relative(draftsRoot, runDir).split(path.sep).join('/');
    const candidates = [];
    for (const [i, c] of out.candidates.entries()) {
      const input = {
        proposed_by: 'Bragi', scope: c.scope, medium: c.scope === 'medium' ? target.medium : null, draft: null,
        kind: c.kind, source: `drafts/${source}/${target.id}#${c.evidence.join(',')}`, body: c.rule,
      };
      // A later version of the same article may already hold this id with another text: take the next free one.
      let proposal;
      for (let n = 1; !proposal; n++) {
        const slug = `${draft.slice(0, 60)}-finish-${i + 1}${n > 1 ? `-${n}` : ''}`;
        try { ({ proposal } = await proposeDecision(proposalsDir, ledgerDir, { ...input, slug }, today())); }
        catch (e) { if (e.status !== 409 || n >= 9) throw e; }
      }
      candidates.push({ proposalId: proposal.meta.id, scope: proposal.meta.scope, medium: proposal.meta.medium, kind: proposal.meta.kind, rule: proposal.body, why: c.why, evidence: c.evidence.map(id => byId.get(id)) });
    }
    const knownById = new Map(known.map(k => [k.id, k]));
    const recurrence = out.recurrence.map(r => ({ id: r.id, body: knownById.get(r.id).body, known: knownById.get(r.id).status, evidence: r.evidence.map(id => byId.get(id)) }));
    await writeJson(file, { status: 'done', draft, startedAt, finishedAt: new Date().toISOString(), pairs: pairs.length, candidates, recurrence });
  } catch (error) {
    await writeJson(file, { status: 'failed', draft, startedAt, error: String(error?.message ?? error).slice(0, 500) });
  }
}

/**
 * Start distilling in the background (one at a time per target). Resolves once "working" is on disk, so a read right
 * after never sees the previous result; false when one is already running.
 */
export async function startDistill(options) {
  const file = fileFor(options.runDir, options.target.id);
  if (running.has(file)) return false;
  running.set(file, null);
  try { await writeJson(file, { status: 'working', draft: options.draft, startedAt: new Date().toISOString() }); }
  catch (e) { running.delete(file); throw e; }
  running.set(file, distill({ ...options, file }).finally(() => running.delete(file)));
  return true;
}

/** The saved result with each candidate's current proposal status (pending / adopted / rejected). */
export async function readJudgments(runDir, targetId, proposalsDir) {
  const saved = await readJson(fileFor(runDir, targetId));
  if (!saved) return null;
  if (saved.status !== 'done' || !saved.candidates?.length) return saved;
  const { proposals } = await loadProposals(proposalsDir);
  const status = new Map(proposals.map(p => [p.meta.id, p.meta]));
  return { ...saved, candidates: saved.candidates.map(c => ({ ...c, status: status.get(c.proposalId)?.status ?? 'missing', adoptedAs: status.get(c.proposalId)?.adopted_as ?? null })) };
}

export const judgmentsProposalsDir = (ledgerDir, proposalsDir) => proposalsDir ?? proposalsDirFor(ledgerDir);

/**
 * The Claude Code CLI as the agent: one isolated call (no settings, MCP, skills or tools), prompt on stdin.
 * BRAGI_DISTILL=claude turns it on; BRAGI_DISTILL_MODEL picks the model (default: the CLI's own).
 */
export function claudeCliAgent({ command = process.env.BRAGI_CLAUDE_BIN || 'claude', model = process.env.BRAGI_DISTILL_MODEL || '', timeoutMs = 300_000 } = {}) {
  return prompt => new Promise((resolve, reject) => {
    const child = spawn(command, ['-p', ...(model ? ['--model', model] : []), '--output-format', 'json', '--max-turns', '1', '--tools', '', '--setting-sources', '', '--strict-mcp-config', '--disable-slash-commands', '--system-prompt', 'Return only the JSON the user asks for.'], { stdio: ['pipe', 'pipe', 'pipe'], cwd: process.env.TMPDIR || undefined, shell: process.platform === 'win32' });
    let stdout = '', stderr = '';
    const timer = setTimeout(() => { child.kill(); reject(new Error('the agent took too long')); }, timeoutMs);
    child.stdout.on('data', d => { stdout += d; });
    child.stderr.on('data', d => { stderr += d; });
    child.on('error', e => { clearTimeout(timer); reject(new Error(`could not start ${command}: ${e.message}`)); });
    child.on('close', code => {
      clearTimeout(timer);
      if (code !== 0) return reject(new Error(`${command} exited with ${code}: ${(stderr || stdout).slice(-300)}`));
      try {
        const data = JSON.parse(stdout);
        if (data.is_error) return reject(new Error(String(data.result ?? 'agent error').slice(0, 300)));
        resolve(String(data.result ?? ''));
      } catch { reject(new Error('the agent returned something that is not JSON')); }
    });
    child.stdin.end(prompt);
  });
}

export function distillFromEnv(env = process.env) {
  return env.BRAGI_DISTILL === 'claude' ? claudeCliAgent() : null;
}
