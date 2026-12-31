// Where things live and what they are called. Nothing in the repository names a person, a vault or a subject:
// everything that differs between installations is read here, from the environment or from one JSON file.
//
// Precedence (highest first): a command-line flag or an option passed in -> environment -> the JSON file -> the default.
//
//   BRAGI_CONFIG       path of a JSON file with the same keys as below (optional)
//   BRAGI_VAULT        the folder everything is under (relative paths below are resolved against it)
//   BRAGI_DRAFTS       articles folder                    default: drafts
//   BRAGI_LEDGER       decision ledger folder             default: ledger
//   BRAGI_PROPOSALS    proposed-decisions folder          default: proposals
//   BRAGI_TASKNOTES    task notes folder (due dates)      default: none
//   BRAGI_TIMEZONE     IANA time zone for the dates written into files (default: the machine's)
//   BRAGI_AUTHOR       what the person who decides is called in labels and in `decided_by`   default: 著者
//   BRAGI_TASK_IDS     task id patterns an article may mention, regex sources separated by "|||"   default: none
// The file may also hold "stageLabels": { "<stage>": "<label>" }; "{author}" in a label is replaced by the author name.
// A top-level key this version does not know is ignored and named in `warnings`, so a file from a newer version stays usable.
// A known key of the wrong type is refused.
import { mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { buildMediumAliases, type MediumAliases } from './medium.ts';
import { parseHygieneSettings, type HygieneSettings } from './lifecycle.ts';

function nativeRealpath(p: string): string {
  try {
    return typeof realpathSync.native === 'function' ? realpathSync.native(p) : realpathSync(p);
  } catch {
    return realpathSync(p);
  }
}

/**
 * Resolves symlinks on the deepest existing ancestor of `target` using `realpathSync.native`
 * (expanding Windows 8.3 short paths) and re-attaches non-existent trailing segments.
 */
export function resolveRealPathWithMissing(target: string): string {
  const abs = path.resolve(target);
  const missing: string[] = [];
  let current = abs;
  while (true) {
    try {
      const real = nativeRealpath(current);
      return missing.length > 0 ? path.join(real, ...missing.reverse()) : real;
    } catch (e) {
      const code = (e as NodeJS.ErrnoException)?.code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') {
        return abs;
      }
      const parent = path.dirname(current);
      if (parent === current) return abs;
      missing.push(path.basename(current));
      current = parent;
    }
  }
}

export function normalizePathForCompare(p: string): string {
  const resolved = path.resolve(p);
  if (process.platform === 'win32') {
    return resolved.replace(/^[A-Za-z]:/, (d) => d.toUpperCase()).toLowerCase();
  }
  return resolved;
}

