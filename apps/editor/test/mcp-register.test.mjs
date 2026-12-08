// "Connect your agent": the desktop app writes its own MCP server into supported clients' settings (Claude Code, Claude Desktop, Cursor)
// and abstracts registration into jsonFile / ownCli modes.
// Every test uses a temporary home and a hand-built environment, so the developer's real settings are never read or written.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createEditorServer } from '../server.mjs';
import { atomicWrite } from '../atomic.mjs';
import { createMcpRegistrar, mcpClients, mcpConfigPath, mcpLaunch, mcpRegister, mcpStatus, mcpUnregister } from '../mcp-register.mjs';
import { callMcp } from './fixtures/mcp-call.mjs';

const launch = { command: '/apps/Bragi', args: ['/apps/server/mcp.mjs'], env: { BRAGI_CONFIG: '/data/bragi.config.json', ELECTRON_RUN_AS_NODE: '1' }, blocked: null };
const CLIENTS = ['claude-code', 'claude-desktop', 'cursor'];
const sha = async file => createHash('sha256').update(await readFile(file)).digest('hex');
const json = async file => JSON.parse(await readFile(file, 'utf8'));

async function withHome(body) {
  const home = await realpath(await mkdtemp(path.join(os.tmpdir(), 'bragi-mcp-')));
  const env = { APPDATA: path.join(home, 'AppData', 'Roaming') };
  try { await body({ home, env, ctx: { home, env, launch } }); } finally { await rm(home, { recursive: true, force: true }); }
}
const put = async (file, text) => { await mkdir(path.dirname(file), { recursive: true }); await writeFile(file, text); };
const stateOf = async (ctx, client) => (await mcpStatus(ctx)).clients.find(c => c.id === client);

test('the settings paths on macOS, Windows and Linux', () => {
  const at = (client, platform, home, env = {}) => mcpConfigPath(client, { platform, home, env });
  assert.equal(at('claude-code', 'darwin', '/mac/a'), '/mac/a/.claude.json');
  assert.equal(at('claude-code', 'linux', '/nix/a'), '/nix/a/.claude.json');
  assert.equal(at('claude-code', 'win32', 'C:\\win\\a'), 'C:\\win\\a\\.claude.json');
  assert.equal(at('claude-code', 'darwin', '/mac/a', { CLAUDE_CONFIG_DIR: '/cfg/claude' }), '/cfg/claude/.claude.json');
  assert.equal(at('claude-code', 'darwin', '/mac/a', { CLAUDE_CONFIG_DIR: '' }), '/mac/a/.claude.json');
  assert.equal(at('claude-desktop', 'darwin', '/mac/a'), '/mac/a/Library/Application Support/Claude/claude_desktop_config.json');
  assert.equal(at('claude-desktop', 'win32', 'C:\\win\\a', { APPDATA: 'D:\\Roaming' }), 'D:\\Roaming\\Claude\\claude_desktop_config.json');
  assert.equal(at('claude-desktop', 'win32', 'C:\\win\\a'), 'C:\\win\\a\\AppData\\Roaming\\Claude\\claude_desktop_config.json');
  assert.equal(at('claude-desktop', 'linux', '/nix/a'), '/nix/a/.config/Claude/claude_desktop_config.json');
  assert.equal(at('claude-desktop', 'linux', '/nix/a', { XDG_CONFIG_HOME: '/xdg' }), '/xdg/Claude/claude_desktop_config.json');
  assert.equal(at('claude-desktop', 'linux', '/nix/a', { XDG_CONFIG_HOME: 'relative' }), '/nix/a/.config/Claude/claude_desktop_config.json');
  assert.equal(at('cursor', 'darwin', '/mac/a'), '/mac/a/.cursor/mcp.json');
  assert.equal(at('cursor', 'linux', '/nix/a'), '/nix/a/.cursor/mcp.json');
  assert.equal(at('cursor', 'win32', 'C:\\win\\a'), 'C:\\win\\a\\.cursor\\mcp.json');
});

test('a client outside the list is refused', async () => {
  await withHome(async ({ home, ctx }) => {
    for (const client of ['windsurf', '', '__proto__', 'constructor', undefined, ['claude-code']]) {
      assert.throws(() => mcpConfigPath(client, ctx), { code: 'client' });
      await assert.rejects(mcpRegister(client, ctx), { code: 'client', status: 400 });
    }
    assert.deepEqual(await readdir(home), []);
  });
});

