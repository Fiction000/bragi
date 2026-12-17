// How the drafts list narrows, orders and dates its rows. Pure, so a 500-file folder and a two-file sample read the same way.
import { t, localeTag, getLang } from './i18n.ts';
import { normalizeDraftCategory } from './draft-sections.ts';
import type { QueueCounts, QueueId } from './routes.ts';

export type SortKey = 'updated' | 'name';
/** all: every row. writing: not finalized yet. finished: finalized. The same two groups the list's headings name. */
export type StatusFilter = 'all' | 'writing' | 'finished';
export type ListQuery = { text: string; folder: string | null; sort: SortKey; status: StatusFilter };
export const EMPTY_QUERY: ListQuery = { text: '', folder: null, sort: 'updated', status: 'all' };

export type Listed = { slug: string; title: string; stage: string; lifecycle?: 'draft' | 'done'; medium?: string | null; folder?: string; updatedAt?: string; lastActivityAt?: string | null; edited?: boolean; untouched?: boolean };

export const PAGE = 40;

/** Never more rows than this in the page at once, whatever the list's length. */
export const MAX_ROWS = 30;
const GUESS_PX = 72;

export type RowWindow = { start: number; end: number; top: number; bottom: number };

/** The rows of `heights` (null: not seen yet) that meet the band [from, to), and the space above and below them. */
export function windowOf(heights: readonly (number | null)[], from: number, to: number, max = MAX_ROWS): RowWindow {
  const seen = heights.filter((h): h is number => h !== null);
  const guess = seen.length ? seen.reduce((a, b) => a + b, 0) / seen.length : GUESS_PX;
  let y = 0, start = -1, end = heights.length, top = 0;
  for (let i = 0; i < heights.length; i++) {
    const h = heights[i] ?? guess;
    if (start < 0 && y + h > from) { start = i; top = y; }
    if (start >= 0 && (y >= to || i - start >= max)) { end = i; break; }
    y += h;
  }
  if (start < 0) return { start: heights.length, end: heights.length, top: y, bottom: 0 };
  let bottom = 0;
  for (let i = end; i < heights.length; i++) bottom += heights[i] ?? guess;
  return { start, end, top, bottom };
}

export type Queued = Listed & { waitingOn?: 'agent' | 'author' | 'ci' | 'none'; archived?: boolean };
const DONE_STAGES = new Set(['published', 'confirmed', 'finished', 'pr-unknown', 'awaiting-pr', 'gate-ci', 'merge-ready']);
/** The one queue an article stands in: archived, done, or draft. */
export const queueOf = (d: Queued): QueueId => {
  if (d.archived) return 'archived';
  if (d.lifecycle === 'done') return 'done';
  if (d.lifecycle === 'draft') return 'draft';
  return DONE_STAGES.has(d.stage) ? 'done' : 'draft';
};
export function queueCounts(drafts: readonly Queued[]): QueueCounts {
  const counts: QueueCounts = { draft: 0, done: 0, archived: 0 };
  for (const d of drafts) {
    if (d.untouched && !d.archived) continue;
    counts[queueOf(d)]++;
  }
  return counts;
}

// One collator per language: making one costs more than a whole sort of a short list.
const collators = new Map<string, Intl.Collator>();
const collator = () => {
  const lang = getLang();
  let c = collators.get(lang);
  if (!c) collators.set(lang, c = new Intl.Collator(lang, { numeric: true, sensitivity: 'base' }));
  return c;
};
const updatedMs = (d: Listed) => {
  const iso = d.lastActivityAt ?? d.updatedAt;
  return iso ? Date.parse(iso) || 0 : 0;
};

/** Newest first, or by name; ties fall back to the title and then the slug, so the order never shuffles between reads. */
export function sortDrafts<T extends Listed>(drafts: readonly T[], sort: SortKey): T[] {
  const c = collator();
  const byName = (a: T, b: T) => c.compare(a.title, b.title) || (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0);
  if (sort !== 'updated') return [...drafts].sort(byName);
  const dated = drafts.map(d => ({ d, ms: updatedMs(d) }));
  return dated.sort((a, b) => b.ms - a.ms || byName(a.d, b.d)).map(x => x.d);
}

export const statusOf = (d: Listed): Exclude<StatusFilter, 'all'> => (d.lifecycle === 'done' || d.stage === 'finished' ? 'finished' : 'writing');

const fold = (s: string) => s.normalize('NFKC').toLowerCase();
// What a search looks through, folded once per row. A read of the list brings new row objects, so a changed title is never stale.
const haystacks = new WeakMap<Listed, { lang: string; text: string }>();
const haystackOf = (d: Listed) => {
  const lang = getLang();
  const cached = haystacks.get(d);
  if (cached && cached.lang === lang) return cached.text;
  // In CMS mode (`folder === undefined`), include raw medium and normalized category label so searching by project/channel works.
  const mediumPart = d.folder === undefined && d.medium ? `\n${d.medium}\n${normalizeDraftCategory(d.medium).label}` : '';
  const text = fold(`${d.title}\n${d.folder ?? ''}\n${d.slug}${mediumPart}`);
  haystacks.set(d, { lang, text });
  return text;
};

