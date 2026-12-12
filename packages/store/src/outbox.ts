// The webhook outbox v2: events for other programs (Orca, a local agent) as rows of state.webhook_outbox, written
// in the same transaction as whatever caused them and delivered later with retries. The database never holds a URL or a
// secret, only the names they are kept under (url_secret_ref, signing_secret_ref); the caller resolves those at send time.
import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { BragiToolError } from './errors.ts';
import { transaction } from './migrate.ts';
import { generateUlid } from './model.ts';
import type { Store } from './open.ts';

export const WEBHOOK_EVENTS = [
  'review.requested', 'doc.finalized', 'proposal.rejected', 'proposal.accepted', 'comment.added',
  'copy.submitted', 'copy.review_requested',
] as const;
export type WebhookEvent = typeof WEBHOOK_EVENTS[number];
export type WebhookActor = 'author' | 'bragi' | 'agent';
export type OutboxStatus = 'pending' | 'sending' | 'sent' | 'retry' | 'dead';

/** What a receiver gets, byte for byte the same on every attempt. */
export interface WebhookEnvelope {
  schema_version: 2;
  event: WebhookEvent;
  event_id: string;
  occurred_at: string;
  doc_id: string;
  /** A name, never a path: the receiver must not learn where the author keeps their files. */
  workspace: { id: string; name: string };
  doc?: { title?: string; slug?: string };
  actor: WebhookActor;
  mcp?: { http_url: string; server_name: string };
  data: Record<string, unknown>;
}

export type IdempotencyFor =
  | { event: 'review.requested'; doc_id: string; base_hash: string; request_id: string }
  | { event: 'doc.finalized'; doc_id: string; final_hash: string }
  | { event: 'proposal.accepted' | 'proposal.rejected'; proposal_id: string }
  | { event: 'comment.added'; doc_id: string; comment_id: string }
  | { event: 'copy.submitted'; change_set_id: string; attempt_no: number }
  | { event: 'copy.review_requested'; catalog_id: string; base_ref: string; request_id: string };

/** The one key per real-world happening, so a retried caller never queues it twice. */
export function webhookIdempotencyKey(input: IdempotencyFor): string {
  switch (input.event) {
    case 'review.requested': return `review:${input.doc_id}:${input.base_hash}:${input.request_id}`;
    case 'doc.finalized': return `finalized:${input.doc_id}:${input.final_hash}`;
    case 'proposal.accepted': return `proposal:${input.proposal_id}:accepted`;
    case 'proposal.rejected': return `proposal:${input.proposal_id}:rejected`;
    case 'comment.added': return `comment:${input.doc_id}:${input.comment_id}`;
    case 'copy.submitted': return `copy:${input.change_set_id}:submitted:${input.attempt_no}`;
    case 'copy.review_requested': return `copyreview:${input.catalog_id}:${input.base_ref}:${input.request_id}`;
  }
}

const invalid = (path: string, message: string) => new BragiToolError('SCHEMA_INVALID', `${path}: ${message}`, { issues: [{ path, message }] });

// ---- URL safety and signatures ------------------------------------------------------------------------------------------

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]']);

/**
 * A URL Bragi may send to: loopback over http or https, or https to a host the caller listed by name. Everything else,
 * and any URL with credentials or a fragment, is refused. The message never repeats the URL.
 */
export function validateOutboxUrl(value: string, { allowedHttpsHosts = [] }: { allowedHttpsHosts?: readonly string[] } = {}): URL {
  let url: URL;
  try { url = new URL(value); } catch { throw new Error('webhook URL refused: not a URL'); }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('webhook URL refused: only http and https');
  if (url.username || url.password) throw new Error('webhook URL refused: it carries credentials');
  if (url.hash) throw new Error('webhook URL refused: it has a fragment');
  const host = url.hostname.toLowerCase();
  if (LOOPBACK.has(host)) return url;
  if (url.protocol !== 'https:') throw new Error('webhook URL refused: a host other than this computer needs https');
  if (!allowedHttpsHosts.some(h => h.toLowerCase() === host)) throw new Error('webhook URL refused: the host is not in the allowed list');
  return url;
}

