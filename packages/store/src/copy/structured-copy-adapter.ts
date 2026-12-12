// StructuredCopyAdapter: lossless read, leaf-patch plan, entry-level 3-way conflict detection,
// and isolated git-worktree PR creation for .xcstrings and JSON UI copy files.
// Never mutates the user's checkout directly; every write runs inside a detached temporary worktree
// through atomicReplaceFile after resolving realpathSync(root) and rejecting any symlink segment.
import { spawn } from 'node:child_process';
import { mkdirSync, realpathSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { atomicReplaceFile, readCurrentFile } from '../atomic-file.ts';
import { classifyGitError, createOrUpdatePr, type ExecGh, type PrResult } from '../github-remote.ts';
import { sha256Hex, ulid, type Sha256Hex } from '../model.ts';
import { assertNoSymlinkSegmentsSync, checkRelativePath } from '../path-safety.ts';
import { SourceError } from '../source-adapter.ts';
import {
  deriveCatalogId,
  type CopyCatalog,
  type CopyCatalogId,
  type CopyEdit,
  type CopyEntry,
  type CopyEntryId,
  type CopyWritePlan,
  type LocaleCode,
} from './catalog.ts';
import { parseJsonCopy, planJsonCopyEdits } from './json-copy.ts';
import { parseXcstrings, planXcstringsEdits } from './xcstrings.ts';

export const DEFAULT_MAX_STRUCTURED_COPY_BYTES = 8 * 1024 * 1024;

export type StructuredCopyKind = 'xcstrings' | 'json';

export interface ExecGitResult {
  code: number;
  stdout: string;
  stderr: string;
  stdoutBytes?: Uint8Array;
}

export const DEFAULT_GIT_TIMEOUT_MS = 60_000;

export type ExecGit = (
  args: readonly string[],
  opts: { cwd: string; env?: NodeJS.ProcessEnv; timeoutMs?: number },
) => Promise<ExecGitResult>;

export interface StructuredCopyGithubConfig {
  owner: string;
  repo: string;
  base: string;
}

export interface StructuredCopyAdapterConfig {
  sourceId: string;
  label: string;
  kind: StructuredCopyKind;
  repoRoot: string;
  fileRel: string;
  locales?: LocaleCode[];
  github?: StructuredCopyGithubConfig;
  maxFileBytes?: number;
  catalogId?: CopyCatalogId;
  execGit?: ExecGit;
}

export interface StructuredCopyReadResult {
  catalog: CopyCatalog;
  bytes: Uint8Array;
  content_hash: Sha256Hex;
}

export interface StructuredCopyRefReadResult extends StructuredCopyReadResult {
  git_sha: string | null;
}

export interface CopyThreeWayConflict {
  entry_id: CopyEntryId;
  label: string;
  locale: LocaleCode;
  form?: CopyEdit['form'];
  reason: 'modified_upstream' | 'deleted_upstream';
  base: string | null;
  theirs: string | null;
  ours: string;
}

export interface CopyThreeWayResult {
  has_conflicts: boolean;
  applicable: CopyEdit[];
  skipped: CopyEdit[];
  conflicts: CopyThreeWayConflict[];
}

export interface CommitAndOpenPrOptions {
  branch: string;
  title: string;
  body: string;
  confirmed: boolean;
  base?: string;
  /** Exact ref/SHA to check out in the temporary worktree (defaults to `origin/<base>` when fetched, else `<base>`). */
  startRef?: string;
  /** Whether to `git fetch origin <base>` before creating the worktree (default true when `startRef` is omitted). */
  fetchBase?: boolean;
  worktreeBaseDir?: string;
  existingPrNumber?: number;
  /** Explicitly allow updating an existing remote `bragi/` branch (e.g. retrying after a failed `gh` call). Default false. */
  allowOverwriteExistingBranch?: boolean;
  gitIdentity?: { name: string; email: string };
  execGit?: ExecGit;
  execGh?: ExecGh;
}

export interface CopyPrResult extends PrResult {
  branch: string;
  base: string;
  commit_sha: string;
  content_hash: Sha256Hex;
}

export interface StructuredCopyAdapter {
  readonly catalog_id: CopyCatalogId;
  readonly source_id: string;
  readonly label: string;
  readonly kind: StructuredCopyKind;
  readonly file_rel: string;
  readonly capabilities: { supports_pr: boolean; max_file_bytes: number };
  read(): Promise<StructuredCopyReadResult>;
  readFromRef(
    ref: string,
    opts?: { fetch?: boolean; execGit?: ExecGit },
  ): Promise<StructuredCopyRefReadResult>;
  plan(
    edits: readonly CopyEdit[],
    base: { content_hash: Sha256Hex; bytes?: Uint8Array },
  ): Promise<CopyWritePlan>;
  commitAndOpenPr(plan: CopyWritePlan, opts: CommitAndOpenPrOptions): Promise<CopyPrResult>;
}

const PROTECTED_BRANCHES = new Set(['main', 'master']);
const BAD_BRANCH_CHARS = /[\s\0-\x1f\x7f~^:?*[\\]/;
const BRAGI_BRANCH_PREFIX = 'bragi/';
const SAFE_CATALOG_ID_RE = /^cat_[0-9a-f]{16}$/;

function checkGitBranch(
  name: string,
  field: string,
  { allowProtected = false, requireBragiPrefix = false } = {},
): void {
  if (
    typeof name !== 'string' ||
    name === '' ||
    name.length > 200 ||
    name === '@' ||
    name.startsWith('-') ||
    name.startsWith('/') ||
    name.endsWith('/') ||
    name.endsWith('.') ||
    name.endsWith('.lock') ||
    name.includes('..') ||
    name.includes('//') ||
    name.includes('@{') ||
    (!allowProtected && PROTECTED_BRANCHES.has(name)) ||
    BAD_BRANCH_CHARS.test(name) ||
    name.split('/').some((seg) => seg === '' || seg.startsWith('.') || seg.endsWith('.lock'))
  ) {
    throw new SourceError(
      'DIALECT_VIOLATION',
      `${field} must be a valid git branch name${allowProtected ? '' : ' other than main or master'}`,
    );
  }
  if (requireBragiPrefix && (!name.startsWith(BRAGI_BRANCH_PREFIX) || name.length <= BRAGI_BRANCH_PREFIX.length)) {
    throw new SourceError(
      'DIALECT_VIOLATION',
      `${field} must start with "${BRAGI_BRANCH_PREFIX}" to avoid modifying non-Bragi branches`,
    );
  }
}

function cleanGitEnv(env?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const base = env ? { ...env } : { ...process.env };
  const out: NodeJS.ProcessEnv = {
    ...base,
    GIT_TERMINAL_PROMPT: '0',
    GIT_OPTIONAL_LOCKS: '0',
    GIT_SSH_COMMAND: base.GIT_SSH_COMMAND || 'ssh -o BatchMode=yes',
  };
  for (const key of Object.keys(out)) {
    if (/^GIT_(DIR|WORK_TREE|INDEX_FILE|COMMON_DIR|OBJECT_DIRECTORY|NAMESPACE|PREFIX)$/.test(key)) {
      delete out[key];
    }
  }
  return out;
}

export const defaultExecGit: ExecGit = (args, { cwd, env, timeoutMs = DEFAULT_GIT_TIMEOUT_MS }) =>
  new Promise((resolve, reject) => {
    const child = spawn('git', [...args], {
      cwd,
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: timeoutMs,
      env: cleanGitEnv(env),
    });
    const outChunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    let settled = false;
    let timedOut = false;
    const finish = (code: number | null, signal: NodeJS.Signals | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const stdoutBuf = Buffer.concat(outChunks);
      const stderrBuf = Buffer.concat(errChunks);
      const stderrStr = stderrBuf.toString('utf8');
      resolve({
        code: code ?? 1,
        stdout: stdoutBuf.toString('utf8'),
        stderr: stderrStr || (timedOut || (code === null && signal) ? 'git command timed out' : ''),
        stdoutBytes: new Uint8Array(stdoutBuf.buffer, stdoutBuf.byteOffset, stdoutBuf.byteLength),
      });
    };
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGTERM');
      child.stdout.destroy();
      child.stderr.destroy();
      finish(1, 'SIGTERM');
    }, timeoutMs);
    timer.unref?.();
    child.stdout.on('data', (chunk: Buffer) => outChunks.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => errChunks.push(chunk));
    child.on('error', (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        reject(new SourceError('IO_ERROR', 'git is not installed'));
      } else {
        reject(error);
      }
    });
    child.on('close', (code, signal) => finish(code, signal));
  });

