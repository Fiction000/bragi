// Read-only scan of the drafts folder. Every folder directly under the root is one article; articles with no
// folder are registered in drafts.index.yaml. It only reads: no file or folder is created, changed or removed.
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { summarizeError } from './ledger.ts';
import { loadDraftsIndex, type IndexEntry } from './drafts-index.ts';
import { hasRecord, readArticleYaml, resolveRecord, type ArticleRecord } from './article.ts';
import type { GithubClient, GithubResult, PrRequest } from './github.ts';
import { matchPrsByBranch, prCandidates, unknownPr, type PrRef } from './pr.ts';
import { activeEditorRuns, deriveStage, findPlaceholders, isRunFinished, type ReportFact } from './stage.ts';
import { effectiveArchiveState, hasNewVersionSinceArchive, isPrUnchecked, lifecycleOf, type HygieneSettings } from './lifecycle.ts';
import { loadSettings } from './config.ts';
import { draftSchema, overrideSchema, scanResultSchema, type Draft, type EditorRun, type Override, type PrInfo, type ScanResult } from './schema.ts';
import { dueFromNotes, loadTaskNotes, mentionedIds, type TaskNote } from './tasknotes.ts';

export const INDEX_FILE_NAME = 'drafts.index.yaml';
const MAX_TEXT_BYTES = 512 * 1024;
const MAX_MD_PER_ARTICLE = 80;
const MAX_EDITOR_DEPTH = 2;
const SKIP = new Set(['node_modules', '05_final', 'out', 'evidence']);

const targetsFileSchema = z.object({
  selection: z.enum(['any', 'all']).optional(),
  createdBy: z.string().optional(),
  targets: z.array(z.object({ id: z.string(), title: z.string(), medium: z.string().optional(), source: z.string().optional(), optional: z.boolean().optional() }).passthrough()),
}).passthrough();

const CREATED_BY = new Set(['open', 'create', 'submit', 'duplicate'] as const);
type CreatedBy = 'open' | 'create' | 'submit' | 'duplicate';
const parseCreatedBy = (v: string | undefined): CreatedBy | undefined => (v && (CREATED_BY as Set<string>).has(v) ? (v as CreatedBy) : undefined);

export const encodeRunKey = (relPath: string) => Buffer.from(relPath, 'utf8').toString('base64url');
export const decodeRunKey = (key: string) => Buffer.from(key, 'base64url').toString('utf8');

async function readText(file: string): Promise<{ text: string; mtimeMs: number } | null> {
  try {
    const stat = await fs.stat(file);
    if (!stat.isFile() || stat.size > MAX_TEXT_BYTES) return null;
    return { text: await fs.readFile(file, 'utf8'), mtimeMs: stat.mtimeMs };
  } catch {
    return null;
  }
}

const exists = async (file: string) => fs.access(file).then(() => true, () => false);
const inside = (parent: string, child: string) => child === parent || child.startsWith(parent + path.sep);

const isReviewReport = (name: string) => /copy-review/i.test(name) && /(report|報告)/i.test(name) && !/(brief|反映記録)/i.test(name);
const isReportLike = (name: string) => /\.md$/i.test(name) && /(report|報告|ledger|台帳)/i.test(name);

