// The three reads shared by the CLI (bragi) and the MCP server. Read-only.
import { lstat, stat } from 'node:fs/promises';
import path from 'node:path';
import { loadLedger } from './ledger.ts';
import { examplesDirFor, loadExamples } from './examples.ts';
import { defaultDraftsRoot, defaultLedgerDir, defaultTaskNotesDir, loadSettings, today } from './config.ts';
import type { MediumAliases } from './medium.ts';
import { registerSchema } from './register.ts';
import { renderContext } from './context.ts';
import { scanDrafts, type ReviewResultSummary } from './scan.ts';
import { listReportFiles, readReports } from './reports.ts';
import { buildCandidates, renderCandidates } from './candidates.ts';
import { countRecurrence, renderRecurrence, reviewResultReports } from './recurrence.ts';
import { proposalsDirFor, proposeDecision, type ProposalInput } from './proposals.ts';
import type { GithubClient } from './github.ts';
import type { HygieneSettings } from './lifecycle.ts';
import type { Draft } from './schema.ts';
import { renderListLines } from './list.ts';

export type ServiceOptions = {
  draftsRoot?: string;
  ledgerDir?: string;
  /** Where proposals live. Default: the folder next to the ledger folder (so a test ledger in a temp dir can never reach the real Vault). */
  proposalsDir?: string;
  taskNotesDir?: string | null;
  draftsIndex?: string | null;
  prRepos?: string[];
  /** null: do not ask GitHub (PRs show as state unknown). */
  github?: GithubClient | null;
  /**
   * A plain folder's files that have no run yet (never opened in the editor), read from the workspace index. Read-only:
   * nothing is written under the drafts folder; a file opened later shows from its run instead.
   */
  unopened?: () => Promise<UnopenedDoc[]>;
  /** Reviews recorded in the sidecar store, by article slug: they count in the stage and in recurrence like reports. */
  reviewResults?: ReadonlyMap<string, readonly ReviewResultSummary[]>;
  mediumAliases?: MediumAliases;
  /** Override hygiene settings (defaults to loadSettings().hygiene). */
  hygiene?: HygieneSettings;
  /** Override current time for deterministic tests. */
  now?: Date;
};

export type UnopenedDoc = { slug: string; title: string; folder: string; placeholders: string[]; updatedMs: number };

/** The row a never-opened file stands as: the author's turn, writing, nothing decided yet. */
const unopenedDraft = (u: UnopenedDoc, draftsRoot: string): Draft => {
  const lastActivityAt = u.updatedMs > 0 ? new Date(u.updatedMs).toISOString() : null;
  return {
    slug: u.slug, title: u.title, medium: 'article', path: path.join(draftsRoot, u.slug), stage: 'writing', stageLabel: '', lifecycle: 'draft', waitingOn: 'author',
    openDecisions: u.placeholders.length, placeholders: u.placeholders, due: null, dueFrom: null, source: 'folder', prs: [], editorRuns: [],
    overridden: false, archived: false, untouched: true, reasons: [], warnings: [], folder: u.folder,
    ...(lastActivityAt ? { updatedAt: lastActivityAt } : {}), lastActivityAt,
  };
};

const scan = async (o: ServiceOptions) => {
  const s = await scanDrafts(o.draftsRoot ?? defaultDraftsRoot(), { github: o.github ?? null, prRepos: o.prRepos ?? [], taskNotesDir: o.taskNotesDir === undefined ? defaultTaskNotesDir() : o.taskNotesDir, indexFile: o.draftsIndex, reviewResults: o.reviewResults, hygiene: o.hygiene, now: o.now });
  if (!o.unopened) return s;
  // A run, once made, speaks for its file; the index adds only the files nobody has opened yet.
  const seen = new Set(s.drafts.map((d) => d.slug));
  const more = (await o.unopened()).filter((u) => !seen.has(u.slug)).sort((a, b) => (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0));
  return more.length ? { ...s, drafts: [...s.drafts, ...more.map((u) => unopenedDraft(u, s.root))] } : s;
};

