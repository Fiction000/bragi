// REST API for UI Copy Table (/api/copy/*).
// Active in both CMS (layout: null) and Desktop (layout: 'plain') modes whenever the sidecar Store is open.
// Enforces ID format validation, path containment (no-symlink + realpath), SVG/magic-number shot checks,
// blocking-diagnostic 422 gate, explicit confirmation, 3-way conflict detection, and loopback-only snapshots.
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
  renameSync,
  rmSync,
  writeSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  assertNoSymlinkSegmentsSync,
  BragiToolError,
  checkRelativePath,
  computeBlockEditPairs,
  createStructuredCopyAdapter,
  defaultCopyWorktreeBaseDir,
  deleteCopyChange,
  deriveCatalogId,
  detectThreeWayConflicts,
  DEVICE_CLASSES,
  enqueueWebhookEvent,
  getActiveCopySnapshot,
  getCopyChangeSet,
  getCopyShot,
  getOrCreateDraftChangeSet,
  listCopyChanges,
  listCopyChangeSets,
  listCopyEntryMeta,
  listCopySnapshots,
  MAX_COPY_SNAPSHOT_BYTES,
  MAX_VALUE_CHARS,
  PLURAL_CATEGORIES,
  recordCopyEditEvent,
  sha256Hex,
  SOURCE_ERROR_STATUS,
  SourceError,
  submitCopySnapshot,
  transaction,
  transitionCopyChangeSet,
  upsertCopyChange,
  upsertCopyEntryMeta,
  upsertCopyShot,
  validateCopyEdit,
  validateSnapshotCatalog,
  webhookIdempotencyKey,
} from '@wle/core';

const CATALOG_ID_RE = /^cat_[0-9a-f]{16}$/;
const ENTRY_ID_RE = /^ce_[0-9a-f]{24}$/;
const SHOT_ID_RE = /^shot_[0-9a-f]{16}$/;
const CHANGE_SET_ID_RE = /^cx_[0-9A-Za-z_-]{1,64}$/;
const SOURCE_KEY_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const LOCALE_RE = /^[a-z]{2,3}(-[A-Za-z0-9]+)*$/;
const SHA256_RE = /^[0-9a-f]{64}$/;
const BEARER_RE = /^Bearer ([A-Za-z0-9_-]{1,512})$/;

const MAX_REPO_SHOT_BYTES = 8 * 1024 * 1024;
const MAX_SNAPSHOT_SHOT_BYTES = 2 * 1024 * 1024;
const MAX_SNAPSHOT_SHOTS_COUNT = 200;
const MAX_OUTBOX_ENVELOPE_BYTES = 256 * 1024;
const MAX_OUTBOX_TRUNCATED_CHANGES = 200;

const PLURAL_SET = new Set(PLURAL_CATEGORIES);
const DEVICE_SET = new Set(DEVICE_CLASSES);
const ALLOWED_ONLY = new Set(['changed', 'untranslated', 'stale', 'blocking', 'warnings']);
const ALLOWED_RESOLUTIONS = new Set(['adopt_external', 'keep_author', 'manual']);
const PROTECTED_BRANCHES = new Set(['main', 'master']);
const BAD_BRANCH_CHARS = /[\s\0-\x1f\x7f~^:?*[\\]/;
const BRAGI_BRANCH_PREFIX = 'bragi/';

function isValidSubmitBranch(branch) {
  if (typeof branch !== 'string') return false;
  const name = branch.trim();
  if (name.length === 0 || name.length > 200) return false;
  if (name === '@' || PROTECTED_BRANCHES.has(name)) return false;
  if (!name.startsWith(BRAGI_BRANCH_PREFIX) || name.length <= BRAGI_BRANCH_PREFIX.length) return false;
  if (name.startsWith('-') || name.startsWith('/') || name.endsWith('/') || name.endsWith('.') || name.endsWith('.lock')) return false;
  if (name.includes('..') || name.includes('//') || name.includes('@{') || BAD_BRANCH_CHARS.test(name)) return false;
  if (name.split('/').some((seg) => seg === '' || seg.startsWith('.') || seg.endsWith('.lock'))) return false;
  return true;
}

function isFiniteUnitCoord(n) {
  return typeof n === 'number' && Number.isFinite(n) && n >= 0 && n <= 1;
}

function isValidRectBox(x, y, w, h) {
  return (
    isFiniteUnitCoord(x) &&
    isFiniteUnitCoord(y) &&
    typeof w === 'number' && Number.isFinite(w) && w > 0 && w <= 1 &&
    typeof h === 'number' && Number.isFinite(h) && h > 0 && h <= 1 &&
    x + w <= 1 + 1e-6 &&
    y + h <= 1 + 1e-6
  );
}

/** Validates shot_rect_json: either `{ x, y, w, h }` (§2.2) or `{ "<shot_id>": { rect: [x,y,w,h], fill?, em?, weight? } }` (§7.7). */
function isValidShotRect(parsed) {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false;
  const keys = Object.keys(parsed);
  if (keys.length === 0) return false;
  if (keys.every((k) => k === 'x' || k === 'y' || k === 'w' || k === 'h')) {
    return keys.length === 4 && isValidRectBox(parsed.x, parsed.y, parsed.w, parsed.h);
  }
  for (const [k, v] of Object.entries(parsed)) {
    if (!SHOT_ID_RE.test(k) || !v || typeof v !== 'object' || Array.isArray(v)) return false;
    const allowed = new Set(['rect', 'fill', 'em', 'weight']);
    for (const prop of Object.keys(v)) if (!allowed.has(prop)) return false;
    if (!Array.isArray(v.rect) || v.rect.length !== 4 || !isValidRectBox(v.rect[0], v.rect[1], v.rect[2], v.rect[3])) {
      return false;
    }
    if (v.fill !== undefined) {
      if (
        !Array.isArray(v.fill) || v.fill.length !== 2 ||
        typeof v.fill[0] !== 'number' || !Number.isFinite(v.fill[0]) || Math.abs(v.fill[0]) > 1 ||
        typeof v.fill[1] !== 'number' || !Number.isFinite(v.fill[1]) || Math.abs(v.fill[1]) > 1
      ) return false;
    }
    if (v.em !== undefined && (typeof v.em !== 'number' || !Number.isFinite(v.em) || v.em <= 0 || v.em > 200)) {
      return false;
    }
    if (v.weight !== undefined && (!Number.isInteger(v.weight) || v.weight < 100 || v.weight > 900)) {
      return false;
    }
  }
  return true;
}
const EXT_MIME = new Map([
  ['.png', 'image/png'],
  ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
  ['.webp', 'image/webp'],
]);
const ALLOWED_SHOT_MIMES = new Set(['image/png', 'image/jpeg', 'image/webp']);

const looksLikePath = (s) =>
  typeof s !== 'string' || s === '' || /[/\\]/.test(s) || /^[A-Za-z]:/.test(s) || s === '.' || s === '..' || s.startsWith('~');

function isInsideDir(parent, child) {
  const rel = path.relative(parent, child);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

/** Strict magic-number MIME detection for raster copy screenshots (§5.3). Rejects SVG, GIF, HTML, plain text. */
export function sniffCopyShotMime(bytes) {
  if (!(bytes instanceof Uint8Array)) return null;
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47 &&
    bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a
  ) return 'image/png';
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 &&
    bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50
  ) return 'image/webp';
  return null;
}

function defaultMcpTokenPath(env = process.env) {
  if (env.BRAGI_MCP_TOKEN_PATH) return path.resolve(env.BRAGI_MCP_TOKEN_PATH);
  if (process.platform === 'darwin') return path.join(os.homedir(), 'Library', 'Application Support', 'Bragi', 'mcp', 'token');
  if (process.platform === 'win32') return path.join(env.APPDATA ?? path.join(os.homedir(), 'AppData', 'Roaming'), 'Bragi', 'mcp', 'token');
  return path.join(env.XDG_STATE_HOME ?? path.join(os.homedir(), '.local', 'state'), 'bragi', 'mcp', 'token');
}

async function resolveExpectedMcpToken({ mcpToken, mcpTokenPath, env }) {
  if (typeof mcpToken === 'function') return await mcpToken();
  if (typeof mcpToken === 'string' && mcpToken.length > 0) return mcpToken;
  const file = mcpTokenPath ?? defaultMcpTokenPath(env);
  try {
    const raw = readFileSync(file, 'utf8').trim();
    return /^[A-Za-z0-9_-]{32,128}$/.test(raw) ? raw : null;
  } catch {
    return null;
  }
}

function verifyBearerToken(authHeader, expectedToken) {
  if (!expectedToken) return false;
  const m = BEARER_RE.exec(authHeader ?? '');
  if (!m) return false;
  const a = createHash('sha256').update(m[1]).digest();
  const b = createHash('sha256').update(expectedToken).digest();
  return timingSafeEqual(a, b);
}

