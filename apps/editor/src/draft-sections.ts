// Pure project/medium normalization, section grouping, and list-order persistence for the drafts dashboard.
import { getLang, t, type MessageKey } from './i18n.ts';
import ja from './locales/ja.ts';

export type ListOrder = 'category' | 'updated' | 'name';

export const LIST_ORDER_KEY = 'bragi.drafts.sort';
export const OTHER_CATEGORY_KEY = '__other__';

export type Categorizable = {
  slug: string;
  title: string;
  stage: string;
  medium?: string | null;
  folder?: string;
  updatedAt?: string;
};

export type NormalizedCategory = { key: string; label: string };

export type DraftCategorySection<T extends Categorizable> = {
  key: string;
  label: string;
  items: T[];
  latestUpdatedMs: number;
};

const KNOWN_PLATFORMS: ReadonlyMap<string, NormalizedCategory> = new Map([
  ['zenn', { key: 'zenn', label: 'Zenn' }],
]);

const DOMAIN_RE = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/;

const MEDIUM_IDS = ['article', 'note', 'blog', 'book', 'doc', 'docs', 'essay', 'column', 'newsletter', 'explainer'] as const;
type MediumId = (typeof MEDIUM_IDS)[number];

const MEDIUM_LOOKUP: ReadonlyMap<string, Exclude<MediumId, 'docs'>> = (() => {
  const map = new Map<string, Exclude<MediumId, 'docs'>>();
  for (const id of MEDIUM_IDS) {
    const canonical: Exclude<MediumId, 'docs'> = id === 'docs' ? 'doc' : id;
    map.set(id, canonical);
    const jaWord = ja[`medium.${id}` as MessageKey];
    if (typeof jaWord === 'string') map.set(jaWord.normalize('NFKC').toLowerCase(), canonical);
  }
  return map;
})();

const OTHER_SENTINELS = new Set([
  '-',
  '\u2014',
  '\u2013',
  'none',
  'null',
  'unknown',
  'unclassified',
  'other',
  ja['dash.category.other'].normalize('NFKC').toLowerCase(),
]);

const JA_ARTICLE = ja['medium.article'].normalize('NFKC').toLowerCase();

const collapseSpaces = (value: string) => value.replace(/\s+/g, ' ').trim();

// Split off trailing parenthetical annotations like `Zenn (draft notes)` or `SNS (X @handle)`.
function splitTrailingNotes(raw: string): { base: string; notes: string[] } {
  const notes: string[] = [];
  let rest = collapseSpaces(raw);
  const trailingRe = /\s*[\uff08(]([^\uff08\uff09()]*)[\uff09)]\s*$/;
  while (true) {
    const match = trailingRe.exec(rest);
    if (!match) break;
    notes.unshift(collapseSpaces(match[1]));
    rest = rest.slice(0, match.index).trim();
  }
  return { base: collapseSpaces(rest), notes };
}

function isXChannel(foldedBase: string, notes: readonly string[]): boolean {
  if (foldedBase === 'x' || foldedBase === 'twitter') return true;
  if (foldedBase === `x${JA_ARTICLE}` || foldedBase === `x ${JA_ARTICLE}`) return true;
  if (/^x(?:\s+|[/\-\u30fb])(?:article|articles|post|posts|thread|threads|sns)\b/.test(foldedBase)) return true;
  if (foldedBase === 'sns' && notes.some(note => {
    const folded = note.normalize('NFKC').toLowerCase();
    return /(?:^|[\s/,@(\u30fb])(x|twitter)(?:$|[\s/,@)\u30fb])/.test(folded);
  })) {
    return true;
  }
  return false;
}

const hasUpper = (s: string) => /[A-Z]/.test(s);

/**
 * Normalize a draft's `medium` metadata into a stable section key and display label.
 * Absorbs spelling/case/width variants and trailing parenthetical annotations while preserving
 * the raw metadata on each row for sub-meta detail.
 */