/** True when `target` resolves inside (or equal to) `root`, defending against `..`, symlinks, and Windows short/case paths. */
export function isPathContainedIn(root: string, target: string): boolean {
  const realRoot = normalizePathForCompare(resolveRealPathWithMissing(root));
  const realTarget = normalizePathForCompare(resolveRealPathWithMissing(target));
  const rel = path.relative(realRoot, realTarget);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

export const DEFAULT_AUTHOR = '著者';
const DEFAULT_RELATIVE = { drafts: 'drafts', ledger: 'ledger', proposals: 'proposals' } as const;
const PLAIN_DEFAULT_RELATIVE = { drafts: '.bragi/runs', ledger: '.bragi/ledger', proposals: '.bragi/proposals' } as const;

const STAGE_KEYS = ['writing', 'awaiting-decision', 'awaiting-confirm', 'confirmed', 'awaiting-pr', 'pr-unknown', 'gate-ci', 'merge-ready', 'published'] as const;

export const DEFAULT_STAGE_LABELS: Record<(typeof STAGE_KEYS)[number], string> = {
  writing: '下書き',
  'awaiting-decision': '回答が必要',
  'awaiting-confirm': '確認が必要',
  confirmed: '完了',
  'awaiting-pr': '完了',
  'pr-unknown': '完了',
  'gate-ci': '完了・PR オープン',
  'merge-ready': '完了・マージ可',
  published: '完了',
};

// Which of a folder's .md files are the writer's articles. `folders` are relative to the vault ('' is the vault itself);
// each one contributes the .md files directly inside it, not its subfolders.
const scopeSchema = z.object({
  kind: z.enum(['obsidian', 'github', 'folder', 'sample']),
  folders: z.array(z.string()),
  frontmatter: z.object({ key: z.string().min(1), value: z.string() }).optional(),
});
export type Scope = z.infer<typeof scopeSchema>;

// A choice of agent. The id is any string here: which ids can run is the editor's business, so a newer one does not make the
// file unreadable.
const providerSchema = z.object({
  id: z.string().min(1),
  bin: z.string().min(1).optional(),
  model: z.string().min(1).nullable().optional(),
  baseUrl: z.string().min(1).nullable().optional(),
});
export type ProviderChoice = z.infer<typeof providerSchema>;

const COPY_SOURCE_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const COPY_LOCALE_RE = /^[a-z]{2,3}(-[A-Za-z0-9]+)*$/;
const GITHUB_PART_RE = /^[A-Za-z0-9_.-]{1,100}$/;
const BAD_BRANCH_RE = /[\s\0-\x1f\x7f~^:?*[\\]/;
const DRIVE_PREFIX_RE = /^[A-Za-z]:/;

function isSafeCopyLabel(label: string): boolean {
  if (label.length < 1 || label.length > 80) return false;
  if (/[/\\\u0000-\u001f\u007f]/.test(label)) return false;
  if (DRIVE_PREFIX_RE.test(label) || label === '.' || label === '..' || label.startsWith('~')) return false;
  return true;
}

function isSafeRepoRelPath(rel: string): boolean {
  if (rel.length === 0 || rel.includes('\0') || rel.includes('\\')) return false;
  if (path.posix.isAbsolute(rel) || path.win32.isAbsolute(rel)) return false;
  const segments = rel.normalize('NFC').split('/');
  for (const segment of segments) {
    if (segment === '' || segment.startsWith('.') || DRIVE_PREFIX_RE.test(segment)) return false;
  }
  return true;
}

const copySourceGithubSchema = z.object({
  owner: z.string().regex(GITHUB_PART_RE, 'must be a GitHub owner name'),
  repo: z.string().regex(GITHUB_PART_RE, 'must be a GitHub repository name'),
  base: z.string().min(1).refine((s) => !s.startsWith('-') && !BAD_BRANCH_RE.test(s), 'must be a valid git branch name'),
});

export const copySourceSchema = z.object({
  id: z.string().regex(COPY_SOURCE_ID_RE, 'must match /^[a-z0-9][a-z0-9_-]{0,63}$/'),
  label: z.string().refine(isSafeCopyLabel, 'must be 1..80 chars without path separators or control characters'),
  adapter: z.enum(['xcstrings', 'json', 'snapshot']),
  repo: z.string().min(1).refine((s) => !s.includes('\0'), 'must not contain NUL'),
  files: z.array(z.string().refine(isSafeRepoRelPath, 'must be a safe repo-relative POSIX path')).optional(),
  screenshots: z.string().refine(isSafeRepoRelPath, 'must be a safe repo-relative POSIX path').optional(),
  locales: z.array(z.string().regex(COPY_LOCALE_RE, 'must be a valid BCP 47 locale')).min(1).max(8).optional(),
  github: copySourceGithubSchema.optional(),
});

export type CopySourceConfig = z.infer<typeof copySourceSchema>;

const fileSchema = z
  .object({
    vault: z.string().min(1),
    drafts: z.string().min(1),
    ledger: z.string().min(1),
    // Optional alias for `ledger` (e.g. "bragi-rules" for Obsidian visibility); validated to stay inside `vault`.
    ledgerDir: z.string().min(1).refine((s) => !s.includes('\0'), 'must not contain NUL'),
    proposals: z.string().min(1),
    taskNotes: z.string().min(1).nullable(),
    author: z.string().min(1),
    taskIds: z.array(z.string().min(1)),
    stageLabels: z.partialRecord(z.enum(STAGE_KEYS), z.string().min(1)),
    lang: z.enum(['ja', 'en']),
    // Written by the desktop app's first-launch screen.
    layout: z.enum(['plain']),
    agent: z.enum(['claude', 'codex', 'anthropic', 'hermes']),
    claudeBin: z.string().min(1),
    provider: providerSchema,
    distillProvider: providerSchema,
    scope: scopeSchema,
    // GitHub kind: finishing a draft also commits that one file (never pushes).
    git: z.object({ commit: z.boolean() }),
    // Registered UI copy repositories (server-only repo path; never exposed over HTTP API).
    copySources: z.array(copySourceSchema),
    // The desktop app's recently opened places. Only the editor reads it, entry by entry, so a damaged one cannot make this file unreadable.
    recentWorkspaces: z.unknown(),
    writingChannels: z.unknown(),
    mediumAliases: z.unknown(),
    // Base URL of the Bragi editor used when returning clickable links (e.g. http://127.0.0.1:4327 or https://editor.example.com).
    editorUrl: z.string().min(1),
    // Draft hygiene settings (parsed permissively so invalid values warn and fall back to defaults instead of blocking startup).
    hygiene: z.unknown(),
    // Generic webhook settings (parsed permissively so invalid entries emit redacted warnings without wiping desktop config).
    webhooks: z.unknown(),
  })
  .partial();

export type OnFinishWebhookFileConfig = {
  url?: string;
  secret?: string;
  authorization?: string;
  timeoutMs?: number;
  headers?: Record<string, string>;
};

export type WebhooksSettings = {
  onFinish: OnFinishWebhookFileConfig | null;
};

const ON_FINISH_CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
const ON_FINISH_NON_LATIN1_RE = /[^\u0000-\u00ff]/;
const ON_FINISH_HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

function parseWebhooksSettings(raw: unknown): { webhooks: WebhooksSettings; warnings: string[] } {
  if (raw === undefined || raw === null) return { webhooks: { onFinish: null }, warnings: [] };
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    return { webhooks: { onFinish: null }, warnings: ['setting "webhooks" must be an object and is ignored'] };
  }
  const obj = raw as Record<string, unknown>;
  const warnings: string[] = [];
  for (const key of Object.keys(obj)) {
    if (key !== 'onFinish') warnings.push(`unknown setting "webhooks.${key}" is ignored`);
  }
  const onFinishRaw = obj.onFinish;
  if (onFinishRaw === undefined || onFinishRaw === null) {
    return { webhooks: { onFinish: null }, warnings };
  }
  if (typeof onFinishRaw !== 'object' || Array.isArray(onFinishRaw)) {
    warnings.push('setting "webhooks.onFinish" must be an object and is ignored');
    return { webhooks: { onFinish: null }, warnings };
  }
  const entry = onFinishRaw as Record<string, unknown>;
  const onFinish: OnFinishWebhookFileConfig = {};

  if (entry.url !== undefined && entry.url !== null) {
    if (typeof entry.url !== 'string' || !entry.url.trim() || ON_FINISH_CONTROL_CHAR_RE.test(entry.url)) {
      warnings.push('setting "webhooks.onFinish.url" is invalid and is ignored');
    } else {
      let parsedUrl: URL | null = null;
      try {
        parsedUrl = new URL(entry.url.trim());
      } catch {
        warnings.push('setting "webhooks.onFinish.url" is invalid and is ignored');
      }
      if (parsedUrl) {
        if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
          warnings.push('setting "webhooks.onFinish.url" must use http: or https: and is ignored');
        } else if (parsedUrl.username !== '' || parsedUrl.password !== '') {
          warnings.push('setting "webhooks.onFinish.url" must not contain credentials and is ignored');
        } else if (parsedUrl.hash !== '' || entry.url.includes('#')) {
          warnings.push('setting "webhooks.onFinish.url" must not contain a fragment and is ignored');
        } else {
          onFinish.url = parsedUrl.href;
        }
      }
    }
  }
  if (entry.secret !== undefined) {
    if (typeof entry.secret === 'string' && !ON_FINISH_CONTROL_CHAR_RE.test(entry.secret)) {
      if (entry.secret.length > 0) onFinish.secret = entry.secret;
    } else {
      warnings.push('setting "webhooks.onFinish.secret" is invalid and is ignored');
    }
  }
  if (entry.authorization !== undefined) {
    if (typeof entry.authorization === 'string' && !ON_FINISH_CONTROL_CHAR_RE.test(entry.authorization) && !ON_FINISH_NON_LATIN1_RE.test(entry.authorization)) {
      if (entry.authorization.length > 0) onFinish.authorization = entry.authorization;
    } else {
      warnings.push('setting "webhooks.onFinish.authorization" is invalid and is ignored');
    }
  }
  if (entry.timeoutMs !== undefined) {
    if (typeof entry.timeoutMs === 'number' && Number.isFinite(entry.timeoutMs)) {
      onFinish.timeoutMs = entry.timeoutMs;
    } else {
      warnings.push('setting "webhooks.onFinish.timeoutMs" is invalid and is ignored');
    }
  }
  if (entry.headers !== undefined) {
    if (entry.headers && typeof entry.headers === 'object' && !Array.isArray(entry.headers)) {
      const headers: Record<string, string> = {};
      for (const [k, v] of Object.entries(entry.headers as Record<string, unknown>)) {
        if (ON_FINISH_HEADER_NAME_RE.test(k) && typeof v === 'string' && !ON_FINISH_CONTROL_CHAR_RE.test(v) && !ON_FINISH_NON_LATIN1_RE.test(v)) {
          headers[k] = v;
        } else {
          warnings.push('an invalid entry in "webhooks.onFinish.headers" is ignored');
        }
      }
      if (Object.keys(headers).length > 0) onFinish.headers = headers;
    } else {
      warnings.push('setting "webhooks.onFinish.headers" must be an object and is ignored');
    }
  }
  return { webhooks: { onFinish: Object.keys(onFinish).length > 0 ? onFinish : null }, warnings };
}

