// The runs layer every feature calls: start / get / cancel (/ events where the provider streams).
//   start({ input, images?, idempotencyKey, conversationKey }) -> { runId, status }
//   get(runId) -> { status, output?, errorCode? }   status: queued | running | completed | failed | cancelled | interrupted
//   cancel(runId)                                  stops the run: its CLI process tree ends, its HTTP request is aborted
//   vision                                         true when `images` ([{ mediaType, data }], base64) reach the model
// The runs server is this shape already (adapters/hermes-runs.mjs). Every other provider is a `complete` function made
// into runs here. What a run answers is checked by each feature's own parser, outside this layer (I8).
import { randomUUID } from 'node:crypto';
import { PROVIDER_IDS, ProviderError, failureFields, isErrorKind } from './errors.mjs';

const fail = (message, status) => Object.assign(new Error(message), { status });
const RUN_TTL = 30 * 60 * 1000;
const MAX_RUNS = 500;
const MAX_TURNS = 8;
const MAX_TRANSCRIPT = 60_000;
const DONE = ['completed', 'succeeded'];
const OVER = ['failed', 'cancelled', 'interrupted', 'discarded'];

/**
 * Runs a `complete(prompt, { images, signal }) -> Promise<string>` function as background runs with the same shape as the
 * runs server. `vision` says whether `complete` passes images to the model; images belong to the turn they came with and
 * are not replayed. A conversation (same conversationKey) is replayed into the prompt, since these agents keep no state
 * between calls. Runs live in this process only: after a restart get() answers `interrupted`, which the review offers to retry.
 * @returns {import('./types.d.ts').Runs}
 */
export function oneShotProvider(name, complete, { now = () => Date.now(), vision = false, provider = complete.provider, streaming = false } = {}) {
  const runs = new Map(), byKey = new Map(), conversations = new Map();
  const prune = () => {
    const cutoff = now() - RUN_TTL;
    for (const [id, run] of runs) if (run.at < cutoff && run.status !== 'running') { runs.delete(id); byKey.delete(run.key); }
    for (const [key, turns] of conversations) if (turns.at < cutoff) conversations.delete(key);
  };
  const state = (runId, run) => ({ run_id: runId, status: run.status, ...(run.status === 'completed' ? { output: run.output } : {}), ...run.failure });
  const emit = (run, event) => {
    for (const listener of [...run.listeners]) {
      try { listener(event); } catch { /* a listener error never disrupts the run */ }
    }
  };
  return {
    name,
    provider,
    vision,
    streaming: Boolean(streaming),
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
      const controller = new AbortController();
      const run = { key: idempotencyKey, status: 'running', output: null, partial: '', at: now(), controller, listeners: new Set() };
      runs.set(runId, run); byKey.set(idempotencyKey, runId);
      const onChunk = streaming ? delta => {
        if (run.status !== 'running' || typeof delta !== 'string' || !delta) return;
        run.partial += delta;
        emit(run, { type: 'chunk', delta, text: run.partial });
      } : undefined;
      Promise.resolve().then(() => complete(prompt, { ...(vision && images.length ? { images } : {}), ...(onChunk ? { onChunk } : {}), signal: controller.signal })).then(output => {
        // A cancelled run stays cancelled, and its late answer joins no conversation.
        if (run.status !== 'running') return;
        run.status = 'completed'; run.output = String(output ?? '');
        history.push({ input, output: run.output }); history.at = now();
        if (history.length > MAX_TURNS) history.splice(0, history.length - MAX_TURNS);
        conversations.set(conversationKey, history);
        emit(run, { type: 'done', state: state(runId, run) });
        run.listeners.clear();
      }, error => {
        if (run.status !== 'running') return;
        run.status = 'failed'; run.failure = failureFields(error, provider);
        emit(run, { type: 'done', state: state(runId, run) });
        run.listeners.clear();
      });
      return { runId, status: 'running' };
    },
    async get(runId) {
      const run = runs.get(runId);
      return run ? state(runId, run) : { run_id: runId, status: 'interrupted' };
    },
    async cancel(runId) {
      const run = runs.get(runId);
      if (!run) return { run_id: runId, status: 'interrupted' };
      if (run.status === 'running') {
        run.status = 'cancelled';
        run.failure = failureFields(new ProviderError('cancelled', provider), provider);
        run.controller.abort();
        emit(run, { type: 'done', state: state(runId, run) });
        run.listeners.clear();
      }
      return state(runId, run);
    },
    ...(streaming ? {
      subscribe(runId, listener) {
        const run = runs.get(runId);
        if (!run) {
          listener({ type: 'done', state: { run_id: runId, status: 'interrupted' } });
          return () => {};
        }
        if (run.status !== 'running') {
          listener({ type: 'done', state: state(runId, run) });
          return () => {};
        }
        run.listeners.add(listener);
        if (run.partial) listener({ type: 'chunk', delta: run.partial, text: run.partial });
        return () => { run.listeners.delete(listener); };
      },
    } : {}),
  };
}

/** A run's failure, as the ProviderError it was saved from. Free text never comes back: only a known kind and provider. */
export function runError(run, fallbackProvider) {
  const kind = isErrorKind(run?.errorCode) ? run.errorCode : run?.status === 'cancelled' ? 'cancelled' : 'unknown';
  const provider = PROVIDER_IDS.includes(run?.provider) ? run.provider : fallbackProvider;
  return new ProviderError(kind, provider, { retryAfterMs: run?.retryAfterMs });
}

const pause = (ms, signal) => new Promise(resolve => {
  if (signal?.aborted) return resolve();
  const timer = setTimeout(done, ms);
  function done() { clearTimeout(timer); signal?.removeEventListener('abort', done); resolve(); }
  signal?.addEventListener('abort', done, { once: true });
});

/**
 * One run, started and polled to its end: its output, or a ProviderError. Past `timeoutMs`, or once `signal` aborts, the
 * run is cancelled too, so nothing keeps working for an answer no one will read.
 */
export async function runToEnd(runs, request, { signal, timeoutMs = 310_000, now = () => Date.now() } = {}) {
  // Already given up on: start nothing.
  if (signal?.aborted) throw new ProviderError('cancelled', runs.provider);
  const { runId } = await runs.start(request);
  const deadline = now() + timeoutMs;
  const stop = async kind => { await runs.cancel(runId).catch(() => {}); throw new ProviderError(kind, runs.provider); };
  for (let wait = 20; ; wait = Math.min(wait * 2, 1000)) {
    if (signal?.aborted) return stop('cancelled');
    const run = await runs.get(runId);
    if (DONE.includes(run.status)) return String(run.output ?? '');
    if (OVER.includes(run.status)) throw runError(run, runs.provider);
    if (now() > deadline) return stop('timeout');
    await pause(wait, signal);
  }
}

/** A runs provider as it is; a bare `complete` function (a test's fake model, an eval's agent) made into one. */
export const asRuns = (agent, name = 'agent') => (typeof agent === 'function' ? oneShotProvider(name, agent) : agent);
