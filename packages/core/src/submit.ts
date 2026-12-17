// Official draft submission service shared by `bragi submit` CLI and `submit_draft` MCP tool.
// Works on plain files without requiring the sidecar SQLite store.
// Invariants:
// - Never writes to ledger/, never adopts/rejects proposals, never creates finished.json.
// - Never overwrites any existing editor-run folder or uncommitted author edits (05_final/editor/<id>/nat-final.md).
// - Enforces strict path containment, symlink rejection, size caps, per-slug locking, atomic staging, and idempotency.
import { randomBytes, randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';
import { assertNoSymlinkSegments, BragiToolError, sha256Hex, SourceError } from '@wle/store';
import { articleFieldsSchema, articleYamlSchema } from './article.ts';
import { ConfigError, loadSettings, resolveEditorBaseUrl, type Scope } from './config.ts';
import { isCopyReviewReport } from './reports.ts';
import { encodeRunKey } from './scan.ts';
import { activeEditorRuns } from './stage.ts';

export const MAX_SUBMIT_CONTENT_BYTES = 2 * 1024 * 1024;
export const MAX_REVIEW_REPORT_BYTES = 2_000_000;

const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,80}$/;
const WINDOWS_RESERVED_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;
const TARGET_ID_RE = /^[a-z0-9-]{1,64}$/;
const AGENT_RE = /^[A-Za-z0-9._:@/-]{1,80}$/;
const FRONTMATTER_RE = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/;
const LOCK_STALE_MS = 5_000;
const LOCK_TIMEOUT_MS = 15_000;

export interface SubmitReviewReportInput {
  markdown: string;
  filename?: string;
}

export interface SubmitArticleMetaInput {
  repo?: string;
  branch?: string;
  pr?: Array<number | string>;
}

export interface SubmitDraftInput {
  slug: string;
  content: string | Uint8Array;
  title?: string;
  medium?: string;
  channel?: string;
  target_id?: string;
  version?: string;
  review_report?: SubmitReviewReportInput;
  article?: SubmitArticleMetaInput;
  author_agent?: string;
  idempotency_key?: string;
  allow_new_version?: boolean;
}

export interface SubmitDraftOptions {
  draftsRoot?: string;
  vault?: string | null;
  layout?: 'plain' | null;
  scope?: Scope | null;
  editorUrl?: string | null;
  env?: Record<string, string | undefined>;
  now?: Date;
}

export interface SupersededUncommittedRun {
  run_key: string;
  rel_path: string;
  edited_targets: string[];
}

export interface SubmitDraftResult {
  created: boolean;
  slug: string;
  title: string;
  medium: string;
  target_id: string;
  version: string;
  run_name: string;
  run_key: string;
  rel_path: string;
  editor_path: string;
  editor_url: string;
  source_sha256: string;
  review_report_file: string | null;
  article_yaml_updated: boolean;
  superseded_uncommitted_run?: SupersededUncommittedRun;
  warnings: string[];
}

interface SubmitManifest {
  schema: 'bragi.submit/1';
  idempotency_key: string | null;
  request_hash: string;
  author_agent: string;
  source_sha256: string;
  submitted_at: string;
  result: Omit<SubmitDraftResult, 'created' | 'editor_url'>;
}

