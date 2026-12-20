// Pure row metadata & status formatter for the drafts list.
// Enforces 1 row = 1 calm, non-redundant status indicator:
// - Never renders both review-needed stage and warning check badges at once.
// - Never spams unknown/disconnected PR state inline; tucks details into tooltips and exposes URLs in hiddenPrLinks.
// - On drafts, writer-action states outrank ordinary open PRs; multi-PR rows rank actionable PRs first.
import { recordedPrs } from '@wle/core/lifecycle';
import { t, type MessageKey } from './i18n.ts';
import ja from './locales/ja.ts';
import { mediumLabel } from './display-names.ts';
import { folderLabel, formatShortDate, queueOf } from './drafts-view.ts';
import type { ListView } from './routes.ts';

export type RowCi = {
  state: 'success' | 'failure' | 'pending' | 'none';
  total: number;
  failing: string[];
  pending: number;
};

export type RowGate = {
  verdict: 'MERGE_OK' | 'NEEDS_AUTHOR' | 'MANUAL_CHECK' | 'BLOCKED';
  headSha: string | null;
  stale: boolean;
  at: string;
  url: string | null;
};

export type RowPr = {
  url: string;
  number: number;
  state: 'open' | 'merged' | 'closed' | 'unknown';
  error?: string;
  via?: 'record' | 'report' | 'branch';
  branch?: string;
  mergedAt?: string | null;
  ci?: RowCi | null;
  gate?: RowGate | null;
  unresolvedReviews?: number | null;
};

export type RowDraftInput = {
  slug: string;
  title: string;
  medium: string | null;
  stage: string;
  lifecycle?: 'draft' | 'done';
  openDecisions: number | null;
  placeholders: string[];
  due: string | null;
  dueFrom: string | null;
  source: 'folder' | 'manual';
  prs: RowPr[];
  overridden: boolean;
  archived: boolean;
  archivedBy?: 'author' | 'auto';
  autoArchivedAt?: string;
  prUnchecked?: boolean;
  hasNewVersion?: boolean;
  aiWorking?: boolean;
  edited?: boolean;
  reasons: string[];
  warnings: string[];
  folder?: string;
  lastActivityAt?: string | null;
  updatedAt?: string;
};

export type RowStatusInput = {
  plain: boolean;
  shownView: ListView;
  grouped: boolean;
  searching: boolean;
  rawAuthor: string;
  now: Date;
  stageText: string;
  draft: RowDraftInput;
};

export type RowPrStatus = {
  kind: 'pr';
  pr: RowPr;
  label: string;
  title?: string;
  ci?: { state: RowCi['state']; label: string; title?: string };
  gate?: { verdict: RowGate['verdict']; label: string; url: string | null; title?: string };
  unresolved?: string;
};

export type RowStatusIndicator =
  | { kind: 'ai'; label: string; testId: 'badge-ai'; title?: string }
  | { kind: 'unfinished'; label: string; testId: 'badge-unfinished-edits'; title?: string }
  | { kind: 'archived-tag'; label: string; testId: 'search-archived-tag'; title?: string }
  | { kind: 'archive-source'; label: string; testId: 'archive-source-auto' | 'archive-source-manual'; title?: string }
  | RowPrStatus
  | { kind: 'stage'; label: string; title?: string }
  | { kind: 'open'; label: string; title?: string }
  | { kind: 'warn'; label: string; title?: string }
  | { kind: 'plain-state'; variant: 'finished' | 'open' | 'editing'; label: string; title?: string };

export type RowMetaPresentation = {
  folder: string | null;
  contextParts: string[];
  contextTitle?: string;
  status: RowStatusIndicator | null;
  newVersionTag?: { label: string; testId: 'badge-new-version' };
  hiddenPrLinks: RowPr[];
  tooltipNotes: string[];
  hasInlineMeta: boolean;
};

const CI_LABEL: Record<RowCi['state'], MessageKey> = {
  success: 'dash.ci.success',
  failure: 'work.ciFailed',
  pending: 'work.ci',
  none: 'dash.ci.none',
};

