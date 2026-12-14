// A3-4: the agent cards come from the registry, and a choice is checked with the provider's probe() before anything is
// saved. A refused key or a failed probe leaves the settings file byte for byte and the key store empty (I2, I6); the
// answer carries the kind of failure (§4.5), never the key. The probe is injected at the server's `setup`, so no test here
// reaches a real CLI or API except the registry's own probe, which runs against local stand-ins.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createEditorServer } from '../server.mjs';
import { ProviderError } from '../providers/errors.mjs';
import { registry } from '../providers/registry.mjs';
import { testSecrets } from './fixtures/secret-store.mjs';

const CLAUDE = process.platform === 'win32' ? 'claude.cmd' : 'claude';
const ENV_KEY = ['stand-in-key', 'ENVENVENVENVENVENV'].join('-');
const CANARY = 'bragi-canary-pr0bek3y0123456789abcd';
const put = async (file, text) => { await mkdir(path.dirname(file), { recursive: true }); await writeFile(file, text); };

async function withHome(body) {
  const home = await realpath(await mkdtemp(path.join(os.tmpdir(), 'bragi-picker-')));
  try { await body(home); } finally { await rm(home, { recursive: true, force: true }); }
}

/** A desktop server with a chosen folder (`ready`) or at first launch, and a probe that records what it was asked. */
async function desktop(home, { ready = true, withClaude = true, probe = async () => ({ ok: true }) } = {}) {
  const vault = path.join(home, 'notes');
  await put(path.join(vault, 'a.md'), '# A\n\nText.\n');
  const bin = path.join(home, 'bin');
  await mkdir(bin);
  if (withClaude) { await writeFile(path.join(bin, CLAUDE), '#!/bin/sh\n'); await chmod(path.join(bin, CLAUDE), 0o755); }
  const configFile = path.join(home, 'app data', 'bragi.config.json');
  await put(configFile, ready ? JSON.stringify({ layout: 'plain', vault, drafts: '.bragi/runs', ledger: '.bragi/ledger', proposals: '.bragi/proposals', agent: 'claude', scope: { kind: 'folder', folders: [''] } }) : '{}\n');
  const env = { PATH: bin, APPDATA: path.join(home, 'AppData', 'Roaming') };
  const stored = [], probed = [];
  const setup = { configFile, home, env, secrets: testSecrets({ stored }), lookup: { home, systemDirs: [] }, probe: async (choice, probeEnv) => { probed.push({ ...choice, env: probeEnv }); return probe(choice); } };
  const options = ready
    ? { draftsRoot: path.join(vault, '.bragi', 'runs'), ledgerDir: path.join(vault, '.bragi', 'ledger'), proposalsDir: path.join(vault, '.bragi', 'proposals'), plainRoot: vault, scope: { kind: 'folder', folders: [''] } }
    : {};
  const server = await createEditorServer({ port: 0, desktopToken: null, webhookUrl: undefined, github: null, taskNotesDir: null, distill: null, setup, ...options });
  const origin = `http://127.0.0.1:${server.address().port}`;
  const send = async (url, method, payload) => {
    const response = await fetch(`${origin}${url}`, { method, headers: { 'content-type': 'application/json', origin }, ...(payload === undefined ? {} : { body: JSON.stringify(payload) }) });
    const text = await response.text();
    return { status: response.status, text, body: JSON.parse(text) };
  };
  return { vault, configFile, env, stored, probed, bin, get: url => send(url, 'GET'), post: (url, payload) => send(url, 'POST', payload), close: () => new Promise(resolve => server.close(resolve)) };
}

test('both screens get the cards from the registry, in its order, with safe facts only', async () => {
  await withHome(async home => {
    const app = await desktop(home, { ready: false });
    try {
      const { body, text } = await app.get('/api/setup');
      assert.deepEqual(body.agents, [
        { id: 'claude-cli', agent: 'claude', kind: 'cli', label: { ja: 'Claude Code', en: 'Claude Code' }, detected: true, bin: path.join(app.bin, CLAUDE), installUrl: 'https://docs.claude.com/en/docs/claude-code/setup' },
        { id: 'anthropic', agent: 'anthropic', kind: 'apiKey', label: { ja: 'Anthropic API', en: 'Anthropic API' }, detected: true, keyConfigured: false, keyPrefixes: ['sk-ant-'] },
      ]);
      // The runs server is chosen through the environment only: it has no card.
      assert.ok(!text.includes('hermes'));
    } finally { await app.close(); }
  });
  await withHome(async home => {
    const app = await desktop(home, { withClaude: false });
    try {
      app.env.BRAGI_ANTHROPIC_API_KEY = CANARY;
      const { body, text } = await app.get('/api/settings');
      // Settings draws no path of this machine, so none is sent.
      assert.deepEqual(body.agents.map(a => [a.id, a.detected, a.bin, a.keyConfigured]), [['claude-cli', false, undefined, undefined], ['anthropic', true, undefined, true]]);
      assert.ok(!text.includes(CANARY) && !text.includes(home), text);
    } finally { await app.close(); }
  });
});

