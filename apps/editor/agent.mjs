// The agent behind ⌘K (inline edits) and section review, behind one interface:
//   start({ input, images?, idempotencyKey, conversationKey }) -> { runId, status }
//   vision                  true when `images` ([{ mediaType, data }], base64) reach the model; otherwise they are dropped
//   get(runId) -> { status, output? }   status: queued | running | completed | failed | interrupted
//   events?(runId, lastEventId, res)    optional live stream; without it the client polls get()
//
// Three implementations:
//   hermes     a /v1/runs agent server on loopback (the original setup).
//   claude     the Claude Code CLI (`claude -p`), one isolated call per turn.
//   anthropic  the Anthropic Messages API with the writer's own key (env, or the macOS Keychain).
// BRAGI_AGENT picks one. Unset, the runs server is used when BRAGI_HERMES_API_URL and BRAGI_HERMES_API_KEY are set (as before).
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { claudeCliAgent } from './judgments.mjs';
import { ProviderError, fetchFailure, failureFields, httpFailure, kindFromText } from './providers/errors.mjs';

const fail = (message, status) => Object.assign(new Error(message), { status });

// ---- runs server -------------------------------------------------------------------------------------------------------

export function hermesApiConfig(env = process.env) {
  if (!env.BRAGI_HERMES_API_URL || !env.BRAGI_HERMES_API_KEY) return null;
  let url;
  try { url = new URL(env.BRAGI_HERMES_API_URL); } catch { throw fail('BRAGI_HERMES_API_URL is invalid', 503); }
  if (url.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) || url.username || url.password || url.search || url.hash) throw fail('Agent API URL must use loopback HTTP', 503);
  return { base: url.toString().replace(/\/$/, ''), key: env.BRAGI_HERMES_API_KEY };
}

const HERMES = 'hermes-runs';

/** A runs server answer as JSON, every way it can fail sorted into a ProviderError. `unknownStatus` keeps get()'s 503. */
async function runsJson(request, unknownStatus) {
  let response;
  try { response = await request; } catch (error) { throw fetchFailure(error, HERMES); }
  if (!response.ok) {
    const failure = httpFailure(response, HERMES);
    if (unknownStatus && failure.kind === 'unknown') failure.status = unknownStatus;
    throw failure;
  }
  try { return await response.json(); } catch { throw new ProviderError('parse', HERMES); }
}

export function hermesProvider(config) {
  return {
    name: 'hermes',
    async start({ input, idempotencyKey, conversationKey }) {
      const data = await runsJson(fetch(`${config.base}/v1/runs`, { method: 'POST', headers: { Authorization: `Bearer ${config.key}`, 'Content-Type': 'application/json', 'Idempotency-Key': idempotencyKey, 'x-hermes-session-key': conversationKey }, body: JSON.stringify({ input }) }));
      if (typeof data.run_id !== 'string' || !data.run_id) throw new ProviderError('parse', HERMES);
      return { runId: data.run_id, status: data.status ?? 'queued' };
    },
    async get(runId) {
      const data = await runsJson(fetch(`${config.base}/v1/runs/${encodeURIComponent(runId)}`, { headers: { Authorization: `Bearer ${config.key}` } }), 503);
      // The runs server's own words about a failure stay here: only their kind goes on.
      if (data?.error == null || data.error === '') return data;
      const { error, ...rest } = data;
      return { ...rest, ...failureFields(new ProviderError(kindFromText(typeof error === 'string' ? error : JSON.stringify(error)), HERMES)) };
    },
    events: (runId, lastEventId, res) => proxyRunsEvents(config, runId, lastEventId, res),
  };
}

export async function proxyRunsEvents(config, runId, lastEventId, res) {
  const headers = { Authorization: `Bearer ${config.key}`, Accept: 'text/event-stream' };
  if (lastEventId) headers['Last-Event-ID'] = lastEventId;
  const controller = new AbortController();
  const disconnected = () => { if (!res.writableEnded) controller.abort(); };
  res.once('close', disconnected);
  try {
    const upstream = await fetch(`${config.base}/v1/runs/${encodeURIComponent(runId)}/events`, { headers, signal: controller.signal });
    if (!upstream.ok || !upstream.body) return { status: upstream.status || 502 };
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache, no-transform', connection: 'keep-alive' });
    for await (const chunk of upstream.body) {
      if (controller.signal.aborted) break;
      if (!res.write(Buffer.from(chunk))) await new Promise((resolve, reject) => {
        const cleanup = () => { res.removeListener('drain', drained); res.removeListener('close', closed); res.removeListener('error', failed); controller.signal.removeEventListener('abort', aborted); };
        const drained = () => { cleanup(); resolve(); };
        const closed = () => { cleanup(); reject(new Error('client disconnected')); };
        const failed = error => { cleanup(); reject(error); };
        const aborted = () => { cleanup(); reject(new Error('client disconnected')); };
        if (controller.signal.aborted) { reject(new Error('client disconnected')); return; }
        res.once('drain', drained); res.once('close', closed); res.once('error', failed); controller.signal.addEventListener('abort', aborted, { once: true });
      });
    }
    if (!controller.signal.aborted && !res.destroyed) res.end();
    return { status: 200 };
  } catch (error) {
    if (res.headersSent) {
      if (!res.destroyed) res.destroy();
      return { status: 200 };
    }
    throw error;
  } finally {
    res.removeListener('close', disconnected);
  }
}

