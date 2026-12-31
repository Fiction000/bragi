// Standard `bragi-workflow` Agent Skill template and idempotent installer.
// Installs SKILL.md into supported agent skill directories with managed-version detection:
// - absent     -> create
// - current    -> noop
// - outdated   -> update (verified unmodified Bragi-managed file)
// - customized -> preserved by default (`skip_customized`), overwritten only with `force: true`
// Never embeds local absolute paths, OS usernames, or secrets.
import { randomBytes } from 'node:crypto';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { sha256Hex } from '@wle/store';

export const BRAGI_SKILL_NAME = 'bragi-workflow';
export const BRAGI_SKILL_VERSION = 2;

const MANAGED_MARKER_RE = /\n<!-- bragi-managed: v(\d+) sha256=([0-9a-f]{16}) -->\r?\n?$/;

const SKILL_BODY = `---
name: bragi-workflow
description: Standard Agent-Human writing workflow using Bragi MCP tools and CLI. Load before drafting, revising, or submitting articles, social posts, or UI copy to Bragi.
bragi_managed_version: 2
---

# Bragi Workflow (Agent-Human Writing Protocol)

Use this workflow whenever writing, reviewing, or revising articles, posts, or UI copy managed by Bragi.

## Non-Negotiable Rules

1. **Local-first**: manuscripts, runs, and the decision ledger are plain files.
2. **Human approval only**: never write directly to the decision ledger folder, never adopt or reject proposals, and never mark a draft finished. Only the human author does so in the Bragi UI.
3. **Protect uncommitted edits**: if \`submit_draft\` or \`bragi submit\` returns \`UNCOMMITTED_EDITS_EXIST\`, stop and ask the author to finish or discard their in-progress edits in Bragi instead of overwriting.
4. **Skip archived drafts**: treat any draft with \`archived: true\` in \`list_drafts\` as put away by the author — do not work on, revise, or pick it up unless the author explicitly asks.

## Step-by-Step Protocol

### 1. Load Active Context Before Writing
- Call \`list_drafts\` or \`list_docs\` to check existing drafts and slugs.
- Call \`get_context(slug)\` to load active decisions (voice, style, audience layers) and golden examples (Before -> After). Pass \`register\` when known. Follow only the decisions that apply to that register unless the author explicitly overrides them.

### 2. Draft and Review
- Write the draft following the loaded decisions and examples.
- When suggesting edits to an existing document already in Bragi, read it with \`read_doc_ast\` and submit targeted suggestions via \`propose_patch\`, or record structured findings via \`record_review_result\`.
- For UI copy catalogs, use \`list_copy_catalogs\`, \`read_copy_catalog\`, \`submit_copy_snapshot\`, \`get_copy_changes\`, and \`report_copy_writeback\`.

### 3. Submit the Draft to Bragi
- Call MCP \`submit_draft\` with inline Markdown content (or run \`bragi submit <file> --channel <medium> --review-report <path>\`).
- Always return the resulting \`editor_url\` to the human author so they can review, edit, and click Finish in one click.

### 4. Learn After the Author Finishes
- After the author finishes editing in Bragi, inspect their changes via \`get_user_edits_since\` or the confirmed output.
- If a reusable editorial rule or recurring correction emerges, propose it as a candidate using \`propose_decision_v2\` (or \`propose_decision\`). Restrict changes to tone, colloquial endings, and emotional intensity to a specific \`register\` or keep only a Golden Example. Never make them blanket global rules. Never write directly into the ledger.
`;

export function renderBragiWorkflowSkill(): string {
  const hash = sha256Hex(SKILL_BODY).slice(0, 16);
  return `${SKILL_BODY}\n<!-- bragi-managed: v${BRAGI_SKILL_VERSION} sha256=${hash} -->\n`;
}

export type SkillState = 'absent' | 'current' | 'outdated' | 'customized' | 'error';
export type SkillAction = 'create' | 'created' | 'update' | 'updated' | 'noop' | 'remove' | 'removed' | 'skip_customized' | 'error';

export interface SkillInspection {
  state: SkillState;
  path: string;
  version?: number;
  error?: string;
}

export interface SkillInstallResult {
  action: SkillAction;
  state: SkillState;
  path: string;
  version?: number;
  error?: string;
}

