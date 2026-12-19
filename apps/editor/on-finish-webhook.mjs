// Generic OSS onFinish webhook dispatcher (item 279).
// Fires an async, non-blocking POST with a short timeout after finished.json is written.
// Independent of the existing loopback-only / outbox-v2 webhook system so existing contracts stay untouched.
//
// Threat model: webhook URLs are configured by the local/self-hosted Bragi owner (config file or env vars),
// not by untrusted end users. Loopback, Tailscale, private LAN, and remote http/https hosts are allowed;
// non-http(s) schemes, embedded credentials (user:pass@), fragments, and HTTP redirects are rejected.
import { createHmac } from 'node:crypto';

export const ON_FINISH_EVENT = 'draft.finished';
export const ON_FINISH_PAYLOAD_VERSION = 1;
export const ON_FINISH_USER_AGENT = 'bragi-webhook/1';
export const DEFAULT_ON_FINISH_TIMEOUT_MS = 5000;
export const MIN_ON_FINISH_TIMEOUT_MS = 500;
export const MAX_ON_FINISH_TIMEOUT_MS = 30_000;

const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
const NON_LATIN1_RE = /[^\u0000-\u00ff]/;
const HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const SAFE_CODE_RE = /^[A-Za-z0-9_.-]{1,48}$/;

// Headers controlled by the dispatcher that custom config headers must never override.
const RESERVED_HEADERS = new Set([
  'host',
  'content-length',
  'transfer-encoding',
  'connection',
  'keep-alive',
  'te',
  'trailer',
  'upgrade',
  'expect',
  'content-type',
  'user-agent',
  'x-bragi-event',
  'x-bragi-signature-256',
]);

/** Clamps a webhook timeout value to [500, 30000] ms, defaulting to 5000 ms for missing or non-finite inputs. */
export function clampTimeoutMs(value) {
  if (value === undefined || value === null || value === '') return DEFAULT_ON_FINISH_TIMEOUT_MS;
  const num = typeof value === 'number' ? value : typeof value === 'string' && value.trim() !== '' ? Number(value) : NaN;
  if (!Number.isFinite(num)) return DEFAULT_ON_FINISH_TIMEOUT_MS;
  return Math.min(MAX_ON_FINISH_TIMEOUT_MS, Math.max(MIN_ON_FINISH_TIMEOUT_MS, Math.trunc(num)));
}

/**
 * Validates a generic onFinish webhook URL.
 * Allows http: and https: (including loopback, private LAN, Tailscale, and public hosts).
 * Rejects other schemes, invalid URLs, control characters, embedded credentials, and fragments.
 * Error messages never include the raw URL.
 */
export function validateOnFinishWebhookUrl(raw) {
  if (typeof raw !== 'string') throw new Error('onFinish webhook URL must be a string');
  const trimmed = raw.trim();
  if (!trimmed || CONTROL_CHAR_RE.test(trimmed)) {
    throw new Error('onFinish webhook URL is invalid');
  }
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('onFinish webhook URL is invalid');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('onFinish webhook URL must use http: or https:');
  }
  if (parsed.username !== '' || parsed.password !== '') {
    throw new Error('onFinish webhook URL must not contain credentials');
  }
  if (parsed.hash !== '' || trimmed.includes('#')) {
    throw new Error('onFinish webhook URL must not contain a fragment');
  }
  return parsed;
}

/** Redacts a webhook URL for logs to `protocol//host[redacted]`, stripping userinfo, path, query, and hash. */
export function redactWebhookUrl(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return '[invalid-url]';
  try {
    const parsed = new URL(raw.trim());
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '[invalid-url]';
    return `${parsed.protocol}//${parsed.host}[redacted]`;
  } catch {
    return '[invalid-url]';
  }
}

