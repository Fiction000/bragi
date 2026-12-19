// Each agent sorts its own failures into an ErrorKind at its boundary, and the screen turns the kind into a fixed,
// localized sentence. What the service or the CLI said is used to pick the kind and is never part of the error.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { anthropicComplete } from '../providers/adapters/anthropic-messages.mjs';
import { hermesProvider, probeRunsServer } from '../providers/adapters/hermes-runs.mjs';
import { claudeCliAgent } from '../providers/adapters/claude-cli.mjs';
import { ERROR_KINDS, ProviderError, failureFrom, retryAfterMs } from '../providers/errors.mjs';
import { agentErrorText, agentFailureText } from '../src/agent-error.ts';
import { setLang } from '../src/i18n.ts';
import ja from '../src/locales/ja.ts';
import en from '../src/locales/en.ts';

const SAID = 'said-by-the-service-7f3a';
const listen = server => new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
const kindOf = async promise => { try { await promise; } catch (error) { assert.ok(error instanceof ProviderError, `not a ProviderError: ${error}`); assert.ok(!error.message.includes(SAID)); return [error.kind, error.provider, error.retryAfterMs]; } assert.fail('did not fail'); };

async function httpFake(handle) {
  const server = http.createServer(async (req, res) => { for await (const _ of req); handle(req, res); });
  const port = await listen(server);
  return { url: `http://127.0.0.1:${port}`, close: () => new Promise(resolve => { server.closeAllConnections?.(); server.close(resolve); }) };
}
const reply = (status, body, headers = {}) => (req, res) => { res.writeHead(status, { 'content-type': 'application/json', ...headers }); res.end(typeof body === 'string' ? body : JSON.stringify(body)); };

test('Anthropic API: status, transport, stop_reason and shape each map to one kind', async () => {
  const cases = [
    [reply(401, { error: SAID }), ['auth', 'anthropic', undefined]],
    [reply(403, { error: SAID }), ['auth', 'anthropic', undefined]],
    [reply(429, { error: SAID }, { 'retry-after': '12' }), ['rate_limit', 'anthropic', 12_000]],
    [reply(529, { error: SAID }), ['rate_limit', 'anthropic', undefined]],
    [reply(500, { error: SAID }), ['unknown', 'anthropic', undefined]],
    [reply(200, `<html>${SAID}</html>`), ['parse', 'anthropic', undefined]],
    [reply(200, { stop_reason: 'end_turn', content: [] }), ['parse', 'anthropic', undefined]],
    [reply(200, { stop_reason: 'refusal', content: [{ type: 'text', text: SAID }] }), ['refused', 'anthropic', undefined]],
    [reply(200, { stop_reason: 'max_tokens', content: [{ type: 'text', text: SAID }] }), ['truncated', 'anthropic', undefined]],
    [() => {}, ['timeout', 'anthropic', undefined]],
  ];
  for (const [handle, want] of cases) {
    const fake = await httpFake(handle);
    try { assert.deepEqual(await kindOf(anthropicComplete({ apiKey: 'k', baseUrl: fake.url, timeoutMs: 200 })('x')), want); }
    finally { await fake.close(); }
  }
  const dead = await httpFake(() => {}); await dead.close();
  assert.deepEqual(await kindOf(anthropicComplete({ apiKey: 'k', baseUrl: dead.url })('x')), ['network', 'anthropic', undefined]);
  const aborted = Object.assign(new Error('aborted'), { name: 'AbortError' });
  assert.deepEqual(await kindOf(anthropicComplete({ apiKey: 'k', fetchImpl: async () => { throw aborted; } })('x')), ['cancelled', 'anthropic', undefined]);
});

