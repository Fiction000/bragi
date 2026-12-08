// The Settings screen's server side: the agent choice and the API key (which is never sent back), taking Bragi out of an
// MCP client's file again, the range change, and the 404 boundary server mode keeps. Temporary homes and hand-built
// environments only: no real Keychain, no real settings.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createEditorServer } from '../server.mjs';
import { mcpRegister, mcpStatus, mcpUnregister } from '../mcp-register.mjs';
import { testSecrets } from './fixtures/secret-store.mjs';

const CLAUDE = process.platform === 'win32' ? 'claude.cmd' : 'claude';
const STAND_IN = 'stand-in-key-SECRETSECRETSECRETSECRET';
const launch = { command: '/apps/Bragi', args: ['/apps/server/mcp.mjs'], env: { BRAGI_CONFIG: '/data/bragi.config.json' }, blocked: null };
const json = async file => JSON.parse(await readFile(file, 'utf8'));
const put = async (file, text) => { await mkdir(path.dirname(file), { recursive: true }); await writeFile(file, text); };

async function withHome(body) {
  const home = await realpath(await mkdtemp(path.join(os.tmpdir(), 'bragi-settings-')));
  try { await body(home); } finally { await rm(home, { recursive: true, force: true }); }
}

async function workspace(home, { withClaude = true, settings = {} } = {}) {
  const vault = path.join(home, 'notes');
  await put(path.join(vault, 'a.md'), '# A\n\nText.\n');
  await put(path.join(vault, 'b.md'), '# B\n\nText.\n');
  const bin = path.join(home, 'bin');
  await mkdir(bin);
  if (withClaude) { await writeFile(path.join(bin, CLAUDE), '#!/bin/sh\n'); await chmod(path.join(bin, CLAUDE), 0o755); }
  const configFile = path.join(home, 'app data', 'bragi.config.json');
  await put(configFile, JSON.stringify({ layout: 'plain', vault, drafts: '.bragi/runs', ledger: '.bragi/ledger', proposals: '.bragi/proposals', agent: 'claude', scope: { kind: 'folder', folders: [''] }, ...settings }));
  const env = { PATH: bin, APPDATA: path.join(home, 'AppData', 'Roaming'), BRAGI_AGENT: 'claude' };
  const stored = [];
  const setup = { configFile, home, env, secrets: testSecrets({ stored }) };
  const options = { draftsRoot: path.join(vault, '.bragi', 'runs'), ledgerDir: path.join(vault, '.bragi', 'ledger'), proposalsDir: path.join(vault, '.bragi', 'proposals'), plainRoot: vault, scope: { kind: 'folder', folders: [''] }, github: null, taskNotesDir: null, distill: null };
  return { vault, configFile, env, setup, stored, options };
}

async function serve(options, body) {
  const server = await createEditorServer({ port: 0, desktopToken: null, webhookUrl: undefined, ...options });
  const origin = `http://127.0.0.1:${server.address().port}`;
  const send = (url, method, payload) => fetch(`${origin}${url}`, { method, headers: { 'content-type': 'application/json', origin }, ...(payload === undefined ? {} : { body: JSON.stringify(payload) }) });
  try { await body({ origin, get: url => send(url, 'GET'), post: (url, payload) => send(url, 'POST', payload) }); } finally { await new Promise(resolve => server.close(resolve)); }
}

test('settings report the agent in use and what is installed, and never a key', async () => {
  await withHome(async home => {
    const w = await workspace(home);
    w.env.BRAGI_ANTHROPIC_API_KEY = STAND_IN;
    await serve({ ...w.options, setup: w.setup }, async ({ get }) => {
      const answer = await get('/api/settings');
      assert.equal(answer.status, 200);
      const text = await answer.text();
      assert.deepEqual(JSON.parse(text), { agent: { mode: 'claude', claudeFound: true, keyConfigured: true } });
      assert.ok(!text.includes(STAND_IN) && !text.includes('SECRET'), text);
    });
  });
});

test('settings say when Claude Code is not found and no key is set', async () => {
  await withHome(async home => {
    const w = await workspace(home, { withClaude: false });
    await serve({ ...w.options, setup: { ...w.setup, lookup: { home, systemDirs: [] } } }, async ({ get }) => {
      assert.deepEqual(await (await get('/api/settings')).json(), { agent: { mode: 'claude', claudeFound: false, keyConfigured: false } });
    });
  });
});