const inside = (parent: string, child: string) => child === parent || child.startsWith(parent + path.sep);
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (isObject(value)) {
    return `{${Object.keys(value)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stableJson(value[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value);
}

/** Derives a safe lowercase ASCII slug from an arbitrary filename (including Japanese filenames). */
export function sanitizeSlugFromFilename(filePath: string): string {
  const base = path.basename(filePath);
  const stem = base
    .replace(/\.(?:md|markdown)$/i, '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64)
    .replace(/-+$/, '');
  if (stem && SLUG_RE.test(stem) && !WINDOWS_RESERVED_RE.test(stem)) return stem;
  return `draft-${sha256Hex(base).slice(0, 8)}`;
}

/** Extracts a single-line title from YAML frontmatter `title`, first `# Heading`, or fallback slug. */
export function extractDraftTitle(markdown: string, fallbackSlug: string): string {
  const clean = markdown.replace(/^\ufeff/, '');
  let body = clean;
  const fmMatch = FRONTMATTER_RE.exec(clean);
  if (fmMatch) {
    body = clean.slice(fmMatch[0].length);
    try {
      const parsed: unknown = parseYaml(fmMatch[1]);
      if (isObject(parsed) && typeof parsed.title === 'string') {
        const fromFm = parsed.title.replace(/[\r\n]+/g, ' ').trim().slice(0, 200);
        if (fromFm) return fromFm;
      }
    } catch {
      // Malformed frontmatter falls back to heading / slug.
    }
  }
  const heading = /^#[ \t]+(.+?)[ \t#]*$/m.exec(body);
  if (heading) {
    const fromHeading = heading[1].replace(/[\r\n]+/g, ' ').trim().slice(0, 200);
    if (fromHeading) return fromHeading;
  }
  return fallbackSlug;
}

/** Plain-workspace slug formula matching apps/editor/plain.mjs `slugFor`. */
function slugForPlain(relPath: string): string {
  const stem = relPath
    .replace(/\.md$/i, '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
  const hash = sha256Hex(relPath).slice(0, 8);
  return stem ? `${stem}-${hash}` : `md-${hash}`;
}

function schemaInvalid(pathName: string, message: string): never {
  throw new BragiToolError('SCHEMA_INVALID', `${pathName}: ${message}`, { issues: [{ path: pathName, message }] });
}

function assertValidSlug(slug: string): void {
  if (typeof slug !== 'string' || !SLUG_RE.test(slug) || WINDOWS_RESERVED_RE.test(slug)) {
    schemaInvalid('slug', 'must match /^[a-z0-9][a-z0-9-]{0,80}$/ and not be a reserved device name');
  }
}

function normalizeReviewFilename(raw: string | undefined, runName: string): string {
  const MAX_LEN = 120;
  const EXT = '.md';
  const PREFIX = 'copy-review-report-';
  if (raw === undefined || raw.trim() === '') return `${PREFIX}${runName}${EXT}`;
  const trimmed = raw.trim();
  if (trimmed.length > MAX_LEN || trimmed.includes('\0') || /[/\\]/.test(trimmed) || trimmed.includes('..') || /[\u0000-\u001f\u007f]/.test(trimmed)) {
    schemaInvalid('review_report.filename', 'must be a plain filename without path separators or control characters');
  }
  let sanitized = trimmed
    .normalize('NFKC')
    .replace(/[^\w.-]+/g, '-')
    .replace(/^\.+/, '')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '');
  if (!sanitized) sanitized = runName;
  if (!/\.md$/i.test(sanitized)) sanitized = `${sanitized}${EXT}`;
  if (!isCopyReviewReport(sanitized)) {
    const rawStem = sanitized.replace(/\.md$/i, '');
    const maxStem = MAX_LEN - PREFIX.length - EXT.length;
    const clippedStem = rawStem.slice(0, maxStem).replace(/-+$/, '') || runName;
    sanitized = `${PREFIX}${clippedStem}${EXT}`;
  } else if (sanitized.length > MAX_LEN) {
    const clippedStem = sanitized.replace(/\.md$/i, '').slice(0, MAX_LEN - EXT.length).replace(/-+$/, '');
    sanitized = `${clippedStem}${EXT}`;
  }
  if (!isCopyReviewReport(sanitized)) {
    return `${PREFIX}${runName}${EXT}`;
  }
  return sanitized;
}

/** Walks `segments` under `realRoot`, allowing dot-prefixed internal Bragi dirs, while forbidding any symlink or escape. */
async function assertNoSymlinkChain(realRoot: string, segments: readonly string[]): Promise<string> {
  let current = realRoot;
  for (const seg of segments) {
    if (!seg || seg === '.' || seg === '..' || seg.includes('\0') || /[/\\]/.test(seg)) {
      throw new SourceError('PATH_TRAVERSAL', `Unsafe path segment: ${JSON.stringify(seg)}`);
    }
    current = path.join(current, seg);
    let info;
    try {
      info = await fs.lstat(current);
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ENOTDIR') break;
      throw e;
    }
    if (info.isSymbolicLink()) {
      throw new SourceError('SYMLINK_FORBIDDEN', 'Symlinks are not allowed', { at: path.relative(realRoot, current).split(path.sep).join('/') });
    }
  }
  const target = path.resolve(realRoot, ...segments);
  if (!inside(realRoot, target)) {
    throw new SourceError('PATH_TRAVERSAL', 'Path resolves outside the root');
  }
  return target;
}

async function fsyncDir(dir: string): Promise<void> {
  if (process.platform === 'win32') return;
  const handle = await fs.open(dir, 'r');
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

async function assertRunPathVacant(runDir: string, label: string): Promise<void> {
  try {
    await fs.lstat(runDir);
    throw new BragiToolError('EXISTS', `Run path already exists: ${label}`);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw e;
  }
}

async function atomicWriteFile(file: string, data: Uint8Array | string, mode = 0o644): Promise<void> {
  const temp = path.join(path.dirname(file), `.${path.basename(file)}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`);
  const handle = await fs.open(temp, 'wx', 0o600);
  try {
    try {
      await handle.writeFile(data);
      if (process.platform !== 'win32') await handle.chmod(mode);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await fs.rename(temp, file);
  } catch (e) {
    await fs.rm(temp, { force: true });
    throw e;
  }
  await fsyncDir(path.dirname(file));
}

async function isLockFileStale(file: string, info: { mtimeMs: number }): Promise<boolean> {
  let stale = Date.now() - info.mtimeMs > LOCK_STALE_MS;
  try {
    const pid = Number((await fs.readFile(file, 'utf8')).split(':')[0]);
    if (Number.isInteger(pid) && pid > 0) {
      try {
        process.kill(pid, 0);
        stale = false;
      } catch (e) {
        stale = (e as NodeJS.ErrnoException).code === 'ESRCH';
      }
    }
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') stale = Date.now() - info.mtimeMs > LOCK_STALE_MS;
  }
  return stale;
}

async function openRecoveryLock(recoveryFile: string): Promise<fs.FileHandle | null> {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      return await fs.open(recoveryFile, 'wx', 0o600);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
    }
    if (attempt === 1) return null;
    let recInfo;
    try {
      recInfo = await fs.lstat(recoveryFile);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw e;
    }
    if (recInfo.isSymbolicLink()) throw new SourceError('SYMLINK_FORBIDDEN', 'Submit recovery lock is a symlink');
    const ageExpired = Date.now() - recInfo.mtimeMs > LOCK_STALE_MS;
    if (!ageExpired && !(await isLockFileStale(recoveryFile, recInfo))) return null;
    try {
      await fs.unlink(recoveryFile);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
    }
  }
  return null;
}

async function removeStaleLock(file: string, observed: { dev: number; ino: number }): Promise<boolean> {
  const recoveryFile = `${file}.recovery`;
  const token = `${process.pid}:${randomBytes(6).toString('hex')}`;
  const recovery = await openRecoveryLock(recoveryFile);
  if (!recovery) return false;
  try {
    await recovery.writeFile(token);
    let current;
    try {
      current = await fs.lstat(file);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return true;
      throw e;
    }
    if (current.isSymbolicLink() || current.dev !== observed.dev || current.ino !== observed.ino) return false;
    if (!(await isLockFileStale(file, current))) return false;
    try {
      await fs.unlink(file);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
    }
    return true;
  } finally {
    await recovery.close();
    try {
      if ((await fs.readFile(recoveryFile, 'utf8')) === token) await fs.unlink(recoveryFile);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
    }
  }
}

async function acquireSubmitLock(lockDir: string, name: string): Promise<() => Promise<void>> {
  const file = path.join(lockDir, `${name}.lock`);
  const token = `${process.pid}:${randomBytes(6).toString('hex')}`;
  const deadline = Date.now() + LOCK_TIMEOUT_MS;
  while (Date.now() < deadline) {
    try {
      const handle = await fs.open(file, 'wx', 0o600);
      try {
        await handle.writeFile(token);
      } finally {
        await handle.close();
      }
      return async () => {
        try {
          if ((await fs.readFile(file, 'utf8')) === token) await fs.unlink(file);
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
        }
      };
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
    }
    let info;
    try {
      info = await fs.lstat(file);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw e;
    }
    if (info.isSymbolicLink()) throw new SourceError('SYMLINK_FORBIDDEN', 'Submit lock is a symlink');
    const stale = await isLockFileStale(file, info);
    if (stale && (await removeStaleLock(file, info))) continue;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new BragiToolError('INTERNAL', `Timed out waiting for submit lock on ${name}`);
}

async function readManifestIfPresent(realRoot: string, runRelSegments: readonly string[]): Promise<SubmitManifest | null> {
  const manifestPath = await assertNoSymlinkChain(realRoot, [...runRelSegments, '.bragi-submit.json']);
  let raw: string;
  try {
    const info = await fs.lstat(manifestPath);
    if (info.isSymbolicLink()) throw new SourceError('SYMLINK_FORBIDDEN', 'Submit manifest is a symlink');
    if (!info.isFile()) return null;
    raw = await fs.readFile(manifestPath, 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw e;
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (isObject(parsed) && parsed.schema === 'bragi.submit/1' && typeof parsed.request_hash === 'string' && isObject(parsed.result)) {
      return parsed as unknown as SubmitManifest;
    }
  } catch {
    // Ignore malformed manifest.
  }
  return null;
}

async function fileExistsNoSymlink(realRoot: string, segments: readonly string[]): Promise<boolean> {
  const target = await assertNoSymlinkChain(realRoot, segments);
  try {
    const info = await fs.lstat(target);
    if (info.isSymbolicLink()) throw new SourceError('SYMLINK_FORBIDDEN', 'Symlinks are not allowed');
    return info.isFile();
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return false;
    throw e;
  }
}

interface ParsedInput {
  slug: string;
  contentBytes: Buffer;
  contentText: string;
  sourceSha: string;
  title: string;
  explicitMedium: string | null;
  targetIdExplicit: string | null;
  versionExplicit: string | null;
  reviewReportBytes: Buffer | null;
  reviewReportSha: string | null;
  reviewReportFilenameRaw: string | undefined;
  articleMeta: { repo?: string; branch?: string; pr: Array<number | string> } | null;
  authorAgent: string;
  idempotencyKey: string | null;
  allowNewVersion: boolean;
}

function validateInput(input: SubmitDraftInput): ParsedInput {
  assertValidSlug(input.slug);
  const contentBytes = typeof input.content === 'string' ? Buffer.from(input.content, 'utf8') : Buffer.from(input.content);
  if (contentBytes.byteLength === 0) schemaInvalid('content', 'must not be empty');
  if (contentBytes.byteLength > MAX_SUBMIT_CONTENT_BYTES) {
    throw new BragiToolError('TOO_LARGE', `content exceeds ${MAX_SUBMIT_CONTENT_BYTES} bytes`);
  }
  if (contentBytes.includes(0)) schemaInvalid('content', 'must not contain NUL bytes');
  const contentText = contentBytes.toString('utf8');

  let title: string;
  if (input.title !== undefined) {
    if (typeof input.title !== 'string' || /[\r\n]/.test(input.title)) schemaInvalid('title', 'must be a single-line string');
    const trimmed = input.title.trim();
    if (!trimmed || trimmed.length > 200) schemaInvalid('title', 'must be 1..200 characters');
    title = trimmed;
  } else {
    title = extractDraftTitle(contentText, input.slug);
  }

  const rawMedium = input.medium !== undefined ? input.medium.trim() : undefined;
  const rawChannel = input.channel !== undefined ? input.channel.trim() : undefined;
  if (rawMedium !== undefined && (!rawMedium || rawMedium.length > 80 || /[\r\n\0]/.test(rawMedium))) {
    schemaInvalid('medium', 'must be 1..80 single-line characters');
  }
  if (rawChannel !== undefined && (!rawChannel || rawChannel.length > 80 || /[\r\n\0]/.test(rawChannel))) {
    schemaInvalid('channel', 'must be 1..80 single-line characters');
  }
  if (rawMedium !== undefined && rawChannel !== undefined && rawMedium !== rawChannel) {
    schemaInvalid('channel', 'medium and channel must match when both are provided');
  }
  const explicitMedium = rawMedium ?? rawChannel ?? null;

  let targetIdExplicit: string | null = null;
  if (input.target_id !== undefined) {
    if (typeof input.target_id !== 'string' || !TARGET_ID_RE.test(input.target_id)) {
      schemaInvalid('target_id', 'must match /^[a-z0-9-]{1,64}$/');
    }
    targetIdExplicit = input.target_id;
  }

  let versionExplicit: string | null = null;
  if (input.version !== undefined) {
    if (typeof input.version !== 'string' || /[\r\n\0]/.test(input.version)) schemaInvalid('version', 'must be a single-line string');
    const trimmed = input.version.trim();
    if (!trimmed || trimmed.length > 64) schemaInvalid('version', 'must be 1..64 characters');
    versionExplicit = trimmed;
  }

  let reviewReportBytes: Buffer | null = null;
  let reviewReportSha: string | null = null;
  if (input.review_report !== undefined) {
    if (!isObject(input.review_report) || typeof input.review_report.markdown !== 'string') {
      schemaInvalid('review_report', 'must be an object with markdown string');
    }
    const bytes = Buffer.from(input.review_report.markdown, 'utf8');
    if (bytes.byteLength === 0) schemaInvalid('review_report.markdown', 'must not be empty');
    if (bytes.byteLength > MAX_REVIEW_REPORT_BYTES) {
      throw new BragiToolError('TOO_LARGE', `review_report exceeds ${MAX_REVIEW_REPORT_BYTES} bytes`);
    }
    if (bytes.includes(0)) schemaInvalid('review_report.markdown', 'must not contain NUL bytes');
    reviewReportBytes = bytes;
    reviewReportSha = sha256Hex(bytes);
  }

  let articleMeta: { repo?: string; branch?: string; pr: Array<number | string> } | null = null;
  if (input.article !== undefined) {
    const parsed = articleFieldsSchema.safeParse(input.article);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      schemaInvalid(`article.${issue?.path.join('.') || ''}`.replace(/\.$/, ''), issue?.message ?? 'invalid article metadata');
    }
    articleMeta = {
      ...(parsed.data.repo !== undefined ? { repo: parsed.data.repo } : {}),
      ...(parsed.data.branch !== undefined ? { branch: parsed.data.branch } : {}),
      pr: parsed.data.pr,
    };
  }

  const authorAgent = input.author_agent ?? 'agent';
  if (typeof authorAgent !== 'string' || !AGENT_RE.test(authorAgent)) {
    schemaInvalid('author_agent', 'must match /^[A-Za-z0-9._:@/-]{1,80}$/');
  }

  let idempotencyKey: string | null = null;
  if (input.idempotency_key !== undefined) {
    if (typeof input.idempotency_key !== 'string' || input.idempotency_key.length < 8 || input.idempotency_key.length > 128 || /[\r\n\0]/.test(input.idempotency_key)) {
      schemaInvalid('idempotency_key', 'must be 8..128 single-line characters');
    }
    idempotencyKey = input.idempotency_key;
  }

  return {
    slug: input.slug,
    contentBytes,
    contentText,
    sourceSha: sha256Hex(contentBytes),
    title,
    explicitMedium,
    targetIdExplicit,
    versionExplicit,
    reviewReportBytes,
    reviewReportSha,
    reviewReportFilenameRaw: input.review_report?.filename,
    articleMeta,
    authorAgent,
    idempotencyKey,
    allowNewVersion: input.allow_new_version === true,
  };
}

interface ScannedRun {
  name: string;
  relPath: string;
  key: string;
  targets: Array<{ id: string }>;
}

async function scanExistingCmsRuns(realRoot: string, slug: string): Promise<{ runs: ScannedRun[]; maxVersion: number }> {
  const slugDir = path.join(realRoot, slug);
  let entries;
  try {
    entries = await fs.readdir(slugDir, { withFileTypes: true });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return { runs: [], maxVersion: 0 };
    throw e;
  }
  const runs: ScannedRun[] = [];
  let maxVersion = 0;
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    const versionMatch = /^editor-run-v([1-9]\d*)$/.exec(entry.name);
    const isUnversioned = entry.name === 'editor-run';
    if (!versionMatch && !isUnversioned) continue;
    const entryPath = path.join(slugDir, entry.name);
    const info = await fs.lstat(entryPath);
    if (info.isSymbolicLink()) {
      throw new SourceError('SYMLINK_FORBIDDEN', `Run folder ${slug}/${entry.name} is a symlink`);
    }
    if (!info.isDirectory()) continue;
    if (versionMatch) maxVersion = Math.max(maxVersion, Number(versionMatch[1]));
    const targetsPath = await assertNoSymlinkSegments(realRoot, `${slug}/${entry.name}/editor-targets.json`);
    let raw: string;
    try {
      raw = await fs.readFile(targetsPath, 'utf8');
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw e;
    }
    if (isUnversioned) maxVersion = Math.max(maxVersion, 1);
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      continue;
    }
    const targets: Array<{ id: string }> = [];
    if (isObject(parsed) && Array.isArray(parsed.targets)) {
      for (const t of parsed.targets) {
        if (isObject(t) && typeof t.id === 'string' && TARGET_ID_RE.test(t.id)) targets.push({ id: t.id });
      }
    }
    const relPath = `${slug}/${entry.name}`;
    runs.push({ name: entry.name, relPath, key: encodeRunKey(relPath), targets });
  }
  return { runs, maxVersion };
}