/** Reads a regular file safely without following a final symlink, enforcing maxBytes. */
function readRegularFileNoFollow(target, maxBytes) {
  let fd;
  try {
    fd = openSync(target, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  } catch (error) {
    const code = error?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') throw Object.assign(new Error('Not found'), { status: 404, code: 'NOT_FOUND' });
    if (code === 'ELOOP') throw new SourceError('SYMLINK_FORBIDDEN', 'Symlinks are not allowed');
    if (code === 'EISDIR') throw Object.assign(new Error('Not a regular file'), { status: 404, code: 'NOT_FOUND' });
    throw Object.assign(new Error('Cannot read file'), { status: 500, code: 'IO_ERROR' });
  }
  try {
    const st = fstatSync(fd, { bigint: true });
    if (!st.isFile()) throw Object.assign(new Error('Not a regular file'), { status: 404, code: 'NOT_FOUND' });
    if (st.size > BigInt(maxBytes)) throw Object.assign(new Error(`File exceeds ${maxBytes} bytes`), { status: 413, code: 'TOO_LARGE' });
    const buf = Buffer.allocUnsafe(Number(st.size));
    let offset = 0;
    while (offset < buf.length) {
      const n = readSync(fd, buf, offset, buf.length - offset, offset);
      if (n <= 0) break;
      offset += n;
    }
    return buf.subarray(0, offset);
  } finally {
    closeSync(fd);
  }
}

/** Writes content-addressed snapshot screenshot atomically without overwriting existing content. */
function writeContentAddressedShot(shotsDir, sha, bytes) {
  mkdirSync(shotsDir, { recursive: true, mode: 0o700 });
  const dirReal = realpathSync(shotsDir);
  const target = assertNoSymlinkSegmentsSync(dirReal, sha);
  if (lstatSync(target, { throwIfNoEntry: false })?.isFile()) return;
  const temp = path.join(dirReal, `.${sha}.${randomBytes(6).toString('hex')}.tmp`);
  const fd = openSync(temp, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600);
  try {
    for (let off = 0; off < bytes.length;) off += writeSync(fd, bytes, off, bytes.length - off);
    fsyncSync(fd);
  } catch (error) {
    closeSync(fd);
    rmSync(temp, { force: true });
    throw error;
  }
  closeSync(fd);
  try {
    renameSync(temp, target);
  } catch (error) {
    rmSync(temp, { force: true });
    throw error;
  }
}

function parseFormInput(raw) {
  if (raw === undefined || raw === null || raw === '') return { formObj: undefined, formKey: '' };
  if (typeof raw === 'string') {
    if (raw.startsWith('plural:')) {
      const cat = raw.slice('plural:'.length);
      if (PLURAL_SET.has(cat)) return { formObj: { plural: cat }, formKey: raw };
    } else if (raw.startsWith('device:')) {
      const dev = raw.slice('device:'.length);
      if (DEVICE_SET.has(dev)) return { formObj: { device: dev }, formKey: raw };
    }
    throw Object.assign(new Error('Invalid form'), { status: 400, code: 'SCHEMA_INVALID' });
  }
  if (typeof raw === 'object' && !Array.isArray(raw)) {
    const keys = Object.keys(raw);
    if (keys.length === 1 && keys[0] === 'plural' && PLURAL_SET.has(raw.plural)) {
      return { formObj: { plural: raw.plural }, formKey: `plural:${raw.plural}` };
    }
    if (keys.length === 1 && keys[0] === 'device' && DEVICE_SET.has(raw.device)) {
      return { formObj: { device: raw.device }, formKey: `device:${raw.device}` };
    }
  }
  throw Object.assign(new Error('Invalid form'), { status: 400, code: 'SCHEMA_INVALID' });
}

function parseFormFromDb(formKey) {
  if (!formKey) return undefined;
  return parseFormInput(formKey).formObj;
}

function safeJsonParse(raw, fallback = null) {
  if (typeof raw !== 'string') return fallback;
  try { return JSON.parse(raw); } catch { return fallback; }
}

function entryMatchesQuery(entry, q) {
  const needle = q.toLowerCase();
  if (entry.label.toLowerCase().includes(needle)) return true;
  if (entry.group.toLowerCase().includes(needle)) return true;
  if (entry.meta?.comment && entry.meta.comment.toLowerCase().includes(needle)) return true;
  for (const text of Object.values(entry.locales ?? {})) {
    if (!text) continue;
    if (text.unit?.value?.toLowerCase().includes(needle)) return true;
    if (text.plural) {
      for (const u of Object.values(text.plural)) {
        if (u?.value?.toLowerCase().includes(needle)) return true;
      }
    }
  }
  return false;
}

function isEntryUntranslated(entry) {
  for (const text of Object.values(entry.locales ?? {})) {
    if (!text || text.missing) return true;
    if (text.unit && (text.unit.state === 'new' || text.unit.state === 'needs_review')) return true;
    if (text.plural) {
      for (const u of Object.values(text.plural)) {
        if (u && (u.state === 'new' || u.state === 'needs_review')) return true;
      }
    }
  }
  return false;
}

function mergeMetaIntoEntries(entries, metaRows) {
  if (!metaRows.length) return entries;
  const byEntry = new Map(metaRows.map((m) => [m.entry_id, m]));
  return entries.map((entry) => {
    const m = byEntry.get(entry.id);
    if (!m) return entry;
    const maxCharsParsed = m.max_chars_json ? safeJsonParse(m.max_chars_json, null) : null;
    const shotRectParsed = m.shot_rect_json ? safeJsonParse(m.shot_rect_json, null) : null;
    const next = { ...entry };
    if (m.group_id) next.group = m.group_id;
    if (maxCharsParsed && typeof maxCharsParsed === 'object') {
      next.maxChars = { ...(entry.maxChars ?? {}), ...maxCharsParsed };
    }
    if (m.shot_id) {
      next.screenshot = {
        ...(entry.screenshot ?? {}),
        shot_id: m.shot_id,
        ...(shotRectParsed?.rect ? { rect: shotRectParsed.rect } : {}),
      };
    }
    return next;
  });
}

function formatDefaultBranch(sourceId) {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  const stamp = `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}-${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}`;
  return `bragi/copy-${sourceId}-${stamp}`;
}

function readEntryLocaleValue(entry, locale, formObj) {
  const text = entry?.locales?.[locale];
  if (!text) return null;
  if (formObj && 'plural' in formObj) return text.plural?.[formObj.plural]?.value ?? null;
  if (formObj && 'device' in formObj) return text.device?.[formObj.device]?.value ?? null;
  if (text.unit) return text.unit.value;
  return null;
}

/** Builds a synthetic base catalog for 3-way conflict detection by overlaying each change's recorded before_value. */
function buildBaseCatalogFromChanges(currentCatalog, changes) {
  const entries = currentCatalog.entries.map((e) => ({
    ...e,
    locales: Object.fromEntries(
      Object.entries(e.locales).map(([loc, text]) => [
        loc,
        text
          ? {
              ...text,
              ...(text.unit ? { unit: { ...text.unit } } : {}),
              ...(text.plural
                ? { plural: Object.fromEntries(Object.entries(text.plural).map(([k, v]) => [k, v ? { ...v } : v])) }
                : {}),
            }
          : text,
      ]),
    ),
  }));
  const byId = new Map(entries.map((e) => [e.id, e]));

  for (const ch of changes) {
    const formObj = parseFormFromDb(ch.form);
    let entry = byId.get(ch.entry_id);
    if (!entry) {
      // Entry was deleted upstream; synthesize a base entry from stored before_value.
      entry = {
        id: ch.entry_id,
        group: 'ungrouped',
        label: ch.entry_id,
        locales: {},
        placeholders: [],
        sourceRef: safeJsonParse(ch.source_ref_json, { kind: 'json', file: '', path: [], pointer: '', line: 1 }),
        entry_hash: ch.base_entry_hash,
      };
      entries.push(entry);
      byId.set(entry.id, entry);
    }
    if (!entry.locales[ch.locale]) {
      entry.locales[ch.locale] = { pointer: '' };
    }
    const locObj = entry.locales[ch.locale];
    if (formObj && 'plural' in formObj) {
      locObj.plural = { ...(locObj.plural ?? {}) };
      if (ch.before_value === null) {
        delete locObj.plural[formObj.plural];
      } else {
        locObj.plural[formObj.plural] = { value: ch.before_value, state: null, pointer: '' };
      }
    } else if (formObj && 'device' in formObj) {
      locObj.device = { ...(locObj.device ?? {}) };
      if (ch.before_value === null) {
        delete locObj.device[formObj.device];
      } else {
        locObj.device[formObj.device] = { value: ch.before_value, state: null, pointer: '' };
      }
    } else if (ch.before_value === null) {
      delete locObj.unit;
      locObj.missing = true;
    } else {
      delete locObj.missing;
      locObj.unit = { value: ch.before_value, state: null, pointer: '' };
    }
  }
  return { ...currentCatalog, entries };
}

function buildCopyRegistry(copySources, { execGit } = {}) {
  const byCatalogId = new Map();
  const bySourceId = new Map();

  for (const src of copySources ?? []) {
    bySourceId.set(src.id, src);
    if (src.adapter === 'xcstrings' || src.adapter === 'json') {
      for (const fileRel of src.files ?? []) {
        const adapter = createStructuredCopyAdapter({
          sourceId: src.id,
          label: src.label,
          kind: src.adapter,
          repoRoot: src.repo,
          fileRel,
          locales: src.locales,
          github: src.github,
          execGit,
        });
        byCatalogId.set(adapter.catalog_id, { kind: 'structured', source: src, adapter });
      }
    } else if (src.adapter === 'snapshot') {
      const catalogId = deriveCatalogId(src.id, 'snapshot');
      byCatalogId.set(catalogId, { kind: 'snapshot_source', source: src, catalogId });
    }
  }

  return { byCatalogId, bySourceId };
}

function mapErrorStatus(error) {
  if (error?.status) return { status: error.status, code: error.code ?? 'ERROR', message: error.message };
  if (error instanceof SourceError) {
    return { status: SOURCE_ERROR_STATUS[error.code] ?? 500, code: error.code, message: error.message };
  }
  if (error instanceof BragiToolError) {
    const statusMap = {
      NOT_FOUND: 404,
      UNKNOWN_DOC: 404,
      SCHEMA_INVALID: 400,
      PATH_TRAVERSAL: 400,
      SYMLINK_FORBIDDEN: 400,
      OUTSIDE_SCOPE: 400,
      STALE_BASE_HASH: 409,
      IDEMPOTENCY_CONFLICT: 409,
      TOO_LARGE: 413,
      DIALECT_VIOLATION: 422,
      ENCODING_CHANGED: 422,
      READ_ONLY_SOURCE: 403,
      AUTH_REQUIRED: 401,
      RATE_LIMITED: 429,
    };
    return { status: statusMap[error.code] ?? 500, code: error.code, message: error.message, issues: error.issues };
  }
  return { status: 500, code: 'INTERNAL', message: 'Internal copy API error' };
}

function summarizeChangeCounts(changes) {
  let blocking = 0;
  let warnings = 0;
  for (const ch of changes) {
    const parsed = safeJsonParse(ch.check_json, null);
    if (Array.isArray(parsed?.blocking) && parsed.blocking.length > 0) blocking += parsed.blocking.length;
    if (Array.isArray(parsed?.warnings) && parsed.warnings.length > 0) warnings += parsed.warnings.length;
  }
  return { changed: changes.length, blocking, warnings };
}

function listCatalogShots(store, catalogId) {
  return store.db
    .prepare('SELECT shot_id, catalog_id, origin, rel_path, mime, byte_size, sha256, created_at FROM state.copy_shots WHERE catalog_id = ? ORDER BY created_at, shot_id')
    .all(catalogId)
    .map(({ rel_path, ...r }) => ({
      ...r,
      name: rel_path ? path.posix.basename(rel_path.replace(/\\/g, '/')) : null,
    }));
}

function getDraftChangeSet(store, catalogId) {
  return listCopyChangeSets(store, { catalog_id: catalogId, status: 'draft', limit: 1 })[0] ?? null;
}

function assertNotSubmitting(activeSubmits, catalogId) {
  if (activeSubmits.has(catalogId)) {
    throw Object.assign(new Error('Submit already in progress for this catalog'), {
      status: 409,
      code: 'SUBMIT_IN_PROGRESS',
    });
  }
}

function changesDigest(changes) {
  const rows = changes
    .map((c) => JSON.stringify([
      c.entry_id,
      c.locale,
      c.form ?? '',
      c.before_value ?? null,
      c.after_value,
      c.base_entry_hash,
    ]))
    .sort();
  return sha256Hex(rows.join('\n'));
}

function buildWebhookPayloadWithTruncation({
  catalogId,
  workspace,
  docTitle,
  mcpHttp,
  changeSet,
  adapter,
  source,
  snapshot,
  note,
  changes,
  entriesById,
  warningCount,
}) {
  const fullChanges = changes.map((ch) => {
    const entry = entriesById.get(ch.entry_id);
    return {
      entry_id: ch.entry_id,
      label: entry?.label ?? ch.entry_id,
      locale: ch.locale,
      form: ch.form || null,
      before: ch.before_value,
      after: ch.after_value,
      source_ref: safeJsonParse(ch.source_ref_json, null),
    };
  });

  const makeData = (list, truncated) => ({
    change_set_id: changeSet.change_set_id,
    catalog_id: catalogId,
    adapter,
    ...(source?.github
      ? {
          repo: {
            name: `${source.github.owner}/${source.github.repo}`,
            base_branch: source.github.base,
            base_sha: changeSet.base_git_sha ?? snapshot?.repo_sha ?? null,
          },
        }
      : snapshot?.repo_sha
        ? { repo: { name: snapshot.source_key, base_branch: null, base_sha: snapshot.repo_sha } }
        : {}),
    ...(snapshot ? { snapshot_id: snapshot.snapshot_id } : {}),
    ...(note ? { note } : {}),
    changes: list,
    counts: { changed: fullChanges.length, blocking: 0, warnings: warningCount },
    truncated,
    ...(truncated ? { fetch_full_changes: { tool: 'get_copy_changes', args: { change_set_id: changeSet.change_set_id } } } : {}),
    reply_with: { tool: 'report_copy_writeback', args: { change_set_id: changeSet.change_set_id } },
  });

  const envelopeBytes = (data) =>
    Buffer.byteLength(
      JSON.stringify({
        schema_version: 2,
        event: 'copy.submitted',
        event_id: '00000000-0000-4000-8000-000000000000',
        occurred_at: '2026-12-12T00:00:00.000Z',
        doc_id: catalogId,
        workspace,
        ...(docTitle ? { doc: { title: docTitle } } : {}),
        actor: 'author',
        ...(mcpHttp ? { mcp: mcpHttp } : {}),
        data,
      }),
      'utf8',
    );

  let data = makeData(fullChanges, false);
  if (envelopeBytes(data) <= MAX_OUTBOX_ENVELOPE_BYTES) return { data, truncated: false };

  let sliceLen = Math.min(fullChanges.length, MAX_OUTBOX_TRUNCATED_CHANGES);
  data = makeData(fullChanges.slice(0, sliceLen), true);
  while (sliceLen > 0 && envelopeBytes(data) > MAX_OUTBOX_ENVELOPE_BYTES) {
    sliceLen = Math.floor(sliceLen / 2);
    data = makeData(fullChanges.slice(0, sliceLen), true);
  }
  return { data, truncated: true };
}

export async function handleCopyApi({
  req,
  res,
  url,
  rawPath,
  isPublic,
  accessUser,
  getBridge,
  bridge: providedBridge = null,
  store: providedStore = null,
  activeSubmits = new Set(),
  copySources = [],
  worktreeBaseDir,
  execGit,
  execGh,
  mcpToken,
  mcpTokenPath,
  mcpHttp,
  kickOutbox,
  readBody,
  send,
  workspaceName,
  env = process.env,
}) {
  let bridge = providedBridge;
  let store = providedStore;
  let registry = null;

  async function ensureStore() {
    if (!store) {
      if (!bridge && typeof getBridge === 'function') bridge = await getBridge();
      store = bridge?.store() ?? null;
    }
    return store;
  }

  function ensureRegistry() {
    if (!registry) registry = buildCopyRegistry(copySources, { execGit });
    return registry;
  }

  async function resolveCatalog(catalogId) {
    const regMap = ensureRegistry();
    const reg = regMap.byCatalogId.get(catalogId);
    if (reg?.kind === 'structured') {
      const readRes = await reg.adapter.read();
      return {
        kind: 'structured',
        source: reg.source,
        adapter: reg.adapter,
        catalog: readRes.catalog,
        bytes: readRes.bytes,
        contentHash: readRes.content_hash,
        snapshot: null,
      };
    }
    const snapshot = getActiveCopySnapshot(store, catalogId);
    if (snapshot) {
      const catalog = safeJsonParse(snapshot.catalog_json, null);
      if (!catalog) throw Object.assign(new Error('Corrupt snapshot catalog'), { status: 500, code: 'INTERNAL' });
      const source = reg?.source ?? regMap.bySourceId.get(snapshot.source_key) ?? null;
      return {
        kind: 'snapshot',
        source,
        adapter: null,
        catalog,
        bytes: null,
        contentHash: snapshot.catalog_hash,
        snapshot,
      };
    }
    return null;
  }

  try {
    // 1. POST /api/copy/snapshots (loopback-only + Bearer auth BEFORE opening store or building registry)
    if (rawPath === '/api/copy/snapshots') {
      if (req.method !== 'POST') return send(res, 405, { error: 'Method not allowed' });
      // §5.2: Public host MUST unconditionally refuse snapshot submission (403).
      if (isPublic) return send(res, 403, { error: 'Snapshot submission is loopback only', code: 'PUBLIC_HOST_FORBIDDEN' });

      const expectedToken = await resolveExpectedMcpToken({ mcpToken, mcpTokenPath, env });
      if (!verifyBearerToken(req.headers.authorization, expectedToken)) {
        return send(res, 401, { error: 'A valid bearer token is required', code: 'AUTH_REQUIRED' }, { 'WWW-Authenticate': 'Bearer' });
      }

      if (!(await ensureStore())) return send(res, 404, { error: 'Not found' });

      const body = await readBody(req, MAX_COPY_SNAPSHOT_BYTES);
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        return send(res, 400, { error: 'Expected JSON object body', code: 'SCHEMA_INVALID' });
      }
      if (typeof body.source_key !== 'string' || !SOURCE_KEY_RE.test(body.source_key)) {
        return send(res, 400, { error: 'source_key must match /^[a-z0-9][a-z0-9_-]{0,63}$/', code: 'SCHEMA_INVALID' });
      }
      if (typeof body.repo_sha !== 'string' || body.repo_sha.length < 4 || body.repo_sha.length > 64) {
        return send(res, 400, { error: 'repo_sha is required (4..64 chars)', code: 'SCHEMA_INVALID' });
      }
      if (typeof body.author_agent !== 'string' || body.author_agent.trim().length === 0) {
        return send(res, 400, { error: 'author_agent is required', code: 'SCHEMA_INVALID' });
      }
      if (typeof body.idempotency_key !== 'string' || body.idempotency_key.length === 0 || body.idempotency_key.length > 256) {
        return send(res, 400, { error: 'idempotency_key is required (1..256 chars)', code: 'SCHEMA_INVALID' });
      }

      const validatedCatalog = validateSnapshotCatalog(body.catalog, { sourceKey: body.source_key });

      // Validate and stage optional screenshots before writing DB rows
      const stagedShots = [];
      if (body.screenshots !== undefined) {
        if (!Array.isArray(body.screenshots) || body.screenshots.length > MAX_SNAPSHOT_SHOTS_COUNT) {
          return send(res, 400, { error: `screenshots must be an array of at most ${MAX_SNAPSHOT_SHOTS_COUNT} items`, code: 'SCHEMA_INVALID' });
        }
        for (const item of body.screenshots) {
          if (!item || typeof item !== 'object' || typeof item.mime !== 'string' || typeof item.base64 !== 'string') {
            return send(res, 400, { error: 'Each screenshot must have mime and base64', code: 'SCHEMA_INVALID' });
          }
          if (!ALLOWED_SHOT_MIMES.has(item.mime)) {
            return send(res, 415, { error: `Unsupported screenshot MIME type: ${item.mime}`, code: 'UNSUPPORTED_MEDIA_TYPE' });
          }
          const bytes = Buffer.from(item.base64, 'base64');
          if (bytes.byteLength === 0) {
            return send(res, 400, { error: 'Screenshot payload is empty', code: 'SCHEMA_INVALID' });
          }
          if (bytes.byteLength > MAX_SNAPSHOT_SHOT_BYTES) {
            return send(res, 413, { error: `Screenshot exceeds ${MAX_SNAPSHOT_SHOT_BYTES} bytes`, code: 'TOO_LARGE' });
          }
          const detected = sniffCopyShotMime(bytes);
          if (!detected || detected !== item.mime) {
            return send(res, 415, { error: 'Screenshot bytes do not match declared raster MIME type', code: 'UNSUPPORTED_MEDIA_TYPE' });
          }
          const sha = sha256Hex(bytes);
          const shotId = `shot_${sha.slice(0, 16)}`;
          stagedShots.push({
            shot_ref: typeof item.shot_ref === 'string' ? item.shot_ref : null,
            shot_id: shotId,
            sha,
            mime: detected,
            bytes,
          });
        }
      }

      const shotsDir = path.join(store.paths.stateDir, 'copy-shots');
      for (const s of stagedShots) {
        writeContentAddressedShot(shotsDir, s.sha, s.bytes);
      }

      let result;
      transaction(store.db, () => {
        for (const s of stagedShots) {
          upsertCopyShot(store, {
            shot_id: s.shot_id,
            catalog_id: validatedCatalog.catalog_id,
            origin: 'snapshot',
            blob_ref: s.sha,
            mime: s.mime,
            byte_size: s.bytes.byteLength,
            sha256: s.sha,
          });
        }
        result = submitCopySnapshot(store, {
          catalog_id: validatedCatalog.catalog_id,
          source_key: body.source_key,
          repo_sha: body.repo_sha,
          catalog_json: JSON.stringify(validatedCatalog),
          submitted_by: body.author_agent,
          idempotency_key: body.idempotency_key,
        });
      });

      return send(res, 200, {
        snapshot_id: result.snapshot.snapshot_id,
        catalog_id: result.snapshot.catalog_id,
        created: result.created,
        superseded: result.superseded,
        shots: stagedShots.map((s) => ({
          ...(s.shot_ref ? { shot_ref: s.shot_ref } : {}),
          shot_id: s.shot_id,
          mime: s.mime,
          byte_size: s.bytes.byteLength,
        })),
      });
    }

    // 2. GET /api/copy/shots/:shotId (§5.3 strict containment, no-symlink, no-SVG, magic-number check)
    const shotMatch = rawPath.match(/^\/api\/copy\/shots\/([^/]+)$/);
    if (shotMatch) {
      if (req.method !== 'GET') return send(res, 405, { error: 'Method not allowed' });
      if (!(await ensureStore())) return send(res, 404, { error: 'Not found' });
      const shotId = shotMatch[1];
      if (!SHOT_ID_RE.test(shotId)) return send(res, 400, { error: 'Invalid shot_id', code: 'SCHEMA_INVALID' });

      const shot = getCopyShot(store, shotId);
      if (!shot) return send(res, 404, { error: 'Screenshot not found', code: 'NOT_FOUND' });

      let bytes;
      let expectedMime = shot.mime;

      if (shot.origin === 'repo') {
        const reg = ensureRegistry().byCatalogId.get(shot.catalog_id);
        const source = reg?.source ?? null;
        if (!source?.screenshots || !shot.rel_path) {
          return send(res, 404, { error: 'Screenshot source not registered', code: 'NOT_FOUND' });
        }
        const ext = path.extname(shot.rel_path).toLowerCase();
        const extMime = EXT_MIME.get(ext);
        if (!extMime) {
          return send(res, 415, { error: 'Unsupported image extension (only png, jpg, jpeg, webp allowed)', code: 'UNSUPPORTED_MEDIA_TYPE' });
        }

        const repoReal = realpathSync(source.repo);
        const shotsRel = checkRelativePath(source.screenshots);
        const shotsRoot = assertNoSymlinkSegmentsSync(repoReal, shotsRel);
        const shotsRootStat = lstatSync(shotsRoot, { throwIfNoEntry: false });
        if (!shotsRootStat || shotsRootStat.isSymbolicLink() || !shotsRootStat.isDirectory()) {
          return send(res, 404, { error: 'Screenshots directory not found', code: 'NOT_FOUND' });
        }
        const shotsRootReal = realpathSync(shotsRoot);
        if (!isInsideDir(repoReal, shotsRootReal)) {
          return send(res, 400, { error: 'Screenshots directory escapes repository root', code: 'PATH_TRAVERSAL' });
        }

        const fileRel = checkRelativePath(shot.rel_path);
        const target = assertNoSymlinkSegmentsSync(shotsRootReal, fileRel);
        const st = lstatSync(target, { throwIfNoEntry: false });
        if (!st) return send(res, 404, { error: 'Screenshot file not found', code: 'NOT_FOUND' });
        if (st.isSymbolicLink()) return send(res, 400, { error: 'Symlinks are not allowed', code: 'SYMLINK_FORBIDDEN' });
        if (!st.isFile()) return send(res, 404, { error: 'Screenshot is not a regular file', code: 'NOT_FOUND' });
        const targetReal = realpathSync(target);
        if (!isInsideDir(shotsRootReal, targetReal)) {
          return send(res, 400, { error: 'Screenshot escapes screenshots directory', code: 'PATH_TRAVERSAL' });
        }

        bytes = readRegularFileNoFollow(targetReal, MAX_REPO_SHOT_BYTES);
        const detected = sniffCopyShotMime(bytes);
        if (!detected || detected !== extMime || detected !== shot.mime) {
          return send(res, 415, { error: 'Image magic number does not match extension or declared MIME', code: 'UNSUPPORTED_MEDIA_TYPE' });
        }
        expectedMime = detected;
      } else {
        if (!shot.blob_ref || !SHA256_RE.test(shot.blob_ref)) {
          return send(res, 404, { error: 'Snapshot screenshot missing', code: 'NOT_FOUND' });
        }
        const shotsDir = path.join(store.paths.stateDir, 'copy-shots');
        const dirStat = lstatSync(shotsDir, { throwIfNoEntry: false });
        if (!dirStat || dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
          return send(res, 404, { error: 'Snapshot screenshot not found', code: 'NOT_FOUND' });
        }
        const shotsDirReal = realpathSync(shotsDir);
        const target = assertNoSymlinkSegmentsSync(shotsDirReal, shot.blob_ref);
        const st = lstatSync(target, { throwIfNoEntry: false });
        if (!st) return send(res, 404, { error: 'Snapshot screenshot not found', code: 'NOT_FOUND' });
        if (st.isSymbolicLink()) return send(res, 400, { error: 'Symlinks are not allowed', code: 'SYMLINK_FORBIDDEN' });
        if (!st.isFile()) return send(res, 404, { error: 'Screenshot is not a regular file', code: 'NOT_FOUND' });
        const targetReal = realpathSync(target);
        if (!isInsideDir(shotsDirReal, targetReal)) {
          return send(res, 400, { error: 'Screenshot escapes sidecar store', code: 'PATH_TRAVERSAL' });
        }

        bytes = readRegularFileNoFollow(targetReal, MAX_SNAPSHOT_SHOT_BYTES);
        const detected = sniffCopyShotMime(bytes);
        if (!detected || detected !== shot.mime) {
          return send(res, 415, { error: 'Image magic number does not match declared MIME', code: 'UNSUPPORTED_MEDIA_TYPE' });
        }
        expectedMime = detected;
      }

      res.writeHead(200, {
        'content-type': expectedMime,
        'content-length': bytes.byteLength,
        'x-content-type-options': 'nosniff',
        'content-security-policy': "default-src 'none'; img-src 'self'",
        'cache-control': 'private, max-age=300',
        'content-disposition': 'inline',
      });
      res.end(bytes);
      return;
    }

    // 3. GET /api/copy/catalogs
    if (rawPath === '/api/copy/catalogs') {
      if (req.method !== 'GET') return send(res, 405, { error: 'Method not allowed' });
      if (!(await ensureStore())) return send(res, 404, { error: 'Not found' });
      const items = [];
      const seen = new Set();

      for (const [catalogId, reg] of ensureRegistry().byCatalogId) {
        if (reg.kind !== 'structured') continue;
        seen.add(catalogId);
        let entryCount = 0;
        let locales = reg.source.locales ?? [];
        let base = null;
        let available = true;
        try {
          const readRes = await reg.adapter.read();
          entryCount = readRes.catalog.entries.length;
          locales = readRes.catalog.locales;
          base = readRes.catalog.base;
        } catch {
          available = false;
        }
        const draft = getDraftChangeSet(store, catalogId);
        const changes = draft ? listCopyChanges(store, draft.change_set_id) : [];
        const counts = summarizeChangeCounts(changes);
        items.push({
          catalog_id: catalogId,
          source_key: reg.source.id,
          label: reg.source.label,
          adapter: reg.source.adapter,
          entry_count: entryCount,
          changed_count: counts.changed,
          blocking_count: counts.blocking,
          warning_count: counts.warnings,
          locales,
          supports_pr: reg.adapter.capabilities.supports_pr,
          available,
          base,
        });
      }

      for (const snap of listCopySnapshots(store, { status: 'active', limit: 200 })) {
        if (seen.has(snap.catalog_id)) continue;
        seen.add(snap.catalog_id);
        const cat = safeJsonParse(snap.catalog_json, null);
        if (!cat) continue;
        const draft = getDraftChangeSet(store, snap.catalog_id);
        const changes = draft ? listCopyChanges(store, draft.change_set_id) : [];
        const counts = summarizeChangeCounts(changes);
        items.push({
          catalog_id: snap.catalog_id,
          source_key: snap.source_key,
          label: cat.label,
          adapter: 'snapshot',
          entry_count: Array.isArray(cat.entries) ? cat.entries.length : 0,
          changed_count: counts.changed,
          blocking_count: counts.blocking,
          warning_count: counts.warnings,
          locales: Array.isArray(cat.locales) ? cat.locales : [],
          supports_pr: false,
          available: true,
          base: {
            kind: 'snapshot',
            snapshot_id: snap.snapshot_id,
            repo_sha: snap.repo_sha,
            submitted_by: snap.submitted_by,
            submitted_at: snap.created_at,
          },
        });
      }

      return send(res, 200, { catalogs: items });
    }

    // 4. Routes scoped under /api/copy/catalogs/:catalogId...
    const catMatch = rawPath.match(/^\/api\/copy\/catalogs\/([^/]+)(\/.*)?$/);
    if (!catMatch) return send(res, 404, { error: 'Not found' });
    const catalogId = catMatch[1];
    const subPath = catMatch[2] ?? '';

    if (!CATALOG_ID_RE.test(catalogId)) {
      return send(res, 400, { error: 'Invalid catalog_id', code: 'SCHEMA_INVALID' });
    }

    // Acquire or check per-catalog in-flight submit lock synchronously BEFORE any await,
    // preventing concurrent PUT/DELETE/resolve/submit races during async readFromRef / commitAndOpenPr.
    const isSubmitPost = subPath === '/submit' && req.method === 'POST';
    const isDraftMutation =
      (subPath === '/changes' && req.method === 'PUT') ||
      (/^\/changes\/[^/]+$/.test(subPath) && req.method === 'DELETE') ||
      (subPath === '/conflicts/resolve' && req.method === 'POST');
    if ((isSubmitPost || isDraftMutation) && activeSubmits.has(catalogId)) {
      return send(res, 409, { error: 'Submit already in progress for this catalog', code: 'SUBMIT_IN_PROGRESS' });
    }
    if (isSubmitPost) activeSubmits.add(catalogId);

    try {
      if (!(await ensureStore())) return send(res, 404, { error: 'Not found' });
      const resolved = await resolveCatalog(catalogId);
      if (!resolved) {
        return send(res, 404, { error: 'Copy catalog not found', code: 'NOT_FOUND' });
      }

    // 4a. GET /api/copy/catalogs/:catalogId
    if (subPath === '') {
      if (req.method !== 'GET') return send(res, 405, { error: 'Method not allowed' });
      const groupParam = url.searchParams.get('group');
      const queryParam = url.searchParams.get('query')?.trim() ?? '';
      const onlyParam = url.searchParams.get('only');
      const cursorParam = url.searchParams.get('cursor');
      const limitParam = url.searchParams.get('limit');

      if (onlyParam !== null && onlyParam !== '' && !ALLOWED_ONLY.has(onlyParam)) {
        return send(res, 400, { error: 'Invalid only filter', code: 'SCHEMA_INVALID' });
      }
      let limit = 200;
      if (limitParam !== null && limitParam !== '') {
        const parsed = Number(limitParam);
        if (!Number.isInteger(parsed) || parsed < 1 || parsed > 1000) {
          return send(res, 400, { error: 'limit must be an integer 1..1000', code: 'SCHEMA_INVALID' });
        }
        limit = parsed;
      }
      let offset = 0;
      if (cursorParam !== null && cursorParam !== '') {
        if (!/^\d+$/.test(cursorParam)) {
          return send(res, 400, { error: 'Invalid cursor', code: 'SCHEMA_INVALID' });
        }
        offset = Number(cursorParam);
      }

      const metaRows = listCopyEntryMeta(store, catalogId);
      const mergedEntries = mergeMetaIntoEntries(resolved.catalog.entries, metaRows);
      const draftChangeSet = getDraftChangeSet(store, catalogId);
      const latestChangeSet = listCopyChangeSets(store, { catalog_id: catalogId, limit: 1 })[0] ?? null;
      const draftChanges = draftChangeSet ? listCopyChanges(store, draftChangeSet.change_set_id) : [];

      const changedIds = new Set(draftChanges.map((c) => c.entry_id));
      const blockingIds = new Set();
      const warningIds = new Set();
      for (const ch of draftChanges) {
        const chk = safeJsonParse(ch.check_json, null);
        if (chk?.blocking?.length) blockingIds.add(ch.entry_id);
        if (chk?.warnings?.length) warningIds.add(ch.entry_id);
      }

      let filtered = mergedEntries;
      if (groupParam !== null && groupParam !== '') {
        filtered = filtered.filter((e) => e.group === groupParam);
      }
      if (queryParam.length > 0) {
        filtered = filtered.filter((e) => entryMatchesQuery(e, queryParam));
      }
      if (onlyParam === 'changed') filtered = filtered.filter((e) => changedIds.has(e.id));
      else if (onlyParam === 'untranslated') filtered = filtered.filter(isEntryUntranslated);
      else if (onlyParam === 'stale') filtered = filtered.filter((e) => e.meta?.extractionState === 'stale');
      else if (onlyParam === 'blocking') filtered = filtered.filter((e) => blockingIds.has(e.id));
      else if (onlyParam === 'warnings') filtered = filtered.filter((e) => warningIds.has(e.id));

      const page = filtered.slice(offset, offset + limit);
      const nextCursor = offset + limit < filtered.length ? String(offset + limit) : null;
      const counts = summarizeChangeCounts(draftChanges);

      return send(res, 200, {
        catalog: { ...resolved.catalog, entries: page },
        total_entries: filtered.length,
        next_cursor: nextCursor,
        changes: draftChanges.map((c) => ({ ...c, check: safeJsonParse(c.check_json, null) })),
        meta: metaRows,
        shots: listCatalogShots(store, catalogId),
        change_set: latestChangeSet,
        draft_change_set: draftChangeSet,
        counts: { total: mergedEntries.length, ...counts },
      });
    }

    // 4b. PUT /api/copy/catalogs/:catalogId/changes
    if (subPath === '/changes') {
      if (req.method !== 'PUT') return send(res, 405, { error: 'Method not allowed' });
      const body = await readBody(req);
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        return send(res, 400, { error: 'Expected JSON object body', code: 'SCHEMA_INVALID' });
      }
      if (typeof body.entry_id !== 'string' || !ENTRY_ID_RE.test(body.entry_id)) {
        return send(res, 400, { error: 'Invalid entry_id', code: 'SCHEMA_INVALID' });
      }
      if (typeof body.locale !== 'string' || !LOCALE_RE.test(body.locale)) {
        return send(res, 400, { error: 'Invalid locale', code: 'SCHEMA_INVALID' });
      }
      if (body.before !== null && body.before !== undefined && typeof body.before !== 'string') {
        return send(res, 400, { error: 'before must be a string or null', code: 'SCHEMA_INVALID' });
      }
      if (typeof body.after !== 'string' || body.after.length > MAX_VALUE_CHARS) {
        return send(res, 400, { error: `after must be a string (max ${MAX_VALUE_CHARS} chars)`, code: 'SCHEMA_INVALID' });
      }
      if (typeof body.base_entry_hash !== 'string' || !SHA256_RE.test(body.base_entry_hash)) {
        return send(res, 400, { error: 'base_entry_hash must be a 64-char sha256 hex', code: 'SCHEMA_INVALID' });
      }
      const { formObj, formKey } = parseFormInput(body.form);

      const metaRows = listCopyEntryMeta(store, catalogId);
      const mergedEntries = mergeMetaIntoEntries(resolved.catalog.entries, metaRows);
      const entry = mergedEntries.find((e) => e.id === body.entry_id);
      if (!entry) return send(res, 404, { error: 'Copy entry not found', code: 'NOT_FOUND' });

      if (entry.entry_hash !== body.base_entry_hash) {
        return send(res, 409, {
          error: 'Entry changed since it was read',
          code: 'STALE_BASE_HASH',
          current_entry_hash: entry.entry_hash,
        });
      }

      // Derive authoritative baseline value from the verified server entry; reject client-supplied mismatch.
      const actualBefore = readEntryLocaleValue(entry, body.locale, formObj);
      const isImplicitSourceKeyMatch =
        actualBefore === null &&
        Boolean(entry.locales?.[body.locale]?.implicit_from_key) &&
        entry.sourceRef?.kind === 'xcstrings' &&
        body.before === entry.sourceRef.key;
      if (body.before !== undefined && body.before !== actualBefore && !isImplicitSourceKeyMatch) {
        return send(res, 409, {
          error: 'Entry value changed since it was read',
          code: 'STALE_BASE_HASH',
          current_value: actualBefore,
          current_entry_hash: entry.entry_hash,
        });
      }

      const check = validateCopyEdit(entry, {
        locale: body.locale,
        value: body.after,
        form: formObj,
        sourceLanguage: resolved.catalog.source_language,
      });

      let savedChange;
      let changeSet;
      transaction(store.db, () => {
        assertNotSubmitting(activeSubmits, catalogId);
        const draft = getOrCreateDraftChangeSet(store, {
          catalog_id: catalogId,
          adapter: resolved.catalog.adapter,
          base_kind: resolved.catalog.base.kind,
          base_ref: resolved.catalog.base.kind === 'file' ? resolved.catalog.base.content_hash : resolved.snapshot.snapshot_id,
          base_git_sha: resolved.catalog.base.kind === 'file' ? resolved.catalog.base.git_sha : resolved.snapshot.repo_sha,
        });
        changeSet = draft.change_set;
        const existingRow = store.db
          .prepare('SELECT before_value FROM state.copy_changes WHERE change_set_id = ? AND entry_id = ? AND locale = ? AND form = ?')
          .get(changeSet.change_set_id, body.entry_id, body.locale, formKey);
        const beforeVal = existingRow ? existingRow.before_value : actualBefore;
        savedChange = upsertCopyChange(store, {
          change_set_id: changeSet.change_set_id,
          entry_id: body.entry_id,
          locale: body.locale,
          form: formKey,
          before_value: beforeVal,
          after_value: body.after,
          base_entry_hash: body.base_entry_hash,
          source_ref_json: JSON.stringify(entry.sourceRef),
          check_json: JSON.stringify(check),
        });
        recordCopyEditEvent(store, {
          catalog_id: catalogId,
          change_set_id: changeSet.change_set_id,
          kind: 'edit',
          entry_id: body.entry_id,
          locale: body.locale,
          before_value: beforeVal,
          after_value: body.after,
          pairs_json: JSON.stringify(computeBlockEditPairs(beforeVal ?? '', body.after)),
          actor: 'author',
        });
      });

      return send(res, 200, {
        change_set_id: changeSet.change_set_id,
        change: { ...savedChange, check },
        check,
      });
    }

    // 4c. DELETE /api/copy/catalogs/:catalogId/changes/:entryId?locale&form
    const delMatch = subPath.match(/^\/changes\/([^/]+)$/);
    if (delMatch) {
      if (req.method !== 'DELETE') return send(res, 405, { error: 'Method not allowed' });
      const entryId = delMatch[1];
      if (!ENTRY_ID_RE.test(entryId)) return send(res, 400, { error: 'Invalid entry_id', code: 'SCHEMA_INVALID' });
      const locale = url.searchParams.get('locale');
      if (!locale || !LOCALE_RE.test(locale)) return send(res, 400, { error: 'Invalid or missing locale', code: 'SCHEMA_INVALID' });
      const { formKey } = parseFormInput(url.searchParams.get('form') ?? '');

      let draft = null;
      let deleted = false;
      transaction(store.db, () => {
        assertNotSubmitting(activeSubmits, catalogId);
        draft = getDraftChangeSet(store, catalogId);
        if (!draft) return;
        const existing = listCopyChanges(store, draft.change_set_id).find(
          (c) => c.entry_id === entryId && c.locale === locale && c.form === formKey,
        );
        deleted = deleteCopyChange(store, { change_set_id: draft.change_set_id, entry_id: entryId, locale, form: formKey });
        if (deleted) {
          recordCopyEditEvent(store, {
            catalog_id: catalogId,
            change_set_id: draft.change_set_id,
            kind: 'undo',
            entry_id: entryId,
            locale,
            before_value: existing?.after_value ?? null,
            after_value: existing?.before_value ?? null,
            pairs_json: JSON.stringify(computeBlockEditPairs(existing?.after_value ?? '', existing?.before_value ?? '')),
            actor: 'author',
          });
        }
      });

      return send(res, 200, { deleted, change_set_id: draft?.change_set_id ?? null });
    }

    // 4d. POST /api/copy/catalogs/:catalogId/plan
    if (subPath === '/plan') {
      if (req.method !== 'POST') return send(res, 405, { error: 'Method not allowed' });
      await readBody(req);
      const draft = getDraftChangeSet(store, catalogId);
      const changes = draft ? listCopyChanges(store, draft.change_set_id) : [];
      const counts = summarizeChangeCounts(changes);
      const entriesById = new Map(resolved.catalog.entries.map((e) => [e.id, e]));

      const changesSummary = changes.map((c) => ({
        entry_id: c.entry_id,
        label: entriesById.get(c.entry_id)?.label ?? c.entry_id,
        locale: c.locale,
        form: c.form || null,
        before: c.before_value,
        after: c.after_value,
        check: safeJsonParse(c.check_json, null),
      }));

      if (resolved.kind === 'structured') {
        const edits = changes.map((c) => {
          const formObj = parseFormFromDb(c.form);
          return {
            entry_id: c.entry_id,
            locale: c.locale,
            ...(formObj ? { form: formObj } : {}),
            before: c.before_value,
            after: c.after_value,
          };
        });
        const plan = await resolved.adapter.plan(edits, {
          content_hash: resolved.contentHash,
          bytes: resolved.bytes,
        });
        return send(res, 200, {
          catalog_id: catalogId,
          change_set_id: draft?.change_set_id ?? null,
          adapter: resolved.catalog.adapter,
          before_hash: plan.before_hash,
          after_hash: plan.after_hash,
          patch_count: plan.patches.length,
          changed_count: counts.changed,
          blocking_count: counts.blocking,
          warning_count: counts.warnings,
          can_submit: counts.blocking === 0 && counts.changed > 0,
          patches: plan.patches,
          changes: changesSummary,
        });
      }

      return send(res, 200, {
        catalog_id: catalogId,
        change_set_id: draft?.change_set_id ?? null,
        adapter: 'snapshot',
        snapshot_id: resolved.snapshot.snapshot_id,
        repo_sha: resolved.snapshot.repo_sha,
        changed_count: counts.changed,
        blocking_count: counts.blocking,
        warning_count: counts.warnings,
        can_submit: counts.blocking === 0 && counts.changed > 0,
        changes: changesSummary,
      });
    }

    // 4e. POST /api/copy/catalogs/:catalogId/submit
    if (subPath === '/submit') {
      if (req.method !== 'POST') return send(res, 405, { error: 'Method not allowed' });
      const body = await readBody(req);
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        return send(res, 400, { error: 'Expected JSON object body', code: 'SCHEMA_INVALID' });
      }
      if (body.confirmed !== true) {
        return send(res, 403, { error: 'Explicit confirmation (confirmed: true) is required', code: 'READ_ONLY_SOURCE' });
      }
      const mode = body.mode;
      if (mode !== 'pr' && mode !== 'webhook') {
        return send(res, 400, { error: 'mode must be "pr" or "webhook"', code: 'SCHEMA_INVALID' });
      }
      if (body.change_set_id !== undefined && (typeof body.change_set_id !== 'string' || !CHANGE_SET_ID_RE.test(body.change_set_id))) {
        return send(res, 400, { error: 'Invalid change_set_id', code: 'SCHEMA_INVALID' });
      }
      const baseBranch = resolved.source?.github?.base ?? 'main';
      if (body.branch !== undefined) {
        if (typeof body.branch === 'string' && body.branch.trim() === baseBranch) {
          return send(res, 400, { error: 'Target PR branch must not equal the base branch', code: 'READ_ONLY_SOURCE' });
        }
        if (!isValidSubmitBranch(body.branch)) {
          return send(res, 400, { error: 'Invalid branch name (must be a valid bragi/ git ref other than main/master/base, max 200 chars)', code: 'SCHEMA_INVALID' });
        }
      }
      if (body.existing_pr_number !== undefined && (!Number.isSafeInteger(body.existing_pr_number) || body.existing_pr_number < 1)) {
        return send(res, 400, { error: 'existing_pr_number must be a positive integer', code: 'SCHEMA_INVALID' });
      }

      let changeSet = null;
      if (body.change_set_id) {
        const found = getCopyChangeSet(store, body.change_set_id);
        changeSet = found && found.catalog_id === catalogId ? found : null;
      } else {
        changeSet = getDraftChangeSet(store, catalogId);
      }
      if (!changeSet) return send(res, 404, { error: 'No active copy change set found', code: 'NOT_FOUND' });
      if (changeSet.status !== 'draft' && changeSet.status !== 'failed') {
        return send(res, 409, { error: `Change set is already ${changeSet.status}`, code: 'INVALID_STATE' });
      }

      const changes = listCopyChanges(store, changeSet.change_set_id);
      if (changes.length === 0) {
        return send(res, 400, { error: 'Change set has no changes to submit', code: 'EMPTY_CHANGE_SET' });
      }

      // Re-validate every change and enforce §5.2 / §6.2 blocking 422 gate.
      const metaRows = listCopyEntryMeta(store, catalogId);
      const mergedEntries = mergeMetaIntoEntries(resolved.catalog.entries, metaRows);
      const entriesById = new Map(mergedEntries.map((e) => [e.id, e]));
      const blockingDiagnostics = [];
      let totalWarnings = 0;

      for (const ch of changes) {
        const storedCheck = safeJsonParse(ch.check_json, null);
        const entry = entriesById.get(ch.entry_id);
        let check = storedCheck;
        if (entry) {
          check = validateCopyEdit(entry, {
            locale: ch.locale,
            value: ch.after_value,
            form: parseFormFromDb(ch.form),
            sourceLanguage: resolved.catalog.source_language,
          });
        }
        if (Array.isArray(check?.blocking) && check.blocking.length > 0) {
          for (const diag of check.blocking) {
            blockingDiagnostics.push({ entry_id: ch.entry_id, locale: ch.locale, form: ch.form || null, ...diag });
          }
        }
        if (Array.isArray(check?.warnings)) totalWarnings += check.warnings.length;
      }

      if (blockingDiagnostics.length > 0) {
        return send(res, 422, {
          error: 'Cannot submit while blocking diagnostics remain',
          code: 'BLOCKING_DIAGNOSTICS',
          blocking: blockingDiagnostics,
        });
      }

      const note = typeof body.note === 'string' && body.note.trim() ? body.note.trim().slice(0, 2000) : null;

      if (mode === 'pr') {
        if (resolved.kind !== 'structured') {
          return send(res, 400, { error: 'Snapshot catalogs must submit via webhook mode', code: 'SCHEMA_INVALID' });
        }
        // §1.4 / §5.2: CMS public host requires verified Cloudflare Access owner email match.
        if (isPublic && !(typeof accessUser?.email === 'string' && accessUser.email.length > 0)) {
          return send(res, 403, { error: 'Verified Cloudflare Access identity required for PR submission', code: 'AUTH_REQUIRED' });
        }

        const branch = typeof body.branch === 'string' && body.branch.trim()
          ? body.branch.trim()
          : formatDefaultBranch(resolved.source.id);
        if (branch === baseBranch) {
          return send(res, 400, { error: 'Target PR branch must not equal the base branch', code: 'READ_ONLY_SOURCE' });
        }
        const title = typeof body.title === 'string' && body.title.trim()
          ? body.title.trim().slice(0, 200)
          : `copy: update ${resolved.source.label} (${changes.length})`;

        // Snapshot the draft changes digest before awaiting readFromRef so the CAS transaction
        // rejects any out-of-band modification to copy_changes with 409 STALE_DRAFT.
        const expectedDigest = changesDigest(changes);

        // Fetch upstream base ref and perform entry-level 3-way conflict detection (§3.1.6)
        const upstream = await resolved.adapter.readFromRef(baseBranch, { fetch: true, execGit });
        const baseCatalog = buildBaseCatalogFromChanges(upstream.catalog, changes);
        const edits = changes.map((c) => {
          const formObj = parseFormFromDb(c.form);
          return {
            entry_id: c.entry_id,
            locale: c.locale,
            ...(formObj ? { form: formObj } : {}),
            before: c.before_value,
            after: c.after_value,
          };
        });

        const threeWay = detectThreeWayConflicts(edits, { baseCatalog, currentCatalog: upstream.catalog });
        if (threeWay.has_conflicts) {
          return send(res, 409, {
            error: '3-way conflict detected against upstream base branch',
            code: 'CONFLICT',
            conflicts: threeWay.conflicts,
            base_ref: changeSet.base_ref,
            current_hash: upstream.content_hash,
          });
        }

        // Atomic CAS transition draft/failed -> submitted inside a transaction before invoking commitAndOpenPr.
        transaction(store.db, () => {
          const latest = getCopyChangeSet(store, changeSet.change_set_id);
          if (!latest || (latest.status !== 'draft' && latest.status !== 'failed')) {
            throw Object.assign(new Error(`Change set is already ${latest?.status ?? 'missing'}`), { status: 409, code: 'INVALID_STATE' });
          }
          const currentChanges = listCopyChanges(store, changeSet.change_set_id);
          if (changesDigest(currentChanges) !== expectedDigest) {
            throw Object.assign(new Error('Draft changes were modified while preparing submission'), { status: 409, code: 'STALE_DRAFT' });
          }
          transitionCopyChangeSet(store, {
            change_set_id: changeSet.change_set_id,
            to: 'submitted',
            mode: 'pr',
            note,
            branch,
          });
        });

        if (threeWay.applicable.length === 0) {
          const done = transitionCopyChangeSet(store, {
            change_set_id: changeSet.change_set_id,
            to: 'written_back',
            result_json: JSON.stringify({ applied: [], skipped: threeWay.skipped.map((e) => e.entry_id) }),
          });
          recordCopyEditEvent(store, {
            catalog_id: catalogId,
            change_set_id: changeSet.change_set_id,
            kind: 'written_back',
            pairs_json: '[]',
            actor: 'author',
          });
          return send(res, 200, { change_set: done, pr: null, skipped: threeWay.skipped.length });
        }

        let pr;
        try {
          const writePlan = await resolved.adapter.plan(threeWay.applicable, {
            content_hash: upstream.content_hash,
            bytes: upstream.bytes,
          });
          const prBodyLines = [
            `Updated ${threeWay.applicable.length} UI copy entries in \`${resolved.adapter.file_rel}\` via Bragi.`,
            ...(note ? ['', note] : []),
          ];
          pr = await resolved.adapter.commitAndOpenPr(writePlan, {
            branch,
            base: baseBranch,
            startRef: upstream.git_sha ?? `origin/${baseBranch}`,
            fetchBase: false,
            title,
            body: prBodyLines.join('\n'),
            confirmed: true,
            ...(body.existing_pr_number !== undefined ? { existingPrNumber: body.existing_pr_number } : {}),
            worktreeBaseDir: worktreeBaseDir ?? defaultCopyWorktreeBaseDir(env),
            execGit,
            execGh,
          });
        } catch (err) {
          const mapped = mapErrorStatus(err);
          try {
            transitionCopyChangeSet(store, {
              change_set_id: changeSet.change_set_id,
              to: 'failed',
              result_json: JSON.stringify({ error: mapped.message, code: mapped.code }),
            });
          } catch {
            // Preserve the original submit error even if recording the failed state throws.
          }
          return send(res, mapped.status, { error: mapped.message, code: mapped.code });
        }

        const done = transitionCopyChangeSet(store, {
          change_set_id: changeSet.change_set_id,
          to: 'written_back',
          branch: pr.branch,
          pr_number: pr.number,
          pr_url: pr.url,
          result_json: JSON.stringify({
            applied: threeWay.applicable.map((e) => e.entry_id),
            skipped: threeWay.skipped.map((e) => e.entry_id),
            commit_sha: pr.commit_sha,
          }),
        });
        recordCopyEditEvent(store, {
          catalog_id: catalogId,
          change_set_id: changeSet.change_set_id,
          kind: 'submit',
          pairs_json: '[]',
          actor: 'author',
        });
        recordCopyEditEvent(store, {
          catalog_id: catalogId,
          change_set_id: changeSet.change_set_id,
          kind: 'written_back',
          pairs_json: '[]',
          actor: 'author',
        });
        return send(res, 200, { change_set: done, pr });
      }

      // mode === 'webhook' (§4.5 Outbox v2 copy.submitted)
      const wsName = !looksLikePath(workspaceName) ? workspaceName : 'bragi';
      const workspace = { id: bridge.workspaceKey(), name: wsName };
      const docTitle = !looksLikePath(resolved.catalog.label) ? resolved.catalog.label : undefined;

      const { data, truncated } = buildWebhookPayloadWithTruncation({
        catalogId,
        workspace,
        docTitle,
        mcpHttp,
        changeSet,
        adapter: resolved.catalog.adapter,
        source: resolved.source,
        snapshot: resolved.snapshot,
        note,
        changes,
        entriesById,
        warningCount: totalWarnings,
      });

      let updatedChangeSet;
      let webhookResult;
      transaction(store.db, () => {
        const priorSubmits = store.db
          .prepare(`SELECT COUNT(*) AS n FROM state.copy_edit_events WHERE change_set_id = ? AND kind = 'submit'`)
          .get(changeSet.change_set_id);
        const attemptNo = Number(priorSubmits?.n ?? 0) + 1;

        updatedChangeSet = transitionCopyChangeSet(store, {
          change_set_id: changeSet.change_set_id,
          to: 'submitted',
          mode: 'webhook',
          note,
        });
        webhookResult = enqueueWebhookEvent(store, {
          event: 'copy.submitted',
          doc_id: catalogId,
          workspace,
          ...(docTitle ? { doc: { title: docTitle } } : {}),
          actor: 'author',
          ...(mcpHttp ? { mcp: mcpHttp } : {}),
          idempotency_key: webhookIdempotencyKey({
            event: 'copy.submitted',
            change_set_id: changeSet.change_set_id,
            attempt_no: attemptNo,
          }),
          data,
        });
        recordCopyEditEvent(store, {
          catalog_id: catalogId,
          change_set_id: changeSet.change_set_id,
          kind: 'submit',
          pairs_json: '[]',
          actor: 'author',
        });
      });

      kickOutbox?.();
      return send(res, 200, { change_set: updatedChangeSet, webhook: webhookResult, truncated });
    }

    // 4f. GET /api/copy/catalogs/:catalogId/conflicts
    if (subPath === '/conflicts') {
      if (req.method !== 'GET') return send(res, 405, { error: 'Method not allowed' });
      const draft = getDraftChangeSet(store, catalogId);
      const changes = draft ? listCopyChanges(store, draft.change_set_id) : [];
      if (changes.length === 0) {
        return send(res, 200, { conflicted: false, conflicts: [], applicable_count: 0, skipped_count: 0, current_hash: resolved.contentHash });
      }

      let currentCatalog = resolved.catalog;
      let currentHash = resolved.contentHash;
      if (resolved.kind === 'structured' && url.searchParams.get('ref') === 'upstream') {
        const baseBranch = resolved.source.github?.base ?? 'main';
        const upstream = await resolved.adapter.readFromRef(baseBranch, { fetch: true, execGit });
        currentCatalog = upstream.catalog;
        currentHash = upstream.content_hash;
      }

      const baseCatalog = buildBaseCatalogFromChanges(currentCatalog, changes);
      const edits = changes.map((c) => {
        const formObj = parseFormFromDb(c.form);
        return {
          entry_id: c.entry_id,
          locale: c.locale,
          ...(formObj ? { form: formObj } : {}),
          before: c.before_value,
          after: c.after_value,
        };
      });
      const threeWay = detectThreeWayConflicts(edits, { baseCatalog, currentCatalog });
      return send(res, 200, {
        conflicted: threeWay.has_conflicts,
        conflicts: threeWay.conflicts,
        applicable_count: threeWay.applicable.length,
        skipped_count: threeWay.skipped.length,
        current_hash: currentHash,
      });
    }

    // 4g. POST /api/copy/catalogs/:catalogId/conflicts/resolve
    if (subPath === '/conflicts/resolve') {
      if (req.method !== 'POST') return send(res, 405, { error: 'Method not allowed' });
      const body = await readBody(req);
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        return send(res, 400, { error: 'Expected JSON object body', code: 'SCHEMA_INVALID' });
      }
      const items = Array.isArray(body.resolutions) ? body.resolutions : [body];
      if (items.length === 0) return send(res, 400, { error: 'At least one resolution is required', code: 'SCHEMA_INVALID' });

      assertNotSubmitting(activeSubmits, catalogId);
      const draft = getDraftChangeSet(store, catalogId);
      if (!draft) return send(res, 404, { error: 'No active draft change set', code: 'NOT_FOUND' });

      let currentCatalog = resolved.catalog;
      if (resolved.kind === 'structured' && body.ref === 'upstream') {
        const baseBranch = resolved.source.github?.base ?? 'main';
        const upstream = await resolved.adapter.readFromRef(baseBranch, { fetch: true, execGit });
        currentCatalog = upstream.catalog;
      }
      const metaRows = listCopyEntryMeta(store, catalogId);
      const mergedEntries = mergeMetaIntoEntries(currentCatalog.entries, metaRows);
      const entriesById = new Map(mergedEntries.map((e) => [e.id, e]));

      for (const item of items) {
        if (!item || typeof item !== 'object') return send(res, 400, { error: 'Invalid resolution item', code: 'SCHEMA_INVALID' });
        if (typeof item.entry_id !== 'string' || !ENTRY_ID_RE.test(item.entry_id)) {
          return send(res, 400, { error: 'Invalid entry_id', code: 'SCHEMA_INVALID' });
        }
        if (typeof item.locale !== 'string' || !LOCALE_RE.test(item.locale)) {
          return send(res, 400, { error: 'Invalid locale', code: 'SCHEMA_INVALID' });
        }
        if (!ALLOWED_RESOLUTIONS.has(item.resolution)) {
          return send(res, 400, { error: 'resolution must be adopt_external, keep_author, or manual', code: 'SCHEMA_INVALID' });
        }
        if (item.resolution === 'manual' && (typeof item.merged_value !== 'string' || item.merged_value.length > MAX_VALUE_CHARS)) {
          return send(res, 400, { error: 'merged_value is required for manual resolution', code: 'SCHEMA_INVALID' });
        }
        parseFormInput(item.form);
      }

      transaction(store.db, () => {
        assertNotSubmitting(activeSubmits, catalogId);
        const currentDraft = getCopyChangeSet(store, draft.change_set_id);
        if (!currentDraft || currentDraft.status !== 'draft') {
          throw Object.assign(new Error('No active draft change set'), { status: 404, code: 'NOT_FOUND' });
        }
        const existingChanges = listCopyChanges(store, draft.change_set_id);
        for (const item of items) {
          const { formObj, formKey } = parseFormInput(item.form);
          const existing = existingChanges.find(
            (c) => c.entry_id === item.entry_id && c.locale === item.locale && c.form === formKey,
          );
          const currentEntry = entriesById.get(item.entry_id);
          const theirs = currentEntry ? readEntryLocaleValue(currentEntry, item.locale, formObj) : null;

          if (item.resolution === 'adopt_external') {
            deleteCopyChange(store, { change_set_id: draft.change_set_id, entry_id: item.entry_id, locale: item.locale, form: formKey });
            recordCopyEditEvent(store, {
              catalog_id: catalogId,
              change_set_id: draft.change_set_id,
              kind: 'conflict_resolved',
              entry_id: item.entry_id,
              locale: item.locale,
              before_value: existing?.after_value ?? null,
              after_value: theirs,
              pairs_json: JSON.stringify(computeBlockEditPairs(existing?.after_value ?? '', theirs ?? '')),
              actor: 'external',
            });
            continue;
          }

          if (!currentEntry) {
            throw Object.assign(new Error('Entry was deleted upstream; use adopt_external to drop this change'), { status: 409, code: 'DELETED_UPSTREAM' });
          }

          if (item.resolution === 'keep_author' && !existing) {
            throw Object.assign(new Error('No existing draft change to keep for this entry/locale/form'), { status: 409, code: 'NO_DRAFT_CHANGE' });
          }

          const nextAfter = item.resolution === 'manual' ? item.merged_value : existing.after_value;
          const check = validateCopyEdit(currentEntry, {
            locale: item.locale,
            value: nextAfter,
            form: formObj,
            sourceLanguage: currentCatalog.source_language,
          });
          upsertCopyChange(store, {
            change_set_id: draft.change_set_id,
            entry_id: item.entry_id,
            locale: item.locale,
            form: formKey,
            before_value: theirs,
            after_value: nextAfter,
            base_entry_hash: currentEntry.entry_hash,
            source_ref_json: JSON.stringify(currentEntry.sourceRef),
            check_json: JSON.stringify(check),
          });
          recordCopyEditEvent(store, {
            catalog_id: catalogId,
            change_set_id: draft.change_set_id,
            kind: 'conflict_resolved',
            entry_id: item.entry_id,
            locale: item.locale,
            before_value: theirs,
            after_value: nextAfter,
            pairs_json: JSON.stringify(computeBlockEditPairs(theirs ?? '', nextAfter)),
            actor: 'author',
          });
        }
      });

      const updatedChanges = listCopyChanges(store, draft.change_set_id);
      const baseAfter = buildBaseCatalogFromChanges(currentCatalog, updatedChanges);
      const editsAfter = updatedChanges.map((c) => {
        const formObj = parseFormFromDb(c.form);
        return {
          entry_id: c.entry_id,
          locale: c.locale,
          ...(formObj ? { form: formObj } : {}),
          before: c.before_value,
          after: c.after_value,
        };
      });
      const remaining = detectThreeWayConflicts(editsAfter, { baseCatalog: baseAfter, currentCatalog });
      return send(res, 200, { resolved: true, remaining_conflicts: remaining.conflicts });
    }

    // 4h. PUT /api/copy/catalogs/:catalogId/meta/:entryId
    const metaMatch = subPath.match(/^\/meta\/([^/]+)$/);
    if (metaMatch) {
      if (req.method !== 'PUT') return send(res, 405, { error: 'Method not allowed' });
      const entryId = metaMatch[1];
      if (!ENTRY_ID_RE.test(entryId)) return send(res, 400, { error: 'Invalid entry_id', code: 'SCHEMA_INVALID' });
      if (!resolved.catalog.entries.some((e) => e.id === entryId)) {
        return send(res, 404, { error: 'Copy entry not found', code: 'NOT_FOUND' });
      }
      const body = await readBody(req);
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        return send(res, 400, { error: 'Expected JSON object body', code: 'SCHEMA_INVALID' });
      }

      const existing = listCopyEntryMeta(store, catalogId).find((m) => m.entry_id === entryId) ?? null;

      let groupId = existing?.group_id ?? null;
      if (body.group_id !== undefined) {
        if (body.group_id !== null && (typeof body.group_id !== 'string' || body.group_id.length > 100)) {
          return send(res, 400, { error: 'group_id must be a string (max 100 chars) or null', code: 'SCHEMA_INVALID' });
        }
        groupId = body.group_id;
      }

      let maxCharsJson = existing?.max_chars_json ?? null;
      const rawMaxChars = body.max_chars_json !== undefined ? body.max_chars_json : body.maxChars;
      if (rawMaxChars !== undefined) {
        if (rawMaxChars === null) {
          maxCharsJson = null;
        } else {
          const parsed = typeof rawMaxChars === 'string' ? safeJsonParse(rawMaxChars, null) : rawMaxChars;
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            return send(res, 400, { error: 'max_chars_json must be a JSON object mapping locale -> positive integer', code: 'SCHEMA_INVALID' });
          }
          for (const [loc, lim] of Object.entries(parsed)) {
            if (!LOCALE_RE.test(loc) || !Number.isInteger(lim) || lim < 1 || lim > 2000) {
              return send(res, 400, { error: `Invalid maxChars entry for ${loc}`, code: 'SCHEMA_INVALID' });
            }
          }
          maxCharsJson = JSON.stringify(parsed);
        }
      }

      let shotId = existing?.shot_id ?? null;
      if (body.shot_id !== undefined) {
        if (body.shot_id === null) {
          shotId = null;
        } else if (typeof body.shot_id !== 'string' || !SHOT_ID_RE.test(body.shot_id)) {
          return send(res, 400, { error: 'Invalid shot_id', code: 'SCHEMA_INVALID' });
        } else {
          if (!getCopyShot(store, body.shot_id)) {
            return send(res, 404, { error: 'Referenced shot_id not found', code: 'NOT_FOUND' });
          }
          shotId = body.shot_id;
        }
      }

      let shotRectJson = existing?.shot_rect_json ?? null;
      const rawRect = body.shot_rect_json !== undefined ? body.shot_rect_json : body.shotRect;
      if (rawRect !== undefined) {
        if (rawRect === null) {
          shotRectJson = null;
        } else {
          const parsed = typeof rawRect === 'string' ? safeJsonParse(rawRect, null) : rawRect;
          if (!isValidShotRect(parsed)) {
            return send(res, 400, { error: 'shot_rect_json must be a valid normalized rect or shot_id rect map', code: 'SCHEMA_INVALID' });
          }
          shotRectJson = JSON.stringify(parsed);
        }
      }

      let note = existing?.note ?? null;
      if (body.note !== undefined) {
        if (body.note !== null && (typeof body.note !== 'string' || body.note.length > 2000)) {
          return send(res, 400, { error: 'note must be a string (max 2000 chars) or null', code: 'SCHEMA_INVALID' });
        }
        note = body.note;
      }

      const saved = upsertCopyEntryMeta(store, {
        catalog_id: catalogId,
        entry_id: entryId,
        group_id: groupId,
        max_chars_json: maxCharsJson,
        shot_id: shotId,
        shot_rect_json: shotRectJson,
        note,
      });
      return send(res, 200, { meta: saved });
    }

    return send(res, 404, { error: 'Not found' });
    } finally {
      if (isSubmitPost) activeSubmits.delete(catalogId);
    }
  } catch (error) {
    const mapped = mapErrorStatus(error);
    return send(res, mapped.status, {
      error: mapped.message,
      code: mapped.code,
      ...(mapped.issues ? { issues: mapped.issues } : {}),
    });
  }
}
