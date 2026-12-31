// Editor-agnostic style learning from git diffs or --before/--after file pairs (`bragi learn`).
// Reuses the same block-diff and structured distillation contract as "Finish editing" (`editPairs`,
// `buildDistillPrompt`, `parseDistillOutput`), while strictly preserving Bragi's human-in-the-loop governance:
// a rule is NEVER written to the ledger without explicit interactive human approval in a TTY.
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { realpathSync, statSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { parse as parseYaml } from 'yaml';
import { resolveAgentCli, enrichedPath } from './cli-path.ts';
import {
  ConfigError,
  isPathContainedIn,
  loadSettingsForWorkspace,
  normalizePathForCompare,
  resolveRealPathWithMissing,
  today,
  type Settings,
} from './config.ts';
import { createExample, examplesDirFor } from './examples.ts';
import {
  buildDistillPrompt,
  editPairs,
  parseDistillOutput,
  type DistilledCandidate,
  type EditPair,
  type KnownJudgment,
} from './judgments.ts';
import { createDecision, loadLedger, type KINDS, type Layer, type SCOPES } from './ledger.ts';
import { sameMedium } from './medium.ts';
import { registerKey, type RegisterField } from './register.ts';
import { loadProposals, proposalsDirFor, proposeDecision } from './proposals.ts';
import { sanitizeSlugFromFilename } from './submit.ts';

export const MAX_LEARN_FILE_BYTES = 5 * 1024 * 1024;
const MAX_GIT_BUFFER_BYTES = 16 * 1024 * 1024;
const PROVIDER_TIMEOUT_MS = 300_000;
const ANTHROPIC_DEFAULT_MODEL = 'claude-opus-5-5';
const ANTHROPIC_BASE_URL = 'https://api.anthropic.com';
const ANTHROPIC_VERSION = '2023-06-01';
const DISTILL_SYSTEM_PROMPT = 'Return only the JSON the user asks for.';

const ALLOWED_CLI_ENV = new Set([
  'PATH', 'HOME', 'USER', 'LANG', 'TMPDIR',
  'SYSTEMROOT', 'SYSTEMDRIVE', 'WINDIR', 'COMSPEC', 'PATHEXT',
  'APPDATA', 'LOCALAPPDATA', 'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH', 'TEMP', 'TMP',
]);

export type LearnDiffSource =
  | 'before-after'
  | 'unstaged-vs-head'
  | 'unstaged-vs-index'
  | 'staged-vs-head'
  | 'git-range';

export interface LearnDiffPair extends EditPair {
  file: string;
}

export interface LearnFileDiff {
  file: string;
  diffSource: LearnDiffSource;
  pairs: LearnDiffPair[];
}

export interface LearnCandidateResult {
  action: 'added' | 'proposed' | 'skipped' | 'quit';
  decisionId?: string;
  proposalId?: string;
  exampleIds?: string[];
  register?: RegisterField;
  scope: (typeof SCOPES)[number];
  medium: string | null;
  draft: string | null;
  kind: (typeof KINDS)[number];
  layer: Layer;
  rule: string;
  why: string;
  evidence: string[];
}

export interface LearnRecurrenceResult {
  id: string;
  body: string;
  known: string;
  evidence: string[];
}

export interface LearnResult {
  mode: 'before-after' | 'git-file' | 'git-range';
  dryRun: boolean;
  proposeOnly: boolean;
  governance: 'dry-run' | 'interactive-tty' | 'propose-only' | 'non-tty-proposed' | 'no-diff' | 'no-candidates';
  medium: string | null;
  scope: (typeof SCOPES)[number] | null;
  range?: string;
  ledgerDir: string | null;
  proposalsDir: string | null;
  files: LearnFileDiff[];
  pairCount: number;
  candidates: LearnCandidateResult[];
  recurrence: LearnRecurrenceResult[];
  addedCount: number;
  proposedCount: number;
  skippedCount: number;
  warnings: string[];
  message?: string;
}

export interface LearnIo {
  stderr: { write(chunk: string): unknown };
  env: Record<string, string | undefined>;
  isTTY: boolean;
  readLine(): Promise<string | null>;
  cwd?: string;
  /** Optional provider override for deterministic offline testing. */
  complete?: (prompt: string) => Promise<string>;
  /** Optional fetch implementation override for deterministic HTTP provider tests. */
  fetch?: typeof fetch;
}

export interface LearnOptions {
  file?: string;
  fromGit?: string;
  before?: string;
  after?: string;
  medium?: string;
  scope?: (typeof SCOPES)[number];
  dryRun?: boolean;
  proposeOnly?: boolean;
  ledgerDir?: string;
  proposalsDir?: string;
  configPath?: string;
  workspaceRoot?: string;
  now?: string;
}

export class LearnUsageError extends Error {}

const safeVisible = (text: string) =>
  text.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, (c) => `\\x${c.charCodeAt(0).toString(16).padStart(2, '0')}`);

function hasControlOrNul(value: string): boolean {
  return /[\u0000-\u001f\u007f]/.test(value);
}

function nativeRealpath(p: string): string {
  try {
    return typeof realpathSync.native === 'function' ? realpathSync.native(p) : realpathSync(p);
  } catch {
    return realpathSync(p);
  }
}

function relativeInsideRoot(root: string, target: string): string | null {
  const realRoot = resolveRealPathWithMissing(root);
  const realTarget = resolveRealPathWithMissing(target);
  if (!isPathContainedIn(realRoot, realTarget)) return null;
  if (process.platform === 'win32') {
    const cleanRoot = realRoot.replace(/[\\/]+$/, '');
    const normRoot = normalizePathForCompare(cleanRoot);
    const normTarget = normalizePathForCompare(realTarget);
    if (normTarget === normRoot) return '';
    if (normTarget.startsWith(`${normRoot}\\`)) {
      return realTarget.slice(cleanRoot.length + 1).replaceAll('\\', '/');
    }
  }
  const rel = path.relative(realRoot, realTarget);
  if (rel.startsWith('..') || path.isAbsolute(rel)) return null;
  return rel.split(path.sep).join('/');
}

