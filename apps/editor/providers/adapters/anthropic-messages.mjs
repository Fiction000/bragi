// The Anthropic Messages API with the writer's own key (the environment, or the macOS Keychain).
import { execFileSync } from 'node:child_process';
import { ProviderError, fetchFailure, httpFailure } from '../errors.mjs';
import { descriptorFor } from '../descriptors.mjs';
import { unfence } from '../../unfence.mjs';

const ANTHROPIC = 'anthropic';
const DESCRIPTOR = descriptorFor(ANTHROPIC);
export const ANTHROPIC_DEFAULT_MODEL = DESCRIPTOR.defaultModel;
export const ANTHROPIC_BASE_URL = DESCRIPTOR.baseUrl;
export const KEYCHAIN_SERVICE = DESCRIPTOR.key.keychainService;
export const KEYCHAIN_ACCOUNT = DESCRIPTOR.key.keychainAccount;
const VERSION = '2023-06-01';
const PROBE_TIMEOUT = 15_000;

/** The key from the macOS login Keychain (`security add-generic-password -s bragi -a anthropic-api-key -w`), or null. */
export function keychainAnthropicKey({ platform = process.platform, exec = execFileSync } = {}) {
  if (platform !== 'darwin') return null;
  try { return String(exec('security', ['find-generic-password', '-s', KEYCHAIN_SERVICE, '-a', KEYCHAIN_ACCOUNT, '-w'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000 })).trim() || null; }
  catch { return null; }
}

const base = url => url.replace(/\/$/, '');
const headers = apiKey => ({ 'x-api-key': apiKey, 'anthropic-version': VERSION, 'content-type': 'application/json' });
// The time limit and a cancel in one signal: a fetch that stops says which by its error's name.
const limited = (timeoutMs, signal) => (signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs));

/** A body read to its end; a time limit or cancel while it arrives is told apart from an answer that is not JSON. */
async function bodyJson(response) {
  try { return await response.json(); } catch (error) { throw error?.name === 'TimeoutError' || error?.name === 'AbortError' ? fetchFailure(error, ANTHROPIC) : new ProviderError('parse', ANTHROPIC); }
}

/** `complete(prompt, { images, signal }) -> Promise<string>` */
export function anthropicComplete({ apiKey, model = ANTHROPIC_DEFAULT_MODEL, baseUrl = ANTHROPIC_BASE_URL, maxTokens = 4096, timeoutMs = 300_000, fetchImpl = fetch }) {
  const complete = async (prompt, { images = [], signal } = {}) => {
    // Pictures go before the text that asks about them.
    const content = images.length ? [...images.map(image => ({ type: 'image', source: { type: 'base64', media_type: image.mediaType, data: image.data } })), { type: 'text', text: prompt }] : prompt;
    let response;
    try {
      response = await fetchImpl(`${base(baseUrl)}/v1/messages`, {
        method: 'POST',
        headers: headers(apiKey),
        // A redirect would carry the key to another host (BRAGI_ANTHROPIC_BASE_URL may point anywhere): refuse it.
        redirect: 'error',
        body: JSON.stringify({ model, max_tokens: maxTokens, system: 'Return only the JSON the user asks for.', messages: [{ role: 'user', content }] }),
        signal: limited(timeoutMs, signal),
      });
    } catch (error) { throw fetchFailure(error, ANTHROPIC); }
    if (!response.ok) throw httpFailure(response, ANTHROPIC);
    const data = await bodyJson(response);
    if (data?.stop_reason === 'refusal') throw new ProviderError('refused', ANTHROPIC);
    if (data?.stop_reason === 'max_tokens') throw new ProviderError('truncated', ANTHROPIC);
    const text = Array.isArray(data?.content) ? data.content.filter(part => part?.type === 'text').map(part => part.text).join('') : '';
    if (!text) throw new ProviderError('parse', ANTHROPIC);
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
    complete: async ({ prompt, images, signal }) => ({ text: await complete(prompt, { images, signal }) }),
    probe: () => probeAnthropic({ apiKey, baseUrl, fetchImpl }),
  };
}