test('looking at the state creates nothing', async () => {
  await withHome(async ({ home, ctx }) => {
    assert.deepEqual(mcpClients(), [
      { id: 'claude-code', name: 'Claude Code', mode: 'jsonFile' },
      { id: 'claude-desktop', name: 'Claude Desktop', mode: 'jsonFile' },
      { id: 'cursor', name: 'Cursor', mode: 'jsonFile' },
    ]);
    const status = await mcpStatus(ctx);
    assert.deepEqual(status.clients.map(c => [c.id, c.mode, c.state]), CLIENTS.map(id => [id, 'jsonFile', 'absent']));
    assert.deepEqual(status.entry, { command: launch.command, args: launch.args, env: launch.env });
    assert.deepEqual(await readdir(home), []);
  });
});

for (const client of CLIENTS) {
  const entry = { ...(client === 'claude-code' ? { type: 'stdio' } : {}), command: launch.command, args: launch.args, env: launch.env };

  test(`${client}: the first registration creates the folders and the file`, async () => {
    await withHome(async ({ ctx }) => {
      const done = await mcpRegister(client, ctx);
      assert.equal(done.state, 'current');
      assert.equal(done.path, mcpConfigPath(client, ctx));
      assert.deepEqual(await json(done.path), { mcpServers: { bragi: entry } });
      assert.equal((await stateOf(ctx, client)).state, 'current');
    });
  });

  test(`${client}: other keys and other servers are kept, and a second press changes nothing`, async () => {
    await withHome(async ({ ctx }) => {
      const file = mcpConfigPath(client, ctx);
      const before = { numStartups: 7, nested: { a: [1, 'に', null] }, mcpServers: { other: { command: 'x', args: ['y'] }, 'bragi-old': { command: 'z' } }, projects: { '/p': { mcpServers: { bragi: { command: 'local' } } } } };
      await put(file, JSON.stringify(before));
      assert.equal((await stateOf(ctx, client)).state, 'absent');
      await mcpRegister(client, ctx);
      assert.deepEqual(await json(file), { ...before, mcpServers: { ...before.mcpServers, bragi: entry } });
      const hash = await sha(file), written = (await stat(file)).mtimeMs;
      assert.equal((await mcpRegister(client, ctx)).state, 'current');
      assert.equal(await sha(file), hash);
      assert.equal((await stat(file)).mtimeMs, written, 'an up-to-date file is not rewritten');
      assert.deepEqual(await readdir(path.dirname(file)).then(names => names.filter(n => n.endsWith('.tmp'))), []);
    });
  });

  test(`${client}: a moved app or a changed settings path shows as outdated and is updated in place`, async () => {
    await withHome(async ({ ctx }) => {
      const file = mcpConfigPath(client, ctx);
      await mcpRegister(client, ctx);
      for (const next of [
        { ...launch, command: '/elsewhere/Bragi' },
        { ...launch, args: ['/elsewhere/mcp.mjs'] },
        { ...launch, env: { ...launch.env, BRAGI_CONFIG: '/data/other.json' } },
        { ...launch, env: { BRAGI_CONFIG: launch.env.BRAGI_CONFIG } },
      ]) {
        const moved = { ...ctx, launch: next };
        assert.equal((await stateOf(moved, client)).state, 'outdated');
        await mcpRegister(client, moved);
        const saved = await json(file);
        assert.deepEqual(Object.keys(saved.mcpServers), ['bragi']);
        assert.deepEqual([saved.mcpServers.bragi.command, saved.mcpServers.bragi.args, saved.mcpServers.bragi.env], [next.command, next.args, next.env]);
        await mcpRegister(client, ctx);
      }
    });
  });

  test(`${client}: a broken or unexpected file is never overwritten`, async () => {
    for (const [text, code] of [['{ broken', 'parse'], ['', 'parse'], ['{"mcpServers":{},}', 'parse'], ['[]', 'shape'], ['null', 'shape'], ['"text"', 'shape'], ['{"mcpServers":[]}', 'shape'], ['{"mcpServers":null}', 'shape'], ['{"mcpServers":"x"}', 'shape']]) {
      await withHome(async ({ ctx }) => {
        const file = mcpConfigPath(client, ctx);
        await put(file, text);
        const hash = await sha(file);
        const seen = await stateOf(ctx, client);
        assert.deepEqual([seen.state, seen.code], ['error', code], text);
        await assert.rejects(mcpRegister(client, ctx), { code, status: 409 });
        assert.equal(await sha(file), hash, text);
        assert.deepEqual(await readdir(path.dirname(file)).then(names => names.filter(n => n.endsWith('.tmp'))), []);
      });
    }
  });
}