function execGit(args: string[], cwd: string): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    maxBuffer: MAX_GIT_BUFFER_BYTES,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
}

function tryExecGit(args: string[], cwd: string): string | null {
  try {
    return execGit(args, cwd);
  } catch {
    return null;
  }
}

const SAFE_REF_SEGMENT = /^[A-Za-z0-9_/@~^][A-Za-z0-9._/@~^+-]*$/;

/**
 * Validates a git revision range strictly before invoking git.
 * Rejects leading dashes (option injection), whitespace, control characters, and shell metacharacters.
 */
export function parseGitRange(range: string): { baseRef: string; headRef: string; kind: 'single' | 'two-dot' | 'three-dot' } {
  const trimmed = range.trim();
  if (!trimmed || trimmed.length > 256 || hasControlOrNul(trimmed) || /\s/.test(trimmed) || trimmed.startsWith('-')) {
    throw new LearnUsageError(`invalid --from-git range: ${JSON.stringify(range)}`);
  }
  const validateRef = (ref: string) => {
    if (!ref || ref.startsWith('-') || ref.startsWith('.') || ref.endsWith('.') || ref.includes('..') || ref.includes('//') || !SAFE_REF_SEGMENT.test(ref)) {
      throw new LearnUsageError(`invalid git revision in --from-git range: ${JSON.stringify(range)}`);
    }
  };

  if (trimmed.includes('...')) {
    const parts = trimmed.split('...');
    if (parts.length !== 2) throw new LearnUsageError(`invalid --from-git range: ${JSON.stringify(range)}`);
    validateRef(parts[0]);
    validateRef(parts[1]);
    return { baseRef: parts[0], headRef: parts[1], kind: 'three-dot' };
  }
  if (trimmed.includes('..')) {
    const parts = trimmed.split('..');
    if (parts.length !== 2) throw new LearnUsageError(`invalid --from-git range: ${JSON.stringify(range)}`);
    validateRef(parts[0]);
    validateRef(parts[1]);
    return { baseRef: parts[0], headRef: parts[1], kind: 'two-dot' };
  }
  validateRef(trimmed);
  return { baseRef: trimmed, headRef: 'HEAD', kind: 'single' };
}

function resolveCommitSha(ref: string, repoRoot: string): string {
  let out: string;
  try {
    out = execGit(['rev-parse', '--verify', `${ref}^{commit}`], repoRoot).trim();
  } catch {
    throw new LearnUsageError(`git revision not found: ${ref}`);
  }
  if (!/^[0-9a-f]{40,64}$/i.test(out)) {
    throw new LearnUsageError(`git revision did not resolve to a commit: ${ref}`);
  }
  return out;
}

function isSafeRepoRelativePosix(p: string): boolean {
  if (!p || hasControlOrNul(p) || p.startsWith('/') || p.startsWith('-') || p.includes('\\')) return false;
  const parts = p.split('/');
  return parts.every((seg) => seg !== '' && seg !== '.' && seg !== '..');
}

function findGitRoot(startDir: string): string | null {
  const out = tryExecGit(['rev-parse', '--show-toplevel'], startDir);
  if (!out) return null;
  const trimmed = out.trim();
  if (!trimmed) return null;
  try {
    return nativeRealpath(trimmed);
  } catch {
    return path.resolve(trimmed);
  }
}

async function readRegularMarkdown(filePath: string, label: string): Promise<string> {
  if (!filePath || filePath.includes('\0')) throw new LearnUsageError(`invalid ${label} path`);
  let info;
  try {
    info = statSync(filePath);
  } catch {
    throw new LearnUsageError(`${label} file cannot be read: ${filePath}`);
  }
  if (!info.isFile()) throw new LearnUsageError(`${label} is not a regular file: ${filePath}`);
  if (info.size > MAX_LEARN_FILE_BYTES) {
    throw new LearnUsageError(`${label} file exceeds ${MAX_LEARN_FILE_BYTES} bytes: ${filePath}`);
  }
  return readFile(filePath, 'utf8');
}

function inferMediumFromFrontmatter(markdown: string): string | null {
  const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(markdown);
  if (!m) return null;
  try {
    const parsed = parseYaml(m[1]);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const obj = parsed as Record<string, unknown>;
    for (const key of ['medium', 'channel']) {
      if (typeof obj[key] === 'string' && obj[key].trim()) return obj[key].trim();
    }
  } catch {
    return null;
  }
  return null;
}

function loadLearnSettings(
  options: Pick<LearnOptions, 'configPath' | 'ledgerDir' | 'proposalsDir'>,
  env: Record<string, string | undefined>,
  fallbackRoot: string,
  cwd: string,
): { settings: Settings; ledgerDir: string; proposalsDir: string } {
  // Never auto-discover bragi.config.json from cwd or a git repo: only explicit --config or BRAGI_CONFIG is read.
  const effectiveEnv: Record<string, string | undefined> = { ...env };
  if (options.configPath) {
    effectiveEnv.BRAGI_CONFIG = path.resolve(cwd, options.configPath);
  }
  const resolved = loadSettingsForWorkspace(effectiveEnv, fallbackRoot);
  const ledgerDir = options.ledgerDir ? path.resolve(cwd, options.ledgerDir) : resolved.ledgerDir;
  const proposalsDir = options.proposalsDir
    ? path.resolve(cwd, options.proposalsDir)
    : options.ledgerDir && !effectiveEnv.BRAGI_PROPOSALS && !resolved.settings.proposalsDir
      ? proposalsDirFor(ledgerDir, resolved.settings.proposalsName)
      : resolved.proposalsDir;
  return { settings: resolved.settings, ledgerDir, proposalsDir };
}