// The search is the same for every row it is matched against: fold it once.
let lastSearch = { text: '', words: [] as string[] };
const wordsOf = (text: string) => {
  if (text !== lastSearch.text) lastSearch = { text, words: fold(text).split(/\s+/).filter(Boolean) };
  return lastSearch.words;
};

/** Every word of the search must appear in the title, the folder or the slug. */
export function matches(d: Listed, q: ListQuery): boolean {
  if (q.folder !== null && (d.folder ?? '') !== q.folder) return false;
  if (q.status !== 'all' && statusOf(d) !== q.status) return false;
  const words = wordsOf(q.text);
  if (!words.length) return true;
  const hay = haystackOf(d);
  return words.every(w => hay.includes(w));
}

/** How many rows each state holds under the current search and folder: the one count behind the head, the pills and the headings. */
export function statusCounts(drafts: readonly Listed[], q: ListQuery): Record<Exclude<StatusFilter, 'all'>, number> {
  const counts = { writing: 0, finished: 0 };
  for (const d of drafts) if (matches(d, { ...q, status: 'all' })) counts[statusOf(d)]++;
  return counts;
}

/**
 * The query the list actually applies. A filter holds only while its control is on screen: no toolbar, no filters; a folder
 * that no longer holds a shown draft, or a state with no pills, falls back to all. The sort survives only with the toolbar.
 */
export function effectiveQuery(query: ListQuery, on: { toolbar: boolean; folders: readonly { folder: string }[]; pills: boolean }): ListQuery {
  if (!on.toolbar) return EMPTY_QUERY;
  const folder = query.folder !== null && on.folders.length >= 2 && on.folders.some(f => f.folder === query.folder) ? query.folder : null;
  return { ...query, folder, status: on.pills ? query.status : 'all' };
}

export const isNarrowed = (q: ListQuery) => q.text.trim() !== '' || q.folder !== null || q.status !== 'all';

/** The folders the rows sit in, with how many each holds, in name order (the top of the folder first). */
export function folderCounts(drafts: readonly Listed[]): { folder: string; n: number }[] {
  const counts = new Map<string, number>();
  for (const d of drafts) if (d.folder !== undefined) counts.set(d.folder, (counts.get(d.folder) ?? 0) + 1);
  const c = collator();
  return [...counts].map(([folder, n]) => ({ folder, n })).sort((a, b) => (a.folder === '' ? -1 : b.folder === '' ? 1 : c.compare(a.folder, b.folder)));
}

/** A folder path as the writer reads it: `Agent / Notes`, never a path with slashes jammed together. */
export const folderLabel = (folder: string) => (folder === '' ? t('dash.find.top') : folder.split('/').join(' / '));

export type AgeTone = 'normal' | 'muted' | 'stale';
export type AgeInfo = { label: string; days: number | null; tone: AgeTone; title?: string };

/** Formats a short calendar date (e.g. Dec 18) for auto-archive labels. */
export function formatShortDate(iso: string | null | undefined, now: Date = new Date()): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const options: Intl.DateTimeFormatOptions = d.getFullYear() === now.getFullYear()
    ? { month: getLang() === 'ja' ? 'long' : 'short', day: 'numeric' }
    : { year: 'numeric', month: getLang() === 'ja' ? 'long' : 'short', day: 'numeric' };
  return d.toLocaleDateString(localeTag(), options);
}

/**
 * Elapsed time display used across every list row:
 * - < 24h: just now / N min ago / N hours ago
 * - 1-6 days: Nd ago (normal)
 * - >= 7 days: Nd ago (muted)
 * - draft >= inactiveDays: Nd ago (stale accent)
 * - missing/invalid date: No date (muted, never considered old)
 */
export function ageInfo(
  iso: string | null | undefined,
  now: Date = new Date(),
  options: { isDraft?: boolean; inactiveDays?: number | null } = {},
): AgeInfo {
  if (!iso) return { label: t('age.unknown'), days: null, tone: 'muted' };
  const then = new Date(iso);
  const ms = now.getTime() - then.getTime();
  if (Number.isNaN(ms)) return { label: t('age.unknown'), days: null, tone: 'muted' };
  const safeMs = Math.max(0, ms);
  const min = Math.floor(safeMs / 60_000);
  if (min < 1) return { label: t('dash.ago.now'), days: 0, tone: 'normal' };
  if (min < 60) return { label: t('dash.ago.min', { n: min }), days: 0, tone: 'normal' };
  const hours = Math.floor(safeMs / 3_600_000);
  if (hours < 24) return { label: t('dash.ago.hour', { n: hours }), days: 0, tone: 'normal' };
  const days = Math.max(1, Math.floor(safeMs / 86_400_000));
  const isStale = Boolean(options.isDraft && options.inactiveDays != null && days >= options.inactiveDays);
  const tone: AgeTone = isStale ? 'stale' : days >= 7 ? 'muted' : 'normal';
  return {
    label: t('age.days', { n: days }),
    days,
    tone,
    ...(isStale ? { title: t('age.staleTitle', { n: days }) } : {}),
  };
}

/** just now, 12 min ago, 3 hours ago, 3d ago, or No date. */
export function relativeTime(iso: string | null | undefined, now: Date = new Date()): string {
  return ageInfo(iso, now).label;
}
