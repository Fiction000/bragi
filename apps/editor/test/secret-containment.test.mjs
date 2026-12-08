// I2 and §2.6-1/-2: a key, and anything an agent says while failing, stays out of everything Bragi writes or answers.
// A random canary is the Anthropic and runs-server key, sits in the parent's environment under other names too, and is
// echoed back by every fake failure (HTTP bodies, CLI stdout and stderr). After every failure path has run through the
// real server, nothing Bragi produced may contain it: files, response bodies, console output, the CLI's argv and env.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { chmod, cp, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createDecision } from '@wle/core';
import { createEditorServer } from '../server.mjs';
import { anthropicComplete, probeAnthropic } from '../providers/adapters/anthropic-messages.mjs';
import { probeRunsServer } from '../providers/adapters/hermes-runs.mjs';
import { oneShotProvider } from '../providers/runs.mjs';
import { claudeCliAgent, probeClaudeCli } from '../providers/adapters/claude-cli.mjs';
import { applyAgent } from '../setup.mjs';
import { registry, resolveAgent, resolveDistill } from '../providers/registry.mjs';
import { ACCOUNTS, useSecrets } from '../secrets.mjs';
import { brokerSecrets, testSecrets } from './fixtures/secret-store.mjs';
import { fakeSafeStorage } from '../../desktop/test/fake-safe-storage.mjs';
import { createActivityLog } from '../activity.mjs';

const CANARY = `bragi-canary-${randomBytes(12).toString('hex')}`;
const json = value => JSON.stringify(value);
const fixture = path.resolve('../../packages/core/test/fixtures/drafts');
const ENV_KEYS = ['BRAGI_AGENT', 'BRAGI_AGENT_MODEL', 'BRAGI_CLAUDE_BIN', 'BRAGI_ANTHROPIC_API_KEY', 'BRAGI_ANTHROPIC_BASE_URL', 'BRAGI_HERMES_API_URL', 'BRAGI_HERMES_API_KEY', 'BRAGI_DISTILL', 'OPENAI_API_KEY', 'ANTHROPIC_API_KEY'];
const listen = server => new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
const drain = async req => { for await (const _ of req); };

async function withEnv(values, fn) {
  const saved = Object.fromEntries(ENV_KEYS.map(key => [key, process.env[key]]));
  for (const key of ENV_KEYS) delete process.env[key];
  Object.assign(process.env, values);
  try { return await fn(); } finally { for (const key of ENV_KEYS) { if (saved[key] === undefined) delete process.env[key]; else process.env[key] = saved[key]; } }
}

/**
 * A stand-in `claude` that records the argv and environment it was given, then fails the way `<dir>/mode` says,
 * always with the canary in what it prints. Paths are written into the script: Bragi gives it no variables of ours.
 */
async function fakeCli(dir) {
  await mkdir(dir, { recursive: true });
  const seen = path.join(dir, 'seen.jsonl'), mode = path.join(dir, 'mode'), script = path.join(dir, 'fake-claude.mjs');
  await writeFile(mode, 'ok');
  await writeFile(script, `import { appendFileSync, readFileSync } from 'node:fs';
appendFileSync(${json(seen)}, JSON.stringify({ argv: process.argv.slice(2), env: process.env }) + '\\n');
const mode = readFileSync(${json(mode)}, 'utf8').trim(), canary = ${json(CANARY)};
let input = '';
process.stdin.on('data', d => { input += d; });
process.stdin.on('end', () => {
  if (mode === 'exit') { process.stderr.write('fatal: key ' + canary + '\\n'); process.stdout.write('partial ' + canary); process.exit(2); }
  if (mode === 'logged-out') { process.stdout.write(JSON.stringify({ is_error: true, result: 'Not logged in · Please run /login ' + canary })); process.exit(1); }
  if (mode === 'is-error') return void process.stdout.write(JSON.stringify({ is_error: true, result: 'API Error: 500 ' + canary }));
  if (mode === 'garbage') return void process.stdout.write('not json ' + canary);
  if (mode === 'hang') { process.stderr.write('waiting ' + canary + '\\n'); setInterval(() => {}, 1000); return; }
  process.stdout.write(JSON.stringify({ result: '{}' }));
});
`);
  const bin = path.join(dir, process.platform === 'win32' ? 'fake-claude.cmd' : 'fake-claude');
  await writeFile(bin, process.platform === 'win32' ? `@"${process.execPath}" "${script}" %*\r\n` : `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`);
  await chmod(bin, 0o755);
  return { bin, setMode: value => writeFile(mode, value), seen: async () => (await readFile(seen, 'utf8').catch(() => '')).split('\n').filter(Boolean).map(line => JSON.parse(line)) };
}

