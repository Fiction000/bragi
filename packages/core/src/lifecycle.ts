// Pure 2-stage lifecycle and hygiene calculation shared by core (CLI, MCP, scanner) and the editor UI.
// Zero Node.js dependencies: safe to import in both Node and the browser bundle.

export type Lifecycle = 'draft' | 'done';
export type ArchivedBy = 'author' | 'auto';
export const HYGIENE_DAYS = [7, 14, 30] as const;
export type HygieneDays = (typeof HYGIENE_DAYS)[number] | null;
export type HygieneSettings = {
  autoArchiveDoneDays: HygieneDays;
  inactiveDraftDays: HygieneDays;
};
export const DEFAULT_HYGIENE: HygieneSettings = {
  autoArchiveDoneDays: null,
  inactiveDraftDays: 14,
};

export type PrLike = {
  state: 'open' | 'merged' | 'closed' | 'unknown';
  via?: 'record' | 'report' | 'branch';
  mergedAt?: string | null;
};

export type TargetLike = {
  id?: string;
  finished?: boolean;
  optional?: boolean;
  editedAt?: string;
  finishedAt?: string;
};

export type RunLike = {
  relPath: string;
  selection?: 'any' | 'all';
  listedAt?: string;
  createdBy?: 'open' | 'create' | 'submit' | 'duplicate';
  targets: readonly TargetLike[];
};

export type LifecycleInput = {
  stage?: string;
  overrideStage?: string | null;
  overrideUpdatedAt?: string | null;
  archivedUpdatedAt?: string | null;
  overridden?: boolean;
  prs?: readonly PrLike[];
  editorRuns?: readonly RunLike[];
  hasRepo?: boolean;
};

export type HygieneDraftInput = LifecycleInput & {
  lifecycle?: Lifecycle;
  archived?: boolean;
  /** Explicit author setting on disk: true = manual archive, false = opt out of auto-archive, null/undefined = follow settings. */
  archivedExplicit?: boolean | null;
  archivedBy?: ArchivedBy;
  prUnchecked?: boolean;
  due?: string | null;
  edited?: boolean;
  aiWorking?: boolean;
  untouched?: boolean;
  openDecisions?: number | null;
  lastActivityAt?: string | null;
  updatedAt?: string;
};

const DAY_MS = 86_400_000;

export function isValidHygieneDays(value: unknown): value is HygieneDays {
  return value === null || value === 7 || value === 14 || value === 30;
}

/**
 * Parses a `hygiene` object from config safely: invalid values never throw; they produce warnings
 * and fall back to DEFAULT_HYGIENE.
 */
export function parseHygieneSettings(raw: unknown): { hygiene: HygieneSettings; warnings: string[] } {
  if (raw === undefined) return { hygiene: { ...DEFAULT_HYGIENE }, warnings: [] };
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return { hygiene: { ...DEFAULT_HYGIENE }, warnings: ['invalid setting "hygiene" is ignored; using defaults'] };
  }
  const obj = raw as Record<string, unknown>;
  const warnings: string[] = [];
  let autoArchiveDoneDays: HygieneDays = DEFAULT_HYGIENE.autoArchiveDoneDays;
  let inactiveDraftDays: HygieneDays = DEFAULT_HYGIENE.inactiveDraftDays;

  if (obj.autoArchiveDoneDays !== undefined) {
    if (isValidHygieneDays(obj.autoArchiveDoneDays)) {
      autoArchiveDoneDays = obj.autoArchiveDoneDays;
    } else {
      warnings.push('invalid setting "hygiene.autoArchiveDoneDays" is ignored; using default');
    }
  }
  if (obj.inactiveDraftDays !== undefined) {
    if (isValidHygieneDays(obj.inactiveDraftDays)) {
      inactiveDraftDays = obj.inactiveDraftDays;
    } else {
      warnings.push('invalid setting "hygiene.inactiveDraftDays" is ignored; using default');
    }
  }
  for (const key of Object.keys(obj)) {
    if (key !== 'autoArchiveDoneDays' && key !== 'inactiveDraftDays') {
      warnings.push(`unknown setting ${JSON.stringify(`hygiene.${key}`)} is ignored`);
    }
  }
  return { hygiene: { autoArchiveDoneDays, inactiveDraftDays }, warnings };
}

/** Recorded PRs only; guessed PRs (`via: 'report' | 'branch'`) are ignored for lifecycle and row badges. */
export const isRecordedPr = (pr: Pick<PrLike, 'via'>): boolean => pr.via !== 'report' && pr.via !== 'branch';