/** `status: needs_input` on a line of its own, in frontmatter or body. */
export const reportStatus = (text: string) => /^status:[ \t]*([a-z_]+)/m.exec(text)?.[1] ?? null;
/** Q01, Q02… that open a heading or a bullet: the questions a report asks. */
export const reportQuestionIds = (text: string) => [...new Set([...text.matchAll(/^(?:#{1,6}[ \t]*|[-*][ \t]+\*{0,2})(Q\d{2})\b/gm)].map((m) => m[1]))];

/** The text of a target as it stands: the editor's current version if there is one, else the source file. */
async function targetText(runDir: string, id: string, source: string | undefined): Promise<string> {
  const current = await readText(path.join(runDir, '05_final', 'editor', id, 'nat-final.md'));
  if (current) return current.text;
  if (!source || path.isAbsolute(source) || source.split(/[\\/]/).includes('..')) return '';
  try {
    const real = await fs.realpath(path.join(runDir, source));
    return inside(await fs.realpath(runDir), real) ? ((await readText(real))?.text ?? '') : '';
  } catch {
    return '';
  }
}

/** The newest write the editor made for one target (draft text, notes, suggestions, reviews, the finish record), or null. */
async function editorWrittenMs(dir: string): Promise<number | null> {
  let newest: number | null = null;
  for (const sub of [dir, path.join(dir, 'reviews')]) {
    let names: string[];
    try {
      names = await fs.readdir(sub);
    } catch {
      continue;
    }
    for (const name of names) {
      const stat = await fs.stat(path.join(sub, name)).catch(() => null);
      if (stat?.isFile()) newest = Math.max(newest ?? 0, stat.mtimeMs);
    }
  }
  return newest;
}

const newestMs = async (files: string[]) => {
  let newest: number | null = null;
  for (const file of files) {
    const stat = await fs.stat(file).catch(() => null);
    if (stat) newest = Math.max(newest ?? 0, stat.mtimeMs);
  }
  return newest;
};

async function readFinishedMeta(file: string): Promise<{ finished: boolean; finishedAt?: string }> {
  const read = await readText(file);
  if (!read) return { finished: false };
  try {
    const parsed = JSON.parse(read.text);
    if (typeof parsed?.finishedAt === 'string' && !Number.isNaN(Date.parse(parsed.finishedAt))) {
      return { finished: true, finishedAt: parsed.finishedAt };
    }
  } catch { /* fall back to file mtime */ }
  return { finished: true, finishedAt: new Date(read.mtimeMs).toISOString() };
}

async function findEditorRuns(root: string, articleDir: string, author: string, depth = 0): Promise<EditorRun[]> {
  const runs: EditorRun[] = [];
  const listing = await readText(path.join(articleDir, 'editor-targets.json'));
  if (listing) {
    let parsed;
    try {
      parsed = targetsFileSchema.safeParse(JSON.parse(listing.text));
    } catch {
      parsed = null;
    }
    if (parsed?.success) {
      const relPath = path.relative(root, articleDir).split(path.sep).join('/');
      const targets = [];
      for (const t of parsed.data.targets) {
        const editedMs = await editorWrittenMs(path.join(articleDir, '05_final', 'editor', t.id));
        const fin = await readFinishedMeta(path.join(articleDir, '05_final', 'editor', t.id, 'finished.json'));
        targets.push({
          id: t.id,
          title: t.title,
          medium: t.medium ?? null,
          finished: fin.finished,
          ...(fin.finishedAt ? { finishedAt: fin.finishedAt } : {}),
          ...(t.optional === true ? { optional: true } : {}),
          placeholders: findPlaceholders(await targetText(articleDir, t.id, t.source), author),
          ...(t.agentRevision === true ? { agentRevision: true, verified: t.verified === true, ...(typeof t.version === 'string' ? { version: t.version } : {}) } : {}),
          ...(editedMs !== null ? { editedAt: new Date(editedMs).toISOString() } : {}),
        });
      }
      const createdBy = parseCreatedBy(parsed.data.createdBy);
      runs.push({
        key: encodeRunKey(relPath),
        relPath,
        ...(parsed.data.selection ? { selection: parsed.data.selection } : {}),
        ...(createdBy ? { createdBy } : {}),
        listedAt: new Date(listing.mtimeMs).toISOString(),
        targets,
      });
    }
    return runs;
  }
  if (depth >= MAX_EDITOR_DEPTH) return runs;
  let entries;
  try {
    entries = await fs.readdir(articleDir, { withFileTypes: true });
  } catch {
    return runs;
  }
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (entry.isDirectory() && !entry.name.startsWith('.') && !SKIP.has(entry.name)) runs.push(...(await findEditorRuns(root, path.join(articleDir, entry.name), author, depth + 1)));
  }
  return runs;
}

/** Every editor run under the root, with its key. The HTTP layer opens a run only if it is in this list. */
export async function listEditorRuns(root: string): Promise<(EditorRun & { dir: string })[]> {
  const realRoot = await fs.realpath(root);
  const { author } = loadSettings();
  const out: (EditorRun & { dir: string })[] = [];
  for (const entry of await fs.readdir(realRoot, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
    for (const run of await findEditorRuns(realRoot, path.join(realRoot, entry.name), author)) out.push({ ...run, dir: path.join(realRoot, run.relPath) });
  }
  return out;
}

/**
 * The run listEditorRuns would list at relPath, found without walking the tree; null when that scan would not list it.
 * The folder's real path must be exactly root/relPath, so a link, `..`, or another spelling of a name is not a run.
 */
export async function findEditorRun(root: string, relPath: string): Promise<{ relPath: string; dir: string } | null> {
  const parts = relPath.split('/');
  if (parts.length > MAX_EDITOR_DEPTH + 1) return null;
  if (parts.some((part, i) => !part || part.startsWith('.') || part.includes('\0') || part.includes(path.sep) || (i > 0 && SKIP.has(part)))) return null;
  const realRoot = await fs.realpath(root).catch(() => null);
  if (!realRoot) return null;
  const dir = path.join(realRoot, ...parts);
  if ((await fs.realpath(dir).catch(() => null)) !== dir || !(await fs.stat(dir).catch(() => null))?.isDirectory()) return null;
  // The scan stops at the first folder that holds a listing, so a run inside another run is never listed.
  for (let i = 1; i < parts.length; i++) if (await readText(path.join(realRoot, ...parts.slice(0, i), 'editor-targets.json'))) return null;
  const listing = await readText(path.join(dir, 'editor-targets.json'));
  if (!listing) return null;
  try {
    return targetsFileSchema.safeParse(JSON.parse(listing.text)).success ? { relPath, dir } : null;
  } catch {
    return null;
  }
}

/** What is known about one article before PRs and notes are looked up. */
type Material = {
  slug: string;
  dir: string;
  source: 'folder' | 'manual';
  title: string | null;
  medium: string | null;
  /** The `medium` in article.yaml. Ranks below a hand-registered or editor-targets medium, above a report's 媒体 line. */
  articleMedium: string | null;
  files: string[]; // absolute paths
  editorRuns: EditorRun[];
  override: Override | null;
  overrideUpdatedAt: string | null;
  archivedUpdatedAt: string | null;
  /** The record of repo, branch and PR numbers (article.yaml, or the same fields in drafts.index.yaml). */
  record: ArticleRecord;
  dueFromIndex: string | null;
  archivedExplicit: boolean | null;
  warnings: string[];
};

type Evidence = { reports: ReportFact[]; prTexts: string[]; mentions: string[]; medium: string | null; briefDue: string | null };

async function readEvidence(files: string[], taskIdPatterns: RegExp[]): Promise<Evidence> {
  const ev: Evidence = { reports: [], prTexts: [], mentions: [], medium: null, briefDue: null };
  for (const file of files) {
    const name = path.basename(file);
    if (!/\.md$/i.test(name)) continue;
    const isReview = isReviewReport(name);
    const isBrief = /brief/i.test(name);
    const read = await readText(file);
    if (!read) continue;
    ev.mentions.push(...mentionedIds(read.text, taskIdPatterns));
    if (isReview) {
      ev.reports.push({ file: name, status: reportStatus(read.text), mtimeMs: read.mtimeMs, questionIds: reportQuestionIds(read.text) });
      ev.medium ??= /^媒体[:：][ \t]*([^（(\s\n]+)/m.exec(read.text)?.[1] ?? null;
    }
    if (isReportLike(name)) ev.prTexts.push(read.text);
    if (isBrief) ev.briefDue ??= /^(?:due|期限)[:：][ \t]*(\d{4}-\d{2}-\d{2})/m.exec(read.text)?.[1] ?? null;
  }
  return ev;
}

async function folderMaterial(root: string, slug: string, author: string): Promise<Material> {
  const dir = path.join(root, slug);
  const warnings: string[] = [];
  const names = (await fs.readdir(dir)).filter((n) => /\.md$/i.test(n)).sort().slice(0, MAX_MD_PER_ARTICLE);
  let override: Override | null = null;
  const overrideFile = await readText(path.join(dir, 'status.override.json'));
  if (overrideFile) {
    try {
      override = overrideSchema.parse(JSON.parse(overrideFile.text));
    } catch (e) {
      warnings.push(`status.override.json を読めなかった（無視）: ${summarizeError(e)}`);
    }
  }
  const article = await readArticleYaml(path.join(dir, 'article.yaml'));
  let record: ArticleRecord = article?.record ?? { repo: null, branch: null, prs: [] };
  warnings.push(...(article?.problems ?? []));
  if (override?.pr) {
    const fromOverride = resolveRecord({ repo: record.repo ?? undefined, branch: record.branch ?? undefined, pr: [override.pr] }).record;
    record = { ...record, prs: [...record.prs, ...fromOverride.prs] };
  }
  const overrideMtimeIso = overrideFile ? new Date(overrideFile.mtimeMs).toISOString() : null;
  let meta: { stage?: string | null; stageSetAt?: string | null; archivedAt?: string | null; overrideMtimeMs?: number } | null = null;
  const metaFile = await readText(path.join(dir, 'status.meta.json'));
  if (metaFile) {
    try {
      const parsed = JSON.parse(metaFile.text);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) meta = parsed;
    } catch { /* ignore invalid sidecar metadata */ }
  }
  const overrideStageVal = override?.stage ?? null;
  const metaValid = Boolean(
    overrideFile
    && meta
    && typeof meta.overrideMtimeMs === 'number'
    && overrideFile.mtimeMs <= meta.overrideMtimeMs + 50
    && (meta.stage ?? null) === overrideStageVal,
  );
  const overrideUpdatedAt = metaValid
    ? (typeof meta?.stageSetAt === 'string' ? meta.stageSetAt : overrideMtimeIso)
    : overrideMtimeIso;
  const archivedUpdatedAt = metaValid
    ? (typeof meta?.archivedAt === 'string' ? meta.archivedAt : null)
    : (override?.archived === true ? overrideMtimeIso : null);
  const archivedExplicit = typeof override?.archived === 'boolean' ? override.archived : null;
  return { slug, dir, source: 'folder', title: null, medium: null, articleMedium: article?.medium ?? null, files: names.map((n) => path.join(dir, n)), editorRuns: await findEditorRuns(root, dir, author), override, overrideUpdatedAt, archivedUpdatedAt, record, dueFromIndex: null, archivedExplicit, warnings };
}

async function manualMaterial(entry: IndexEntry): Promise<Material> {
  const warnings: string[] = [];
  const files: string[] = [];
  for (const name of entry.files) {
    const file = path.join(entry.dirAbs, name);
    if (await exists(file)) files.push(file);
    else warnings.push(`drafts.index.yaml に登録されたファイルが見つからない: ${name}`);
  }
  const { record, problems } = resolveRecord({ repo: entry.repo, branch: entry.branch, pr: entry.pr });
  warnings.push(...problems);
  const archivedExplicit = typeof entry.archived === 'boolean' ? entry.archived : null;
  return { slug: entry.slug, dir: entry.dirAbs, source: 'manual', title: entry.title, medium: entry.medium ?? null, articleMedium: null, files, editorRuns: [], override: null, overrideUpdatedAt: null, archivedUpdatedAt: null, record, dueFromIndex: entry.due ?? null, archivedExplicit, warnings };
}

export type ScanOptions = {
  /** One GraphQL call for every PR the articles need (state, head SHA, CI, pr_gate comment, review threads). null: do not ask GitHub (PRs show as state unknown). */
  github?: GithubClient | null;
  /** Repositories to search for branch names in, in addition to those the articles name. */
  prRepos?: string[];
  /** TaskNotes folder (due dates by KRE key or kanban id). null/undefined: none. */
  taskNotesDir?: string | null;
  /** drafts.index.yaml. undefined: <root>/drafts.index.yaml when it exists. null: none. */
  indexFile?: string | null;
  /** Reviews an agent recorded in the sidecar store (state.review_results), by article slug. Each counts as one more copy-review report. */
  reviewResults?: ReadonlyMap<string, readonly ReviewResultSummary[]>;
  /** Override hygiene settings (defaults to loadSettings().hygiene). */
  hygiene?: HygieneSettings;
  now?: Date;
};

/** One row of state.review_results, its JSON columns parsed. */
export type ReviewResultSummary = {
  review_result_id: string;
  status: 'ok' | 'needs_input' | 'blocked';
  created_at: string;
  findings: { id: string; category: 'auto' | 'decision' | 'needs_input'; message: string; decision_ref?: string; patch?: { expected_before: string; replacement: string } }[];
  questions: { id: string }[];
};

/** A recorded review as the stage reads a report: its status, when it was made and the questions it leaves open. */
export const reviewResultFacts = (results: readonly ReviewResultSummary[] = []): ReportFact[] =>
  results.map((r) => ({ file: `review_results/${r.review_result_id}`, status: r.status, mtimeMs: Date.parse(r.created_at) || 0, questionIds: r.questions.map((q) => q.id) }));

export async function scanDrafts(rootInput: string, options: ScanOptions = {}): Promise<ScanResult> {
  const settings = loadSettings();
  const { github = null, prRepos = [], taskNotesDir = null, now = new Date(), hygiene = settings.hygiene } = options;
  const { stageLabels: labels, author, taskIdPatterns } = settings;
  const root = await fs.realpath(rootInput);
  const scanWarnings: string[] = [];
  const entries = await fs.readdir(root, { withFileTypes: true });
  const slugs = entries.filter((e) => e.isDirectory() && !e.name.startsWith('.')).map((e) => e.name).sort();
  const skippedFiles = entries.filter((e) => !e.isDirectory() && !e.name.startsWith('.')).map((e) => e.name).sort();

  const materials: Material[] = await Promise.all(slugs.map((slug) => folderMaterial(root, slug, author)));

  const indexFile = options.indexFile === undefined ? path.join(root, INDEX_FILE_NAME) : options.indexFile;
  if (indexFile && (options.indexFile !== undefined || (await exists(indexFile)))) {
    try {
      for (const entry of await loadDraftsIndex(indexFile)) {
        if (slugs.includes(entry.slug)) scanWarnings.push(`${path.basename(indexFile)} の ${entry.slug} は同名のフォルダがあるため無視した`);
        else materials.push(await manualMaterial(entry));
      }
    } catch (e) {
      scanWarnings.push(`${path.basename(indexFile)} を読めなかった（手で登録した記事は出ない）: ${summarizeError(e)}`);
    }
  }

  let notes: TaskNote[] = [];
  if (taskNotesDir) {
    try {
      notes = await loadTaskNotes(taskNotesDir);
    } catch (e) {
      scanWarnings.push(`TaskNotes を読めなかった（期限は出ない）: ${summarizeError(e)}`);
    }
  }

  const evidence = await Promise.all(materials.map((m) => readEvidence(m.files, taskIdPatterns)));
  for (const [i, m] of materials.entries()) evidence[i].reports.push(...reviewResultFacts(options.reviewResults?.get(m.slug)));
  // Which PRs each article is about. A record wins; without one the reports are mined (a guess).
  const refs: { ref: PrRef; via: 'record' | 'report' }[][] = materials.map((m, i) =>
    hasRecord(m.record) ? m.record.prs.map((ref) => ({ ref, via: 'record' as const })) : prCandidates(evidence[i].prTexts).map((ref) => ({ ref, via: 'report' as const })));

  // One request for every repository and every PR number wanted.
  const request: PrRequest = {};
  for (const r of prRepos) request[r] ??= [];
  for (const m of materials) if (m.record.repo) request[m.record.repo] ??= [];
  for (const list of refs) for (const { ref } of list) (request[ref.repo] ??= []).push(ref.number);
  let found: GithubResult = {};
  let githubError: string | null = null;
  // A client that does not wait for GitHub says so while its first answer is on the way: the PRs wait, nothing failed.
  let githubPending = false;
  if (github && Object.keys(request).length > 0) {
    try {
      found = await github(request);
    } catch (e) {
      githubError = String((e as Error).message).slice(0, 140);
      githubPending = (e as { code?: unknown }).code === 'github-pending';
      if (!githubPending) scanWarnings.push(`GitHub から PR の情報を取れなかった（PR は状態不明として出す）: ${githubError}`);
    }
  } else if (!github) githubError = 'GitHub を使わない設定';
  const githubStatus: ScanResult['github'] = !github ? 'off' : githubPending ? 'pending' : githubError ? 'failed' : 'ok';

  const drafts: Draft[] = [];
  for (const [i, m] of materials.entries()) {
    const ev = evidence[i];
    const warnings = [...m.warnings];
    const prs: PrInfo[] = [];
    for (const { ref, via } of refs[i]) {
      const hit = (found[ref.repo] ?? []).find((p) => p.number === ref.number);
      prs.push(hit ? { ...hit, via } : { ...unknownPr(ref, githubError ?? 'GitHub に見つからない'), via });
    }
    if (!githubPending) for (const p of prs) if (p.state === 'unknown' && p.error) warnings.push(`PR #${p.number}: ${p.error}`);
    // The recorded branch is matched exactly; without any record the folder name is looked for in branch names (a guess).
    const searchRepos = m.record.repo ? [m.record.repo] : hasRecord(m.record) ? [] : Object.keys(found);
    for (const repo of searchRepos) {
      for (const hit of matchPrsByBranch(m.slug, found[repo] ?? [], m.record.branch)) if (!prs.some((p) => p.url === hit.url)) prs.push(hit);
    }
    const guessed = prs.filter((p) => p.via !== 'record');
    if (guessed.length > 0 && !hasRecord(m.record)) warnings.push(`PR ${guessed.map((p) => `#${p.number}`).join('・')} は記録（article.yaml）がなく、${guessed.some((p) => p.via === 'branch') ? '報告の記載かブランチ名' : '報告の記載'}から推測した`);

    const hasRepo = m.record.repo != null;
    const defaultSelection: 'any' | 'all' = !hasRepo && prs.length === 0 ? 'any' : 'all';
    const activeRuns = activeEditorRuns(m.editorRuns, defaultSelection);
    const placeholders = activeRuns.flatMap((r) => r.targets.flatMap((t) => t.placeholders));
    const result = deriveStage({ reports: ev.reports, editorRuns: activeRuns, prs, hasRepo, override: m.override, placeholders, labels });

    let due: string | null = null;
    let dueFrom: string | null = null;
    const fromNotes = dueFromNotes(ev.mentions, notes);
    if (m.override?.due !== undefined) {
      due = m.override.due;
      dueFrom = due ? 'status.override.json' : null;
    } else if (m.dueFromIndex) {
      due = m.dueFromIndex;
      dueFrom = INDEX_FILE_NAME;
    } else if (fromNotes) {
      due = fromNotes.due;
      dueFrom = fromNotes.from;
    } else if (ev.briefDue) {
      due = ev.briefDue;
      dueFrom = 'brief';
    }

    const first = activeRuns[0]?.targets[0];
    const allTargets = m.editorRuns.flatMap((r) => r.targets);
    const targetMs = allTargets.flatMap((t) => [Date.parse(t.editedAt ?? '') || 0, Date.parse(t.finishedAt ?? '') || 0]);
    const listedMs = m.editorRuns.map((r) => Date.parse(r.listedAt ?? '') || 0);
    const updatedMs = Math.max(0, (await newestMs(m.files)) ?? 0, ...targetMs, ...listedMs);
    const lastActivityAt = updatedMs > 0 ? new Date(updatedMs).toISOString() : null;
    const edited = activeRuns.some((r) => !isRunFinished(r, defaultSelection) && r.targets.some((t) => !t.finished && t.editedAt !== undefined));
    const lifecycleInput = {
      stage: result.stage,
      overrideStage: m.override?.stage ?? null,
      overrideUpdatedAt: m.overrideUpdatedAt,
      archivedUpdatedAt: m.archivedUpdatedAt,
      overridden: m.override?.stage !== undefined || m.override?.waiting_on !== undefined,
      prs,
      editorRuns: m.editorRuns,
      hasRepo,
    };
    const lifecycle = lifecycleOf(lifecycleInput);
    const prUnchecked = isPrUnchecked(lifecycleInput);
    const arch = effectiveArchiveState(
      {
        ...lifecycleInput,
        lifecycle,
        archivedExplicit: m.archivedExplicit,
        prUnchecked,
        due,
        edited,
        lastActivityAt,
      },
      hygiene,
      now,
    );
    const hasNewVersion = hasNewVersionSinceArchive({
      ...lifecycleInput,
      archivedExplicit: m.archivedExplicit,
      archivedBy: arch.archivedBy,
    });
    drafts.push(draftSchema.parse({
      slug: m.slug,
      title: m.title ?? first?.title ?? m.slug,
      medium: m.medium ?? first?.medium ?? m.articleMedium ?? ev.medium,
      path: m.dir,
      stage: result.stage,
      stageLabel: labels[result.stage],
      lifecycle,
      waitingOn: result.waitingOn,
      openDecisions: result.openDecisions,
      placeholders,
      due,
      dueFrom,
      source: m.source,
      ...(hasRepo ? { hasRepo: true } : {}),
      prs,
      editorRuns: m.editorRuns,
      overridden: m.override?.stage !== undefined || m.override?.waiting_on !== undefined,
      ...(m.override?.stage ? { overrideStage: m.override.stage } : {}),
      ...(m.overrideUpdatedAt ? { overrideUpdatedAt: m.overrideUpdatedAt } : {}),
      ...(m.archivedUpdatedAt ? { archivedUpdatedAt: m.archivedUpdatedAt } : {}),
      archived: arch.archived,
      ...(arch.archivedBy ? { archivedBy: arch.archivedBy } : {}),
      ...(m.archivedExplicit !== null ? { archivedExplicit: m.archivedExplicit } : {}),
      ...(arch.autoArchivedAt ? { autoArchivedAt: arch.autoArchivedAt } : {}),
      ...(prUnchecked ? { prUnchecked: true } : {}),
      ...(hasNewVersion ? { hasNewVersion: true } : {}),
      reasons: result.reasons,
      warnings: [...warnings, ...result.warnings],
      ...(lastActivityAt ? { updatedAt: lastActivityAt } : {}),
      lastActivityAt,
      edited,
    }));
  }
  return scanResultSchema.parse({ root, author, scannedAt: now.toISOString(), drafts, skippedFiles, warnings: scanWarnings, github: githubStatus, hygiene });
}