test('a file saved with a byte order mark is read and kept', async () => {
  for (const client of CLIENTS) {
    await withHome(async ({ ctx }) => {
      const file = mcpConfigPath(client, ctx);
      await put(file, '\ufeff{"keep":true}');
      assert.equal((await stateOf(ctx, client)).state, 'absent');
      assert.equal((await mcpRegister(client, ctx)).state, 'current');
      assert.equal((await json(file)).keep, true);
    });
  }
});

// An invisible character in the source is lost by tools and unreadable in a diff.
test('the byte order mark is written as an escape in the source', async () => {
  const source = await readFile(new URL('../mcp-register.mjs', import.meta.url), 'utf8');
  assert.ok(!source.includes(String.fromCharCode(0xfeff)), 'a literal U+FEFF is in the source');
  assert.ok(source.includes('replace(/^\\ufeff/'), 'the escape is missing');
});

test('a settings path that is a folder is reported as unreadable', async () => {
  await withHome(async ({ ctx }) => {
    await mkdir(mcpConfigPath('claude-code', ctx), { recursive: true });
    assert.equal((await stateOf(ctx, 'claude-code')).code, 'read');
    await assert.rejects(mcpRegister('claude-code', ctx), { code: 'read', status: 409 });
  });
});

test('a symlinked settings file stays a link and its target is updated', { skip: process.platform === 'win32' }, async () => {
  await withHome(async ({ home, ctx }) => {
    const real = path.join(home, 'dotfiles', 'claude.json'), link = mcpConfigPath('claude-code', ctx);
    await put(real, '{"keep":1}');
    await symlink(real, link);
    await mcpRegister('claude-code', ctx);
    assert.ok((await lstat(link)).isSymbolicLink());
    assert.equal((await json(real)).mcpServers.bragi.command, launch.command);
    await rm(real);
    assert.equal((await stateOf(ctx, 'claude-code')).code, 'read');
    await assert.rejects(mcpRegister('claude-code', ctx), { code: 'read' });
    assert.ok((await lstat(link)).isSymbolicLink());
  });
});

test('the permissions of an existing settings file are kept', { skip: process.platform === 'win32' }, async () => {
  await withHome(async ({ ctx }) => {
    const file = mcpConfigPath('claude-desktop', ctx);
    await put(file, '{}');
    await chmod(file, 0o640);
    await mcpRegister('claude-desktop', ctx);
    assert.equal((await stat(file)).mode & 0o777, 0o640);
  });
});

test('atomicWrite gives up and cleans up when its last check fails', async () => {
  await withHome(async ({ home }) => {
    const file = path.join(home, 'f.json');
    await writeFile(file, 'old');
    await assert.rejects(atomicWrite(file, 'new', { beforeRename: async () => { throw new Error('changed'); } }), /changed/);
    assert.equal(await readFile(file, 'utf8'), 'old');
    assert.deepEqual(await readdir(home), ['f.json']);
  });
});

test('a file that another program changed during the write is read again, so its change survives', async () => {
  await withHome(async ({ ctx }) => {
    const file = mcpConfigPath('claude-code', ctx);
    await put(file, '{"count":1}');
    let times = 0;
    await mcpRegister('claude-code', { ...ctx, beforeCommit: async () => { if (times++ === 0) await writeFile(file, '{"count":2}'); } });
    assert.equal((await json(file)).count, 2);
    assert.equal((await json(file)).mcpServers.bragi.command, launch.command);
    // One that never stops changing is left alone.
    await put(file, '{"count":0}');
    let n = 0;
    await assert.rejects(mcpRegister('claude-code', { ...ctx, beforeCommit: () => writeFile(file, JSON.stringify({ count: ++n })) }), { code: 'changed', status: 409 });
    assert.deepEqual(await json(file), { count: n });
  });
});