export class ConfigError extends Error {}

export type Settings = {
  vault: string | null;
  /** Absolute paths, or null when neither an absolute path nor a vault was given. */
  draftsRoot: string | null;
  ledgerDir: string | null;
  proposalsDir: string | null;
  taskNotesDir: string | null;
  /** The folder name proposals live in, used to put them next to an explicitly given ledger folder. */
  proposalsName: string;
  author: string;
  taskIdPatterns: RegExp[];
  stageLabels: Record<(typeof STAGE_KEYS)[number], string>;
  /** The editor's interface language when set; otherwise the browser decides. */
  lang: 'ja' | 'en' | null;
  /** 'plain': the vault is a folder of ordinary .md files (the desktop app). null: one folder per article (the default). */
  layout: 'plain' | null;
  agent: 'claude' | 'codex' | 'anthropic' | 'hermes' | null;
  claudeBin: string | null;
  provider: ProviderChoice | null;
  /** Accepted so a file may hold it; nothing reads it yet. */
  distillProvider: ProviderChoice | null;
  /** The articles the list shows; null shows every .md in the vault, as before this setting existed. */
  scope: Scope | null;
  git: { commit: boolean } | null;
  /** Registered UI copy repositories (server-only repo path; defaults to empty array). */
  copySources: CopySourceConfig[];
  /** Base URL of the Bragi editor when configured via BRAGI_EDITOR_URL or editorUrl; null otherwise. */
  editorUrl: string | null;
  /** Normalized medium names scoped to this configuration. */
  mediumAliases?: MediumAliases;
  /** Draft hygiene settings (auto-archive done drafts and inactive draft nudges). */
  hygiene: HygieneSettings;
  /** Generic webhook settings (server-only; never exposed over HTTP API). */
  webhooks: WebhooksSettings;
  /** What was ignored in the settings file. Names keys, never their values. */
  warnings: string[];
};