export const recordedPrs = <T extends Pick<PrLike, 'via'>>(prs: readonly T[] | undefined): T[] =>
  (prs ?? []).filter(isRecordedPr);

const parseIsoMs = (iso: string | null | undefined): number | null => {
  if (!iso) return null;
  const ms = Date.parse(iso);
  return Number.isNaN(ms) ? null : ms;
};

function parseRunVersionLocal(relPath: string): { group: string; version: number } | null {
  const slash = relPath.lastIndexOf('/');
  const parent = slash < 0 ? '' : relPath.slice(0, slash);
  const base = slash < 0 ? relPath : relPath.slice(slash + 1);
  const bare = /^v(\d+)$/.exec(base);
  if (bare) return { group: `${parent}/`, version: Number(bare[1]) };
  const suffixed = /^(.+)-v(\d+)$/.exec(base);
  if (suffixed) return { group: parent ? `${parent}/${suffixed[1]}` : suffixed[1], version: Number(suffixed[2]) };
  return null;
}

function isRunFinishedLocal(
  run: { targets: readonly TargetLike[]; selection?: 'any' | 'all' },
  defaultSelection: 'any' | 'all',
): boolean {
  if (run.targets.length === 0) return false;
  if (run.selection === 'any') return run.targets.some((t) => Boolean(t.finished));
  const required = run.targets.filter((t) => !t.optional);
  const mode = run.selection ?? defaultSelection;
  if (mode === 'any') {
    return (required.length > 0 ? required : run.targets).some((t) => Boolean(t.finished));
  }
  return required.length > 0 ? required.every((t) => Boolean(t.finished)) : run.targets.some((t) => Boolean(t.finished));
}

function isUntouchedRunLocal(run: RunLike): boolean {
  return Array.isArray(run.targets) && run.targets.length > 0 && run.targets.every((t) => !t.finished && !t.editedAt);
}

function latestFinishedAtMsLocal(run: RunLike): number | null {
  let latest: number | null = null;
  for (const t of run.targets) {
    if (!t.finished) continue;
    const ms = parseIsoMs(t.finishedAt);
    if (ms !== null && (latest === null || ms > latest)) latest = ms;
  }
  return latest;
}

function activeRunsOf<T extends RunLike>(runs: readonly T[], defaultSelection: 'any' | 'all'): T[] {
  const membersByGroup = new Map<string, { version: number; index: number }[]>();
  const parsed = runs.map((r, index) => {
    const info = parseRunVersionLocal(r.relPath);
    if (info) {
      const list = membersByGroup.get(info.group);
      if (list) list.push({ version: info.version, index });
      else membersByGroup.set(info.group, [{ version: info.version, index }]);
    }
    return info;
  });
  if (membersByGroup.size === 0) return [...runs];

  const winnerByGroup = new Map<string, number>();
  for (const [group, members] of membersByGroup) {
    let best = members[0];
    for (const m of members) {
      if (m.version >= best.version) best = m;
    }
    let chosenIndex = best.index;
    const bestRun = runs[best.index];
    const bestListedMs = isUntouchedRunLocal(bestRun) ? parseIsoMs(bestRun.listedAt) : null;
    if (bestListedMs !== null) {
      let bestConfirmed: { index: number; finishedAtMs: number; version: number } | null = null;
      for (const m of members) {
        if (m.index === best.index) continue;
        const cand = runs[m.index];
        if (!isRunFinishedLocal(cand, defaultSelection)) continue;
        const finMs = latestFinishedAtMsLocal(cand);
        if (finMs !== null && finMs > bestListedMs) {
          if (!bestConfirmed || finMs > bestConfirmed.finishedAtMs || (finMs === bestConfirmed.finishedAtMs && m.version > bestConfirmed.version)) {
            bestConfirmed = { index: m.index, finishedAtMs: finMs, version: m.version };
          }
        }
      }
      if (bestConfirmed) chosenIndex = bestConfirmed.index;
    }
    winnerByGroup.set(group, chosenIndex);
  }

  return runs.filter((r, index) => {
    const info = parsed[index];
    if (info) return winnerByGroup.get(info.group) === index;
    return !winnerByGroup.has(r.relPath);
  });
}

function defaultSelectionFor(input: LifecycleInput): 'any' | 'all' {
  const rec = recordedPrs(input.prs);
  return !input.hasRepo && rec.length === 0 ? 'any' : 'all';
}