const GATE_LABEL: Record<RowGate['verdict'], MessageKey> = {
  MERGE_OK: 'dash.gate.MERGE_OK',
  NEEDS_AUTHOR: 'dash.gate.NEEDS_AUTHOR',
  MANUAL_CHECK: 'dash.gate.MANUAL_CHECK',
  BLOCKED: 'dash.gate.BLOCKED',
};

const PR_STATE: Record<RowPr['state'], MessageKey> = {
  open: 'dash.pr.open',
  merged: 'dash.pr.merged',
  closed: 'dash.pr.closed',
  unknown: 'dash.pr.unknown',
};

function isPrDiagnosticWarning(warning: string, hasUnknownPr: boolean, hasGuessedPr: boolean): boolean {
  if (/^PR #\d+:/.test(warning)) return true;
  if ((hasUnknownPr || hasGuessedPr) && /^PR\s/.test(warning)) return true;
  return false;
}

function joinTooltip(parts: readonly (string | null | undefined)[]): string | undefined {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of parts) {
    const trimmed = part?.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out.length > 0 ? out.join('\n') : undefined;
}

function prPriorityRank(p: RowPr): number {
  if (p.state === 'open') {
    const ciFail = p.ci?.state === 'failure';
    const gateNeedsAction = p.gate?.verdict === 'BLOCKED' || p.gate?.verdict === 'NEEDS_AUTHOR';
    if (ciFail || gateNeedsAction) return 0;
    return 1;
  }
  if (p.state === 'merged') return 2;
  if (p.state === 'closed') return 3;
  return 4;
}

function rankKnownPrs(prs: readonly RowPr[]): RowPr[] {
  return [...prs].sort((a, b) => prPriorityRank(a) - prPriorityRank(b));
}

function summarizeKnownPr(p: RowPr, rawAuthor: string): string {
  const parts = [`PR #${p.number} ${t(PR_STATE[p.state])}`];
  if (p.state === 'open' && p.ci && p.ci.state !== 'none') parts.push(t(CI_LABEL[p.ci.state]));
  if (p.state === 'open' && p.gate) parts.push(`${t(GATE_LABEL[p.gate.verdict], { author: rawAuthor })}${p.gate.stale ? t('dash.stale') : ''}`);
  if (p.state === 'open' && p.unresolvedReviews) parts.push(t('dash.unresolved', { n: p.unresolvedReviews }));
  return parts.join(' · ');
}

function formatKnownPr(
  rankedKnown: readonly RowPr[],
  rawAuthor: string,
  extraNotes: readonly string[],
): RowPrStatus {
  const p = rankedKnown[0];
  const more = rankedKnown.length - 1;
  const label = more > 0
    ? `PR #${p.number} ${t(PR_STATE[p.state])} +${more}`
    : `PR #${p.number} ${t(PR_STATE[p.state])}`;
  const otherPrNotes = rankedKnown.slice(1).map(other => summarizeKnownPr(other, rawAuthor));
  const ci = p.state === 'open' && p.ci && p.ci.state !== 'none'
    ? {
        state: p.ci.state,
        label: t(CI_LABEL[p.ci.state]),
        title: p.ci.failing.length ? t('dash.ci.failing', { items: p.ci.failing.join(', ') }) : undefined,
      }
    : undefined;
  const gate = p.state === 'open' && p.gate
    ? {
        verdict: p.gate.verdict,
        label: `${t(GATE_LABEL[p.gate.verdict], { author: rawAuthor })}${p.gate.stale ? t('dash.stale') : ''}`,
        url: p.gate.url,
        title: p.gate.stale ? t('dash.staleTitle') : undefined,
      }
    : undefined;
  const unresolved = p.state === 'open' && p.unresolvedReviews
    ? t('dash.unresolved', { n: p.unresolvedReviews })
    : undefined;
  return {
    kind: 'pr',
    pr: p,
    label,
    title: joinTooltip([p.error, ...otherPrNotes, ...extraNotes]),
    ...(ci ? { ci } : {}),
    ...(gate ? { gate } : {}),
    ...(unresolved ? { unresolved } : {}),
  };
}

/**
 * Computes calm, deduplicated row metadata and at most one primary status indicator.
 */
export function formatRowMeta(input: RowStatusInput): RowMetaPresentation {
  const { plain, shownView, grouped, searching, rawAuthor, now, stageText, draft: d } = input;
  const lifecycle = d.lifecycle ?? (queueOf(d) === 'done' ? 'done' : 'draft');
  const isDraft = lifecycle === 'draft';
  const isDone = lifecycle === 'done';
  const activityIso = d.lastActivityAt ?? d.updatedAt ?? null;
  const recPrs = recordedPrs(d.prs);
  const knownPrs = rankKnownPrs(recPrs.filter(p => p.state !== 'unknown'));
  const unknownPrs = recPrs.filter(p => p.state === 'unknown');
  const hasGuessedPr = d.prs.some(p => p.via !== 'record');
  const hasUnknownPr = Boolean(d.prUnchecked || unknownPrs.length > 0);

  const actionableWarnings = d.warnings.filter(w => !isPrDiagnosticWarning(w, hasUnknownPr, hasGuessedPr));
  const knownPrNotes = knownPrs.map(p => summarizeKnownPr(p, rawAuthor));
  const unknownPrNotes = unknownPrs.map(p =>
    p.error ? `${t('pr.unchecked', { n: p.number })} (${p.error})` : t('pr.unchecked', { n: p.number }),
  );
  const extraFlags: string[] = [];
  const reasonsMentionManual = d.reasons.some(r => r.includes(ja['dash.manual']) || /\bmanual(ly)?\b/i.test(r));
  if (d.overridden && !reasonsMentionManual) extraFlags.push(t('dash.stageManual'));
  if (d.source === 'manual') extraFlags.push(t('dash.handAddedTitle'));

  const openDecisionsNote = !plain && d.openDecisions != null && d.openDecisions > 0
    ? t('dash.open', { n: d.openDecisions })
    : null;
  const placeholderNote = d.placeholders.length
    ? t('dash.placeholders', { items: d.placeholders.join(' / ') })
    : null;

  const tooltipBase = [
    ...d.reasons,
    ...d.warnings,
    ...knownPrNotes,
    ...unknownPrNotes,
    ...(placeholderNote ? [placeholderNote] : []),
    ...extraFlags,
  ];
  const tooltipWithDecisions = joinTooltip([
    ...(openDecisionsNote ? [openDecisionsNote] : []),
    ...tooltipBase,
  ]);
  const tooltipWithoutDecisions = joinTooltip(tooltipBase);

  const folder = d.folder ? folderLabel(d.folder) : null;
  const showMedium = !plain && !grouped && Boolean(d.medium);
  const contextParts: string[] = plain
    ? []
    : [
        showMedium && d.medium ? mediumLabel(d.medium) : '',
        d.due ? t('dash.due', { date: d.due }) : '',
      ].filter(Boolean);
  const contextTitle = joinTooltip([
    d.dueFrom ? t('dash.dueFrom', { source: d.dueFrom }) : null,
  ]);

  let status: RowStatusIndicator | null = null;
  const newVersionTag = d.archived && d.archivedBy === 'author' && d.hasNewVersion
    ? { label: t('life.newVersion'), testId: 'badge-new-version' as const }
    : undefined;

  if (searching && shownView !== 'archived' && d.archived) {
    status = { kind: 'archived-tag', label: t('search.archivedTag'), testId: 'search-archived-tag', title: tooltipWithDecisions };
  } else if (shownView === 'archived' && d.archived) {
    status = d.archivedBy === 'auto'
      ? {
          kind: 'archive-source',
          label: t('archive.auto', { date: formatShortDate(d.autoArchivedAt ?? activityIso, now) }),
          testId: 'archive-source-auto',
          title: tooltipWithDecisions,
        }
      : {
          kind: 'archive-source',
          label: t('archive.manual'),
          testId: 'archive-source-manual',
          title: tooltipWithDecisions,
        };
  } else if (plain) {
    if (d.aiWorking) {
      status = { kind: 'ai', label: t('work.ai'), testId: 'badge-ai', title: tooltipWithoutDecisions };
    } else if (isDone && d.edited) {
      status = { kind: 'unfinished', label: t('life.unfinishedEdits'), testId: 'badge-unfinished-edits', title: tooltipWithoutDecisions };
    } else if (isDone) {
      status = { kind: 'plain-state', variant: 'finished', label: t('dash.row.finished'), title: tooltipWithoutDecisions };
    } else if (d.openDecisions != null && d.openDecisions > 0) {
      status = { kind: 'plain-state', variant: 'open', label: t('dash.row.open', { n: d.openDecisions }), title: tooltipWithoutDecisions };
    } else if (d.edited) {
      status = { kind: 'plain-state', variant: 'editing', label: t('dash.row.editing'), title: tooltipWithoutDecisions };
    } else if (actionableWarnings.length > 0) {
      status = { kind: 'warn', label: t('dash.check'), title: tooltipWithoutDecisions };
    }
  } else {
    // CMS mode: 1 row = 1 calm, non-redundant status indicator.
    // On drafts, writer-action states outrank ordinary PRs so review/answer cues are never masked.
    if (d.aiWorking) {
      status = { kind: 'ai', label: t('work.ai'), testId: 'badge-ai', title: tooltipWithDecisions };
    } else if (isDone && d.edited) {
      status = { kind: 'unfinished', label: t('life.unfinishedEdits'), testId: 'badge-unfinished-edits', title: tooltipWithDecisions };
    } else if (isDraft && d.stage === 'awaiting-decision') {
      const label = d.openDecisions != null && d.openDecisions > 0
        ? t('dash.open', { n: d.openDecisions })
        : stageText;
      status = { kind: 'stage', label, title: tooltipWithoutDecisions };
    } else if (isDraft && d.openDecisions != null && d.openDecisions > 0) {
      status = { kind: 'open', label: t('dash.open', { n: d.openDecisions }), title: tooltipWithoutDecisions };
    } else if (isDraft && d.stage === 'awaiting-confirm') {
      status = { kind: 'stage', label: stageText, title: tooltipWithDecisions };
    } else if (knownPrs.length > 0) {
      const prExtraNotes = [
        ...(isDraft ? d.reasons : []),
        ...(openDecisionsNote ? [openDecisionsNote] : []),
        ...(placeholderNote ? [placeholderNote] : []),
        ...d.warnings,
        ...unknownPrNotes,
        ...extraFlags,
      ];
      status = formatKnownPr(knownPrs, rawAuthor, prExtraNotes);
    } else if (actionableWarnings.length > 0) {
      status = { kind: 'warn', label: t('dash.check'), title: tooltipWithDecisions };
    }
  }

  const inlinePrUrl = status?.kind === 'pr' ? status.pr.url : null;
  const hiddenPrLinks = recPrs.filter(p => p.url !== inlinePrUrl);
  const inlineSurfacesDecisions = Boolean(openDecisionsNote && status && 'label' in status && status.label === openDecisionsNote);
  const rowTooltip = inlineSurfacesDecisions ? tooltipWithoutDecisions : tooltipWithDecisions;
  const hasInlineMeta = Boolean(folder || contextParts.length > 0 || status || newVersionTag);
  return {
    folder,
    contextParts,
    ...(contextTitle ? { contextTitle } : {}),
    status,
    ...(newVersionTag ? { newVersionTag } : {}),
    hiddenPrLinks,
    tooltipNotes: rowTooltip ? rowTooltip.split('\n') : [],
    hasInlineMeta,
  };
}