/** The Anthropic API and the runs server, failing in every way they can, each time saying the key back. */
async function fakeServices() {
  const state = { anthropic: '401', hermes: '401', keysSeen: new Set() };
  const say = (res, status, headers = {}) => { res.writeHead(status, { 'content-type': 'application/json', ...headers }); res.end(json({ error: { message: `bad key ${CANARY}` } })); };
  const anthropic = http.createServer(async (req, res) => {
    await drain(req);
    state.keysSeen.add(req.headers['x-api-key']);
    if (state.anthropic === '401') return say(res, 401);
    if (state.anthropic === '429') return say(res, 429, { 'retry-after': '7' });
    if (state.anthropic === '500') return say(res, 500);
    if (state.anthropic === 'garbage') { res.writeHead(200, { 'content-type': 'application/json' }); res.end(`not json ${CANARY}`); return; }
    if (state.anthropic === 'hang') return;
    res.writeHead(200, { 'content-type': 'application/json' }); res.end(json({ stop_reason: 'end_turn', content: [{ type: 'text', text: '{}' }] }));
  });
  let runs = 0;
  const hermes = http.createServer(async (req, res) => {
    await drain(req);
    state.keysSeen.add(req.headers.authorization);
    if (state.hermes === '401') return say(res, 401);
    if (state.hermes === '429') return say(res, 429, { 'retry-after': '3' });
    if (state.hermes === 'garbage') { res.writeHead(200); res.end(`<html>${CANARY}</html>`); return; }
    if (req.method === 'POST') { res.writeHead(202, { 'content-type': 'application/json' }); res.end(json({ run_id: `run-${++runs}`, status: 'queued' })); return; }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(json({ run_id: 'x', status: 'failed', error: `upstream rejected key ${CANARY}: connect ECONNREFUSED` }));
  });
  const closed = http.createServer();
  const [a, h, c] = [await listen(anthropic), await listen(hermes), await listen(closed)];
  await new Promise(resolve => closed.close(resolve)); // a port nothing listens on
  return {
    state, anthropicUrl: `http://127.0.0.1:${a}`, hermesUrl: `http://127.0.0.1:${h}`, deadUrl: `http://127.0.0.1:${c}`,
    close: () => Promise.all([anthropic, hermes].map(server => new Promise(resolve => { server.closeAllConnections?.(); server.close(resolve); }))),
  };
}

async function filesUnder(dir, skip) {
  const out = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (full === skip) continue;
    if (entry.isDirectory()) out.push(...await filesUnder(full, skip));
    else if (entry.isFile()) out.push(full);
  }
  return out;
}

const until = async (read, done, what) => {
  for (let i = 0; i < 400; i++) { const value = await read(); if (done(value)) return value; await new Promise(r => setTimeout(r, 25)); }
  assert.fail(`timed out waiting for ${what}`);
};

