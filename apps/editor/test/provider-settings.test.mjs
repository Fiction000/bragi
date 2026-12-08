// Which agent the settings file and the environment name: new ids and old names, the order between them, and what an id
// this version cannot run turns into.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { normalizeAgentEnv, resolveProviderSettings } from '../providers/settings.mjs';
import { applyAgent, applyAgentSettings, applySetup } from '../setup.mjs';
import { resolveAgent, resolveDistill } from '../providers/registry.mjs';

const NOTHING = { id: null, agent: null, bin: null, model: null, baseUrl: null, source: null, unknownId: null };
const claude = { id: 'claude-cli', agent: 'claude' };
const anthropic = { id: 'anthropic', agent: 'anthropic' };
const hermes = { id: 'hermes-runs', agent: 'hermes' };
const resolved = (saved, env, expected) => assert.deepEqual(resolveProviderSettings(saved, env), { ...NOTHING, ...expected }, JSON.stringify({ saved, env }));
const HERMES_ENV = { BRAGI_HERMES_API_URL: 'http://127.0.0.1:1', BRAGI_HERMES_API_KEY: 'k' };

test('the old agent keys of a settings file become a provider', () => {
  resolved({}, {}, {});
  resolved({ agent: null, claudeBin: null, provider: null }, {}, {});
  resolved({ agent: 'claude', claudeBin: '/bin/claude' }, {}, { ...claude, bin: '/bin/claude', source: 'file' });
  resolved({ agent: 'claude' }, {}, { ...claude, source: 'file' });
  resolved({ agent: 'anthropic', claudeBin: '/bin/claude' }, {}, { ...anthropic, source: 'file' });
  resolved({ agent: 'hermes' }, {}, { ...hermes, source: 'file' });
});

test('a known provider in the file wins over the old keys', () => {
  resolved({ agent: 'claude', claudeBin: '/old', provider: { id: 'anthropic', model: 'm', baseUrl: 'https://elsewhere.test' } }, {}, { ...anthropic, model: 'm', source: 'file' });
  resolved({ agent: 'anthropic', claudeBin: '/old', provider: { id: 'claude-cli', bin: '/new' } }, {}, { ...claude, bin: '/new', source: 'file' });
  resolved({ claudeBin: '/old', provider: { id: 'claude-cli' } }, {}, { ...claude, bin: '/old', source: 'file' });
  resolved({ provider: { id: 'hermes-runs' } }, {}, { ...hermes, source: 'file' });
});

test('an id this version has never heard of is no choice at all, and the old key does not stand in for it', () => {
  for (const id of ['future-agent-v9', 'claude', 'constructor']) {
    resolved({ agent: 'claude', claudeBin: '/bin/claude', provider: { id, bin: '/x', model: 'm' } }, {}, { unknownId: id });
  }
});

test('a provider that is known but not built yet is named and cannot run', () => {
  resolved({ agent: 'claude', provider: { id: 'codex-cli', bin: '/bin/codex' } }, {}, { id: 'codex-cli', bin: '/bin/codex', source: 'file' });
  resolved({ provider: { id: 'openai-compatible', model: 'm', baseUrl: 'https://gw.test/v1' } }, {}, { id: 'openai-compatible', model: 'm', baseUrl: 'https://gw.test/v1', source: 'file' });
  // Only the generic endpoint takes its address from the file.
  for (const id of ['agy-cli', 'hermes-cli', 'openai', 'gemini', 'xai']) resolved({ provider: { id, baseUrl: 'https://elsewhere.test' } }, {}, { id, source: 'file' });
});

test('BRAGI_AGENT takes old names and new ids, and beats the file', () => {
  const saved = { agent: 'anthropic' };
  for (const [name, expected] of [
    ['claude', claude], ['claude-cli', claude], [' Claude ', claude], ['anthropic', anthropic], ['hermes', hermes], ['hermes-runs', hermes],
    ['codex', { id: 'codex-cli' }], ['codex-cli', { id: 'codex-cli' }], ['agy', { id: 'agy-cli' }], ['agy-cli', { id: 'agy-cli' }],
    ['openai', { id: 'openai' }], ['gemini', { id: 'gemini' }], ['xai', { id: 'xai' }], ['openai-compatible', { id: 'openai-compatible' }],
    ['gpt', { unknownId: 'gpt' }], ['constructor', { unknownId: 'constructor' }],
  ]) resolved(saved, { BRAGI_AGENT: name }, { ...expected, source: 'env' });
});