function makeCandidateSlug(rule: string, fallbackPrefix: string, index: number): string {
  const asciiWords = rule
    .normalize('NFKD')
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, ' ')
    .split(/[\s-]+/)
    .filter((w) => w.length >= 2)
    .slice(0, 6);
  const base = asciiWords.length >= 2
    ? asciiWords.join('-').slice(0, 56).replace(/-+$/, '')
    : `${fallbackPrefix.slice(0, 40)}-learn-${index + 1}-${createHash('sha256').update(rule).digest('hex').slice(0, 6)}`;
  const cleaned = base.replace(/^[^a-z0-9]+|[^a-z0-9]+$/g, '').replace(/-{2,}/g, '-');
  return /^[a-z0-9][a-z0-9-]{0,70}$/.test(cleaned) ? cleaned : `learn-${index + 1}-${createHash('sha256').update(rule).digest('hex').slice(0, 8)}`;
}

const HAS_JAPANESE = /[\u3040-\u30ff\u3400-\u9fff]/;

function filterCliEnv(env: Record<string, string | undefined>, extra: string[] = []): Record<string, string> {
  const allowed = new Set([...ALLOWED_CLI_ENV, ...extra.map((k) => k.toUpperCase())]);
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) {
    const upper = k.toUpperCase();
    if (typeof v === 'string' && (allowed.has(upper) || upper.startsWith('LC_'))) out[k] = v;
  }
  return out;
}

async function runSubprocess(command: string, argv: string[], input: string, env: Record<string, string>, cwd: string): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    let settled = false;
    let stdout = '';
    let stderr = '';
    const child = spawn(command, argv, { stdio: ['pipe', 'pipe', 'pipe'], cwd, env, windowsHide: true });
    const done = (fn: (v: never) => void, val: unknown) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn(val as never);
    };
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
      done(reject, new Error(`${command} timed out after ${PROVIDER_TIMEOUT_MS}ms`));
    }, PROVIDER_TIMEOUT_MS);
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      if (stdout.length + chunk.length <= 8 * 1024 * 1024) stdout += chunk;
    });
    child.stderr.on('data', (chunk: string) => {
      if (stderr.length + chunk.length <= 8 * 1024 * 1024) stderr += chunk;
    });
    child.stdin.on('error', () => {});
    child.on('error', (err) => done(reject, err));
    child.on('close', (code) => done(resolve, { code, stdout, stderr }));
    child.stdin.end(input);
  });
}

function resolveProviderChoice(settings: Settings, env: Record<string, string | undefined>): {
  provider: 'claude-cli' | 'codex-cli' | 'anthropic';
  bin: string | null;
  model: string | null;
  baseUrl: string | null;
} {
  const normalize = (raw: string | null | undefined): 'claude-cli' | 'codex-cli' | 'anthropic' | null => {
    const v = String(raw ?? '').trim().toLowerCase();
    if (v === 'claude' || v === 'claude-cli') return 'claude-cli';
    if (v === 'codex' || v === 'codex-cli') return 'codex-cli';
    if (v === 'anthropic') return 'anthropic';
    return null;
  };
  const explicit =
    normalize(env.BRAGI_DISTILL) ??
    normalize(env.BRAGI_AGENT) ??
    normalize(settings.distillProvider?.id) ??
    normalize(settings.provider?.id) ??
    normalize(settings.agent);
  const provider = explicit ?? (env.BRAGI_ANTHROPIC_API_KEY ? 'anthropic' : null);
  if (!provider) {
    throw new ConfigError(
      'No AI provider configured for `bragi learn`. Set BRAGI_AGENT=claude (or codex, or anthropic with BRAGI_ANTHROPIC_API_KEY), or configure `provider` in bragi.config.json. Pass `--dry-run` to inspect diff hunks offline.',
    );
  }
  const entry = settings.distillProvider?.id === provider
    ? settings.distillProvider
    : settings.provider?.id === provider
      ? settings.provider
      : null;
  const bin =
    provider === 'claude-cli'
      ? env.BRAGI_CLAUDE_BIN || entry?.bin || settings.claudeBin || null
      : provider === 'codex-cli'
        ? env.BRAGI_CODEX_BIN || entry?.bin || null
        : null;
  const model = env.BRAGI_DISTILL_MODEL || env.BRAGI_AGENT_MODEL || entry?.model || null;
  // Never let a config file redirect where an Anthropic API key is sent; only BRAGI_ANTHROPIC_BASE_URL overrides it.
  const baseUrl = provider === 'anthropic' ? env.BRAGI_ANTHROPIC_BASE_URL || ANTHROPIC_BASE_URL : null;
  return { provider, bin, model, baseUrl };
}

