// The Anthropic Messages API with the writer's own key (the environment, or the one the SecretStore keeps).
import { ProviderError, fetchFailure, httpFailure } from '../errors.mjs';
import { descriptorFor } from '../descriptors.mjs';
import { unfence } from '../../unfence.mjs';

const ANTHROPIC = 'anthropic';
const DESCRIPTOR = descriptorFor(ANTHROPIC);
export const ANTHROPIC_DEFAULT_MODEL = DESCRIPTOR.defaultModel;
export const ANTHROPIC_BASE_URL = DESCRIPTOR.baseUrl;
const VERSION = '2023-06-01';
const PROBE_TIMEOUT = 15_000;

const base = url => url.replace(/\/$/, '');
const headers = apiKey => ({ 'x-api-key': apiKey, 'anthropic-version': VERSION, 'content-type': 'application/json' });
// The time limit and a cancel in one signal: a fetch that stops says which by its error's name.
const limited = (timeoutMs, signal) => (signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs));

/** A body read to its end; a time limit or cancel while it arrives is told apart from an answer that is not JSON. */
async function bodyJson(response) {
  try { return await response.json(); } catch (error) { throw error?.name === 'TimeoutError' || error?.name === 'AbortError' ? fetchFailure(error, ANTHROPIC) : new ProviderError('parse', ANTHROPIC); }
}

function streamErrorKind(type) {
  if (type === 'overloaded_error' || type === 'rate_limit_error') return 'rate_limit';
  if (type === 'authentication_error' || type === 'permission_error') return 'auth';
  return 'unknown';
}

function abortedStreamError(signal) {
  return signal?.reason?.name === 'TimeoutError'
    ? new ProviderError('timeout', ANTHROPIC)
    : new ProviderError('cancelled', ANTHROPIC);
}

/**
 * Reads an Anthropic Messages API SSE stream incrementally, forwarding text deltas via `onChunk`
 * and enforcing the same refusal / truncation / parse / abort error mapping as non-streaming responses.
 */
async function readAnthropicStream(response, { signal, onChunk }) {
  if (!response.body) throw new ProviderError('parse', ANTHROPIC);
  const decoder = new TextDecoder('utf-8');
  let buffer = '';
  let text = '';
  let stopReason = null;
  let stopped = false;

  const handleBlock = block => {
    const lines = block.split(/\r?\n/);
    let eventName = '';
    const dataLines = [];
    for (const line of lines) {
      if (!line || line.startsWith(':')) continue;
      if (line.startsWith('event:')) eventName = line.slice(6).trim();
      else if (line.startsWith('data:')) dataLines.push(line.startsWith('data: ') ? line.slice(6) : line.slice(5));
    }
    if (!dataLines.length) return;
    const rawData = dataLines.join('\n').trim();
    if (rawData === '[DONE]') return;
    let payload;
    try { payload = JSON.parse(rawData); }
    catch { throw new ProviderError('parse', ANTHROPIC); }
    const type = payload?.type || eventName;
    if (type === 'error') throw new ProviderError(streamErrorKind(payload?.error?.type), ANTHROPIC);
    if (type === 'message_start') {
      if (payload?.message?.stop_reason) stopReason = payload.message.stop_reason;
      return;
    }
    if (type === 'content_block_start') {
      const initial = payload?.content_block?.type === 'text' && typeof payload.content_block.text === 'string' ? payload.content_block.text : '';
      if (initial) { text += initial; onChunk?.(initial); }
      return;
    }
    if (type === 'content_block_delta') {
      const delta = payload?.delta?.type === 'text_delta' && typeof payload.delta.text === 'string' ? payload.delta.text : '';
      if (delta) { text += delta; onChunk?.(delta); }
      return;
    }
    if (type === 'message_delta') {
      if (payload?.delta?.stop_reason) stopReason = payload.delta.stop_reason;
      return;
    }
    if (type === 'message_stop') stopped = true;
  };

  try {
    for await (const chunk of response.body) {
      if (signal?.aborted) throw abortedStreamError(signal);
      buffer += typeof chunk === 'string' ? chunk : decoder.decode(chunk, { stream: true });
      const parts = buffer.split(/\r?\n\r?\n/);
      buffer = parts.pop() ?? '';
      for (const block of parts) {
        if (block.trim()) handleBlock(block);
        if (stopped) break;
      }
      if (stopped) break;
    }
    if (!stopped) {
      buffer += decoder.decode();
      if (buffer.trim()) handleBlock(buffer);
    }
  } catch (error) {
    response.body?.cancel?.().catch?.(() => {});
    if (error instanceof ProviderError) throw error;
    if (error?.name === 'TimeoutError' || error?.name === 'AbortError') throw fetchFailure(error, ANTHROPIC);
    if (signal?.aborted) throw abortedStreamError(signal);
    throw new ProviderError('network', ANTHROPIC);
  }
  if (signal?.aborted) throw abortedStreamError(signal);
  if (stopReason === 'refusal') throw new ProviderError('refused', ANTHROPIC);
  if (stopReason === 'max_tokens') throw new ProviderError('truncated', ANTHROPIC);
  if (!stopped) throw new ProviderError('network', ANTHROPIC);
  if (!text) throw new ProviderError('parse', ANTHROPIC);
  return unfence(text);
}

