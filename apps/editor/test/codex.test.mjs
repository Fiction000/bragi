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