/** Canonical skill path per client ID, or null for clients without local skill directories (e.g. Claude Desktop). */
export function skillPathForClient(
  clientId: string,
  { home = os.homedir(), platform = process.platform }: { home?: string; platform?: NodeJS.Platform } = {},
): string | null {
  const join = platform === 'win32' ? path.win32.join : path.posix.join;
  switch (clientId) {
    case 'claude-code':
      return join(home, '.claude', 'skills', BRAGI_SKILL_NAME, 'SKILL.md');
    case 'antigravity':
    case 'orca':
      return join(home, '.agents', 'skills', BRAGI_SKILL_NAME, 'SKILL.md');
    case 'codex':
      return join(home, '.codex', 'skills', BRAGI_SKILL_NAME, 'SKILL.md');
    case 'cursor':
      return join(home, '.cursor', 'skills', BRAGI_SKILL_NAME, 'SKILL.md');
    case 'claude-desktop':
      return null;
    default:
      return null;
  }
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

async function atomicWriteSkill(filePath: string, content: string): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const temp = path.join(path.dirname(filePath), `.SKILL.md.${process.pid}.${randomBytes(6).toString('hex')}.tmp`);
  const handle = await fs.open(temp, 'wx', 0o600);
  try {
    try {
      await handle.writeFile(content, 'utf8');
      if (process.platform !== 'win32') await handle.chmod(0o644);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await fs.rename(temp, filePath);
  } catch (e) {
    await fs.rm(temp, { force: true });
    throw e;
  }
  await fsyncDir(path.dirname(filePath));
}

/** Read-only inspection of a SKILL.md target path. Creates nothing. */
export async function inspectSkillFile(filePath: string): Promise<SkillInspection> {
  let raw: string;
  try {
    const info = await fs.lstat(filePath);
    if (info.isDirectory()) return { state: 'error', path: filePath, error: 'Skill target is a directory' };
    const target = info.isSymbolicLink() ? await fs.realpath(filePath) : filePath;
    raw = await fs.readFile(target, 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return { state: 'absent', path: filePath };
    return { state: 'error', path: filePath, error: (e as Error).message };
  }

  const expected = renderBragiWorkflowSkill();
  if (raw === expected) {
    return { state: 'current', version: BRAGI_SKILL_VERSION, path: filePath };
  }

  const normalized = raw.replace(/\r\n/g, '\n');
  const marker = MANAGED_MARKER_RE.exec(normalized);
  if (marker) {
    const version = Number(marker[1]);
    const recordedHash = marker[2];
    const bodyBeforeMarker = normalized.slice(0, marker.index);
    const computedHash = sha256Hex(bodyBeforeMarker).slice(0, 16);
    if (computedHash === recordedHash && Number.isInteger(version) && version > 0) {
      return {
        state: version === BRAGI_SKILL_VERSION && normalized === expected ? 'current' : 'outdated',
        version,
        path: filePath,
      };
    }
  }

  return { state: 'customized', path: filePath };
}

/** Idempotently installs or plans installation of `bragi-workflow/SKILL.md`. */
export async function installSkillFile(
  filePath: string,
  { force = false, dryRun = false }: { force?: boolean; dryRun?: boolean } = {},
): Promise<SkillInstallResult> {
  const inspected = await inspectSkillFile(filePath);
  if (inspected.state === 'error') {
    return { action: 'error', state: 'error', path: filePath, error: inspected.error };
  }
  if (inspected.state === 'current') {
    return { action: 'noop', state: 'current', path: filePath, version: BRAGI_SKILL_VERSION };
  }
  if (inspected.state === 'customized' && !force) {
    return { action: 'skip_customized', state: 'customized', path: filePath };
  }
  if (dryRun) {
    return {
      action: inspected.state === 'absent' ? 'create' : 'update',
      state: inspected.state,
      path: filePath,
      version: inspected.version,
    };
  }
  try {
    await atomicWriteSkill(filePath, renderBragiWorkflowSkill());
    return {
      action: inspected.state === 'absent' ? 'created' : 'updated',
      state: 'current',
      path: filePath,
      version: BRAGI_SKILL_VERSION,
    };
  } catch (e) {
    return { action: 'error', state: 'error', path: filePath, error: (e as Error).message };
  }
}

/** Removes a Bragi-managed SKILL.md without deleting user-customized files unless `force` is true. */
export async function removeSkillFile(
  filePath: string,
  { force = false, dryRun = false }: { force?: boolean; dryRun?: boolean } = {},
): Promise<SkillInstallResult> {
  const inspected = await inspectSkillFile(filePath);
  if (inspected.state === 'absent') {
    return { action: 'noop', state: 'absent', path: filePath };
  }
  if (inspected.state === 'error') {
    return { action: 'error', state: 'error', path: filePath, error: inspected.error };
  }
  if (inspected.state === 'customized' && !force) {
    return { action: 'skip_customized', state: 'customized', path: filePath };
  }
  if (dryRun) {
    return { action: 'remove', state: inspected.state, path: filePath };
  }
  try {
    await fs.rm(filePath, { force: true });
    return { action: 'removed', state: 'absent', path: filePath };
  } catch (e) {
    return { action: 'error', state: 'error', path: filePath, error: (e as Error).message };
  }
}