test('overrides from the environment beat the file; a file value is only used for the provider it was written for', () => {
  const file = { claudeBin: '/legacy', provider: { id: 'claude-cli', bin: '/file', model: 'file-model' } };
  resolved(file, { BRAGI_CLAUDE_BIN: '/env', BRAGI_AGENT_MODEL: 'env-model' }, { ...claude, bin: '/env', model: 'env-model', source: 'file' });
  resolved(file, { BRAGI_AGENT: 'anthropic' }, { ...anthropic, source: 'env' });
  // The two agents that exist today keep their own variables; BRAGI_AGENT_BASE_URL is for the ones still to come.
  resolved({ agent: 'anthropic' }, { BRAGI_ANTHROPIC_BASE_URL: 'http://a', BRAGI_AGENT_BASE_URL: 'http://b' }, { ...anthropic, baseUrl: 'http://a', source: 'file' });
  resolved({ agent: 'anthropic' }, { BRAGI_AGENT_BASE_URL: 'http://b' }, { ...anthropic, source: 'file' });
  resolved({ agent: 'hermes' }, HERMES_ENV, { ...hermes, baseUrl: 'http://127.0.0.1:1', source: 'file' });
  resolved({ provider: { id: 'openai-compatible', baseUrl: 'https://file' } }, { BRAGI_AGENT_BASE_URL: 'https://env' }, { id: 'openai-compatible', baseUrl: 'https://env', source: 'file' });
});

test('the runs server variables choose it only when nothing runnable is chosen', () => {
  resolved({}, HERMES_ENV, { ...hermes, baseUrl: 'http://127.0.0.1:1', source: 'env' });
  resolved({ agent: 'claude' }, HERMES_ENV, { ...claude, source: 'file' });
  resolved({ provider: { id: 'future-agent-v9' } }, HERMES_ENV, { ...hermes, baseUrl: 'http://127.0.0.1:1', source: 'env', unknownId: 'future-agent-v9' });
  resolved({}, { BRAGI_HERMES_API_URL: 'http://127.0.0.1:1' }, {});
});

// What the running app does with it: the variables the registry reads for the agent and the distiller.
const started = (settings, env = {}) => { applyAgentSettings(settings, env); return env; };

test('startup puts the saved choice in the variables the agents read, and the environment still wins', () => {
  assert.deepEqual(started({}), {});
  assert.deepEqual(started({ agent: 'claude', claudeBin: '/c' }), { BRAGI_AGENT: 'claude', BRAGI_CLAUDE_BIN: '/c' });
  assert.deepEqual(started({ agent: 'hermes' }), { BRAGI_AGENT: 'hermes' });
  assert.deepEqual(started({ agent: 'claude', claudeBin: '/c' }, { BRAGI_AGENT: 'anthropic', BRAGI_CLAUDE_BIN: '/e' }), { BRAGI_AGENT: 'anthropic', BRAGI_CLAUDE_BIN: '/e' });
  assert.deepEqual(started({ provider: { id: 'claude-cli', bin: '/p', model: 'm' } }), { BRAGI_AGENT: 'claude', BRAGI_CLAUDE_BIN: '/p', BRAGI_AGENT_MODEL: 'm' });
  assert.deepEqual(started({ provider: { id: 'anthropic', model: 'm' } }, { BRAGI_AGENT_MODEL: 'mine' }), { BRAGI_AGENT: 'anthropic', BRAGI_AGENT_MODEL: 'mine' });
  assert.deepEqual(started({ provider: { id: 'anthropic', model: 'm' } }, { BRAGI_AGENT: 'claude' }), { BRAGI_AGENT: 'claude' });
  // A base URL in the file never redirects where the Anthropic key is sent.
  assert.deepEqual(started({ provider: { id: 'anthropic', baseUrl: 'https://elsewhere.test' } }), { BRAGI_AGENT: 'anthropic' });
});

test('startup with a provider this version cannot run chooses nothing', () => {
  for (const id of ['future-agent-v9', 'codex-cli']) {
    const env = started({ agent: 'anthropic', provider: { id, model: 'm' } });
    assert.deepEqual(env, {});
    assert.equal(resolveAgent(env), null);
    assert.equal(resolveDistill(env), null);
  }
});