test('settings: a key whose probe fails is not kept, and the settings file is byte for byte as it was', async () => {
  await withHome(async home => {
    const app = await desktop(home, { probe: async () => { throw new ProviderError('auth', 'anthropic'); } });
    try {
      const before = await readFile(app.configFile);
      const answer = await app.post('/api/settings/agent', { agent: 'anthropic', apiKey: CANARY });
      assert.equal(answer.status, 400);
      assert.deepEqual({ code: answer.body.code, errorCode: answer.body.errorCode, provider: answer.body.provider }, { code: 'probe', errorCode: 'auth', provider: 'anthropic' });
      assert.ok(!answer.text.includes(CANARY), answer.text);
      assert.deepEqual(await readFile(app.configFile), before);
      assert.deepEqual(app.stored, []);
      // The probe was given the key just entered, not one from before.
      assert.equal(app.probed.length, 1);
      assert.equal(app.probed[0].id, 'anthropic');
      assert.equal(app.probed[0].apiKey, CANARY);
      assert.equal(app.env.BRAGI_AGENT, undefined, 'the running agent is not switched either');
      assert.equal((await app.get('/api/settings')).body.agent.keyConfigured, false);
    } finally { await app.close(); }
  });
});

test('settings: Claude Code whose probe fails is not chosen; one that answers is', async () => {
  await withHome(async home => {
    let fails = true;
    const app = await desktop(home, { probe: async () => { if (fails) throw new ProviderError('not_logged_in', 'claude-cli'); return { ok: true }; } });
    try {
      await writeFile(app.configFile, JSON.stringify({ ...JSON.parse(await readFile(app.configFile, 'utf8')), agent: 'anthropic' }));
      app.env.BRAGI_ANTHROPIC_API_KEY = ENV_KEY;
      const before = await readFile(app.configFile);
      const refused = await app.post('/api/settings/agent', { agent: 'claude' });
      assert.equal(refused.status, 400);
      assert.equal(refused.body.errorCode, 'not_logged_in');
      assert.deepEqual(await readFile(app.configFile), before);
      assert.deepEqual(app.probed.map(p => [p.id, p.bin]), [['claude-cli', path.join(app.bin, CLAUDE)]]);
      fails = false;
      assert.equal((await app.post('/api/settings/agent', { agent: 'claude' })).status, 200);
      assert.equal(JSON.parse(await readFile(app.configFile, 'utf8')).agent, 'claude');
    } finally { await app.close(); }
  });
});

test('a key of the wrong shape is refused before any probe, and nothing is written', async () => {
  await withHome(async home => {
    const app = await desktop(home);
    try {
      const before = await readFile(app.configFile);
      const answer = await app.post('/api/settings/agent', { agent: 'anthropic', apiKey: 'not a key' });
      assert.equal(answer.status, 400);
      assert.equal(answer.body.code, 'badKey');
      assert.deepEqual(app.probed, []);
      assert.deepEqual(app.stored, []);
      assert.deepEqual(await readFile(app.configFile), before);
    } finally { await app.close(); }
  });
});

test('a key already kept is switched to without a probe: nothing new was entered', async () => {
  await withHome(async home => {
    const app = await desktop(home, { probe: async () => { throw new ProviderError('network', 'anthropic'); } });
    try {
      app.env.BRAGI_ANTHROPIC_API_KEY = ENV_KEY;
      assert.equal((await app.post('/api/settings/agent', { agent: 'anthropic' })).status, 200);
      assert.deepEqual(app.probed, []);
    } finally { await app.close(); }
  });
});

test('first launch: a failed probe leaves the settings file, the store and the chosen folder as they were', async () => {
  await withHome(async home => {
    const app = await desktop(home, { ready: false, probe: async () => { throw new ProviderError('auth', 'anthropic'); } });
    try {
      const before = await readFile(app.configFile);
      const answer = await app.post('/api/setup', { folder: app.vault, agent: 'anthropic', apiKey: CANARY, lang: 'ja' });
      assert.equal(answer.status, 400);
      assert.equal(answer.body.errorCode, 'auth');
      assert.ok(!answer.text.includes(CANARY));
      assert.deepEqual(await readFile(app.configFile), before);
      assert.deepEqual(app.stored, []);
      assert.deepEqual(await readdir(app.vault), ['a.md'], 'no .bragi and no sample');
      // Still at the setup screen, and the next try works.
      assert.equal((await app.get('/api/setup')).body.needed, true);
    } finally { await app.close(); }
  });
});

