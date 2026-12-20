// Why an agent call failed, sorted at each provider's own boundary into one of a few kinds.
// A ProviderError's message is Bragi's own `<provider>: <kind>`. What an outside process or server said (stderr, stdout,
// a response body) may be read to pick the kind, and is then dropped: it never reaches a file, a response or the screen.
export const ERROR_KINDS = Object.freeze(['invalid_model', 'not_installed', 'not_logged_in', 'auth', 'rate_limit', 'network', 'timeout', 'cancelled', 'refused', 'truncated', 'parse', 'unsupported', 'unknown']);
export const PROVIDER_IDS = Object.freeze(['claude-cli', 'codex-cli', 'anthropic', 'hermes-runs']);

const KINDS = new Set(ERROR_KINDS);
export const isErrorKind = value => typeof value === 'string' && KINDS.has(value);

// The status Bragi answers with when a call fails before there is a run to poll.
const HTTP_STATUS = { auth: 502, rate_limit: 503, network: 503, timeout: 504 };

export class ProviderError extends Error {
  /** @param {string} kind one of ERROR_KINDS (anything else is `unknown`) @param {string} [provider] one of PROVIDER_IDS */
  constructor(kind, provider, { retryAfterMs, status } = {}) {
    const known = isErrorKind(kind) ? kind : 'unknown';
    super(provider ? `${provider}: ${known}` : known);
    this.name = 'ProviderError';
    this.kind = known;
    if (provider) this.provider = provider;
    if (Number.isFinite(retryAfterMs) && retryAfterMs >= 0) this.retryAfterMs = Math.round(retryAfterMs);
    this.status = status ?? HTTP_STATUS[known] ?? 502;
  }
}

/** Anything thrown, as a ProviderError. What Bragi could not sort is `unknown`, and its text is not kept. */
export const asProviderError = (error, provider) => (error instanceof ProviderError ? error : new ProviderError('unknown', provider));

/** The fields a failure leaves in a run, an API answer or a saved file: the fixed message, the kind, who, and when to retry. */
export function failureFields(error, provider) {
  const e = asProviderError(error, provider);
  return { error: e.message, errorCode: e.kind, ...(e.provider ? { provider: e.provider } : {}), ...(e.retryAfterMs !== undefined ? { retryAfterMs: e.retryAfterMs } : {}) };
}

/** The same fields read back from a run, a saved file or an older version's record. Only known values pass; free text never does. */
export function failureFrom(record, fallback = 'unknown') {
  const errorCode = isErrorKind(record?.errorCode) ? record.errorCode : fallback;
  const provider = PROVIDER_IDS.includes(record?.provider) ? record.provider : null;
  const retry = record?.retryAfterMs;
  return { errorCode, ...(provider ? { provider } : {}), ...(Number.isFinite(retry) && retry >= 0 ? { retryAfterMs: retry } : {}) };
}

/** `Retry-After` as milliseconds: delta-seconds or an HTTP date. Missing or unreadable is undefined. */
export function retryAfterMs(header, now = Date.now()) {
  if (typeof header !== 'string' || !header.trim()) return undefined;
  if (/^\d+$/.test(header.trim())) return Number(header.trim()) * 1000;
  const at = Date.parse(header);
  return Number.isNaN(at) ? undefined : Math.max(0, at - now);
}

/** A fetch that threw: the time limit, a cancel, or the server could not be reached. */
export function fetchFailure(error, provider) {
  if (error?.name === 'TimeoutError') return new ProviderError('timeout', provider);
  if (error?.name === 'AbortError') return new ProviderError('cancelled', provider);
  return new ProviderError('network', provider);
}

/** A response that is not ok, sorted by its status alone. The body is discarded unread. */
export function httpFailure(response, provider) {
  response.body?.cancel?.().catch?.(() => {});
  const status = response.status;
  if (status === 401 || status === 403) return new ProviderError('auth', provider);
  if (status === 429 || status === 529) return new ProviderError('rate_limit', provider, { retryAfterMs: retryAfterMs(response.headers?.get?.('retry-after') ?? undefined) });
  return new ProviderError('unknown', provider, { status: status >= 500 ? 503 : 502 });
}

const LOGGED_OUT = /\b(?:Not logged in|Invalid API key)\b.*\/login/i;
const LIMITED = /\b(?:429|529)\b|rate.?limit|overloaded|usage limit/i;
const UNREACHABLE = /fetch failed|ECONNREFUSED|ECONNRESET|ENOTFOUND|EHOSTUNREACH|ETIMEDOUT|EAI_AGAIN|socket hang up/i;

/** The kind an outside message points to (a CLI's output, a runs server's error). Only the kind is kept, never the text. */
export function kindFromText(text, fallback = 'unknown') {
  const said = String(text ?? '');
  if (LOGGED_OUT.test(said)) return 'not_logged_in';
  if (LIMITED.test(said)) return 'rate_limit';
  if (UNREACHABLE.test(said)) return 'network';
  return fallback;
}

/** What a failed run passes on to the API and the review file: its kind when it has one (or `cancelled`), else nothing. */
export function runFailure(run) {
  if (isErrorKind(run?.errorCode)) return failureFrom(run);
  return run?.status === 'cancelled' ? { errorCode: 'cancelled' } : {};
}
