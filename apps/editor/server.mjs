import { agents, channelList, changeChannel, lessons, lessonAgent } from './onboarding.mjs';
import http from 'node:http';
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { existsSync, mkdirSync, promises as fs, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { brotliCompressSync, gzipSync } from 'node:zlib';
import { createAccessVerifier } from './access.mjs';
import { handleOpenDeepLink, isOpenDeepLinkPath } from './open-deeplink.mjs';
import { handleCopyApi } from './copy-api.mjs';
import { checkFinishWebhook, createFinishedEvent, createOutboxWorker, createSecretResolver, describeWebhooks, ensureLegacyEnvEndpoint, importLegacyOutboxes, listPendingOutboxes, saveWebhookEndpoint, sendOutboxEvent, validateWebhookUrl } from './webhook-outbox.mjs';
import { buildOnFinishPayload, dispatchOnFinishWebhook, resolveOnFinishWebhookConfig, safeErrorCode } from './on-finish-webhook.mjs';
import { handleReviewApi, hasActiveReviews, reviewSections } from './review.mjs';
import { handleEditsApi, hasActiveEdits } from './edits.mjs';
import { handleAskApi, hasActiveAsks } from './ask.mjs';
import { atomicWrite, atomicWriteOnce } from './atomic.mjs';
import { judgmentBrief } from './brief.mjs';
import { invalidatePreparedContext } from './context-cache.mjs';
import { createActivityLog } from './activity.mjs';
import { checkOrigin, createDraft, duplicateDraft, isLatestVersion, originPath, placeDrafts, plainDrafts, renameDraft, reopen, serialized, signedSync, slugFor, syncWorkspace, titleFor, workspaceSignature, writeBack } from './plain.mjs';
import { createStoreBridge, resolveStoreDir } from './store-bridge.mjs';
import { createRunIndex } from './run-index.mjs';
import { commitFile, gitStatusSummary, pushCurrentBranch, pushRefusal, pushState } from './git.mjs';
import { FrontmatterError, frontRevision, inferWorkspaceSchema, parseFrontmatter, patchFrontmatter, splitFrontmatter } from './frontmatter.mjs';
import { listScoped } from './scope.mjs';
import { mcpLaunch, mcpRegister, mcpStatus, mcpUnregister } from './mcp-register.mjs';
import { agentStatus, AGENTS, applyAgent, applyAgentSettings, applyHygiene, applyLocation, applyScope, applySetup, applyWorkspace, hygieneStatus, inspectFolder, listWorkspaces, previewScope, removeWorkspace, savedFolderProblem, setupFacts, validateSetupAgent } from './setup.mjs';
import { normalizeAgentEnv, resolveProviderSettings } from './providers/settings.mjs';
import { registry, resolveDistill } from './providers/registry.mjs';
import { ACCOUNTS, brokerBackend, createSecretStore, defaultSecrets, desktopChannel, useSecrets } from './secrets.mjs';
import { hasActiveDistill, judgmentsProposalsDir, keepAdoptedEvidence, proposalEvidence, readJudgments, startDistill } from './judgments.mjs';
import { normalizeSourceForApi } from './provenance.mjs';
import { ProviderError, failureFields } from './providers/errors.mjs';
import { compactRow } from './src/compact-rows.mjs';
import { enrichedPath, findCli, clearEditorOriginFile, createDecision, createGhGraphql, createLocalFsAdapter, decodeRunKey, DEFAULT_HYGIENE, detectDialectProfile, effectiveArchiveState, encodeRunKey, defaultLedgerDir, loadLedger, retireDecision, adoptProposal, createExample, loadExamples, retireExample, restoreExample, examplesDirFor, SCOPES, rejectProposal, loadProposals, proposalsDirFor, defaultDraftsRoot, defaultTaskNotesDir, loadSettings, ConfigError, today, findEditorRun, readLiveEditorOrigin, scanDrafts, searchIndex, setArchived, sha256Hex, SOURCE_ERROR_STATUS, SourceError, threeWayBlockDiff, writeEditorOriginFile } from '@wle/core';
import { BragiToolError, generateUlid, readPackageVersion, replayDeadOutboxEvents, setWebhookEndpointEnabled } from '@wle/core';
// Where an agent woken by review.requested reads the article back: Bragi's Streamable HTTP MCP (apps/mcp --http). No token.
const MCP_HTTP = { http_url: 'http://127.0.0.1:4328/mcp', server_name: 'writing-local-editor' };
const REVIEW_KINDS = ['copy-review', 'fact-check', 'section-review'];

const root = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT ?? 4317);
const MAX_BODY = 2 * 1024 * 1024;

export function revisionFor(state, suggestions = []) {
  return createHash('sha256').update(JSON.stringify({ markdown: state.markdown, notes: state.notes, suggestions })).digest('hex');
}

function safeId(id) {
  return /^[a-z0-9-]{1,64}$/.test(id);
}

// The desktop shell sets BRAGI_DESKTOP_TOKEN and puts the same value in a cookie of its own window, so other local
// programs and browser tabs that reach 127.0.0.1:<port> are refused.
function hasDesktopCookie(header, token) {
  const expected = Buffer.from(token);
  for (const part of (header ?? '').split(';')) {
    const [name, ...rest] = part.trim().split('=');
    if (name !== 'bragi_desktop') continue;
    const given = Buffer.from(rest.join('='));
    if (given.length === expected.length && timingSafeEqual(given, expected)) return true;
  }
  return false;
}

function inside(parent, child) {
  return child === parent || child.startsWith(parent + path.sep);
}

async function loadTargets(runDir, plainRoot = null) {
  const listing = JSON.parse(await fs.readFile(path.join(runDir, 'editor-targets.json'), 'utf8'));
  if (!Array.isArray(listing.targets)) throw new Error('editor-targets.json must contain targets');
  const targets = new Map();
  for (const target of listing.targets) {
    if (!safeId(target.id) || targets.has(target.id) || typeof target.title !== 'string' || typeof target.medium !== 'string' || typeof target.version !== 'string') throw new Error('Invalid target');
    if (typeof target.source !== 'string' || path.isAbsolute(target.source) || target.source.split(/[\\/]/).includes('..')) throw new Error(`Unsafe source for ${target.id}`);
    const source = await fs.realpath(path.resolve(runDir, target.source));
    if (!inside(runDir, source)) throw new Error(`Source outside run for ${target.id}`);
    // A plain workspace's images sit next to the writer's own file, anywhere inside the workspace.
    if (target.origin !== undefined) {
      if (!plainRoot) throw new Error(`Unexpected origin for ${target.id}`);
      checkOrigin(target.origin);
      // A file deleted or renamed since keeps its saved draft openable; images then resolve where it was, and finish
      // reports that the file could not be written.
      const origin = await originPath(plainRoot, target.origin).catch(error => { if (error.code === 'ENOENT') return path.join(plainRoot, target.origin); throw error; });
      targets.set(target.id, { ...target, source, assetBase: path.dirname(origin), assetRoot: plainRoot });
    } else targets.set(target.id, { ...target, source });
  }
  return targets;
}

function targetById(targets, id) {
  if (!safeId(id)) return null;
  return targets.get(id) ?? null;
}

async function realpathAllowMissing(target) {
  // Resolve the nearest existing ancestor so reads never have to create directories.
  const rest = [];
  let cur = target;
  for (;;) {
    try { return path.join(await fs.realpath(cur), ...rest.reverse()); }
    catch (error) {
      if (error.code !== 'ENOENT') throw error;
      const parent = path.dirname(cur);
      if (parent === cur) throw error;
      rest.push(path.basename(cur)); cur = parent;
    }
  }
}

async function draftFiles(runDir, id, { create = false } = {}) {
  const dir = path.join(runDir, '05_final', 'editor', id);
  if (create) await fs.mkdir(dir, { recursive: true });
  const real = await realpathAllowMissing(dir);
  if (!inside(runDir, real)) throw new Error('Editor path outside run');
  return { dir: real, markdown: path.join(real, 'nat-final.md'), notes: path.join(real, 'nat-notes.json'), suggestions: path.join(real, 'suggestions.json'), finished: path.join(real, 'finished.json'), split: path.join(real, 'nat-final.split.json') };
}

// Obsidian YAML front matter is metadata, not prose: keep it out of the editor and re-attach it byte-for-byte on write.
export const splitFront = splitFrontmatter;

async function readSource(target) {
  const raw = await fs.readFile(target.source, 'utf8');
  return { raw, ...splitFront(raw) };
}

// nat-final.md is the front matter followed by the text. A text that starts with a line break would read back as part of
// the front matter (and the front matter's revision would move with it), so where a read would cut the file elsewhere, the
// cut is kept beside it, tied to the file's bytes.
async function writeDraftText(files, front, body) {
  const text = front + body;
  if (splitFront(text).front === front) await fs.rm(files.split, { force: true });
  else await atomicWrite(files.split, JSON.stringify({ front: front.length, sha256: createHash('sha256').update(text).digest('hex') }) + '\n');
  await atomicWrite(files.markdown, text);
}

async function readDraftText(files) {
  const text = await fs.readFile(files.markdown, 'utf8');
  let cut = null;
  try { cut = JSON.parse(await fs.readFile(files.split, 'utf8')); } catch (error) { if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error; }
  if (Number.isInteger(cut?.front) && cut.front <= text.length && cut.sha256 === createHash('sha256').update(text).digest('hex')) {
    const front = text.slice(0, cut.front);
    if (front === '' || splitFront(front).front === front) return { front, body: text.slice(cut.front) };
  }
  return splitFront(text);
}

