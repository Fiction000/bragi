import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { deliverOutboxBatch, listWebhookEndpoints, upsertWebhookEndpoint, validateOutboxUrl, WEBHOOK_EVENTS } from '@wle/core';

const HERMES_WINDOW_SECONDS = 300;
const MAX_ATTEMPTS = 6;
const PERMANENT_FAILURES = new Set([400, 401, 403, 404, 409]);
const inFlight = new Map();

export function validateWebhookUrl(value) {
  const url = new URL(value);
  if (!['http:', 'https:'].includes(url.protocol) || !(url.hostname === 'localhost' || url.hostname === '127.0.0.1' || url.hostname === '::1' || url.hostname === '[::1]')) throw new Error('BRAGI_WEBHOOK_URL must use a loopback host');
  if (url.username || url.password || url.hash) throw new Error('BRAGI_WEBHOOK_URL must not contain credentials or a fragment');
  return url.toString();
}

export function signWebhook(body, secret, timestamp = String(Math.floor(Date.now() / 1000)), now = Date.now()) {
  const seconds = Number(timestamp);
  if (!Number.isInteger(seconds) || Math.abs(Math.floor(now / 1000) - seconds) > HERMES_WINDOW_SECONDS) throw new Error('Webhook timestamp is outside the accepted replay window');
  const raw = Buffer.isBuffer(body) ? body : Buffer.from(body);
  const signature = createHmac('sha256', secret).update(timestamp + '.').update(raw).digest('hex');
  return { 'X-Webhook-Timestamp': timestamp, 'X-Webhook-Signature-V2': signature };
}

export function verifyWebhookSignature(body, secret, headers, now = Date.now()) {
  const timestamp = headers['x-webhook-timestamp'];
  const signature = headers['x-webhook-signature-v2'];
  if (typeof timestamp !== 'string' || !/^\d+$/.test(timestamp) || typeof signature !== 'string' || !/^[a-f0-9]{64}$/i.test(signature)) return false;
  if (Math.abs(Math.floor(now / 1000) - Number(timestamp)) > HERMES_WINDOW_SECONDS) return false;
  const expected = createHmac('sha256', secret).update(timestamp + '.').update(body).digest();
  const received = Buffer.from(signature, 'hex');
  return received.length === expected.length && timingSafeEqual(received, expected);
}