export function defaultCopyWorktreeBaseDir(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string {
  const home = (platform === 'win32' ? env.USERPROFILE || env.HOME : env.HOME) || os.homedir();
  if (platform === 'darwin') return path.join(home, 'Library', 'Application Support', 'Bragi', 'copy-worktrees');
  if (platform === 'win32') return path.join(env.APPDATA || path.join(home, 'AppData', 'Roaming'), 'Bragi', 'copy-worktrees');
  return path.join(env.XDG_STATE_HOME || path.join(home, '.local', 'state'), 'bragi', 'copy-worktrees');
}

function isInsideDir(parent: string, child: string): boolean {
  const rel = path.relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function resolveRealRoot(rootPath: string): string {
  try {
    return realpathSync(rootPath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      throw new SourceError('NOT_FOUND', 'Registered repository root does not exist');
    }
    throw new SourceError('IO_ERROR', 'Cannot resolve repository root', { errno: code });
  }
}

function resolveContainedFile(rootPath: string, fileRel: string): { rootReal: string; rel: string; target: string } {
  const rootReal = resolveRealRoot(rootPath);
  const rel = checkRelativePath(fileRel);
  const target = assertNoSymlinkSegmentsSync(rootReal, rel);
  let targetReal: string;
  try {
    targetReal = realpathSync(target);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      throw new SourceError('NOT_FOUND', `${rel} does not exist`, { relative_path: rel });
    }
    throw new SourceError('IO_ERROR', `Cannot inspect ${rel}`, { relative_path: rel, errno: code });
  }
  if (!isInsideDir(rootReal, targetReal) || targetReal === rootReal) {
    throw new SourceError('PATH_TRAVERSAL', 'Resolved file escapes registered root', { relative_path: rel });
  }
  return { rootReal, rel, target: targetReal };
}

function checkFileExtension(kind: StructuredCopyKind, rel: string): void {
  const lower = rel.toLowerCase();
  if (kind === 'xcstrings' && !lower.endsWith('.xcstrings')) {
    throw new SourceError('DIALECT_VIOLATION', `Expected a .xcstrings file for xcstrings adapter (got ${rel})`);
  }
  if (kind === 'json' && !lower.endsWith('.json')) {
    throw new SourceError('DIALECT_VIOLATION', `Expected a .json file for json adapter (got ${rel})`);
  }
}

interface EntryValueInfo {
  exists: boolean;
  value: string | null;
  implicitKey: boolean;
  implicitValue?: string;
}

function readEntryValue(entry: CopyEntry | undefined, locale: LocaleCode, form?: CopyEdit['form']): EntryValueInfo {
  if (!entry) return { exists: false, value: null, implicitKey: false };
  const text = entry.locales[locale];
  if (form && 'plural' in form) {
    const unit = text?.plural?.[form.plural];
    return { exists: true, value: unit ? unit.value : null, implicitKey: false };
  }
  if (form && 'device' in form) {
    const unit = text?.device?.[form.device];
    return { exists: true, value: unit ? unit.value : null, implicitKey: false };
  }
  if (text?.unit) {
    return { exists: true, value: text.unit.value, implicitKey: false };
  }
  if (text?.implicit_from_key && entry.sourceRef.kind === 'xcstrings') {
    return { exists: true, value: null, implicitKey: true, implicitValue: entry.sourceRef.key };
  }
  return { exists: true, value: null, implicitKey: false };
}

/**
 * Entry-level 3-way conflict detector (§3.1.6):
 * - Entry missing in `currentCatalog` -> conflict (`deleted_upstream`)
 * - `theirs === ours` -> skipped (already landed upstream or no-op)
 * - `theirs === base` -> applicable (clean to apply against `currentCatalog`)
 * - `theirs !== base && ours !== theirs` -> conflict (`modified_upstream`)
 */
export function detectThreeWayConflicts(
  edits: readonly CopyEdit[],
  opts: { baseCatalog: CopyCatalog; currentCatalog: CopyCatalog },
): CopyThreeWayResult {
  const baseById = new Map<CopyEntryId, CopyEntry>();
  for (const e of opts.baseCatalog.entries) baseById.set(e.id, e);
  const currentById = new Map<CopyEntryId, CopyEntry>();
  for (const e of opts.currentCatalog.entries) currentById.set(e.id, e);

  const applicable: CopyEdit[] = [];
  const skipped: CopyEdit[] = [];
  const conflicts: CopyThreeWayConflict[] = [];

  for (const edit of edits) {
    const baseEntry = baseById.get(edit.entry_id);
    const currentEntry = currentById.get(edit.entry_id);
    const baseInfo = readEntryValue(baseEntry, edit.locale, edit.form);
    const baseVal = baseEntry ? baseInfo.value : edit.before;

    if (!currentEntry) {
      conflicts.push({
        entry_id: edit.entry_id,
        label: baseEntry?.label ?? edit.entry_id,
        locale: edit.locale,
        ...(edit.form ? { form: edit.form } : {}),
        reason: 'deleted_upstream',
        base: baseVal,
        theirs: null,
        ours: edit.after,
      });
      continue;
    }

    const currInfo = readEntryValue(currentEntry, edit.locale, edit.form);
    const theirsVal = currInfo.value;

    // Normalize implicit source-language key representation when author started from implicit key.
    const normalizedBase = baseInfo.implicitKey && edit.before === baseInfo.implicitValue ? null : baseVal;

    if (theirsVal === edit.after) {
      skipped.push(edit);
      continue;
    }

    if (theirsVal === normalizedBase) {
      applicable.push({
        ...edit,
        before: currInfo.implicitKey && edit.before === currInfo.implicitValue ? edit.before : theirsVal,
      });
      continue;
    }

    conflicts.push({
      entry_id: edit.entry_id,
      label: currentEntry.label,
      locale: edit.locale,
      ...(edit.form ? { form: edit.form } : {}),
      reason: 'modified_upstream',
      base: normalizedBase,
      theirs: theirsVal,
      ours: edit.after,
    });
  }

  return {
    has_conflicts: conflicts.length > 0,
    applicable,
    skipped,
    conflicts,
  };
}

export function createStructuredCopyAdapter(config: StructuredCopyAdapterConfig): StructuredCopyAdapter {
  const fileRel = checkRelativePath(config.fileRel);
  checkFileExtension(config.kind, fileRel);
  const maxFileBytes = config.maxFileBytes ?? DEFAULT_MAX_STRUCTURED_COPY_BYTES;
  if (!Number.isInteger(maxFileBytes) || maxFileBytes < 1) {
    throw new RangeError('maxFileBytes must be a positive integer');
  }
  if (config.catalogId !== undefined) {
    if (
      typeof config.catalogId !== 'string' ||
      config.catalogId.includes('..') ||
      config.catalogId.includes('/') ||
      config.catalogId.includes('\\') ||
      config.catalogId.includes('\0') ||
      !SAFE_CATALOG_ID_RE.test(config.catalogId)
    ) {
      throw new SourceError('PATH_TRAVERSAL', 'catalogId must be a single safe cat_<16-hex> identifier');
    }
  }
  const catalogId = config.catalogId ?? deriveCatalogId(config.sourceId, fileRel);
  const defaultGit = config.execGit ?? defaultExecGit;

  function parseBytes(
    bytes: Uint8Array,
    gitMeta: { gitSha?: string | null; branch?: string | null } = {},
  ): CopyCatalog {
    if (config.kind === 'xcstrings') {
      return parseXcstrings(bytes, {
        catalogId,
        sourceId: config.sourceId,
        file: fileRel,
        label: config.label,
        locales: config.locales,
        gitSha: gitMeta.gitSha ?? null,
        branch: gitMeta.branch ?? null,
      });
    }
    return parseJsonCopy(bytes, {
      catalogId,
      sourceId: config.sourceId,
      file: fileRel,
      label: config.label,
      locale: config.locales?.[0] ?? 'ja',
      gitSha: gitMeta.gitSha ?? null,
      branch: gitMeta.branch ?? null,
    });
  }

  async function readGitMeta(rootReal: string, execGit: ExecGit): Promise<{ gitSha: string | null; branch: string | null }> {
    try {
      const [shaRes, branchRes] = await Promise.all([
        execGit(['rev-parse', 'HEAD'], { cwd: rootReal }),
        execGit(['symbolic-ref', '--short', '-q', 'HEAD'], { cwd: rootReal }),
      ]);
      const gitSha = shaRes.code === 0 && /^[0-9a-f]{40}$/i.test(shaRes.stdout.trim()) ? shaRes.stdout.trim() : null;
      const branch = branchRes.code === 0 && branchRes.stdout.trim() ? branchRes.stdout.trim() : null;
      return { gitSha, branch };
    } catch {
      return { gitSha: null, branch: null };
    }
  }

  async function readDiskBytes(): Promise<{ rootReal: string; bytes: Uint8Array; contentHash: Sha256Hex }> {
    const { rootReal, rel, target } = resolveContainedFile(config.repoRoot, fileRel);
    const current = readCurrentFile(rel, target, maxFileBytes);
    if (!current) throw new SourceError('NOT_FOUND', `${rel} does not exist`, { relative_path: rel });
    return { rootReal, bytes: current.bytes, contentHash: sha256Hex(current.bytes) };
  }

  return {
    catalog_id: catalogId,
    source_id: config.sourceId,
    label: config.label,
    kind: config.kind,
    file_rel: fileRel,
    capabilities: {
      supports_pr: Boolean(config.github),
      max_file_bytes: maxFileBytes,
    },

    async read(): Promise<StructuredCopyReadResult> {
      const { rootReal, bytes, contentHash } = await readDiskBytes();
      const gitMeta = await readGitMeta(rootReal, defaultGit);
      const catalog = parseBytes(bytes, gitMeta);
      return { catalog, bytes, content_hash: contentHash };
    },

    async readFromRef(
      ref: string,
      opts: { fetch?: boolean; execGit?: ExecGit } = {},
    ): Promise<StructuredCopyRefReadResult> {
      checkGitBranch(ref, 'ref', { allowProtected: true });
      const rootReal = resolveRealRoot(config.repoRoot);
      const git = opts.execGit ?? defaultGit;
      let targetRef = ref;
      if (opts.fetch) {
        const fetched = await git(['fetch', 'origin', ref], { cwd: rootReal });
        if (fetched.code !== 0) throw classifyGitError(fetched.stderr);
        targetRef = `origin/${ref}`;
      }
      const shaRes = await git(['rev-parse', '--verify', targetRef], { cwd: rootReal });
      if (shaRes.code !== 0) throw classifyGitError(shaRes.stderr);
      const gitSha = shaRes.stdout.trim() || null;

      const shown = await git(['show', `${targetRef}:${fileRel}`], { cwd: rootReal });
      if (shown.code !== 0) {
        if (/exists on disk, but not in|does not exist in|path .* does not exist/i.test(shown.stderr)) {
          throw new SourceError('NOT_FOUND', `${fileRel} does not exist at ${targetRef}`, { relative_path: fileRel });
        }
        throw classifyGitError(shown.stderr);
      }
      const bytes = shown.stdoutBytes ?? new TextEncoder().encode(shown.stdout);
      if (bytes.byteLength > maxFileBytes) {
        throw new SourceError('TOO_LARGE', `${fileRel} exceeds ${maxFileBytes} bytes`, { relative_path: fileRel, size: bytes.byteLength });
      }
      const contentHash = sha256Hex(bytes);
      const catalog = parseBytes(bytes, { gitSha, branch: ref });
      return { catalog, bytes, content_hash: contentHash, git_sha: gitSha };
    },

    async plan(
      edits: readonly CopyEdit[],
      base: { content_hash: Sha256Hex; bytes?: Uint8Array },
    ): Promise<CopyWritePlan> {
      let bytes: Uint8Array;
      let currentHash: Sha256Hex;
      if (base.bytes !== undefined) {
        if (base.bytes.byteLength > maxFileBytes) {
          throw new SourceError('TOO_LARGE', `${fileRel} exceeds ${maxFileBytes} bytes`, { relative_path: fileRel, size: base.bytes.byteLength });
        }
        bytes = base.bytes;
        currentHash = sha256Hex(bytes);
      } else {
        const disk = await readDiskBytes();
        bytes = disk.bytes;
        currentHash = disk.contentHash;
      }

      if (currentHash !== base.content_hash) {
        throw new SourceError('STALE_BASE_HASH', `${fileRel} changed since it was read`, {
          relative_path: fileRel,
          current_hash: currentHash,
        });
      }

      if (config.kind === 'xcstrings') {
        return planXcstringsEdits(bytes, edits, {
          catalogId,
          sourceId: config.sourceId,
          file: fileRel,
          label: config.label,
          locales: config.locales,
        });
      }
      return planJsonCopyEdits(bytes, edits, {
        catalogId,
        sourceId: config.sourceId,
        file: fileRel,
        label: config.label,
        locale: config.locales?.[0] ?? 'ja',
      });
    },

    async commitAndOpenPr(plan: CopyWritePlan, opts: CommitAndOpenPrOptions): Promise<CopyPrResult> {
      if (opts.confirmed !== true) {
        throw new SourceError('READ_ONLY_SOURCE', 'PR creation requires explicit confirmation');
      }
      const base = opts.base ?? config.github?.base ?? 'main';
      checkGitBranch(base, 'base', { allowProtected: true });
      if (typeof opts.branch === 'string' && opts.branch.trim() === base) {
        throw new SourceError('READ_ONLY_SOURCE', 'Target PR branch must not equal the base branch');
      }
      checkGitBranch(opts.branch, 'branch', { requireBragiPrefix: true });
      if (typeof opts.title !== 'string' || opts.title.trim() === '') {
        throw new SourceError('DIALECT_VIOLATION', 'A pull request needs a title');
      }
      if (!plan || plan.untouched_ranges_verified !== true || !(plan.bytes instanceof Uint8Array)) {
        throw new SourceError('DIALECT_VIOLATION', 'CopyWritePlan must be verified before commit');
      }

      const repoReal = resolveRealRoot(config.repoRoot);
      const git = opts.execGit ?? defaultGit;
      const baseDir = path.resolve(opts.worktreeBaseDir ?? defaultCopyWorktreeBaseDir());
      const catalogWorktreeDir = path.join(baseDir, catalogId);
      mkdirSync(catalogWorktreeDir, { recursive: true, mode: 0o700 });
      const catalogWorktreeReal = realpathSync(catalogWorktreeDir);
      if (isInsideDir(repoReal, catalogWorktreeReal)) {
        throw new SourceError('PATH_TRAVERSAL', 'Worktree base directory must be outside the repository root');
      }

      const wtPath = path.join(catalogWorktreeReal, `wt-${ulid()}`);
      let worktreeAttempted = false;
      let worktreeAdded = false;

      try {
        let startRef = opts.startRef;
        if (!startRef) {
          if (opts.fetchBase !== false) {
            const fetched = await git(['fetch', 'origin', base], { cwd: repoReal });
            if (fetched.code !== 0) throw classifyGitError(fetched.stderr);
            startRef = `origin/${base}`;
          } else {
            startRef = base;
          }
        }

        worktreeAttempted = true;
        const added = await git(['-c', 'core.autocrlf=false', 'worktree', 'add', '--detach', wtPath, startRef], { cwd: repoReal });
        if (added.code !== 0) throw classifyGitError(added.stderr);
        worktreeAdded = true;

        const wtReal = realpathSync(wtPath);

        // PR #141 hardening: always resolve realpathSync(root) and reject symlink segments before atomicReplaceFile.
        const target = assertNoSymlinkSegmentsSync(wtReal, fileRel);
        let targetReal: string;
        try {
          targetReal = realpathSync(target);
        } catch (error) {
          const code = (error as NodeJS.ErrnoException).code;
          if (code === 'ENOENT' || code === 'ENOTDIR') {
            throw new SourceError('NOT_FOUND', `${fileRel} does not exist in worktree`, { relative_path: fileRel });
          }
          throw new SourceError('IO_ERROR', `Cannot inspect ${fileRel} in worktree`, { relative_path: fileRel, errno: code });
        }
        if (!isInsideDir(wtReal, targetReal) || targetReal === wtReal) {
          throw new SourceError('PATH_TRAVERSAL', 'Resolved worktree file escapes worktree root', { relative_path: fileRel });
        }

        const written = atomicReplaceFile({
          root: wtReal,
          rel: fileRel,
          content: plan.bytes,
          expectedHash: plan.before_hash,
          maxFileBytes,
        });

        const staged = await git(['-c', 'core.autocrlf=false', 'add', '--', fileRel], { cwd: wtReal });
        if (staged.code !== 0) throw classifyGitError(staged.stderr);

        // Commit directly on detached HEAD so no local branch ref or tracking config is ever created in the parent repo.
        const commitArgs: string[] = ['-c', 'core.autocrlf=false'];
        if (opts.gitIdentity) {
          commitArgs.push('-c', `user.name=${opts.gitIdentity.name}`, '-c', `user.email=${opts.gitIdentity.email}`);
        }
        commitArgs.push('commit', '-m', opts.title, '--', fileRel);
        const committed = await git(commitArgs, { cwd: wtReal });
        if (committed.code !== 0) throw classifyGitError(committed.stderr);

        const shaRes = await git(['rev-parse', 'HEAD'], { cwd: wtReal });
        if (shaRes.code !== 0) throw classifyGitError(shaRes.stderr);
        const commitSha = shaRes.stdout.trim();

        // Inspect remote branch ref before pushing:
        // - New PR creation (no existingPrNumber / allowOverwriteExistingBranch): refuse if remote branch already exists,
        //   and push with --force-with-lease=refs/heads/<branch>: to atomically guarantee create-only semantics.
        // - Explicit PR update / retry on a bragi/ branch: push with --force-with-lease=refs/heads/<branch>:<remoteSha>.
        const lsRemote = await git(['ls-remote', '--heads', 'origin', `refs/heads/${opts.branch}`], { cwd: wtReal });
        if (lsRemote.code !== 0) throw classifyGitError(lsRemote.stderr);
        const remoteMatch = /^([0-9a-f]{40,64})\s+refs\/heads\//m.exec(lsRemote.stdout);
        const remoteBranchSha = remoteMatch?.[1] ?? null;
        const allowOverwrite = opts.existingPrNumber !== undefined || opts.allowOverwriteExistingBranch === true;
        if (remoteBranchSha && !allowOverwrite) {
          throw new SourceError(
            'PUSH_REJECTED',
            'Remote branch already exists; pass existingPrNumber or allowOverwriteExistingBranch to update a bragi/ branch',
          );
        }
        if (remoteBranchSha) {
          const fetchedRemote = await git(['fetch', '--no-tags', 'origin', `refs/heads/${opts.branch}`], { cwd: wtReal });
          if (fetchedRemote.code !== 0) throw classifyGitError(fetchedRemote.stderr);
        }
        const leaseArg = remoteBranchSha
          ? `--force-with-lease=refs/heads/${opts.branch}:${remoteBranchSha}`
          : `--force-with-lease=refs/heads/${opts.branch}:`;
        const pushed = await git(['push', leaseArg, 'origin', `HEAD:refs/heads/${opts.branch}`], { cwd: wtReal });
        if (pushed.code !== 0) throw classifyGitError(pushed.stderr);

        const pr = await createOrUpdatePr({
          cwd: wtReal,
          branch: opts.branch,
          base,
          title: opts.title,
          body: opts.body,
          confirmed: true,
          existingPrNumber: opts.existingPrNumber,
          execGh: opts.execGh,
        });

        return {
          ...pr,
          branch: opts.branch,
          base,
          commit_sha: commitSha,
          content_hash: written.content_hash,
        };
      } finally {
        if (worktreeAdded) {
          await git(['worktree', 'remove', '--force', wtPath], { cwd: repoReal }).catch(() => ({ code: 1, stdout: '', stderr: '' }));
        }
        rmSync(wtPath, { recursive: true, force: true });
        if (worktreeAttempted) {
          await git(['worktree', 'prune'], { cwd: repoReal }).catch(() => {});
        }
      }
    },
  };
}
