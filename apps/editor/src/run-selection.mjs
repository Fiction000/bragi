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

/** Keeps only the numerically latest run per versioned sequence; preserves distinct non-versioned runs. */
export function activeEditorRuns(runs) {
  const list = runs ?? [];
  const bestByGroup = new Map();
  const parsed = list.map((r, index) => {
    const info = parseRunVersion(r?.relPath);
    if (info) {
      const prev = bestByGroup.get(info.group);
      if (!prev || info.version >= prev.version) bestByGroup.set(info.group, { version: info.version, index });
    }
    return info;
  });
  if (bestByGroup.size === 0) return [...list];
  return list.filter((r, index) => {
    const info = parsed[index];
    if (info) return bestByGroup.get(info.group)?.index === index;
    return typeof r?.relPath !== 'string' || !bestByGroup.has(r.relPath);
  });
}

/** Whether a single run satisfies its completion rule (`selection` and per-target `optional`). */
export function isRunFinished(run) {
  const targets = run?.targets ?? [];
  if (targets.length === 0) return false;
  if (run.selection === 'any') return targets.some(t => Boolean(t.finished));
  const required = targets.filter(t => !t.optional);
  return required.length > 0 ? required.every(t => Boolean(t.finished)) : targets.some(t => Boolean(t.finished));
}

/** The active run to open when clicking a draft row: first unfinished active run, else first active run. */
export function openRunOf(draft) {
  const active = activeEditorRuns(draft?.editorRuns);
  return active.find(r => !isRunFinished(r)) ?? active[0];
}

/** Multi-target progress across the draft's active run(s), or null when there are 0 or 1 targets. */
export function targetProgressOf(draft) {
  const targets = activeEditorRuns(draft?.editorRuns).flatMap(r => r.targets ?? []);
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