async function currentDraft(runDir, target) {
  const files = await draftFiles(runDir, target.id);
  for (const file of [files.markdown, files.notes, files.suggestions, files.finished, files.split]) {
    try { if (!inside(runDir, await fs.realpath(file))) throw new Error('Draft path outside run'); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  const source = await readSource(target);
  let saved = null, notes = null;
  try { saved = await readDraftText(files); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  try { notes = JSON.parse(await fs.readFile(files.notes, 'utf8')); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  // A draft whose front matter alone was edited has nat-final.md (that front matter over the source text) but no notes.
  const state = { markdown: saved ? saved.body : source.body, notes: saved && notes ? notes : [] };
  // The front matter as it stands: the saved draft's once one exists, so every later write keeps an edit made to it.
  const front = saved ? saved.front : source.front;
  let suggestions = [];
  try { suggestions = JSON.parse(await fs.readFile(files.suggestions, 'utf8')); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  if (!validateSuggestions(suggestions)) throw new Error('Invalid saved suggestions');
  // The revision names the text: an edit to the front matter alone leaves it as it was.
  const revision = state.markdown === source.body && state.notes.length === 0 && suggestions.length === 0 && !(saved && notes) ? sourceRevision(target, state.markdown) : revisionFor(state, suggestions);
  let finishedRecord = null;
  const finished = await exists(files.finished);
  if (finished) {
    try { finishedRecord = JSON.parse(await fs.readFile(files.finished, 'utf8')); } catch { /* unreadable finish metadata still counts as finished */ }
  }
  return { files, state, front, suggestions, revision, finished, finishedRecord };
}

// A plain workspace refreshes an unedited snapshot when its file changes, so its untouched revision names the text it
// holds: a save based on the old text then fails instead of landing on the new one.
const sourceRevision = (target, markdown) => (target.origin ? `source:${createHash('sha256').update(markdown).digest('hex').slice(0, 16)}` : 'source');

async function exists(file) {
  try { await fs.access(file); return true; } catch { return false; }
}

async function validateState(state) {
  if (!state || typeof state.markdown !== 'string' || !Array.isArray(state.notes)) return false;
  if (Buffer.byteLength(state.markdown, 'utf8') > MAX_BODY) return false;
  return state.notes.every(n => n && typeof n.id === 'string' && typeof n.body === 'string' && Number.isInteger(n.anchor?.blockIndex) && typeof n.anchor?.text === 'string');
}

function validateSuggestions(suggestions) {
  // An opened proposal the writer typed in is `adopted`, with the words now in the text as `current`.
  const status = item => ['pending', 'invalid'].includes(item.status) ? item.current === undefined : item.status === 'adopted' && typeof item.current === 'string' && item.current !== '';
  return Array.isArray(suggestions) && suggestions.length <= 500 && suggestions.every(item => item && typeof item.id === 'string' && item.id.trim() && typeof item.quote === 'string' && item.quote && typeof item.replacement === 'string' && status(item)) && new Set(suggestions.map(item => item.id)).size === suggestions.length;
}

async function writeState(files, state, front = '', suggestions = []) {
  await writeDraftText(files, front, state.markdown);
  await atomicWrite(files.notes, JSON.stringify(state.notes, null, 2) + '\n');
  await atomicWrite(files.suggestions, JSON.stringify(suggestions, null, 2) + '\n');
}

// Saving and finishing share one queue, so a save never lands under a finish record that names other text.
export async function saveDraftIfCurrent(runDir, target, state, baseRevision, suggestions, frontUpdate, onSaved = null) {
  return serialized(() => saveNow(runDir, target, state, baseRevision, suggestions, frontUpdate, onSaved));
}

async function saveNow(runDir, target, state, baseRevision, suggestions, frontUpdate, onSaved = null) {
  const current = await currentDraft(runDir, target);
  if (current.finished) throw Object.assign(new Error('Already finished'), { status: 409 });
  if (baseRevision !== current.revision) return frontUpdate ? { saved: false, revision: current.revision, frontRevision: frontRevision(current.front) } : { saved: false, revision: current.revision };
  const nextSuggestions = suggestions ?? current.suggestions;
  if (!validateSuggestions(nextSuggestions)) throw Object.assign(new Error('Invalid suggestions'), { status: 400 });
  let nextFront = current.front;
  if (frontUpdate && frontUpdate.front !== undefined) {
    if (typeof frontUpdate.front !== 'string' || Buffer.byteLength(frontUpdate.front, 'utf8') > MAX_BODY) {
      throw Object.assign(new Error('Invalid front matter'), { status: 400 });
    }
    if (frontUpdate.front !== current.front) {
      if (frontUpdate.baseFrontRevision !== undefined && frontUpdate.baseFrontRevision !== frontRevision(current.front)) {
        return { saved: false, revision: current.revision, frontRevision: frontRevision(current.front) };
      }
      if (frontUpdate.front !== '' && (splitFrontmatter(frontUpdate.front + 'x').front !== frontUpdate.front || parseFrontmatter(frontUpdate.front).status !== 'ok')) {
        throw new FrontmatterError('Invalid front matter', 422);
      }
      nextFront = frontUpdate.front;
    }
  }
  const files = await draftFiles(runDir, target.id, { create: true });
  await writeState(files, state, nextFront, nextSuggestions);
  invalidatePreparedContext(runDir, target.id);
  if (typeof onSaved === 'function') {
    await onSaved({
      files,
      beforeFront: current.front,
      beforeBody: current.state.markdown,
      afterFront: nextFront,
      afterBody: state.markdown,
      frontChanged: nextFront !== current.front,
      bodyChanged: state.markdown !== current.state.markdown,
    });
  }
  const revision = revisionFor(state, nextSuggestions);
  return frontUpdate ? { saved: true, revision, frontRevision: frontRevision(nextFront) } : { saved: true, revision };
}

function response(res, status, value, headers = {}) {
  const body = Buffer.from(JSON.stringify(value));
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': body.length, 'cache-control': 'no-store', ...headers });
  res.end(body);
}

// Today in Japan, as YYYY-MM-DD (the date a decision is retired on).
const localDate = () => today();

async function readBody(req, limit = MAX_BODY) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw Object.assign(new Error('Body too large'), { status: 413 });
    chunks.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { throw Object.assign(new Error('Invalid JSON'), { status: 400 }); }
}

function blockDiffCounts(source, markdown) {
  const blocks = text => text.split(/\n\s*\n/).map(s => s.trim().replace(/^#{1,6}\s+|^>\s?|^[-*+]\s+|^\d+\.\s+/gm, '').replace(/[*_`\[\]()]/g, '').trim()).filter(Boolean);
  const a = blocks(source), b = blocks(markdown), rows = Array.from({ length: a.length + 1 }, () => Array(b.length + 1).fill(0));
  for (let i = a.length - 1; i >= 0; i--) for (let j = b.length - 1; j >= 0; j--) rows[i][j] = a[i] === b[j] ? rows[i + 1][j + 1] + 1 : Math.max(rows[i + 1][j], rows[i][j + 1]);
  const common = rows[0][0];
  return { changedBlocks: Math.max(a.length, b.length) - common, unchanged: common };
}

function changedCount(source, markdown) {
  return blockDiffCounts(source, markdown).changedBlocks;
}

// Images: an article refers to them by a path relative to its source file. Reads stay inside the run; uploads go to
// images/ next to the source, are never overwritten, and must really be the raster type they claim (no SVG).
const IMAGE_TYPES = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp' };
const MAX_IMAGE = 4 * 1024 * 1024;
const MAX_IMAGE_BODY = Math.ceil(MAX_IMAGE * 4 / 3) + 256 * 1024;

export function sniffImage(bytes) {
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'png';
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'jpg';
  if (bytes.length >= 6 && /^GIF8[79]a$/.test(bytes.subarray(0, 6).toString('latin1'))) return 'gif';
  if (bytes.length >= 12 && bytes.subarray(0, 4).toString('latin1') === 'RIFF' && bytes.subarray(8, 12).toString('latin1') === 'WEBP') return 'webp';
  return null;
}

function imageBaseName(name) {
  const stem = String(name ?? '').replace(/\.[^.]*$/, '').normalize('NFKC').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);
  return stem || 'image';
}

// Zenn articles name pictures `/images/<name>`. In CMS mode the file is in the article folder (the parent of
// editor-run-vN): figures/ first, then images/, then the run's own 05_final/images/. In a plain workspace it is in
// the article's own images/ folder or the workspace root's images/. A bare file name only: no folders, no dots.
const SITE_IMAGE_TYPES = { ...IMAGE_TYPES, svg: 'image/svg+xml' };
const SITE_IMAGE = /^\/images\/([^/\\\0?#]+)$/;

async function siteImageFile(runDir, target, relPath) {
  const name = SITE_IMAGE.exec(relPath)?.[1];
  if (!name || name.startsWith('.') || !SITE_IMAGE_TYPES[path.extname(name).slice(1).toLowerCase()]) return null;
  const roots = [];
  if (target.assetRoot) {
    if (target.assetBase) roots.push([target.assetRoot, path.join(target.assetBase, 'images')]);
    const rootImages = path.join(target.assetRoot, 'images');
    if (!roots.some(([, dir]) => dir === rootImages)) roots.push([target.assetRoot, rootImages]);
  } else {
    if (/^editor-run-v[1-9]\d*$/.test(path.basename(runDir))) {
      const article = path.dirname(runDir);
      roots.push([article, path.join(article, 'figures')], [article, path.join(article, 'images')]);
    }
    roots.push([runDir, path.join(path.dirname(target.source), 'images')]);
  }
  for (const [limit, dir] of roots) {
    try {
      const realLimit = await fs.realpath(limit);
      const real = await fs.realpath(path.join(dir, name));
      if (!inside(realLimit, real)) continue;
      // Bragi's own state and hidden folders are not part of a plain workspace's pictures.
      if (target.assetRoot && path.relative(realLimit, real).split(path.sep).some(part => part.startsWith('.'))) continue;
      if ((await fs.stat(real)).isFile()) return real;
    } catch { /* try the next folder */ }
  }
  return null;
}

async function serveSiteImage(res, runDir, target, relPath) {
  const real = await siteImageFile(runDir, target, relPath);
  if (!real) return response(res, 404, { error: 'Not found' });
  const ext = path.extname(relPath).slice(1).toLowerCase();
  const bytes = await fs.readFile(real);
  // An SVG is served only as a picture: the sandbox CSP and nosniff keep any script in it from running.
  if (ext === 'svg' ? !/<svg[\s>]/i.test(bytes.subarray(0, 4096).toString('utf8')) : !sniffImage(bytes)) return response(res, 404, { error: 'Not found' });
  res.writeHead(200, { 'content-type': SITE_IMAGE_TYPES[ext], 'content-length': bytes.length, 'cache-control': 'private, max-age=300', 'x-content-type-options': 'nosniff', 'content-security-policy': "default-src 'none'; sandbox" });
  return res.end(bytes);
}

// The file a relative image path names, or null: inside the run (or the plain workspace), and a raster type by name.
async function assetFile(runDir, target, relPath) {
  if (!relPath || relPath.includes('\0') || path.isAbsolute(relPath) || relPath.split('/').some(part => part === '' || part === '.')) return null;
  if (!IMAGE_TYPES[path.extname(relPath).slice(1).toLowerCase()]) return null;
  let real;
  try { real = await fs.realpath(path.resolve(target.assetBase ?? path.dirname(target.source), relPath)); } catch { return null; }
  if (!inside(target.assetRoot ?? runDir, real)) return null;
  // Bragi's own state is not part of a plain workspace's pictures.
  if (target.assetRoot && path.relative(target.assetRoot, real).split(path.sep).some(part => part.startsWith('.'))) return null;
  return real;
}

async function serveAsset(res, runDir, target, relPath) {
  if (relPath.startsWith('/images/')) return serveSiteImage(res, runDir, target, relPath);
  const real = await assetFile(runDir, target, relPath);
  if (!real) return response(res, 404, { error: 'Not found' });
  const ext = path.extname(relPath).slice(1).toLowerCase();
  const bytes = await fs.readFile(real);
  if (!sniffImage(bytes)) return response(res, 404, { error: 'Not found' });
  res.writeHead(200, { 'content-type': IMAGE_TYPES[ext], 'content-length': bytes.length, 'cache-control': 'private, max-age=300', 'x-content-type-options': 'nosniff', 'content-security-policy': "default-src 'none'; sandbox" });
  return res.end(bytes);
}

const MAX_VISION_IMAGE = 5 * 1024 * 1024;

/**
 * The picture an article's image source names, for the agent to look at: `{ mediaType, data }` (base64) or null. It
 * reads only what the asset route would serve, raster files only (no SVG), up to 5MB. A URL is never fetched.
 */
export async function readImageAsset(runDir, target, src) {
  const value = typeof src === 'string' ? src.trim() : '';
  if (!value || /^[a-z][a-z0-9+.-]*:/i.test(value) || value.startsWith('//')) return null;
  try {
    const real = value.startsWith('/images/') ? await siteImageFile(runDir, target, value) : await assetFile(runDir, target, value.replace(/^(\.\/)+/, '').split(/[?#]/)[0]);
    if (!real) return null;
    const stat = await fs.stat(real);
    if (!stat.isFile() || stat.size > MAX_VISION_IMAGE) return null;
    const bytes = await fs.readFile(real);
    const kind = sniffImage(bytes);
    return kind ? { mediaType: IMAGE_TYPES[kind], data: bytes.toString('base64') } : null;
  } catch { return null; }
}

async function saveAsset(runDir, target, body) {
  if (typeof body?.data !== 'string' || typeof body?.name !== 'string') throw Object.assign(new Error('Invalid image'), { status: 400 });
  const bytes = Buffer.from(body.data, 'base64');
  if (!bytes.length || bytes.length > MAX_IMAGE) throw Object.assign(new Error('Image too large'), { status: 413 });
  const kind = sniffImage(bytes);
  if (!kind) throw Object.assign(new Error('Unsupported image'), { status: 415 });
  const base = target.assetBase ?? path.dirname(target.source);
  // The folder the images go in is checked before anything is created in it.
  let realBase;
  try { realBase = await fs.realpath(base); } catch { throw Object.assign(new Error('Image folder not found'), { status: 409 }); }
  if (!inside(target.assetRoot ?? runDir, realBase)) throw new Error('Image folder outside run');
  const dir = path.join(realBase, 'images');
  await fs.mkdir(dir, { recursive: true });
  const realDir = await fs.realpath(dir);
  if (!inside(target.assetRoot ?? runDir, realDir)) throw new Error('Image folder outside run');
  const stamp = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  for (let attempt = 0; attempt < 5; attempt++) {
    const file = `${imageBaseName(body.name)}-${stamp}-${randomUUID().slice(0, 6)}.${kind}`;
    if (await atomicWriteOnce(path.join(realDir, file), bytes)) return { src: `images/${file}` };
  }
  throw new Error('Could not name the image');
}

async function writeStashFile(dir, runDir, prefix, content, notes = null, suggestions = null) {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  let markdownFile = `${prefix}-${stamp}.md`;
  while (await exists(path.join(dir, markdownFile))) {
    markdownFile = `${prefix}-${stamp}-${randomUUID().slice(0, 8)}.md`;
  }
  const full = path.join(dir, markdownFile);
  await atomicWrite(full, content);
  const paths = [path.relative(runDir, full).split(path.sep).join('/')];
  if (notes !== null) {
    const notesFile = markdownFile.replace(/\.md$/, '.notes.json');
    const notesFull = path.join(dir, notesFile);
    await atomicWrite(notesFull, JSON.stringify(notes, null, 2) + '\n');
    paths.push(path.relative(runDir, notesFull).split(path.sep).join('/'));
  }
  if (Array.isArray(suggestions) && suggestions.length > 0) {
    const suggestionsFile = markdownFile.replace(/\.md$/, '.suggestions.json');
    const suggestionsFull = path.join(dir, suggestionsFile);
    await atomicWrite(suggestionsFull, JSON.stringify(suggestions, null, 2) + '\n');
    paths.push(path.relative(runDir, suggestionsFull).split(path.sep).join('/'));
  }
  return paths;
}

async function updateRunOrigin(runDir, targetId, originSha256, title) {
  const targetsFile = path.join(runDir, 'editor-targets.json');
  const listing = JSON.parse(await fs.readFile(targetsFile, 'utf8'));
  if (!Array.isArray(listing.targets)) throw new Error('Invalid editor-targets.json');
  for (const item of listing.targets) {
    if (item && item.id === targetId) {
      item.originSha256 = originSha256;
      if (title !== undefined) item.title = title;
    }
  }
  await atomicWrite(targetsFile, JSON.stringify(listing, null, 2) + '\n');
}

async function readLiveOrigin(plainRoot, relPath, scope) {
  const dialectProfile = scope?.kind === 'obsidian' ? 'obsidian' : detectDialectProfile(plainRoot);
  const adapter = createLocalFsAdapter({
    rootPath: plainRoot,
    dialectProfile,
    scope: scope?.folders != null ? { folders: scope.folders } : undefined,
  });
  try {
    const read = await adapter.read(relPath);
    return { exists: true, bytes: read.bytes, text: Buffer.from(read.bytes).toString('utf8'), hash: read.content_hash };
  } catch (error) {
    if (error instanceof SourceError && error.code === 'NOT_FOUND') {
      return { exists: false, bytes: null, text: '', hash: null };
    }
    throw error;
  }
}

const HASH_HEX_RE = /^[0-9a-f]{64}$/;

// A text_patch proposal from the sidecar store, as GET lists it and the editor sends it back.
const isStoreProposal = item => Boolean(item) && typeof item === 'object' && item.source === 'store_proposal';
const STORE_ITEM_STATUSES = ['pending', 'adopted', 'invalid', 'accepted', 'rejected'];
const validStoreItem = item => typeof item.id === 'string' && item.id.trim() !== '' && item.id.length <= 200 && STORE_ITEM_STATUSES.includes(item.status);

/** Resolves one store proposal for this draft; a refusal (409: not pending) or a store error is reported, never thrown. */
function resolveStoreProposal({ storeBridge, target, editMeta, proposalId, decision, reason, beforeText, afterText, durableRef }) {
  const meta = editMeta();
  try {
    storeBridge.resolvePatchProposal({
      ...meta, proposalId, decision, reason, beforeText, afterText, durableRef,
      appliedHash: decision === 'accepted' ? sha256Hex(afterText) : null,
      docMeta: { title: target.title, slug: meta.slug },
    });
    return { id: proposalId, decision, resolved: true };
  } catch (error) {
    if (error?.status !== 409) console.warn(`store proposal ${proposalId}: ${error?.message ?? error}`);
    return { id: proposalId, decision, resolved: false, status: error?.status === 409 ? 409 : 503, error: error?.status === 409 ? error.message : 'Store unavailable' };
  }
}

// One run's API (everything under /api/targets and /api/drafts). `apiPath` is the path with any /r/<key> prefix removed.
async function handleRun({ req, res, url, apiPath, runDir, targets, runId, workspace, webhookUrl, webhookSecret, webhookEnabled, webhookFetch, onFinish = null, reviewOptions }) {
  const edits = await handleEditsApi({ req, res, apiPath, runDir, targets, ...reviewOptions });
  if (edits !== false) return edits;
  // 「尋ねる」 gets the readers only, never saveDraft: a question cannot change the draft.
  const asked = await handleAskApi({ req, res, apiPath, runDir, targets, currentDraft, readBody, send: response, briefFor: reviewOptions.briefFor, readImage: reviewOptions.readImage });
  if (asked !== false) return asked;
  if (apiPath.startsWith('/api/reviews')) {
    const reviewed = await handleReviewApi({ req, res, apiPath, runDir, targets, ...reviewOptions });
    if (reviewed !== false) return reviewed;
  }
  if (req.method === 'GET' && apiPath === '/api/targets') {
    const items = [];
    for (const target of targets.values()) items.push({ id: target.id, title: target.title, medium: target.medium, version: target.version, finished: (await currentDraft(runDir, target)).finished });
    return response(res, 200, items, { 'x-editor-run-id': runId, 'x-editor-workspace': workspace });
  }
  const assetMatch = apiPath.match(/^\/api\/drafts\/([^/]+)\/assets$/);
  if (assetMatch) {
    const target = targetById(targets, decodeURIComponent(assetMatch[1]));
    if (!target) return response(res, 404, { error: 'Unknown target' });
    // The source path rides in ?src= so that ../ segments reach the server instead of being collapsed by the URL.
    if (req.method === 'GET') return serveAsset(res, runDir, target, url.searchParams.get('src') ?? '');
    if (req.method === 'POST') {
      if ((await currentDraft(runDir, target)).finished) return response(res, 409, { error: 'Already finished' });
      return response(res, 200, await saveAsset(runDir, target, await readBody(req, MAX_IMAGE_BODY)));
    }
    return response(res, 404, { error: 'Not found' });
  }
  const match = apiPath.match(/^\/api\/drafts\/([^/]+)(?:\/(fork|finish|judgments|active-judgments|reopen|frontmatter|conflict|resolve-conflict|proposals|request-review)(?:\/([^/]+)\/resolve)?)?$/);
  if (apiPath.startsWith('/api/') && !match && req.method === 'GET') return response(res, 404, { error: 'Not found' });
  if (!match) return false;
  // proposals/<id>/resolve is the only path with a third part.
  if ((match[2] === 'proposals') !== (match[3] !== undefined)) return response(res, 404, { error: 'Not found' });
  const id = decodeURIComponent(match[1]);
  const target = targetById(targets, id);
  if (!target) return response(res, 404, { error: 'Unknown target' });
  const storeBridge = reviewOptions.storeBridge ?? null;
  const bridgeBase = reviewOptions.draftsRoot ?? path.dirname(runDir);
  const durableRefFor = file => path.relative(bridgeBase, file).split(path.sep).join('/');
  const editMeta = () => ({
    relativePath: target.origin ?? path.relative(reviewOptions.bridgeRoot ?? bridgeBase, target.source).split(path.sep).join('/'),
    slug: target.origin ? slugFor(target.origin) : reviewOptions.slug,
    runRef: `${runId}:${target.id}`,
  });
  if (req.method === 'GET' && !match[2]) {
    if (storeBridge) {
      const reconcileKey = `${runDir}:${target.id}`;
      if (!reviewOptions.reconciledRuns.has(reconcileKey)) {
        const files = await draftFiles(runDir, target.id);
        if (await exists(files.markdown)) {
          await serialized(async () => {
            if (reviewOptions.reconciledRuns.has(reconcileKey)) return;
            if (!(await exists(files.markdown))) return;
            if (!inside(runDir, await fs.realpath(files.markdown))) throw new Error('Draft path outside run');
            const [rawDraft, latestSrc] = await Promise.all([fs.readFile(files.markdown), readSource(target)]);
            const rec = storeBridge.reconcileEditLog({
              ...editMeta(),
              durableRef: durableRefFor(files.markdown),
              currentText: rawDraft.toString('utf8'),
              currentHash: sha256Hex(rawDraft),
              previousText: latestSrc.raw,
            });
            if (rec !== undefined) reviewOptions.reconciledRuns.add(reconcileKey);
          });
        }
      }
    }
    const draft = await currentDraft(runDir, target);
    const src = await readSource(target);
    const reopenable = draft.finished && Boolean(reviewOptions.plainRoot && target.origin) && await isLatestVersion(runDir);
    const plainDraft = reviewOptions.plainRoot && target.origin ? { slug: slugFor(target.origin), origin: target.origin, filename: path.posix.basename(target.origin), folder: path.posix.dirname(target.origin) === '.' ? '' : path.posix.dirname(target.origin) } : null;
    // In a GitHub range: an unfinished text may be given a commit message, and a finished one says what has not been sent.
    const github = reviewOptions.github && Boolean(target.origin);
    // Pending text_patch proposals from the sidecar store wait beside the editor's own; suggestions.json keeps an id first.
    let suggestions = draft.suggestions;
    if (storeBridge && !draft.finished) {
      const known = new Set(suggestions.map(item => item.id));
      suggestions = [...suggestions, ...storeBridge.listPendingPatchProposals(editMeta()).filter(item => !known.has(item.id))];
    }
    const writeBack = draft.finished && draft.finishedRecord?.writeBack && typeof draft.finishedRecord.writeBack === 'object' ? draft.finishedRecord.writeBack : null;
    return response(res, 200, { target: { id: target.id, title: target.title, medium: target.medium, version: target.version }, sourceMarkdown: src.body, state: draft.state, suggestions, revision: draft.revision, finished: draft.finished, ...(writeBack && { writeBack }), ...(reopenable && { reopenable }), ...(plainDraft && { plainDraft }), ...(github && (draft.finished ? { git: await pushState(reviewOptions.plainRoot, { env: reviewOptions.gitEnv }) } : { commitNote: true })) }, { 'x-editor-run-id': runId, 'x-editor-workspace': workspace });
  }
  if (req.method === 'PUT' && !match[2]) {
    const body = await readBody(req);
    // Store proposals ride in the same list as the editor's suggestions but live in SQLite: they are never written to
    // suggestions.json, and the ones the writer took or left are resolved there once the save has landed.
    const incoming = Array.isArray(body.suggestions) ? body.suggestions : null;
    const storeItems = incoming ? incoming.filter(isStoreProposal) : [];
    const fileSuggestions = incoming ? incoming.filter(item => !isStoreProposal(item)) : body.suggestions;
    const decisions = storeItems.filter(item => item.status === 'accepted' || item.status === 'rejected');
    if (!await validateState(body.state) || typeof body.baseRevision !== 'string' || (fileSuggestions !== undefined && !validateSuggestions(fileSuggestions)) || !storeItems.every(validStoreItem) || (body.front !== undefined && typeof body.front !== 'string') || (body.baseFrontRevision !== undefined && typeof body.baseFrontRevision !== 'string')) return response(res, 400, { error: 'Invalid state' });
    const frontUpdate = body.front !== undefined ? { front: body.front, baseFrontRevision: body.baseFrontRevision } : undefined;
    const resolved = [];
    const onSaved = storeBridge ? ({ files, beforeFront, beforeBody, afterFront, afterBody, frontChanged, bodyChanged }) => {
      const beforeText = beforeFront + beforeBody;
      const afterText = afterFront + afterBody;
      const durableRef = durableRefFor(files.markdown);
      // The change this save carries is logged once: as the accept_patch of the first accepted proposal that really
      // resolves, else (none did, or none was accepted) as the save it is. A refused resolution never loses the edit.
      let carried = false;
      for (const item of decisions) {
        const offer = item.status === 'accepted' && bodyChanged && !carried;
        const outcome = resolveStoreProposal({ storeBridge, target, editMeta, proposalId: item.id, decision: item.status, beforeText: offer ? beforeText : afterText, afterText, durableRef });
        if (offer && outcome.resolved) carried = true;
        resolved.push(outcome);
      }
      if ((frontChanged || bodyChanged) && !carried) {
        storeBridge.recordEdit({ ...editMeta(), kind: frontChanged && !bodyChanged ? 'frontmatter' : 'save', beforeText, afterText, durableRef });
      }
    } : null;
    let saved;
    try { saved = await saveDraftIfCurrent(runDir, target, body.state, body.baseRevision, fileSuggestions, frontUpdate, onSaved); }
    catch (error) { if (error instanceof FrontmatterError) return response(res, error.status, { error: error.message, code: 'invalid_frontmatter' }); throw error; }
    if (!saved.saved) return response(res, 409, { revision: saved.revision, ...(saved.frontRevision !== undefined && { frontRevision: saved.frontRevision }) });
    return response(res, 200, { revision: saved.revision, ...(saved.frontRevision !== undefined && { frontRevision: saved.frontRevision }), ...(resolved.length > 0 && { proposals: resolved }) });
  }
  if (match[2] === 'proposals') {
    if (!storeBridge) return response(res, 404, { error: 'Not found' });
    if (req.method !== 'POST') return response(res, 405, { error: 'Method not allowed' });
    let proposalId;
    try { proposalId = decodeURIComponent(match[3]); } catch { return response(res, 400, { error: "Invalid proposal id" }); }
    const body = await readBody(req);
    if (!['accepted', 'rejected'].includes(body?.decision)) return response(res, 400, { error: 'decision must be accepted or rejected' });
    if (typeof body.baseRevision !== 'string' || !body.baseRevision) return response(res, 400, { error: 'baseRevision is required' });
    if (body.reason !== undefined && (typeof body.reason !== 'string' || body.reason.length > 1000)) return response(res, 400, { error: 'Invalid reason' });
    return serialized(async () => {
      const draft = await currentDraft(runDir, target);
      if (draft.finished) return response(res, 409, { error: 'Already finished' });
      if (body.baseRevision !== draft.revision) return response(res, 409, { error: 'Draft revision changed', revision: draft.revision });
      // A store that cannot be read now is a passing failure (503), not a proposal already decided (409).
      let pending;
      try { pending = storeBridge.listPendingPatchProposals(editMeta(), { strict: true }); }
      catch (error) { return response(res, error.status ?? 503, { error: error.message }); }
      const proposal = pending.find(item => item.id === proposalId);
      if (!proposal) return response(res, 409, { error: 'Proposal is not pending' });
      const files = await draftFiles(runDir, id, { create: true });
      const beforeText = draft.front + draft.state.markdown;
      if (body.decision === 'rejected') {
        const outcome = resolveStoreProposal({ storeBridge, target, editMeta, proposalId, decision: 'rejected', reason: body.reason, beforeText, afterText: beforeText, durableRef: durableRefFor(files.markdown) });
        return response(res, outcome.resolved ? 200 : outcome.status, { ...outcome, revision: draft.revision });
      }
      // The proposal's words go in where its quote is, in the text only (a proposal never reaches the front matter).
      const at = draft.state.markdown.indexOf(proposal.quote);
      if (at === -1) return response(res, 409, { error: 'The quoted words are no longer in the text', code: 'quote_missing' });
      if (draft.state.markdown.indexOf(proposal.quote, at + 1) !== -1) return response(res, 409, { error: 'The quoted words occur more than once', code: 'quote_not_unique' });
      const nextState = { ...draft.state, markdown: draft.state.markdown.slice(0, at) + proposal.replacement + draft.state.markdown.slice(at + proposal.quote.length) };
      const afterText = draft.front + nextState.markdown;
      const hadDraft = await exists(files.markdown);
      await writeState(files, nextState, draft.front, draft.suggestions);
      const outcome = resolveStoreProposal({ storeBridge, target, editMeta, proposalId, decision: 'accepted', reason: body.reason, beforeText, afterText, durableRef: durableRefFor(files.markdown) });
      if (!outcome.resolved) {
        // Not resolved after all (another writer got there first): the text goes back to what it was.
        if (hadDraft) await writeState(files, draft.state, draft.front, draft.suggestions);
        else for (const file of [files.markdown, files.notes, files.split, ...(draft.suggestions.length ? [] : [files.suggestions])]) await fs.rm(file, { force: true });
        return response(res, outcome.status, { ...outcome, revision: draft.revision });
      }
      return response(res, 200, { ...outcome, revision: revisionFor(nextState, draft.suggestions), appliedHash: sha256Hex(afterText) });
    });
  }
  if (req.method === 'POST' && match[2] === 'fork') {
    const body = await readBody(req);
    if (!await validateState(body.state)) return response(res, 400, { error: 'Invalid state' });
    return serialized(async () => {
      const files = await draftFiles(runDir, id, { create: true });
      const draft = await currentDraft(runDir, target);
      const beforeText = draft.front + draft.state.markdown;
      const afterText = draft.front + body.state.markdown;
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      let markdownFile = `nat-final.conflict-${stamp}.md`, notesFile = markdownFile.replace('.md', '.notes.json');
      while (await exists(path.join(files.dir, markdownFile))) {
        const suffix = randomUUID().slice(0, 8); markdownFile = `nat-final.conflict-${stamp}-${suffix}.md`; notesFile = markdownFile.replace('.md', '.notes.json');
      }
      const markdownPath = path.join(files.dir, markdownFile);
      await atomicWrite(markdownPath, afterText);
      await atomicWrite(path.join(files.dir, notesFile), JSON.stringify(body.state.notes, null, 2) + '\n');
      storeBridge?.recordEdit({
        ...editMeta(),
        kind: 'fork',
        beforeText,
        afterText,
        durableRef: durableRefFor(markdownPath),
      });
      return response(res, 200, { paths: [path.relative(runDir, markdownPath), path.relative(runDir, path.join(files.dir, notesFile))] });
    });
  }
  if (match[2] === 'conflict') {
    if (!reviewOptions.plainRoot || !target.origin) return response(res, 404, { error: 'Not found' });
    if (req.method !== 'GET') return response(res, 405, { error: 'Method not allowed' });
    const draft = await currentDraft(runDir, target);
    const src = await readSource(target);
    const originHash = target.originSha256;
    const live = await readLiveOrigin(reviewOptions.plainRoot, target.origin, reviewOptions.scope);
    if (live.exists && live.hash === originHash) {
      return response(res, 200, { conflicted: false, originHash, currentHash: live.hash });
    }
    const baseText = src.raw;
    const authorText = draft.front + draft.state.markdown;
    const externalText = live.exists ? live.text : '';
    const diff = storeBridge
      ? storeBridge.buildConflictDiff({ baseText, externalText, authorText })
      : threeWayBlockDiff({ baseText, externalText, authorText });
    return response(res, 200, {
      conflicted: true,
      externalDeleted: !live.exists,
      originHash,
      currentHash: live.hash,
      revision: draft.revision,
      baseText,
      externalText,
      authorText,
      diff,
    });
  }
  if (match[2] === 'resolve-conflict') {
    if (!reviewOptions.plainRoot || !target.origin) return response(res, 404, { error: 'Not found' });
    if (req.method !== 'POST') return response(res, 405, { error: 'Method not allowed' });
    const body = await readBody(req);
    const resolution = body?.resolution;
    if (!['adopt_external', 'keep_author', 'manual'].includes(resolution)) return response(res, 400, { error: 'Invalid resolution' });
    if (typeof body?.baseRevision !== 'string' || !body.baseRevision) return response(res, 400, { error: 'baseRevision is required' });
    if (typeof body?.expectedExternalHash !== 'string' || !HASH_HEX_RE.test(body.expectedExternalHash)) return response(res, 400, { error: 'expectedExternalHash must be a 64-char sha256 hex string' });
    if (resolution === 'manual' && (typeof body.mergedMarkdown !== 'string' || Buffer.byteLength(body.mergedMarkdown, 'utf8') > MAX_BODY)) {
      return response(res, 400, { error: 'mergedMarkdown is required for manual resolution' });
    }
    return serialized(async () => {
      const draft = await currentDraft(runDir, target);
      if (draft.finished) return response(res, 409, { error: 'Already finished' });
      if (body.baseRevision !== draft.revision) return response(res, 409, { error: 'Draft revision changed', revision: draft.revision });
      const live = await readLiveOrigin(reviewOptions.plainRoot, target.origin, reviewOptions.scope);
      if (!live.exists) {
        return response(res, 409, { error: 'origin file was deleted; fork or save a new copy instead', currentHash: null });
      }
      if (live.hash !== body.expectedExternalHash) {
        return response(res, 409, { error: 'External file changed', currentHash: live.hash });
      }
      if (live.hash === target.originSha256) {
        return response(res, 409, { error: 'No external conflict', currentHash: live.hash });
      }
      const files = await draftFiles(runDir, id, { create: true });
      const authorFull = draft.front + draft.state.markdown;
      const stashPaths = [];
      let nextRevision = draft.revision;

      if (resolution === 'adopt_external') {
        stashPaths.push(...await writeStashFile(files.dir, runDir, 'nat-final.conflict', authorFull, draft.state.notes, draft.suggestions));
        await atomicWrite(path.join(runDir, 'source.md'), live.bytes);
        const extSplit = splitFront(live.text);
        const nextState = { markdown: extSplit.body, notes: [] };
        await writeState(files, nextState, extSplit.front, []);
        nextRevision = revisionFor(nextState, []);
        const nextTitle = titleFor(target.origin, live.text);
        await updateRunOrigin(runDir, target.id, body.expectedExternalHash, nextTitle);
        target.originSha256 = body.expectedExternalHash;
        target.title = nextTitle;
        reviewOptions.invalidateRun?.();
        storeBridge?.recordEdit({
          ...editMeta(),
          kind: 'fork',
          beforeText: authorFull,
          afterText: live.text,
          durableRef: durableRefFor(files.markdown),
        });
      } else if (resolution === 'keep_author') {
        stashPaths.push(...await writeStashFile(files.dir, runDir, 'nat-final.external', live.bytes));
        if (!(await exists(files.markdown))) {
          await writeState(files, draft.state, draft.front, draft.suggestions);
          nextRevision = revisionFor(draft.state, draft.suggestions);
        }
        await atomicWrite(path.join(runDir, 'source.md'), live.bytes);
        await updateRunOrigin(runDir, target.id, body.expectedExternalHash);
        target.originSha256 = body.expectedExternalHash;
        reviewOptions.invalidateRun?.();
        storeBridge?.recordEdit({
          ...editMeta(),
          kind: 'fork',
          beforeText: live.text,
          afterText: authorFull,
          durableRef: durableRefFor(files.markdown),
        });
      } else {
        stashPaths.push(...await writeStashFile(files.dir, runDir, 'nat-final.conflict', authorFull, draft.state.notes));
        stashPaths.push(...await writeStashFile(files.dir, runDir, 'nat-final.external', live.bytes));
        await atomicWrite(path.join(runDir, 'source.md'), live.bytes);
        const mergedSplit = splitFront(body.mergedMarkdown);
        const nextState = { markdown: mergedSplit.body, notes: draft.state.notes };
        await writeState(files, nextState, mergedSplit.front, draft.suggestions);
        nextRevision = revisionFor(nextState, draft.suggestions);
        await updateRunOrigin(runDir, target.id, body.expectedExternalHash);
        target.originSha256 = body.expectedExternalHash;
        reviewOptions.invalidateRun?.();
        storeBridge?.recordEdit({
          ...editMeta(),
          kind: 'save',
          beforeText: authorFull,
          afterText: body.mergedMarkdown,
          durableRef: durableRefFor(files.markdown),
        });
      }
      return response(res, 200, { resolved: true, resolution, originHash: body.expectedExternalHash, revision: nextRevision, stashPaths });
    });
  }
  // The judgments in force for this article (the editor's margin): the same ones its review prompt carries, one short line each.
  // With golden examples on (a list and a ledger), also the examples the prompt carries and the article's slug, which an example
  // kept for "this article" is filed under.
  if (match[2] === 'active-judgments') {
    if (req.method !== 'GET') return response(res, 405, { error: 'Method not allowed' });
    const brief = await reviewOptions.briefFor(target);
    return response(res, 200, { decisions: brief.items ?? [], ...(reviewOptions.examples() && { examples: brief.examples ?? [], draft: reviewOptions.slug }) });
  }
  if (match[2] === 'judgments') {
    const resolvedJudgments = reviewOptions.judgments();
    const exercise = !resolvedJudgments && reviewOptions.exercise && lessonAgent((await readSource(target)).body, '');
    const jo = exercise ? { ...reviewOptions.exercise, agent: exercise } : resolvedJudgments;
    if (!jo) return req.method === 'GET' ? response(res, 200, { status: 'off' }) : response(res, 404, { error: 'Judgments are off' });
    if (req.method !== 'GET' && req.method !== 'POST') return response(res, 405, { error: 'Method not allowed' });
    if (req.method === 'POST') await readBody(req);
    const saved = await readJudgments(runDir, id, jo.proposalsDir);
    if (req.method === 'GET') return response(res, 200, saved ?? { status: 'none' });
    if (saved && saved.status !== 'failed') return response(res, 409, { status: saved.status });
    const draft = await currentDraft(runDir, target);
    if (!draft.finished) return response(res, 409, { error: 'Not finished' });
    const sourceMarkdown = (await readSource(target)).body;
    const local = reviewOptions.exercise && lessonAgent(sourceMarkdown, draft.state.markdown);
    const started = await startDistill({ ...jo, ...(local && { agent: local }), runDir, target, draft: reviewOptions.slug, sourceMarkdown, finalMarkdown: draft.state.markdown, notes: draft.state.notes, unlessDone: true });
    return response(res, started === 'started' ? 202 : 409, { status: started === 'started' ? 'working' : started });
  }
  if (req.method === 'POST' && match[2] === 'finish') {
    // Finishing and writing the file back is one step in the same queue as saving and syncing, so a sync never sees
    // the finish record before the file is written, nor refreshes the snapshot the write-back compares to.
    const body = await readBody(req);
    return serialized(async () => {
      const existingFiles = await draftFiles(runDir, id);
      if (await exists(existingFiles.finished)) return response(res, 409, { error: 'Already finished' });
      const draft = await currentDraft(runDir, target);
      if (body.baseRevision !== draft.revision) return response(res, 409, { revision: draft.revision });
      const finishFiles = await draftFiles(runDir, id, { create: true });
      const src = await readSource(target), sourceMarkdown = src.body;
      const counts = blockDiffCounts(sourceMarkdown, draft.state.markdown);
      const record = { id, finishedAt: new Date().toISOString(), sourceSha256: createHash('sha256').update(src.raw).digest('hex'), finalSha256: createHash('sha256').update(draft.front + draft.state.markdown).digest('hex'), changedBlocks: counts.changedBlocks, notes: draft.state.notes.length, unchanged: sourceMarkdown === draft.state.markdown && draft.front === src.front };
      if (!await atomicWriteOnce(finishFiles.finished, JSON.stringify(record, null, 2) + '\n')) return response(res, 409, { error: 'Already finished' });
      reviewOptions.activity?.record('finish');
      // The finish is recorded first; writing the writer's file back is reported alongside it and never undoes it.
      const finalFull = draft.front + draft.state.markdown;
      const writeBackResult = reviewOptions.plainRoot && target.origin ? await writeBack(reviewOptions.plainRoot, runDir, finalFull, { scope: reviewOptions.scope }).catch(error => ({ written: false, reason: error.message })) : null;
      if (writeBackResult) {
        const persistedWriteBack = {
          written: Boolean(writeBackResult.written),
          ...(typeof writeBackResult.reason === 'string' ? { reason: writeBackResult.reason } : {}),
          ...(writeBackResult.backupWarning ? { backupWarning: true } : {}),
        };
        await atomicWrite(finishFiles.finished, JSON.stringify({ ...record, writeBack: persistedWriteBack }, null, 2) + '\n').catch(() => {});
      }
      // Generic OSS onFinish webhook: fire-and-forget right after finish persistence + write-back so later legacy webhook/outbox failures can never drop it.
      if (onFinish?.config) {
        const editorUrl = onFinish.editorUrlFor(runId);
        const pending = (async () => {
          const judgmentCount = await reviewOptions.briefFor(target).then(b => (Number.isInteger(b?.count) ? b.count : 0), () => 0);
          const payload = buildOnFinishPayload({
            run: runId,
            draftId: id,
            finishedAt: record.finishedAt,
            changedBlocks: counts.changedBlocks,
            notes: record.notes,
            unchanged: counts.unchanged,
            judgmentCount,
            editorUrl,
          });
          return dispatchOnFinishWebhook({
            config: onFinish.config,
            payload,
            fetchImpl: onFinish.fetchImpl,
            logger: onFinish.logger,
          });
        })().catch(error => {
          const log = onFinish.logger ?? (line => console.warn(line));
          try { log(`[onFinish-webhook] ${JSON.stringify({ event: 'draft.finished', outcome: 'error', errorCode: safeErrorCode(error), run: runId, draftId: id })}`); } catch { /* ignore */ }
        });
        onFinish.track(pending);
      }
      const durableFinishPath = await exists(finishFiles.markdown) ? finishFiles.markdown : finishFiles.finished;
      storeBridge?.recordEdit({
        ...editMeta(),
        kind: 'finish',
        beforeText: src.raw,
        afterText: finalFull,
        beforeHash: record.sourceSha256,
        afterHash: record.finalSha256,
        durableRef: durableRefFor(durableFinishPath),
      });
      // A GitHub clone also gets one commit of that file. It can fail for reasons outside Bragi; the finish stands either way.
      if (writeBackResult?.written && reviewOptions.git?.commit) {
        writeBackResult.git = await commitFile(reviewOptions.plainRoot, writeBackResult.path, { env: reviewOptions.gitEnv, message: body.commitMessage }).catch(() => ({ committed: false, reason: 'failed', message: 'git failed' }));
        // What could be sent, read from this disk. Finishing never sends anything.
        if (reviewOptions.github) Object.assign(writeBackResult.git, await pushState(reviewOptions.plainRoot, { env: reviewOptions.gitEnv }));
      }
      const exercise = reviewOptions.exercise && lessonAgent(sourceMarkdown, draft.state.markdown);
      const jo = exercise ? { ...reviewOptions.exercise, agent: exercise } : reviewOptions.judgments();
      // The finish is already saved; distilling is extra and must never turn it into an error.
      if (jo) await startDistill({ ...jo, runDir, target, draft: reviewOptions.slug, sourceMarkdown, finalMarkdown: draft.state.markdown, notes: draft.state.notes }).catch(error => console.error('judgments: could not start', error));
      // With the sidecar store the finish is a doc.finalized row of the outbox v2 (BRAGI_WEBHOOK_URL is its legacy_v1
      // endpoint); the finished-event.json file stays the way only when there is no store, or it could not be written.
      let queued = false;
      if (storeBridge) {
        const wb = writeBackResult, git = wb?.git;
        try {
          storeBridge.enqueueDocEvent({
            ...editMeta(), event: 'doc.finalized', docMeta: { title: target.title, slug: editMeta().slug },
            idempotency: doc_id => ({ event: 'doc.finalized', doc_id, final_hash: record.finalSha256 }),
            data: {
              final_hash: record.finalSha256, source_hash: record.sourceSha256, finished_at: record.finishedAt, changed_blocks: record.changedBlocks,
              write_back: !wb ? 'not_applicable' : wb.written ? 'written' : wb.reason === 'changed' ? 'changed_elsewhere' : 'failed',
              ...(git ? { git: { committed: Boolean(git.committed), sha: git.sha ?? null, branch: git.branch ?? null, ahead: Number.isInteger(git.ahead) ? git.ahead : null } } : {}),
              legacy: { editor_run: { key: runId, target_id: id, version: target.version } },
            },
          });
          queued = true;
          reviewOptions.kickOutbox?.();
        } catch (error) { console.warn(`outbox: doc.finalized not queued: ${error.message}`); }
      }
      if (webhookEnabled && !queued) {
        const outbox = await createFinishedEvent({ runDir, target, runId, record, eventId: randomUUID() });
        void sendOutboxEvent({ file: outbox.file ?? path.join(finishFiles.dir, 'finished-event.json'), url: webhookUrl, signingKey: webhookSecret, fetchImpl: webhookFetch }).catch(() => {});
      }
      return response(res, 200, writeBackResult ? { ...record, writeBack: writeBackResult, reopenable: true } : record);
    });
  }
  // 「レビューを依頼」: one review.requested for the version on screen, for every endpoint that subscribes. Nothing is
  // queued when the draft moved on (409) or there is no store to queue in (503).
  if (match[2] === 'request-review') {
    if (req.method !== 'POST') return response(res, 405, { error: 'Method not allowed' });
    const body = await readBody(req);
    const kind = body?.kind ?? 'copy-review';
    const sectionIds = body?.sectionIds ?? [];
    if (typeof body?.baseRevision !== 'string' || !REVIEW_KINDS.includes(kind) || (body.instructions !== undefined && (typeof body.instructions !== 'string' || body.instructions.length > 2000))
      || !Array.isArray(sectionIds) || sectionIds.length > 100 || !sectionIds.every(s => typeof s === 'string' && s.length > 0 && s.length <= 200)) return response(res, 400, { error: 'Expected { baseRevision, kind?, instructions?, sectionIds? }' });
    if (!storeBridge) return response(res, 503, { error: 'Review requests need the sidecar store', code: 'noStore' });
    return serialized(async () => {
      const draft = await currentDraft(runDir, target);
      if (draft.finished) return response(res, 409, { error: 'Already finished' });
      if (body.baseRevision !== draft.revision) return response(res, 409, { revision: draft.revision });
      const base_hash = sha256Hex(draft.front + draft.state.markdown), request_id = generateUlid('rq_'), meta = editMeta();
      let out;
      try {
        out = storeBridge.enqueueDocEvent({
          ...meta, event: 'review.requested', docMeta: { title: target.title, slug: meta.slug }, mcp: MCP_HTTP,
          idempotency: doc_id => ({ event: 'review.requested', doc_id, base_hash, request_id }),
          data: { request_id, base_hash, base_revision: draft.revision, kind, section_ids: sectionIds, ...(body.instructions?.trim() ? { instructions: body.instructions.trim() } : {}), requested_by: 'author', context_hint: meta.slug },
        });
      } catch (error) { console.warn(`outbox: review.requested not queued: ${error.message}`); return response(res, 503, { error: 'Store unavailable' }); }
      reviewOptions.kickOutbox?.();
      return response(res, 200, { requestId: request_id, queued: out.enqueued.length, skipped: out.skipped.length, activeEndpoints: out.enqueued.length + out.skipped.length });
    });
  }
  if (match[2] === 'frontmatter') return handleFrontmatter({ req, res, url, runDir, target, reviewOptions, storeBridge, editMeta, durableRefFor });
  if (req.method === 'POST' && match[2] === 'reopen') {
    if (!reviewOptions.plainRoot || !target.origin) return response(res, 404, { error: 'Not found' });
    await readBody(req);
    const next = await reopen(reviewOptions.plainRoot, runDir);
    // The new version must open by its key right away, without waiting for the list to be read again.
    return response(res, 200, { key: encodeRunKey(path.relative(await fs.realpath(reviewOptions.draftsRoot), await fs.realpath(next)).split(path.sep).join('/')) });
  }
  return false;
}

// Front matter without a schema file: GET reads it (with ?workspace=1, also what the workspace's other articles use, which
// costs a read of their heads and is only asked for once the drawer is opened); POST changes only the fields it names, in
// the same queue as saving, and leaves the text and every other byte of the block as they were.
async function handleFrontmatter({ req, res, url, runDir, target, reviewOptions, storeBridge, editMeta, durableRefFor }) {
  const view = async (draft, withWorkspace = true) => {
    const schema = withWorkspace ? await reviewOptions.frontmatterSchema().catch(() => ({ sampled: 0, keys: [], values: {} })) : null;
    const hints = Object.fromEntries((schema?.keys ?? []).map(entry => [entry.key, entry.kind]));
    const sourceRaw = await readSource(target).then(src => src.front, () => undefined);
    return { ...parseFrontmatter(draft.front, { hints }), raw: draft.front, ...(sourceRaw !== undefined ? { sourceRaw } : {}), finished: draft.finished, workspace: schema };
  };
  if (req.method === 'GET') return response(res, 200, await view(await currentDraft(runDir, target), url.searchParams.get('workspace') === '1'));
  if (req.method !== 'POST') return response(res, 405, { error: 'Method not allowed' });
  const body = await readBody(req);
  return serialized(async () => {
    const draft = await currentDraft(runDir, target);
    if (draft.finished) return response(res, 409, { error: 'Already finished' });
    if (body?.baseRevision !== frontRevision(draft.front)) return response(res, 409, { error: 'Front matter changed', frontmatter: await view(draft) });
    let next;
    try { next = patchFrontmatter(draft.front, { set: body.set, add: body.add, remove: body.remove }, { eolHint: /\r\n/.test(draft.state.markdown) ? '\r\n' : '\n' }); }
    catch (error) { if (error instanceof FrontmatterError) return response(res, error.status, { error: error.message }); throw error; }
    if (next !== draft.front) {
      const files = await draftFiles(runDir, target.id, { create: true });
      await writeDraftText(files, next, draft.state.markdown);
      storeBridge?.recordEdit({
        ...editMeta(),
        kind: 'frontmatter',
        beforeText: draft.front + draft.state.markdown,
        afterText: next + draft.state.markdown,
        durableRef: durableRefFor(files.markdown),
      });
    }
    return response(res, 200, await view({ ...draft, front: next }));
  });
}

// The list hides the runs of files that are gone or out of range (nothing is deleted); the answer also says what the range
// holds and whether a limit cut it, so the screen never shows a short list without saying so.
async function withScope(scan, scope, listing, root, env, placed = null, hygiene = DEFAULT_HYGIENE) {
  const slugs = new Set(listing.files.map(slugFor));
  const status = await gitStatusSummary(root, { env });
  // The remote's name is not part of the list: nothing on the page needs it.
  const git = status && { branch: status.branch, detached: status.detached, ahead: status.ahead, hasUpstream: status.hasUpstream };
  return { ...scan, drafts: placed ?? await placeDrafts(root, plainDrafts(scan.drafts.filter(d => slugs.has(d.slug))), listing.files, { hygiene }), plain: true, scope: { kind: scope?.kind ?? null, folders: scope?.folders ?? null, ...(scope?.frontmatter ? { frontmatter: scope.frontmatter } : {}), root: path.basename(root), count: listing.files.length, limits: listing.limits, git } };
}

const STATIC_TYPES = { '.png': 'image/png', '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.svg': 'image/svg+xml', '.woff2': 'font/woff2', '.woff': 'font/woff' };
/** Whether an Accept-Encoding header takes this coding: named, or covered by `*`, and not with q=0. */
const acceptsCoding = (header, coding) => {
  const entries = String(header ?? '').split(',').map(part => {
    const [name, ...params] = part.split(';').map(p => p.trim());
    return { name: name.toLowerCase(), refused: params.some(p => /^q=0(\.0*)?$/i.test(p)) };
  });
  const own = entries.find(e => e.name === coding) ?? entries.find(e => e.name === '*');
  return Boolean(own && !own.refused);
};

// Files under assets/ carry a hash of their contents in their names, so the browser keeps them; the page is asked for each time.
// The build puts a .br and a .gz copy next to each script and stylesheet; the page is compressed here, after its language is set.
async function serveStatic(req, res, pathname) {
  const file = pathname === '/' ? path.join(root, 'dist', 'index.html') : path.resolve(root, 'dist', `.${decodeURIComponent(pathname)}`);
  const realRoot = await fs.realpath(path.join(root, 'dist'));
  let real;
  try { real = await fs.realpath(file); } catch { return response(res, 404, { error: 'Not found' }); }
  if (!inside(realRoot, real)) return response(res, 404, { error: 'Not found' });
  const accept = req.headers['accept-encoding'];
  const coding = ['br', 'gzip'].find(c => acceptsCoding(accept, c)) ?? null;
  let bytes, encoding = null;
  if (path.basename(real) === 'index.html') {
    bytes = await fs.readFile(real);
    // The configured interface language reaches the page before any script runs; a bad config leaves the browser to decide.
    let lang = null;
    try { lang = loadSettings().lang; } catch { /* reported where the setting is needed */ }
    if (lang) bytes = Buffer.from(bytes.toString('utf8').replace(/<html lang="[^"]*">/, `<html lang="${lang}" data-bragi-lang="${lang}">`));
    if (coding) { bytes = coding === 'br' ? brotliCompressSync(bytes) : gzipSync(bytes); encoding = coding; }
  } else {
    for (const c of ['br', 'gzip']) {
      if (!acceptsCoding(accept, c)) continue;
      const packed = await fs.realpath(`${real}.${c === 'br' ? 'br' : 'gz'}`).catch(() => null);
      if (packed && inside(realRoot, packed)) { bytes = await fs.readFile(packed); encoding = c; break; }
    }
    bytes ??= await fs.readFile(real);
  }
  res.writeHead(200, {
    'content-type': STATIC_TYPES[path.extname(real)] ?? 'application/octet-stream',
    'content-length': bytes.length,
    'cache-control': inside(path.join(realRoot, 'assets'), real) ? 'public, max-age=31536000, immutable' : 'no-cache',
    vary: 'Accept-Encoding',
    ...(encoding ? { 'content-encoding': encoding } : {}),
  });
  return res.end(bytes);
}

const EXAMPLE_LIMITS = { before: 2000, after: 2000, why: 500, source: 500, source_title: 200 };

/** An example as the API shows it: its fields flat, the file by name only. */
const exampleOut = ({ meta, before, after, why, file }) => ({ ...meta, before, after, why, file: path.basename(file) });

/** The body of POST /api/examples, checked: strings only, within the limits. The schema checks the rest (a real change, scope rules). */
function exampleRequest(body) {
  if (!body || typeof body !== 'object') return { error: 'Expected a JSON object' };
  for (const key of ['before', 'after']) if (typeof body[key] !== 'string') return { error: `${key} must be a string` };
  for (const key of ['why', 'medium', 'draft', 'source', 'source_title', 'linked_decision']) if (body[key] != null && typeof body[key] !== 'string') return { error: `${key} must be a string` };
  for (const [key, max] of Object.entries(EXAMPLE_LIMITS)) if (typeof body[key] === 'string' && body[key].length > max) return { error: `${key} is longer than ${max} characters` };
  if (!SCOPES.includes(body.scope)) return { error: 'scope is draft, medium or global' };
  const opt = v => (typeof v === 'string' && v.trim() ? v.trim() : null);
  return { value: {
    scope: body.scope, medium: body.scope === 'medium' ? opt(body.medium) : null, draft: body.scope === 'draft' ? opt(body.draft) : null,
    source: opt(body.source) ?? 'editor', source_title: opt(body.source_title), linked_decision: opt(body.linked_decision),
    before: body.before, after: body.after, why: opt(body.why),
  } };
}

// run: the one run opened with --run (served at /, as before). draftsRoot: turns on the read-only list at / and
// opens any scanned run at /r/<key>/. ledgerDir: the decision ledger folder (null: no ledger; the CLI passes the default). Only runs the scanner finds can be opened; a key is never a path.
// publicHost: also answer for this hostname (behind Cloudflare Access, reached through the tunnel). Then
// verifyAccess must be given, and every request with that Host needs a verified Access assertion.
export async function createEditorServer({ run: runPath, draftsRoot, port = PORT, github, prRepos = [], taskNotesDir, draftsIndex, ledgerDir = null, proposalsDir = null, publicHost = null, verifyAccess = null, webhookUrl = process.env.BRAGI_WEBHOOK_URL, webhookSecret = process.env.BRAGI_WEBHOOK_SECRET, webhookFetch = fetch, onFinishWebhook = undefined, onFinishWebhookFetch = fetch, onFinishWebhookLog = undefined, distill, plainRoot = null, scope = null, git = null, setup = null, activityLog = null, desktopToken = process.env.BRAGI_DESKTOP_TOKEN || null, missingFolder = null, settingsReset = false, storeDir = undefined, storeBusyTimeoutMs = undefined, storeBridgeFactory = createStoreBridge, secretStore = undefined, outboxIntervalMs = 15_000, copySources = undefined, copyWorktreeBaseDir = undefined, copyExecGit = undefined, copyExecGh = undefined, mcpToken = undefined, mcpTokenPath = undefined }) {
  if (!runPath && draftsRoot === undefined && !setup) throw new Error('--run <dir> is required');
  if (publicHost && typeof verifyAccess !== 'function') throw new Error('--public-host needs Access settings');
  // distill: undefined -> the chosen agent, read at each finish so a change in Settings applies at once; null -> none.
  const distiller = () => (distill === undefined ? resolveDistill(setup?.env ?? process.env) : distill);
  const judgmentContext = () => ({ draftsRoot, ledgerDir, mediumAliases, proposalsDir: judgmentsProposalsDir(ledgerDir, proposalsDir), activity: activityLog });
  const judgmentsOptions = (agent = draftsRoot && ledgerDir ? distiller() : null) => agent ? { ...judgmentContext(), agent } : null;
  if (webhookUrl) webhookUrl = validateWebhookUrl(webhookUrl);
  const webhookEnabled = Boolean(webhookUrl && typeof webhookSecret === 'string' && webhookSecret.trim());
  const runDir = runPath ? await fs.realpath(path.resolve(runPath)) : null;
  const targets = runDir ? await loadTargets(runDir) : null;
  let dashboard = draftsRoot !== undefined;
  if (plainRoot) plainRoot = await fs.realpath(plainRoot);
  // The files are copied while the page loads, not before the server answers. It is queued at once, so a rename or a save that
  // arrives first waits behind it, and a run opened before it is done waits for it. The first list read takes this copy
  // instead of making its own when no file has moved since it began.
  // github: undefined -> `gh api graphql` (one call, cached 60 s, never waited for: the list shows the PRs as loading); null -> do not ask GitHub; or a function (tests).
  const gh = github === undefined ? createGhGraphql({ cold: 'background' }) : github;
  // taskNotesDir: undefined -> the configured TaskNotes folder (BRAGI_TASKNOTES), if any; null -> none. draftsIndex: undefined -> <root>/drafts.index.yaml if present.
  const notesDir = taskNotesDir === undefined ? defaultTaskNotesDir() : taskNotesDir;
  const slugOf = runDir => path.basename(path.dirname(runDir)).toLowerCase().replace(/[^a-z0-9-]/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'article';
  const serverEnv = setup?.env ?? process.env;
  const effectiveConfigEnv = setup?.configFile && !serverEnv.BRAGI_CONFIG
    ? { ...serverEnv, BRAGI_CONFIG: setup.configFile }
    : serverEnv;
  let mediumAliases;
  let settingsEditorUrl = null;
  let fileOnFinishWebhook = null;
  try {
    const cfg = loadSettings(effectiveConfigEnv);
    mediumAliases = cfg.mediumAliases;
    settingsEditorUrl = cfg.editorUrl ?? null;
    fileOnFinishWebhook = cfg.webhooks?.onFinish ?? null;
  } catch { /* broken config handled by CLI/desktop startup */ }
  const onFinishWebhookConfig = (onFinishWebhook === null || onFinishWebhook === false)
    ? null
    : (onFinishWebhook && typeof onFinishWebhook === 'object')
      ? resolveOnFinishWebhookConfig({}, onFinishWebhook)
      : resolveOnFinishWebhookConfig(effectiveConfigEnv, fileOnFinishWebhook);
  const inFlightOnFinish = new Set();
  const trackOnFinish = promise => {
    inFlightOnFinish.add(promise);
    promise.finally(() => inFlightOnFinish.delete(promise));
  };
  const onFinishBaseUrl = () => settingsEditorUrl ?? (publicHost ? `https://${publicHost}` : (server.address()?.port ? `http://127.0.0.1:${server.address().port}` : null));
  const onFinishFor = keyedMode => onFinishWebhookConfig ? {
    config: onFinishWebhookConfig,
    fetchImpl: onFinishWebhookFetch,
    logger: onFinishWebhookLog,
    editorUrlFor: runId => {
      const base = onFinishBaseUrl();
      if (!base) return null;
      return keyedMode && runId ? `${base}/r/${encodeURIComponent(runId)}/` : `${base}/`;
    },
    track: trackOnFinish,
  } : null;
  const resolveCopySources = () => {
    if (Array.isArray(copySources)) return copySources;
    try { return loadSettings(setup?.configFile ? { ...serverEnv, BRAGI_CONFIG: setup.configFile } : serverEnv).copySources ?? []; } catch { return []; }
  };
  const effectiveStoreDir = storeDir === null || storeDir === false
    ? null
    : typeof storeDir === 'string' && storeDir.trim()
      ? path.resolve(storeDir)
      : typeof serverEnv.BRAGI_STORE_DIR === 'string' && serverEnv.BRAGI_STORE_DIR.trim()
        ? path.resolve(serverEnv.BRAGI_STORE_DIR)
        : setup?.home
          ? resolveStoreDir({ env: serverEnv, home: setup.home })
          : setup?.configFile
            ? path.join(path.dirname(setup.configFile), 'state')
            : null;
  // With a store, the list comes from the index and runs are made lazily: no copy of the whole folder at startup.
  const startRoot = plainRoot, startScope = scope;
  let startupSync = startRoot && !effectiveStoreDir && signedSync(startRoot, startScope).then(done => ({ root: startRoot, scope: startScope, ...done }), () => null);
  const storeBridges = new Map();
  const runIndexes = new Map();
  const reconciledRuns = new Set();
  const activeCopySubmits = new Set();
  // Each bridge stops its SyncEngine (watcher and running step) before its store closes; close() waits for all of them.
  // workspaceEpoch moves with every close: a request that waited across one answers 503 rather than mix two places.
  let bridgesClosed = Promise.resolve(), closingNow = 0, workspaceEpoch = 0, startupImport = null;
  const closeStoreBridges = () => {
    workspaceEpoch++;
    for (const index of runIndexes.values()) index.close();
    runIndexes.clear();
    // A delivery in flight writes its outcome to this store: it is stopped (and recorded as a retry) before the store closes.
    // The startup import of finished-event.json files writes to it too: it ends first.
    const importing = startupImport?.catch(() => {});
    const closing = [...storeBridges.values()].map(bridge => Promise.all([importing, outbox?.interrupt()]).then(() => bridge.close()));
    storeBridges.clear();
    reconciledRuns.clear();
    // Settled, not all: one store that fails to close must not keep every later open waiting on a rejection.
    const all = Promise.allSettled([bridgesClosed, ...closing]).then(() => {});
    closingNow++;
    void all.finally(() => { closingNow--; });
    bridgesClosed = all;
    return all;
  };
  // No store opens while one is closing: every way in waits here, and opens in the same turn the wait ends.
  const settled = async () => { while (closingNow) await bridgesClosed; };
  const bridgeNow = () => {
    if (!effectiveStoreDir) return null;
    const bridgeRoot = plainRoot ?? draftsRoot ?? runDir;
    if (!bridgeRoot) return null;
    let bridge = storeBridges.get(bridgeRoot);
    if (!bridge) {
      bridge = storeBridgeFactory({
        vaultRoot: bridgeRoot,
        scope,
        storeDir: effectiveStoreDir,
        env: serverEnv,
        home: setup?.home,
        busyTimeoutMs: storeBusyTimeoutMs,
      });
      storeBridges.set(bridgeRoot, bridge);
    }
    return bridge;
  };
  // The plain workspace's index-backed list, or null (no store: the eager copy and the file signature, as before).
  const indexNow = () => {
    if (!effectiveStoreDir || !plainRoot || !draftsRoot) return null;
    let index = runIndexes.get(plainRoot);
    if (!index) {
      try {
        const bridge = bridgeNow();
        if (!bridge) return null;
        index = createRunIndex({ bridge, root: plainRoot, draftsRoot });
      } catch (error) {
        console.warn(`index: ${error.message}`);
        return null;
      }
      runIndexes.set(plainRoot, index);
    }
    return index;
  };
  const bridgeForCurrent = async () => { await settled(); return bridgeNow(); };
  // Webhook URLs and signing secrets live in the secret store (setup's in the desktop app); state.sqlite names them only.
  const secrets = () => secretStore ?? setup?.secrets ?? defaultSecrets();
  // Read at each use: the desktop app puts its broker's store in place after this server is made.
  const resolver = createSecretResolver({ secrets: { get: account => secrets().get(account) }, envUrl: webhookEnabled ? webhookUrl : null, envSigning: webhookEnabled ? webhookSecret : null });
  // The outbox v2 worker: kicked when an event is queued, and every outboxIntervalMs. It never opens a store that is closing.
  const outbox = effectiveStoreDir ? createOutboxWorker({ storeNow: () => (closingNow ? null : bridgeNow()?.store() ?? null), resolver, fetchImpl: webhookFetch, intervalMs: outboxIntervalMs }) : null;
  const runIndexForCurrent = async () => { await settled(); return indexNow(); };
  // Before setup saves a place: the eager copy, or (with an index) only proof that the range can be listed.
  const prepareRoot = (root, range) => (effectiveStoreDir ? listScoped(root, range) : syncWorkspace(root, range));
  const reviewOptions = async (runDir) => ({
    plainRoot, draftsRoot, scope, git, activity: activityLog,
    bridgeRoot: plainRoot ?? draftsRoot ?? runDir,
    storeBridge: await bridgeForCurrent(),
    kickOutbox: () => void outbox?.kick(),
    reconciledRuns,
    invalidateRun: () => keyed.delete(runDir),
    github: githubMode(),
    gitEnv: setup?.env ?? process.env,
    currentDraft, readBody, send: response,
    readImage: (target, src) => readImageAsset(runDir, target, src),
    saveDraft: (target, state, baseRevision) => saveDraftIfCurrent(runDir, target, state, baseRevision),
    slug: slugOf(runDir),
    briefFor: target => judgmentBrief(ledgerDir, { draft: slugOf(runDir), medium: target.medium ?? null, mediumAliases }).catch(() => ({ count: 0, text: '' })),
    examples: () => Boolean(dashboard && ledgerDir),
    frontmatterSchema: () => frontmatterSchema(runDir),
    // Lazy so read-only lookahead prefetch routes never resolve the distiller or touch Keychain/secrets.
    judgments: () => judgmentsOptions(),
    exercise: setup && plainRoot && ledgerDir ? judgmentContext() : null,
    proposalOptions: draftsRoot && ledgerDir ? { draftsRoot, ledgerDir, proposalsDir: proposalsDir ?? undefined, taskNotesDir: notesDir, draftsIndex, prRepos, github: gh } : null,
  });
  const keyed = new Map();
  // Only a GitHub range may be pushed from: not a vault, a plain folder, the sample, nor the server mode.
  const githubMode = () => Boolean(plainRoot && git?.commit && scope?.kind === 'github');
  const activeRunOps = new Map();
  const renamingArticles = new Set();
  const isRenaming = dir => {
    for (const articleDir of renamingArticles) if (inside(articleDir, dir)) return true;
    return false;
  };
  const hasActiveRunOps = articleDir => {
    for (const [dir, count] of activeRunOps) if (count > 0 && inside(articleDir, dir)) return true;
    return false;
  };
  const hasActiveRunWork = async (articleDir) => {
    if (hasActiveRunOps(articleDir)) return true;
    if (hasActiveEdits(articleDir)) return true;
    if (hasActiveAsks(articleDir)) return true;
    if (hasActiveDistill(articleDir)) return true;
    if (await hasActiveReviews(articleDir)) return true;
    return false;
  };
  const tracksRunWork = (method, apiPath) =>
    method !== 'GET' ||
    (apiPath.startsWith('/api/reviews/') && apiPath !== '/api/reviews/enabled' && apiPath !== '/api/reviews/sections') ||
    (apiPath.startsWith('/api/edits/') && apiPath !== '/api/edits/enabled' && apiPath !== '/api/edits/prefetch') ||
    (apiPath.startsWith('/api/asks/') && apiPath !== '/api/asks/enabled' && apiPath !== '/api/asks/prefetch');
  const runTracked = async (dir, method, apiPath, res, fn) => {
    if (!tracksRunWork(method, apiPath)) return fn();
    if (isRenaming(dir)) return response(res, 409, { error: 'Draft is being renamed', code: 'busy' });
    activeRunOps.set(dir, (activeRunOps.get(dir) ?? 0) + 1);
    try {
      return await fn();
    } finally {
      const next = (activeRunOps.get(dir) ?? 1) - 1;
      if (next <= 0) activeRunOps.delete(dir);
      else activeRunOps.set(dir, next);
    }
  };
  // Which place an article belongs to, as a name that does not give the path away. The page files what it keeps for an article
  // (an unsaved copy) under it, so two places that hold an article of the same name never share one.
  const workspaceTag = () => createHash('sha256').update(String(draftsRoot ?? runDir)).digest('hex').slice(0, 16);
  let settingUp = false;
  let scopeQueue = Promise.resolve();
  const serializeScope = fn => {
    const run = scopeQueue.then(fn, fn);
    scopeQueue = run.catch(() => {});
    return run;
  };
  // What the workspace's articles put in their front matter, read from a sample of their heads and kept for a minute.
  let schemaCache = { at: 0, key: '', value: null };
  const frontmatterSchema = async (dir) => {
    const key = plainRoot ?? dir;
    if (schemaCache.key === key && Date.now() - schemaCache.at < 60000) return schemaCache.value;
    const value = plainRoot ? await inferWorkspaceSchema(plainRoot, (await listScoped(plainRoot, scope)).files)
      : await inferWorkspaceSchema(dir, [...(await loadTargets(dir)).values()].map(t => path.relative(dir, t.source)));
    schemaCache = { at: Date.now(), key, value };
    return value;
  };
  // A key names one run folder; it opens only what the scan would list there, checked on that one path.
  const keyedRun = async (key) => {
    const relPath = decodeRunKey(key);
    if (encodeRunKey(relPath) !== key) return null;
    // Until the startup copy is done, a run may be missing, or still hold what the last session copied.
    if (startupSync) await startupSync;
    // Outside edits reach an opened run on the next list read (follow()), as the eager copy did: never mid-session here.
    const index = await runIndexForCurrent();
    let found = await findEditorRun(draftsRoot, relPath);
    // A file nobody opened yet has no run: its first version is made now, from the file as it is.
    const unopened = !found && index && /^([a-z0-9][a-z0-9-]*)\/v1$/.exec(relPath);
    if (unopened && await index.ensure(unopened[1], scope)) found = await findEditorRun(draftsRoot, relPath);
    if (!found) return null;
    const dir = found.dir;
    if (!keyed.has(dir)) keyed.set(dir, loadTargets(dir, plainRoot).catch(error => { keyed.delete(dir); throw error; }));
    return { dir, targets: await keyed.get(dir), runId: key };
  };
  // The writing folder went away while the app ran (moved, deleted, unmounted): back to the welcome screen, which says so.
  const leftForSetup = async (res) => {
    const gone = setup && dashboard && plainRoot ? await savedFolderProblem(plainRoot) : null;
    if (!gone) return false;
    missingFolder = gone;
    dashboard = false;
    plainRoot = null; scope = null; git = null; draftsRoot = undefined; ledgerDir = null; proposalsDir = null;
    keyed.clear();
    closeStoreBridges();
    response(res, 409, { error: 'Setup needed', code: 'missingFolder', missingFolder });
    return true;
  };
  // The one way the server moves to another place, whether it was chosen anew or picked from the recent ones.
  // From here on every read is of the new place: the lists, the ledger, the examples and each article.
  const moveTo = async done => {
    void closeStoreBridges();
    plainRoot = done.root; scope = done.scope; git = done.git;
    draftsRoot = path.join(done.root, done.settings.drafts);
    ledgerDir = path.resolve(done.root, done.settings.ledger);
    proposalsDir = path.join(done.root, done.settings.proposals);
    keyed.clear();
    invalidatePreparedContext();
    missingFolder = null;
    // Opens only once the old SyncEngine and Store are shut (settled()): going back to the same place reuses its files.
    await runIndexForCurrent();
  };
  const server = http.createServer(async (req, res) => {
    // After close(), each answer ends its connection: a list asking every second would otherwise keep the server open.
    if (!server.listening) res.shouldKeepAlive = false;
    const actualPort = server.address()?.port ?? port;
    const host = req.headers.host;
    const isPublic = Boolean(publicHost) && host === publicHost;
    if (!isPublic && host !== `127.0.0.1:${actualPort}` && host !== `localhost:${actualPort}`) return response(res, 403, { error: 'Bad Host' });
    const rawPath = req.url.split('?')[0];
    const isLoopbackSnapshotPost = !isPublic && rawPath === '/api/copy/snapshots' && req.method === 'POST';
    let accessUser = null;
    if (!isLoopbackSnapshotPost) {
      if (desktopToken && !hasDesktopCookie(req.headers.cookie, desktopToken)) return response(res, 403, { error: 'Desktop token required' });
      if (isPublic) {
        accessUser = await verifyAccess(req.headers['cf-access-jwt-assertion']);
        if (!accessUser) return response(res, 403, { error: 'Access required' });
      }
    }
    const isOpenRoute = isOpenDeepLinkPath(req.url);
    const isReadOnlyRequest = req.method === 'GET' || (req.method === 'HEAD' && isOpenRoute);
    let url;
    try { url = new URL(req.url, `http://${host}`); } catch { return response(res, 400, { error: 'Bad URL' }); }
    if (!isReadOnlyRequest) {
      const expectedOrigin = isPublic ? `https://${host}` : `http://${host}`;
      if (isLoopbackSnapshotPost) {
        if (req.headers.origin !== undefined && req.headers.origin !== expectedOrigin) return response(res, 403, { error: 'Bad Origin' });
      } else if (req.headers.origin !== expectedOrigin) {
        return response(res, 403, { error: 'Bad Origin' });
      }
      if (req.headers['content-type']?.split(';')[0] !== 'application/json') return response(res, 415, { error: 'Expected application/json' });
    }
    // Any write may change a run; the list's signature moves before it starts and again once it is answered.
    const writing = !isReadOnlyRequest && plainRoot ? runIndexes.get(plainRoot) : null;
    if (writing) { writing.bump(); res.once('close', () => writing.bump()); }
    try {
      if (isOpenRoute) return handleOpenDeepLink(req, res, { dashboard });
      if (req.method === 'GET' && rawPath === '/api/mode') return response(res, 200, { run: runDir !== null, dashboard, ledger: dashboard && Boolean(ledgerDir), ...(setup ? { setup: !dashboard } : {}), ...(setup && dashboard ? { mcp: true } : {}), ...(setup && plainRoot ? { rescope: true } : {}), ...(plainRoot ? { plain: true } : {}), ...(setup && activityLog ? { activity: true } : {}) });
      // Where the local activation log is, for a tester to hand over. Only the desktop app (it has `setup`) answers, also before setup is done.
      if (rawPath === '/api/activity/info') {
        if (!setup || !activityLog) return response(res, 404, { error: 'Not found' });
        if (req.method !== 'GET') return response(res, 405, { error: 'Method not allowed' });
        return response(res, 200, { enabled: true, ...activityLog.info() });
      }
      // First launch (desktop): until a folder is chosen, the setup API is the only one that answers.
      // The range screens read the folder (inspect, preview) and, once set up, change the range or open another place; none of
      // them writes outside the settings and the place being opened.
      if (rawPath === '/api/setup/integrations') {
        if (!setup || isPublic || (dashboard && !plainRoot)) return response(res, 404, { error: 'Not found' });
        if (req.method !== 'POST') return response(res, 405, { error: 'Method not allowed' });
        const body = await readBody(req);
        const home = setup.home ?? os.homedir(), configFile = setup.configFile;
        const options = { configFile, home, env: serverEnv };
        const prepare = placed => prepareRoot(placed.root, placed.scope);
        return await serializeScope(async () => {
          try {
            if (body?.action === 'start') {
              if (dashboard || settingUp) return response(res, 409, { code: 'changed' });
              settingUp = true;
              try {
                const folder = body.folder || path.join(home, 'Documents', 'Bragi');
                if (!body.folder) await fs.mkdir(folder, { recursive: true });
                const range = body.folder ? null : { kind: 'folder', folders: [''] };
                const done = await applyLocation({ ...options, folder, scope: range, seed: false, initial: true, lang: body.lang, beforeSave: prepare });
                dashboard = true;
                await moveTo(done);
                settingsReset = false;
                activityLog?.record('setup_done', { kind: 'folder', sample: false });
                return response(res, 200, { ok: true, workspace: workspaceTag() });
              } finally { settingUp = false; }
            }
            if (body?.action === 'agents' && (!plainRoot || !ledgerDir)) {
              const launch = mcpLaunch({ configFile, here: root, env: serverEnv });
              const previewEnv = { ...serverEnv };
              delete previewEnv.BRAGI_CONFIG;
              return response(res, 200, await agents({ ...options, env: previewEnv, launch, editorUrl: 'http://127.0.0.1:' + actualPort }, 'agents'));
            }
            if (!plainRoot || !ledgerDir) return response(res, 409, { code: 'changed' });
            const context = { ...options, root: plainRoot, ledger: ledgerDir };
            if (body?.action === 'list') return response(res, 200, { ...(await channelList(context)), workspace: workspaceTag() });
            if (body?.workspace !== workspaceTag()) return response(res, 409, { code: 'changed' });
            if (['agents', 'connect', 'doctor'].includes(body.action)) {
              const launch = mcpLaunch({ configFile, here: root, env: serverEnv });
              return response(res, 200, await agents({ ...options, configPath: configFile, launch, editorUrl: 'http://127.0.0.1:' + actualPort }, body.action, body.client));
            }
            if (body.action === 'sample') {
              const lesson = lessons[body.lang === 'en' ? 'en' : 'ja'];
              const index = await runIndexForCurrent();
              const created = await createDraft(plainRoot, { title: lesson.title }, scope, { lazy: Boolean(index), sampleBody: lesson.body });
              keyed.clear();
              index?.moved();
              return response(res, 201, { url: created.url });
            }
            if (body.action === 'testWebhook') {
              const store = (await bridgeForCurrent())?.store();
              if (!store) return response(res, 404, { code: 'webhook' });
              await checkFinishWebhook(store, resolver, body.id);
            } else {
              const result = await changeChannel(context, body);
              if (body.action === 'return') git = result;
              if (body.action === 'open') {
                const done = await applyLocation({ ...options, folder: result.root, scope: result.scope, seed: false, switchingChannel: true, beforeSave: prepare });
                await moveTo(done);
              }
            }
            return response(res, 200, { ok: true });
          } catch (error) {
            return response(res, error.status ?? 400, { code: error.status ? error.code : 'invalid' });
          }
        });
      }
      if (rawPath.startsWith('/api/setup/')) {
        if (!setup) return response(res, 404, { error: 'Not found' });
        const known = { '/api/setup/inspect': 'GET', '/api/setup/preview': 'POST', '/api/setup/scope': 'POST', '/api/setup/location': 'POST', '/api/setup/check-agent': 'POST' };
        if (!known[rawPath]) return response(res, 404, { error: 'Not found' });
        if (req.method !== known[rawPath]) return response(res, 405, { error: 'Method not allowed' });
        try {
          const body = req.method === 'POST' ? await readBody(req) : null;
          if (rawPath === '/api/setup/check-agent') {
            if (dashboard) return response(res, 409, { error: 'Already set up' });
            await validateSetupAgent({ agent: body?.agent, model: body?.model, apiKey: body?.apiKey, secrets: setup.secrets, probe: setup.probe, ...(setup.env ? { env: setup.env } : {}), ...(setup.lookup ? { lookup: setup.lookup } : {}) });
            return response(res, 200, { ok: true });
          }
          const query = new URL(req.url, 'http://local').searchParams;
          // Once a folder is chosen it is the only folder these look at, whatever the request names, unless the request says
          // it is looking for another place to open (Settings → open another place).
          const elsewhere = req.method === 'GET' ? query.get('location') === '1' : body?.location === true;
          const folder = (elsewhere ? null : plainRoot) ?? (req.method === 'GET' ? query.get('folder') : body?.folder);
          if (rawPath === '/api/setup/inspect') return response(res, 200, await inspectFolder(folder, { home: setup.home }));
          if (rawPath === '/api/setup/preview') return response(res, 200, await previewScope(folder, body?.scope, { home: setup.home }));
          if (!dashboard || !plainRoot) return response(res, 409, { error: 'Setup needed' });
          if (rawPath === '/api/setup/location') return await serializeScope(async () => {
            const previous = workspaceTag();
            // The new place is listed before the settings name it, so a place that cannot be listed is never saved.
            const done = await (setup.applyLocation ?? applyLocation)({
              configFile: setup.configFile, folder: body?.folder, scope: body?.scope, sample: body?.sample === true, lang: body?.lang, home: setup.home, env: setup.env ?? process.env,
              beforeSave: placed => prepareRoot(placed.root, placed.scope),
            });
            await moveTo(done);
            return response(res, 200, { scope, sample: done.sample, previous });
          });
          return await serializeScope(async () => {
            const done = await (setup.applyScope ?? applyScope)({ configFile: setup.configFile, root: plainRoot, scope: body?.scope });
            scope = done.scope; git = done.git;
            await prepareRoot(plainRoot, scope);
            runIndexes.get(plainRoot)?.moved();
            keyed.clear();
            return response(res, 200, { scope });
          });
        } catch (error) { if (!error.code || !error.status) throw error; return response(res, error.status, { error: error.message, code: error.code, ...error.failure }); }
      }
      if (rawPath === '/api/setup') {
        if (!setup) return response(res, 404, { error: 'Not found' });
        if (req.method === 'GET') {
          let saved = null;
          try { saved = resolveProviderSettings(loadSettings(), {}).agent; } catch { /* the screen then asks with nothing chosen */ }
          return response(res, 200, { needed: !dashboard, ...(await setupFacts({ env: setup.env ?? process.env, secrets: setup.secrets, lookup: setup.lookup })), ...(AGENTS.includes(saved) ? { agent: saved } : {}), ...(missingFolder ? { missingFolder } : {}), ...(settingsReset ? { settingsReset } : {}) });
        }
        if (req.method !== 'POST') return response(res, 405, { error: 'Method not allowed' });
        if (dashboard || settingUp) return response(res, 409, { error: 'Already set up' });
        settingUp = true;
        try {
          const body = await readBody(req);
          let done;
          try { done = await applySetup({ configFile: setup.configFile, folder: body?.folder, scope: body?.scope, sample: body?.sample === true, home: setup.home, agent: body?.agent, model: body?.model, apiKey: body?.apiKey, lang: body?.lang, secrets: setup.secrets, probe: setup.probe, ...(setup.env ? { env: setup.env } : {}), ...(setup.lookup ? { lookup: setup.lookup } : {}) }); }
          catch (error) { if (!error.code || !error.status) throw error; return response(res, error.status, { error: error.message, code: error.code, ...error.failure }); }
          plainRoot = done.root;
          scope = done.scope; git = done.git;
          draftsRoot = path.join(done.root, done.settings.drafts);
          ledgerDir = path.resolve(done.root, done.settings.ledger);
          proposalsDir = path.join(done.root, done.settings.proposals);
          // Optional first-edit style rule opted into explicitly on Step 4 ("Add rule" / "ルールに追加").
          // Settings are already saved, so a ledger write failure must not leave setup half-finished with 500.
          const ruleBody = typeof body?.initialRule?.body === 'string' ? body.initialRule.body.trim() : '';
          let initialRuleSaved = ruleBody ? false : null;
          if (ruleBody) {
            const writeDecision = setup.createDecision ?? createDecision;
            const date = localDate();
            let author = 'author';
            try { author = loadSettings().author || author; } catch { /* default */ }
            const candidates = [`D-${date}-onboarding-phrasing`, `D-${date}-onboarding-${randomUUID().slice(0, 8)}`, `D-${date}-onboarding-${randomUUID().slice(0, 8)}`];
            for (const id of candidates) {
              try {
                await writeDecision(ledgerDir, { id, scope: 'global', kind: 'phrasing', layer: 'voice', status: 'active', decided_by: author, decided_at: date, source: 'onboarding', body: ruleBody });
                initialRuleSaved = true;
                break;
              } catch (err) {
                if (err?.code === 'EEXIST') continue;
                console.warn(`setup: initialRule not saved (${err?.code ?? 'error'})`);
                break;
              }
            }
          }
          await prepareRoot(plainRoot, scope);
          dashboard = true;
          await runIndexForCurrent();
          missingFolder = null; settingsReset = false;
          const sampleUrl = done.sample ? `/r/${encodeRunKey(`${slugFor(done.sample)}/v1`)}/` : null;
          activityLog?.record('setup_done', { kind: done.scope?.kind ?? 'folder', ...(done.settings.agent ? { agent: done.settings.agent } : {}), sample: Boolean(done.sample) });
          return response(res, 200, { folder: done.root, sample: done.sample, ...(sampleUrl ? { sampleUrl } : {}), ...(initialRuleSaved !== null ? { initialRuleSaved } : {}), scope: done.scope });
        } finally { settingUp = false; }
      }
      if (setup && !dashboard && (rawPath.startsWith('/api/') || /^\/r\/[^/]+\/api\//.test(rawPath))) return response(res, 409, { error: 'Setup needed' });
      // Recent places (desktop app only, with a plain place open). A place is named by id: no request or answer carries a path.
      if (rawPath === '/api/workspaces' || rawPath.startsWith('/api/workspaces/')) {
        const post = rawPath === '/api/workspaces/switch' || rawPath === '/api/workspaces/remove';
        if (!setup || !plainRoot || (rawPath !== '/api/workspaces' && !post)) return response(res, 404, { error: 'Not found' });
        if (req.method !== (post ? 'POST' : 'GET')) return response(res, 405, { error: 'Method not allowed' });
        const { configFile, home } = setup;
        const body = post ? await readBody(req) : null;
        try {
          return await serializeScope(async () => {
            if (rawPath === '/api/workspaces/remove') await removeWorkspace({ configFile, id: body?.id });
            if (rawPath !== '/api/workspaces/switch') return response(res, 200, { workspaces: await listWorkspaces({ configFile }) });
            const previous = workspaceTag();
            const done = await applyWorkspace({ configFile, id: body?.id, home, env: setup.env ?? process.env, beforeSave: placed => prepareRoot(placed.root, placed.scope) });
            if (done) await moveTo(done);
            return response(res, 200, { previous });
          });
        } catch (error) {
          // A file system error names the folder it failed on, so only this module's own refusals are passed on.
          if (error.code && error.status) return response(res, error.status, { error: error.message, code: error.code });
          return response(res, 500, { error: 'Could not do that', code: 'failed' });
        }
      }
      // Draft hygiene settings: readable in both desktop and server modes; writable when a settings file is configured.
      if (rawPath === '/api/settings/hygiene') {
        if (req.method !== 'GET' && req.method !== 'POST') return response(res, 405, { error: 'Method not allowed' });
        const env = setup?.env ?? serverEnv;
        const configFile = setup?.configFile || env.BRAGI_CONFIG || null;
        if (req.method === 'GET') return response(res, 200, hygieneStatus({ configFile, env }));
        const body = await readBody(req);
        try {
          return await serializeScope(async () => {
            const done = await applyHygiene({ configFile, hygiene: body });
            return response(res, 200, done);
          });
        } catch (error) {
          if (!error.code || !error.status) throw error;
          return response(res, error.status, { error: error.message, code: error.code });
        }
      }
      // Settings (desktop app only): which agent runs, and the key behind it. The key is only ever received, never sent.
      if (rawPath === '/api/settings' || rawPath.startsWith('/api/settings/')) {
        if (!setup || (rawPath !== '/api/settings' && rawPath !== '/api/settings/agent')) return response(res, 404, { error: 'Not found' });
        if (req.method !== (rawPath === '/api/settings' ? 'GET' : 'POST')) return response(res, 405, { error: 'Method not allowed' });
        const env = setup.env ?? process.env;
        const agentOptions = { env, secrets: setup.secrets, lookup: setup.lookup, probe: setup.probe };
        if (req.method === 'GET') return response(res, 200, await agentStatus(agentOptions));
        const body = await readBody(req);
        try {
          // The same queue as the range: both rewrite the one settings file.
          return await serializeScope(async () => {
            const done = await (setup.applyAgent ?? applyAgent)({ configFile: setup.configFile, agent: body?.agent, model: body?.model, apiKey: body?.apiKey, ...agentOptions });
            return response(res, 200, done);
          });
        } catch (error) { if (!error.code || !error.status) throw error; return response(res, error.status, { error: error.message, code: error.code, ...error.failure }); }
      }
      // "Connect your agent": the desktop app only. A server started with flags (server mode) has no such API.
      if (rawPath === '/api/mcp' || rawPath.startsWith('/api/mcp/')) {
        const post = { '/api/mcp/register': mcpRegister, '/api/mcp/unregister': mcpUnregister }[rawPath];
        if (!setup || (rawPath !== '/api/mcp' && !post)) return response(res, 404, { error: 'Not found' });
        if (req.method !== (rawPath === '/api/mcp' ? 'GET' : 'POST')) return response(res, 405, { error: 'Method not allowed' });
        const options = { home: setup.home ?? os.homedir(), env: setup.env ?? process.env, launch: mcpLaunch({ configFile: setup.configFile, here: root, env: setup.env ?? process.env }) };
        if (req.method === 'GET') {
          const status = await mcpStatus(options);
          const commands = { 'claude-code': 'claude', codex: 'codex', antigravity: 'agy', cursor: 'cursor' };
          await Promise.all(status.clients.map(async client => {
            const command = commands[client.id];
            if (!command) return;
            const bin = await findCli(command, options);
            if (bin) client.bin = bin.startsWith(options.home + path.sep) ? '~' + bin.slice(options.home.length) : bin;
          }));
          return response(res, 200, status);
        }
        const body = await readBody(req);
        try { return response(res, 200, await post(body?.client, options)); }
        catch (error) { if (!error.code || !error.status) throw error; return response(res, error.status, { error: error.message, code: error.code }); }
      }
      // UI Copy Table API (/api/copy/*): active in both CMS (layout: null) and Desktop (layout: 'plain') whenever the sidecar store is open.
      // Pass getBridge lazily so unauthenticated POST /api/copy/snapshots is rejected before touching the store or registry.
      if (rawPath === '/api/copy' || rawPath.startsWith('/api/copy/')) {
        return await handleCopyApi({
          req,
          res,
          url,
          rawPath,
          isPublic,
          accessUser,
          getBridge: bridgeForCurrent,
          activeSubmits: activeCopySubmits,
          copySources: resolveCopySources(),
          worktreeBaseDir: copyWorktreeBaseDir,
          execGit: copyExecGit,
          execGh: copyExecGh,
          mcpToken,
          mcpTokenPath,
          mcpHttp: MCP_HTTP,
          kickOutbox: () => void outbox?.kick(),
          readBody,
          send: response,
          workspaceName: path.basename(plainRoot ?? draftsRoot ?? runDir ?? 'bragi'),
          env: serverEnv,
        });
      }
      // Webhook endpoints of this workspace's outbox v2. No answer ever carries a URL or a secret: only whether one is kept.
      if (rawPath === '/api/webhooks' || rawPath.startsWith('/api/webhooks/')) {
        const bridge = outbox ? await bridgeForCurrent() : null;
        const store = bridge?.store();
        if (!store) return response(res, 404, { error: 'Not found' });
        const toggle = rawPath.match(/^\/api\/webhooks\/([A-Za-z0-9_]+)\/toggle$/);
        if (rawPath !== '/api/webhooks' && rawPath !== '/api/webhooks/replay' && !toggle) return response(res, 404, { error: 'Not found' });
        if (!(rawPath === '/api/webhooks' ? ['GET', 'POST'] : ['POST']).includes(req.method)) return response(res, 405, { error: 'Method not allowed' });
        if (req.method === 'GET') return response(res, 200, await describeWebhooks(store, resolver));
        const body = await readBody(req);
        if (body?.finishWorkspace !== undefined && body.finishWorkspace !== workspaceTag()) return response(res, 409, { code: 'changed' });
        try {
          if (toggle) {
            if (typeof body?.enabled !== 'boolean') return response(res, 400, { error: 'Expected { enabled }' });
            setWebhookEndpointEnabled(store, toggle[1], body.enabled);
          } else if (rawPath === '/api/webhooks/replay') {
            if (!(typeof body?.eventId === 'string' || body?.allDead === true)) return response(res, 400, { error: 'Expected { eventId } or { allDead: true }' });
            const replayed = replayDeadOutboxEvents(store, typeof body.eventId === 'string' ? { eventId: body.eventId } : { allDead: true });
            void outbox.kick();
            return response(res, 200, { replayed, ...(await describeWebhooks(store, resolver)) });
          } else await saveWebhookEndpoint(store, { secrets: secrets(), workspaceKey: bridge.workspaceKey() }, body ?? {});
        } catch (error) {
          if (error instanceof BragiToolError) return response(res, error.code === 'NOT_FOUND' ? 404 : 400, { error: error.message, code: error.code });
          if (error.status) return response(res, error.status, { error: error.message, ...(error.code ? { code: error.code } : {}) });
          throw error;
        }
        return response(res, 200, await describeWebhooks(store, resolver));
      }
      // The only request that sends anything off this machine, made by the confirm button of the finish screen.
      if (rawPath === '/api/git/push') {
        if (!githubMode()) return response(res, 404, { error: 'Not found' });
        if (req.method !== 'POST') return response(res, 405, { error: 'Method not allowed' });
        const body = await readBody(req);
        if (typeof body?.confirmBranch !== 'string' || !body.confirmBranch) return response(res, 400, { error: 'Expected { confirmBranch }' });
        const env = setup?.env ?? process.env, root = plainRoot;
        // The page also names the place it was showing: another tab may have opened another clone with a branch of the same name.
        const moved = body.workspace !== undefined && body.workspace !== workspaceTag();
        const result = moved ? pushRefusal('branchChanged') : await pushCurrentBranch(root, { env, confirmed: body.confirmBranch });
        // A push that was tried and failed is an answer, like a commit that failed; one refused before trying is a 409.
        const refused = ['branchChanged', 'detached', 'noRemote'].includes(result.code);
        return response(res, refused ? 409 : 200, { ...result, ...(result.code === 'branchChanged' && !moved && { state: await pushState(root, { env }) }) });
      }
      if (req.method === 'GET' && rawPath === '/api/dashboard') {
        if (!dashboard) return response(res, 404, { error: 'No drafts folder is configured' });
        const env = setup?.env ?? serverEnv;
        const configFile = setup?.configFile || env.BRAGI_CONFIG || null;
        const { hygiene, writable: hygieneWritable } = hygieneStatus({ configFile, env });
        const now = new Date();
        const annotateActiveWork = async (draftList, runsDir) => Promise.all(draftList.map(async d => {
          if (d.untouched) return d;
          const active = await hasActiveRunWork(path.join(runsDir, d.slug)).catch(() => false);
          if (!active) return d;
          const arch = effectiveArchiveState({ ...d, aiWorking: true }, hygiene, now);
          const next = { ...d, aiWorking: true, archived: arch.archived };
          if (arch.archivedBy) next.archivedBy = arch.archivedBy; else delete next.archivedBy;
          if (arch.autoArchivedAt) next.autoArchivedAt = arch.autoArchivedAt; else delete next.autoArchivedAt;
          return next;
        }));
        const index = plainRoot ? await runIndexForCurrent() : null;
        if (index) {
          const epoch = workspaceEpoch, moved = () => epoch !== workspaceEpoch;
          // The list itself is the index's; only whether the folder is still there is asked of the disk.
          if (await leftForSetup(res)) return;
          const root = plainRoot, range = scope, runs = draftsRoot;
          try {
            await index.ready();
            await index.follow();
            const signature = index.signature();
            const { scan, drafts, listing } = await index.dashboard(range, { github: gh, prRepos, taskNotesDir: notesDir, indexFile: draftsIndex, reviewResults: index.bridge.listReviewResults({ slugForPath: slugFor }), hygiene, now });
            const annotated = await annotateActiveWork(drafts, runs);
            const body = { ...(await withScope(scan, range, listing, root, env, annotated, hygiene)), hygiene, hygieneWritable, signature };
            if (moved()) return response(res, 503, { error: 'The writing folder is changing' });
            keyed.clear();
            // The page asks by header, so the address (and anything that matches on it) stays /api/dashboard.
            if (url.searchParams.get('compact') === '1' || req.headers['x-bragi-rows'] === 'compact') body.drafts = body.drafts.map(compactRow);
            return response(res, 200, body);
          } catch (error) {
            if (moved()) return response(res, 503, { error: 'The writing folder is changing' });
            if (await leftForSetup(res)) return;
            return response(res, 500, { error: `Cannot read ${runs}: ${error.message}` });
          }
        }
        let listing = null, signature = null;
        const started = startupSync && await startupSync;
        startupSync = null;
        if (plainRoot) {
          // Taken before the sync, so a file that changes during it still moves the next signature.
          signature = await workspaceSignature(plainRoot, scope);
          // The startup copy stands for this read while no file has moved since it began.
          const fresh = started?.root === plainRoot && started.scope === scope && started.signature === signature;
          listing = fresh ? started.listing : await syncWorkspace(plainRoot, scope);
          keyed.clear();
        }
        try {
          const runsDir = draftsRoot;
          const reviewResults = (await bridgeForCurrent())?.listReviewResults({ slugForPath: slugFor });
          const scan = await scanDrafts(runsDir, { github: gh, prRepos, taskNotesDir: notesDir, indexFile: draftsIndex, reviewResults, hygiene, now });
          if (listing) {
            const scoped = await withScope(scan, scope, listing, plainRoot, env, null, hygiene);
            return response(res, 200, { ...scoped, drafts: await annotateActiveWork(scoped.drafts, runsDir), hygiene, hygieneWritable, signature });
          }
          return response(res, 200, { ...scan, drafts: await annotateActiveWork(scan.drafts, runsDir), hygiene, hygieneWritable });
        } catch (error) {
          if (await leftForSetup(res)) return;
          let configuredVault = null;
          try { configuredVault = loadSettings(env).vault; } catch { /* fall back to immediate parent check */ }
          const missingDraftsDir =
            !plainRoot &&
            error?.code === 'ENOENT' &&
            await isMissingDraftsDirInValidParent(draftsRoot, configuredVault);
          if (missingDraftsDir) {
            let author = '著者';
            try { author = loadSettings(env).author; } catch { /* fall back to default author */ }
            return response(res, 200, {
              root: draftsRoot,
              scannedAt: now.toISOString(),
              author,
              github: gh ? 'ok' : 'off',
              githubError: gh ? null : 'GitHub との連携はオフです',
              warnings: [`drafts folder does not exist yet: ${path.basename(draftsRoot)}`],
              drafts: [],
              hygiene,
              hygieneWritable,
            });
          }
          return response(res, 500, { error: `Cannot read ${draftsRoot}: ${error.message}` });
        }
      }
      // What an open plain list asks every second: has any file been added, removed or written since it was read?
      if (req.method === 'GET' && rawPath === '/api/dashboard/signature') {
        if (!dashboard || !plainRoot) return response(res, 404, { error: 'Not found' });
        const index = await runIndexForCurrent();
        if (!index) return response(res, 200, { signature: await workspaceSignature(plainRoot, scope) });
        // One stat: a folder that went away sends an open list back to the notice, as the file scan did by failing.
        const epoch = workspaceEpoch, gone = () => epoch !== workspaceEpoch || !index.bridge.store();
        if (await leftForSetup(res)) return;
        // Checked in the same turn as the read: a store open here is still open for signature().
        if (gone()) return response(res, 503, { error: 'The writing folder is changing' });
        return response(res, 200, { signature: index.signature() });
      }
      // Search over the plain range from the index: trigram FTS5 from three characters, title, folder and slug below that.
      if (req.method === 'GET' && rawPath === '/api/search') {
        const index = dashboard && plainRoot ? await runIndexForCurrent() : null;
        if (!index) return response(res, 404, { error: 'Not found' });
        const query = url.searchParams.get('q') ?? '', folder = url.searchParams.get('folder'), queue = url.searchParams.get('queue');
        const limit = Math.min(Math.max(Number.parseInt(url.searchParams.get('limit') ?? '50', 10) || 50, 1), 1000);
        // The place may have been left (or the server closed) while this waited: its store is gone, so say so (503).
        const epoch = workspaceEpoch, range = scope, hits = [];
        try {
          await index.ready();
          const { slugs } = await index.listing(range);
          const store = index.bridge.store();
          // Folder and queue are asked of SQL; the range is kept here, a page at a time, so matches out of range never
          // crowd out the ones in it.
          for (let offset = 0; hits.length < limit; offset += 1000) {
            const page = searchIndex(store, { query, source_id: index.bridge.sourceId(), limit: 1000, offset, ...(folder !== null && { folder }), ...(queue !== null && { queue }) });
            for (const row of page) { const slug = slugFor(row.relative_path); if (slugs.has(slug) && hits.length < limit) hits.push({ ...row, slug }); }
            if (page.length < 1000) break;
          }
        } catch (error) { if (epoch !== workspaceEpoch || !index.bridge.store()) return response(res, 503, { error: 'The writing folder is changing' }); throw error; }
        return response(res, 200, { query, results: hits.map(({ slug, relative_path, title, folder: dir, summary, updated_ms }) => ({ slug, path: relative_path, title, folder: dir, summary, updatedAt: new Date(updated_ms).toISOString() })) });
      }
      // 片付け: the one write the list makes. It flags the article (status.override.json or its drafts.index.yaml entry); nothing is moved or deleted.
      if (rawPath === '/api/drafts/archive') {
        if (!dashboard || req.method !== 'POST') return response(res, 404, { error: 'Not found' });
        const body = await readBody(req);
        if (typeof body?.slug !== 'string' || (typeof body?.archived !== 'boolean' && body?.archived !== null)) {
          return response(res, 400, { error: 'Expected { slug, archived: boolean | null }' });
        }
        const index = plainRoot ? await runIndexForCurrent() : null;
        if (index) await index.ensure(body.slug, scope);
        const { previous } = await setArchived(draftsRoot, body.slug, body.archived, { indexFile: draftsIndex });
        index?.bump();
        return response(res, 200, { slug: body.slug, archived: body.archived, previous });
      }
      // Draft lifecycle (plain workspaces only): create, duplicate and rename without ever deleting files.
      if ((dashboard || req.method !== 'GET') && (rawPath === '/api/drafts/create' || rawPath === '/api/drafts/duplicate' || rawPath === '/api/drafts/rename')) {
        if (!dashboard || !plainRoot) return response(res, 404, { error: 'Not found' });
        if (req.method !== 'POST') return response(res, 405, { error: 'Method not allowed' });
        const body = await readBody(req);
        const index = await runIndexForCurrent(), lazy = Boolean(index);
        try {
          if (index && rawPath !== '/api/drafts/create') await index.ensure(body?.slug, scope);
          const result = rawPath === '/api/drafts/create'
            ? await createDraft(plainRoot, body, scope, { lazy })
            : rawPath === '/api/drafts/duplicate'
              ? await duplicateDraft(plainRoot, body?.slug, scope, { lazy })
              : await renameDraft(plainRoot, body?.slug, body?.newName, scope, {
                  async withArticleLock(articleDir, proceed) {
                    renamingArticles.add(articleDir);
                    try {
                      if (await hasActiveRunWork(articleDir)) {
                        throw Object.assign(new Error('Draft has active agent work or save in progress'), { status: 409, code: 'busy' });
                      }
                      const out = await proceed();
                      keyed.clear();
                      return out;
                    } finally {
                      renamingArticles.delete(articleDir);
                    }
                  },
                });
          keyed.clear();
          index?.moved();
          return response(res, rawPath === '/api/drafts/create' ? 201 : 200, result);
        } catch (error) {
          if (error.status && error.code) return response(res, error.status, { error: error.message, code: error.code });
          throw error;
        }
      }
      if (rawPath === '/api/ledger' || rawPath === '/api/ledger/retire') {
        if (!dashboard || !ledgerDir) return response(res, 404, { error: 'No ledger folder is configured' });
        const ledgerOut = async ({ file, ...d }) => ({ ...d, meta: { ...d.meta, source: await normalizeSourceForApi(d.meta.source, draftsRoot) }, file: path.basename(file) });
        if (req.method === 'GET' && rawPath === '/api/ledger') {
          const { decisions, problems } = await loadLedger(ledgerDir);
          return response(res, 200, { dir: ledgerDir, decisions: await Promise.all(decisions.map(ledgerOut)), problems });
        }
        if (req.method === 'POST' && rawPath === '/api/ledger/retire') {
          const body = await readBody(req);
          const decision = await retireDecision(ledgerDir, String(body?.id ?? ''), localDate());
          return response(res, 200, await ledgerOut(decision));
        }
        return response(res, 404, { error: 'Not found' });
      }
      // Proposals (step 6): agents put them in via MCP; only here does a person adopt (one new ledger file + the proposal marked adopted) or reject.
      if (rawPath === '/api/proposals' || rawPath === '/api/proposals/adopt' || rawPath === '/api/proposals/reject') {
        if (!dashboard || !ledgerDir) return response(res, 404, { error: 'No ledger folder is configured' });
        const pdir = proposalsDir ?? proposalsDirFor(ledgerDir);
        const out = async ({ file, ...p }) => ({ ...p, meta: { ...p.meta, source: await normalizeSourceForApi(p.meta.source, draftsRoot) }, file: path.basename(file) });
        if (req.method === 'GET' && rawPath === '/api/proposals') {
          const { proposals, problems } = await loadProposals(pdir);
          // A pending one carries the edits it rests on, so the writer can weigh it without leaving the page.
          const withEvidence = async p => ({ ...(await out(p)), ...(p.meta.status === 'pending' && { evidence: await proposalEvidence({ draftsRoot, proposal: p }) }) });
          return response(res, 200, { dir: pdir, proposals: await Promise.all(proposals.map(withEvidence)), problems });
        }
        if (req.method === 'POST' && rawPath !== '/api/proposals') {
          const body = await readBody(req);
          const id = String(body?.id ?? '');
          // The finish screen says it is the finish screen; every other caller is the proposals page.
          const from = body?.from === 'finish' ? 'finish' : 'proposals';
          if (rawPath === '/api/proposals/reject') {
            const rejected = await rejectProposal(pdir, id, localDate());
            activityLog?.record('candidate_reject', { scope: rejected.meta.scope, kind: rejected.meta.kind, from });
            return response(res, 200, { proposal: await out(rejected) });
          }
          let override;
          if (body?.scope !== undefined) {
            if (!['draft', 'medium', 'global'].includes(body.scope)) return response(res, 400, { error: 'scope is draft, medium or global' });
            override = { scope: body.scope, medium: typeof body.medium === 'string' ? body.medium : undefined, draft: typeof body.draft === 'string' ? body.draft : undefined };
          }
          let adopted;
          try { adopted = await adoptProposal(pdir, ledgerDir, id, localDate(), loadSettings().author, override); }
          catch (e) { if (e?.name === 'ZodError') return response(res, 400, { error: 'that scope cannot hold this decision' }); throw e; }
          const { proposal, decision } = adopted;
          activityLog?.record('candidate_adopt', { scope: decision.meta.scope, kind: decision.meta.kind, from });
          const examples = await keepAdoptedEvidence({ draftsRoot, ledgerDir, proposal, decision });
          return response(res, 200, { proposal: await out(proposal), decision: await out(decision), examples: examples.map(exampleOut) });
        }
        return response(res, 404, { error: 'Not found' });
      }
      // Golden examples: Before → After edits the writer kept, in <ledger>/examples/. Kept, retired and restored only here, by a person.
      if (rawPath === '/api/examples' || rawPath.startsWith('/api/examples/')) {
        if (!dashboard || !ledgerDir) return response(res, 404, { error: 'No ledger folder is configured' });
        // The id is checked by retire/restore themselves (400 for anything that is not E-YYYY-MM-DD-<slug>).
        const match = /^\/api\/examples(?:\/([^/]+)\/(retire|restore))?$/.exec(rawPath);
        if (!match) return response(res, 404, { error: 'Not found' });
        const dir = examplesDirFor(ledgerDir);
        if (!match[1]) {
          if (req.method === 'GET') {
            const { examples, warnings } = await loadExamples(dir);
            return response(res, 200, { examples: examples.map(exampleOut), warnings, activeCount: examples.filter(e => e.meta.status === 'active').length });
          }
          if (req.method !== 'POST') return response(res, 405, { error: 'Method not allowed' });
          const input = exampleRequest(await readBody(req));
          if (input.error) return response(res, 400, { error: input.error });
          let made;
          try { made = await createExample(dir, { ...input.value, decided_by: loadSettings().author, decided_at: localDate() }); }
          catch (e) { if (e?.name === 'ZodError') return response(res, 400, { error: e.issues?.[0]?.message ?? 'invalid example' }); throw e; }
          return response(res, made.created ? 201 : 200, { example: exampleOut(made.example), ...(made.created ? {} : { duplicate: true }) });
        }
        if (req.method !== 'POST') return response(res, 405, { error: 'Method not allowed' });
        const [, id, action] = match;
        await readBody(req);
        const example = action === 'retire' ? await retireExample(dir, id, localDate()) : await restoreExample(dir, id);
        return response(res, 200, { example: exampleOut(example) });
      }
      const keyedMatch = dashboard ? rawPath.match(/^\/r\/([A-Za-z0-9_-]+)(\/.*)?$/) : null;
      if (keyedMatch) {
        const found = await keyedRun(keyedMatch[1]);
        if (!found) return response(res, 404, { error: 'Unknown run' });
        const rest = keyedMatch[2] ?? '/';
        if (req.method === 'GET' && !rest.startsWith('/api/')) return rest === '/' ? await serveStatic(req, res, '/') : response(res, 404, { error: 'Not found' });
        const handled = await runTracked(found.dir, req.method, rest, res, async () => handleRun({ req, res, url, apiPath: rest, runDir: found.dir, targets: found.targets, runId: found.runId, workspace: workspaceTag(), webhookUrl, webhookSecret, webhookEnabled, webhookFetch, onFinish: onFinishFor(true), reviewOptions: await reviewOptions(found.dir) }));
        return handled === false ? response(res, 404, { error: 'Not found' }) : handled;
      }
      if (runDir) {
        const handled = await runTracked(runDir, req.method, rawPath, res, async () => handleRun({ req, res, url, apiPath: rawPath, runDir, targets, runId: path.basename(runDir), workspace: workspaceTag(), webhookUrl, webhookSecret, webhookEnabled, webhookFetch, onFinish: onFinishFor(false), reviewOptions: await reviewOptions(runDir) }));
        if (handled !== false) return handled;
      } else if (rawPath.startsWith('/api/')) return response(res, 404, { error: 'Not found' });
      if (req.method === 'GET') return await serveStatic(req, res, url.pathname);
      response(res, 404, { error: 'Not found' });
    } catch (error) {
      if (await leftForSetup(res)) return;
      if (error instanceof SourceError) return response(res, SOURCE_ERROR_STATUS[error.code] ?? 500, { error: error.message, code: error.code });
      response(res, error.status ?? 500, error instanceof ProviderError ? failureFields(error) : { error: error.message });
    }
  });
  if (webhookEnabled && !outbox) {
    const outboxRoot = draftsRoot ?? runDir;
    void listPendingOutboxes(outboxRoot).then(files => Promise.all(files.map(file => sendOutboxEvent({ file, url: webhookUrl, signingKey: webhookSecret, fetchImpl: webhookFetch })))).catch(() => {});
  }
  // close() answers once the startup copy is done too, so nothing still writes into the folder after it. The outbox
  // worker stops first: its timer is cleared and a delivery in flight is aborted before the store under it closes. The
  // startup import of finished-event.json files ends before the store closes too.
  const startupCopy = startupSync, closeServer = server.close.bind(server);
  server.close = done => { const stopping = outbox?.close(); closeServer(error => { void Promise.all([stopping, startupCopy, server.outboxStartup]).then(() => closeStoreBridges()).then(() => done?.(error)); }); return server; };
  // The index opens now (it answers from what it holds) and its first reconcile starts behind the listening server.
  await runIndexForCurrent();
  try {
    await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, '127.0.0.1', resolve); });
  } catch (error) {
    // A port already taken: the index opened above (its store and watcher) is closed before the error is passed on.
    await closeStoreBridges();
    throw error;
  }
  // With a store, BRAGI_WEBHOOK_URL becomes the legacy_v1 endpoint and the old pending finished-event.json files are
  // taken into the outbox once; then whatever is due is sent. server.outboxStartup settles when that is done.
  server.outboxStartup = outbox ? (async () => {
    const bridge = await bridgeForCurrent(), store = bridge?.store();
    if (!store) return;
    if (webhookEnabled) ensureLegacyEnvEndpoint(store);
    const outboxRoot = draftsRoot ?? runDir;
    if (outboxRoot) {
      startupImport = importLegacyOutboxes({ root: outboxRoot, bridge });
      try { await startupImport; } finally { startupImport = null; }
    }
    await outbox.kick();
  })().catch(error => console.warn(`outbox: ${error.message}`)) : Promise.resolve();
  server.waitForOnFinishWebhooks = () => Promise.allSettled([...inFlightOnFinish]);
  return server;
}

async function isMissingDraftsDirInValidParent(draftsRoot, vaultRoot = null) {
  const missingSelf = await fs.lstat(draftsRoot).then(() => false, err => err?.code === 'ENOENT');
  if (!missingSelf) return false;
  if (vaultRoot) {
    const rel = path.relative(path.resolve(vaultRoot), path.resolve(draftsRoot));
    if (rel && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel)) {
      return fs.stat(vaultRoot).then(info => info.isDirectory(), () => false);
    }
  }
  return fs.stat(path.dirname(draftsRoot)).then(info => info.isDirectory(), () => false);
}

function isDirectServerInvocation() {
  if (!process.argv[1]) return false;
  try { return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)); }
  catch { return process.argv[1] === fileURLToPath(import.meta.url); }
}

function readEditorVersion() {
  return readPackageVersion(import.meta.url);
}

function editorUsage(version) {
  return [
    `bragi-editor ${version} — local-first editorial editor server`,
    '',
    'Usage:',
    '  bragi-editor [options]',
    '',
    'Options:',
    '  --port <port>            Port to bind on 127.0.0.1 (default: 4317 or BRAGI_PORT)',
    '  --desktop                Run in desktop setup mode (requires BRAGI_CONFIG)',
    '  --drafts-root <dir>      Drafts folder to serve',
    '  --ledger <dir>           Style rules ledger folder',
    '  --proposals <dir>        Rule proposals folder',
    '  --run <dir>              Open a single editor run at /',
    '  --drafts-index <file>    Path to drafts index file',
    '  --tasknotes <dir>        Optional TaskNotes directory',
    '  --pr-repo <owner/repo>   GitHub repo to include PR metadata (repeatable)',
    '  --public-host <host>     Public hostname behind Cloudflare Access',
    '  --access-team <domain>   Cloudflare Access team domain',
    '  --access-aud <aud>       Cloudflare Access audience tag',
    '  --access-email <email>   Allowed email for Cloudflare Access (repeatable)',
    '  --activity-log <file>    Write activation JSONL log to this file',
    '  -h, --help               Show this help and exit',
    '  -v, --version            Show version and exit',
    '',
    'Environment variables:',
    '  BRAGI_VAULT              Default drafts/vault root folder',
    '  BRAGI_CONFIG             Path to bragi.config.json',
    '  BRAGI_PORT               Default server port (overridden by --port)',
    '  BRAGI_LANG               Default UI language (ja or en)',
    '  BRAGI_AGENT              Agent backend (claude, codex, anthropic, or hermes)',
    '  BRAGI_CLAUDE_BIN         Path to Claude Code CLI binary',
    '  BRAGI_AGENT_MODEL        Model override (for example gpt-6.3-astra)',
    '  BRAGI_CODEX_BIN          Path to the Codex executable',
    '  BRAGI_ANTHROPIC_API_KEY  Anthropic API key when using BRAGI_AGENT=anthropic',
    '',
  ].join('\n');
}

if (isDirectServerInvocation()) {
  const args = process.argv.slice(2);
  if (args.includes('--help') || args.includes('-h')) {
    process.stdout.write(editorUsage(readEditorVersion()));
    process.exit(0);
  }
  if (args.includes('--version') || args.includes('-v')) {
    process.stdout.write(`${readEditorVersion()}\n`);
    process.exit(0);
  }
  const option = name => { const i = args.indexOf(name); return i < 0 ? null : args[i + 1]; };
  const isDesktop = args.includes('--desktop');
  const port = Number(option('--port') ?? PORT);
  process.env.PATH = await enrichedPath();
  normalizeAgentEnv();
  let started;
  let shouldRecordOrigin = false;
  if (isDesktop) {
    shouldRecordOrigin = true;
    // The desktop app: everything comes from the settings file (BRAGI_CONFIG), which the first-launch screen writes.
    started = (async () => {
      const configFile = process.env.BRAGI_CONFIG;
      if (!configFile) throw new Error('--desktop needs BRAGI_CONFIG (the settings file)');
      // Next to the settings file, not in the writing folder, so changing folders keeps one log.
      const activityLog = createActivityLog(path.join(path.dirname(configFile), 'activation.jsonl'));
      activityLog.record('app_start', { first_run: !existsSync(configFile) });
      // The first launch has no settings file yet: start from an empty one, which the setup screen then fills in.
      if (!existsSync(configFile)) { mkdirSync(path.dirname(configFile), { recursive: true }); writeFileSync(configFile, '{}\n', { flag: 'wx' }); }
      let settings, settingsReset = false;
      try { settings = loadSettings(); } catch (error) {
        if (!(error instanceof ConfigError)) throw error;
        // A settings file the app cannot read is kept aside, untouched, and the welcome screen starts over.
        renameSync(configFile, path.join(path.dirname(configFile), `bragi.config.broken-${Date.now()}.json`));
        writeFileSync(configFile, '{}\n', { flag: 'wx' });
        settings = loadSettings(); settingsReset = true;
      }
      // On stdout: the desktop shell takes anything on stderr during startup as a failure to start.
      const chosen = resolveProviderSettings(settings, {});
      const unsupported = settings.provider && !chosen.agent ? [`provider ${JSON.stringify(settings.provider.id)} is not supported by this version, so no agent is chosen`] : [];
      for (const warning of [...settings.warnings, ...unsupported]) process.stdout.write(`settings: ${warning}\n`);
      applyAgentSettings(settings);
      // Windows and Linux: the app's main process keeps the keys (safeStorage). The stored one is read now, so an agent
      // resolved later has it at once.
      const channel = process.platform === 'darwin' ? null : desktopChannel();
      if (channel) {
        const secrets = createSecretStore({ backend: brokerBackend(channel) });
        useSecrets(secrets);
        await secrets.get(ACCOUNTS.anthropic);
      }
      // A choice made on screen is checked with the provider itself (probe) before it is saved.
      const common = { port, github: null, taskNotesDir: null, setup: { configFile, probe: registry.probe }, activityLog, settingsReset, storeDir: resolveStoreDir({ env: process.env }) };
      // A saved folder that is gone leaves the settings file as it is: a drive mounted again opens as before on the next start.
      const missingFolder = settings.vault ? await savedFolderProblem(settings.vault) : null;
      return settings.vault && !missingFolder
        ? createEditorServer({ ...common, draftsRoot: settings.draftsRoot, ledgerDir: settings.ledgerDir, proposalsDir: settings.proposalsDir, plainRoot: settings.layout === 'plain' ? settings.vault : null, scope: settings.scope, git: settings.git })
        : createEditorServer({ ...common, missingFolder });
    })();
  } else {
    // --run alone keeps the original behaviour (the editor at /). Without --run, or with --drafts-root, / is the read-only list.
    started = (async () => {
      const run = option('--run');
      const explicitDraftsRoot = option('--drafts-root');
      const settings = !run && !explicitDraftsRoot ? loadSettings() : null;
      if (settings) applyAgentSettings(settings);
      if (!run) {
        if (!explicitDraftsRoot) {
          shouldRecordOrigin = true;
        } else if (process.env.BRAGI_CONFIG?.trim()) {
          try {
            const cfgDrafts = loadSettings().draftsRoot;
            shouldRecordOrigin = Boolean(cfgDrafts && path.resolve(explicitDraftsRoot) === path.resolve(cfgDrafts));
          } catch {
            shouldRecordOrigin = false;
          }
        }
      }
      const draftsRoot = explicitDraftsRoot ?? (run ? undefined : defaultDraftsRoot());
      const ledgerDir = draftsRoot === undefined ? null : (option('--ledger') ?? defaultLedgerDir());
      const proposalsDir = option('--proposals') ?? settings?.proposalsDir ?? null;
      const plainRoot = !run && !explicitDraftsRoot && settings?.layout === 'plain' ? settings.vault : null;
      const scope = plainRoot ? settings.scope : null;
      const git = plainRoot ? settings.git : null;
      const prRepos = args.flatMap((a, i) => (a === '--pr-repo' ? [args[i + 1]] : []));
      const publicHost = option('--public-host');
      const verifyAccess = publicHost ? createAccessVerifier({
        teamDomain: option('--access-team'),
        audience: option('--access-aud'),
        emails: args.flatMap((a, i) => (a === '--access-email' ? [args[i + 1]] : [])),
      }) : null;
      // A server logs nothing unless it is told where to.
      const activityPath = option('--activity-log');
      if (args.includes('--activity-log') && (!activityPath || activityPath.startsWith('--'))) throw new Error('--activity-log needs a file path');
      return createEditorServer({ run, draftsRoot, port, prRepos, ledgerDir, proposalsDir, plainRoot, scope, git, draftsIndex: option('--drafts-index') ?? undefined, taskNotesDir: option('--tasknotes') ?? undefined, publicHost, verifyAccess, activityLog: createActivityLog(activityPath && path.resolve(activityPath)), storeDir: resolveStoreDir({ env: process.env }) });
    })();
  }
  started.then(server => {
    const listeningOrigin = `http://127.0.0.1:${server.address().port}`;
    const runtimeConfig = process.env.BRAGI_CONFIG?.trim();
    if (shouldRecordOrigin && runtimeConfig) {
      try {
        const existingLive = readLiveEditorOrigin({ BRAGI_CONFIG: runtimeConfig });
        if (!existingLive) {
          writeEditorOriginFile(runtimeConfig, { origin: listeningOrigin, pid: process.pid });
          const clear = () => clearEditorOriginFile(runtimeConfig, { pid: process.pid });
          const shutdown = (code) => {
            clear();
            let finished = false;
            const done = () => { if (!finished) { finished = true; process.exit(code); } };
            const guard = setTimeout(done, 1500);
            guard.unref?.();
            try {
              server.close(done);
              server.closeIdleConnections?.();
            } catch {
              done();
            }
          };
          server.once('close', clear);
          process.once('exit', clear);
          process.once('SIGINT', () => shutdown(130));
          process.once('SIGTERM', () => shutdown(0));
          if (process.platform !== 'win32') process.once('SIGHUP', () => shutdown(129));
        }
      } catch {
        // Non-fatal: server still runs even if runtime origin file cannot be written.
      }
    }
    process.stdout.write(`Local Editor listening at ${listeningOrigin}\n`);
  }).catch(error => {
    if (error instanceof ConfigError) {
      process.stderr.write(
        `Bragi is not configured: ${error.message}\n` +
        `Set BRAGI_VAULT / BRAGI_CONFIG (or pass --drafts-root), or run with --desktop (with BRAGI_CONFIG=<path>) for the interactive setup wizard.\n`,
      );
    } else if (error?.code === 'EADDRINUSE') {
      const busyPort = Number.isInteger(error.port) ? error.port : port;
      const nextPort = Number.isInteger(busyPort) && busyPort > 0 && busyPort < 65535 ? busyPort + 1 : 4318;
      if (isDesktop) process.stderr.write(`bragi-error: ${error.code}\n`);
      process.stderr.write(`Port ${busyPort} is already in use (EADDRINUSE). Start on another port with: bragi-editor --port ${nextPort}\n`);
    } else {
      process.stderr.write(`${error.message}\n`);
    }
    process.exitCode = 1;
  });
}