export const DEFAULT_EDITOR_PORT = 4317;
export const EDITOR_ORIGIN_FILE = 'editor-origin.json';

export function editorOriginPathFor(configPath: string): string {
  return path.join(path.dirname(path.resolve(configPath)), EDITOR_ORIGIN_FILE);
}

export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function isLoopbackOriginUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    return parsed.protocol === 'http:' && (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost');
  } catch {
    return false;
  }
}

/**
 * Reads a live editor origin recorded next to BRAGI_CONFIG (written by Bragi.app or `bragi-editor`).
 * Strictly read-only, checks PID liveness, and accepts only validated loopback http:// origins.
 */
export function readLiveEditorOrigin(
  env: Record<string, string | undefined> = process.env,
  { isPidAlive = isProcessAlive }: { isPidAlive?: (pid: number) => boolean } = {},
): string | null {
  const cfg = env.BRAGI_CONFIG?.trim();
  if (!cfg) return null;
  let raw: string;
  try {
    raw = readFileSync(editorOriginPathFor(cfg), 'utf8');
  } catch {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const rec = parsed as { origin?: unknown; pid?: unknown };
  if (typeof rec.origin !== 'string' || typeof rec.pid !== 'number' || !Number.isInteger(rec.pid) || rec.pid <= 0) {
    return null;
  }
  if (!isPidAlive(rec.pid)) return null;
  try {
    const normalized = validateEditorBaseUrl(rec.origin);
    return isLoopbackOriginUrl(normalized) ? normalized : null;
  } catch {
    return null;
  }
}

/** Atomically records the running editor's loopback origin and PID next to `configPath`. */
export function writeEditorOriginFile(configPath: string, { origin, pid = process.pid }: { origin: string; pid?: number }): string {
  const normalized = validateEditorBaseUrl(origin);
  if (!isLoopbackOriginUrl(normalized)) {
    throw new ConfigError(`runtime editor origin must be a loopback http:// URL, got ${JSON.stringify(origin)}`);
  }
  const file = editorOriginPathFor(configPath);
  const dir = path.dirname(file);
  mkdirSync(dir, { recursive: true });
  const temp = `${file}.${process.pid}.${Date.now()}.tmp`;
  const payload = JSON.stringify({ origin: normalized, pid, startedAt: new Date().toISOString() }, null, 2) + '\n';
  try {
    writeFileSync(temp, payload, { mode: 0o600 });
    renameSync(temp, file);
  } catch (e) {
    try { rmSync(temp, { force: true }); } catch { /* ignore */ }
    throw e;
  }
  return file;
}

/** Removes the recorded runtime origin file next to `configPath` (only if `pid` matches when given). */
export function clearEditorOriginFile(configPath: string, { pid }: { pid?: number } = {}): void {
  const file = editorOriginPathFor(configPath);
  if (pid !== undefined) {
    try {
      const parsed = JSON.parse(readFileSync(file, 'utf8')) as { pid?: unknown };
      if (parsed && parsed.pid !== pid) return;
    } catch {
      return;
    }
  }
  try {
    rmSync(file, { force: true });
  } catch {
    // ignore cleanup errors on shutdown
  }
}

/**
 * Validates and normalizes an editor base URL: only https://, http://127.0.0.1, or http://localhost are allowed,
 * with no credentials, query string, or fragment, and without trailing slashes.
 */
export function validateEditorBaseUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed || /[\u0000-\u001f\u007f]/.test(trimmed)) {
    throw new ConfigError(`editorUrl is not a valid URL: ${JSON.stringify(raw)}`);
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new ConfigError(`editorUrl is not a valid URL: ${JSON.stringify(raw)}`);
  }
  if (parsed.username !== '' || parsed.password !== '') {
    throw new ConfigError('editorUrl must not include credentials');
  }
  if (parsed.search !== '' || trimmed.includes('?')) {
    throw new ConfigError('editorUrl must not include a query string');
  }
  if (parsed.hash !== '' || trimmed.includes('#')) {
    throw new ConfigError('editorUrl must not include a fragment');
  }
  const isHttps = parsed.protocol === 'https:';
  const isLoopbackHttp = parsed.protocol === 'http:' && (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost');
  if (!isHttps && !isLoopbackHttp) {
    throw new ConfigError(`editorUrl must use https:// or loopback http:// (127.0.0.1 / localhost), got ${JSON.stringify(raw)}`);
  }
  const cleanPath = parsed.pathname.replace(/\/+$/, '');
  return `${parsed.origin}${cleanPath}`;
}