const hmacHex = (secret: string, timestampSec: number, rawBody: string | Uint8Array) =>
  createHmac('sha256', secret).update(`${timestampSec}.`).update(rawBody).digest('hex');

/** X-Bragi-Signature-256: `sha256=` + HMAC-SHA256(secret, `${timestamp}.${body}`) in hex. */
export const signBragiWebhook = (secret: string, timestampSec: number, rawBody: string | Uint8Array) => `sha256=${hmacHex(secret, timestampSec, rawBody)}`;

export interface VerifyWebhookInput { secret: string; timestampSec: number | string; rawBody: string | Uint8Array; signature: string; nowSec?: number; maxSkewSec?: number }

/** Constant-time check of an X-Bragi-Signature-256 within ±maxSkewSec (300) of now. */
export function verifyBragiWebhookSignature({ secret, timestampSec, rawBody, signature, nowSec = Math.floor(Date.now() / 1000), maxSkewSec = 300 }: VerifyWebhookInput): boolean {
  const ts = typeof timestampSec === 'string' ? (/^\d{1,12}$/.test(timestampSec) ? Number(timestampSec) : NaN) : timestampSec;
  if (!Number.isSafeInteger(ts) || Math.abs(nowSec - ts) > maxSkewSec) return false;
  const m = /^sha256=([0-9a-f]{64})$/.exec(signature);
  if (!m) return false;
  return timingSafeEqual(Buffer.from(m[1], 'hex'), Buffer.from(hmacHex(secret, ts, rawBody), 'hex'));
}

// ---- endpoints ----------------------------------------------------------------------------------------------------------

export interface WebhookEndpoint { endpoint_id: string; name: string; url_secret_ref: string; signing_secret_ref: string | null; event_types: WebhookEvent[]; legacy_v1: boolean; enabled: boolean; created_at: string }
export interface UpsertEndpointInput { name: string; url_secret_ref: string; signing_secret_ref?: string | null; event_types: readonly WebhookEvent[]; legacy_v1?: boolean; enabled?: boolean }

/** A name a secret is kept under (`keychain:orca-webhook`), never the secret or a URL itself. */
const SECRET_REF = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

interface EndpointRow { endpoint_id: string; name: string; url_secret_ref: string; signing_secret_ref: string | null; event_types_json: string; legacy_v1: number; enabled: number; created_at: string }
const toEndpoint = (r: EndpointRow): WebhookEndpoint => ({
  endpoint_id: r.endpoint_id, name: r.name, url_secret_ref: r.url_secret_ref, signing_secret_ref: r.signing_secret_ref,
  event_types: JSON.parse(r.event_types_json), legacy_v1: r.legacy_v1 === 1, enabled: r.enabled === 1, created_at: r.created_at,
});

/** Creates the endpoint, or updates the one with this name. Only references to the URL and secret are stored. */
export function upsertWebhookEndpoint(store: Store, input: UpsertEndpointInput): WebhookEndpoint {
  if (!NAME.test(input.name)) throw invalid('name', 'letters, digits, ".", "_" and "-", up to 64');
  if (!SECRET_REF.test(input.url_secret_ref)) throw invalid('url_secret_ref', 'a secret reference name, not a URL');
  if (input.signing_secret_ref != null && !SECRET_REF.test(input.signing_secret_ref)) throw invalid('signing_secret_ref', 'a secret reference name, not a secret');
  const events = [...new Set(input.event_types)];
  if (events.length === 0 || events.some(e => !WEBHOOK_EVENTS.includes(e))) throw invalid('event_types', `one or more of ${WEBHOOK_EVENTS.join(', ')}`);
  const row = { url: input.url_secret_ref, sign: input.signing_secret_ref ?? null, events: JSON.stringify(events), legacy: input.legacy_v1 ? 1 : 0, enabled: input.enabled === false ? 0 : 1 };
  store.db.prepare(`INSERT INTO state.webhook_endpoints (endpoint_id, name, url_secret_ref, signing_secret_ref, event_types_json, legacy_v1, enabled, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (name) DO UPDATE SET url_secret_ref = excluded.url_secret_ref, signing_secret_ref = excluded.signing_secret_ref,
        event_types_json = excluded.event_types_json, legacy_v1 = excluded.legacy_v1, enabled = excluded.enabled`)
    .run(generateUlid('we_'), input.name, row.url, row.sign, row.events, row.legacy, row.enabled, new Date().toISOString());
  return toEndpoint(store.db.prepare('SELECT * FROM state.webhook_endpoints WHERE name = ?').get(input.name) as unknown as EndpointRow);
}