test('runs server: a failed start is a ProviderError with its HTTP status; a failed run keeps its kind, not its words', async () => {
  for (const [status, kind, http] of [[401, 'auth', 502], [429, 'rate_limit', 503], [500, 'unknown', 503], [404, 'unknown', 502]]) {
    const fake = await httpFake(reply(status, { error: SAID }, status === 429 ? { 'retry-after': '3' } : {}));
    try {
      await assert.rejects(hermesProvider({ base: fake.url, key: 'k' }).start({ input: 'x', idempotencyKey: 'i', conversationKey: 'c' }), error => error instanceof ProviderError && error.kind === kind && error.status === http && error.provider === 'hermes-runs' && !error.message.includes(SAID));
    } finally { await fake.close(); }
  }
  const dead = await httpFake(() => {}); await dead.close();
  await assert.rejects(hermesProvider({ base: dead.url, key: 'k' }).get('r'), { kind: 'network', status: 503 });
  for (const [said, kind] of [[`${SAID}: fetch failed`, 'network'], [`${SAID} overloaded`, 'rate_limit'], [SAID, 'unknown']]) {
    const fake = await httpFake(reply(200, { run_id: 'r', status: 'failed', error: said }));
    try { assert.deepEqual(await hermesProvider({ base: fake.url, key: 'k' }).get('r'), { run_id: 'r', status: 'failed', error: `hermes-runs: ${kind}`, errorCode: kind, provider: 'hermes-runs' }); }
    finally { await fake.close(); }
  }
  // A time limit that runs out while the body arrives is a timeout, not an answer that failed to parse.
  const stalled = await httpFake((req, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.write('{"data":['); });
  try { await assert.rejects(probeRunsServer({ base: stalled.url, key: 'k' }, { timeoutMs: 200 }), { kind: 'timeout', provider: 'hermes-runs' }); }
  finally { await stalled.close(); }
  // A completed run is passed on exactly as the server sent it.
  const ok = { run_id: 'r', status: 'completed', output: '{"findings":[]}', extra: 1 };
  const fake = await httpFake(reply(200, ok));
  try { assert.deepEqual(await hermesProvider({ base: fake.url, key: 'k' }).get('r'), ok); } finally { await fake.close(); }
});

test('Claude Code CLI: missing, logged out, limited, failing, unreadable, refused and too slow each map to one kind', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'wle-kinds-'));
  try {
    const cli = async (name, body) => {
      const script = path.join(tmp, `${name}.mjs`);
      await writeFile(script, `process.stdin.resume(); process.stdin.on('end', () => { ${body} });`);
      const bin = path.join(tmp, process.platform === 'win32' ? `${name}.cmd` : name);
      await writeFile(bin, process.platform === 'win32' ? `@"${process.execPath}" "${script}" %*\r\n` : `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`);
      await chmod(bin, 0o755);
      return bin;
    };
    const say = value => JSON.stringify(JSON.stringify(value));
    const cases = [
      ['logged-out', `process.stdout.write(${say({ is_error: true, result: `Not logged in · Please run /login ${SAID}` })}); process.exit(1);`, 'not_logged_in'],
      ['limited', `process.stdout.write(${say({ is_error: true, result: `API Error: 529 Overloaded ${SAID}` })});`, 'rate_limit'],
      ['crashed', `process.stderr.write(${JSON.stringify(SAID)}); process.exit(3);`, 'unknown'],
      ['garbage', `process.stdout.write(${JSON.stringify(SAID)});`, 'parse'],
      ['refusal', `process.stdout.write(${say({ stop_reason: 'refusal', result: SAID })});`, 'refused'],
      ['max-tokens', `process.stdout.write(${say({ stop_reason: 'max_tokens', result: SAID })});`, 'truncated'],
      // Why the answer stopped is told before the generic error flag that comes with it.
      ['refused-error', `process.stdout.write(${say({ is_error: true, stop_reason: 'refusal', result: SAID })});`, 'refused'],
      ['truncated-error', `process.stdout.write(${say({ is_error: true, stop_reason: 'max_tokens', result: SAID })});`, 'truncated'],
      ['hang', `setInterval(() => {}, 1000);`, 'timeout'],
    ];
    for (const [name, body, kind] of cases) assert.deepEqual(await kindOf(claudeCliAgent({ command: await cli(name, body), timeoutMs: 1500 })('x')), [kind, 'claude-cli', undefined], name);
    assert.deepEqual(await kindOf(claudeCliAgent({ command: path.join(tmp, 'not-installed') })('x')), ['not_installed', 'claude-cli', undefined]);
  } finally { await rm(tmp, { recursive: true, force: true }); }
});