test('a new id in BRAGI_AGENT runs the same agent as the old name; one not built yet is still refused', () => {
  for (const [id, name] of [['claude-cli', 'claude'], ['hermes-runs', 'hermes']]) {
    const env = { BRAGI_AGENT: id, ...HERMES_ENV };
    normalizeAgentEnv(env);
    assert.equal(env.BRAGI_AGENT, name);
    assert.equal(resolveAgent(env).name, name);
  }
  for (const value of ['codex', 'gpt', 'constructor', 'Claude']) {
    const env = { BRAGI_AGENT: value };
    normalizeAgentEnv(env);
    assert.equal(env.BRAGI_AGENT, value);
  }
  assert.throws(() => resolveAgent(started({ agent: 'claude' }, { BRAGI_AGENT: 'codex' })), { status: 503 });
});

test('the distiller keeps its order: BRAGI_DISTILL, then the chosen agent, which may be the runs server', () => {
  assert.equal(resolveDistill(started({ agent: 'claude' })).provider, 'claude-cli');
  assert.equal(resolveDistill(started({}, { BRAGI_AGENT: 'claude-cli' })).provider, 'claude-cli');
  assert.equal(resolveDistill(started({ provider: { id: 'codex-cli' } }, { BRAGI_DISTILL: 'claude' })).provider, 'claude-cli');
  assert.equal(resolveDistill(started({ agent: 'hermes' })), null, 'the runs server without its address and key cannot run');
  assert.equal(resolveDistill(started({ agent: 'hermes' }, HERMES_ENV)).provider, 'hermes-runs');
});

const CLAUDE = process.platform === 'win32' ? 'claude.cmd' : 'claude';
async function place(t, saved) {
  const tmp = await realpath(await mkdtemp(path.join(os.tmpdir(), 'bragi-provider-')));
  t.after(() => rm(tmp, { recursive: true, force: true }));
  const bin = path.join(tmp, 'bin'), notes = path.join(tmp, 'notes'), configFile = path.join(tmp, 'bragi.config.json');
  await mkdir(bin); await mkdir(notes);
  await writeFile(path.join(bin, CLAUDE), '#!/bin/sh\n');
  await chmod(path.join(bin, CLAUDE), 0o755);
  await writeFile(configFile, JSON.stringify(saved));
  return { notes, configFile, bin: path.join(bin, CLAUDE), env: { PATH: bin }, saved: async () => JSON.parse(await readFile(configFile, 'utf8')) };
}
const NEWER = { agent: 'claude', provider: { id: 'anthropic', model: 'from-file' }, distillProvider: { id: 'codex-cli' }, futureFeature: { enabled: true } };

for (const [screen, choose] of [
  ['settings', p => applyAgent({ configFile: p.configFile, agent: 'claude', env: p.env, keychain: () => null })],
  ['setup', p => applySetup({ configFile: p.configFile, folder: p.notes, agent: 'claude', env: p.env })],
]) {
  test(`a choice on the ${screen} screen wins over a saved provider, now and on the next start`, async t => {
    const p = await place(t, NEWER);
    applyAgentSettings(NEWER, p.env);
    assert.equal(p.env.BRAGI_AGENT, 'anthropic');
    await choose(p);
    assert.equal(p.env.BRAGI_AGENT, 'claude');
    assert.equal(p.env.BRAGI_AGENT_MODEL, undefined, 'the model of the provider that was left does not follow');
    const saved = await p.saved();
    assert.equal(saved.provider, undefined);
    assert.deepEqual([saved.agent, saved.claudeBin, saved.distillProvider, saved.futureFeature], ['claude', p.bin, NEWER.distillProvider, NEWER.futureFeature]);
    assert.deepEqual(started(saved), { BRAGI_AGENT: 'claude', BRAGI_CLAUDE_BIN: p.bin });
  });
}

test('a model the person set in the environment survives a choice on screen', async t => {
  const p = await place(t, {});
  p.env.BRAGI_AGENT_MODEL = 'mine';
  await applyAgent({ configFile: p.configFile, agent: 'claude', env: p.env, keychain: () => null });
  assert.equal(p.env.BRAGI_AGENT_MODEL, 'mine');
});