export const listWebhookEndpoints = (store: Store): WebhookEndpoint[] =>
  (store.db.prepare('SELECT * FROM state.webhook_endpoints ORDER BY created_at, name').all() as unknown as EndpointRow[]).map(toEndpoint);

export function setWebhookEndpointEnabled(store: Store, endpointId: string, enabled: boolean): void {
  const { changes } = store.db.prepare('UPDATE state.webhook_endpoints SET enabled = ? WHERE endpoint_id = ?').run(enabled ? 1 : 0, endpointId);
  if (changes === 0) throw new BragiToolError('NOT_FOUND', `No webhook endpoint ${endpointId}`);
}

// ---- enqueue ------------------------------------------------------------------------------------------------------------

export interface EnqueueInput extends Omit<WebhookEnvelope, 'schema_version' | 'event_id' | 'occurred_at'> {
  idempotency_key: string;
  occurred_at?: string;
  /** Queue for this endpoint only (a test event), instead of every endpoint that subscribes. */
  endpoint_id?: string;
}
export interface EnqueueResult { enqueued: Array<{ endpoint_id: string; event_id: string }>; skipped: string[] }

const MAX_PAYLOAD_BYTES = 256 * 1024;
const looksLikePath = (s: string) => /[/\\]/.test(s) || /^[A-Za-z]:/.test(s) || s === '.' || s === '..' || s.startsWith('~');

function checkEnvelope(input: EnqueueInput) {
  if (!WEBHOOK_EVENTS.includes(input.event)) throw invalid('event', `one of ${WEBHOOK_EVENTS.join(', ')}`);
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(input.workspace?.id ?? '')) throw invalid('workspace.id', 'an opaque id, not a path');
  const name = input.workspace?.name ?? '';
  if (name.length === 0 || name.length > 200 || looksLikePath(name) || /[\u0000-\u001f]/.test(name)) throw invalid('workspace.name', 'a display name without path separators');
  for (const key of ['title', 'slug'] as const) if (input.doc?.[key] !== undefined && looksLikePath(input.doc[key]!)) throw invalid(`doc.${key}`, 'must not be a path');
  if (!['author', 'bragi', 'agent'].includes(input.actor)) throw invalid('actor', 'author, bragi or agent');
  if (input.mcp) {
    try { if (!LOOPBACK.has(validateOutboxUrl(input.mcp.http_url).hostname)) throw new Error('not loopback'); } catch { throw invalid('mcp.http_url', 'a loopback URL'); }
  }
  if (input.idempotency_key.length === 0 || input.idempotency_key.length > 512) throw invalid('idempotency_key', '1 to 512 characters');
  if (input.occurred_at !== undefined && Number.isNaN(Date.parse(input.occurred_at))) throw invalid('occurred_at', 'an ISO date-time');
}

/**
 * Queues the event for every enabled endpoint that subscribes to it, in one transaction (nested inside the caller's
 * when there is one). An endpoint that already has this idempotency key is skipped, so a retried caller adds nothing.
 */