test('how the server is started: the app executable as Node in the desktop app, plain Node from a checkout', async () => {
  await withHome(async ({ home }) => {
    const bundle = path.join(home, 'server');
    await put(path.join(bundle, 'mcp.mjs'), '');
    const packaged = mcpLaunch({ configFile: '/data/bragi.config.json', here: bundle, env: { BRAGI_APP_EXECUTABLE: '/Applications/Bragi.app/Contents/MacOS/Bragi', SECRET: 'x', BRAGI_ANTHROPIC_API_KEY: 'sk-secret' }, execPath: '/helper', electron: true, platform: 'darwin' });
    assert.equal(packaged.command, '/Applications/Bragi.app/Contents/MacOS/Bragi');
    assert.deepEqual(packaged.args, [path.join(bundle, 'mcp.mjs')]);
    // Only the settings path and the switch to Node: no key or other variable of this process reaches the file.
    assert.deepEqual(packaged.env, { BRAGI_CONFIG: path.resolve('/data/bragi.config.json'), ELECTRON_RUN_AS_NODE: '1' });
    assert.equal(packaged.blocked, null);

    const checkout = mcpLaunch({ configFile: 'bragi.config.json', here: path.resolve('.'), env: {}, execPath: process.execPath, electron: false });
    assert.equal(checkout.command, process.execPath);
    assert.deepEqual(checkout.args, [path.resolve('../mcp/src/server.ts')]);
    assert.deepEqual(checkout.env, { BRAGI_CONFIG: path.resolve('bragi.config.json') });

    assert.equal(mcpLaunch({ configFile: '/c.json', here: path.join(home, 'nothing', 'here'), env: {}, execPath: '/node', electron: false }).blocked, 'noServer');
    for (const command of ['/private/var/folders/ab/T/AppTranslocation/1-2/d/Bragi.app/Contents/MacOS/Bragi', '/Volumes/Bragi 0.1.0-arm64/Bragi.app/Contents/MacOS/Bragi', '/Volumes/Bragi/Bragi.app/Contents/MacOS/Bragi']) {
      assert.equal(mcpLaunch({ configFile: '/c.json', here: bundle, env: { BRAGI_APP_EXECUTABLE: command }, execPath: '/helper', electron: true, platform: 'darwin' }).blocked, 'temporary', command);
    }
    for (const command of ['/Applications/Bragi.app/Contents/MacOS/Bragi', '/Volumes/Work/Applications/Bragi.app/Contents/MacOS/Bragi', '/Volumes/BragiWork/Bragi.app/Contents/MacOS/Bragi', '/Volumes/Bragi Backup/Applications/Bragi.app/Contents/MacOS/Bragi', '/Volumes/Work/Volumes/Bragi/Bragi.app/Contents/MacOS/Bragi']) {
      assert.equal(mcpLaunch({ configFile: '/c.json', here: bundle, env: { BRAGI_APP_EXECUTABLE: command }, execPath: '/helper', electron: true, platform: 'darwin' }).blocked, null, command);
    }
  });
});

test('nothing is written while the app runs from a place that will disappear', async () => {
  await withHome(async ({ home, ctx }) => {
    for (const client of CLIENTS) {
      for (const blocked of ['temporary', 'noServer']) {
        await assert.rejects(mcpRegister(client, { ...ctx, launch: { ...launch, blocked } }), { code: blocked, status: 409 });
        assert.equal((await mcpStatus({ ...ctx, launch: { ...launch, blocked } })).blocked, blocked);
      }
    }
    assert.deepEqual(await readdir(home), []);
  });
});