/** Sanitizes custom headers, dropping reserved protocol headers and rejecting invalid names or CR/LF values. */
export function sanitizeOnFinishHeaders(rawHeaders) {
  if (!rawHeaders || typeof rawHeaders !== 'object' || Array.isArray(rawHeaders)) return {};
  const out = {};
  for (const [name, value] of Object.entries(rawHeaders)) {
    if (typeof name !== 'string' || !HEADER_NAME_RE.test(name)) {
      throw new Error('onFinish webhook header name is invalid');
    }
    const lower = name.toLowerCase();
    if (RESERVED_HEADERS.has(lower) || lower.startsWith('proxy-')) continue;
    if (typeof value !== 'string' || CONTROL_CHAR_RE.test(value) || NON_LATIN1_RE.test(value)) {
      throw new Error(`onFinish webhook header "${name}" value is invalid`);
    }
    out[name] = value;
  }
  return out;
}

function cleanOptionalSecret(value, label, { latin1 = false } = {}) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') throw new Error(`onFinish webhook ${label} must be a string`);
  if (CONTROL_CHAR_RE.test(value) || (latin1 && NON_LATIN1_RE.test(value))) {
    throw new Error(`onFinish webhook ${label} contains invalid characters`);
  }
  return value.length > 0 ? value : null;
}

/**
 * Resolves the active onFinish webhook config from environment variables and config file settings.
 * Env vars override config file fields individually. Returns null when no URL is configured.
 * Throws a redacted Error if the configured URL or header values are invalid.
 */
export function resolveOnFinishWebhookConfig(env = process.env, fileConfig = null) {
  const envUrl = env?.BRAGI_ON_FINISH_WEBHOOK_URL;
  const fileUrl = fileConfig?.url;
  const rawUrl = (typeof envUrl === 'string' && envUrl.trim() !== '') ? envUrl
    : (typeof fileUrl === 'string' && fileUrl.trim() !== '') ? fileUrl
      : null;
  if (!rawUrl) return null;

  const parsedUrl = validateOnFinishWebhookUrl(rawUrl);

  const envSecret = env?.BRAGI_ON_FINISH_WEBHOOK_SECRET;
  const secret = (typeof envSecret === 'string' && envSecret !== '')
    ? cleanOptionalSecret(envSecret, 'secret')
    : cleanOptionalSecret(fileConfig?.secret, 'secret');

  const envAuth = env?.BRAGI_ON_FINISH_WEBHOOK_AUTHORIZATION;
  const authorization = (typeof envAuth === 'string' && envAuth !== '')
    ? cleanOptionalSecret(envAuth, 'authorization', { latin1: true })
    : cleanOptionalSecret(fileConfig?.authorization, 'authorization', { latin1: true });

  const envTimeout = env?.BRAGI_ON_FINISH_WEBHOOK_TIMEOUT_MS;
  const timeoutMs = (typeof envTimeout === 'string' && envTimeout.trim() !== '')
    ? clampTimeoutMs(envTimeout)
    : clampTimeoutMs(fileConfig?.timeoutMs);

  const headers = sanitizeOnFinishHeaders(fileConfig?.headers);
  // If explicit authorization is set, remove any case-variant duplicate from custom headers.
  if (authorization) {
    for (const key of Object.keys(headers)) {
      if (key.toLowerCase() === 'authorization') delete headers[key];
    }
  }

  return {
    url: parsedUrl.href,
    secret,
    authorization,
    timeoutMs,
    headers,
  };
}

/** Builds the exact v1 draft.finished payload with counts and metadata only (never draft body or secrets). */
export function buildOnFinishPayload({
  run,
  draftId,
  finishedAt,
  changedBlocks = 0,
  notes = 0,
  unchanged = 0,
  judgmentCount = 0,
  editorUrl = null,
}) {
  const toCount = n => (typeof n === 'number' && Number.isFinite(n) && n >= 0 ? Math.trunc(n) : 0);
  return {
    event: ON_FINISH_EVENT,
    version: ON_FINISH_PAYLOAD_VERSION,
    run: String(run ?? ''),
    draftId: String(draftId ?? ''),
    finishedAt: typeof finishedAt === 'string' ? finishedAt : new Date().toISOString(),
    changedBlocks: toCount(changedBlocks),
    notes: toCount(notes),
    unchanged: toCount(unchanged),
    judgmentCount: toCount(judgmentCount),
    editorUrl: typeof editorUrl === 'string' && editorUrl.length > 0 ? editorUrl : null,
  };
}

