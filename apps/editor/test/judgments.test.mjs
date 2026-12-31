// Judgments distilled at finish (T0): finishing an edited draft asks the agent for 0-3 judgments, writes them as
// proposals (never into the ledger), and the person adopts one with the scope they choose.
import { test } from 'node:test';
import { promises as fs } from 'node:fs';
import assert from 'node:assert/strict';
import { cp, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createDecision, getContext, proposeDecision } from '@wle/core';
import { createEditorServer } from '../server.mjs';
import { collectReviewFeedback, writeReviewSession } from '../review.mjs';
import { judgmentBrief } from '../brief.mjs';
import { startDistill } from '../judgments.mjs';
import { claudeArgs, claudeCliAgent, forWindowsShell, refuseOnWindowsShell } from '../providers/adapters/claude-cli.mjs';
import { resolveDistill } from '../providers/registry.mjs';
import { runToEnd } from '../providers/runs.mjs';
import { ProviderError } from '../providers/errors.mjs';

const fixture = path.resolve('../../packages/core/test/fixtures/drafts');
let last;
const until = async (fn, ms = 10000) => { const end = Date.now() + ms; for (;;) { const v = await fn(); if (v) return v; if (Date.now() > end) throw new Error(`timed out; last seen ${JSON.stringify(last)}`); await new Promise(r => setTimeout(r, 20)); } };
const list = async dir => { try { return (await readdir(dir)).sort(); } catch { return []; } };

async function setup({ distill, ledger = true } = {}) {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'wle-judg-'));
  const drafts = path.join(tmp, 'drafts'), led = path.join(tmp, 'ledger'), prop = path.join(tmp, 'proposals');
  await cp(fixture, drafts, { recursive: true });
  await createDecision(led, { id: 'D-2026-11-16-pages-q01', scope: 'global', kind: 'phrasing', status: 'active', decided_by: '著者', decided_at: '2026-11-16', source: 'synthetic', body: 'ページ番号を本文に書かない。' });
  await proposeDecision(prop, led, { slug: 'no-negation-tail', proposed_by: 'Bragi', scope: 'medium', medium: 'エッセイ', kind: 'phrasing', source: 'synthetic', body: '打ち消しの一文を足さない。' }, '2026-11-15');
  const server = await createEditorServer({ draftsRoot: drafts, port: 0, github: null, taskNotesDir: null, ledgerDir: ledger ? led : null, distill });
  const origin = `http://127.0.0.1:${server.address().port}`;
  const api = (url, init = {}) => fetch(origin + url, { ...init, headers: { ...(init.body ? { 'content-type': 'application/json', origin } : {}), ...init.headers } });
  const run = (await (await api('/api/dashboard')).json()).drafts.find(d => d.slug === 'editing-sample').editorRuns[0];
  const r = p => `/r/${run.key}${p}`;
  const finish = async (edit = md => `## TL;DR\n\n${md}\n\n単一の年に絞ることはできません。`, after = md => `## この記事でわかること\n\n${md}`) => {
    const first = await (await api(r('/api/drafts/editing-v1'))).json();
    // the agent's draft is the source; the writer's edit is what is saved
    const src = first.sourceMarkdown;
    await (await import('node:fs/promises')).writeFile(path.join(drafts, 'editing-sample/editor-run/05_final/e.md'), edit(src));
    const fresh = await (await api(r('/api/drafts/editing-v1'))).json();
    const put = await api(r('/api/drafts/editing-v1'), { method: 'PUT', body: JSON.stringify({ state: { markdown: after(src), notes: [] }, baseRevision: fresh.revision }) });
    assert.equal(put.status, 200);
    const saved = await (await api(r('/api/drafts/editing-v1'))).json();
    return api(r('/api/drafts/editing-v1/finish'), { method: 'POST', body: JSON.stringify({ baseRevision: saved.revision }) });
  };
  return { tmp, drafts, led, prop, api, r, finish, close: async () => { await new Promise(res => server.close(res)); await rm(tmp, { recursive: true, force: true }); } };
}

const answer = {
  candidates: [{ scope: 'medium', kind: 'phrasing', rule: '「TL;DR」とせず「この記事でわかること」と書く。', why: '見出しを日本語に直していた。', evidence: ['E00'] }],
  recurrence: [{ id: 'P-2026-11-15-no-negation-tail', evidence: ['E01'] }],
};