function latestUnfinishedListedMs(runs: readonly RunLike[], defaultSelection: 'any' | 'all'): number | null {
  let latest: number | null = null;
  for (const run of runs) {
    if (isRunFinishedLocal(run, defaultSelection)) continue;
    const ms = parseIsoMs(run.listedAt);
    if (ms !== null && (latest === null || ms > latest)) latest = ms;
  }
  return latest;
}

function resolvedOverrideStage(input: LifecycleInput): string | null {
  if (input.overrideStage) return input.overrideStage;
  if (input.overridden && (input.stage === 'published' || input.stage === 'confirmed')) return input.stage;
  return null;
}

/**
 * Pure 2-stage lifecycle determination (draft | done).
 * Precedence (top to bottom):
 *  1. Manual override stage is `published` or `confirmed` -> `done`
 *     (unless an unfinished active run's `listedAt` is newer than `overrideUpdatedAt` -> `draft`)
 *  2. Recorded PR (excluding guessed `report`/`branch`) is merged and no recorded PR is open -> `done`
 *     (unless an unfinished active run's `listedAt` is newer than the PR's `mergedAt` -> `draft`; stays `done` if `mergedAt` is absent)
 *  3. Latest active editor run is finished (or plain `stage === 'finished'` with no runs) -> `done`
 *  4. Otherwise -> `draft`
 */
export function lifecycleOf(input: LifecycleInput): Lifecycle {
  const defaultSel = defaultSelectionFor(input);
  const runs = input.editorRuns ?? [];
  const active = activeRunsOf(runs, defaultSel);
  const activeTargets = active.flatMap((r) => r.targets);
  const latestRunFinished = active.length > 0 && activeTargets.length > 0 && active.every((r) => isRunFinishedLocal(r, defaultSel));
  const unfinishedListedMs = latestRunFinished ? null : latestUnfinishedListedMs(active, defaultSel);

  // 1. Manual override stage (`published` or `confirmed`)
  const ovStage = resolvedOverrideStage(input);
  if (ovStage === 'published' || ovStage === 'confirmed') {
    const ovMs = parseIsoMs(input.overrideUpdatedAt);
    if (unfinishedListedMs !== null && ovMs !== null && unfinishedListedMs > ovMs) return 'draft';
    return 'done';
  }

  // 2. Recorded PR merged and no recorded PR open
  const rec = recordedPrs(input.prs);
  const known = rec.filter((p) => p.state !== 'unknown');
  const merged = known.filter((p) => p.state === 'merged');
  const open = known.filter((p) => p.state === 'open');
  if (merged.length > 0 && open.length === 0) {
    let latestMergedMs: number | null = null;
    for (const p of merged) {
      const ms = parseIsoMs(p.mergedAt);
      if (ms !== null && (latestMergedMs === null || ms > latestMergedMs)) latestMergedMs = ms;
    }
    if (unfinishedListedMs !== null && latestMergedMs !== null && unfinishedListedMs > latestMergedMs) return 'draft';
    return 'done';
  }

  // 3. Latest active run is finished
  if (latestRunFinished) return 'done';
  if (runs.length === 0 && input.stage === 'finished') return 'done';

  // 4. Otherwise
  return 'draft';
}

/**
 * True when an article has a recorded PR whose GitHub status could not be checked
 * (e.g. `--github` off or API error) and has no editor finish record or done override.
 */
export function isPrUnchecked(input: LifecycleInput): boolean {
  if (lifecycleOf(input) === 'done') return false;
  return recordedPrs(input.prs).some((p) => p.state === 'unknown');
}

/**
 * True when a manually archived article received a newer unfinished run after `status.override.json` was written.
 */
export function hasNewVersionSinceArchive(input: LifecycleInput & { archivedExplicit?: boolean | null; archivedBy?: ArchivedBy }): boolean {
  const isManual = input.archivedExplicit === true || input.archivedBy === 'author';
  if (!isManual) return false;
  const archiveIso = input.archivedUpdatedAt !== undefined ? input.archivedUpdatedAt : input.overrideUpdatedAt;
  const archiveMs = parseIsoMs(archiveIso);
  if (archiveMs === null) return false;
  const defaultSel = defaultSelectionFor(input);
  const active = activeRunsOf(input.editorRuns ?? [], defaultSel);
  const unfinishedMs = latestUnfinishedListedMs(active, defaultSel);
  return unfinishedMs !== null && unfinishedMs > archiveMs;
}