export function enqueueWebhookEvent(store: Store, input: EnqueueInput): EnqueueResult {
  checkEnvelope(input);
  const now = new Date().toISOString();
  // The row is dated and due at occurred_at, rewritten as UTC because the claim compares these columns as text.
  const at = input.occurred_at === undefined ? now : new Date(input.occurred_at).toISOString();
  const payloadOf = (event_id: string) => JSON.stringify({
    schema_version: 2, event: input.event, event_id, occurred_at: input.occurred_at ?? now, doc_id: input.doc_id,
    workspace: { id: input.workspace.id, name: input.workspace.name }, ...(input.doc && { doc: input.doc }), actor: input.actor,
    ...(input.mcp && { mcp: { http_url: input.mcp.http_url, server_name: input.mcp.server_name } }), data: input.data,
  } satisfies WebhookEnvelope);
  // Every payload differs only in its fixed-length event_id, so one measurement holds for all, even with no endpoint.
  if (Buffer.byteLength(payloadOf(randomUUID())) > MAX_PAYLOAD_BYTES) throw invalid('data', `the event is larger than ${MAX_PAYLOAD_BYTES} bytes`);
  const result: EnqueueResult = { enqueued: [], skipped: [] };
  const work = () => {
    const endpoints = listWebhookEndpoints(store)
      .filter(e => e.enabled && e.event_types.includes(input.event) && (input.endpoint_id === undefined || e.endpoint_id === input.endpoint_id));
    const insert = store.db.prepare(`INSERT INTO state.webhook_outbox (event_id, endpoint_id, event_type, doc_id, payload_json, idempotency_key, status, attempts, next_retry_at, created_at)
        VALUES (?, ?, ?, ?, ?, ?, 'pending', 0, ?, ?) ON CONFLICT (endpoint_id, idempotency_key) DO NOTHING`);
    for (const endpoint of endpoints) {
      const event_id = randomUUID();
      const { changes } = insert.run(event_id, endpoint.endpoint_id, input.event, input.doc_id, payloadOf(event_id), input.idempotency_key, at, at);
      if (changes === 0) result.skipped.push(endpoint.endpoint_id);
      else result.enqueued.push({ endpoint_id: endpoint.endpoint_id, event_id });
    }
  };
  if (store.db.isTransaction) work(); else transaction(store.db, work);
  return result;
}

// ---- delivery -----------------------------------------------------------------------------------------------------------

export interface OutboxRow {
  event_id: string; endpoint_id: string; event_type: WebhookEvent; doc_id: string | null; payload_json: string; idempotency_key: string; status: OutboxStatus;
  attempts: number; next_retry_at: string; last_status: number | null; last_error: string | null; created_at: string; sent_at: string | null;
}

export const OUTBOX_MAX_ATTEMPTS = 8;
/** Answers that will not change by sending again: the event is dead until a person replays it. */
const PERMANENT = new Set([400, 401, 403, 404, 409, 410, 413]);
const iso = (ms: number) => new Date(ms).toISOString();
/** A finite limit cut to 1–500; anything else (NaN, Infinity, a non-number) is the default, so SQLite never sees it. */
const clampLimit = (limit: unknown, fallback: number) => (typeof limit === 'number' && Number.isFinite(limit) ? Math.min(Math.max(Math.trunc(limit), 1), 500) : fallback);
const rows = (store: Store, sql: string, ...params: Array<string | number>) => store.db.prepare(sql).all(...params) as unknown as OutboxRow[];

/**
 * Takes up to `limit` due events and marks them sending, in one IMMEDIATE transaction so two workers never take the
 * same row. While a row is sending, next_retry_at holds when its lease runs out: a worker that died mid-send leaves it
 * there, and the next claim after `staleSendingMs` puts it back to retry (or dead, when it has used its attempts).
 * Each claim counts as an attempt, so an event that crashes its sender cannot loop forever.
 */
export function claimDueOutboxEvents(store: Store, { now = Date.now(), staleSendingMs = 300_000, limit = 20 }: { now?: number; staleSendingMs?: number; limit?: number } = {}): OutboxRow[] {
  let claimed: OutboxRow[] = [];
  const n = clampLimit(limit, 20);
  transaction(store.db, () => {
    store.db.prepare(`UPDATE state.webhook_outbox SET status = CASE WHEN attempts >= ? THEN 'dead' ELSE 'retry' END, last_error = 'sending was interrupted'
        WHERE status = 'sending' AND next_retry_at <= ?`).run(OUTBOX_MAX_ATTEMPTS, iso(now));
    claimed = rows(store, `UPDATE state.webhook_outbox SET status = 'sending', attempts = attempts + 1, next_retry_at = ?
        WHERE event_id IN (SELECT event_id FROM state.webhook_outbox WHERE status IN ('pending', 'retry') AND next_retry_at <= ? ORDER BY next_retry_at, created_at LIMIT ?)
        RETURNING *`, iso(now + staleSendingMs), iso(now), n);
  });
  return claimed.map(r => ({ ...r }));
}

