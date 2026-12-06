// Judgments distilled at finish (T0): finishing an edited draft asks the agent for 0-3 judgments, writes them as
// proposals (never into the ledger), and the person adopts one with the scope they choose.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cp, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createDecision, getContext, proposeDecision } from '@wle/core';
import { createEditorServer } from '../server.mjs';
import { claudeArgs, claudeCliAgent, distillFromEnv, forWindowsShell, startDistill } from '../judgments.mjs';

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
    assert.match(p.meta.source, /editing-sample\/editor-run.*#E00$/);

    // adopt with a wider scope: the decision is global and reaches another article's brief
    const ad = await t.api('/api/proposals/adopt', { method: 'POST', body: JSON.stringify({ id: c.proposalId, scope: 'global' }) });
    assert.equal(ad.status, 200);
    const done = await ad.json();
    assert.deepEqual([done.decision.meta.scope, done.decision.meta.medium], ['global', null]);
    assert.match(await getContext({ draftsRoot: t.drafts, ledgerDir: t.led, taskNotesDir: null, github: null }, 'writing-sample'), /この記事でわかること/);
    const again = await (await t.api(t.r('/api/drafts/editing-v1/judgments'))).json();
    assert.equal(again.candidates[0].status, 'adopted');
    // a scope the ledger cannot hold is a 400, not a 500
    assert.equal((await t.api('/api/proposals/adopt', { method: 'POST', body: JSON.stringify({ id: c.proposalId, scope: 'nowhere' }) })).status, 400);
  } finally { await t.close(); }
});

test('finish → judgments: a failing agent leaves the finish done, the error visible, and a retry works', async () => {
  let fail = true;
  const t = await setup({ distill: async () => { if (fail) throw new Error('agent unreachable'); return JSON.stringify({ candidates: [], recurrence: [] }); } });
  try {
    assert.equal((await t.finish()).status, 200);
    const failed = await until(async () => { const b = last = await (await t.api(t.r('/api/drafts/editing-v1/judgments'))).json(); return b.status === 'failed' && b; });
    assert.match(failed.error, /agent unreachable/);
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

test('a CLI that exits before reading the prompt rejects instead of crashing the server', async () => {
  const agent = claudeCliAgent({ command: process.execPath, args: ['-e', 'process.exit(3)'] });
  await assert.rejects(agent('x'.repeat(1 << 20)), /exited with 3/);
  await assert.rejects(claudeCliAgent({ command: path.join(os.tmpdir(), 'no-such-agent-bin') })('x'), /could not start|exited with/);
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
    /error_max_turns/,
  );
  await assert.rejects(
    emit({ is_error: false, subtype: 'error_during_execution' })('x'),
    /error_during_execution/,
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

test('distillFromEnv reads the command from the env it is given, not only process.env', async () => {
  const before = process.env.BRAGI_CLAUDE_BIN;
  process.env.BRAGI_CLAUDE_BIN = path.join(os.tmpdir(), 'no-such-agent-from-process-env');
  try {
    assert.equal(distillFromEnv({}), null);
    const agent = distillFromEnv({ BRAGI_DISTILL: 'claude', BRAGI_CLAUDE_BIN: path.join(os.tmpdir(), 'no-such-agent-from-given-env') });
    await assert.rejects(agent('x'), /no-such-agent-from-given-env/);
  } finally { if (before === undefined) delete process.env.BRAGI_CLAUDE_BIN; else process.env.BRAGI_CLAUDE_BIN = before; }
});

test('a timed-out CLI started through cmd.exe is stopped with everything it started', { skip: process.platform !== 'win32' }, async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'wle-kill-'));
  try {
    const pidFile = path.join(dir, 'pid'), script = path.join(dir, 'hang.mjs'), shim = path.join(dir, 'hang.cmd');
    await writeFile(script, `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => {}, 1000);`);
    await writeFile(shim, `@"${process.execPath}" "${script}"\r\n`);
    await assert.rejects(claudeCliAgent({ command: shim, args: [], timeoutMs: 5000 })('x'), /took too long/);
    const pid = Number(await readFile(pidFile, 'utf8'));
    const alive = () => { try { process.kill(pid, 0); return true; } catch { return false; } };
    await until(async () => !alive(), 5000).catch(() => {});
    assert.equal(alive(), false, 'the node process behind cmd.exe was left running');
  } finally { await rm(dir, { recursive: true, force: true }); }
});