test('choosing the API key stores the key, switches the agent, and echoes nothing of the key', async () => {
  await withHome(async home => {
    const w = await workspace(home);
    await serve({ ...w.options, setup: w.setup }, async ({ post, get }) => {
      const answer = await post('/api/settings/agent', { agent: 'anthropic', apiKey: STAND_IN });
      assert.equal(answer.status, 200);
      const text = await answer.text();
      assert.deepEqual(JSON.parse(text), { agent: { mode: 'anthropic', claudeFound: true, keyConfigured: true } });
      assert.ok(!text.includes('SECRET'), text);
      assert.deepEqual(w.stored, [STAND_IN]);
      assert.equal(w.env.BRAGI_AGENT, 'anthropic');
      // The settings file names the agent; the key is in no file of Bragi's.
      const saved = await json(w.configFile);
      assert.equal(saved.agent, 'anthropic');
      assert.equal(saved.claudeBin, undefined);
      assert.ok(!(await readFile(w.configFile, 'utf8')).includes('SECRET'));
      // Later reads report the key as set without carrying it.
      assert.ok(!(await (await get('/api/settings')).text()).includes('SECRET'));
    });
  });
});

test('a key is replaced without choosing the agent again, and a key that is already set is enough to switch', async () => {
  await withHome(async home => {
    const w = await workspace(home);
    w.env.BRAGI_ANTHROPIC_API_KEY = STAND_IN;
    await serve({ ...w.options, setup: w.setup }, async ({ post }) => {
      assert.equal((await post('/api/settings/agent', { agent: 'anthropic' })).status, 200);
      assert.deepEqual(w.stored, []);
      const NEXT = 'stand-in-key-OTHEROTHEROTHEROTHER';
      assert.equal((await post('/api/settings/agent', { agent: 'anthropic', apiKey: NEXT })).status, 200);
      assert.deepEqual(w.stored, [NEXT]);
      // The new key is used at once, from this process's memory: the environment is left as it was (I2).
      assert.equal(w.setup.secrets.chosen('anthropic-api-key'), NEXT);
      assert.equal(w.env.BRAGI_ANTHROPIC_API_KEY, STAND_IN);
    });
  });
});

test('a bad key, a missing key, an unknown agent and a missing Claude Code are refused with a code, and nothing changes', async () => {
  await withHome(async home => {
    const w = await workspace(home, { withClaude: false });
    const before = await readFile(w.configFile, 'utf8');
    await serve({ ...w.options, setup: { ...w.setup, lookup: { home, systemDirs: [] } } }, async ({ post }) => {
      const refuse = async (body, code) => {
        const answer = await post('/api/settings/agent', body);
        assert.equal(answer.status, 400);
        const text = await answer.text();
        assert.equal(JSON.parse(text).code, code);
        assert.ok(!text.includes('not-a-key') && !text.includes('SECRET'), text);
      };
      await refuse({ agent: 'anthropic', apiKey: 'not-a-key' }, 'badKey');
      await refuse({ agent: 'anthropic' }, 'noKey');
      await refuse({ agent: 'gpt' }, 'agent');
      await refuse({ agent: 'claude' }, 'noClaude');
      assert.equal(w.stored.length, 0);
      assert.equal(await readFile(w.configFile, 'utf8'), before);
      assert.equal(w.env.BRAGI_AGENT, 'claude');
    });
  });
});

test('a key that cannot be stored is reported without the key, and the agent is not switched', async () => {
  await withHome(async home => {
    const w = await workspace(home);
    const failing = { ...w.setup, secrets: testSecrets({ fail: Object.assign(new Error('Could not save the key to Keychain'), { status: 500, code: 'keychain' }) }) };
    await serve({ ...w.options, setup: failing }, async ({ post }) => {
      const answer = await post('/api/settings/agent', { agent: 'anthropic', apiKey: STAND_IN });
      assert.equal(answer.status, 500);
      const text = await answer.text();
      assert.equal(JSON.parse(text).code, 'keychain');
      assert.ok(!text.includes('SECRET'), text);
      assert.equal((await json(w.configFile)).agent, 'claude');
      assert.equal(w.env.BRAGI_ANTHROPIC_API_KEY, undefined);
      assert.equal(failing.secrets.peek('anthropic-api-key'), null);
    });
  });
});

test('the settings API only answers the right methods, JSON from this origin', async () => {
  await withHome(async home => {
    const w = await workspace(home);
    await serve({ ...w.options, setup: w.setup }, async ({ origin, get, post }) => {
      assert.equal((await post('/api/settings', {})).status, 405);
      assert.equal((await get('/api/settings/agent')).status, 405);
      assert.equal((await get('/api/settings/other')).status, 404);
      const foreign = await fetch(`${origin}/api/settings/agent`, { method: 'POST', headers: { 'content-type': 'application/json', origin: 'http://evil.example' }, body: JSON.stringify({ agent: 'claude' }) });
      assert.equal(foreign.status, 403);
    });
  });
});