/**
 * Resolves the editor base URL.
 * Precedence: explicit flagUrl -> env.BRAGI_EDITOR_URL -> settings.editorUrl -> live Desktop/editor runtime origin -> http://127.0.0.1:<BRAGI_PORT|PORT|4317>.
 */
export function resolveEditorBaseUrl(
  flagUrl?: string | null,
  env: Record<string, string | undefined> = process.env,
  settings?: Pick<Settings, 'editorUrl'> | null,
  opts?: { isPidAlive?: (pid: number) => boolean },
): string {
  const explicit = (flagUrl && flagUrl.trim()) || (env.BRAGI_EDITOR_URL && env.BRAGI_EDITOR_URL.trim()) || settings?.editorUrl || null;
  if (explicit) return validateEditorBaseUrl(explicit);
  const liveOrigin = readLiveEditorOrigin(env, opts);
  if (liveOrigin) return liveOrigin;
  const rawPort = (env.BRAGI_PORT && env.BRAGI_PORT.trim()) || (env.PORT && env.PORT.trim()) || String(DEFAULT_EDITOR_PORT);
  if (!/^\d{1,5}$/.test(rawPort) || Number(rawPort) < 1 || Number(rawPort) > 65535) {
    throw new ConfigError(`editor port must be 1–65535, got ${JSON.stringify(rawPort)}`);
  }
  return `http://127.0.0.1:${Number(rawPort)}`;
}