test('finish → judgments: one proposal per candidate, recurrence tied to the known one, the ledger untouched', async () => {
  const prompts = [];
  const t = await setup({ distill: async prompt => { prompts.push(prompt); return JSON.stringify(answer); } });
  try {
    const ledgerBefore = await list(t.led);
    assert.equal((await t.finish()).status, 200);
    const j = await until(async () => { const b = last = await (await t.api(t.r('/api/drafts/editing-v1/judgments'))).json(); return b.status === 'done' && b; });
    assert.equal(prompts.length, 1);
    assert.match(prompts[0], /\[E00\]\nbefore: ## TL;DR\nafter: ## この記事でわかること/);
    assert.match(prompts[0], /D-2026-11-16-pages-q01/);
    assert.match(prompts[0], /P-2026-11-15-no-negation-tail/);
    assert.equal(j.candidates.length, 1);
    const c = j.candidates[0];
    assert.deepEqual([c.scope, c.medium, c.kind, c.rule, c.status], ['medium', 'エッセイ', 'phrasing', '「TL;DR」とせず「この記事でわかること」と書く。', 'pending']);
    assert.deepEqual(c.evidence, [{ id: 'E00', before: '## TL;DR', after: '## この記事でわかること' }]);
    assert.match(c.proposalId, /^P-\d{4}-\d{2}-\d{2}-editing-sample-finish-1$/);
    assert.deepEqual(j.recurrence.map(x => [x.id, x.body, x.evidence.map(e => e.id)]), [['P-2026-11-15-no-negation-tail', '打ち消しの一文を足さない。', ['E01']]]);
    assert.deepEqual(j.draft, 'editing-sample');
    // written as a proposal, nothing in the ledger
    assert.deepEqual(await list(t.led), ledgerBefore);
    const props = (await (await t.api('/api/proposals')).json()).proposals;
    const p = props.find(x => x.meta.id === c.proposalId);
    assert.deepEqual([p.meta.proposed_by, p.meta.status, p.meta.scope, p.meta.medium, p.body], ['Bragi', 'pending', 'medium', 'エッセイ', c.rule]);
    assert.match(p.meta.source, /^drafts\/editing-sample\/editor-run\/editing-v1#E00 \(title: [^)]+\)$/, 'the source stays inside drafts/ even when the drafts root is behind a symlink');

    // adopt with a wider scope: the decision is global and reaches another article's brief
    const ad = await t.api('/api/proposals/adopt', { method: 'POST', body: JSON.stringify({ id: c.proposalId, scope: 'global' }) });
    assert.equal(ad.status, 200);
    const done = await ad.json();
    assert.deepEqual([done.decision.meta.scope, done.decision.meta.medium], ['global', null]);
    // its Before → After evidence is kept as a golden example linked to the decision, outside the ledger's own files
    assert.equal(done.examples.length, 1);
    const ex = done.examples[0];
    assert.deepEqual([ex.scope, ex.medium, ex.linked_decision, ex.before, ex.after, ex.why, ex.status], ['global', null, done.decision.meta.id, '## TL;DR', '## この記事でわかること', '見出しを日本語に直していた。', 'active']);
    assert.match(ex.source, /^drafts\/editing-sample\/editor-run\/editing-v1#E00$/);
    assert.equal(typeof ex.source_title, 'string');
    assert.deepEqual(await list(path.join(t.led, 'examples')), [ex.file]);
    assert.deepEqual((await list(t.led)).filter(n => n.endsWith('.md')), ['D-2026-11-16-pages-q01.md', `${done.decision.meta.id}.md`].sort(), 'the ledger holds decisions only');
    const ctx = await getContext({ draftsRoot: t.drafts, ledgerDir: t.led, taskNotesDir: null, github: null }, 'writing-sample');
    assert.match(ctx, /この記事でわかること/);
    assert.match(ctx, /## 具体的な修正例（Golden Examples: Before → After）[^]*Before:\n> ## TL;DR\n\nAfter:\n> ## この記事でわかること/);
    const again = await (await t.api(t.r('/api/drafts/editing-v1/judgments'))).json();
    assert.equal(again.candidates[0].status, 'adopted');
    // a scope the ledger cannot hold is a 400, not a 500
    assert.equal((await t.api('/api/proposals/adopt', { method: 'POST', body: JSON.stringify({ id: c.proposalId, scope: 'nowhere' }) })).status, 400);
  } finally { await t.close(); }
});

test('finish → judgments: a failing agent leaves the finish done, the error visible, and a retry works', async () => {
  let fail = true;
  const t = await setup({ distill: async () => { if (fail) throw new ProviderError('network', 'anthropic'); return JSON.stringify({ candidates: [], recurrence: [] }); } });
  try {
    assert.equal((await t.finish()).status, 200);
    const failed = await until(async () => { const b = last = await (await t.api(t.r('/api/drafts/editing-v1/judgments'))).json(); return b.status === 'failed' && b; });
    assert.deepEqual([failed.errorCode, failed.provider], ['network', 'anthropic']);
    assert.equal((await (await t.api(t.r('/api/drafts/editing-v1'))).json()).finished, true);
    fail = false;
    assert.equal((await t.api(t.r('/api/drafts/editing-v1/judgments'), { method: 'POST', body: '{}' })).status, 202);
    const done = await until(async () => { const b = last = await (await t.api(t.r('/api/drafts/editing-v1/judgments'))).json(); return b.status === 'done' && b; });
    assert.deepEqual([done.candidates, done.recurrence], [[], []]);
    // a finished, successful result is not re-run
    assert.equal((await t.api(t.r('/api/drafts/editing-v1/judgments'), { method: 'POST', body: '{}' })).status, 409);
  } finally { await t.close(); }
});

test('finish → judgments: off without an agent or a ledger; an unedited finish asks nobody', async () => {
  const off = await setup({ distill: null });
  try {
    assert.equal((await off.finish()).status, 200);
    assert.deepEqual(await (await off.api(off.r('/api/drafts/editing-v1/judgments'))).json(), { status: 'off' });
  } finally { await off.close(); }
  let calls = 0;
  const t = await setup({ distill: async () => { calls++; return '{}'; } });
  try {
    assert.equal((await t.finish(md => md, md => md)).status, 200);
    const b = await until(async () => { const x = last = await (await t.api(t.r('/api/drafts/editing-v1/judgments'))).json(); return x.status === 'done' && x; });
    assert.deepEqual([b.candidates, calls], [[], 0]);
  } finally { await t.close(); }
});

test('the Claude Code CLI arguments survive cmd.exe: empty and spaced ones are quoted on Windows', () => {
  const args = claudeArgs('');
  assert.ok(args.includes('--system-prompt'));
  assert.deepEqual(args.slice(args.indexOf('--tools'), args.indexOf('--tools') + 2), ['--tools', '']);
  const win = forWindowsShell(args);
  assert.deepEqual(win.slice(win.indexOf('--tools'), win.indexOf('--tools') + 2), ['--tools', '""']);
  assert.equal(win[win.indexOf('--system-prompt') + 1], '"Return only the JSON the user asks for."');
  assert.ok(!claudeArgs('').includes('--model'));
  assert.deepEqual(claudeArgs('opus').slice(1, 3), ['--model', 'opus']);
});

test('refuseOnWindowsShell rejects cmd.exe metacharacters and newlines (\\r, \\n) on Windows', () => {
  for (const ch of ['"', '%', '&', '|', '<', '>', '^', '!', '\r', '\n']) {
    assert.throws(() => refuseOnWindowsShell(`claude${ch}calc`, [], 'win32'), /on Windows/, `command with ${JSON.stringify(ch)}`);
    assert.throws(() => refuseOnWindowsShell('claude', ['--model', `opus${ch}calc`], 'win32'), /on Windows/, `argv with ${JSON.stringify(ch)}`);
  }
  // Safe values, direct .exe paths (spawned without cmd.exe), and non-Windows platforms are allowed.
  assert.doesNotThrow(() => refuseOnWindowsShell('claude', claudeArgs('opus'), 'win32'));
  assert.doesNotThrow(() => refuseOnWindowsShell('C:\\Program Files\\claude.exe', ['--model', 'a\nb'], 'win32'));
  assert.doesNotThrow(() => refuseOnWindowsShell('claude', ['--model', 'a\nb'], 'darwin'));
});

test('a CLI that exits before reading the prompt rejects instead of crashing the server', async () => {
  const agent = claudeCliAgent({ command: process.execPath, args: ['-e', 'process.exit(3)'] });
  await assert.rejects(agent('x'.repeat(1 << 20)), { name: 'ProviderError', kind: 'unknown', provider: 'claude-cli' });
  await assert.rejects(claudeCliAgent({ command: path.join(os.tmpdir(), 'no-such-agent-bin') })('x'), { kind: 'not_installed' });
});

test('claudeCliAgent rejects refusal stop_reason and error_* subtypes even when is_error is false', async () => {
  const emit = payload => claudeCliAgent({
    command: process.execPath,
    args: ['-e', `process.stdout.write(${JSON.stringify(JSON.stringify(payload))})`],
  });

  await assert.rejects(
    emit({ is_error: false, stop_reason: 'refusal', result: 'Cannot fulfill this request.' })('x'),
    /refused/i,
  );
  await assert.rejects(
    emit({ is_error: false, stop_reason: 'refusal', result: '' })('x'),
    /refused/i,
  );
  await assert.rejects(
    emit({ is_error: false, subtype: 'error_max_turns', result: 'Reached max turns' })('x'),
    { kind: 'truncated' },
  );
  await assert.rejects(
    emit({ is_error: false, subtype: 'error_during_execution' })('x'),
    { kind: 'unknown' },
  );
  assert.equal(
    await emit({ is_error: false, subtype: 'success', stop_reason: 'end_turn', result: '{"ok":true}' })('x'),
    '{"ok":true}',
  );
});

test('POST judgments starts one for a finish that has none (finished before it was turned on)', async () => {
  let calls = 0;
  const t = await setup({ distill: async () => { calls++; return JSON.stringify({ candidates: [], recurrence: [] }); } });
  try {
    assert.equal((await t.finish()).status, 200);
    await until(async () => { const b = last = await (await t.api(t.r('/api/drafts/editing-v1/judgments'))).json(); return b.status === 'done' && b; });
    await rm(path.join(t.drafts, 'editing-sample/editor-run/05_final/editor/editing-v1/judgments.json'));
    assert.deepEqual(await (await t.api(t.r('/api/drafts/editing-v1/judgments'))).json(), { status: 'none' });
    assert.equal((await t.api(t.r('/api/drafts/editing-v1/judgments'), { method: 'POST', body: '{}' })).status, 202);
    await until(async () => { const b = last = await (await t.api(t.r('/api/drafts/editing-v1/judgments'))).json(); return b.status === 'done' && b; });
    assert.equal(calls, 2);
  } finally { await t.close(); }
});

test('a "working" left by a server that stopped mid-run reads as interrupted and can be started again', async () => {
  const t = await setup({ distill: async () => JSON.stringify({ candidates: [], recurrence: [] }) });
  try {
    assert.equal((await t.finish()).status, 200);
    await until(async () => { const b = last = await (await t.api(t.r('/api/drafts/editing-v1/judgments'))).json(); return b.status === 'done' && b; });
    const file = path.join(t.drafts, 'editing-sample/editor-run/05_final/editor/editing-v1/judgments.json');
    await writeFile(file, JSON.stringify({ status: 'working', draft: 'editing-sample', startedAt: '2026-12-01T00:00:00.000Z' }));
    const stale = await (await t.api(t.r('/api/drafts/editing-v1/judgments'))).json();
    assert.equal(stale.status, 'failed');
    assert.match(stale.error, /interrupted/);
    assert.equal((await t.api(t.r('/api/drafts/editing-v1/judgments'), { method: 'POST', body: '{}' })).status, 202);
    await until(async () => { const b = last = await (await t.api(t.r('/api/drafts/editing-v1/judgments'))).json(); return b.status === 'done' && b; });
  } finally { await t.close(); }
});

test('a failure saved by an older version is read back by its kind only, never with the agent\'s words', async () => {
  const t = await setup({ distill: async () => JSON.stringify({ candidates: [], recurrence: [] }) });
  try {
    assert.equal((await t.finish()).status, 200);
    await until(async () => { const b = last = await (await t.api(t.r('/api/drafts/editing-v1/judgments'))).json(); return b.status === 'done' && b; });
    const file = path.join(t.drafts, 'editing-sample/editor-run/05_final/editor/editing-v1/judgments.json');
    await writeFile(file, JSON.stringify({ status: 'failed', draft: 'editing-sample', startedAt: '2026-12-01T00:00:00.000Z', error: 'claude exited with 1: 1Password: applied 7 secrets sk-old-leak' }));
    const old = await (await t.api(t.r('/api/drafts/editing-v1/judgments'))).json();
    assert.deepEqual(old, { status: 'failed', draft: 'editing-sample', startedAt: '2026-12-01T00:00:00.000Z', error: 'unknown', errorCode: 'unknown' });
  } finally { await t.close(); }
});

test('a failed judgment is offered for retry only after the previous job releases its slot', async context => {
  const t = await setup({ distill: async () => { throw new Error('offline'); } });
  const rename = fs.rename;
  const held = Promise.withResolvers();
  let failureOnDisk = false;
  context.mock.method(fs, 'rename', async (from, to) => {
    await rename(from, to);
    if (path.basename(to) === 'judgments.json' && JSON.parse(await readFile(to, 'utf8')).status === 'failed') {
      failureOnDisk = true;
      await held.promise;
    }
  });
  const url = t.r('/api/drafts/editing-v1/judgments');
  const state = async () => (await (await t.api(url)).json()).status;
  try {
    assert.equal((await t.finish()).status, 200);
    await until(() => failureOnDisk);
    assert.equal(await state(), 'working');
    held.resolve();
    await until(async () => await state() === 'failed');
    assert.equal((await t.api(url, { method: 'POST', body: '{}' })).status, 202);
    await until(async () => await state() === 'failed');
  } finally { held.resolve(); await t.close(); }
});

test('a retry that lost the race to a finished run does not distill again', async () => {
  const t = await setup({ distill: async () => JSON.stringify({ candidates: [], recurrence: [] }) });
  try {
    assert.equal((await t.finish()).status, 200);
    await until(async () => { const b = last = await (await t.api(t.r('/api/drafts/editing-v1/judgments'))).json(); return b.status === 'done' && b; });
    // the retry read "failed" before the other run finished; by the time it starts, the result is done
    let calls = 0, release;
    const held = new Promise(r => { release = r; });
    const options = { runDir: path.join(t.drafts, 'editing-sample/editor-run'), target: { id: 'editing-v1', medium: 'エッセイ' }, draft: 'editing-sample', draftsRoot: t.drafts, ledgerDir: t.led, proposalsDir: t.prop, agent: async () => { calls++; await held; return '{}'; }, sourceMarkdown: 'a', finalMarkdown: 'b', notes: [] };
    // the caller is told what it lost to, so the 409 carries the real status
    assert.equal(await startDistill({ ...options, unlessDone: true }), 'done');
    await new Promise(r => setTimeout(r, 50));
    assert.equal(calls, 0);
    assert.equal(await startDistill(options), 'started');
    assert.equal(await startDistill({ ...options, unlessDone: true }), 'working');
    release();
    await until(async () => { const b = last = await (await t.api(t.r('/api/drafts/editing-v1/judgments'))).json(); return b.status === 'done' && b; });
    assert.equal(calls, 1);
    assert.equal((await (await t.api(t.r('/api/drafts/editing-v1/judgments'))).json()).status, 'done');
  } finally { await t.close(); }
});

test('the distiller reads the command from the env it is given, not only process.env', async () => {
  const before = process.env.BRAGI_CLAUDE_BIN;
  process.env.BRAGI_CLAUDE_BIN = path.join(os.tmpdir(), 'no-such-agent-from-process-env');
  try {
    assert.equal(resolveDistill({}), null);
    // The given env names a program that exists (node, which rejects the CLI's flags); process.env names one that does not.
    const agent = resolveDistill({ BRAGI_DISTILL: 'claude', BRAGI_CLAUDE_BIN: process.execPath });
    await assert.rejects(runToEnd(agent, { input: 'x', idempotencyKey: 'env-x', conversationKey: 'env-x' }), { kind: 'unknown' });
  } finally { if (before === undefined) delete process.env.BRAGI_CLAUDE_BIN; else process.env.BRAGI_CLAUDE_BIN = before; }
});

test('a timed-out CLI started through cmd.exe is stopped with everything it started', { skip: process.platform !== 'win32' }, async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'wle-kill-'));
  try {
    const pidFile = path.join(dir, 'pid'), script = path.join(dir, 'hang.mjs'), shim = path.join(dir, 'hang.cmd');
    await writeFile(script, `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => {}, 1000);`);
    await writeFile(shim, `@"${process.execPath}" "${script}"\r\n`);
    await assert.rejects(claudeCliAgent({ command: shim, args: [], timeoutMs: 5000 })('x'), { kind: 'timeout' });
    const pid = Number(await readFile(pidFile, 'utf8'));
    const alive = () => { try { process.kill(pid, 0); return true; } catch { return false; } };
    await until(async () => !alive(), 5000).catch(() => {});
    assert.equal(alive(), false, 'the node process behind cmd.exe was left running');
  } finally { await rm(dir, { recursive: true, force: true }); }
});

// Track 3C: what the writer did with the section review's proposals reaches the distillation.
const finding = (id, quote, proposal, rationale) => ({ finding_id: id, section_id: 's-x', base_revision: 'r', anchor: { quote, occurrence: 1 }, category: 'auto', rationale, proposal, decision_required: false, source_refs: [] });
const reviewSession = (id, createdAt, findings, decisions) => ({ id, targetId: 'editing-v1', section_id: 's-x', section_sha: 'r', section_content: '', heading: '本文', conversationKey: id, runId: 'run-1', status: 'completed', result: { state: 'valid', findings }, decisions, turns: [], attempt: 1, createdAt });
const writeReviews = async (runDir) => {
  await writeReviewSession(runDir, 'editing-v1', reviewSession('a'.repeat(32), '2026-12-06T01:00:00.000Z',
    [finding('f1', '夕方に帰った。', '夕方、帰りました。', '体言止めを避けます。'), finding('f2', 'じっと見ていた。', '見ていた。', '「じっと」を削ります。'), finding('f3', '川沿いを回った。', '川沿いを歩いた。', '歩く様子が伝わります。'), finding('f4', '静かな朝。', '静寂の朝。', '語を締めます。')],
    [{ findingId: 'f1', action: 'applied', at: 'x' }, { findingId: 'f2', action: 'discarded', reason: '「じっと」は犬の目つきそのもの。残したい。', at: 'x' }, { findingId: 'f3', action: 'discarded', at: 'x' }, { findingId: 'f4', action: 'discarded', bulk: true, at: 'x' }]));
};
const runDirOf = t => path.join(t.drafts, 'editing-sample/editor-run');

test('collectReviewFeedback: taken and set-aside proposals with the writer\'s reason; a bulk cancel is not a verdict', async () => {
  const t = await setup({ distill: async () => '{}' });
  try {
    assert.deepEqual(await collectReviewFeedback(runDirOf(t), 'editing-v1'), []);
    await writeReviews(runDirOf(t));
    const feedback = await collectReviewFeedback(runDirOf(t), 'editing-v1');
    assert.deepEqual(feedback.map(f => [f.id, f.status, f.quote, f.reason ?? null]), [['R00', 'applied', '夕方に帰った。', null], ['R01', 'dismissed', 'じっと見ていた。', '「じっと」は犬の目つきそのもの。残したい。'], ['R02', 'dismissed', '川沿いを回った。', null]]);
    assert.equal(feedback[1].proposal, '見ていた。');
  } finally { await t.close(); }
});

test('collectReviewFeedback: a finding with no anchor, proposal or rationale (a decision_required one) never throws; the gaps read as empty text', async () => {
  const t = await setup({ distill: async () => '{}' });
  try {
    const bare = { finding_id: 'f9', section_id: 's-x', base_revision: 'r', category: 'decision', decision_required: true, source_refs: [] };
    await writeReviewSession(runDirOf(t), 'editing-v1', reviewSession('b'.repeat(32), '2026-12-06T02:00:00.000Z', [bare], [{ findingId: 'f9', action: 'discarded', at: 'x' }]));
    const feedback = await collectReviewFeedback(runDirOf(t), 'editing-v1');
    assert.deepEqual(feedback.map(f => [f.status, f.quote, f.proposal, f.rationale]), [['dismissed', '', '', '']]);
  } finally { await t.close(); }
});

test('finish → distillation prompt carries accepted and rejected proposals with the reason, and says a rejected one is not wanted', async () => {
  const prompts = [];
  const t = await setup({ distill: async prompt => { prompts.push(prompt); return JSON.stringify({ candidates: [{ scope: 'global', kind: 'phrasing', rule: '犬の目つきのような描写の「じっと」は削らない。', why: '「じっと」を残したいと書いて見送った。', evidence: ['R01'] }], recurrence: [] }); } });
  try {
    await writeReviews(runDirOf(t));
    assert.equal((await t.finish()).status, 200);
    const j = await until(async () => { const b = last = await (await t.api(t.r('/api/drafts/editing-v1/judgments'))).json(); return b.status === 'done' && b; });
    assert.equal(prompts.length, 1);
    assert.match(prompts[0], /\[R00\] 採った提案（本文に反映済み）\n  元の文: 夕方に帰った。\n  提案: 夕方、帰りました。/);
    assert.match(prompts[0], /\[R01\] 却下した提案（本文には入っていない。書き手が望んだ案ではない）\n  元の文: じっと見ていた。\n  却下された提案: 見ていた。/);
    assert.match(prompts[0], /書き手が見送った理由: 「じっと」は犬の目つきそのもの。残したい。/);
    assert.match(prompts[0], /\[R02\] 却下した提案[^]*書き手が見送った理由: （書かれていない）/);
    assert.doesNotMatch(prompts[0], /静寂の朝/);
    // the ordinary edits are still there
    assert.match(prompts[0], /\[E00\]\nbefore: ## TL;DR/);
    // the candidate can rest on a set-aside proposal, shown as one; the summary counts what the agent was told
    assert.deepEqual(j.reviewFeedback, { applied: 1, dismissed: 2, withReason: 1 });
    assert.deepEqual(j.candidates[0].evidence, [{ id: 'R01', before: 'じっと見ていた。', after: '', review: 'dismissed', offered: '見ていた。', reason: '「じっと」は犬の目つきそのもの。残したい。' }]);
    assert.match((await (await t.api('/api/proposals')).json()).proposals.find(p => p.meta.id === j.candidates[0].proposalId).meta.source, /#R01 \(title: /);
    // a set-aside proposal is not an edit the writer made: adopting the judgment keeps no example from it
    const ad = await (await t.api('/api/proposals/adopt', { method: 'POST', body: JSON.stringify({ id: j.candidates[0].proposalId }) })).json();
    assert.deepEqual([ad.decision.meta.status, ad.examples], ['active', []]);
    assert.deepEqual(await list(path.join(t.led, 'examples')), []);
  } finally { await t.close(); }
});

test('finish → distillation without review decisions: the prompt has no review block and the saved result has no reviewFeedback', async () => {
  const prompts = [];
  const t = await setup({ distill: async prompt => { prompts.push(prompt); return JSON.stringify({ candidates: [], recurrence: [] }); } });
  try {
    assert.equal((await t.finish()).status, 200);
    const j = await until(async () => { const b = last = await (await t.api(t.r('/api/drafts/editing-v1/judgments'))).json(); return b.status === 'done' && b; });
    assert.doesNotMatch(prompts[0], /節レビュー|却下した提案|R00/);
    assert.equal('reviewFeedback' in j, false);
  } finally { await t.close(); }
});

test('a draft changed only through review decisions still distils: a rejected proposal with a reason is enough', async () => {
  const prompts = [];
  const t = await setup({ distill: async prompt => { prompts.push(prompt); return JSON.stringify({ candidates: [], recurrence: [] }); } });
  try {
    await writeReviews(runDirOf(t));
    const first = await (await t.api(t.r('/api/drafts/editing-v1'))).json();
    await t.api(t.r('/api/drafts/editing-v1'), { method: 'PUT', body: JSON.stringify({ state: { markdown: first.sourceMarkdown, notes: [] }, baseRevision: first.revision }) });
    const saved = await (await t.api(t.r('/api/drafts/editing-v1'))).json();
    assert.equal((await t.api(t.r('/api/drafts/editing-v1/finish'), { method: 'POST', body: JSON.stringify({ baseRevision: saved.revision }) })).status, 200);
    const j = await until(async () => { const b = last = await (await t.api(t.r('/api/drafts/editing-v1/judgments'))).json(); return b.status === 'done' && b; });
    assert.equal(prompts.length, 1);
    assert.match(prompts[0], /（本文の直しはありません）/);
    assert.match(prompts[0], /書き手が見送った理由: 「じっと」は犬の目つきそのもの。残したい。/);
    assert.equal(j.pairs, 0);
    assert.equal(j.reviewFeedback.dismissed, 2);
  } finally { await t.close(); }
});

test('adopting keeps every good evidence pair as an example even when one pair cannot be kept', async () => {
  const t = await setup({ distill: async () => JSON.stringify(answer) });
  try {
    assert.equal((await t.finish()).status, 200);
    const j = await until(async () => { const b = last = await (await t.api(t.r('/api/drafts/editing-v1/judgments'))).json(); return b.status === 'done' && b; });
    const file = path.join(runDirOf(t), '05_final/editor/editing-v1/judgments.json');
    const saved = JSON.parse(await readFile(file, 'utf8'));
    // The first pair differs only in its line endings, so the example schema refuses it as "the same"; the second is a real edit.
    saved.candidates[0].evidence = [{ id: 'E00', before: 'あ\r\nい', after: 'あ\nい' }, { id: 'E01', before: '前の文。', after: '後の文。' }];
    await writeFile(file, JSON.stringify(saved));
    const ad = await (await t.api('/api/proposals/adopt', { method: 'POST', body: JSON.stringify({ id: j.candidates[0].proposalId }) })).json();
    assert.deepEqual(ad.examples.map(e => [e.before, e.after]), [['前の文。', '後の文。']]);
    assert.deepEqual((await list(path.join(t.led, 'examples'))).length, 1);
  } finally { await t.close(); }
});

test('a result saved before review feedback existed reads back unchanged', async () => {
  const t = await setup({ distill: async () => '{}' });
  try {
    const dir = path.join(runDirOf(t), '05_final/editor/editing-v1');
    await (await import('node:fs/promises')).mkdir(dir, { recursive: true });
    const old = { status: 'done', draft: 'editing-sample', startedAt: 'a', finishedAt: 'b', pairs: 1, candidates: [], recurrence: [] };
    await writeFile(path.join(dir, 'judgments.json'), JSON.stringify(old));
    assert.deepEqual(await (await t.api(t.r('/api/drafts/editing-v1/judgments'))).json(), old);
  } finally { await t.close(); }
});

test('GET /api/drafts/:id/active-judgments lists the decisions in force for the article, and nothing without a ledger', async () => {
  const t = await setup({ distill: async () => '{}' });
  try {
    const body = await (await t.api(t.r('/api/drafts/editing-v1/active-judgments'))).json();
    assert.deepEqual(body.decisions.map(d => [d.id, d.scope, d.statement]), [['D-2026-11-16-pages-q01', 'global', 'ページ番号を本文に書かない']]);
    assert.deepEqual([body.examples, body.draft], [[], 'editing-sample']);
    // A golden example kept for this article (under the slug the margin reported) is in force here, newest first with the rest.
    const kept = await (await t.api('/api/examples', { method: 'POST', body: JSON.stringify({ before: '前の文。', after: '後の文。', why: '短く。', scope: 'draft', draft: body.draft }) })).json();
    const after = await (await t.api(t.r('/api/drafts/editing-v1/active-judgments'))).json();
    assert.deepEqual(after.examples, [{ id: kept.example.id, scope: 'draft', before: '前の文。', after: '後の文。', why: '短く。' }]);
  } finally { await t.close(); }
  const bare = await setup({ ledger: false });
  try { assert.deepEqual(await (await bare.api(bare.r('/api/drafts/editing-v1/active-judgments'))).json(), { decisions: [] }); } finally { await bare.close(); }
});

test('a review proposal the writer edited before taking it: feedback, distillation evidence and the kept example carry the writer\'s text', async () => {
  const prompts = [];
  const t = await setup({ distill: async prompt => { prompts.push(prompt); return JSON.stringify({ candidates: [{ scope: 'global', kind: 'phrasing', rule: '帰った時刻と場所を一文にまとめる。', why: '書き手が自分の文に直して採った。', evidence: ['R00'] }], recurrence: [] }); } });
  try {
    await writeReviewSession(runDirOf(t), 'editing-v1', reviewSession('c'.repeat(32), '2026-12-06T03:00:00.000Z',
      [finding('f1', '夕方に帰った。', '夕方、帰りました。', '体言止めを避けます。'), finding('f2', '静かな朝。', '静寂の朝。', '語を締めます。')],
      [{ findingId: 'f1', action: 'applied', text: '夕方には家に帰った。', at: 'x' }, { findingId: 'f2', action: 'applied', at: 'x' }]));
    const feedback = await collectReviewFeedback(runDirOf(t), 'editing-v1');
    assert.deepEqual(feedback.map(f => [f.id, f.proposal, f.written ?? null]), [['R00', '夕方、帰りました。', '夕方には家に帰った。'], ['R01', '静寂の朝。', null]]);
    assert.equal('written' in feedback[1], false, 'an untouched proposal carries no written text');
    assert.equal((await t.finish()).status, 200);
    const j = await until(async () => { const b = last = await (await t.api(t.r('/api/drafts/editing-v1/judgments'))).json(); return b.status === 'done' && b; });
    assert.match(prompts[0], /\[R00\] 採った提案（書き手が直してから採った）[^]*書き手が入れた文: 夕方には家に帰った。/);
    assert.deepEqual(j.candidates[0].evidence, [{ id: 'R00', before: '夕方に帰った。', after: '夕方には家に帰った。', review: 'applied', offered: '夕方、帰りました。' }]);
    // The golden example keeps what the writer put in the text, never the agent's wording they replaced.
    const ad = await (await t.api('/api/proposals/adopt', { method: 'POST', body: JSON.stringify({ id: j.candidates[0].proposalId }) })).json();
    assert.deepEqual(ad.examples.map(e => [e.before, e.after]), [['夕方に帰った。', '夕方には家に帰った。']]);
  } finally { await t.close(); }
});

test('finish preserves register through pending proposal, adoption and linked example', async () => {
  const register = 'r5-essay';
  const t = await setup({ distill: async () => JSON.stringify({ candidates: [{ ...answer.candidates[0], register }] }) });
  try {
    assert.equal((await t.finish()).status, 200);
    const result = await until(async () => {
      const body = await (await t.api(t.r('/api/drafts/editing-v1/judgments'))).json();
      return body.status === 'done' && body;
    });
    const [candidate] = result.candidates;
    assert.equal(candidate.register, register);
    const ad = await t.api('/api/proposals/adopt', { method: 'POST', body: JSON.stringify({ id: candidate.proposalId }) });
    assert.equal(ad.status, 200);
    const { decision, examples } = await ad.json();
    assert.equal(decision.meta.register, register);
    assert.equal(examples[0].register, register);
    const brief = await judgmentBrief(t.led, { draft: 'editing-sample', medium: 'エッセイ' });
    assert.equal(brief.text.match(/only for register: r5-essay/g)?.length, 2);
    const other = await getContext({ draftsRoot: t.drafts, ledgerDir: t.led, taskNotesDir: null }, 'editing-sample', { register: 'r6-official' });
    assert.ok(!other.includes(decision.meta.id) && !other.includes(examples[0].id));
  } finally { await t.close(); }
});