export async function listDrafts(o: ServiceOptions = {}) {
  const s = await scan(o);
  return {
    root: s.root,
    scannedAt: s.scannedAt,
    warnings: s.warnings,
    drafts: s.drafts.map((d) => ({
      slug: d.slug,
      title: d.title,
      medium: d.medium,
      stage: d.stage,
      stageLabel: d.stageLabel,
      lifecycle: d.lifecycle,
      waitingOn: d.waitingOn,
      openDecisions: d.openDecisions,
      due: d.due,
      archived: d.archived,
      ...(d.archivedBy ? { archivedBy: d.archivedBy } : {}),
      ...(d.prUnchecked ? { prUnchecked: true } : {}),
      lastActivityAt: d.lastActivityAt ?? d.updatedAt ?? null,
      prs: d.prs.map((p) => ({
        number: p.number,
        state: p.state,
        url: p.url,
        ...(p.via ? { via: p.via } : {}),
        ...(p.mergedAt ? { mergedAt: p.mergedAt } : {}),
      })),
    })),
  };
}

/** The lines `bragi list` prints (tab-separated), plus notes for stderr. Read-only. */
export async function listDraftLines(o: ServiceOptions & { includeArchived?: boolean } = {}) {
  return renderListLines(await scan(o), { includeArchived: o.includeArchived });
}

export class UnknownDraft extends Error {
  constructor(slug: string, known: string[]) { super(`unknown draft "${slug}". Known: ${known.join(', ') || '(none)'}`); }
}

async function find(o: ServiceOptions, slug: string): Promise<Draft> {
  const s = await scan(o);
  const hit = s.drafts.find((d) => d.slug === slug);
  if (!hit) throw new UnknownDraft(slug, s.drafts.map((d) => d.slug));
  return hit;
}

export const getDraft = (o: ServiceOptions, slug: string) => find(o, slug);

export type GetContextOptions = {
  register?: string;
  /** Optional medium/channel name used when slug is omitted or does not match an existing draft yet. */
  medium?: string | null;
  /** When true, an omitted or unknown slug returns global + medium rules instead of throwing UnknownDraft. */
  allowUnknownDraft?: boolean;
};

export async function getContext(o: ServiceOptions, slug?: string | null, extra?: GetContextOptions): Promise<string> {
  return (await getContextWithMedium(o, slug, extra)).text;
}

