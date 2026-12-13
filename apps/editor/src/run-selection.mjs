// Pure run & target selection helpers shared by Dashboard, Ledger, Editor, and finish-summary.
// Matches packages/core/src/stage.ts so the UI and scanner agree on the active versioned run and completion state.

/** Parses a versioned run folder name (`v10`, `editor-run-v10`, `editor-run-spleen-v2`) into its group key and numeric version. */
export function parseRunVersion(relPath) {
  if (typeof relPath !== 'string' || !relPath) return null;
  const slash = relPath.lastIndexOf('/');
  const parent = slash < 0 ? '' : relPath.slice(0, slash);
  const base = slash < 0 ? relPath : relPath.slice(slash + 1);
  const bare = /^v(\d+)$/.exec(base);
  if (bare) return { group: `${parent}/`, version: Number(bare[1]) };
  const suffixed = /^(.+)-v(\d+)$/.exec(base);
  if (suffixed) return { group: parent ? `${parent}/${suffixed[1]}` : suffixed[1], version: Number(suffixed[2]) };
  return null;
}

const parseIsoMs = iso => {
  if (typeof iso !== 'string' || !iso) return null;
  const ms = Date.parse(iso);
  return Number.isNaN(ms) ? null : ms;
};

const isUntouchedRun = run => {
  const targets = run?.targets;
  return Array.isArray(targets) && targets.length > 0 && targets.every(t => !t.finished && !t.editedAt);
};

const latestFinishedAtMs = run => {
  let latest = null;
  for (const t of run?.targets ?? []) {
    if (!t.finished) continue;
    const ms = parseIsoMs(t.finishedAt);
    if (ms !== null && (latest === null || ms > latest)) latest = ms;
  }
  return latest;
};

/** Keeps only the effective latest run per versioned sequence; preserves distinct non-versioned runs. */
export function activeEditorRuns(runs, defaultSelection = 'all') {
  const list = runs ?? [];
  const membersByGroup = new Map();
  const parsed = list.map((r, index) => {
    const info = parseRunVersion(r?.relPath);
    if (info) {
      const group = membersByGroup.get(info.group);
      if (group) group.push({ version: info.version, index });
      else membersByGroup.set(info.group, [{ version: info.version, index }]);
    }
    return info;
  });
  if (membersByGroup.size === 0) return [...list];

  const winnerByGroup = new Map();
  for (const [group, members] of membersByGroup) {
    let best = members[0];
    for (const m of members) {
      if (m.version >= best.version) best = m;
    }
    let chosenIndex = best.index;
    const bestRun = list[best.index];
    const bestListedMs = isUntouchedRun(bestRun) ? parseIsoMs(bestRun?.listedAt) : null;
    if (bestListedMs !== null) {
      let bestConfirmed = null;
      for (const m of members) {
        if (m.index === best.index) continue;
        const cand = list[m.index];
        if (!isRunFinished(cand, defaultSelection)) continue;
        const finMs = latestFinishedAtMs(cand);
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

  return list.filter((r, index) => {
    const info = parsed[index];
    if (info) return winnerByGroup.get(info.group) === index;
    return typeof r?.relPath !== 'string' || !winnerByGroup.has(r.relPath);
  });
}

/** Whether a single run satisfies its completion rule (`selection`, per-target `optional`, and `defaultSelection`). */
export function isRunFinished(run, defaultSelection = 'all') {
  const targets = run?.targets ?? [];
  if (targets.length === 0) return false;
  if (run.selection === 'any') return targets.some(t => Boolean(t.finished));
  const required = targets.filter(t => !t.optional);
  const mode = run.selection ?? defaultSelection;
  if (mode === 'any') {
    return (required.length > 0 ? required : targets).some(t => Boolean(t.finished));
  }
  return required.length > 0 ? required.every(t => Boolean(t.finished)) : targets.some(t => Boolean(t.finished));
}

/** Mirrors packages/core/src/stage.ts: repo-backed or PR-linked drafts default to 'all', others to 'any'. */
export const defaultSelectionOf = draft => (draft?.hasRepo || draft?.prs?.length ? 'all' : 'any');

/** The active run to open when clicking a draft row: first unfinished active run, else first active run. */
export function openRunOf(draft) {
  const mode = defaultSelectionOf(draft);
  const active = activeEditorRuns(draft?.editorRuns, mode);
  return active.find(r => !isRunFinished(r, mode)) ?? active[0];
}

/** Multi-target progress across the draft's active run(s), or null when there are 0 or 1 targets. */
export function targetProgressOf(draft) {
  const active = activeEditorRuns(draft?.editorRuns, defaultSelectionOf(draft));
  const targets = active.flatMap(r => r.targets ?? []);
  if (targets.length <= 1) return null;
  return { done: targets.filter(t => Boolean(t.finished)).length, total: targets.length };
}

/** The initial target to open when entering a run without an explicit choice: first unfinished target, else items[0]. */
export function pickInitialTarget(targets) {
  const list = targets ?? [];
  return list.find(t => !t.finished) ?? list[0] ?? null;
}

/** Extracts the article folder slug from a keyed editor base path (`/r/<base64url>`), or null in standalone `--run` mode. */
export function slugFromApiBase(apiBase) {
  const m = /^\/r\/([A-Za-z0-9_-]+)$/.exec(String(apiBase ?? '').replace(/\/$/, ''));
  if (!m) return null;
  try {
    const base64 = m[1].replace(/-/g, '+').replace(/_/g, '/');
    const padded = base64 + '='.repeat((4 - (base64.length % 4)) % 4);
    const bin = atob(padded);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    const relPath = new TextDecoder().decode(bytes);
    const slug = relPath.split('/')[0];
    return slug || null;
  } catch {
    return null;
  }
}