test('cursor: symlink, permissions, concurrent writes, unregister, and zero secrets in mcp.json', async () => {
  await withHome(async ({ home, env, ctx }) => {
    const file = mcpConfigPath('cursor', ctx);
    // Unregistering when absent creates nothing.
    assert.equal((await mcpUnregister('cursor', ctx)).state, 'absent');
    assert.deepEqual(await readdir(home), []);

    // Concurrent write retry succeeds and preserves other writer's changes; nonstop contention fails with 409 changed.
    await put(file, JSON.stringify({ mcpServers: { other: { command: 'x' } }, count: 1 }));
    let times = 0;
    await mcpRegister('cursor', { ...ctx, beforeCommit: async () => { if (times++ === 0) await writeFile(file, JSON.stringify({ mcpServers: { other: { command: 'x' } }, count: 2 })); } });
    const afterRetry = await json(file);
    assert.equal(afterRetry.count, 2);
    assert.deepEqual(afterRetry.mcpServers.other, { command: 'x' });
    assert.equal(afterRetry.mcpServers.bragi.command, launch.command);

    // Unregister removes only mcpServers.bragi and keeps everything else.
    const removed = await mcpUnregister('cursor', ctx);
    assert.equal(removed.state, 'absent');
    assert.deepEqual(await json(file), { mcpServers: { other: { command: 'x' } }, count: 2 });

    // Nonstop concurrent mutation aborts without clobbering.
    let n = 0;
    await put(file, '{"count":0}');
    await assert.rejects(mcpRegister('cursor', { ...ctx, beforeCommit: () => writeFile(file, JSON.stringify({ count: ++n })) }), { code: 'changed', status: 409 });
    assert.deepEqual(await json(file), { count: n });

    // Canary secret in process env never reaches ~/.cursor/mcp.json.
    const bundle = path.join(home, 'bundle');
    await put(path.join(bundle, 'mcp.mjs'), '');
    const canary = 'sk-ant-canary-cursor-secret-987654321';
    const secretLaunch = mcpLaunch({ configFile: path.join(home, 'bragi.config.json'), here: bundle, env: { ...env, BRAGI_ANTHROPIC_API_KEY: canary, SECRET_TOKEN: canary }, execPath: '/apps/Bragi', electron: true, platform: 'darwin' });
    await put(file, '{}');
    await mcpRegister('cursor', { ...ctx, env: { ...env, BRAGI_ANTHROPIC_API_KEY: canary }, launch: secretLaunch });
    const writtenText = await readFile(file, 'utf8');
    assert.ok(!writtenText.includes(canary), 'API key canary must never appear in ~/.cursor/mcp.json');
    assert.deepEqual(Object.keys((await json(file)).mcpServers.bragi.env).sort(), ['BRAGI_CONFIG', 'ELECTRON_RUN_AS_NODE']);
  });
});

test('cursor: symlinked mcp.json and existing permissions are preserved', { skip: process.platform === 'win32' }, async () => {
  await withHome(async ({ home, ctx }) => {
    const real = path.join(home, 'dotfiles', 'cursor-mcp.json');
    const link = mcpConfigPath('cursor', ctx);
    await put(real, '{"mcpServers":{"other":{"command":"y"}}}');
    await chmod(real, 0o640);
    await mkdir(path.dirname(link), { recursive: true });
    await symlink(real, link);
    await mcpRegister('cursor', ctx);
    assert.ok((await lstat(link)).isSymbolicLink());
    assert.equal((await stat(real)).mode & 0o777, 0o640);
    const saved = await json(real);
    assert.deepEqual(saved.mcpServers.other, { command: 'y' });
    assert.equal(saved.mcpServers.bragi.command, launch.command);
    await rm(real);
    assert.equal((await stateOf(ctx, 'cursor')).code, 'read');
    await assert.rejects(mcpRegister('cursor', ctx), { code: 'read', status: 409 });
    assert.ok((await lstat(link)).isSymbolicLink());
  });
});