/**
 * Computes the timestamp at which an auto-archived done draft crossed the configured threshold.
 */
export function autoArchivedAtOf(lastActivityAt: string | null | undefined, days: HygieneDays): string | undefined {
  if (days === null || !lastActivityAt) return undefined;
  const ms = parseIsoMs(lastActivityAt);
  if (ms === null) return undefined;
  return new Date(ms + days * DAY_MS).toISOString();
}

/**
 * Pure non-destructive auto-archive check. Never mutates files; `now` is passed explicitly.
 * Only `lifecycle === 'done'` drafts can ever be auto-archived (`draft` is NEVER auto-archived).
 */
export function isAutoArchived(
  draft: HygieneDraftInput,
  hygiene: Pick<HygieneSettings, 'autoArchiveDoneDays'>,
  now: Date,
  options?: { today?: string },
): boolean {
  const days = hygiene.autoArchiveDoneDays;
  if (days === null) return false;

  const lifecycle = draft.lifecycle ?? lifecycleOf(draft);
  if (lifecycle !== 'done') return false;

  // Explicit manual archive is handled as archivedBy: 'author', not auto-archive.
  // Explicit false opts the draft out of auto-archive permanently until changed.
  if (draft.archivedExplicit === true || draft.archivedExplicit === false) return false;

  // Exclusions: open recorded PR, unchecked PR, upcoming due date, unfinished edits, AI working.
  if (recordedPrs(draft.prs).some((p) => p.state === 'open')) return false;
  if (draft.prUnchecked || isPrUnchecked(draft)) return false;
  if (draft.due) {
    const todayYmd = options?.today ?? now.toISOString().slice(0, 10);
    if (draft.due >= todayYmd) return false;
  }
  if (draft.edited) return false;
  if (draft.aiWorking) return false;

  const activityIso = draft.lastActivityAt ?? draft.updatedAt ?? null;
  const activityMs = parseIsoMs(activityIso);
  if (activityMs === null) return false;

  return now.getTime() - activityMs >= days * DAY_MS;
}

/**
 * Combines manual `archivedExplicit` and computed `isAutoArchived` into the effective archive state.
 */
export function effectiveArchiveState(
  draft: HygieneDraftInput,
  hygiene: Pick<HygieneSettings, 'autoArchiveDoneDays'>,
  now: Date,
  options?: { today?: string },
): { archived: boolean; archivedBy?: ArchivedBy; autoArchivedAt?: string } {
  if (draft.archivedExplicit === true) {
    return { archived: true, archivedBy: 'author' };
  }
  if (isAutoArchived(draft, hygiene, now, options)) {
    const activityIso = draft.lastActivityAt ?? draft.updatedAt ?? null;
    const autoArchivedAt = autoArchivedAtOf(activityIso, hygiene.autoArchiveDoneDays);
    return { archived: true, archivedBy: 'auto', ...(autoArchivedAt ? { autoArchivedAt } : {}) };
  }
  return { archived: false };
}

/**
 * True when an active (non-archived, non-untouched) draft has been inactive for at least `hygiene.inactiveDraftDays`.
 * Drafts with `prUnchecked` or unknown date are excluded.
 */
export function isInactiveDraft(
  draft: HygieneDraftInput,
  hygiene: Pick<HygieneSettings, 'inactiveDraftDays'>,
  now: Date,
): boolean {
  const days = hygiene.inactiveDraftDays;
  if (days === null) return false;
  if (draft.archived || draft.untouched) return false;
  const lifecycle = draft.lifecycle ?? lifecycleOf(draft);
  if (lifecycle !== 'draft') return false;
  if (draft.prUnchecked) return false;
  const activityIso = draft.lastActivityAt ?? draft.updatedAt ?? null;
  const activityMs = parseIsoMs(activityIso);
  if (activityMs === null) return false;
  return now.getTime() - activityMs >= days * DAY_MS;
}

/**
 * True when an inactive draft should be pre-selected by default in "まとめて整理" cleanup mode.
 * Excludes drafts with a due date, open decisions, unfinished edits, or active AI work.
 */
export function isDefaultCleanupCandidate(draft: Pick<HygieneDraftInput, 'due' | 'openDecisions' | 'edited' | 'aiWorking'>): boolean {
  if (draft.due) return false;
  if (draft.openDecisions != null && draft.openDecisions > 0) return false;
  if (draft.edited) return false;
  if (draft.aiWorking) return false;
  return true;
}