test('canary: no failure path leaks a key or an agent\'s own words into files, responses, logs, argv or env', { timeout: 120_000 }, async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'wle-canary-'));
  const cliDir = path.join(tmp, 'cli');
  const cli = await fakeCli(cliDir);
  const services = await fakeServices();
  const configFile = path.join(tmp, 'config', 'bragi.config.json');
  const drafts = path.join(tmp, 'drafts'), ledger = path.join(tmp, 'ledger');
  await mkdir(path.dirname(configFile), { recursive: true });
  await writeFile(configFile, '{}\n');
  await cp(fixture, drafts, { recursive: true });
  await createDecision(ledger, { id: 'D-2026-11-16-pages-q01', scope: 'global', kind: 'phrasing', status: 'active', decided_by: '著者', decided_at: '2026-11-16', source: 'synthetic', body: 'ページ番号を本文に書かない。' });
  const said = [];
  const consoleSaved = { error: console.error, log: console.log, warn: console.warn };
  for (const name of Object.keys(consoleSaved)) console[name] = (...args) => { said.push(args.map(a => (a instanceof Error ? `${a.message}\n${a.stack}` : typeof a === 'string' ? a : json(a))).join(' ')); };
  const bodies = [], codes = new Set();
  let distillWith = async () => '{}';
  const distill = prompt => distillWith(prompt);
  try {
    await withEnv({ BRAGI_ANTHROPIC_API_KEY: CANARY, BRAGI_HERMES_API_KEY: CANARY, OPENAI_API_KEY: CANARY, ANTHROPIC_API_KEY: CANARY }, async () => {
      // The settings screen path: the key goes to the store (here, memory) and this process, never to bragi.config.json.
      await applyAgent({ configFile, agent: 'anthropic', apiKey: CANARY, env: process.env, secrets: testSecrets() });
      const server = await createEditorServer({ draftsRoot: drafts, port: 0, github: null, taskNotesDir: null, ledgerDir: ledger, distill, activityLog: createActivityLog(path.join(tmp, 'config', 'activation.jsonl')) });
      const origin = `http://127.0.0.1:${server.address().port}`;
      const api = async (url, init = {}) => {
        const response = await fetch(origin + url, { ...init, headers: { ...(init.body ? { 'content-type': 'application/json', origin } : {}), ...init.headers } });
        const text = await response.text();
        bodies.push(text);
        let body = null; try { body = JSON.parse(text); } catch { /* not JSON */ }
        if (body?.errorCode) codes.add(body.errorCode);
        if (body?.result?.errorCode) codes.add(body.result.errorCode);
        return { status: response.status, body };
      };
      try {
        const run = (await api('/api/dashboard')).body.drafts.find(d => d.slug === 'editing-sample').editorRuns[0];
        const r = p => `/r/${run.key}${p}`;
        const target = 'editing-v1';
        let draft = (await api(r(`/api/drafts/${target}`))).body;
        assert.equal((await api(r(`/api/drafts/${target}`), { method: 'PUT', body: json({ state: { markdown: '## 散歩\n\n夕方に川沿いの道を歩いた。\n', notes: [] }, baseRevision: draft.revision }) })).status, 200);
        draft = (await api(r(`/api/drafts/${target}`))).body;
        const sectionId = (await api(r(`/api/reviews/sections?target=${target}`))).body.sections[0].section_id;

        // ⌘K, a question and a section review, each to the end: failed at start, or a run that failed.
        const roundTrips = async label => {
          const edit = await api(r('/api/edits'), { method: 'POST', body: json({ target, revision: draft.revision, quote: '夕方に川沿いの道を歩いた。', occurrence: 1, context_before: '', context_after: '', request: '短くして' }) });
          if (edit.status === 202) await until(() => api(r(`/api/edits/${edit.body.id}?target=${target}`)).then(x => x.body), b => !['queued', 'running'].includes(b.status), `${label} edit`);
          const ask = await api(r('/api/asks'), { method: 'POST', body: json({ target, revision: draft.revision, scope: { kind: 'article' }, question: 'これは何の話？' }) });
          if (ask.status === 202) await until(() => api(r(`/api/asks/${ask.body.id}?target=${target}`)).then(x => x.body), b => !['queued', 'running', 'starting'].includes(b.status), `${label} ask`);
          const review = await api(r(`/api/reviews/start?target=${target}`), { method: 'POST', body: json({ sectionId, baseRevision: draft.revision }) });
          if (review.status === 202 || review.status === 200) await until(() => api(r(`/api/reviews/${review.body.id}?target=${target}`)).then(x => x.body), b => b.result, `${label} review`);
        };

        for (const mode of ['401', '429', '500', 'garbage']) {
          services.state.anthropic = mode;
          await withEnv({ BRAGI_AGENT: 'anthropic', BRAGI_ANTHROPIC_API_KEY: CANARY, BRAGI_HERMES_API_KEY: CANARY, OPENAI_API_KEY: CANARY, BRAGI_ANTHROPIC_BASE_URL: services.anthropicUrl, BRAGI_AGENT_MODEL: `m-${mode}` }, () => roundTrips(`anthropic ${mode}`));
        }
        await withEnv({ BRAGI_AGENT: 'anthropic', BRAGI_ANTHROPIC_API_KEY: CANARY, BRAGI_ANTHROPIC_BASE_URL: services.deadUrl }, () => roundTrips('anthropic unreachable'));
        for (const mode of ['401', '429', 'garbage', 'failed-run']) {
          services.state.hermes = mode;
          await withEnv({ BRAGI_AGENT: 'hermes', BRAGI_HERMES_API_URL: services.hermesUrl, BRAGI_HERMES_API_KEY: CANARY, BRAGI_ANTHROPIC_API_KEY: CANARY }, () => roundTrips(`hermes ${mode}`));
        }
        await withEnv({ BRAGI_AGENT: 'hermes', BRAGI_HERMES_API_URL: services.deadUrl, BRAGI_HERMES_API_KEY: CANARY }, () => roundTrips('hermes unreachable'));
        for (const mode of ['exit', 'logged-out', 'is-error', 'garbage']) {
          await cli.setMode(mode);
          await withEnv({ BRAGI_AGENT: 'claude', BRAGI_CLAUDE_BIN: cli.bin, BRAGI_AGENT_MODEL: `m-${mode}`, BRAGI_ANTHROPIC_API_KEY: CANARY, BRAGI_HERMES_API_KEY: CANARY, OPENAI_API_KEY: CANARY, ANTHROPIC_API_KEY: CANARY }, () => roundTrips(`claude ${mode}`));
        }

        // Distillation at finish, saved to judgments.json: a CLI that fails, an API that refuses the key, an answer that is not JSON.
        await cli.setMode('exit');
        distillWith = claudeCliAgent({ command: cli.bin });
        const saved = (await api(r(`/api/drafts/${target}`))).body;
        assert.equal((await api(r(`/api/drafts/${target}/finish`), { method: 'POST', body: json({ baseRevision: saved.revision }) })).status, 200);
        const judgments = () => api(r(`/api/drafts/${target}/judgments`)).then(x => x.body);
        await until(judgments, b => b.status === 'failed', 'distill (CLI)');
        for (const next of [anthropicComplete({ apiKey: CANARY, baseUrl: services.anthropicUrl }), async () => `not json ${CANARY}`]) {
          services.state.anthropic = '401';
          distillWith = next;
          assert.equal((await api(r(`/api/drafts/${target}/judgments`), { method: 'POST', body: '{}' })).status, 202);
          await until(judgments, b => b.status === 'failed', 'distill');
          const file = JSON.parse(await readFile(path.join(drafts, 'editing-sample/editor-run/05_final/editor', target, 'judgments.json'), 'utf8'));
          codes.add(file.errorCode);
        }
      } finally { await new Promise(resolve => server.close(resolve)); }
    });

    // Time limits, which the server's agents only reach after minutes: the same providers with a short limit.
    services.state.anthropic = 'hang';
    await cli.setMode('hang');
    for (const [name, complete] of [['anthropic', anthropicComplete({ apiKey: CANARY, baseUrl: services.anthropicUrl, timeoutMs: 200 })], ['claude', claudeCliAgent({ command: cli.bin, timeoutMs: 500, env: { ...process.env, BRAGI_ANTHROPIC_API_KEY: CANARY } })]]) {
      const agent = oneShotProvider(name, complete);
      const { runId } = await agent.start({ input: 'x', idempotencyKey: `t-${name}`, conversationKey: `t-${name}` });
      const done = await until(() => agent.get(runId), run => run.status !== 'running', `${name} timeout`);
      bodies.push(json(done));
      codes.add(done.errorCode);
    }

    // The connection checks fail the same way: a ProviderError, with nothing the other side said.
    services.state.anthropic = '401'; services.state.hermes = '401';
    await cli.setMode('exit');
    for (const probe of [() => probeAnthropic({ apiKey: CANARY, baseUrl: services.anthropicUrl }), () => probeRunsServer({ base: services.hermesUrl, key: CANARY }), () => probeClaudeCli({ command: cli.bin, env: { ...process.env, BRAGI_ANTHROPIC_API_KEY: CANARY } })]) {
      const error = await probe().then(() => assert.fail('the probe should fail'), e => e);
      assert.equal(error.name, 'ProviderError');
      bodies.push(json({ message: error.message, stack: error.stack, ...error }));
      codes.add(error.kind);
    }
  } finally {
    Object.assign(console, consoleSaved);
    await services.close();
  }

  try {
    const seen = await cli.seen();

    const leaks = [];
    for (const file of await filesUnder(tmp, cliDir)) if ((await readFile(file, 'utf8').catch(() => '')).includes(CANARY)) leaks.push(path.relative(tmp, file));
    for (const [i, body] of bodies.entries()) if (body.includes(CANARY)) leaks.push(`response ${i}: ${body.slice(0, 200)}`);
    for (const line of said) if (line.includes(CANARY)) leaks.push(`console: ${line.slice(0, 200)}`);
    for (const { argv, env } of seen) {
      if (json(argv).includes(CANARY)) leaks.push(`CLI argv: ${json(argv)}`);
      if (json(env).includes(CANARY)) leaks.push(`CLI env: ${Object.keys(env).filter(k => env[k].includes(CANARY))}`);
      const bragi = Object.keys(env).filter(k => /^BRAGI_|_API_KEY$/i.test(k));
      if (bragi.length) leaks.push(`CLI env names: ${bragi}`);
    }
    assert.ok((await filesUnder(tmp, cliDir)).some(file => file.endsWith('bragi.config.json')) && (await filesUnder(tmp, cliDir)).some(file => file.endsWith('activation.jsonl')), 'the settings file and the activation log were written and searched');
    assert.ok((await filesUnder(tmp, cliDir)).some(file => file.includes(`${path.sep}reviews${path.sep}`)), 'review sessions were written and searched');
    assert.deepEqual(leaks, []);
    // Every path ran and was told apart: a run that never reached them would find no canary either.
    for (const kind of ['auth', 'rate_limit', 'network', 'parse', 'unknown', 'not_logged_in', 'timeout']) assert.ok(codes.has(kind), `no ${kind} failure was produced; saw ${[...codes]}`);
    assert.ok(services.state.keysSeen.has(CANARY) && services.state.keysSeen.has(`Bearer ${CANARY}`), 'the canary was really the key the services received');
    assert.ok(seen.length >= 6, 'the fake CLI ran for every Claude path');
  } finally { await rm(tmp, { recursive: true, force: true }); }
});