async function runConfiguredProvider(
  prompt: string,
  settings: Settings,
  env: Record<string, string | undefined>,
  fetchImpl: typeof fetch = fetch,
): Promise<string> {
  const chosen = resolveProviderChoice(settings, env);
  if (chosen.provider === 'anthropic') {
    const apiKey = env.BRAGI_ANTHROPIC_API_KEY?.trim();
    if (!apiKey) {
      throw new ConfigError('BRAGI_AGENT=anthropic requires BRAGI_ANTHROPIC_API_KEY to be set.');
    }
    const base = (chosen.baseUrl || ANTHROPIC_BASE_URL).replace(/\/$/, '');
    const res = await fetchImpl(`${base}/v1/messages`, {
      method: 'POST',
      headers: {
        'x-api-key': apiKey,
        'anthropic-version': ANTHROPIC_VERSION,
        'content-type': 'application/json',
      },
      redirect: 'error',
      body: JSON.stringify({
        model: chosen.model || ANTHROPIC_DEFAULT_MODEL,
        max_tokens: 4096,
        system: DISTILL_SYSTEM_PROMPT,
        messages: [{ role: 'user', content: prompt }],
      }),
      signal: AbortSignal.timeout(PROVIDER_TIMEOUT_MS),
    });
    if (!res.ok) throw new Error(`anthropic API request failed with HTTP ${res.status}`);
    const data = (await res.json()) as { content?: Array<{ type?: string; text?: string }> };
    const text = Array.isArray(data?.content)
      ? data.content.filter((p) => p?.type === 'text' && typeof p.text === 'string').map((p) => p.text).join('')
      : '';
    if (!text) throw new Error('anthropic API returned an empty response');
    return text;
  }

  if (chosen.provider === 'claude-cli') {
    const childEnv = filterCliEnv(env, ['CLAUDE_CONFIG_DIR']);
    childEnv.PATH = await enrichedPath({ env: childEnv });
    const resolved = await resolveAgentCli(chosen.bin || 'claude', 'claude', { env: childEnv }, true);
    if (!resolved) throw new Error('Claude Code CLI (`claude`) was not found on PATH.');
    const args = [
      ...resolved.prefix,
      '-p',
      ...(chosen.model ? ['--model', chosen.model] : []),
      '--output-format', 'json',
      '--max-turns', '1',
      '--tools', '',
      '--setting-sources', '',
      '--strict-mcp-config',
      '--disable-slash-commands',
      '--system-prompt', DISTILL_SYSTEM_PROMPT,
    ];
    const { code, stdout, stderr } = await runSubprocess(resolved.command, args, prompt, childEnv, os.tmpdir());
    if (code !== 0) throw new Error(`claude CLI exited with status ${code}: ${safeVisible(stderr || stdout).slice(0, 200)}`);
    let parsed: { is_error?: boolean; result?: unknown };
    try {
      parsed = JSON.parse(stdout) as { is_error?: boolean; result?: unknown };
    } catch {
      throw new Error('claude CLI did not return valid JSON output');
    }
    if (parsed.is_error) throw new Error('claude CLI reported an error while extracting style rules');
    return String(parsed.result ?? '');
  }

  // codex-cli
  const childEnv = filterCliEnv(env, ['CODEX_HOME']);
  childEnv.PATH = await enrichedPath({ env: childEnv });
  const resolved = await resolveAgentCli(chosen.bin || 'codex', 'codex', { env: childEnv }, true);
  if (!resolved) throw new Error('Codex CLI (`codex`) was not found on PATH.');
  const disabledTools = [
    'shell_tool', 'unified_exec', 'code_mode_host', 'apps', 'browser_use', 'computer_use', 'in_app_browser',
    'view_image', 'image_generation', 'multi_agent', 'plugins', 'memories', 'hooks', 'goals',
  ].flatMap((t) => ['--disable', t]);
  const args = [
    ...resolved.prefix,
    'exec', '--ephemeral', '--skip-git-repo-check', '--sandbox', 'read-only', '--ignore-user-config',
    '--no-subagents', '--ignore-rules',
    ...disabledTools,
    '-c', 'web_search="disabled"',
    '-c', 'project_doc_max_bytes=0',
    '--color', 'never',
    '--json',
    ...(chosen.model ? ['-m', chosen.model] : []),
    '-',
  ];
  const scratchCwd = await mkdtemp(path.join(env.TMPDIR || os.tmpdir(), 'bragi-learn-codex-'));
  try {
    const { code, stdout, stderr } = await runSubprocess(resolved.command, args, prompt, childEnv, scratchCwd);
    let answer: string | undefined;
    for (const line of stdout.split('\n')) {
      try {
        const ev = JSON.parse(line) as { type?: string; item?: { type?: string; text?: string } };
        if (ev?.type === 'item.completed' && ev.item?.type === 'agent_message' && typeof ev.item.text === 'string') {
          answer = ev.item.text;
        }
      } catch { /* ignore non-JSON lines */ }
    }
    if (code !== 0 || !answer) {
      throw new Error(`codex CLI failed (exit ${code}): ${safeVisible(stderr).slice(0, 200)}`);
    }
    return answer;
  } finally {
    await rm(scratchCwd, { recursive: true, force: true }).catch(() => {});
  }
}