function readFile(file: string | undefined): { data: z.infer<typeof fileSchema>; warnings: string[] } {
  if (!file) return { data: {}, warnings: [] };
  let raw: string;
  try {
    raw = readFileSync(file, 'utf8');
  } catch (e) {
    throw new ConfigError(`BRAGI_CONFIG ${file} cannot be read: ${(e as Error).message}`);
  }
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch (e) {
    throw new ConfigError(`BRAGI_CONFIG ${file} is not JSON: ${(e as Error).message}`);
  }
  const parsed = fileSchema.safeParse(json);
  if (!parsed.success) throw new ConfigError(`BRAGI_CONFIG ${file}: ${parsed.error.issues.map((i) => `${i.path.join('.') || '(root)'} ${i.message}`).join('; ')}`);
  const unknown = Object.keys(json as object).filter((key) => !Object.hasOwn(fileSchema.shape, key));
  return { data: parsed.data, warnings: unknown.map((key) => `unknown setting ${JSON.stringify(key)} is ignored`) };
}

const abs = (vault: string | null, p: string): string | null => (path.isAbsolute(p) ? path.normalize(p) : vault ? path.join(vault, p) : null);

export function loadSettings(env: Record<string, string | undefined> = process.env): Settings {
  const { data: file, warnings } = readFile(env.BRAGI_CONFIG);
  const pick = <K extends keyof typeof file>(envName: string, key: K): (typeof file)[K] | string | undefined => env[envName] || file[key];
  const vaultRaw = (pick('BRAGI_VAULT', 'vault') as string | undefined) ?? null;
  const vault = vaultRaw ? path.resolve(vaultRaw) : null;
  const defaults = file.layout === 'plain' ? PLAIN_DEFAULT_RELATIVE : DEFAULT_RELATIVE;
  const drafts = (pick('BRAGI_DRAFTS', 'drafts') as string | undefined) ?? defaults.drafts;
  let validatedLedgerDir: string | undefined;
  if (file.ledgerDir !== undefined) {
    if (vault) {
      const resolved = path.isAbsolute(file.ledgerDir) ? path.resolve(file.ledgerDir) : path.resolve(vault, file.ledgerDir);
      if (!isPathContainedIn(vault, resolved)) {
        throw new ConfigError(`ledgerDir "${file.ledgerDir}" must stay inside vault "${vault}"`);
      }
      validatedLedgerDir = resolved;
    } else if (path.isAbsolute(file.ledgerDir)) {
      throw new ConfigError(`ledgerDir "${file.ledgerDir}" must be a relative path inside the workspace when vault is not configured`);
    } else {
      const normalized = path.posix.normalize(file.ledgerDir.replaceAll('\\', '/'));
      if (normalized === '..' || normalized.startsWith('../')) {
        throw new ConfigError(`ledgerDir "${file.ledgerDir}" must not traverse outside the workspace`);
      }
      validatedLedgerDir = file.ledgerDir;
    }
  }
  const ledger = (env.BRAGI_LEDGER || file.ledger || validatedLedgerDir) ?? defaults.ledger;
  const proposals = (pick('BRAGI_PROPOSALS', 'proposals') as string | undefined) ?? defaults.proposals;
  const taskNotes = (env.BRAGI_TASKNOTES || file.taskNotes) ?? null;
  const author = (pick('BRAGI_AUTHOR', 'author') as string | undefined) ?? DEFAULT_AUTHOR;
  const idSources = env.BRAGI_TASK_IDS ? env.BRAGI_TASK_IDS.split('|||').filter(Boolean) : (file.taskIds ?? []);
  let taskIdPatterns: RegExp[];
  try {
    taskIdPatterns = idSources.map((s) => new RegExp(s, 'g'));
  } catch (e) {
    throw new ConfigError(`task id pattern is not a regular expression: ${(e as Error).message}`);
  }
  const lang = (pick('BRAGI_LANG', 'lang') as string | undefined) ?? null;
  if (lang !== null && lang !== 'ja' && lang !== 'en') throw new ConfigError(`BRAGI_LANG must be ja or en (got ${lang})`);
  const editorUrlRaw = (pick('BRAGI_EDITOR_URL', 'editorUrl') as string | undefined) ?? null;
  const editorUrl = editorUrlRaw ? validateEditorBaseUrl(editorUrlRaw) : null;
  const stageLabels = Object.fromEntries(STAGE_KEYS.map((k) => [k, (file.stageLabels?.[k] ?? DEFAULT_STAGE_LABELS[k]).replaceAll('{author}', author)])) as Settings['stageLabels'];
  const seenCopyIds = new Set<string>();
  const copySources: CopySourceConfig[] = [];
  for (const src of file.copySources ?? []) {
    if (seenCopyIds.has(src.id)) {
      throw new ConfigError(`duplicate copySources id "${src.id}"`);
    }
    seenCopyIds.add(src.id);
    const resolvedRepo = abs(vault, src.repo);
    if (!resolvedRepo) {
      throw new ConfigError(`copySources "${src.id}" repo "${src.repo}" is relative but no vault is configured`);
    }
    copySources.push({
      id: src.id,
      label: src.label,
      adapter: src.adapter,
      repo: resolvedRepo,
      ...(src.files !== undefined ? { files: [...src.files] } : {}),
      ...(src.screenshots !== undefined ? { screenshots: src.screenshots } : {}),
      ...(src.locales !== undefined ? { locales: [...src.locales] } : {}),
      ...(src.github !== undefined ? { github: { ...src.github } } : {}),
    });
  }
  let mediumAliases: MediumAliases | undefined;
  if (file.mediumAliases !== undefined) {
    const groups = z.record(z.string(), z.array(z.string())).safeParse(file.mediumAliases);
    if (groups.success) mediumAliases = buildMediumAliases(groups.data) ?? undefined;
    if (!mediumAliases) warnings.push('setting "mediumAliases" has invalid or conflicting names and is ignored');
  }
  const { hygiene, warnings: hygieneWarnings } = parseHygieneSettings(file.hygiene);
  const { webhooks, warnings: webhookWarnings } = parseWebhooksSettings(file.webhooks);
  return {
    vault,
    draftsRoot: abs(vault, drafts),
    ledgerDir: abs(vault, ledger),
    proposalsDir: abs(vault, proposals),
    taskNotesDir: taskNotes ? abs(vault, taskNotes) : null,
    proposalsName: path.basename(proposals),
    author,
    taskIdPatterns,
    stageLabels,
    lang,
    layout: file.layout ?? null,
    agent: file.agent ?? null,
    claudeBin: file.claudeBin ?? null,
    provider: file.provider ?? null,
    distillProvider: file.distillProvider ?? null,
    scope: file.scope ?? null,
    git: file.git ?? null,
    copySources,
    editorUrl,
    ...(mediumAliases ? { mediumAliases } : {}),
    hygiene,
    webhooks,
    warnings: [...warnings, ...hygieneWarnings, ...webhookWarnings],
  };
}