test('registration mode abstraction supports ownCli adapters alongside jsonFile', async () => {
  await withHome(async ({ ctx }) => {
    let installed = false;
    let savedServer = null;
    const calls = [];
    const registrar = createMcpRegistrar({
      codex: {
        id: 'codex',
        name: 'Codex',
        mode: 'ownCli',
        available: () => installed,
        status: () => ({ state: savedServer ? 'current' : 'absent' }),
        register: server => { calls.push(['register', server]); savedServer = server; },
        unregister: () => { calls.push(['unregister']); savedServer = null; },
      },
      broken: {
        id: 'broken',
        name: 'Broken CLI',
        mode: 'ownCli',
        available: () => true,
        status: () => { throw Object.assign(new Error('bad toml'), { code: 'parse' }); },
        register: () => {},
        unregister: () => {},
      },
    });

    // Unavailable ownCli clients are hidden from status and refused on register/unregister.
    assert.deepEqual((await registrar.status(ctx)).clients.map(c => [c.id, c.mode, c.state, c.code]), [['broken', 'ownCli', 'error', 'parse']]);
    await assert.rejects(registrar.register('codex', ctx), { code: 'unavailable', status: 409 });
    await assert.rejects(registrar.unregister('codex', ctx), { code: 'unavailable', status: 409 });
    assert.throws(() => registrar.configPath('codex', ctx), { code: 'mode', status: 400 });

    // Once available, ownCli participates in status, blocked launch checks, register, and unregister.
    installed = true;
    assert.deepEqual((await registrar.status(ctx)).clients[0], { id: 'codex', name: 'Codex', mode: 'ownCli', state: 'absent' });
    await assert.rejects(registrar.register('codex', { ...ctx, launch: { ...launch, blocked: 'temporary' } }), { code: 'temporary', status: 409 });
    assert.deepEqual(calls, []);

    const registered = await registrar.register('codex', ctx);
    assert.deepEqual(registered, { id: 'codex', name: 'Codex', mode: 'ownCli', state: 'current' });
    assert.deepEqual(calls[0], ['register', { command: launch.command, args: launch.args, env: launch.env }]);

    const removed = await registrar.unregister('codex', ctx);
    assert.deepEqual(removed, { id: 'codex', name: 'Codex', mode: 'ownCli', state: 'absent' });
    assert.deepEqual(calls[1], ['unregister']);
  });
});

// ---- the API ----

const DECISION = `---
id: D-2026-12-05-no-unsourced-feelings
scope: global
kind: fact-policy
status: active
decided_by: Sam
decided_at: 2026-12-05
source: written by hand
---

SMOKE-DECISION: state only the feelings the source gives.
`;

async function workspace(home) {
  const vault = path.join(home, 'notes');
  await put(path.join(vault, 'article.md'), '# 記事\n\n本文です。\n');
  await put(path.join(vault, '.bragi', 'ledger', 'D-2026-12-05-no-unsourced-feelings.md'), DECISION);
  const configFile = path.join(home, 'app data', 'bragi.config.json');
  const settings = { layout: 'plain', vault, drafts: '.bragi/runs', ledger: '.bragi/ledger', proposals: '.bragi/proposals' };
  await put(configFile, JSON.stringify(settings));
  return { vault, configFile, options: { draftsRoot: path.join(vault, '.bragi', 'runs'), ledgerDir: path.join(vault, '.bragi', 'ledger'), plainRoot: vault, github: null, taskNotesDir: null, distill: null } };
}

async function serve(options, body) {
  const server = await createEditorServer({ port: 0, desktopToken: null, webhookUrl: undefined, ...options });
  const origin = `http://127.0.0.1:${server.address().port}`;
  const post = (client, headers = {}) => fetch(`${origin}/api/mcp/register`, { method: 'POST', headers: { 'content-type': 'application/json', origin, ...headers }, body: JSON.stringify(client) });
  try { await body({ origin, post }); } finally { await new Promise(resolve => server.close(resolve)); }
}

for (const client of CLIENTS) {
  test(`one call registers ${client}, and the written entry answers get_context over MCP`, async () => {
    await withHome(async ({ home, env }) => {
      const { configFile, options } = await workspace(home);
      await serve({ ...options, setup: { configFile, home, env } }, async ({ origin, post }) => {
        assert.equal((await (await fetch(`${origin}/api/mode`)).json()).mcp, true);
        const answered = await post({ client });
        assert.equal(answered.status, 200);
        const done = await answered.json();
        assert.equal(done.state, 'current');
        assert.ok(done.path.startsWith(home), done.path);
        const entry = (await json(done.path)).mcpServers.bragi;
        assert.deepEqual(Object.keys(entry.env), ['BRAGI_CONFIG']);
        // Started from exactly what was written, with nothing of this process's Bragi settings in the environment.
        const baseEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('BRAGI_')));
        const first = await callMcp(entry, [['tools/list', {}], ['tools/call', { name: 'list_drafts', arguments: {} }]], { baseEnv: { ...baseEnv, HOME: home, USERPROFILE: home } });
        assert.deepEqual(first.results[0].tools.map(t => t.name).sort(), ['get_candidates', 'get_context', 'get_draft', 'get_recurrence', 'list_drafts', 'propose_decision']);
        const slug = /"slug": "([^"]+)"/.exec(first.results[1].content[0].text)[1];
        const { results: [context] } = await callMcp(entry, [['tools/call', { name: 'get_context', arguments: { slug } }]], { baseEnv: { ...baseEnv, HOME: home, USERPROFILE: home } });
        assert.ok(!context.isError, context.content[0].text);
        assert.match(context.content[0].text, /SMOKE-DECISION/);
      });
    });
  });
}