/** Computes lowercase hex HMAC-SHA256 signature header value over the exact raw JSON body string. */
export function signOnFinishPayload(secret, rawJsonBody) {
  const hex = createHmac('sha256', secret).update(rawJsonBody, 'utf8').digest('hex');
  return `sha256=${hex}`;
}

/** Extracts a safe, non-URL-bearing error code from a fetch/runtime error. */
export function safeErrorCode(error) {
  const causeCode = error?.cause?.code;
  if (typeof causeCode === 'string' && SAFE_CODE_RE.test(causeCode)) return causeCode;
  const code = error?.code;
  if (typeof code === 'string' && SAFE_CODE_RE.test(code)) return code;
  const name = error?.name;
  if (typeof name === 'string' && SAFE_CODE_RE.test(name)) return name;
  return 'FETCH_ERROR';
}

function defaultLog(line) {
  console.warn(line);
}

/**
 * Dispatches one draft.finished webhook POST with timeout, redirect: 'manual', safe body cancellation,
 * optional HMAC-SHA256 signing, and redacted structured logging. Never throws or rejects.
 */
export async function dispatchOnFinishWebhook({
  config,
  payload,
  fetchImpl = fetch,
  logger = defaultLog,
}) {
  const startedAt = Date.now();
  const safeUrl = redactWebhookUrl(config?.url);
  const emit = entry => {
    try {
      logger(`[onFinish-webhook] ${JSON.stringify({ event: ON_FINISH_EVENT, url: safeUrl, durationMs: Math.max(0, Date.now() - startedAt), run: payload?.run ?? null, draftId: payload?.draftId ?? null, ...entry })}`);
    } catch {
      // Logging errors must never break background dispatch.
    }
  };

  let parsedUrl;
  try {
    parsedUrl = validateOnFinishWebhookUrl(config?.url);
  } catch {
    emit({ outcome: 'error', status: null, errorCode: 'INVALID_URL' });
    return { ok: false, outcome: 'error', status: null };
  }

  let rawBody;
  let headers;
  let timeoutMs;
  try {
    rawBody = JSON.stringify(payload);
    const customHeaders = sanitizeOnFinishHeaders(config?.headers);
    headers = {
      ...customHeaders,
      'Content-Type': 'application/json; charset=utf-8',
      'X-Bragi-Event': ON_FINISH_EVENT,
      'User-Agent': ON_FINISH_USER_AGENT,
    };
    if (config?.authorization) {
      for (const key of Object.keys(headers)) {
        if (key.toLowerCase() === 'authorization') delete headers[key];
      }
      headers['Authorization'] = config.authorization;
    }
    if (config?.secret) {
      headers['X-Bragi-Signature-256'] = signOnFinishPayload(config.secret, rawBody);
    }
    timeoutMs = clampTimeoutMs(config?.timeoutMs);
  } catch (error) {
    emit({ outcome: 'error', status: null, errorCode: safeErrorCode(error) });
    return { ok: false, outcome: 'error', status: null };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort(new DOMException('webhook timeout', 'TimeoutError'));
  }, timeoutMs);
  timer.unref?.();

  try {
    const response = await fetchImpl(parsedUrl.href, {
      method: 'POST',
      headers,
      body: rawBody,
      redirect: 'manual',
      signal: controller.signal,
    });
    await response.body?.cancel().catch(() => {});

    if (response.status >= 300 && response.status < 400) {
      emit({ outcome: 'redirect', status: response.status, errorCode: null });
      return { ok: false, outcome: 'redirect', status: response.status };
    }
    if (response.status < 200 || response.status >= 300) {
      emit({ outcome: 'http_error', status: response.status, errorCode: null });
      return { ok: false, outcome: 'http_error', status: response.status };
    }
    return { ok: true, outcome: 'ok', status: response.status };
  } catch (error) {
    const isTimeout = controller.signal.aborted || error?.name === 'TimeoutError' || error?.name === 'AbortError';
    const outcome = isTimeout ? 'timeout' : 'error';
    const errorCode = isTimeout ? 'TimeoutError' : safeErrorCode(error);
    emit({ outcome, status: null, errorCode });
    return { ok: false, outcome, status: null };
  } finally {
    clearTimeout(timer);
  }
}