async function findUncommittedTargets(realRoot: string, run: ScannedRun): Promise<string[]> {
  const edited: string[] = [];
  const runSegments = run.relPath.split('/');
  for (const t of run.targets) {
    const natFinal = await fileExistsNoSymlink(realRoot, [...runSegments, '05_final', 'editor', t.id, 'nat-final.md']);
    if (!natFinal) continue;
    const finished = await fileExistsNoSymlink(realRoot, [...runSegments, '05_final', 'editor', t.id, 'finished.json']);
    if (!finished) edited.push(t.id);
  }
  return edited;
}

async function isRunAnyFinished(realRoot: string, run: ScannedRun): Promise<boolean> {
  const runSegments = run.relPath.split('/');
  for (const t of run.targets) {
    if (await fileExistsNoSymlink(realRoot, [...runSegments, '05_final', 'editor', t.id, 'finished.json'])) return true;
  }
  return false;
}

async function readExistingArticleYaml(realRoot: string, slug: string): Promise<{ present: boolean; valid: boolean; data: { repo?: string; branch?: string; pr: Array<number | string>; medium?: string } | null }> {
  const file = await assertNoSymlinkSegments(realRoot, `${slug}/article.yaml`);
  let raw: string;
  try {
    const info = await fs.lstat(file);
    if (info.isSymbolicLink()) throw new SourceError('SYMLINK_FORBIDDEN', 'article.yaml is a symlink');
    if (!info.isFile()) return { present: true, valid: false, data: null };
    raw = await fs.readFile(file, 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return { present: false, valid: true, data: null };
    throw e;
  }
  try {
    const parsed = articleYamlSchema.parse(parseYaml(raw) ?? {});
    return { present: true, valid: true, data: { ...parsed, pr: parsed.pr } };
  } catch {
    return { present: true, valid: false, data: null };
  }
}

async function writeReviewReportCms(realRoot: string, slug: string, runName: string, bytes: Buffer, sha: string, requestedName: string | undefined): Promise<string> {
  const baseName = normalizeReviewFilename(requestedName, runName);
  const stem = baseName.replace(/\.md$/i, '');
  for (let n = 1; n <= 999; n++) {
    const candidate = n === 1 ? `${stem}.md` : `${stem}-${n}.md`;
    const target = await assertNoSymlinkSegments(realRoot, `${slug}/${candidate}`);
    let existing: Buffer | null = null;
    try {
      const info = await fs.lstat(target);
      if (info.isSymbolicLink()) throw new SourceError('SYMLINK_FORBIDDEN', `${slug}/${candidate} is a symlink`);
      if (info.isFile()) existing = await fs.readFile(target);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
    }
    if (existing !== null) {
      if (sha256Hex(existing) === sha) return candidate;
      continue;
    }
    await atomicWriteFile(target, bytes, 0o644);
    return candidate;
  }
  throw new BragiToolError('INTERNAL', 'Could not allocate a unique copy-review report filename');
}

async function submitCms(draftsRootInput: string, parsed: ParsedInput, baseUrl: string, now: Date): Promise<SubmitDraftResult> {
  const targetId = parsed.targetIdExplicit ?? 'main';
  await fs.mkdir(draftsRootInput, { recursive: true });
  const realRoot = await fs.realpath(draftsRootInput);
  if (!(await fs.stat(realRoot)).isDirectory()) {
    throw new ConfigError(`draftsRoot is not a directory: ${draftsRootInput}`);
  }

  // Validate slug path before creating anything.
  await assertNoSymlinkSegments(realRoot, parsed.slug);
  const lockDir = await assertNoSymlinkChain(realRoot, ['.bragi-submit-locks']);
  await fs.mkdir(lockDir, { recursive: true, mode: 0o700 });
  const lockDirStat = await fs.lstat(lockDir);
  if (lockDirStat.isSymbolicLink() || !lockDirStat.isDirectory() || !inside(realRoot, await fs.realpath(lockDir))) {
    throw new SourceError('SYMLINK_FORBIDDEN', 'Submit lock directory escapes draftsRoot');
  }

  const release = await acquireSubmitLock(lockDir, `slug-${parsed.slug}`);
  try {
    const slugDir = await assertNoSymlinkSegments(realRoot, parsed.slug);
    const existingArticle = await readExistingArticleYaml(realRoot, parsed.slug);
    const resolvedMedium = parsed.explicitMedium ?? existingArticle.data?.medium ?? 'article';

    const requestHash = sha256Hex(
      stableJson({
        slug: parsed.slug,
        content_sha256: parsed.sourceSha,
        title: parsed.title,
        medium: resolvedMedium,
        target_id: targetId,
        version: parsed.versionExplicit,
        review_report_sha256: parsed.reviewReportSha,
        article: parsed.articleMeta,
      }),
    );

    const { runs, maxVersion } = await scanExistingCmsRuns(realRoot, parsed.slug);

    // 1. Strict idempotency check when idempotency_key is provided.
    if (parsed.idempotencyKey !== null) {
      for (const run of runs) {
        const manifest = await readManifestIfPresent(realRoot, run.relPath.split('/'));
        if (manifest && manifest.idempotency_key === parsed.idempotencyKey) {
          if (manifest.request_hash !== requestHash) {
            throw new BragiToolError('IDEMPOTENCY_CONFLICT', `idempotency_key ${JSON.stringify(parsed.idempotencyKey)} was already used with different draft content`);
          }
          return {
            ...manifest.result,
            created: false,
            editor_url: `${baseUrl}${manifest.result.editor_path}`,
          };
        }
      }
    }

    // 2. Check active run(s) for uncommitted human edits (`nat-final.md` without `finished.json`).
    const activeRuns = activeEditorRuns(runs);
    let supersededUncommitted: SupersededUncommittedRun | undefined;
    const warnings: string[] = [];

    for (const run of activeRuns) {
      const editedTargets = await findUncommittedTargets(realRoot, run);
      if (editedTargets.length > 0) {
        if (!parsed.allowNewVersion) {
          throw new BragiToolError(
            'UNCOMMITTED_EDITS_EXIST',
            `Draft "${parsed.slug}" has uncommitted edits in ${run.name} (${editedTargets.join(', ')}). Finish or discard them in the editor, or pass allow_new_version / --new-version.`,
            {
              active_run_key: run.key,
              editor_url: `${baseUrl}/r/${run.key}/`,
              edited_targets: editedTargets,
            },
          );
        }
        supersededUncommitted = { run_key: run.key, rel_path: run.relPath, edited_targets: editedTargets };
        warnings.push(`Preserved uncommitted edits in ${run.name} (${editedTargets.join(', ')}); created a newer version without modifying it.`);
      }
    }

    // 3. Content-based dedupe when idempotency_key is omitted and no uncommitted edits exist.
    if (parsed.idempotencyKey === null && !supersededUncommitted && activeRuns.length === 1) {
      const latestActive = activeRuns[0];
      const manifest = await readManifestIfPresent(realRoot, latestActive.relPath.split('/'));
      if (manifest && manifest.request_hash === requestHash && !(await isRunAnyFinished(realRoot, latestActive))) {
        return {
          ...manifest.result,
          created: false,
          editor_url: `${baseUrl}${manifest.result.editor_path}`,
        };
      }
    }

    // 4. Create slug dir and verify it is a real directory inside draftsRoot.
    await fs.mkdir(slugDir, { recursive: true });
    const slugInfo = await fs.lstat(slugDir);
    if (slugInfo.isSymbolicLink() || !slugInfo.isDirectory() || !inside(realRoot, await fs.realpath(slugDir))) {
      throw new SourceError('SYMLINK_FORBIDDEN', `Article folder ${parsed.slug} escapes draftsRoot`);
    }

    // 5. Stage new run directory atomically.
    const nextVersion = maxVersion + 1;
    const runName = `editor-run-v${nextVersion}`;
    const versionLabel = parsed.versionExplicit ?? `v${nextVersion}`;
    const runDir = await assertNoSymlinkSegments(realRoot, `${parsed.slug}/${runName}`);
    const stagingName = `.editor-run-submit-${randomUUID()}.tmp`;
    const stagingDir = path.join(slugDir, stagingName);

    await fs.mkdir(stagingDir, { mode: 0o700 });
    try {
      const finalDir = path.join(stagingDir, '05_final');
      await fs.mkdir(finalDir, { recursive: true });
      await atomicWriteFile(path.join(finalDir, 'draft.md'), parsed.contentBytes, 0o644);

      const targetObj = {
        id: targetId,
        title: parsed.title,
        medium: resolvedMedium,
        version: versionLabel,
        source: '05_final/draft.md',
      };
      await atomicWriteFile(path.join(stagingDir, 'editor-targets.json'), JSON.stringify({ createdBy: 'submit', targets: [targetObj] }, null, 2) + '\n', 0o644);

      // 6. Optional review report placement (never overwrites existing report with different content).
      let reviewReportFile: string | null = null;
      if (parsed.reviewReportBytes !== null && parsed.reviewReportSha !== null) {
        reviewReportFile = await writeReviewReportCms(
          realRoot,
          parsed.slug,
          runName,
          parsed.reviewReportBytes,
          parsed.reviewReportSha,
          parsed.reviewReportFilenameRaw,
        );
      }

      // 7. Safe article.yaml merge (never overwrites corrupt article.yaml, never drops existing repo/branch/pr).
      let articleYamlUpdated = false;
      const wantsArticleWrite = parsed.explicitMedium !== null || parsed.articleMeta !== null;
      if (wantsArticleWrite) {
        if (existingArticle.present && !existingArticle.valid) {
          warnings.push('existing article.yaml could not be parsed; left untouched');
        } else {
          const prev = existingArticle.data;
          const mergedPrs: Array<number | string> = [];
          for (const ref of [...(prev?.pr ?? []), ...(parsed.articleMeta?.pr ?? [])]) {
            if (!mergedPrs.includes(ref)) mergedPrs.push(ref);
          }
          const nextObj: Record<string, unknown> = {};
          const repo = parsed.articleMeta?.repo ?? prev?.repo;
          const branch = parsed.articleMeta?.branch ?? prev?.branch;
          const medium = parsed.explicitMedium ?? prev?.medium;
          if (repo !== undefined) nextObj.repo = repo;
          if (branch !== undefined) nextObj.branch = branch;
          if (mergedPrs.length > 0) nextObj.pr = mergedPrs;
          if (medium !== undefined) nextObj.medium = medium;
          articleYamlSchema.parse(nextObj);
          const nextYaml = `${stringifyYaml(nextObj, { lineWidth: 0 }).trimEnd()}\n`;
          const articlePath = await assertNoSymlinkSegments(realRoot, `${parsed.slug}/article.yaml`);
          const prevRaw = existingArticle.present ? await fs.readFile(articlePath, 'utf8') : null;
          if (prevRaw !== nextYaml) {
            await atomicWriteFile(articlePath, nextYaml, 0o644);
            articleYamlUpdated = true;
          }
        }
      }

      const relPath = `${parsed.slug}/${runName}`;
      const runKey = encodeRunKey(relPath);
      const editorPath = `/r/${runKey}/`;
      const resultCore: Omit<SubmitDraftResult, 'created' | 'editor_url'> = {
        slug: parsed.slug,
        title: parsed.title,
        medium: resolvedMedium,
        target_id: targetId,
        version: versionLabel,
        run_name: runName,
        run_key: runKey,
        rel_path: relPath,
        editor_path: editorPath,
        source_sha256: parsed.sourceSha,
        review_report_file: reviewReportFile,
        article_yaml_updated: articleYamlUpdated,
        ...(supersededUncommitted ? { superseded_uncommitted_run: supersededUncommitted } : {}),
        warnings,
      };
      const manifest: SubmitManifest = {
        schema: 'bragi.submit/1',
        idempotency_key: parsed.idempotencyKey,
        request_hash: requestHash,
        author_agent: parsed.authorAgent,
        source_sha256: parsed.sourceSha,
        submitted_at: now.toISOString(),
        result: resultCore,
      };
      await atomicWriteFile(path.join(stagingDir, '.bragi-submit.json'), JSON.stringify(manifest, null, 2) + '\n', 0o644);
      if (process.platform !== 'win32') await fs.chmod(stagingDir, 0o755);
      await assertRunPathVacant(runDir, `${parsed.slug}/${runName}`);
      await fs.rename(stagingDir, runDir);
      await fsyncDir(slugDir);

      return {
        ...resultCore,
        created: true,
        editor_url: `${baseUrl}${editorPath}`,
      };
    } catch (e) {
      await fs.rm(stagingDir, { recursive: true, force: true });
      throw e;
    }
  } finally {
    await release();
  }
}

async function submitPlain(vaultRootInput: string, scope: Scope | null, parsed: ParsedInput, baseUrl: string, now: Date): Promise<SubmitDraftResult> {
  const targetId = 'text';
  const realVault = await fs.realpath(vaultRootInput);
  if (!(await fs.stat(realVault)).isDirectory()) {
    throw new ConfigError(`vault is not a directory: ${vaultRootInput}`);
  }
  const folder = scope?.folders && scope.folders.length > 0 ? scope.folders[0].replace(/^\/+|\/+$/g, '') : '';
  const relFile = folder ? `${folder}/${parsed.slug}.md` : `${parsed.slug}.md`;
  const originFile = await assertNoSymlinkSegments(realVault, relFile);
  const plainSlug = slugForPlain(relFile);
  const resolvedMedium = parsed.explicitMedium ?? 'article';

  const lockDir = await assertNoSymlinkChain(realVault, ['.bragi', '.submit-locks']);
  await fs.mkdir(lockDir, { recursive: true, mode: 0o700 });
  const release = await acquireSubmitLock(lockDir, `plain-${plainSlug}`);
  try {
    const runsBase = await assertNoSymlinkChain(realVault, ['.bragi', 'runs', plainSlug]);
    await fs.mkdir(runsBase, { recursive: true });
    const entries = await fs.readdir(runsBase, { withFileTypes: true }).catch(() => []);
    const verNums = entries
      .filter((e) => e.isDirectory() && /^v([1-9]\d*)$/.test(e.name))
      .map((e) => Number(e.name.slice(1)))
      .sort((a, b) => a - b);

    const requestHash = sha256Hex(
      stableJson({
        layout: 'plain',
        relFile,
        content_sha256: parsed.sourceSha,
        title: parsed.title,
        medium: resolvedMedium,
        version: parsed.versionExplicit,
        review_report_sha256: parsed.reviewReportSha,
      }),
    );

    if (parsed.idempotencyKey !== null) {
      for (const n of verNums) {
        const manifest = await readManifestIfPresent(realVault, ['.bragi', 'runs', plainSlug, `v${n}`]);
        if (manifest && manifest.idempotency_key === parsed.idempotencyKey) {
          if (manifest.request_hash !== requestHash) {
            throw new BragiToolError('IDEMPOTENCY_CONFLICT', `idempotency_key ${JSON.stringify(parsed.idempotencyKey)} was already used with different draft content`);
          }
          return { ...manifest.result, created: false, editor_url: `${baseUrl}${manifest.result.editor_path}` };
        }
      }
    }

    const latest = verNums.at(-1) ?? 0;
    const latestRunSegs = latest > 0 ? ['.bragi', 'runs', plainSlug, `v${latest}`] : null;
    const latestFinished = latestRunSegs ? await fileExistsNoSymlink(realVault, [...latestRunSegs, '05_final', 'editor', targetId, 'finished.json']) : false;
    const latestUncommitted = latestRunSegs
      ? (await fileExistsNoSymlink(realVault, [...latestRunSegs, '05_final', 'editor', targetId, 'nat-final.md'])) && !latestFinished
      : false;

    if (latestUncommitted) {
      const activeKey = encodeRunKey(`${plainSlug}/v${latest}`);
      throw new BragiToolError(
        'UNCOMMITTED_EDITS_EXIST',
        `Plain draft "${relFile}" has uncommitted edits in v${latest}. Finish or discard them in the editor before submitting a new version.`,
        { active_run_key: activeKey, editor_url: `${baseUrl}/r/${activeKey}/`, edited_targets: [targetId] },
      );
    }

    if (parsed.idempotencyKey === null && latestRunSegs && !latestFinished) {
      const manifest = await readManifestIfPresent(realVault, latestRunSegs);
      if (manifest && manifest.request_hash === requestHash) {
        return { ...manifest.result, created: false, editor_url: `${baseUrl}${manifest.result.editor_path}` };
      }
    }

    let originExists = false;
    let existingOriginBytes: Buffer | null = null;
    try {
      const info = await fs.lstat(originFile);
      if (info.isSymbolicLink()) throw new SourceError('SYMLINK_FORBIDDEN', `${relFile} is a symlink`);
      if (info.isFile()) {
        originExists = true;
        existingOriginBytes = await fs.readFile(originFile);
      }
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
    }

    if (originExists) {
      if (!parsed.allowNewVersion) {
        throw new BragiToolError('EXISTS', `Plain draft "${relFile}" already exists; pass allow_new_version / --new-version after finishing to replace it with a backup`);
      }
      if (latest > 0 && !latestFinished) {
        throw new BragiToolError('EXISTS', `Plain draft "${relFile}" has an unfinished version v${latest}; finish it first before replacing`);
      }
    }

    const nextVersion = latest + 1;
    const runName = `v${nextVersion}`;
    const versionLabel = parsed.versionExplicit ?? runName;
    const runDir = path.join(runsBase, runName);
    const stagingDir = path.join(runsBase, `.submit-${randomUUID()}.tmp`);
    const warnings: string[] = [];

    let resultCore: Omit<SubmitDraftResult, 'created' | 'editor_url'>;
    let editorPath: string;

    // Stage and commit the run folder BEFORE touching originFile or backups so a staging/rename failure leaves originFile untouched.
    await fs.mkdir(stagingDir, { mode: 0o700 });
    try {
      await atomicWriteFile(path.join(stagingDir, 'source.md'), parsed.contentBytes, 0o644);
      const targetObj = {
        id: targetId,
        title: parsed.title,
        medium: resolvedMedium,
        version: versionLabel,
        source: 'source.md',
        origin: relFile,
        originSha256: parsed.sourceSha,
      };
      await atomicWriteFile(path.join(stagingDir, 'editor-targets.json'), JSON.stringify({ createdBy: 'submit', targets: [targetObj] }, null, 2) + '\n', 0o644);

      let reviewReportFile: string | null = null;
      if (parsed.reviewReportBytes !== null) {
        const reportName = normalizeReviewFilename(parsed.reviewReportFilenameRaw, runName);
        await fs.mkdir(path.join(stagingDir, '05_final'), { recursive: true });
        await atomicWriteFile(path.join(stagingDir, '05_final', reportName), parsed.reviewReportBytes, 0o644);
        reviewReportFile = `05_final/${reportName}`;
        warnings.push('plain workspace keeps review report inside the run folder to avoid listing it as a draft');
      }

      const relPath = `${plainSlug}/${runName}`;
      const runKey = encodeRunKey(relPath);
      editorPath = `/r/${runKey}/`;
      resultCore = {
        slug: plainSlug,
        title: parsed.title,
        medium: resolvedMedium,
        target_id: targetId,
        version: versionLabel,
        run_name: runName,
        run_key: runKey,
        rel_path: relPath,
        editor_path: editorPath,
        source_sha256: parsed.sourceSha,
        review_report_file: reviewReportFile,
        article_yaml_updated: false,
        warnings,
      };
      const manifest: SubmitManifest = {
        schema: 'bragi.submit/1',
        idempotency_key: parsed.idempotencyKey,
        request_hash: requestHash,
        author_agent: parsed.authorAgent,
        source_sha256: parsed.sourceSha,
        submitted_at: now.toISOString(),
        result: resultCore,
      };
      await atomicWriteFile(path.join(stagingDir, '.bragi-submit.json'), JSON.stringify(manifest, null, 2) + '\n', 0o644);
      if (process.platform !== 'win32') await fs.chmod(stagingDir, 0o755);
      await assertRunPathVacant(runDir, `${plainSlug}/${runName}`);
      await fs.rename(stagingDir, runDir);
      await fsyncDir(runsBase);
    } catch (e) {
      await fs.rm(stagingDir, { recursive: true, force: true });
      throw e;
    }

    // Write backup (if replacing) and originFile; roll back runDir if this step fails so retries stay idempotent.
    let backupFile: string | null = null;
    try {
      if (originExists && existingOriginBytes !== null) {
        const backupsDir = await assertNoSymlinkChain(realVault, ['.bragi', 'backups']);
        await fs.mkdir(backupsDir, { recursive: true });
        const stamp = now.toISOString().replace(/[:.]/g, '-');
        backupFile = path.join(backupsDir, `${plainSlug}-v${latest}-${stamp}-${randomUUID().slice(0, 6)}.md`);
        await atomicWriteFile(backupFile, existingOriginBytes, 0o644);
      }
      await fs.mkdir(path.dirname(originFile), { recursive: true });
      await atomicWriteFile(originFile, parsed.contentBytes, 0o644);
    } catch (e) {
      await fs.rm(runDir, { recursive: true, force: true });
      if (backupFile) await fs.rm(backupFile, { force: true });
      throw e;
    }

    return { ...resultCore, created: true, editor_url: `${baseUrl}${editorPath}` };
  } finally {
    await release();
  }
}

/**
 * Submits a Markdown draft into Bragi (CMS mode or plain workspace mode) and returns the clickable editor URL.
 * Pure file operations: no SQLite store required, never touches ledger/ or finished.json.
 */
export async function submitDraft(options: SubmitDraftOptions, input: SubmitDraftInput): Promise<SubmitDraftResult> {
  const env = options.env ?? process.env;
  const parsed = validateInput(input);
  let settings: ReturnType<typeof loadSettings> | null = null;
  try {
    settings = loadSettings(env);
  } catch (e) {
    // Allow explicit options.draftsRoot without requiring BRAGI_CONFIG to exist, but propagate real ConfigError when config is broken.
    if (e instanceof ConfigError && env.BRAGI_CONFIG) throw e;
  }

  const baseUrl = resolveEditorBaseUrl(options.editorUrl, env, settings);
  const now = options.now ?? new Date();
  const effectiveLayout = options.layout !== undefined ? options.layout : options.draftsRoot ? null : (settings?.layout ?? null);

  if (effectiveLayout === 'plain') {
    const vaultRoot = options.vault ?? settings?.vault ?? null;
    if (!vaultRoot) {
      throw new ConfigError('vault is not configured for plain layout. Set BRAGI_VAULT or BRAGI_CONFIG.');
    }
    return submitPlain(vaultRoot, options.scope ?? settings?.scope ?? null, parsed, baseUrl, now);
  }

  const draftsRoot = options.draftsRoot ?? settings?.draftsRoot ?? null;
  if (!draftsRoot) {
    throw new ConfigError('the drafts folder is not configured. Pass --drafts-root, or set BRAGI_DRAFTS, or set BRAGI_VAULT (or BRAGI_CONFIG).');
  }
  return submitCms(draftsRoot, parsed, baseUrl, now);
}
