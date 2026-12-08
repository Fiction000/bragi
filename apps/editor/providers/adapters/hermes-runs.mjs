// A /v1/runs agent server on loopback (the original setup), chosen through the environment only. It is already the runs
// shape the features call, so it needs no one-shot wrapper: it keeps each conversation itself, under the session key.
import { randomUUID } from 'node:crypto';
import { ProviderError, fetchFailure, failureFields, httpFailure, kindFromText } from '../errors.mjs';
import { descriptorFor } from '../descriptors.mjs';
import { runToEnd } from '../runs.mjs';

const HERMES = 'hermes-runs';
const DESCRIPTOR = descriptorFor(HERMES);
const PROBE_TIMEOUT = 15_000;
const fail = (message, status) => Object.assign(new Error(message), { status });

export function hermesApiConfig(env = process.env) {
  if (!env.BRAGI_HERMES_API_URL || !env.BRAGI_HERMES_API_KEY) return null;
  let url;
  try { url = new URL(env.BRAGI_HERMES_API_URL); } catch { throw fail('BRAGI_HERMES_API_URL is invalid', 503); }
  if (url.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) || url.username || url.password || url.search || url.hash) throw fail('Agent API URL must use loopback HTTP', 503);
  return { base: url.toString().replace(/\/$/, ''), key: env.BRAGI_HERMES_API_KEY };
}

/** A runs server answer as JSON, every way it can fail sorted into a ProviderError. `unknownStatus` keeps get()'s 503. */
async function runsJson(request, unknownStatus) {
  let response;
  try { response = await request; } catch (error) { throw fetchFailure(error, HERMES); }
  if (!response.ok) {
    const failure = httpFailure(response, HERMES);
    if (unknownStatus && failure.kind === 'unknown') failure.status = unknownStatus;
    throw failure;
  }
  // A time limit or cancel while the body arrives is not an answer that failed to parse.
  try { return await response.json(); } catch (error) { throw error?.name === 'TimeoutError' || error?.name === 'AbortError' ? fetchFailure(error, HERMES) : new ProviderError('parse', HERMES); }
}

const auth = config => ({ Authorization: `Bearer ${config.key}` });
const runUrl = (config, runId, rest = '') => `${config.base}/v1/runs/${encodeURIComponent(runId)}${rest}`;

/** @returns {import('../types.d.ts').Runs} */
export function hermesProvider(config) {
  const runs = {
    name: DESCRIPTOR.name,
    provider: HERMES,
    vision: DESCRIPTOR.capabilities.vision,
    async start({ input, idempotencyKey, conversationKey }) {
      const data = await runsJson(fetch(`${config.base}/v1/runs`, { method: 'POST', headers: { ...auth(config), 'Content-Type': 'application/json', 'Idempotency-Key': idempotencyKey, 'x-hermes-session-key': conversationKey }, body: JSON.stringify({ input }) }));
      if (typeof data.run_id !== 'string' || !data.run_id) throw new ProviderError('parse', HERMES);
      return { runId: data.run_id, status: data.status ?? 'queued' };
    },
    async get(runId) {
      const data = await runsJson(fetch(runUrl(config, runId), { headers: auth(config) }), 503);
      // The runs server's own words about a failure stay here: only their kind goes on.
      if (data?.error == null || data.error === '') return data;
      const { error, ...rest } = data;
      return { ...rest, ...failureFields(new ProviderError(kindFromText(typeof error === 'string' ? error : JSON.stringify(error)), HERMES)) };
    },
    // The server stops the turn at its next safe point and settles it as `cancelled`.
    async cancel(runId) {
      const data = await runsJson(fetch(runUrl(config, runId, '/stop'), { method: 'POST', headers: auth(config) }));
      return { run_id: runId, status: typeof data?.status === 'string' ? data.status : 'stopping' };
    },
    events: (runId, lastEventId, res) => proxyRunsEvents(config, runId, lastEventId, res),
  };
  return runs;
}

export async function proxyRunsEvents(config, runId, lastEventId, res) {
  const headers = { ...auth(config), Accept: 'text/event-stream' };
  if (lastEventId) headers['Last-Event-ID'] = lastEventId;
  const controller = new AbortController();
  const disconnected = () => { if (!res.writableEnded) controller.abort(); };
  res.once('close', disconnected);
  try {
    const upstream = await fetch(runUrl(config, runId, '/events'), { headers, signal: controller.signal });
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

/** `GET /v1/models` with the key: the server is up and takes the key, and no run is started. */
export async function probeRunsServer(config, { timeoutMs = PROBE_TIMEOUT } = {}) {
  await runsJson(fetch(`${config.base}/v1/models`, { headers: auth(config), redirect: 'error', signal: AbortSignal.timeout(timeoutMs) }));
  return { ok: true, provider: HERMES };
}

/** @returns {import('../types.d.ts').AgentProvider} */
export function hermesAgentProvider(config) {
  const runs = hermesProvider(config);
  return {
    descriptor: DESCRIPTOR,
    // One call, one run of its own: a fresh session key, so no earlier turn is in it.
    async complete({ prompt, signal }) {
      const key = `bragi-call-${randomUUID()}`;
      return { text: await runToEnd(runs, { input: prompt, idempotencyKey: key, conversationKey: key }, { signal }) };
    },
    probe: () => probeRunsServer(config),
  };
}