test('Retry-After and records read back: only known kinds and safe values pass', () => {
  assert.equal(retryAfterMs('7'), 7000);
  assert.equal(retryAfterMs(new Date(Date.UTC(2030, 0, 1, 0, 0, 30)).toUTCString(), Date.UTC(2030, 0, 1)), 30_000);
  assert.equal(retryAfterMs('soon'), undefined);
  assert.equal(new ProviderError('nonsense', 'anthropic').kind, 'unknown');
  assert.deepEqual(failureFrom({ errorCode: 'auth', provider: 'anthropic', retryAfterMs: 5, error: SAID }), { errorCode: 'auth', provider: 'anthropic', retryAfterMs: 5 });
  assert.deepEqual(failureFrom({ errorCode: SAID, provider: SAID, retryAfterMs: SAID }), { errorCode: 'unknown' });
});

test('every kind reads as a fixed sentence in Japanese and English, whatever text came with it', () => {
  const sentence = /\{\w+\}/;
  try {
    for (const lang of ['ja', 'en']) {
      setLang(lang);
      const dict = lang === 'ja' ? ja : en;
      for (const kind of ERROR_KINDS) {
        for (const provider of ['claude-cli', 'anthropic', 'hermes-runs', undefined]) {
          const text = agentFailureText({ errorCode: kind, provider, error: SAID });
          assert.ok(text && !text.includes(SAID) && !sentence.test(text), `${lang} ${kind} ${provider}: ${text}`);
        }
      }
      assert.equal(agentFailureText({ errorCode: 'auth', provider: 'anthropic' }), dict['agent.error.auth']);
      assert.equal(agentFailureText({ errorCode: 'rate_limit', retryAfterMs: 7000 }), dict['agent.error.rate_limit'].replace('{n}', '7'));
      assert.equal(agentFailureText({ errorCode: 'rate_limit' }), dict['agent.error.rate_limit_wait']);
      assert.equal(agentFailureText({ errorCode: 'not_logged_in', provider: 'claude-cli' }), dict['agent.error.not_logged_in'].replace('{cmd}', 'claude'));
      assert.equal(agentFailureText({ errorCode: 'not_installed', provider: 'claude-cli' }), dict['agent.error.not_installed'].replace('{name}', 'Claude Code'));
      assert.equal(agentFailureText({ errorCode: 'not_installed', provider: 'claude-cli' }, { hasSettings: false }), dict['agent.error.not_installed.cli'].replace('{name}', 'Claude Code'));
      assert.equal(agentFailureText({ errorCode: 'auth', provider: 'anthropic' }, { hasSettings: false }), dict['agent.error.auth.cli']);
      assert.equal(agentErrorText({ errorCode: 'not_installed', provider: 'claude-cli' }, 'fallback', { hasSettings: false }), dict['agent.error.not_installed.cli'].replace('{name}', 'Claude Code'));
      // Old answers and old saved results carry no kind: nothing from them is read but Bragi's own code.
      assert.equal(agentFailureText({ error: SAID }), null);
      assert.equal(agentFailureText({ errorCode: SAID }), null);
      assert.equal(agentFailureText({ code: 'agent_unreachable' }), dict['agent.unreachable']);
      assert.equal(agentErrorText({ errorCode: 'timeout', error: SAID }, 'fallback'), dict['agent.error.timeout']);
    }
  } finally { setLang('ja'); }
});