const need = (value: string | null, what: string, flag: string, envName: string): string => {
  if (value) return value;
  throw new ConfigError(`${what} is not configured. Pass ${flag}, or set ${envName}, or set BRAGI_VAULT (or BRAGI_CONFIG) so the default relative path can be resolved.`);
};

export const defaultDraftsRoot = () => need(loadSettings().draftsRoot, 'the drafts folder', '--drafts-root', 'BRAGI_DRAFTS');
export const defaultLedgerDir = () => need(loadSettings().ledgerDir, 'the ledger folder', '--ledger', 'BRAGI_LEDGER');
export const defaultProposalsDir = () => need(loadSettings().proposalsDir, 'the proposals folder', '--proposals', 'BRAGI_PROPOSALS');
/** null: no task notes folder is configured (due dates then come only from the other sources). */
export const defaultTaskNotesDir = (): string | null => loadSettings().taskNotesDir;

/**
 * Loads settings and resolves relative ledger/proposals paths against `fallbackRoot` when no `vault` is set,
 * enforcing symlink-safe containment for `ledgerDir`. Used by `bragi learn`.
 */
export function loadSettingsForWorkspace(
  env: Record<string, string | undefined>,
  fallbackRoot: string,
): { settings: Settings; ledgerDir: string; proposalsDir: string } {
  const { data: file } = readFile(env.BRAGI_CONFIG);
  const settings = loadSettings(env);
  const baseRoot = settings.vault ?? path.resolve(fallbackRoot);

  let ledgerDir = settings.ledgerDir;
  const hasExplicitLedger = Boolean(env.BRAGI_LEDGER || file.ledger || file.ledgerDir);
  if (!ledgerDir) {
    if (env.BRAGI_LEDGER) {
      ledgerDir = path.resolve(baseRoot, env.BRAGI_LEDGER);
    } else if (file.ledger) {
      ledgerDir = path.resolve(baseRoot, file.ledger);
    } else if (file.ledgerDir) {
      const resolved = path.resolve(baseRoot, file.ledgerDir);
      if (!isPathContainedIn(baseRoot, resolved)) {
        throw new ConfigError(`ledgerDir "${file.ledgerDir}" must stay inside workspace "${baseRoot}"`);
      }
      ledgerDir = resolved;
    } else {
      ledgerDir = path.join(baseRoot, '.bragi', 'ledger');
    }
  }

  let proposalsDir = settings.proposalsDir;
  if (!proposalsDir) {
    if (env.BRAGI_PROPOSALS) {
      proposalsDir = path.resolve(baseRoot, env.BRAGI_PROPOSALS);
    } else if (file.proposals) {
      proposalsDir = path.resolve(baseRoot, file.proposals);
    } else if (hasExplicitLedger) {
      proposalsDir = path.join(path.dirname(path.resolve(ledgerDir)), settings.proposalsName);
    } else {
      proposalsDir = path.join(baseRoot, '.bragi', 'proposals');
    }
  }

  return { settings, ledgerDir, proposalsDir };
}

/** Today as YYYY-MM-DD in BRAGI_TIMEZONE (an IANA name), or in the machine's own time zone when it is not set. */
export const today = (env: Record<string, string | undefined> = process.env): string => new Intl.DateTimeFormat('sv-SE', { timeZone: env.BRAGI_TIMEZONE || undefined }).format(new Date());