/** `complete(prompt, { images, signal, onChunk, stream }) -> Promise<string>` */
export function anthropicComplete({ apiKey, model = ANTHROPIC_DEFAULT_MODEL, baseUrl = ANTHROPIC_BASE_URL, maxTokens = 4096, timeoutMs = 300_000, fetchImpl = fetch }) {
  const complete = async (prompt, { images = [], signal, onChunk, stream } = {}) => {
    // Pictures go before the text that asks about them.
    const content = images.length ? [...images.map(image => ({ type: 'image', source: { type: 'base64', media_type: image.mediaType, data: image.data } })), { type: 'text', text: prompt }] : prompt;
    const wantStream = stream === true || typeof onChunk === 'function';
    const requestSignal = limited(timeoutMs, signal);
    let response;
    try {
      response = await fetchImpl(`${base(baseUrl)}/v1/messages`, {
        method: 'POST',
        headers: headers(apiKey),
        // A redirect would carry the key to another host (BRAGI_ANTHROPIC_BASE_URL may point anywhere): refuse it.
        redirect: 'error',
        body: JSON.stringify({ model, max_tokens: maxTokens, system: 'Return only the JSON the user asks for.', messages: [{ role: 'user', content }], ...(wantStream ? { stream: true } : {}) }),
        signal: requestSignal,
      });
    } catch (error) { throw fetchFailure(error, ANTHROPIC); }
    if (!response.ok) throw httpFailure(response, ANTHROPIC);
    const contentType = response.headers?.get?.('content-type') ?? '';
    if (/\btext\/event-stream\b/i.test(contentType)) {
      return readAnthropicStream(response, { signal: requestSignal, onChunk });
    }
    const data = await bodyJson(response);
    if (data?.stop_reason === 'refusal') throw new ProviderError('refused', ANTHROPIC);
    if (data?.stop_reason === 'max_tokens') throw new ProviderError('truncated', ANTHROPIC);
    const text = Array.isArray(data?.content) ? data.content.filter(part => part?.type === 'text').map(part => part.text).join('') : '';
    if (!text) throw new ProviderError('parse', ANTHROPIC);
    if (typeof onChunk === 'function') onChunk(text);
    return unfence(text);
  };
  complete.provider = ANTHROPIC;
  return complete;
}

/** `GET /v1/models`: the key is accepted and the API reachable, with no tokens spent. */
export async function probeAnthropic({ apiKey, baseUrl = ANTHROPIC_BASE_URL, timeoutMs = PROBE_TIMEOUT, fetchImpl = fetch }) {
  let response;
  try { response = await fetchImpl(`${base(baseUrl)}/v1/models`, { headers: headers(apiKey), redirect: 'error', signal: AbortSignal.timeout(timeoutMs) }); }
  catch (error) { throw fetchFailure(error, ANTHROPIC); }
  if (!response.ok) throw httpFailure(response, ANTHROPIC);
  await bodyJson(response);
  return { ok: true, provider: ANTHROPIC };
}

/** @returns {import('../types.d.ts').AgentProvider} */
export function anthropicProvider({ apiKey, model, baseUrl, fetchImpl }) {
  const complete = anthropicComplete({ apiKey, model, baseUrl, fetchImpl });
  return {
    descriptor: DESCRIPTOR,
    complete: async ({ prompt, images, signal, onChunk }) => ({ text: await complete(prompt, { images, signal, onChunk }) }),
    probe: () => probeAnthropic({ apiKey, baseUrl, fetchImpl }),
  };
}