export function normalizeDraftCategory(medium: string | null | undefined): NormalizedCategory {
  if (typeof medium !== 'string') return { key: OTHER_CATEGORY_KEY, label: t('dash.category.other') };
  const trimmed = collapseSpaces(medium);
  if (!trimmed) return { key: OTHER_CATEGORY_KEY, label: t('dash.category.other') };

  const { base, notes } = splitTrailingNotes(trimmed);
  const foldedBase = base.normalize('NFKC').toLowerCase();
  if (!foldedBase || OTHER_SENTINELS.has(foldedBase)) {
    return { key: OTHER_CATEGORY_KEY, label: t('dash.category.other') };
  }

  if (isXChannel(foldedBase, notes)) return { key: 'x', label: 'X' };

  const knownPlatform = KNOWN_PLATFORMS.get(foldedBase);
  if (knownPlatform) return knownPlatform;

  if (DOMAIN_RE.test(foldedBase)) return { key: `site:${foldedBase}`, label: foldedBase };

  const mediumId = MEDIUM_LOOKUP.get(foldedBase);
  if (mediumId) {
    return { key: `medium:${mediumId}`, label: t(`medium.${mediumId}` as MessageKey) };
  }

  return { key: `custom:${foldedBase}`, label: base };
}

const collators = new Map<string, Intl.Collator>();
function collator(): Intl.Collator {
  const lang = getLang();
  let c = collators.get(lang);
  if (!c) collators.set(lang, c = new Intl.Collator(lang, { numeric: true, sensitivity: 'base' }));
  return c;
}

const updatedMs = (d: Categorizable) => (d.updatedAt ? Date.parse(d.updatedAt) || 0 : 0);

/**
 * Group drafts into normalized category sections.
 * - Items within each section are ordered newest-updated first (ties by title, then slug).
 * - Sections are ordered by their newest item descending, with the fallback Other bucket last on ties, then by label.
 * - Empty sections are never emitted.
 */
export function groupDraftsByCategory<T extends Categorizable>(drafts: readonly T[]): DraftCategorySection<T>[] {
  if (drafts.length === 0) return [];
  const c = collator();
  const byName = (a: T, b: T) => c.compare(a.title, b.title) || (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0);
  const sorted = drafts
    .map(d => ({ d, ms: updatedMs(d) }))
    .sort((a, b) => b.ms - a.ms || byName(a.d, b.d));

  const map = new Map<string, DraftCategorySection<T>>();
  for (const { d, ms } of sorted) {
    const cat = normalizeDraftCategory(d.medium);
    const existing = map.get(cat.key);
    if (existing) {
      existing.items.push(d);
      if (ms > existing.latestUpdatedMs) existing.latestUpdatedMs = ms;
      // Prefer a cased custom project name (e.g. `Field Notes`) over an all-lowercase variant (`field notes`).
      if (!hasUpper(existing.label) && hasUpper(cat.label)) existing.label = cat.label;
    } else {
      map.set(cat.key, { key: cat.key, label: cat.label, items: [d], latestUpdatedMs: ms });
    }
  }

  return [...map.values()].sort((a, b) => (
    b.latestUpdatedMs - a.latestUpdatedMs
    || (a.key === OTHER_CATEGORY_KEY ? 1 : 0) - (b.key === OTHER_CATEGORY_KEY ? 1 : 0)
    || c.compare(a.label, b.label)
  ));
}

export function readStoredListOrder(storage: Pick<Storage, 'getItem'> | null | undefined): ListOrder | null {
  if (!storage) return null;
  try {
    const raw = storage.getItem(LIST_ORDER_KEY);
    return raw === 'category' || raw === 'updated' || raw === 'name' ? raw : null;
  } catch {
    return null;
  }
}

export function writeStoredListOrder(storage: Pick<Storage, 'setItem'> | null | undefined, order: ListOrder): void {
  if (!storage) return;
  try {
    storage.setItem(LIST_ORDER_KEY, order);
  } catch {
    // Ignore storage errors (private browsing, quota, SSR); order remains in memory for this session.
  }
}

export function resolveListOrder(stored: ListOrder | null, plain: boolean): ListOrder {
  if (plain) return stored === 'name' ? 'name' : 'updated';
  return stored ?? 'category';
}
