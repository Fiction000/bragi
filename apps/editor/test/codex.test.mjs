import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { detectConnectClient, loadSettings, mcpRegister, mcpStatus, mcpUnregister } from '@wle/core';
import { parse } from 'smol-toml';
import { registry } from '../providers/registry.mjs';
import { applyAgent, agentOptions } from '../setup.mjs';
import { agentFailureText } from '../src/agent-error.ts';
import { testSecrets } from './fixtures/secret-store.mjs';

async function fixture(t) {
  const home = await mkdtemp(path.join(os.tmpdir(), 'bragi-gui-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const env = { HOME: home, PATH: '/usr/bin:/bin:/usr/sbin:/sbin', BRAGI_AGENT: 'codex' };
  const bin = path.join(home, '.local/bin');
  await mkdir(bin, { recursive: true });
  const configFile = path.join(home, 'bragi.config.json');
  await writeFile(configFile, '{"agent":"claude","claudeBin":"/old"}');
  const launch = { command: '/bragi', args: ['/mcp'], env: {}, blocked: null };
  return { home, env, bin, configFile, launch, secrets: testSecrets(), lookup: { home, systemDirs: [] }, systemDirs: [] };
}

const unix = { skip: process.platform === 'win32' };
test('Finder PATH resolves symlinks and their /usr/bin/env node interpreter for detection and execution', unix, async t => {
  const ctx = await fixture(t);
  const { home, bin, env } = ctx;
  await symlink(process.execPath, path.join(bin, 'node'));
  const tool = path.join(home, 'tool');
  await writeFile(tool, `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args.includes('-p')) { console.log('{"result":"ok"}'); process.exit(0); }
if (process.env.SECRET_TOKEN || !args.includes('--ephemeral') || !args.includes('--skip-git-repo-check') || !args.includes('read-only') || !args.includes('--ignore-user-config') || args.at(-1) !== '-') process.exit(1);
console.log('noise');
console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'earlier' } }));
console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: JSON.stringify(args) } }));
console.log('{"type":"turn.completed"}');
`, { mode: 0o755 });
  for (const name of ['claude', 'codex', 'agy']) await symlink(tool, path.join(bin, name));
  for (const id of ['claude-code', 'codex', 'antigravity']) assert.equal(await detectConnectClient(id, ctx), true, id);
  assert.equal((await registry.provider({}, { ...env, BRAGI_AGENT: 'claude' }).complete({ prompt: 'x' })).text, 'ok');
  env.SECRET_TOKEN = 'canary';
  for (const model of ['', 'gpt-6.3-astra', 'custom/org:v1']) {
    const { text } = await registry.provider({}, { ...env, BRAGI_AGENT_MODEL: model }).complete({ prompt: 'private' });
    const args = JSON.parse(text);
    assert.equal(args.includes('private'), false);
    assert.equal(args.includes('-m'), !!model);
    if (model) assert.equal(args[args.indexOf('-m') + 1], model);
  }
});

test('Codex model choice is validated, saved, cleared and safely detected from the top level only', unix, async t => {
  const ctx = await fixture(t);
  const { home, env, bin, configFile } = ctx;
  await symlink(process.execPath, path.join(bin, 'codex'));
  await mkdir(path.join(home, '.codex'));
  const config = path.join(home, '.codex/config.toml');
  await writeFile(config, 'model = "gpt-6.3-astra" # preferred\n[profiles.x]\nmodel = "other"\nkey = "canary"');
  const options = await agentOptions(ctx);
  assert.equal(options.find(o => o.agent === 'codex')?.defaultModel, 'gpt-6.3-astra');
  assert.ok(!JSON.stringify(options).includes('canary'));
  await writeFile(config, '[profiles.x]\nmodel = "nested"');
  assert.ok(!(await agentOptions(ctx)).find(o => o.agent === 'codex').defaultModel);
  for (const model of ['-x', 'a b', 'a;ls', 'x\ny', 123]) {
    await assert.rejects(applyAgent({ ...ctx, agent: 'codex', model }), { status: 400 });
    assert.throws(() => registry.provider({ provider: { id: 'codex-cli', model } }, {}), { kind: 'invalid_model' });
  }
  assert.equal(JSON.parse(await readFile(configFile)).agent, 'claude');
  await applyAgent({ ...ctx, agent: 'codex', model: 'gpt-6.3-astra' });
  const saved = loadSettings({ BRAGI_CONFIG: configFile });
  assert.equal(saved.agent, 'codex');
  assert.equal(saved.provider.model, 'gpt-6.3-astra');
  assert.equal(saved.claudeBin, null);
  assert.equal(env.BRAGI_AGENT_MODEL, 'gpt-6.3-astra');
  await applyAgent({ ...ctx, agent: 'codex', model: '' });
  assert.equal(env.BRAGI_AGENT_MODEL, undefined);
});

test('Codex missing, timeout and malformed output are classified without exposing CLI text', unix, async t => {
  const { home, env } = await fixture(t);
  const { codexCliAgent } = await import('../providers/adapters/codex-cli.mjs');
  const command = path.join(home, 'fake');
  const run = codexCliAgent({ command, env });
  await assert.rejects(run('x'), { kind: 'not_installed', provider: 'codex-cli' });
  assert.match(agentFailureText({ provider: 'codex-cli', errorCode: 'not_installed' }), /Codex/);
  await writeFile(command, '#!/bin/sh\necho canary\n', { mode: 0o755 });
  await assert.rejects(run('x'), { message: 'codex-cli: parse' });
  await writeFile(command, '#!/bin/sh\nexec sleep 20\n');
  const timed = codexCliAgent({ command, env, timeoutMs: 200 });
  await assert.rejects(timed('x'), { kind: 'timeout' });
});

test('config-only MCP registration preserves settings, comments and other servers, and converges', async t => {
  const ctx = await fixture(t);
  const { home } = ctx;
  for (const [id, dir, file, source, decode, key] of [
    ['codex', '.codex', 'config.toml', '# keep\nmodel = "custom"\n[mcp_servers.other]\ncommand = "other"\n', parse, 'mcp_servers'],
    ['antigravity', '.gemini/antigravity', 'mcp_config.json', '{"theme":"light","mcpServers":{"other":{"command":"other"}}}', JSON.parse, 'mcpServers'],
  ]) {
    await mkdir(path.join(home, dir), { recursive: true });
    assert.equal(await detectConnectClient(id, ctx), true);
    const target = path.join(home, dir, file);
    await writeFile(target, source);
    assert.equal((await mcpStatus(ctx)).clients.find(c => c.id === id)?.state, 'absent');
    assert.equal((await mcpRegister(id, ctx)).state, 'current');
    const first = await readFile(target, 'utf8');
    if (id === 'codex') assert.ok(first.startsWith(source));
    assert.equal(decode(first)[key].bragi.command, '/bragi');
    await mcpRegister(id, ctx);
    assert.equal(await readFile(target, 'utf8'), first);
    assert.equal((await mcpUnregister(id, ctx)).state, 'absent');
    assert.deepEqual(decode(await readFile(target, 'utf8')), decode(source));
  }
});

test('CLI-only Antigravity registers in the app config and preserves other servers on update', unix, async t => {
  const ctx = await fixture(t);
  await symlink(process.execPath, path.join(ctx.bin, 'agy'));
  const target = path.join(ctx.home, '.gemini/antigravity/mcp_config.json');
  assert.equal((await mcpRegister('antigravity', ctx)).state, 'current');
  const data = JSON.parse(await readFile(target));
  assert.equal(data.mcpServers.bragi.command, ctx.launch.command);
  data.mcpServers.other = { command: 'keep' };
  data.mcpServers.bragi.disabled = true;
  await writeFile(target, JSON.stringify(data));
  await mcpRegister('antigravity', ctx);
  const first = await readFile(target, 'utf8');
  assert.equal(JSON.parse(first).mcpServers.other.command, 'keep');
  await mcpRegister('antigravity', ctx);
  assert.equal(await readFile(target, 'utf8'), first);
});

test('Codex fallback refuses invalid TOML and a concurrent change without overwriting either', async t => {
  const ctx = await fixture(t);
  await mkdir(path.join(ctx.home, '.codex'));
  const file = path.join(ctx.home, '.codex/config.toml');
  await writeFile(file, '[broken');
  await assert.rejects(mcpRegister('codex', ctx), { code: 'parseToml' });
  assert.equal(await readFile(file, 'utf8'), '[broken');
  await writeFile(file, '# old');
  await assert.rejects(mcpRegister('codex', { ...ctx, beforeCommit: () => writeFile(file, '# newer') }), { code: 'changed' });
  assert.equal(await readFile(file, 'utf8'), '# newer');
});

test('Codex text calls disable every tool, external context and delegation', unix, async t => {
  const { home, env } = await fixture(t);
  const bin = path.join(home, 'codex');
  await writeFile(bin, '#!' + process.execPath + '\nconsole.log(JSON.stringify({type:"item.completed",item:{type:"agent_message",text:JSON.stringify(process.argv.slice(2))}}));\n', { mode: 0o755 });
  const answer = await registry.provider({}, { ...env, BRAGI_CODEX_BIN: bin }).complete({ prompt: 'x' });
  const args = JSON.parse(answer.text);
  assert.deepEqual(args.filter((_, i) => args[i-1] === '--disable'), [
    'shell_tool', 'unified_exec', 'code_mode_host', 'apps', 'browser_use', 'computer_use', 'in_app_browser',
    'view_image', 'image_generation', 'multi_agent', 'plugins', 'memories', 'hooks', 'goals',
  ]);
  assert.deepEqual(args.filter((_, i) => args[i-1] === '-c'), ['web_search="disabled"', 'project_doc_max_bytes=0']);
  for (const flag of ['--ignore-user-config', '--ignore-rules', '--no-subagents', '--ephemeral', '--skip-git-repo-check']) assert.ok(args.includes(flag), flag);
  assert.equal(args[args.indexOf('--sandbox') + 1], 'read-only');
  assert.ok(!args.includes('--enable'));
});

test('busy Codex temp cleanup cannot replace success or timeout', unix, async t => {
  const { home, env } = await fixture(t);
  const { promises: fs } = await import('node:fs');
  const { codexCliAgent } = await import('../providers/adapters/codex-cli.mjs');
  const command = path.join(home, 'codex');
  const attempts = [];
  const mock = t.mock.method(fs, 'rm', async (_, opts) => { attempts.push(opts); throw Object.assign(new Error(), { code: 'EBUSY' }); });
  try {
    await writeFile(command, '#!/bin/sh\necho \'{"type":"item.completed","item":{"type":"agent_message","text":"ok"}}\'\n', { mode: 0o755 });
    assert.equal(await codexCliAgent({ env: { ...env, TMPDIR: home }, command })('x'), 'ok');
    await writeFile(command, '#!/bin/sh\nexec sleep 30\n');
    await assert.rejects(codexCliAgent({ env: { ...env, TMPDIR: home }, command, timeoutMs: 50 })('x'), { kind: 'timeout' });
    assert.deepEqual(attempts, Array(2).fill({ recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  } finally { mock.mock.restore(); }
});

test('stale saved binaries use the same PATH fallback as Settings, including after startup', unix, async t => {
  const { home, env, bin } = await fixture(t);
  const { applyAgentSettings } = await import('../setup.mjs');
  const stale = path.join(home, 'removed');
  for (const name of ['codex', 'claude']) {
    const answer = name === 'claude' ? { result: 'ok' } : { type: 'item.completed', item: { type: 'agent_message', text: 'ok' } };
    await writeFile(path.join(bin, name), "#!/bin/sh\necho '" + JSON.stringify(answer) + "'\n", { mode: 0o755 });
    const saved = name === 'claude' ? { agent: name, claudeBin: stale } : { provider: { id: 'codex-cli', bin: stale } };
    const runtime = { HOME: home, PATH: env.PATH };
    for (const settings of [saved, {}]) {
      assert.equal((await registry.provider(settings, runtime).complete({ prompt: 'x' })).text, 'ok');
      applyAgentSettings(saved, runtime);
    }
    await writeFile(stale, 'not executable');
  }
});

test('Claude distillation never receives Codex model flags', unix, async t => {
  const { env, bin } = await fixture(t);
  await writeFile(path.join(bin, 'claude'), '#!/bin/sh\ncase "$*" in *--model*) exit 1;; esac\necho \'{"result":"ok"}\'\n', { mode: 0o755 });
  const provider = registry.provider({}, { ...env, BRAGI_AGENT_MODEL: 'gpt-6.3-astra', BRAGI_DISTILL: 'claude' }, { role: 'distill' });
  assert.equal((await provider.complete({ prompt: 'x' })).text, 'ok');
});

test('Codex file-only registration creates tables, keeps CRLF and never replaces a dangling link', async t => {
  const ctx = await fixture(t);
  const dir = path.join(ctx.home, '.codex');
  await mkdir(dir);
  const file = path.join(dir, 'config.toml');
  for (const prior of [null, 'model = "keep"\r\n# keep\r\n']) {
    if (prior) await writeFile(file, prior);
    assert.equal((await mcpRegister('codex', ctx)).state, 'current');
    const data = await readFile(file, 'utf8');
    if (prior) { assert.ok(data.startsWith(prior)); assert.doesNotMatch(data, /(?<!\r)\n/); }
    assert.equal((await mcpUnregister('codex', ctx)).state, 'absent');
    assert.deepEqual(parse(await readFile(file, 'utf8')), parse(prior ?? ''));
  }
  if (process.platform === 'win32') return;
  await rm(file);
  await symlink('missing-target', file);
  await assert.rejects(mcpRegister('codex', ctx), { code: 'read' });
  assert.equal(await (await import('node:fs/promises')).readlink(file), 'missing-target');
});

for (const layout of ['both', 'old', 'new', 'none', 'app']) {
  test('Antigravity file migration and removal: ' + layout, async t => {
    const ctx = await fixture(t);
    const old = path.join(ctx.home, '.gemini/config/mcp_config.json');
    const current = path.join(ctx.home, '.gemini/antigravity/mcp_config.json');
    const other = { command: 'keep' };
    const saved = { command: 'old', args: [], env: {} };
    const put = async (file, servers) => {
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, JSON.stringify({ theme: 'dark', mcpServers: servers }));
    };
    if (['both', 'old'].includes(layout)) await put(old, { bragi: saved, other });
    if (['both', 'new'].includes(layout)) await put(current, { other });
    if (layout === 'app') {
      await mkdir(path.dirname(old), { recursive: true });
      const { promises: fs } = await import('node:fs');
      const access = fs.access;
      t.mock.method(fs, 'access', (file, mode) => file === '/Applications/Antigravity.app' ? Promise.resolve() : access(file, mode));
      ctx.platform = 'darwin';
      ctx.checkSystemApps = true;
    }
    const status = async () => (await mcpStatus(ctx)).clients.find(c => c.id === 'antigravity')?.state;
    if (layout === 'none') {
      assert.equal(await status(), undefined);
      await assert.rejects(mcpRegister('antigravity', ctx), { code: 'unavailable' });
      return;
    }
    if (['both', 'old'].includes(layout)) assert.equal(await status(), 'outdated');
    assert.equal((await mcpRegister('antigravity', ctx)).state, 'current');
    const read = async file => JSON.parse(await readFile(file, 'utf8'));
    assert.equal((await read(current)).mcpServers.bragi.command, ctx.launch.command);
    if (['both', 'old'].includes(layout)) {
      assert.deepEqual(await read(old), { theme: 'dark', mcpServers: { other } });
      await put(old, { other, bragi: saved });
    }
    assert.equal((await mcpUnregister('antigravity', ctx)).state, 'absent');
    if (['both', 'old'].includes(layout)) assert.deepEqual((await read(old)).mcpServers, { other });
    if (['both', 'new'].includes(layout)) assert.deepEqual((await read(current)).mcpServers, { other });
  });
}

test('Codex classifies diagnostics without inspecting draft or answer prose', unix, async t => {
  const { home, env } = await fixture(t);
  const command = path.join(home, 'fake');
  const { codexCliAgent } = await import('../providers/adapters/codex-cli.mjs');
  const run = codexCliAgent({ command, env });
  const answer = { type: 'item.completed', item: { type: 'agent_message', text: 'sign in or codex login' } };
  for (const [event, stderr, code, kind] of [
    [answer, 'ECONNRESET', 1, 'network'],
    [answer, '', 1, 'unknown'],
    [{ type: 'error', message: '401 Unauthorized' }, '', 1, 'not_logged_in'],
    [{ type: 'turn.failed', error: { message: 'Please sign in' } }, '', 0, 'not_logged_in'],
    [{ type: 'turn.failed', error: { message: '429' } }, '', 1, 'rate_limit'],
    [null, 'Please run codex login', 1, 'not_logged_in'],
  ]) {
    await writeFile(command, "#!/bin/sh\necho 'sign in'\necho '" + JSON.stringify(event) + "'\necho '" + stderr + "' >&2\nexit " + code + '\n', { mode: 0o755 });
    await assert.rejects(run('x'), { kind, message: 'codex-cli: ' + kind });
  }
  await writeFile(command, "#!/bin/sh\necho '" + JSON.stringify(answer) + "'\n");
  assert.equal(await run('x'), answer.item.text);
});

test('Codex distillation does not inherit the editing Claude model', unix, async t => {
  const { env, bin } = await fixture(t);
  await writeFile(path.join(bin, 'codex'), '#!' + process.execPath + '\nconsole.log(JSON.stringify({type:"item.completed",item:{type:"agent_message",text:JSON.stringify(process.argv.slice(2))}}));\n', { mode: 0o755 });
  for (const model of ['', 'rule-model']) {
    const provider = registry.provider({}, { ...env, BRAGI_AGENT: 'claude', BRAGI_AGENT_MODEL: 'claude-model',
      BRAGI_DISTILL: 'codex', BRAGI_DISTILL_MODEL: model }, { role: 'distill' });
    assert.equal(provider.descriptor.id, 'codex-cli');
    const args = JSON.parse((await provider.complete({ prompt: 'x' })).text);
    assert.ok(!args.includes('claude-model'));
    assert.equal(args.includes('-m'), Boolean(model));
    if (model) assert.equal(args[args.indexOf('-m') + 1], model);
  }
});

test('switching agent drops a previous CLI model supplied by the environment', unix, async t => {
  const ctx = await fixture(t);
  for (const name of ['claude', 'codex']) await writeFile(path.join(ctx.bin, name), '#!/bin/sh\n', { mode: 0o755 });
  ctx.env.BRAGI_AGENT_MODEL = 'gpt-6.3-astra';
  await applyAgent({ ...ctx, agent: 'claude' });
  assert.equal(ctx.env.BRAGI_AGENT_MODEL, undefined);
  ctx.env.BRAGI_AGENT_MODEL = 'claude-model';
  await applyAgent({ ...ctx, agent: 'codex', model: 'own' });
  assert.equal(ctx.env.BRAGI_AGENT_MODEL, 'own');
});

test('Codex file-only registration creates private settings and rejects a late dangling symlink', unix, async t => {
  const ctx = await fixture(t);
  const { stat, readlink } = await import('node:fs/promises');
  const dir = path.join(ctx.home, '.codex');
  const file = path.join(dir, 'config.toml');
  const { promises: fs } = await import('node:fs');
  const access = fs.access;
  const mock = t.mock.method(fs, 'access', (name, mode) => name === '/Applications/Codex.app' ? Promise.resolve() : access(name, mode));
  Object.assign(ctx, { platform: 'darwin', checkSystemApps: true });
  try {
    assert.equal((await mcpRegister('codex', ctx)).state, 'current');
    assert.equal((await stat(dir)).mode & 0o777, 0o700);
    assert.equal((await stat(file)).mode & 0o777, 0o600);
    await rm(file);
    await assert.rejects(mcpRegister('codex', { ...ctx, beforeCommit: () => symlink('missing', file) }), { code: 'read' });
    assert.equal(await readlink(file), 'missing');
  } finally { mock.mock.restore(); }
});