test('the Claude CLI gets an allow-listed environment: no BRAGI_* key or other service\'s key, but what it needs to start', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'wle-cli-env-'));
  try {
    const cli = await fakeCli(path.join(tmp, 'cli'));
    const parent = { BRAGI_ANTHROPIC_API_KEY: CANARY, BRAGI_HERMES_API_KEY: CANARY, BRAGI_HERMES_API_URL: 'http://127.0.0.1:1', OPENAI_API_KEY: CANARY, ANTHROPIC_API_KEY: CANARY };
    await withEnv(parent, async () => {
      // Both the process environment (the server's agents) and an env handed in (distillation) are filtered.
      assert.equal(await claudeCliAgent({ command: cli.bin })('hello'), '{}');
      assert.equal(await claudeCliAgent({ command: cli.bin, env: { ...process.env, CLAUDE_CONFIG_DIR: path.join(tmp, 'claude-home'), LC_ALL: 'C' } })('hello'), '{}');
    });
    const [plain, handed] = await cli.seen();
    for (const { env } of [plain, handed]) {
      assert.deepEqual(Object.keys(env).filter(k => /^BRAGI_|API_KEY/i.test(k)), [], 'no Bragi setting or API key reaches the CLI');
      assert.ok(!json(env).includes(CANARY));
      assert.ok(Object.keys(env).some(k => k.toUpperCase() === 'PATH'), 'PATH is passed so the CLI can find its own tools');
      if (process.platform === 'win32') for (const name of ['SYSTEMROOT', 'COMSPEC', 'PATHEXT']) assert.ok(Object.keys(env).some(k => k.toUpperCase() === name), `${name} is passed on Windows`);
    }
    assert.equal(handed.env.CLAUDE_CONFIG_DIR, path.join(tmp, 'claude-home'), 'the CLI\'s own config folder is passed');
    assert.equal(handed.env.LC_ALL, 'C');
    assert.ok(!plain.argv.includes('hello') && !handed.argv.includes('hello'), 'the prompt goes on stdin, not argv');
  } finally { await rm(tmp, { recursive: true, force: true }); }
});