async function collectFileDiffs(
  options: LearnOptions,
  cwd: string,
  env: Record<string, string | undefined>,
): Promise<{
  mode: 'before-after' | 'git-file' | 'git-range';
  files: LearnFileDiff[];
  inferredMedium: string | null;
  inferredSlug: string;
  fallbackRoot: string;
  range?: string;
  emptyMessage?: string;
}> {
  const hasBeforeAfter = options.before !== undefined || options.after !== undefined;
  const hasFile = options.file !== undefined;
  const hasFromGit = options.fromGit !== undefined;
  const modeCount = Number(hasBeforeAfter) + Number(hasFile) + Number(hasFromGit);
  if (modeCount === 0) {
    throw new LearnUsageError('provide a <file.md> (or --file <path>), --from-git <range>, or --before <old.md> --after <new.md>');
  }
  if (modeCount > 1) {
    throw new LearnUsageError('choose only one input mode: <file.md>/--file, --from-git, or --before/--after');
  }

  let pairIndex = 0;
  const renumber = (file: string, raw: EditPair[]): LearnDiffPair[] =>
    raw.map((p) => ({ id: `E${String(pairIndex++).padStart(2, '0')}`, file, before: p.before, after: p.after }));

  if (hasBeforeAfter) {
    if (!options.before || !options.after) {
      throw new LearnUsageError('--before and --after must both be provided');
    }
    const beforePath = path.resolve(cwd, options.before);
    const afterPath = path.resolve(cwd, options.after);
    const [beforeText, afterText] = await Promise.all([
      readRegularMarkdown(beforePath, '--before'),
      readRegularMarkdown(afterPath, '--after'),
    ]);
    const label = path.basename(afterPath);
    const pairs = renumber(label, editPairs(beforeText, afterText));
    const files: LearnFileDiff[] = pairs.length > 0 ? [{ file: label, diffSource: 'before-after', pairs }] : [];
    return {
      mode: 'before-after',
      files,
      inferredMedium: inferMediumFromFrontmatter(afterText),
      inferredSlug: sanitizeSlugFromFilename(label),
      fallbackRoot: options.workspaceRoot ? path.resolve(cwd, options.workspaceRoot) : cwd,
      emptyMessage: pairs.length === 0 ? `No content changes found between ${options.before} and ${options.after}.` : undefined,
    };
  }

  if (hasFile) {
    const fileArg = options.file!;
    if (!fileArg || fileArg.includes('\0')) throw new LearnUsageError('invalid file path');
    const resolvedInput = path.resolve(cwd, fileArg);
    const workingText = await readRegularMarkdown(resolvedInput, 'target');
    const realFile = nativeRealpath(resolvedInput);
    if (options.workspaceRoot) {
      const realWs = nativeRealpath(path.resolve(cwd, options.workspaceRoot));
      if (!isPathContainedIn(realWs, realFile)) {
        throw new LearnUsageError(`file escapes workspace root: ${fileArg}`);
      }
    }
    const repoRoot = findGitRoot(path.dirname(realFile));
    if (!repoRoot) {
      throw new LearnUsageError(
        `not inside a git repository: ${fileArg}. Use \`bragi learn --before <old.md> --after <new.md>\` outside git.`,
      );
    }
    const relPosix = relativeInsideRoot(repoRoot, realFile);
    if (relPosix === null) {
      throw new LearnUsageError(`file is outside git repository root: ${fileArg}`);
    }
    if (!isSafeRepoRelativePosix(relPosix)) {
      throw new LearnUsageError(`unsafe repository-relative path: ${fileArg}`);
    }

    const headText = tryExecGit(['show', `HEAD:${relPosix}`], repoRoot);
    const indexText = tryExecGit(['show', `:0:${relPosix}`], repoRoot);

    let beforeText: string | null = null;
    let afterText: string | null = null;
    let diffSource: LearnDiffSource = 'unstaged-vs-head';

    if (headText === null && indexText === null) {
      return {
        mode: 'git-file',
        files: [],
        inferredMedium: inferMediumFromFrontmatter(workingText),
        inferredSlug: sanitizeSlugFromFilename(relPosix),
        fallbackRoot: repoRoot,
        emptyMessage: `File ${relPosix} is not tracked in git yet. Commit an initial version first, or use \`bragi learn --before <old.md> --after <new.md>\`.`,
      };
    }

    const hasUnstagedDiff = indexText !== null && workingText !== indexText;
    if (hasUnstagedDiff) {
      if (headText !== null && workingText !== headText) {
        beforeText = headText;
        afterText = workingText;
        diffSource = 'unstaged-vs-head';
      } else {
        beforeText = indexText;
        afterText = workingText;
        diffSource = 'unstaged-vs-index';
      }
    } else if (headText !== null && indexText !== null && indexText !== headText) {
      beforeText = headText;
      afterText = indexText;
      diffSource = 'staged-vs-head';
    } else if (headText !== null && workingText !== headText) {
      beforeText = headText;
      afterText = workingText;
      diffSource = 'unstaged-vs-head';
    }

    if (beforeText === null || afterText === null) {
      return {
        mode: 'git-file',
        files: [],
        inferredMedium: inferMediumFromFrontmatter(workingText),
        inferredSlug: sanitizeSlugFromFilename(relPosix),
        fallbackRoot: repoRoot,
        emptyMessage: `No git diff found for ${relPosix}. Edit the file, run \`bragi learn --from-git HEAD~1..HEAD\`, or use \`--before <old.md> --after <new.md>\`.`,
      };
    }

    const pairs = renumber(relPosix, editPairs(beforeText, afterText));
    const files: LearnFileDiff[] = pairs.length > 0 ? [{ file: relPosix, diffSource, pairs }] : [];
    return {
      mode: 'git-file',
      files,
      inferredMedium: inferMediumFromFrontmatter(afterText),
      inferredSlug: sanitizeSlugFromFilename(relPosix),
      fallbackRoot: repoRoot,
      emptyMessage: pairs.length === 0 ? `No block-level diff found for ${relPosix} (only whitespace/line-ending changes).` : undefined,
    };
  }

  // --from-git <range>
  const parsedRange = parseGitRange(options.fromGit!);
  const startDir = options.workspaceRoot ? path.resolve(cwd, options.workspaceRoot) : cwd;
  const repoRoot = findGitRoot(startDir);
  if (!repoRoot) {
    throw new LearnUsageError(`not inside a git repository: ${startDir}`);
  }
  let baseSha: string;
  let headSha: string;
  if (parsedRange.kind === 'three-dot') {
    const aSha = resolveCommitSha(parsedRange.baseRef, repoRoot);
    headSha = resolveCommitSha(parsedRange.headRef, repoRoot);
    try {
      baseSha = execGit(['merge-base', aSha, headSha], repoRoot).trim();
    } catch {
      throw new LearnUsageError(`could not find merge-base for ${options.fromGit}`);
    }
  } else {
    baseSha = resolveCommitSha(parsedRange.baseRef, repoRoot);
    headSha = resolveCommitSha(parsedRange.headRef, repoRoot);
  }

  const rawStatus = execGit(['diff', '--name-status', '-M', '-z', baseSha, headSha, '--'], repoRoot);
  const tokens = rawStatus.split('\0');
  const changed: Array<{ beforePath: string; afterPath: string }> = [];
  for (let i = 0; i < tokens.length; ) {
    const status = tokens[i++];
    if (!status) continue;
    if (status.startsWith('R') || status.startsWith('C')) {
      const oldPath = tokens[i++];
      const newPath = tokens[i++];
      if (status.startsWith('R') && oldPath && newPath) {
        changed.push({ beforePath: oldPath, afterPath: newPath });
      }
    } else {
      const filePath = tokens[i++];
      if (status === 'M' && filePath) {
        changed.push({ beforePath: filePath, afterPath: filePath });
      }
    }
  }

  const ignoreDirs: string[] = [];
  if (options.ledgerDir) ignoreDirs.push(path.resolve(cwd, options.ledgerDir));
  if (options.proposalsDir) ignoreDirs.push(path.resolve(cwd, options.proposalsDir));
  try {
    const resolved = loadLearnSettings(options, env, repoRoot, cwd);
    ignoreDirs.push(resolved.ledgerDir, resolved.proposalsDir);
  } catch { /* validated below when actually needed */ }

  const files: LearnFileDiff[] = [];
  let inferredMedium: string | null = null;

  for (const entry of changed) {
    if (!entry.afterPath.toLowerCase().endsWith('.md')) continue;
    if (!isSafeRepoRelativePosix(entry.beforePath) || !isSafeRepoRelativePosix(entry.afterPath)) continue;
    if (entry.afterPath.startsWith('.bragi/') || entry.afterPath.includes('/.bragi/')) continue;
    const absAfter = path.resolve(repoRoot, entry.afterPath);
    if (ignoreDirs.some((dir) => isPathContainedIn(dir, absAfter))) continue;

    const beforeText = tryExecGit(['show', `${baseSha}:${entry.beforePath}`], repoRoot);
    const afterText = tryExecGit(['show', `${headSha}:${entry.afterPath}`], repoRoot);
    if (beforeText === null || afterText === null) continue;

    const pairs = renumber(entry.afterPath, editPairs(beforeText, afterText));
    if (pairs.length > 0) {
      files.push({ file: entry.afterPath, diffSource: 'git-range', pairs });
      if (!inferredMedium) inferredMedium = inferMediumFromFrontmatter(afterText);
    }
  }

  return {
    mode: 'git-range',
    files,
    inferredMedium,
    inferredSlug: files[0] ? sanitizeSlugFromFilename(files[0].file) : 'git-diff',
    fallbackRoot: repoRoot,
    range: options.fromGit!.trim(),
    emptyMessage: files.length === 0 ? `No edited Markdown (.md) diffs found in git range ${options.fromGit!.trim()}.` : undefined,
  };
}