test('before a folder is chosen the settings API says setup is needed', async () => {
  await withHome(async home => {
    await serve({ setup: { configFile: path.join(home, 'bragi.config.json'), home, env: {} } }, async ({ get, post }) => {
      assert.equal((await get('/api/settings')).status, 409);
      assert.equal((await post('/api/settings/agent', { agent: 'claude' })).status, 409);
      assert.deepEqual(await readdir(home), []);
    });
  });
});

test('server mode has no settings API: 404 for every part, and nothing is written', async () => {
  await withHome(async home => {
    const w = await workspace(home);
    const before = (await readdir(home)).sort();
    await serve(w.options, async ({ get, post }) => {
      assert.equal((await get('/api/settings')).status, 404);
      assert.equal((await post('/api/settings/agent', { agent: 'anthropic', apiKey: STAND_IN })).status, 404);
      assert.equal((await post('/api/mcp/unregister', { client: 'claude-code' })).status, 404);
      assert.equal((await get('/api/activity/info')).status, 404);
      assert.equal((await post('/api/setup/scope', { scope: { kind: 'folder', folders: [''] } })).status, 404);
      assert.deepEqual((await readdir(home)).sort(), before);
    });
  });
});

test('the range changes through the API Settings uses, and the settings file keeps the agent', async () => {
  await withHome(async home => {
    const w = await workspace(home);
    await put(path.join(w.vault, 'sub', 'c.md'), '# C\n');
    await serve({ ...w.options, setup: w.setup }, async ({ post, get }) => {
      const answer = await post('/api/setup/scope', { scope: { kind: 'folder', folders: ['sub'] } });
      assert.equal(answer.status, 200);
      assert.deepEqual((await answer.json()).scope, { kind: 'folder', folders: ['sub'] });
      const saved = await json(w.configFile);
      assert.deepEqual([saved.agent, saved.scope.folders], ['claude', ['sub']]);
      const scan = await (await get('/api/dashboard')).json();
      assert.equal(scan.scope.count, 1);
      assert.equal(scan.scope.root, 'notes');
    });
  });
});

for (const client of ['claude-code', 'claude-desktop', 'cursor']) {
  test(`unregistering ${client} removes Bragi's entry and keeps everything else, byte for the rest`, async () => {
    await withHome(async home => {
      const env = { APPDATA: path.join(home, 'AppData', 'Roaming') };
      const ctx = { home, env, launch };
      const file = (await mcpStatus(ctx)).clients.find(c => c.id === client).path;
      await put(file, JSON.stringify({ keep: 1, mcpServers: { other: { command: 'x' } } }));
      await mcpRegister(client, ctx);
      assert.ok('bragi' in (await json(file)).mcpServers);
      const done = await mcpUnregister(client, ctx);
      assert.equal(done.state, 'absent');
      assert.deepEqual(await json(file), { keep: 1, mcpServers: { other: { command: 'x' } } });
      // Taking out what is not there changes nothing, not even the file's text.
      const text = await readFile(file, 'utf8');
      assert.equal((await mcpUnregister(client, ctx)).state, 'absent');
      assert.equal(await readFile(file, 'utf8'), text);
    });
  });
}

test('unregistering creates no file, leaves a broken file as it is, and refuses an unknown client', async () => {
  await withHome(async home => {
    const env = { APPDATA: path.join(home, 'AppData', 'Roaming') };
    const ctx = { home, env, launch };
    assert.equal((await mcpUnregister('claude-code', ctx)).state, 'absent');
    assert.deepEqual(await readdir(home), []);
    const file = (await mcpStatus(ctx)).clients.find(c => c.id === 'claude-code').path;
    await put(file, '{ not json');
    await assert.rejects(mcpUnregister('claude-code', ctx), { code: 'parse' });
    assert.equal(await readFile(file, 'utf8'), '{ not json');
    await assert.rejects(mcpUnregister('../../etc/passwd', ctx), { code: 'client', status: 400 });
  });
});

test('unregistering works through the API, and the status afterwards says absent', async () => {
  await withHome(async home => {
    const w = await workspace(home);
    await serve({ ...w.options, setup: w.setup }, async ({ get, post }) => {
      for (const client of ['claude-code', 'cursor']) {
        assert.equal((await post('/api/mcp/register', { client })).status, 200);
        const done = await post('/api/mcp/unregister', { client });
        assert.equal(done.status, 200);
        assert.equal((await done.json()).state, 'absent');
        const status = await (await get('/api/mcp')).json();
        assert.equal(status.clients.find(c => c.id === client).state, 'absent');
      }
      assert.equal((await post('/api/mcp/unregister', { client: '/etc/passwd' })).status, 400);
      assert.equal((await get('/api/mcp/unregister')).status, 405);
    });
  });
});