async function persist(file, value) {
  const temp = `${file}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await fs.writeFile(temp, JSON.stringify(value, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    await fs.rename(temp, file);
  } finally { await fs.rm(temp, { force: true }); }
}

function retryAfterMs(value, now = Date.now()) {
  if (!value) return null;
  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;
  const date = Date.parse(value);
  return Number.isFinite(date) ? Math.max(0, date - now) : null;
}

async function sendOutboxEventOnce({ file, url, signingKey, fetchImpl = fetch, sleep = ms => new Promise(resolve => { const timer = setTimeout(resolve, ms); timer.unref?.(); }), now = Date.now }) {
  const endpoint = validateWebhookUrl(url);
  const record = JSON.parse(await fs.readFile(file, 'utf8'));
  if (record.status !== 'pending') return record;
  const scheduled = Date.parse(record.next_attempt_at ?? '');
  if (Number.isFinite(scheduled) && scheduled > now()) await sleep(scheduled - now());
  const body = Buffer.from(JSON.stringify(record.event));
  for (;;) {
    if (record.attempts >= MAX_ATTEMPTS) { record.status = 'exhausted'; await persist(file, record); return record; }
    record.attempts += 1;
    await persist(file, record);
    const timestamp = String(Math.floor(now() / 1000));
    try {
      const response = await fetchImpl(endpoint, { method: 'POST', headers: {
        'content-type': 'application/json', 'X-Request-ID': record.event.event_id,
        ...signWebhook(body, signingKey, timestamp, now()),
      }, body, signal: AbortSignal.timeout(15_000), redirect: 'error' });
      if (response.ok) { record.status = 'sent'; record.last_status = response.status; await persist(file, record); return record; }
      record.last_status = response.status;
      if (PERMANENT_FAILURES.has(response.status)) { record.status = 'quarantined'; await persist(file, record); return record; }
      record.last_error = `HTTP ${response.status}`;
      const delay = response.status === 429 ? retryAfterMs(response.headers.get('retry-after'), now()) : null;
      if (record.attempts >= 6) { record.status = 'exhausted'; await persist(file, record); return record; }
      const wait = delay ?? 60_000 * 2 ** (record.attempts - 1);
      record.next_attempt_at = new Date(now() + wait).toISOString();
      await persist(file, record);
      await sleep(wait);
    } catch (error) {
      record.last_error = String(error?.message ?? error).slice(0, 300);
      if (record.attempts >= 6) { record.status = 'exhausted'; await persist(file, record); return record; }
      const delay = 60_000 * 2 ** (record.attempts - 1);
      record.next_attempt_at = new Date(now() + delay).toISOString();
      await persist(file, record);
      await sleep(delay);
    }
  }
}

export function sendOutboxEvent(options) {
  const key = path.resolve(options.file);
  const current = inFlight.get(key);
  if (current) return current;
  const delivery = sendOutboxEventOnce(options).finally(() => { if (inFlight.get(key) === delivery) inFlight.delete(key); });
  inFlight.set(key, delivery);
  return delivery;
}

export async function createFinishedEvent({ runDir, target, runId, record, eventId, now = () => new Date() }) {
  const files = path.join(runDir, '05_final', 'editor', target.id);
  const outbox = path.join(files, 'finished-event.json');
  try { return JSON.parse(await fs.readFile(outbox, 'utf8')); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  const event = {
    schema_version: 1, event_id: eventId, event_type: 'bragi.editor.finished', occurred_at: now().toISOString(), source: 'bragi',
    article: { slug: path.basename(path.dirname(runDir)), medium: target.medium || 'unknown' },
    editor_run: { key: runId, target_id: target.id, version: target.version },
    revision: { sha256: record.finalSha256, source_sha256: record.sourceSha256, finished_at: record.finishedAt },
    artifact_ref: path.relative(path.dirname(path.dirname(runDir)), path.join(files, 'nat-final.md')).split(path.sep).join('/'), actor: 'author',
  };
  const outboxRecord = { event, status: 'pending', attempts: 0, created_at: now().toISOString() };
  await fs.mkdir(files, { recursive: true });
  await persist(outbox, outboxRecord);
  return outboxRecord;
}

export async function listPendingOutboxes(root) {
  const output = [];
  const inspectRun = async runDir => {
    const outbox = path.join(runDir, '05_final', 'editor');
    let targets;
    try { targets = await fs.readdir(outbox, { withFileTypes: true }); } catch { targets = []; }
    for (const target of targets) if (target.isDirectory()) {
      const file = path.join(outbox, target.name, 'finished-event.json');
      try { if (JSON.parse(await fs.readFile(file, 'utf8')).status === 'pending') output.push(file); } catch {}
    }
  };
  const visit = async dir => {
    await inspectRun(dir);
    let entries;
    try { entries = await fs.readdir(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
      await visit(path.join(dir, entry.name));
    }
  };
  await visit(await fs.realpath(root));
  return output;
}

// ---- Outbox v2 (state.webhook_outbox) ----
// An endpoint row holds only the names its URL and signing secret are kept under. `secret:<account>` is an account of the
// secret store (Keychain, or the desktop broker), holding base64url JSON so it fits KEY_SHAPE: { url, allowHttps } or
// { secret }. `env:` names the BRAGI_WEBHOOK_URL / BRAGI_WEBHOOK_SECRET this server was started with (legacy_v1).

export const ENV_URL_REF = 'env:webhook-url';
export const ENV_SECRET_REF = 'env:webhook-secret';
export const LEGACY_ENV_ENDPOINT = 'legacy-env';
const OUTBOX_STATES = ['pending', 'sending', 'retry', 'sent', 'dead'];
// What fits one secret-store entry once packed (KEY_SHAPE allows 300 characters).
const MAX_URL = 190, MIN_SECRET = 16, MAX_SECRET = 200, MAX_PACKED = 300;
const fail = (status, message, code) => Object.assign(new Error(message), { status, code });
const pack = value => Buffer.from(JSON.stringify(value)).toString('base64url');
const unpack = text => { try { return JSON.parse(Buffer.from(text, 'base64url').toString('utf8')); } catch { return null; } };
const hostOf = url => { try { return new URL(url).hostname.toLowerCase(); } catch { return null; } };
// One pair of accounts per endpoint name and workspace: the account's name says nothing of either.
const accountFor = (workspaceKey, name, part) => `webhook-${createHash('sha256').update(`${workspaceKey}\0${name}`).digest('hex').slice(0, 16)}-${part}`;

/** Reads what an endpoint's references name. `resolveSecret` is deliverOutboxBatch's: the URL or secret itself, or null. */
export function createSecretResolver({ secrets, envUrl = null, envSigning = null }) {
  const read = async ref => {
    if (ref === ENV_URL_REF) return envUrl ? { url: envUrl, allowHttps: false } : null;
    if (ref === ENV_SECRET_REF) return envSigning ? { secret: envSigning } : null;
    if (typeof ref !== 'string' || !ref.startsWith('secret:')) return null;
    const raw = await secrets.get(ref.slice('secret:'.length)).catch(() => null);
    return raw ? unpack(raw) : null;
  };
  return { read, resolveSecret: async ref => { const value = await read(ref); return value?.url ?? value?.secret ?? null; } };
}

/** The hosts a person allowed when they saved an https URL to a host other than this computer. */
async function allowedHttpsHosts(store, resolver) {
  const hosts = [];
  for (const endpoint of listWebhookEndpoints(store)) {
    const target = await resolver.read(endpoint.url_secret_ref);
    if (target?.allowHttps && hostOf(target.url)) hosts.push(hostOf(target.url));
  }
  return hosts;
}

/** The endpoints as the settings screen shows them, never with a URL or a secret, and the outbox by status. */
export async function describeWebhooks(store, resolver) {
  const endpoints = [];
  for (const e of listWebhookEndpoints(store)) {
    const target = await resolver.read(e.url_secret_ref);
    const host = target?.allowHttps ? hostOf(target.url) : null;
    endpoints.push({
      endpoint_id: e.endpoint_id, name: e.name, event_types: e.event_types, enabled: e.enabled, legacy_v1: e.legacy_v1,
      has_url: Boolean(target?.url), has_signing_secret: Boolean(e.signing_secret_ref && await resolver.resolveSecret(e.signing_secret_ref)),
      ...(host ? { allowed_host: host } : {}),
    });
  }
  const outbox = Object.fromEntries(OUTBOX_STATES.map(status => [status, 0]));
  for (const row of store.db.prepare('SELECT status, COUNT(*) AS n FROM state.webhook_outbox GROUP BY status').all()) outbox[row.status] = Number(row.n);
  return { endpoints, outbox };
}

/**
 * Creates or updates the endpoint `name`. A URL given is checked (loopback, or https to its own host only when
 * `allowHttpsHost` is true) and goes to the secret store with that choice; the row gets the account's name. Without a
 * URL or secret the ones already kept stay. Nothing is written when a check fails.
 */
export async function saveWebhookEndpoint(store, { secrets, workspaceKey }, body) {
  const name = typeof body?.name === 'string' ? body.name.trim() : '';
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(name)) throw fail(400, 'name: letters, digits, ".", "_" and "-", up to 64', 'badName');
  const eventTypes = Array.isArray(body.eventTypes) ? body.eventTypes : null;
  if (!eventTypes || eventTypes.length === 0 || !eventTypes.every(e => WEBHOOK_EVENTS.includes(e))) throw fail(400, `eventTypes: one or more of ${WEBHOOK_EVENTS.join(', ')}`, 'badEvents');
  for (const key of ['allowHttpsHost', 'legacyV1', 'enabled']) if (body[key] !== undefined && typeof body[key] !== 'boolean') throw fail(400, `${key} must be true or false`, 'badRequest');
  const existing = listWebhookEndpoints(store).find(e => e.name === name);
  let urlRef = existing?.url_secret_ref ?? null, signRef = existing?.signing_secret_ref ?? null;
  const writes = [];
  if (body.url !== undefined && body.url !== '') {
    if (typeof body.url !== 'string' || body.url.length > MAX_URL) throw fail(400, `The URL must be at most ${MAX_URL} characters`, 'badUrl');
    let url;
    try { url = validateOutboxUrl(body.url, { allowedHttpsHosts: body.allowHttpsHost === true && hostOf(body.url) ? [hostOf(body.url)] : [] }); }
    catch (error) { throw fail(400, error.message, 'badUrl'); }
    const account = accountFor(workspaceKey, name, 'url'), packed = pack({ url: url.href, allowHttps: body.allowHttpsHost === true });
    // Checked once packed: percent-encoding can make a short URL long.
    if (packed.length > MAX_PACKED) throw fail(400, 'The URL is too long once encoded', 'badUrl');
    writes.push([account, packed]);
    urlRef = `secret:${account}`;
  }
  if (body.signingSecret !== undefined && body.signingSecret !== '') {
    if (typeof body.signingSecret !== 'string' || body.signingSecret.length < MIN_SECRET || body.signingSecret.length > MAX_SECRET || /\s/.test(body.signingSecret)) throw fail(400, `The signing secret must be ${MIN_SECRET} to ${MAX_SECRET} characters without spaces`, 'badSecret');
    const account = accountFor(workspaceKey, name, 'sign'), packed = pack({ secret: body.signingSecret });
    // Quotes, backslashes and letters outside ASCII take more room once packed.
    if (packed.length > MAX_PACKED) throw fail(400, 'The signing secret is too long once encoded', 'badSecret');
    writes.push([account, packed]);
    signRef = `secret:${account}`;
  }
  if (!urlRef) throw fail(400, 'A new endpoint needs a URL', 'badUrl');
  for (const [account, value] of writes) await secrets.set(account, value);
  return upsertWebhookEndpoint(store, {
    name, url_secret_ref: urlRef, signing_secret_ref: signRef, event_types: eventTypes,
    legacy_v1: body.legacyV1 ?? existing?.legacy_v1 ?? false, enabled: body.enabled ?? existing?.enabled ?? true,
  });
}

/** The endpoint for BRAGI_WEBHOOK_URL: legacy_v1, doc.finalized only. A person's choice to turn it off is kept. */
export function ensureLegacyEnvEndpoint(store) {
  const existing = listWebhookEndpoints(store).find(e => e.name === LEGACY_ENV_ENDPOINT);
  return upsertWebhookEndpoint(store, { name: LEGACY_ENV_ENDPOINT, url_secret_ref: ENV_URL_REF, signing_secret_ref: ENV_SECRET_REF, event_types: ['doc.finalized'], legacy_v1: true, enabled: existing?.enabled ?? true });
}

/**
 * Takes the finished-event.json files still pending under `root` into state.webhook_outbox, as doc.finalized for each
 * enabled legacy_v1 endpoint, and marks each file imported so the file sender never sends it too. Idempotent: the
 * finalized key is the document and its final hash. Returns how many files were taken.
 */
export async function importLegacyOutboxes({ root, bridge }) {
  const store = bridge.store();
  const targets = store ? listWebhookEndpoints(store).filter(e => e.enabled && e.legacy_v1 && e.event_types.includes('doc.finalized')) : [];
  if (targets.length === 0) return 0;
  let taken = 0;
  for (const file of await listPendingOutboxes(root)) {
    let record;
    // A file that no longer reads is left as it is; the others are still taken.
    try { record = JSON.parse(await fs.readFile(file, 'utf8')); } catch { continue; }
    const event = record?.event;
    const final = event?.revision?.sha256;
    if (event?.event_type !== 'bragi.editor.finished' || !/^[0-9a-f]{64}$/.test(final ?? '')) continue;
    const slug = typeof event.article?.slug === 'string' ? event.article.slug : undefined;
    for (const endpoint of targets) {
      bridge.enqueueDocEvent({
        slug, event: 'doc.finalized', endpointId: endpoint.endpoint_id, docMeta: { slug },
        idempotency: doc_id => ({ event: 'doc.finalized', doc_id, final_hash: final }),
        data: { final_hash: final, source_hash: event.revision.source_sha256, finished_at: event.revision.finished_at, write_back: 'not_applicable', legacy: { event_id: event.event_id, editor_run: event.editor_run, artifact_ref: event.artifact_ref } },
      });
    }
    await persist(file, { ...record, status: 'imported' });
    taken++;
  }
  return taken;
}

/**
 * Delivers the outbox in the background: at once when kicked (an event was queued), and every `intervalMs` (unref'd).
 * One batch runs at a time; a kick during one runs another after it. `interrupt()` aborts the fetches in flight (they
 * are recorded as retries) and waits for the batch, before its store is closed; `close()` also stops the timer.
 */
export function createOutboxWorker({ storeNow, resolver, fetchImpl = fetch, intervalMs = 15_000, onWarning = error => console.warn(`outbox: ${error?.message ?? error}`) }) {
  // `interrupting`: abort() until a new controller. No batch starts meanwhile, and one already started checks it just
  // before sending, so none uses an aborted signal or outlives interrupt().
  let stopped = false, interrupting = false, running = null, again = false, controller = new AbortController();
  const fetchWith = (url, init = {}) => fetchImpl(url, { ...init, signal: init.signal ? AbortSignal.any([init.signal, controller.signal]) : controller.signal });
  const pass = async () => {
    do {
      again = false;
      const store = storeNow();
      if (!store) return;
      const hosts = await allowedHttpsHosts(store, resolver);
      if (interrupting) return;
      await deliverOutboxBatch(store, { resolveSecret: resolver.resolveSecret, fetchImpl: fetchWith, allowedHttpsHosts: hosts });
    } while (again && !stopped);
  };
  const kick = () => {
    if (stopped || interrupting) return running ?? Promise.resolve();
    if (running) { again = true; return running; }
    running = pass().catch(error => onWarning(error)).finally(() => { running = null; if (again && !stopped && !interrupting) void kick(); });
    return running;
  };
  const timer = setInterval(kick, intervalMs);
  timer.unref?.();
  return {
    kick,
    async interrupt() {
      interrupting = true; again = false;
      controller.abort();
      try { while (running) await running; } finally { if (!stopped) controller = new AbortController(); interrupting = false; }
    },
    async close() { stopped = true; clearInterval(timer); controller.abort(); await running; },
  };
}

// Dry-run against the saved references. No request, payload, or outbox entry is created.
export async function checkFinishWebhook(store, resolver, id) {
  const endpoint = listWebhookEndpoints(store).find(e => e.endpoint_id === id && e.enabled && e.event_types.includes('doc.finalized'));
  const target = endpoint && await resolver.read(endpoint.url_secret_ref);
  if (!target?.url || (endpoint.signing_secret_ref && !await resolver.resolveSecret(endpoint.signing_secret_ref))) throw fail(400, 'webhook', 'webhook');
  validateOutboxUrl(target.url, { allowedHttpsHosts: target.allowHttps ? [hostOf(target.url)] : [] });
}