function formatSnippet(text: string, max = 280): string {
  const flat = safeVisible(text).replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
}

function formatDryRunText(result: LearnResult): string {
  if (result.pairCount === 0) {
    return `${result.message ?? 'No diff hunks found.'}\n`;
  }
  const lines: string[] = [
    `Dry run (${result.mode}${result.range ? ` ${result.range}` : ''}): ${result.pairCount} edit pair(s) across ${result.files.length} file(s)`,
  ];
  for (const f of result.files) {
    lines.push(`\n${safeVisible(f.file)} (${f.diffSource}):`);
    for (const p of f.pairs) {
      lines.push(`  [${p.id}]`);
      lines.push(`    - Before: ${p.before ? formatSnippet(p.before) : '(added)'}`);
      lines.push(`    + After:  ${p.after ? formatSnippet(p.after) : '(deleted)'}`);
    }
  }
  return `${lines.join('\n')}\n`;
}

export function formatLearnSummary(result: LearnResult): string {
  if (result.dryRun) return formatDryRunText(result);
  if (result.pairCount === 0 || (result.candidates.length === 0 && result.recurrence.length === 0)) {
    return `${result.message ?? 'No style rule candidates extracted.'}\n`;
  }
  const lines: string[] = [];
  for (const c of result.candidates) {
    const idPart = c.decisionId ?? c.proposalId ?? '-';
    const scopeLabel = c.scope === 'medium' ? `medium:${c.medium}` : c.scope === 'draft' ? `draft:${c.draft}` : 'global';
    const register = c.register?.length ? ` register:${registerKey(c.register)}` : '';
    lines.push(`${c.action}\t${idPart}\t${c.layer}\t${scopeLabel}${register}\t${safeVisible(c.rule)}`);
  }
  if (result.recurrence.length > 0) {
    lines.push('Recurring rules:');
    for (const r of result.recurrence) {
      lines.push(`recurrence\t${r.id}\t${r.known}\t${r.evidence.join(',')}\t${safeVisible(r.body)}`);
    }
  }
  if (result.candidates.length > 0) {
    const recSuffix = result.recurrence.length > 0 ? `, ${result.recurrence.length} recurring` : '';
    lines.push(`Summary: ${result.addedCount} added, ${result.proposedCount} proposed, ${result.skippedCount} skipped${recSuffix}`);
  } else {
    lines.push(`Summary: 0 new candidates, ${result.recurrence.length} recurring rule(s) matched`);
  }
  return `${lines.join('\n')}\n`;
}

async function promptCandidateAction(
  io: LearnIo,
  index: number,
  total: number,
  candidate: DistilledCandidate,
  scope: (typeof SCOPES)[number],
  medium: string | null,
  draft: string | null,
  evidencePairs: LearnDiffPair[],
): Promise<'add' | 'skip' | 'propose' | 'quit'> {
  const scopeDesc = scope === 'medium' ? `medium: ${medium}` : scope === 'draft' ? `draft: ${draft}` : 'global';
  io.stderr.write(`\nCandidate ${index + 1}/${total} [${candidate.layer} · ${candidate.kind} · ${scopeDesc}]\n`);
  if (candidate.register?.length) io.stderr.write(`Register: ${registerKey(candidate.register)}\n`);
  io.stderr.write(`Rule: ${safeVisible(candidate.rule)}\n`);
  if (candidate.why) io.stderr.write(`Why:  ${safeVisible(candidate.why)}\n`);
  for (const ep of evidencePairs) {
    io.stderr.write(`Example [${ep.id}] (${safeVisible(ep.file)}):\n`);
    io.stderr.write(`  - Before: ${ep.before ? formatSnippet(ep.before) : '(added)'}\n`);
    io.stderr.write(`  + After:  ${ep.after ? formatSnippet(ep.after) : '(deleted)'}\n`);
  }
  for (let attempt = 0; attempt < 5; attempt++) {
    io.stderr.write(attempt === 0 ? 'Action [a]dd / [s]kip / [p]ropose / [q]uit: ' : 'Please enter a, s, p, or q: ');
    const raw = await io.readLine();
    if (raw === null) return 'quit';
    const ans = raw.trim().toLowerCase();
    if (ans === 'a' || ans === 'add') return 'add';
    if (ans === 'p' || ans === 'propose') return 'propose';
    if (ans === 's' || ans === 'skip' || ans === '') return 'skip';
    if (ans === 'q' || ans === 'quit') return 'quit';
  }
  return 'skip';
}

