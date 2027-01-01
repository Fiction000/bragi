// Local, $0, revision-keyed lookahead cache for draft context (reviewSections + articleWindow).
// Pre-warmed on selection settle or when ⌘K / Ask opens; immediately invalidated on any draft revision change.
// Never triggers any external or paid API call.
import { createHash } from 'node:crypto';
import { reviewSections } from './review.mjs';

const DEFAULT_TTL_MS = 60_000;
const DEFAULT_MAX_ENTRIES = 64;
const MAX_WINDOWS_PER_ENTRY = 16;

const hashMarkdown = markdown => createHash('sha256').update(markdown).digest('hex');
const safeSliceCodePoints = (str, max = 80) =>
  Array.from(String(str ?? '').replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, '')).slice(0, max).join('');

function setBounded(map, key, value, max) {
  if (map.has(key)) map.delete(key);
  map.set(key, value);
  while (map.size > max) map.delete(map.keys().next().value);
}

/**
 * Revision + content-hash keyed in-memory context cache for `reviewSections(markdown)` and `articleWindow(markdown, focus)`.
 * Every lookup checks both `entry.revision === revision` and exact markdown content hash so even a constant
 * `'source'` revision can never serve stale sections or windows after edits or deletions.
 */
export function createContextCache({ now = () => Date.now(), ttlMs = DEFAULT_TTL_MS, maxEntries = DEFAULT_MAX_ENTRIES } = {}) {
  const entries = new Map();
  const keyOf = (runDir, targetId) => `${runDir}\0${targetId}`;

  const freshEntry = (runDir, targetId, revision, markdown) => {
    const key = keyOf(runDir, targetId);
    const entry = entries.get(key);
    if (!entry) return null;
    if (entry.revision !== revision || now() - entry.warmedAt > ttlMs) {
      entries.delete(key);
      return null;
    }
    if (markdown !== undefined && (entry.markdown !== markdown || entry.contentHash !== hashMarkdown(markdown))) {
      entries.delete(key);
      return null;
    }
    return entry;
  };

  const ensureEntry = (runDir, targetId, revision, markdown) => {
    const existing = freshEntry(runDir, targetId, revision, markdown);
    if (existing) return existing;
    const entry = { revision, contentHash: hashMarkdown(markdown), markdown, sections: null, windows: new Map(), warmedAt: now() };
    setBounded(entries, keyOf(runDir, targetId), entry, maxEntries);
    return entry;
  };

  return {
    get size() { return entries.size; },

    get(runDir, targetId, revision, markdown) {
      return freshEntry(runDir, targetId, revision, markdown);
    },

    sectionsFor(runDir, targetId, revision, markdown) {
      const entry = ensureEntry(runDir, targetId, revision, markdown);
      if (!entry.sections) entry.sections = reviewSections(markdown);
      entry.warmedAt = now();
      return entry.sections;
    },

    windowFor(runDir, targetId, revision, markdown, focus, buildWindow) {
      const entry = ensureEntry(runDir, targetId, revision, markdown);
      const focusKey = Number.isFinite(focus) ? Math.max(0, Math.floor(focus)) : 0;
      if (entry.windows.has(focusKey)) {
        entry.warmedAt = now();
        return entry.windows.get(focusKey);
      }
      const computed = buildWindow(markdown, focusKey);
      setBounded(entry.windows, focusKey, computed, MAX_WINDOWS_PER_ENTRY);
      entry.warmedAt = now();
      return computed;
    },

    async prepare({ runDir, target, currentDraft, briefFor, revision = null, focus = null, focusText = '', includeSections = true, buildWindow = null }) {
      const [draft, brief] = await Promise.all([currentDraft(runDir, target), briefFor(target)]);
      const markdown = draft.state.markdown;
      const entry = ensureEntry(runDir, target.id, draft.revision, markdown);
      if (includeSections && !entry.sections) entry.sections = reviewSections(markdown);
      if (typeof buildWindow === 'function') {
        const snippet = safeSliceCodePoints(focusText, 80);
        const resolvedFocus = typeof focus === 'number' && Number.isFinite(focus)
          ? Math.max(0, Math.floor(focus))
          : snippet
            ? Math.max(0, markdown.indexOf(snippet))
            : 0;
        if (!entry.windows.has(resolvedFocus)) {
          setBounded(entry.windows, resolvedFocus, buildWindow(markdown, resolvedFocus), MAX_WINDOWS_PER_ENTRY);
        }
      }
      entry.warmedAt = now();
      return {
        warmed: true,
        stale: Boolean(revision && revision !== draft.revision),
        revision: draft.revision,
        judgments: Number.isInteger(brief?.count) ? brief.count : 0,
        sections: entry.sections ? entry.sections.length : 0,
      };
    },

    invalidate(runDir, targetId = null) {
      if (!runDir) { entries.clear(); return; }
      if (targetId !== null && targetId !== undefined) {
        entries.delete(keyOf(runDir, targetId));
        return;
      }
      const prefix = `${runDir}\0`;
      for (const key of entries.keys()) if (key.startsWith(prefix)) entries.delete(key);
    },

    clear() {
      entries.clear();
    },
  };
}

export const defaultContextCache = createContextCache();
export const getPreparedContext = (runDir, targetId, revision, markdown) => defaultContextCache.get(runDir, targetId, revision, markdown);
export const invalidatePreparedContext = (runDir, targetId = null) => defaultContextCache.invalidate(runDir, targetId);
export const clearContextCache = () => defaultContextCache.clear();