test('the registry starts the Claude CLI with the environment it was resolved with, filtered, not this process\'s', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'wle-cli-env-'));
  try {
    const cli = await fakeCli(path.join(tmp, 'cli'));
    const configDir = path.join(tmp, 'claude-home');
    await withEnv({ BRAGI_ANTHROPIC_API_KEY: CANARY }, async () => {
      const saved = process.env.CLAUDE_CONFIG_DIR;
      delete process.env.CLAUDE_CONFIG_DIR;
      try {
        const env = { ...process.env, CLAUDE_CONFIG_DIR: configDir, BRAGI_AGENT: 'claude', BRAGI_CLAUDE_BIN: cli.bin, BRAGI_AGENT_MODEL: 'm-handed-env', BRAGI_HERMES_API_KEY: CANARY };
        const runs = registry.resolve(null, env);
        const { runId } = await runs.start({ input: 'hello', idempotencyKey: 'env-k', conversationKey: 'env-c' });
        await until(() => runs.get(runId), run => run.status !== 'running', 'the CLI run');
        await registry.provider(null, env).complete({ prompt: 'hello' });
      } finally { if (saved !== undefined) process.env.CLAUDE_CONFIG_DIR = saved; }
    });
    const seen = await cli.seen();
    assert.equal(seen.length, 2);
    for (const { env } of seen) {
      assert.equal(env.CLAUDE_CONFIG_DIR, configDir, 'the handed-in environment reached the CLI');
      assert.deepEqual(Object.keys(env).filter(k => /^BRAGI_|API_KEY/i.test(k)), [], 'and was filtered on the way');
      assert.ok(!json(env).includes(CANARY));
    }
  } finally { await rm(tmp, { recursive: true, force: true }); }
});