export interface DeliverOptions {
  /** The URL or signing secret kept under a reference name; null when there is none. */
  resolveSecret(ref: string): string | null | undefined | Promise<string | null | undefined>;
  fetchImpl?: typeof fetch;
  allowedHttpsHosts?: readonly string[];
  now?: () => number;
  random?: () => number;
  limit?: number;
  staleSendingMs?: number;
  timeoutMs?: number;
}
export interface DeliveryOutcome { event_id: string; status: 'sent' | 'retry' | 'dead'; last_status: number | null }

/** min(60 s · 2^(attempts−1), 1 h), ±20 % jitter. */
export const backoffMs = (attempts: number, random: () => number) => Math.min(60_000 * 2 ** Math.max(0, attempts - 1), 3_600_000) * (0.8 + 0.4 * random());

/** Retry-After as delay-seconds or an HTTP date, capped at a day; null when absent or unreadable. */
function retryAfterMs(value: string | null, now: number): number | null {
  if (!value) return null;
  const ms = /^\d+$/.test(value.trim()) ? Number(value.trim()) * 1000 : Date.parse(value) - now;
  return Number.isFinite(ms) ? Math.min(Math.max(ms, 0), 86_400_000) : null;
}

/** last_error is for a person reading the outbox: at most 300 characters, never the URL, a token or a secret. */
function sanitizeError(message: string, secrets: Array<string | null | undefined>): string {
  let out = message;
  for (const s of secrets) if (s) out = out.split(s).join('[redacted]');
  out = out.replace(/\b[a-z][a-z0-9+.-]*:\/\/\S+/gi, '[url]').replace(/\bBearer\s+\S+/gi, 'Bearer [redacted]');
  return out.slice(0, 300);
}

/** What a failed fetch says, without its message: undici puts the URL in some of them. */
function networkError(error: unknown): string {
  const cause = (error as { cause?: { code?: unknown } })?.cause?.code;
  const name = (error as { name?: unknown })?.name;
  return `network error${typeof cause === 'string' && /^[A-Z0-9_]{1,40}$/.test(cause) ? ` ${cause}` : ''}${name === 'TimeoutError' || name === 'AbortError' ? ' (timeout)' : ''}`;
}

/**
 * Claims due events and sends each once. 2xx is sent; 400/401/403/404/409/410/413 are dead at once; 429, 5xx and network
 * failures retry with backoff (429 after its Retry-After) until the eighth attempt, which is dead. An endpoint whose
 * URL or secret cannot be resolved, or whose URL fails the safety check, is dead too: sending again would not help.
 */