function isInsideRoot(target: string, root: string): boolean {
  const rel = path.relative(path.resolve(root), path.resolve(target));
  return Boolean(rel && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

async function isDraftsDirMissingInValidParent(draftsRoot: string | null, vaultRoot?: string | null): Promise<boolean> {
  if (!draftsRoot) return false;
  const missingSelf = await lstat(draftsRoot).then(() => false, (err: NodeJS.ErrnoException) => err?.code === 'ENOENT');
  if (!missingSelf) return false;
  if (vaultRoot && isInsideRoot(draftsRoot, vaultRoot)) {
    return stat(vaultRoot).then((info) => info.isDirectory(), () => false);
  }
  return stat(path.dirname(draftsRoot)).then((info) => info.isDirectory(), () => false);
}

/** The context Markdown plus the medium it was built for (null: unknown), so a caller can warn without parsing the text. */
export async function getContextWithMedium(
  o: ServiceOptions,
  slug?: string | null,
  extra: GetContextOptions = {},
): Promise<{ text: string; medium: string | null }> {
  const cleanSlug = typeof slug === 'string' && slug.trim() ? slug.trim() : null;
  if (cleanSlug === null && !extra.allowUnknownDraft) {
    throw new UnknownDraft('', []);
  }
  const register = registerSchema.optional().parse(extra.register);
  const requestedMedium = typeof extra.medium === 'string' && extra.medium.trim() ? extra.medium.trim() : null;

  let configuredVault: string | null = null;
  let mediumAliases = o.mediumAliases;
  try {
    const settings = loadSettings();
    configuredVault = settings.vault;
    mediumAliases ??= settings.mediumAliases;
  } catch { /* handled when reading defaultLedgerDir / draftsRoot */ }

  // If the configured vault itself is gone (moved/deleted/unmounted), surface that error rather than returning empty pre-draft rules.
  if (!o.draftsRoot) {
    if (configuredVault) {
      const info = await stat(configuredVault);
      if (!info.isDirectory()) {
        throw Object.assign(new Error(`vault is not a directory: ${configuredVault}`), { code: 'ENOTDIR' });
      }
    }
  } else if (cleanSlug === null) {
    const existsAsDir = await stat(o.draftsRoot).then((info) => info.isDirectory(), () => false);
    if (!existsAsDir && !(await isDraftsDirMissingInValidParent(o.draftsRoot, configuredVault))) {
      await stat(o.draftsRoot);
    }
  }

  let targetDraft: string | null = cleanSlug;
  let targetMedium: string | null = requestedMedium;
  let preDraft = cleanSlug === null;

  if (cleanSlug !== null) {
    try {
      const draft = await find(o, cleanSlug);
      targetDraft = draft.slug;
      targetMedium = draft.medium ?? requestedMedium;
      preDraft = false;
    } catch (e) {
      let tolerableMissing = e instanceof UnknownDraft;
      if (!tolerableMissing && (e as NodeJS.ErrnoException)?.code === 'ENOENT') {
        const resolvedDraftsRoot = o.draftsRoot ?? (() => { try { return defaultDraftsRoot(); } catch { return null; } })();
        tolerableMissing = await isDraftsDirMissingInValidParent(resolvedDraftsRoot, configuredVault);
      }
      if (!extra.allowUnknownDraft || !tolerableMissing) throw e;
      targetDraft = cleanSlug;
      targetMedium = requestedMedium;
      preDraft = true;
    }
  }

  const ledgerDir = o.ledgerDir ?? defaultLedgerDir();
  const { decisions, problems } = await loadLedger(ledgerDir);
  const { examples, warnings } = await loadExamples(examplesDirFor(ledgerDir));
  let text = renderContext(decisions, { draft: targetDraft, medium: targetMedium, mediumAliases, register, preDraft }, examples);
  if (problems.length > 0) text = `${text}\n> 読み込めなかったルールのファイル ${problems.length}件\n${problems.map((p) => `> - ${p.file}：${p.message}\n`).join('')}`;
  if (warnings.length > 0) text = `${text}\n> 読み込めなかった修正例のファイル ${warnings.length}件\n${warnings.map((p) => `> - ${p.file}：${p.message}\n`).join('')}`;
  return { medium: targetMedium, text };
}

/** Every copy-review report, parsed, with the ledger's decisions. Read-only. */
async function reportsAndLedger(o: ServiceOptions) {
  const { reports: files, unowned, warnings: w1 } = await listReportFiles(o.draftsRoot ?? defaultDraftsRoot(), o.draftsIndex);
  const { parsed, warnings: w2 } = await readReports(files);
  const { decisions, problems } = await loadLedger(o.ledgerDir ?? defaultLedgerDir());
  return { parsed, decisions, warnings: [...w1, ...w2, ...problems.map((p) => `スタイルルール ${p.file}：${p.message}`)], unowned };
}

/** The questions of one article's copy-review reports as candidate decisions. Nothing is written to the ledger. */
export async function getCandidates(o: ServiceOptions, slug: string) {
  const { parsed, decisions, warnings } = await reportsAndLedger(o);
  const mine = parsed.filter((r) => r.slug === slug);
  if (mine.length === 0) throw new UnknownDraft(slug, [...new Set(parsed.map((r) => r.slug))].sort());
  const candidates = buildCandidates(mine, decisions);
  return { slug, reports: mine.map((r) => ({ file: r.report, status: r.status, findings: r.findings.length, questions: r.questions.length })), candidates, warnings, text: renderCandidates(slug, mine, candidates) };
}

/** How many articles each active decision recurs in, across every report (or only those the article's findings fall under). */
export async function getRecurrence(o: ServiceOptions, slug?: string) {
  const { parsed, decisions, warnings, unowned } = await reportsAndLedger(o);
  const all = [...parsed, ...reviewResultReports(o.reviewResults)];
  if (slug && !all.some((r) => r.slug === slug)) throw new UnknownDraft(slug, [...new Set(all.map((r) => r.slug))].sort());
  const rows = countRecurrence(parsed, decisions, slug, o.reviewResults);
  const notes = [...warnings, ...unowned.map((n) => `フォルダのない報告は数えていない（drafts.index.yaml に登録されていない）: ${n}`)];
  const text = renderRecurrence(rows, all, slug) + (notes.length ? `\n${notes.map((n) => `> ${n}`).join('\n')}\n` : '');
  return { slug: slug ?? null, rows, articles: [...new Set(all.map((r) => r.slug))].sort(), warnings: notes, text };
}

const TODAY = () => today();

/**
 * The only write an agent has: put one PROPOSED decision in the proposals folder (never the ledger).
 * Scope defaults to draft, and a draft-scope proposal must name an article that exists. `now` is for tests.
 */
export async function proposeDecisionFor(o: ServiceOptions, input: ProposalInput, now: string = TODAY()) {
  const scope = input.scope ?? 'draft';
  if (scope === 'draft' && input.draft) await find(o, input.draft); // unknown article -> UnknownDraft, nothing written
  const ledgerDir = o.ledgerDir ?? defaultLedgerDir();
  return proposeDecision(o.proposalsDir ?? proposalsDirFor(ledgerDir), ledgerDir, { ...input, scope }, now);
}