test('first launch: the probe sees the key entered, and a passing probe sets up', async () => {
  await withHome(async home => {
    const app = await desktop(home, { ready: false });
    try {
      const answer = await app.post('/api/setup', { folder: app.vault, agent: 'anthropic', apiKey: CANARY, lang: 'ja' });
      assert.equal(answer.status, 200, answer.text);
      assert.deepEqual(app.probed.map(p => [p.id, p.apiKey]), [['anthropic', CANARY]]);
      assert.deepEqual(app.stored, [CANARY]);
      assert.equal(JSON.parse(await readFile(app.configFile, 'utf8')).agent, 'anthropic');
    } finally { await app.close(); }
  });
});

test('first launch: starting without an agent (none/null) skips probe, creates sample workspace, and allows configuring an agent later', async () => {
  await withHome(async home => {
    const app = await desktop(home, {
      ready: false,
      withClaude: false,
      probe: async () => { throw new ProviderError('not_logged_in', 'claude-cli'); },
    });
    try {
      const answer = await app.post('/api/setup', { sample: true, agent: 'none', lang: 'en' });
      assert.equal(answer.status, 200, answer.text);
      assert.deepEqual(app.probed, [], 'no probe is invoked when starting without an agent');
      assert.equal(answer.body.sample, 'Welcome to Bragi.md');
      assert.equal((await app.get('/api/setup')).body.needed, false);
      const saved = JSON.parse(await readFile(app.configFile, 'utf8'));
      assert.equal('agent' in saved, false, 'agent key is omitted when starting without an agent');
      const settings = await app.get('/api/settings');
      assert.equal(settings.status, 200);
      assert.equal(settings.body.agent.mode, null);
    } finally { await app.close(); }
  });
  await withHome(async home => {
    const app = await desktop(home, { ready: false, withClaude: false });
    try {
      const answer = await app.post('/api/setup', { sample: true, agent: null, lang: 'ja' });
      assert.equal(answer.status, 200, answer.text);
      assert.deepEqual(app.probed, []);
      assert.equal(answer.body.sample, 'Bragi へようこそ.md');
      const configured = await app.post('/api/settings/agent', { agent: 'anthropic', apiKey: CANARY });
      assert.equal(configured.status, 200, configured.text);
      assert.equal(configured.body.agent.mode, 'anthropic');
      assert.equal(JSON.parse(await readFile(app.configFile, 'utf8')).agent, 'anthropic');
    } finally { await app.close(); }
  });
});

// The registry's own probe, which the desktop app hands the server: the candidate key against a stand-in API.
test('registry.probe checks the key entered against the API, and says only the kind when it is refused', async () => {
  const seen = [];
  let status = 401;
  const api = http.createServer((req, res) => { seen.push([req.method, req.url, req.headers['x-api-key']]); res.writeHead(status, { 'content-type': 'application/json' }); res.end(status === 200 ? '{"data":[]}' : JSON.stringify({ error: { message: `bad key ${req.headers['x-api-key']}` } })); });
  await new Promise(resolve => api.listen(0, '127.0.0.1', resolve));
  try {
    const env = { BRAGI_ANTHROPIC_BASE_URL: `http://127.0.0.1:${api.address().port}` };
    await assert.rejects(registry.probe({ id: 'anthropic', apiKey: CANARY }, env), error => error instanceof ProviderError && error.kind === 'auth' && !error.message.includes(CANARY));
    status = 200;
    assert.equal((await registry.probe({ id: 'anthropic', apiKey: CANARY }, env)).ok, true);
    assert.deepEqual(seen, [['GET', '/v1/models', CANARY], ['GET', '/v1/models', CANARY]]);
  } finally { await new Promise(resolve => api.close(resolve)); }
});

// On Windows a missing .exe is started directly (a .cmd goes through cmd.exe, which claude-cli.mjs sorts by its exit code).
test('registry.probe: a CLI that is not there is not_installed; a provider with no card is unsupported', async () => {
  await withHome(async home => {
    await assert.rejects(registry.probe({ id: 'claude-cli', bin: path.join(home, 'none', process.platform === 'win32' ? 'claude.exe' : 'claude') }, { PATH: '' }), error => error.kind === 'not_installed');
    await assert.rejects(registry.probe({ id: 'hermes-runs' }, {}), error => error.kind === 'unsupported');
  });
});