export async function runLearn(options: LearnOptions, io: LearnIo): Promise<LearnResult> {
  const cwd = io.cwd ? path.resolve(io.cwd) : process.cwd();
  const warnings: string[] = [];

  const collected = await collectFileDiffs(options, cwd, io.env);
  const allPairs = collected.files.flatMap((f) => f.pairs);
  const effectiveMedium = options.medium?.trim() || collected.inferredMedium || null;
  const explicitScope = options.scope ?? null;

  if (explicitScope === 'medium' && !effectiveMedium) {
    throw new LearnUsageError('--scope medium requires --medium <name> (or a `medium:` frontmatter field in the edited file)');
  }

  if (options.dryRun) {
    return {
      mode: collected.mode,
      dryRun: true,
      proposeOnly: Boolean(options.proposeOnly),
      governance: 'dry-run',
      medium: effectiveMedium,
      scope: explicitScope,
      ...(collected.range ? { range: collected.range } : {}),
      ledgerDir: null,
      proposalsDir: null,
      files: collected.files,
      pairCount: allPairs.length,
      candidates: [],
      recurrence: [],
      addedCount: 0,
      proposedCount: 0,
      skippedCount: 0,
      warnings,
      ...(collected.emptyMessage ? { message: collected.emptyMessage } : {}),
    };
  }

  const { settings, ledgerDir, proposalsDir } = loadLearnSettings(options, io.env, collected.fallbackRoot, cwd);
  warnings.push(...settings.warnings);

  if (allPairs.length === 0) {
    return {
      mode: collected.mode,
      dryRun: false,
      proposeOnly: Boolean(options.proposeOnly),
      governance: 'no-diff',
      medium: effectiveMedium,
      scope: explicitScope,
      ...(collected.range ? { range: collected.range } : {}),
      ledgerDir,
      proposalsDir,
      files: collected.files,
      pairCount: 0,
      candidates: [],
      recurrence: [],
      addedCount: 0,
      proposedCount: 0,
      skippedCount: 0,
      warnings,
      message: collected.emptyMessage ?? 'No diff hunks found; nothing to learn.',
    };
  }

  // Load known active decisions and pending proposals so extraction avoids duplicates and detects recurrence.
  const [{ decisions }, { proposals }] = await Promise.all([loadLedger(ledgerDir), loadProposals(proposalsDir)]);
  const fits = (m: { scope: string; medium: string | null; draft: string | null }) =>
    m.scope === 'global' ||
    (m.scope === 'medium' && sameMedium(m.medium, effectiveMedium, settings.mediumAliases)) ||
    (m.scope === 'draft' && m.draft === collected.inferredSlug);
  const known: KnownJudgment[] = [
    ...decisions
      .filter((d) => d.meta.status === 'active' && fits(d.meta))
      .map((d) => ({ id: d.meta.id, status: 'active', scope: d.meta.scope, medium: d.meta.medium, register: d.meta.register, body: d.body })),
    ...proposals
      .filter((p) => p.meta.status === 'pending' && fits(p.meta))
      .map((p) => ({ id: p.meta.id, status: 'pending', scope: p.meta.scope, medium: p.meta.medium, register: p.meta.register, body: p.body })),
  ];

  const isJapanese = allPairs.some((p) => HAS_JAPANESE.test(p.before) || HAS_JAPANESE.test(p.after));
  const promptNotes = isJapanese
    ? []
    : ['Write `rule` and `why` in clear, concise English matching the language of the edited text.'];

  const prompt = buildDistillPrompt({
    pairs: allPairs.map(({ id, before, after }) => ({ id, before, after })),
    known,
    slug: collected.inferredSlug,
    medium: effectiveMedium,
    notes: promptNotes,
  });

  const rawOutput = io.complete
    ? await io.complete(prompt)
    : await runConfiguredProvider(prompt, settings, io.env, io.fetch);

  const parsed = parseDistillOutput(rawOutput, {
    pairIds: allPairs.map((p) => p.id),
    knownIds: known.map((k) => k.id),
  });

  const knownById = new Map(known.map((k) => [k.id, k]));
  const recurrence: LearnRecurrenceResult[] = parsed.recurrence
    .map((r) => {
      const target = knownById.get(r.id);
      return target ? { id: r.id, body: target.body, known: target.status, evidence: r.evidence } : null;
    })
    .filter((x): x is LearnRecurrenceResult => x !== null);

  if (parsed.candidates.length === 0) {
    return {
      mode: collected.mode,
      dryRun: false,
      proposeOnly: Boolean(options.proposeOnly),
      governance: 'no-candidates',
      medium: effectiveMedium,
      scope: explicitScope,
      ...(collected.range ? { range: collected.range } : {}),
      ledgerDir,
      proposalsDir,
      files: collected.files,
      pairCount: allPairs.length,
      candidates: [],
      recurrence,
      addedCount: 0,
      proposedCount: 0,
      skippedCount: 0,
      warnings,
      message: recurrence.length > 0
        ? `${recurrence.length} existing rule(s) recurred in these edits; no new candidates needed.`
        : 'No reusable style rule candidates found in these edits.',
    };
  }

  const pairById = new Map(allPairs.map((p) => [p.id, p]));
  const date = options.now ?? today(io.env);
  const author = settings.author;
  const proposeOnly = Boolean(options.proposeOnly);
  const interactive = !proposeOnly && io.isTTY;
  const governance: LearnResult['governance'] = proposeOnly
    ? 'propose-only'
    : interactive
      ? 'interactive-tty'
      : 'non-tty-proposed';

  if (governance === 'non-tty-proposed') {
    io.stderr.write(
      `bragi learn: non-interactive terminal detected; saving ${parsed.candidates.length} candidate(s) as pending proposals in ${proposalsDir} (never writes directly to the ledger without TTY approval).\n`,
    );
  }

  const results: LearnCandidateResult[] = [];
  let addedCount = 0;
  let proposedCount = 0;
  let skippedCount = 0;
  let quitEarly = false;

  for (const [idx, c] of parsed.candidates.entries()) {
    const resolvedScope: (typeof SCOPES)[number] = explicitScope
      ? explicitScope
      : c.scope === 'medium' && effectiveMedium
        ? 'medium'
        : 'global';
    const resolvedMedium = resolvedScope === 'medium' ? effectiveMedium : null;
    const resolvedDraft = resolvedScope === 'draft' ? collected.inferredSlug : null;
    const evidencePairs = c.evidence.map((id) => pairById.get(id)).filter((p): p is LearnDiffPair => Boolean(p));
    const sourceFile = evidencePairs[0]?.file ?? collected.files[0]?.file ?? 'diff';
    const sourceTag = `learn:${collected.mode === 'before-after' ? 'diff' : 'git'}:${sourceFile}#${c.evidence.join(',')}`;

    if (quitEarly) {
      skippedCount++;
      results.push({
        action: 'quit',
        scope: resolvedScope,
        medium: resolvedMedium, register: c.register,
        draft: resolvedDraft,
        kind: c.kind,
        layer: c.layer,
        rule: c.rule,
        why: c.why,
        evidence: c.evidence,
      });
      continue;
    }

    let action: 'add' | 'propose' | 'skip' | 'quit';
    if (interactive) {
      action = await promptCandidateAction(io, idx, parsed.candidates.length, c, resolvedScope, resolvedMedium, resolvedDraft, evidencePairs);
    } else {
      // Governance guard: --propose-only and non-TTY mode ALWAYS write proposals, NEVER the ledger directly.
      action = 'propose';
    }

    if (action === 'quit') {
      quitEarly = true;
      skippedCount++;
      results.push({
        action: 'quit',
        scope: resolvedScope,
        medium: resolvedMedium, register: c.register,
        draft: resolvedDraft,
        kind: c.kind,
        layer: c.layer,
        rule: c.rule,
        why: c.why,
        evidence: c.evidence,
      });
      continue;
    }

    if (action === 'skip') {
      skippedCount++;
      results.push({
        action: 'skipped',
        scope: resolvedScope,
        medium: resolvedMedium, register: c.register,
        draft: resolvedDraft,
        kind: c.kind,
        layer: c.layer,
        rule: c.rule,
        why: c.why,
        evidence: c.evidence,
      });
      continue;
    }

    const baseSlug = makeCandidateSlug(c.rule, collected.inferredSlug, idx);
    const audienceFields = c.layer === 'audience'
      ? {
          evidence_status: c.evidence_status ?? ('inferred' as const),
          ...(c.evidence_source ? { evidence_source: c.evidence_source } : {}),
          ...(c.evidence_date ? { evidence_date: c.evidence_date } : {}),
        }
      : {};

    if (action === 'propose') {
      let proposal;
      for (let n = 1; !proposal; n++) {
        const slug = n === 1 ? baseSlug : `${baseSlug.slice(0, 74)}-${n}`;
        try {
          ({ proposal } = await proposeDecision(
            proposalsDir,
            ledgerDir,
            {
              slug,
              proposed_by: 'Bragi',
              scope: resolvedScope,
              medium: resolvedMedium, register: c.register,
              draft: resolvedDraft,
              kind: c.kind,
              layer: c.layer,
              ...audienceFields,
              source: sourceTag,
              body: c.rule,
            },
            date,
          ));
        } catch (err) {
          if ((err as { status?: number })?.status !== 409 || n >= 9) throw err;
        }
      }
      proposedCount++;
      results.push({
        action: 'proposed',
        proposalId: proposal.meta.id,
        scope: proposal.meta.scope,
        medium: proposal.meta.medium, register: proposal.meta.register,
        draft: proposal.meta.draft,
        kind: proposal.meta.kind,
        layer: c.layer,
        rule: proposal.body,
        why: c.why,
        evidence: c.evidence,
      });
      continue;
    }

    // Explicit TTY human approval (`[a]dd`): write ledger decision + linked Golden Example(s).
    let decision;
    for (let n = 1; !decision; n++) {
      const slug = n === 1 ? baseSlug : `${baseSlug.slice(0, 74)}-${n}`;
      const id = `D-${date}-${slug}`;
      try {
        decision = await createDecision(ledgerDir, {
          id,
          scope: resolvedScope,
          medium: resolvedMedium, register: c.register,
          draft: resolvedDraft,
          kind: c.kind,
          layer: c.layer,
          ...audienceFields,
          status: 'active',
          decided_by: author,
          decided_at: date,
          source: sourceTag,
          check: { type: 'none' },
          body: c.rule,
        });
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code !== 'EEXIST' || n >= 9) throw err;
      }
    }

    const exampleIds: string[] = [];
    const slugBase = decision.meta.id.replace(/^D-\d{4}-\d{2}-\d{2}-/, '').slice(0, 68);
    for (const [eIdx, ep] of evidencePairs.slice(0, 5).entries()) {
      if (ep.before.trim() === ep.after.trim()) continue;
      try {
        const { example } = await createExample(examplesDirFor(ledgerDir), {
          scope: decision.meta.scope,
          medium: decision.meta.medium, register: decision.meta.register,
          draft: decision.meta.draft,
          decided_by: decision.meta.decided_by,
          decided_at: decision.meta.decided_at,
          source: sourceTag,
          source_title: path.basename(ep.file),
          linked_decision: decision.meta.id,
          before: ep.before,
          after: ep.after,
          why: c.why ? c.why.slice(0, 500) : null,
          slug: `${slugBase}-${ep.id.toLowerCase().replace(/[^a-z0-9]/g, '') || eIdx}`,
        });
        exampleIds.push(example.meta.id);
      } catch { /* best-effort golden example capture */ }
    }

    addedCount++;
    results.push({
      action: 'added',
      decisionId: decision.meta.id,
      ...(exampleIds.length > 0 ? { exampleIds } : {}),
      scope: decision.meta.scope,
      medium: decision.meta.medium, register: decision.meta.register,
      draft: decision.meta.draft,
      kind: decision.meta.kind,
      layer: c.layer,
      rule: decision.body,
      why: c.why,
      evidence: c.evidence,
    });
  }

  return {
    mode: collected.mode,
    dryRun: false,
    proposeOnly,
    governance,
    medium: effectiveMedium,
    scope: explicitScope,
    ...(collected.range ? { range: collected.range } : {}),
    ledgerDir,
    proposalsDir,
    files: collected.files,
    pairCount: allPairs.length,
    candidates: results,
    recurrence,
    addedCount,
    proposedCount,
    skippedCount,
    warnings,
  };
}