// ---- One-shot agents (Claude Code CLI, Anthropic API) --------------------------------------------------------------

const RUN_TTL = 30 * 60 * 1000;
const PROVIDERS = { claude: 'claude-cli', anthropic: 'anthropic' };
const MAX_RUNS = 500;
const MAX_TURNS = 8;
const MAX_TRANSCRIPT = 60_000;

/**
 * Runs a `complete(prompt, { images }) -> Promise<string>` function as background runs with the same shape as the runs server.
 * `vision` says whether `complete` passes images to the model; images belong to the turn they came with and are not replayed.
 * A conversation (same conversationKey) is replayed into the prompt, since these agents keep no state between calls.
 * Runs live in this process only: after a restart get() answers `interrupted`, which the review offers to retry.
 */
export function oneShotProvider(name, complete, { now = () => Date.now(), vision = false, provider = PROVIDERS[name] } = {}) {
  const runs = new Map(), byKey = new Map(), conversations = new Map();
  const prune = () => {
    const cutoff = now() - RUN_TTL;
    for (const [id, run] of runs) if (run.at < cutoff && run.status !== 'running') { runs.delete(id); byKey.delete(run.key); }
    for (const [key, turns] of conversations) if (turns.at < cutoff) conversations.delete(key);
  };
  return {
    name,
    vision,
    async start({ input, images = [], idempotencyKey, conversationKey }) {
      prune();
      const existing = byKey.get(idempotencyKey);
      if (existing && runs.has(existing)) return { runId: existing, status: runs.get(existing).status };
      if ([...runs.values()].filter(run => run.status === 'running').length >= MAX_RUNS) throw fail('Too many agent runs; try again later', 503);
      const runId = `${name}-${randomUUID()}`;
      const history = conversations.get(conversationKey) ?? Object.assign([], { at: now() });
      // Replay whole turns only, newest kept first, so a long conversation never starts mid-tag.
      const blocks = history.map((turn, i) => `<turn ${i + 1}>\n<request>\n${turn.input}\n</request>\n<your_answer>\n${turn.output}\n</your_answer>\n</turn ${i + 1}>`);
      const kept = [];
      for (let i = blocks.length - 1, size = 0; i >= 0 && size + blocks[i].length <= MAX_TRANSCRIPT; i--) { kept.unshift(blocks[i]); size += blocks[i].length + 1; }
      const prompt = kept.length
        ? `${kept.join('\n')}\n\nThe earlier turns of this conversation are above. Answer the new request below.\n\n${input}`
        : input;
      const run = { key: idempotencyKey, status: 'running', output: null, at: now() };
      runs.set(runId, run); byKey.set(idempotencyKey, runId);
      Promise.resolve().then(() => complete(prompt, vision && images.length ? { images } : {})).then(output => {
        run.status = 'completed'; run.output = String(output ?? '');
        history.push({ input, output: run.output }); history.at = now();
        if (history.length > MAX_TURNS) history.splice(0, history.length - MAX_TURNS);
        conversations.set(conversationKey, history);
      }, error => { run.status = 'failed'; run.failure = failureFields(error, provider); });
      return { runId, status: 'running' };
    },
    async get(runId) {
      const run = runs.get(runId);
      if (!run) return { run_id: runId, status: 'interrupted' };
      return { run_id: runId, status: run.status, ...(run.status === 'completed' ? { output: run.output } : {}), ...run.failure };
    },
  };
}

const ANTHROPIC = 'anthropic';
export const ANTHROPIC_DEFAULT_MODEL = 'claude-opus-5-5';
export const KEYCHAIN_SERVICE = 'bragi';
export const KEYCHAIN_ACCOUNT = 'anthropic-api-key';