test('the API takes a client name and nothing else from the request', async () => {
  await withHome(async ({ home, env }) => {
    const { configFile, options } = await workspace(home);
    await serve({ ...options, setup: { configFile, home, env } }, async ({ origin, post }) => {
      for (const body of [{}, { client: 'windsurf' }, { client: ['claude-code'] }, null]) assert.equal((await post(body)).status, 400);
      const target = path.join(home, 'chosen-by-request.json');
      const done = await (await post({ client: 'claude-code', path: target, file: target, command: '/bin/sh', env: { X: '1' } })).json();
      assert.equal(done.path, path.join(home, '.claude.json'));
      const entry = (await json(done.path)).mcpServers.bragi;
      assert.notEqual(entry.command, '/bin/sh');
      assert.equal(entry.env.X, undefined);
      await assert.rejects(stat(target), { code: 'ENOENT' });
      assert.equal((await post({ client: 'claude-code' }, { origin: 'http://evil.example' })).status, 403);
      assert.equal((await fetch(`${origin}/api/mcp/register`)).status, 405);
      assert.equal((await fetch(`${origin}/api/mcp`, { method: 'POST', headers: { origin, 'content-type': 'application/json' }, body: '{}' })).status, 405);
      assert.equal((await fetch(`${origin}/api/mcp/unregister`)).status, 405);
      assert.equal((await fetch(`${origin}/api/mcp/forget`)).status, 404);
    });
  });
});

test('a broken file is refused through the API and left as it was', async () => {
  await withHome(async ({ home, env }) => {
    const { configFile, options } = await workspace(home);
    const file = path.join(home, '.claude.json');
    await put(file, '{ broken');
    await serve({ ...options, setup: { configFile, home, env } }, async ({ origin, post }) => {
      const answered = await post({ client: 'claude-code' });
      assert.equal(answered.status, 409);
      assert.equal((await answered.json()).code, 'parse');
      assert.equal(await readFile(file, 'utf8'), '{ broken');
      const status = await (await fetch(`${origin}/api/mcp`)).json();
      assert.equal(status.clients[0].state, 'error');
    });
  });
});

test('the desktop cookie guards the API', async () => {
  await withHome(async ({ home, env }) => {
    const { configFile, options } = await workspace(home);
    await serve({ ...options, desktopToken: 'desk', setup: { configFile, home, env } }, async ({ origin, post }) => {
      assert.equal((await fetch(`${origin}/api/mcp`)).status, 403);
      assert.equal((await post({ client: 'claude-code' })).status, 403);
      await assert.rejects(stat(path.join(home, '.claude.json')), { code: 'ENOENT' });
      assert.equal((await post({ client: 'claude-code' }, { cookie: 'bragi_desktop=desk' })).status, 200);
    });
  });
});

test('before a folder is chosen there is nothing to register', async () => {
  await withHome(async ({ home, env }) => {
    await serve({ setup: { configFile: path.join(home, 'bragi.config.json'), home, env } }, async ({ origin, post }) => {
      assert.equal((await (await fetch(`${origin}/api/mode`)).json()).mcp, undefined);
      assert.equal((await fetch(`${origin}/api/mcp`)).status, 409);
      assert.equal((await post({ client: 'claude-code' })).status, 409);
      assert.deepEqual(await readdir(home), []);
    });
  });
});

test('server mode has no such API, and the screen is not offered', async () => {
  await withHome(async ({ home }) => {
    const { options } = await workspace(home);
    const before = (await readdir(home)).sort();
    await serve(options, async ({ origin, post }) => {
      assert.equal((await (await fetch(`${origin}/api/mode`)).json()).mcp, undefined);
      assert.equal((await fetch(`${origin}/api/mcp`)).status, 404);
      for (const client of CLIENTS) assert.equal((await post({ client })).status, 404);
      assert.deepEqual((await readdir(home)).sort(), before);
    });
  });
});
