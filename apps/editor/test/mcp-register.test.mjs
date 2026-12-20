// "Connect your agent": the desktop app writes its own MCP server into supported clients' settings (Claude Code, Claude Desktop, Cursor)
// and abstracts registration into jsonFile / ownCli modes.
// Every test uses a temporary home and a hand-built environment, so the developer's real settings are never read or written.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { parse as parseToml } from 'smol-toml';
import { createEditorServer } from '../server.mjs';
import { atomicWrite } from '../atomic.mjs';
import { cliEnv, createMcpRegistrar, mcpClients, mcpConfigPath, mcpLaunch, mcpRegister, mcpSnippets, mcpStatus, mcpUnregister, quoteWindowsCmdArg } from '../mcp-register.mjs';
import { callMcp } from './fixtures/mcp-call.mjs';

const launch = { command: '/apps/Bragi', args: ['/apps/server/mcp.mjs'], env: { BRAGI_CONFIG: '/data/bragi.config.json', ELECTRON_RUN_AS_NODE: '1' }, blocked: null };
const CLIENTS = ['claude-code', 'claude-desktop', 'cursor'];
const sha = async file => createHash('sha256').update(await readFile(file)).digest('hex');
const json = async file => JSON.parse(await readFile(file, 'utf8'));

async function withHome(body) {
  const home = await realpath(await mkdtemp(path.join(os.tmpdir(), 'bragi-mcp-')));
  const env = { APPDATA: path.join(home, 'AppData', 'Roaming') };
  try { await body({ home, env, ctx: { home, env, launch, systemDirs: [] } }); } finally { await rm(home, { recursive: true, force: true }); }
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
      { id: 'codex', name: 'Codex', mode: 'ownCli' },
      { id: 'antigravity', name: 'Antigravity', mode: 'ownCli' },
    ]);
    // Interactive-only CLIs (`hermes mcp add` prompts via input() and cancels on EOF) stay out of 1-click registration.
    assert.ok(!mcpClients().some(c => c.id === 'hermes'));
    await assert.rejects(mcpRegister('hermes', ctx), { code: 'client', status: 400 });
    await assert.rejects(mcpUnregister('hermes', ctx), { code: 'client', status: 400 });
    const status = await mcpStatus(ctx);
    assert.deepEqual(status.clients.map(c => [c.id, c.mode, c.state, c.available]), [
      ['claude-code', 'jsonFile', 'absent', undefined],
      ['claude-desktop', 'jsonFile', 'absent', undefined],
      ['cursor', 'jsonFile', 'absent', undefined],
      ['codex', 'ownCli', 'unavailable', false],
    ]);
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
        // Nobody opened the article: list_drafts and get_context read it from the index and make no run for it.
        const listed = (await (await fetch(`${origin}/api/dashboard`)).json()).drafts[0];
        const runs = path.join(home, 'notes', '.bragi', 'runs');
        const runsNow = async () => (await readdir(runs).catch(() => [])).filter(n => !n.startsWith('.'));
        assert.deepEqual(await runsNow(), []);
        // Started from exactly what was written, with nothing of this process's Bragi settings in the environment.
        const baseEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('BRAGI_')));
        const first = await callMcp(entry, [['tools/list', {}], ['tools/call', { name: 'list_drafts', arguments: {} }]], { baseEnv: { ...baseEnv, HOME: home, USERPROFILE: home, APPDATA: env.APPDATA } });
        // The editor indexed the folder on start, so the store exists and the agent tools are offered beside the six.
        assert.deepEqual(first.results[0].tools.map(t => t.name).sort(), [
          'get_candidates', 'get_context', 'get_copy_changes', 'get_draft', 'get_recurrence', 'get_user_edits_since',
          'list_copy_catalogs', 'list_docs', 'list_drafts', 'propose_decision', 'propose_decision_v2', 'propose_patch',
          'read_copy_catalog', 'read_doc_ast', 'record_review_result', 'report_copy_writeback', 'submit_copy_snapshot', 'submit_draft',
        ]);
        const slug = /"slug": "([^"]+)"/.exec(first.results[1].content[0].text)[1];
        assert.equal(slug, listed.slug, 'the same name the list gives the file');
        const { results: [context] } = await callMcp(entry, [['tools/call', { name: 'get_context', arguments: { slug } }]], { baseEnv: { ...baseEnv, HOME: home, USERPROFILE: home, APPDATA: env.APPDATA } });
        assert.ok(!context.isError, context.content[0].text);
        assert.match(context.content[0].text, /SMOKE-DECISION/);
        assert.deepEqual(await runsNow(), [], 'reading through MCP wrote nothing under .bragi/runs');
        // Once opened, the file is listed once, from its run.
        assert.equal((await fetch(`${origin}/r/${listed.editorRuns[0].key}/api/drafts/text`)).status, 200);
        const again = await callMcp(entry, [['tools/call', { name: 'list_drafts', arguments: {} }]], { baseEnv: { ...baseEnv, HOME: home, USERPROFILE: home, APPDATA: env.APPDATA } });
        assert.deepEqual([...again.results[0].content[0].text.matchAll(/"slug": "([^"]+)"/g)].map(m => m[1]), [slug]);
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

// ---- B-2: ownCli hardening, Codex, and Antigravity fake-CLI tests (3-OS deterministic) ----

// Installs a cross-platform fake CLI executable (POSIX /bin/sh shim or Windows .cmd shim) that runs a Node script.
async function installFakeCli(binDir, name, scriptBody) {
  await mkdir(binDir, { recursive: true });
  const scriptPath = path.join(binDir, `${name}-impl.mjs`);
  const logPath = path.join(binDir, `${name}.calls.jsonl`);
  await writeFile(scriptPath, `import { appendFileSync, mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import path from 'node:path';
const LOG = ${JSON.stringify(logPath)};
const argv = process.argv.slice(2);
appendFileSync(LOG, JSON.stringify({ argv, env: process.env }) + '\\n');
${scriptBody}
`);
  if (process.platform === 'win32') {
    const cmdPath = path.join(binDir, `${name}.cmd`);
    await writeFile(cmdPath, `@echo off\r\n"${process.execPath}" "${scriptPath}" %*\r\n`);
    return { binPath: cmdPath, logPath };
  }
  const shPath = path.join(binDir, name);
  await writeFile(shPath, `#!/bin/sh\nexec "${process.execPath}" "${scriptPath}" "$@"\n`);
  await chmod(shPath, 0o755);
  return { binPath: shPath, logPath };
}

async function readCalls(logPath) {
  try {
    const raw = await readFile(logPath, 'utf8');
    return raw.trim() ? raw.trim().split('\n').map(line => JSON.parse(line)) : [];
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
}

const FAKE_CODEX_SCRIPT = `
const base = process.env.CODEX_HOME && process.env.CODEX_HOME.trim() ? process.env.CODEX_HOME : path.join(process.env.HOME || process.env.USERPROFILE, '.codex');
const file = path.join(base, 'config.toml');
const q = s => JSON.stringify(s);
if (argv[0] === 'mcp' && argv[1] === 'add') {
  const name = argv[2];
  const env = {};
  let i = 3;
  while (i < argv.length && argv[i] !== '--') {
    if (argv[i] === '--env') {
      const kv = argv[++i];
      const eq = kv.indexOf('=');
      env[kv.slice(0, eq)] = kv.slice(eq + 1);
    }
    i++;
  }
  if (argv[i] !== '--') { console.error('missing -- separator'); process.exit(2); }
  const cmd = argv[i + 1];
  const args = argv.slice(i + 2);
  let kept = existsSync(file) ? readFileSync(file, 'utf8') : '';
  kept = kept.replace(/\\n?\\[mcp_servers\\.bragi\\][\\s\\S]*?(?=\\n\\[(?!mcp_servers\\.bragi\\.)|$)/g, '').trimEnd();
  const block = [
    \`[mcp_servers.\${name}]\`,
    \`command = \${q(cmd)}\`,
    \`args = [\${args.map(q).join(', ')}]\`,
    '',
    \`[mcp_servers.\${name}.env]\`,
    ...Object.entries(env).map(([k, v]) => \`\${k} = \${q(v)}\`),
  ].join('\\n');
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, (kept ? kept + '\\n\\n' : '') + block + '\\n');
  console.log(\`Added global MCP server '\${name}'.\`);
  process.exit(0);
}
if (argv[0] === 'mcp' && argv[1] === 'remove') {
  if (existsSync(file)) {
    const kept = readFileSync(file, 'utf8').replace(/\\n?\\[mcp_servers\\.bragi\\][\\s\\S]*?(?=\\n\\[(?!mcp_servers\\.bragi\\.)|$)/g, '').trimEnd();
    writeFileSync(file, kept ? kept + '\\n' : '');
  }
  console.log(\`Removed global MCP server '\${argv[2]}'.\`);
  process.exit(0);
}
console.error('unexpected args: ' + JSON.stringify(argv));
process.exit(2);
`;

const FAKE_AGY_SCRIPT = `
const file = path.join(process.env.HOME || process.env.USERPROFILE, '.gemini', 'config', 'mcp_config.json');
const load = () => (existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : { mcpServers: {} });
if (argv[0] === 'mcp' && argv[1] === 'add') {
  const env = {};
  let i = 2;
  while (i < argv.length && argv[i].startsWith('-')) {
    if (argv[i] === '--env') {
      const kv = argv[++i];
      const eq = kv.indexOf('=');
      env[kv.slice(0, eq)] = kv.slice(eq + 1);
    } else {
      console.error('unexpected flag: ' + argv[i]);
      process.exit(2);
    }
    i++;
  }
  const name = argv[i++];
  const command = argv[i++];
  const args = argv.slice(i);
  if (args.some(a => a === '--env')) { console.error('flags must come before name'); process.exit(2); }
  const data = load();
  data.mcpServers = { ...(data.mcpServers || {}), [name]: { command, args, env, disabled: false } };
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(data, null, 2) + '\\n');
  console.log(\`Added MCP server "\${name}" (stdio)\`);
  process.exit(0);
}
if (argv[0] === 'mcp' && argv[1] === 'remove') {
  const name = argv[2];
  const data = load();
  if (!data.mcpServers || !(name in data.mcpServers)) {
    console.error(\`Error: MCP server "\${name}" not found\`);
    process.exit(1);
  }
  delete data.mcpServers[name];
  writeFileSync(file, JSON.stringify(data, null, 2) + '\\n');
  console.log(\`Removed MCP server "\${name}"\`);
  process.exit(0);
}
if (argv[0] === 'mcp' && argv[1] === 'list') {
  const data = load();
  const entries = Object.entries(data.mcpServers || {});
  if (!entries.length) { console.log('No MCP servers configured.'); process.exit(0); }
  console.log('NAME   TYPE   STATUS   COMMAND/URL');
  for (const [k, v] of entries) console.log(\`\${k}  stdio  \${v.disabled ? 'disabled' : 'enabled'}  \${[v.command, ...(v.args || [])].join(' ')}\`);
  process.exit(0);
}
console.error('unexpected args: ' + JSON.stringify(argv));
process.exit(2);
`;

test('status() isolates per-client probe errors and ownCli normalizes thrown errors without leaking stderr', async () => {
  await withHome(async ({ ctx }) => {
    const canary = 'sk-ant-canary-raw-stderr-leak-999';
    const registrar = createMcpRegistrar({
      ok: {
        id: 'ok',
        name: 'OK Client',
        mode: 'ownCli',
        alwaysShow: true,
        available: () => true,
        status: () => ({ available: true, state: 'absent' }),
        register: () => {},
        unregister: () => {},
      },
      boomAvailPermanent: {
        id: 'boomAvailPermanent',
        name: 'Broken Permanent',
        mode: 'ownCli',
        alwaysShow: true,
        available: () => { throw new Error(`raw probe failure ${canary}`); },
        status: () => ({ state: 'absent' }),
        register: () => {},
        unregister: () => {},
      },
      boomAvailOptional: {
        id: 'boomAvailOptional',
        name: 'Broken Optional',
        mode: 'ownCli',
        alwaysShow: false,
        available: () => { throw new Error(`optional probe failure ${canary}`); },
        status: () => ({ state: 'absent' }),
        register: () => {},
        unregister: () => {},
      },
      boomStatus: {
        id: 'boomStatus',
        name: 'Broken Status',
        mode: 'ownCli',
        alwaysShow: false,
        available: () => true,
        status: () => { throw new Error(`raw status stderr ${canary}`); },
        register: () => { throw new Error(`raw register stderr ${canary}`); },
        unregister: () => { throw Object.assign(new Error(`timeout stderr ${canary}`), { killed: true }); },
      },
    });

    const status = await registrar.status(ctx);
    assert.deepEqual(status.clients.map(c => [c.id, c.state, c.code]), [
      ['ok', 'absent', undefined],
      ['boomAvailPermanent', 'error', 'cli'],
      ['boomStatus', 'error', 'cli'],
    ]);
    assert.ok(!JSON.stringify(status).includes(canary), 'status payload must never leak raw error text');

    await assert.rejects(registrar.register('boomStatus', ctx), error => {
      assert.equal(error.code, 'cli');
      assert.equal(error.status, 500);
      assert.ok(!error.message.includes(canary), 'register error must never leak raw stderr');
      return true;
    });
    await assert.rejects(registrar.unregister('boomStatus', ctx), error => {
      assert.equal(error.code, 'timeout');
      assert.equal(error.status, 504);
      assert.ok(!error.message.includes(canary), 'unregister error must never leak raw stderr');
      return true;
    });
  });
});

test('codex: absent CLI shows as unavailable permanent row and refuses register/unregister', async () => {
  await withHome(async ({ home, ctx }) => {
    const row = await stateOf(ctx, 'codex');
    assert.deepEqual(row, { id: 'codex', name: 'Codex', mode: 'ownCli', available: false, state: 'unavailable' });
    assert.equal(await stateOf(ctx, 'antigravity'), undefined);
    await assert.rejects(mcpRegister('codex', ctx), { code: 'unavailable', status: 409 });
    await assert.rejects(mcpUnregister('codex', ctx), { code: 'unavailable', status: 409 });
    assert.deepEqual(await readdir(home), []);
  });
});

test('codex: register, converge, update, unregister, comments/other servers preserved, zero secret leakage', async () => {
  await withHome(async ({ home, env }) => {
    const binDir = path.join(home, 'fake-bin');
    const { logPath } = await installFakeCli(binDir, 'codex', FAKE_CODEX_SCRIPT);
    const codexHome = path.join(home, 'custom-codex');
    const configToml = path.join(codexHome, 'config.toml');
    await put(configToml, '# user comment must stay\nmodel = "o3"\n\n[mcp_servers.other]\ncommand = "other-cli"\nargs = ["serve"]\n');

    const canary = 'sk-ant-canary-codex-secret-12345';
    const cliCtx = {
      home,
      env: { ...env, PATH: binDir, CODEX_HOME: codexHome, BRAGI_ANTHROPIC_API_KEY: canary, OPENAI_API_KEY: canary, SECRET_TOKEN: canary },
      launch,
      systemDirs: [],
    };

    assert.deepEqual(await stateOf(cliCtx, 'codex'), { id: 'codex', name: 'Codex', mode: 'ownCli', available: true, state: 'absent' });
    // Antigravity is still absent because `agy` is not in PATH.
    assert.equal(await stateOf(cliCtx, 'antigravity'), undefined);

    // Blocked launches never invoke the CLI.
    for (const blocked of ['temporary', 'noServer']) {
      await assert.rejects(mcpRegister('codex', { ...cliCtx, launch: { ...launch, blocked } }), { code: blocked, status: 409 });
    }
    assert.deepEqual(await readCalls(logPath), []);

    // Register via fake codex CLI and snapshot exact argv.
    const registered = await mcpRegister('codex', cliCtx);
    assert.deepEqual(registered, { id: 'codex', name: 'Codex', mode: 'ownCli', available: true, state: 'current' });
    const callsAfterAdd = await readCalls(logPath);
    assert.equal(callsAfterAdd.length, 1);
    assert.deepEqual(callsAfterAdd[0].argv, [
      'mcp', 'add', 'bragi',
      '--env', 'BRAGI_CONFIG=/data/bragi.config.json',
      '--env', 'ELECTRON_RUN_AS_NODE=1',
      '--', '/apps/Bragi', '/apps/server/mcp.mjs',
    ]);
    // Subprocess env allowlist: CODEX_HOME passed, all secrets and BRAGI_* stripped.
    assert.equal(callsAfterAdd[0].env.CODEX_HOME, codexHome);
    assert.equal(callsAfterAdd[0].env.BRAGI_ANTHROPIC_API_KEY, undefined);
    assert.equal(callsAfterAdd[0].env.OPENAI_API_KEY, undefined);
    assert.equal(callsAfterAdd[0].env.SECRET_TOKEN, undefined);
    assert.ok(!JSON.stringify(callsAfterAdd[0]).includes(canary), 'canary secret must never reach codex CLI');

    const tomlAfter = await readFile(configToml, 'utf8');
    assert.ok(tomlAfter.includes('# user comment must stay'));
    assert.ok(tomlAfter.includes('[mcp_servers.other]'));
    assert.ok(!tomlAfter.includes(canary));

    // Pressing register again converges without invoking the CLI.
    assert.equal((await mcpRegister('codex', cliCtx)).state, 'current');
    assert.equal((await readCalls(logPath)).length, 1);

    // Launch without ELECTRON_RUN_AS_NODE shows outdated and updates cleanly.
    const plainLaunch = { ...launch, env: { BRAGI_CONFIG: '/data/other.json' } };
    assert.equal((await stateOf({ ...cliCtx, launch: plainLaunch }, 'codex')).state, 'outdated');
    assert.equal((await mcpRegister('codex', { ...cliCtx, launch: plainLaunch })).state, 'current');
    const callsAfterUpdate = await readCalls(logPath);
    assert.equal(callsAfterUpdate.length, 2);
    assert.deepEqual(callsAfterUpdate[1].argv, [
      'mcp', 'add', 'bragi',
      '--env', 'BRAGI_CONFIG=/data/other.json',
      '--', '/apps/Bragi', '/apps/server/mcp.mjs',
    ]);

    // Unregister invokes `codex mcp remove bragi`; a second unregister does nothing.
    const removed = await mcpUnregister('codex', { ...cliCtx, launch: plainLaunch });
    assert.deepEqual(removed, { id: 'codex', name: 'Codex', mode: 'ownCli', available: true, state: 'absent' });
    const callsAfterRemove = await readCalls(logPath);
    assert.equal(callsAfterRemove.length, 3);
    assert.deepEqual(callsAfterRemove[2].argv, ['mcp', 'remove', 'bragi']);
    assert.equal((await mcpUnregister('codex', { ...cliCtx, launch: plainLaunch })).state, 'absent');
    assert.equal((await readCalls(logPath)).length, 3);
    const tomlFinal = await readFile(configToml, 'utf8');
    assert.ok(tomlFinal.includes('# user comment must stay'));
    assert.ok(tomlFinal.includes('[mcp_servers.other]'));
  });
});

test('codex: broken TOML is reported safely and left untouched', async () => {
  await withHome(async ({ home, env }) => {
    const binDir = path.join(home, 'fake-bin');
    const { logPath } = await installFakeCli(binDir, 'codex', FAKE_CODEX_SCRIPT);
    const file = path.join(home, '.codex', 'config.toml');
    await put(file, '[mcp_servers.bragi\nbroken = ');
    const hash = await sha(file);
    const cliCtx = { home, env: { ...env, PATH: binDir }, launch, systemDirs: [] };

    const seen = await stateOf(cliCtx, 'codex');
    assert.deepEqual([seen.state, seen.code], ['error', 'parseToml']);
    await assert.rejects(mcpRegister('codex', cliCtx), { code: 'parseToml', status: 409 });
    assert.equal(await sha(file), hash);
    assert.deepEqual(await readCalls(logPath), []);
  });
});

test('antigravity: hidden when missing, detected-only add/update/remove with flags before name and zero secret leakage', async () => {
  await withHome(async ({ home, env }) => {
    const binDir = path.join(home, 'fake-bin');
    await mkdir(path.join(home, '.gemini/config'), { recursive: true }); // legacy agy layout
    const { logPath } = await installFakeCli(binDir, 'agy', FAKE_AGY_SCRIPT);
    const canary = 'sk-ant-canary-agy-secret-54321';
    const cliCtx = {
      home,
      env: { ...env, PATH: binDir, BRAGI_ANTHROPIC_API_KEY: canary, GEMINI_API_KEY: canary },
      launch,
      systemDirs: [],
    };

    assert.deepEqual(await stateOf(cliCtx, 'antigravity'), { id: 'antigravity', name: 'Antigravity', mode: 'ownCli', available: true, state: 'absent' });
    // `agy mcp list` was called once for initial status since mcp_config.json did not exist yet.
    assert.deepEqual((await readCalls(logPath)).map(c => c.argv), [['mcp', 'list']]);

    // Blocked launch refuses without invoking `agy mcp add`.
    await assert.rejects(mcpRegister('antigravity', { ...cliCtx, launch: { ...launch, blocked: 'temporary' } }), { code: 'temporary', status: 409 });
    assert.equal((await readCalls(logPath)).length, 1);

    // Register via fake agy CLI: flags (--env) strictly BEFORE <name>.
    const registered = await mcpRegister('antigravity', cliCtx);
    assert.deepEqual(registered, { id: 'antigravity', name: 'Antigravity', mode: 'ownCli', available: true, state: 'current' });
    const callsAfterAdd = await readCalls(logPath);
    const addCall = callsAfterAdd.find(c => c.argv[1] === 'add');
    assert.deepEqual(addCall.argv, [
      'mcp', 'add',
      '--env', 'BRAGI_CONFIG=/data/bragi.config.json',
      '--env', 'ELECTRON_RUN_AS_NODE=1',
      'bragi', '/apps/Bragi', '/apps/server/mcp.mjs',
    ]);
    assert.equal(addCall.env.BRAGI_ANTHROPIC_API_KEY, undefined);
    assert.equal(addCall.env.GEMINI_API_KEY, undefined);
    assert.ok(!JSON.stringify(addCall).includes(canary), 'canary secret must never reach agy CLI');

    // Second register converges without calling `agy` again.
    const countBefore = (await readCalls(logPath)).length;
    assert.equal((await mcpRegister('antigravity', cliCtx)).state, 'current');
    assert.equal((await readCalls(logPath)).length, countBefore);

    // Disabled entry in mcp_config.json shows as outdated and re-register re-enables it.
    const agyFile = path.join(home, '.gemini', 'config', 'mcp_config.json');
    const saved = await json(agyFile);
    await writeFile(agyFile, JSON.stringify({ ...saved, mcpServers: { bragi: { ...saved.mcpServers.bragi, disabled: true } } }));
    assert.equal((await stateOf(cliCtx, 'antigravity')).state, 'outdated');
    assert.equal((await mcpRegister('antigravity', cliCtx)).state, 'current');

    // Unregister invokes `agy mcp remove bragi`; unregistering again when absent does not invoke `agy` (avoids real agy exit 1).
    const removed = await mcpUnregister('antigravity', cliCtx);
    assert.deepEqual(removed, { id: 'antigravity', name: 'Antigravity', mode: 'ownCli', available: true, state: 'absent' });
    const callsAfterRemove = await readCalls(logPath);
    assert.deepEqual(callsAfterRemove.at(-1).argv, ['mcp', 'remove', 'bragi']);
    assert.equal((await mcpUnregister('antigravity', cliCtx)).state, 'absent');
    assert.equal((await readCalls(logPath)).length, callsAfterRemove.length);
  });
});

test('antigravity: falls back to `agy mcp list` when mcp_config.json is absent', async () => {
  await withHome(async ({ home, env }) => {
    const binDir = path.join(home, 'fake-bin');
    await mkdir(path.join(home, '.gemini/config'), { recursive: true }); // legacy agy layout
    const stateFile = path.join(home, 'agy-list-state.txt');
    await installFakeCli(binDir, 'agy', `
if (argv[0] === 'mcp' && argv[1] === 'list') {
  console.log(existsSync(${JSON.stringify(stateFile)}) ? readFileSync(${JSON.stringify(stateFile)}, 'utf8') : 'No MCP servers configured.');
  process.exit(0);
}
process.exit(1);
`);
    const cliCtx = { home, env: { ...env, PATH: binDir }, launch, systemDirs: [] };
    assert.equal((await stateOf(cliCtx, 'antigravity')).state, 'absent');
    await writeFile(stateFile, 'NAME   TYPE   STATUS   COMMAND/URL\nbragi  stdio  enabled  /apps/Bragi /apps/server/mcp.mjs\n');
    assert.equal((await stateOf(cliCtx, 'antigravity')).state, 'current');
    await writeFile(stateFile, 'NAME   TYPE   STATUS    COMMAND/URL\nbragi  stdio  disabled  /apps/Bragi /apps/server/mcp.mjs\n');
    assert.equal((await stateOf(cliCtx, 'antigravity')).state, 'outdated');
    await writeFile(stateFile, 'NAME   TYPE   STATUS   COMMAND/URL\nbragi  stdio  enabled  /old/Bragi /apps/server/mcp.mjs\n');
    assert.equal((await stateOf(cliCtx, 'antigravity')).state, 'outdated');
  });
});

test('ownCli: non-zero exit and timeout return safe normalized errors without leaking stderr', async () => {
  await withHome(async ({ home, env }) => {
    const canary = 'SECRET_STDERR_CANARY_77777';
    await mkdir(path.join(home, '.gemini/config'), { recursive: true }); // legacy agy layout
    const failBin = path.join(home, 'fail-bin');
    await installFakeCli(failBin, 'codex', `console.error(${JSON.stringify('fatal: ' + canary)}); process.exit(1);`);
    await installFakeCli(failBin, 'agy', `console.error(${JSON.stringify('agy fatal: ' + canary)}); process.exit(1);`);
    const failCtx = { home, env: { ...env, PATH: failBin }, launch, systemDirs: [] };

    await assert.rejects(mcpRegister('codex', failCtx), error => {
      assert.equal(error.code, 'cli');
      assert.equal(error.status, 500);
      assert.ok(!error.message.includes(canary));
      return true;
    });
    // `agy mcp list` fails during status(): isolated to antigravity row, never crashes /api/mcp!
    const status = await mcpStatus(failCtx);
    assert.equal(status.clients.find(c => c.id === 'claude-code').state, 'absent');
    assert.deepEqual(status.clients.find(c => c.id === 'antigravity'), { id: 'antigravity', name: 'Antigravity', mode: 'ownCli', state: 'error', code: 'cli' });
    assert.ok(!JSON.stringify(status).includes(canary));

    const hangBin = path.join(home, 'hang-bin');
    await installFakeCli(hangBin, 'codex', `setTimeout(() => {}, 30000);`);
    const hangCtx = { home, env: { ...env, PATH: hangBin }, launch, systemDirs: [], cliTimeoutMs: 150 };
    const t0 = Date.now();
    await assert.rejects(mcpRegister('codex', hangCtx), error => {
      assert.equal(error.code, 'timeout');
      assert.equal(error.status, 504);
      return true;
    });
    assert.ok(Date.now() - t0 < 5000, 'timeout should settle promptly without waiting for child exit');
  });
});

test('ownCli: shell metacharacters are never interpreted on POSIX and rejected on Windows .cmd', async () => {
  assert.equal(quoteWindowsCmdArg('mcp'), 'mcp');
  assert.equal(quoteWindowsCmdArg('C:\\plain\\path.exe'), 'C:\\plain\\path.exe');
  assert.equal(quoteWindowsCmdArg('BRAGI_CONFIG=C:\\a b\\bragi.config.json'), '"BRAGI_CONFIG=C:\\a b\\bragi.config.json"');
  assert.equal(quoteWindowsCmdArg('C:\\a b\\trailing\\'), '"C:\\a b\\trailing\\\\"');

  await withHome(async ({ home, env }) => {
    if (process.platform === 'win32') {
      const binDir = path.join(home, 'win-bin');
      await installFakeCli(binDir, 'codex', FAKE_CODEX_SCRIPT);
      const badLaunch = { ...launch, env: { BRAGI_CONFIG: 'C:\\tmp\\a&calc.json' } };
      await assert.rejects(mcpRegister('codex', { home, env: { ...env, PATH: binDir }, launch: badLaunch, systemDirs: [] }), { code: 'cli', status: 400 });
      return;
    }
    const binDir = path.join(home, 'posix-bin');
    const marker = path.join(home, 'pwned');
    const { logPath } = await installFakeCli(binDir, 'codex', FAKE_CODEX_SCRIPT);
    const trickyConfig = path.join(home, `; touch ${marker} ; $(touch ${marker}) \`touch ${marker}\``);
    const trickyLaunch = { ...launch, env: { BRAGI_CONFIG: trickyConfig } };
    const cliCtx = { home, env: { ...env, PATH: binDir }, launch: trickyLaunch, systemDirs: [] };
    await mcpRegister('codex', cliCtx);
    const calls = await readCalls(logPath);
    assert.equal(calls[0].argv[4], `BRAGI_CONFIG=${trickyConfig}`);
    await assert.rejects(stat(marker), { code: 'ENOENT' });
  });
});

test('HTTP API exposes Codex and detected Antigravity and hides raw CLI stderr on failure', async () => {
  await withHome(async ({ home, env }) => {
    const { configFile, options } = await workspace(home);
    const binDir = path.join(home, 'api-bin');
    await mkdir(path.join(home, '.gemini/config'), { recursive: true }); // legacy agy layout
    const canary = 'HTTP_STDERR_CANARY_4242';
    await installFakeCli(binDir, 'codex', FAKE_CODEX_SCRIPT);
    await installFakeCli(binDir, 'agy', `if (argv[1] === 'list') { console.log('No MCP servers configured.'); process.exit(0); } console.error(${JSON.stringify(canary)}); process.exit(1);`);
    await serve({ ...options, setup: { configFile, home, env: { ...env, PATH: binDir } } }, async ({ origin, post }) => {
      const before = await (await fetch(`${origin}/api/mcp`)).json();
      assert.deepEqual(before.clients.map(c => c.id), ['claude-code', 'claude-desktop', 'cursor', 'codex', 'antigravity']);
      const regCodex = await post({ client: 'codex' });
      assert.equal(regCodex.status, 200);
      assert.equal((await regCodex.json()).state, 'current');
      const unregCodex = await fetch(`${origin}/api/mcp/unregister`, { method: 'POST', headers: { 'content-type': 'application/json', origin }, body: JSON.stringify({ client: 'codex' }) });
      assert.equal(unregCodex.status, 200);
      assert.equal((await unregCodex.json()).state, 'absent');
      const regAgy = await post({ client: 'antigravity' });
      assert.equal(regAgy.status, 500);
      const bodyText = await regAgy.text();
      assert.equal(JSON.parse(bodyText).code, 'cli');
      assert.ok(!bodyText.includes(canary), 'HTTP response must never leak raw CLI stderr');
    });
  });
});

// ---- B-3: JSON / TOML config snippets, canary secret containment (I2), and Finder minimal PATH hardening ----

test('mcpSnippets generates parseable JSON and TOML for packaged, checkout, and Windows paths', async () => {
  const cases = [
    {
      name: 'packaged Electron',
      launch: { command: '/Applications/Bragi.app/Contents/MacOS/Bragi', args: ['/Applications/Bragi.app/Contents/Resources/server/mcp.mjs'], env: { BRAGI_CONFIG: '/mac/writer/Library/Application Support/Bragi/bragi.config.json', ELECTRON_RUN_AS_NODE: '1' }, blocked: null },
      expectedEnv: { BRAGI_CONFIG: '/mac/writer/Library/Application Support/Bragi/bragi.config.json', ELECTRON_RUN_AS_NODE: '1' },
    },
    {
      name: 'plain Node checkout',
      launch: { command: '/usr/local/bin/node', args: ['/repo/apps/mcp/src/server.ts'], env: { BRAGI_CONFIG: '/repo/bragi.config.json' }, blocked: null },
      expectedEnv: { BRAGI_CONFIG: '/repo/bragi.config.json' },
    },
    {
      name: 'Windows paths with spaces and backslashes',
      launch: { command: 'C:\\Program Files\\Bragi\\Bragi.exe', args: ['C:\\Program Files\\Bragi\\resources\\server\\mcp.mjs'], env: { BRAGI_CONFIG: 'C:\\Users\\writer\\AppData\\Roaming\\Bragi\\bragi.config.json', ELECTRON_RUN_AS_NODE: '1' }, blocked: null },
      expectedEnv: { BRAGI_CONFIG: 'C:\\Users\\writer\\AppData\\Roaming\\Bragi\\bragi.config.json', ELECTRON_RUN_AS_NODE: '1' },
    },
  ];
  for (const tc of cases) {
    const snippets = mcpSnippets(tc.launch);
    assert.ok(snippets, tc.name);
    const parsedJson = JSON.parse(snippets.json);
    assert.deepEqual(parsedJson, {
      mcpServers: {
        bragi: {
          command: tc.launch.command,
          args: tc.launch.args,
          env: tc.expectedEnv,
        },
      },
    }, `${tc.name}: JSON structure`);

    const parsedToml = JSON.parse(JSON.stringify(parseToml(snippets.toml)));
    assert.deepEqual(parsedToml, {
      mcp_servers: {
        bragi: {
          command: tc.launch.command,
          args: tc.launch.args,
          env: tc.expectedEnv,
        },
      },
    }, `${tc.name}: TOML structure`);
  }

  // mcpStatus returns the same snippets when unblocked, and null when blocked.
  await withHome(async ({ ctx }) => {
    const okStatus = await mcpStatus(ctx);
    assert.deepEqual(okStatus.snippets, mcpSnippets(ctx.launch));
    for (const blocked of ['temporary', 'noServer']) {
      assert.equal(mcpSnippets({ ...ctx.launch, blocked }), null);
      assert.equal((await mcpStatus({ ...ctx, launch: { ...ctx.launch, blocked } })).snippets, null);
    }
  });
});

test('mcpSnippets refuses App Translocation, DMG, and missing-server launches', async () => {
  await withHome(async ({ home }) => {
    const bundle = path.join(home, 'bundle');
    await put(path.join(bundle, 'mcp.mjs'), '');
    for (const badCommand of [
      '/private/var/folders/ab/T/AppTranslocation/1-2/d/Bragi.app/Contents/MacOS/Bragi',
      '/Volumes/Bragi 0.1.0-arm64/Bragi.app/Contents/MacOS/Bragi',
      '/Volumes/Bragi/Bragi.app/Contents/MacOS/Bragi',
    ]) {
      const blocked = mcpLaunch({ configFile: '/c.json', here: bundle, env: { BRAGI_APP_EXECUTABLE: badCommand }, execPath: '/helper', electron: true, platform: 'darwin' });
      assert.equal(blocked.blocked, 'temporary', badCommand);
      assert.equal(mcpSnippets(blocked), null, badCommand);
    }
    const missing = mcpLaunch({ configFile: '/c.json', here: path.join(home, 'missing'), env: {}, execPath: '/node', electron: false });
    assert.equal(missing.blocked, 'noServer');
    assert.equal(mcpSnippets(missing), null);
  });
});

test('canary secrets never appear in JSON or TOML snippets or /api/mcp responses (I2)', async () => {
  await withHome(async ({ home, env }) => {
    const token = tag => `bragi-canary-${tag}-${randomBytes(8).toString('hex')}`;
    const secretKeys = [
      'BRAGI_ANTHROPIC_API_KEY',
      'BRAGI_HERMES_API_KEY',
      'OPENAI_API_KEY',
      'GEMINI_API_KEY',
      'XAI_API_KEY',
      'ANTHROPIC_API_KEY',
      'SECRET_TOKEN',
    ];
    const canaries = Object.fromEntries(secretKeys.map((key, i) => [key, token(`s${i}`)]));
    const bundle = path.join(home, 'bundle');
    await put(path.join(bundle, 'mcp.mjs'), '');

    // 1. Through mcpLaunch with canary secrets in process env.
    const packaged = mcpLaunch({
      configFile: path.join(home, 'bragi.config.json'),
      here: bundle,
      env: { ...env, ...canaries, BRAGI_APP_EXECUTABLE: '/Applications/Bragi.app/Contents/MacOS/Bragi' },
      execPath: '/helper',
      electron: true,
      platform: 'darwin',
    });
    const fromLaunch = mcpSnippets(packaged);
    assert.ok(fromLaunch);

    // 2. Defense-in-depth: even if a tampered launch object carries secret env keys, mcpSnippets strips them.
    const fromTampered = mcpSnippets({
      command: '/apps/Bragi',
      args: ['/apps/server/mcp.mjs'],
      env: { BRAGI_CONFIG: '/data/bragi.config.json', ...canaries },
      blocked: null,
    });
    assert.ok(fromTampered);

    // 3. Through live HTTP GET /api/mcp with canary secrets in setup.env.
    const { configFile, options } = await workspace(home);
    let apiBody = '';
    await serve({ ...options, setup: { configFile, home, env: { ...env, ...canaries } } }, async ({ origin }) => {
      const res = await fetch(`${origin}/api/mcp`);
      assert.equal(res.status, 200);
      apiBody = await res.text();
    });
    const apiJson = JSON.parse(apiBody);
    assert.ok(apiJson.snippets?.json && apiJson.snippets?.toml);
    assert.deepEqual(Object.keys(JSON.parse(apiJson.snippets.json).mcpServers.bragi.env), ['BRAGI_CONFIG']);
    assert.deepEqual(Object.keys(parseToml(apiJson.snippets.toml).mcp_servers.bragi.env), ['BRAGI_CONFIG']);

    for (const [label, payload] of [
      ['launch.json', fromLaunch.json],
      ['launch.toml', fromLaunch.toml],
      ['tampered.json', fromTampered.json],
      ['tampered.toml', fromTampered.toml],
      ['api.raw', apiBody],
      ['api.snippets.json', apiJson.snippets.json],
      ['api.snippets.toml', apiJson.snippets.toml],
    ]) {
      for (const [key, secret] of Object.entries(canaries)) {
        assert.equal(payload.includes(secret), false, `${label} leaked canary ${key}`);
      }
    }
    assert.deepEqual(Object.keys(JSON.parse(fromTampered.json).mcpServers.bragi.env), ['BRAGI_CONFIG']);
    assert.deepEqual(Object.keys(parseToml(fromTampered.toml).mcp_servers.bragi.env), ['BRAGI_CONFIG']);
  });
});

test('cliEnv prepends bin dir and execPath dir to PATH without duplicates while keeping secret allowlist', () => {
  const canary = `bragi-canary-clienv-${randomBytes(8).toString('hex')}`;
  const mac = cliEnv({
    env: {
      PATH: '/usr/bin:/bin:/usr/sbin:/sbin:/opt/homebrew/bin',
      BRAGI_ANTHROPIC_API_KEY: canary,
      OPENAI_API_KEY: canary,
      CODEX_HOME: '/custom/codex',
    },
    extraKeys: ['CODEX_HOME'],
    bin: '/opt/homebrew/bin/codex',
    execPath: '/mac/writer/.nvm/versions/node/v22/bin/node',
    platform: 'darwin',
  });
  assert.deepEqual(mac.PATH.split(':'), [
    '/opt/homebrew/bin',
    '/mac/writer/.nvm/versions/node/v22/bin',
    '/usr/bin',
    '/bin',
    '/usr/sbin',
    '/sbin',
  ]);
  assert.equal(mac.CODEX_HOME, '/custom/codex');
  assert.equal(mac.BRAGI_ANTHROPIC_API_KEY, undefined);
  assert.equal(mac.OPENAI_API_KEY, undefined);

  // Deduplicates when bin and execPath share a directory.
  const sameDir = cliEnv({
    env: { PATH: '/usr/bin:/bin' },
    bin: '/opt/homebrew/bin/codex',
    execPath: '/opt/homebrew/bin/node',
    platform: 'darwin',
  });
  assert.deepEqual(sameDir.PATH.split(':'), ['/opt/homebrew/bin', '/usr/bin', '/bin']);

  // Windows Path key case preservation and case-insensitive deduplication.
  const win = cliEnv({
    env: { Path: 'C:\\Windows\\System32;c:\\users\\writer\\appdata\\roaming\\npm' },
    bin: 'C:\\Users\\writer\\AppData\\Roaming\\npm\\codex.cmd',
    execPath: 'C:\\Program Files\\nodejs\\node.exe',
    platform: 'win32',
  });
  assert.equal(win.PATH, undefined);
  assert.deepEqual(win.Path.split(';'), [
    'C:\\Users\\writer\\AppData\\Roaming\\npm',
    'C:\\Program Files\\nodejs',
    'C:\\Windows\\System32',
  ]);
});

test('ownCli under Finder minimal PATH runs `#!/usr/bin/env` CLIs by prepending bin and runtime dirs', { skip: process.platform === 'win32' }, async () => {
  await withHome(async ({ home, env }) => {
    const brewDir = path.join(home, 'fake-brew-bin');
    await mkdir(brewDir, { recursive: true });
    // Install a sibling runtime next to `codex` (simulating Homebrew/nvm node outside Finder's /usr/bin:/bin PATH).
    const runtimeShim = path.join(brewDir, 'bragi-test-node-runtime');
    await writeFile(runtimeShim, `#!/bin/sh\nexec "${process.execPath}" "$@"\n`);
    await chmod(runtimeShim, 0o755);

    const logPath = path.join(brewDir, 'codex.calls.jsonl');
    const codexPath = path.join(brewDir, 'codex');
    await writeFile(codexPath, `#!/usr/bin/env bragi-test-node-runtime
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
const LOG = ${JSON.stringify(logPath)};
const argv = process.argv.slice(2);
appendFileSync(LOG, JSON.stringify({ argv, path: process.env.PATH }) + '\\n');
${FAKE_CODEX_SCRIPT}
`);
    await chmod(codexPath, 0o755);

    // Finder GUI launch provides only minimal system PATH; `codex` is discovered via systemDirs.
    const finderCtx = {
      home,
      env: { ...env, PATH: '/usr/bin:/bin:/usr/sbin:/sbin' },
      launch,
      systemDirs: [brewDir],
    };
    const done = await mcpRegister('codex', finderCtx);
    assert.equal(done.state, 'current');
    const calls = await readCalls(logPath);
    assert.equal(calls.length, 1);
    const childPathDirs = calls[0].path.split(':');
    assert.equal(childPathDirs[0], brewDir);
    assert.ok(childPathDirs.includes(path.dirname(process.execPath)));

    // Also verify a `#!/usr/bin/env node` CLI in a separate dir resolves node via prepended dirname(process.execPath).
    const localBin = path.join(home, 'local-bin');
    await mkdir(localBin, { recursive: true });
    const nodeCodex = path.join(localBin, 'codex');
    await writeFile(nodeCodex, `#!/usr/bin/env node
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
const argv = process.argv.slice(2);
${FAKE_CODEX_SCRIPT}
`);
    await chmod(nodeCodex, 0o755);
    const nodeCtx = {
      home,
      env: { ...env, PATH: '/usr/bin:/bin:/usr/sbin:/sbin' },
      launch: { ...launch, env: { BRAGI_CONFIG: '/data/node-path.json' } },
      systemDirs: [localBin],
    };
    const updated = await mcpRegister('codex', nodeCtx);
    assert.equal(updated.state, 'current');
  });
});

test('CLI-only Codex gets a private CODEX_HOME on registration, never during detection', async () => {
  await withHome(async ({ home, env }) => {
    const binDir = path.join(home, '.local', 'bin');
    await installFakeCli(binDir, 'codex', 'if (!existsSync(process.env.CODEX_HOME)) process.exit(1);\n' + FAKE_CODEX_SCRIPT);
    const dir = path.join(home, 'custom-codex');
    const ctx = { home, env: { ...env, CODEX_HOME: dir, PATH: '' }, launch, systemDirs: [] };
    assert.equal((await stateOf(ctx, 'codex')).state, 'absent');
    await assert.rejects(readFile(dir), { code: 'ENOENT' });
    assert.equal((await mcpRegister('codex', ctx)).state, 'current');
    const file = path.join(dir, 'config.toml');
    const saved = await readFile(file);
    assert.equal((await mcpRegister('codex', ctx)).state, 'current');
    assert.deepEqual(await readFile(file), saved);
  });
});