export async function deliverOutboxBatch(store: Store, options: DeliverOptions): Promise<DeliveryOutcome[]> {
  const { resolveSecret, fetchImpl = fetch, allowedHttpsHosts = [], now = Date.now, random = Math.random, timeoutMs = 15_000 } = options;
  const claimed = claimDueOutboxEvents(store, { now: now(), limit: options.limit, staleSendingMs: options.staleSendingMs });
  const endpoints = new Map(listWebhookEndpoints(store).map(e => [e.endpoint_id, e]));
  const finish = store.db.prepare(`UPDATE state.webhook_outbox SET status = ?, next_retry_at = ?, last_status = ?, last_error = ?, sent_at = ?
      WHERE event_id = ? AND status = 'sending' AND attempts = ?`);

  return Promise.all(claimed.map(async (row): Promise<DeliveryOutcome> => {
    const secrets: Array<string | null | undefined> = [];
    const settle = (status: DeliveryOutcome['status'], last_status: number | null, error: string | null, retryAt = now()) => {
      const at = now();
      finish.run(status, iso(retryAt), last_status, error === null ? null : sanitizeError(error, secrets), status === 'sent' ? iso(at) : null, row.event_id, row.attempts);
      return { event_id: row.event_id, status, last_status };
    };
    const retryOrDead = (last_status: number | null, error: string, delay: number | null) =>
      row.attempts >= OUTBOX_MAX_ATTEMPTS ? settle('dead', last_status, error) : settle('retry', last_status, error, now() + (delay ?? backoffMs(row.attempts, random)));

    const endpoint = endpoints.get(row.endpoint_id);
    if (!endpoint) return settle('dead', null, 'the endpoint no longer exists');
    let url: URL, signingSecret: string | null = null;
    try {
      const raw = await resolveSecret(endpoint.url_secret_ref);
      secrets.push(raw);
      if (!raw) return settle('dead', null, `no URL is stored under ${endpoint.url_secret_ref}`);
      url = validateOutboxUrl(raw, { allowedHttpsHosts });
      if (endpoint.signing_secret_ref) {
        signingSecret = (await resolveSecret(endpoint.signing_secret_ref)) ?? null;
        secrets.push(signingSecret);
        if (!signingSecret) return settle('dead', null, `no signing secret is stored under ${endpoint.signing_secret_ref}`);
      }
    } catch (error) { return settle('dead', null, error instanceof Error ? error.message : 'the endpoint could not be resolved'); }

    const ts = Math.floor(now() / 1000);
    const headers: Record<string, string> = {
      'Content-Type': 'application/json', 'Idempotency-Key': row.idempotency_key, 'X-Bragi-Delivery-Id': row.event_id,
      'X-Bragi-Event': row.event_type, 'X-Bragi-Timestamp': String(ts),
    };
    if (signingSecret) {
      headers['X-Bragi-Signature-256'] = signBragiWebhook(signingSecret, ts, row.payload_json);
      // The headers of apps/editor/webhook-outbox.mjs, for receivers that still check those.
      if (endpoint.legacy_v1) Object.assign(headers, { 'X-Webhook-Timestamp': String(ts), 'X-Webhook-Signature-V2': hmacHex(signingSecret, ts, row.payload_json) });
    }
    let response: Response;
    try {
      response = await fetchImpl(url, { method: 'POST', headers, body: row.payload_json, redirect: 'error', signal: AbortSignal.timeout(timeoutMs) });
      await response.body?.cancel().catch(() => {});
    } catch (error) { return retryOrDead(null, networkError(error), null); }
    if (response.status >= 200 && response.status < 300) return settle('sent', response.status, null);
    if (PERMANENT.has(response.status)) return settle('dead', response.status, `HTTP ${response.status}`);
    if (response.status === 408 || response.status === 429 || response.status >= 500) {
      return retryOrDead(response.status, `HTTP ${response.status}`, response.status === 429 ? retryAfterMs(response.headers.get('retry-after'), now()) : null);
    }
    return settle('dead', response.status, `HTTP ${response.status}`);
  }));
}

/** Puts dead events back in the queue with a fresh attempt count: one by id, or all of them. Returns how many. */
export function replayDeadOutboxEvents(store: Store, { eventId, allDead = false, now = Date.now() }: { eventId?: string; allDead?: boolean; now?: number }): number {
  if (eventId === undefined && !allDead) throw invalid('eventId', 'give an event id, or allDead: true');
  const sql = `UPDATE state.webhook_outbox SET status = 'pending', attempts = 0, next_retry_at = ?, last_error = NULL WHERE status = 'dead'`;
  const run = eventId === undefined ? store.db.prepare(sql).run(iso(now)) : store.db.prepare(`${sql} AND event_id = ?`).run(iso(now), eventId);
  return Number(run.changes);
}

export function listOutboxEvents(store: Store, { status, limit = 50 }: { status?: OutboxStatus; limit?: number } = {}): OutboxRow[] {
  const n = clampLimit(limit, 50);
  return (status ? rows(store, 'SELECT * FROM state.webhook_outbox WHERE status = ? ORDER BY created_at DESC, event_id LIMIT ?', status, n)
    : rows(store, 'SELECT * FROM state.webhook_outbox ORDER BY created_at DESC, event_id LIMIT ?', n)).map(r => ({ ...r }));
}