test('canary: a key saved through the desktop store is ciphertext on disk, survives a restart, and reaches no environment or CLI', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'wle-canary-store-'));
  const cliDir = path.join(tmp, 'cli');
  try {
    const cli = await fakeCli(cliDir);
    const dir = path.join(tmp, 'userData', 'secrets'), storage = fakeSafeStorage();
    const configFile = path.join(tmp, 'userData', 'bragi.config.json');
    await mkdir(path.dirname(configFile), { recursive: true });
    await writeFile(configFile, '{}\n');
    await withEnv({}, async () => {
      useSecrets(brokerSecrets({ dir, storage }).store);
      try {
        // Saved on the settings screen, then the app started again: the key comes back from the broker, not the environment.
        await applyAgent({ configFile, agent: 'anthropic', apiKey: CANARY, env: process.env });
        const restarted = brokerSecrets({ dir, storage }).store;
        assert.equal(await restarted.get(ACCOUNTS.anthropic), CANARY);
        useSecrets(restarted);
        assert.equal(resolveAgent({ BRAGI_AGENT: 'anthropic' }).name, 'anthropic', 'the restarted process has the key');
        // Every CLI this process starts, the agent and the distiller alike, runs without it.
        const base = { ...process.env, BRAGI_CLAUDE_BIN: cli.bin };
        for (const runs of [resolveAgent({ ...base, BRAGI_AGENT: 'claude', BRAGI_AGENT_MODEL: 'm-store' }), resolveDistill({ ...base, BRAGI_AGENT: 'anthropic', BRAGI_DISTILL: 'claude', BRAGI_DISTILL_MODEL: 'm-store-distill' })]) {
          const { runId } = await runs.start({ input: 'hello', idempotencyKey: `s-${Math.random()}`, conversationKey: 'c' });
          await until(() => runs.get(runId), run => run.status !== 'running', 'the CLI run');
        }
        const leaked = Object.keys(process.env).filter(k => String(process.env[k]).includes(CANARY));
        assert.deepEqual(leaked, [], 'the process environment never held the key');
      } finally { useSecrets(null); }
    });
    const seen = await cli.seen();
    assert.equal(seen.length, 2);
    for (const { argv, env } of seen) assert.ok(!json(argv).includes(CANARY) && !json(env).includes(CANARY), 'no CLI argv or env has the key');
    assert.deepEqual((await readdir(dir)), ['anthropic-api-key.bin']);
    const leaks = [];
    for (const file of await filesUnder(tmp, cliDir)) if ((await readFile(file)).includes(CANARY)) leaks.push(path.relative(tmp, file));
    assert.deepEqual(leaks, [], 'no file, the encrypted one included, has the key in the clear');
  } finally { await rm(tmp, { recursive: true, force: true }); }
});