/** The key from the macOS login Keychain (`security add-generic-password -s bragi -a anthropic-api-key -w`), or null. */
export function keychainAnthropicKey({ platform = process.platform, exec = execFileSync } = {}) {
  if (platform !== 'darwin') return null;
  try { return String(exec('security', ['find-generic-password', '-s', KEYCHAIN_SERVICE, '-a', KEYCHAIN_ACCOUNT, '-w'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000 })).trim() || null; }
  catch { return null; }
}

/** Models sometimes wrap JSON in a Markdown fence despite the instruction; the review and edit parsers want bare JSON. */
export const unfence = text => { const m = text.trim().match(/^```(?:json)?\s*\n([\s\S]*?)\n?```$/); return m ? m[1] : text; };

export function anthropicComplete({ apiKey, model = ANTHROPIC_DEFAULT_MODEL, baseUrl = 'https://api.anthropic.com', maxTokens = 4096, timeoutMs = 300_000, fetchImpl = fetch }) {
  const complete = async (prompt, { images = [] } = {}) => {
    // Pictures go before the text that asks about them.
    const content = images.length ? [...images.map(image => ({ type: 'image', source: { type: 'base64', media_type: image.mediaType, data: image.data } })), { type: 'text', text: prompt }] : prompt;
    let response, data;
    try {
      response = await fetchImpl(`${baseUrl.replace(/\/$/, '')}/v1/messages`, {
        method: 'POST',
        headers: { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
        body: JSON.stringify({ model, max_tokens: maxTokens, system: 'Return only the JSON the user asks for.', messages: [{ role: 'user', content }] }),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) { throw fetchFailure(error, ANTHROPIC); }
    if (!response.ok) throw httpFailure(response, ANTHROPIC);
    try { data = await response.json(); } catch (error) { throw error?.name === 'TimeoutError' || error?.name === 'AbortError' ? fetchFailure(error, ANTHROPIC) : new ProviderError('parse', ANTHROPIC); }
    if (data?.stop_reason === 'refusal') throw new ProviderError('refused', ANTHROPIC);
    if (data?.stop_reason === 'max_tokens') throw new ProviderError('truncated', ANTHROPIC);
    const text = Array.isArray(data?.content) ? data.content.filter(part => part?.type === 'text').map(part => part.text).join('') : '';
    if (!text) throw new ProviderError('parse', ANTHROPIC);
    return unfence(text);
  };
  complete.provider = ANTHROPIC;
  return complete;
}

// ---- Choosing one ---------------------------------------------------------------------------------------------------

const cache = new Map();
let keychainMemo;
const cached = (key, make) => { if (!cache.has(key)) cache.set(key, make()); return cache.get(key); };

/** The configured agent, or null when none is. Throws (status 503) when one is chosen but cannot be used. */
export function agentFromEnv(env = process.env, { keychain = keychainAnthropicKey } = {}) {
  const kind = (env.BRAGI_AGENT ?? '').trim().toLowerCase();
  if (kind === 'hermes' || (!kind && env.BRAGI_HERMES_API_URL && env.BRAGI_HERMES_API_KEY)) {
    const config = hermesApiConfig(env);
    if (!config) throw fail('BRAGI_AGENT=hermes needs BRAGI_HERMES_API_URL and BRAGI_HERMES_API_KEY', 503);
    return hermesProvider(config);
  }
  if (kind === 'claude') {
    const command = env.BRAGI_CLAUDE_BIN || 'claude', model = env.BRAGI_AGENT_MODEL || '';
    return cached(`claude\0${command}\0${model}`, () => oneShotProvider('claude', claudeCliAgent({ command, model }), { vision: true }));
  }
  if (kind === 'anthropic') {
    // The Keychain read is a synchronous child process: do it once per process, not on every poll.
    if (!env.BRAGI_ANTHROPIC_API_KEY && (keychainMemo === undefined || keychainMemo.fn !== keychain || !keychainMemo.key)) keychainMemo = { fn: keychain, key: keychain() };
    const apiKey = env.BRAGI_ANTHROPIC_API_KEY || keychainMemo.key;
    if (!apiKey) throw fail('BRAGI_AGENT=anthropic needs an API key (BRAGI_ANTHROPIC_API_KEY or the Keychain item "bragi")', 503);
    const model = env.BRAGI_AGENT_MODEL || ANTHROPIC_DEFAULT_MODEL, baseUrl = env.BRAGI_ANTHROPIC_BASE_URL || 'https://api.anthropic.com';
    return cached(`anthropic\0${baseUrl}\0${model}\0${apiKey}`, () => oneShotProvider('anthropic', anthropicComplete({ apiKey, model, baseUrl }), { vision: true }));
  }
  if (kind) throw fail(`BRAGI_AGENT must be hermes, claude or anthropic (got ${kind})`, 503);
  return null;
}
