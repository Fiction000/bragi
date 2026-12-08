import ja from './locales/ja.ts';
import en from './locales/en.ts';

export type Lang = 'ja' | 'en';
export type MessageKey = keyof typeof ja;
export type Params = Record<string, string | number>;

const dictionaries: Record<Lang, Record<string, string | { one: string; other: string }>> = { ja, en };
const LOCALES: Record<Lang, string> = { ja: 'ja-JP', en: 'en-US' };
const STORAGE_KEY = 'bragi.lang';
const isLang = (value: unknown): value is Lang => value === 'ja' || value === 'en';

// ?lang= wins (and is remembered), then the remembered choice, then the server's BRAGI_LANG, then the first browser
// language we have, else English.
// ?lang=auto forgets the remembered choice.
export function resolveLang({ search = '', stored = null, configured = null, languages = [] }: { search?: string; stored?: string | null; configured?: string | null; languages?: readonly string[] } = {}): Lang {
  const asked = new URLSearchParams(search).get('lang');
  if (isLang(asked)) return asked;
  if (asked !== 'auto' && isLang(stored)) return stored;
  if (isLang(configured)) return configured;
  for (const tag of languages) {
    const base = tag.toLowerCase().split('-')[0];
    if (isLang(base)) return base;
  }
  return 'en';
}

function detect(): Lang {
  // Outside a browser (node tests, scripts) there is nothing to detect; the source language is Japanese.
  if (typeof window === 'undefined') return 'ja';
  let stored: string | null = null;
  try { stored = localStorage.getItem(STORAGE_KEY); } catch { /* storage can be blocked */ }
  const search = location.search;
  const lang = resolveLang({ search, stored, configured: document.documentElement.dataset.bragiLang ?? null, languages: navigator.languages?.length ? navigator.languages : [navigator.language] });
  const asked = new URLSearchParams(search).get('lang');
  try {
    if (isLang(asked)) localStorage.setItem(STORAGE_KEY, asked);
    else if (asked === 'auto') localStorage.removeItem(STORAGE_KEY);
  } catch { /* the choice then lasts for this page only */ }
  return lang;
}

let current: Lang = detect();

export const getLang = () => current;
export const localeTag = () => LOCALES[current];

export function setLang(lang: Lang) {
  current = lang;
  if (typeof document !== 'undefined') { document.documentElement.lang = lang; document.title = t('app.title'); }
}

const fill = (text: string, params?: Params) => (params ? text.replace(/\{(\w+)\}/g, (whole, name) => (name in params ? String(params[name]) : whole)) : text);

// `{name}` takes params.name. A message with one/other forms picks by params.n (English plural rules).
export function t(key: MessageKey, params?: Params): string {
  const entry = dictionaries[current][key];
  if (entry === undefined) return key;
  if (typeof entry === 'string') return fill(entry, params);
  const n = Number(params?.n);
  return fill(new Intl.PluralRules(current).select(n) === 'one' ? entry.one : entry.other, params);
}

// Returns the localized string when `key` is an own key of the active dictionary, else null.
export function tOptional(key: string): string | null {
  return Object.hasOwn(dictionaries[current], key) ? t(key as MessageKey) : null;
}

// A label for data that names one of a closed set (a decision's kind, say): `prefix.value` if we have it, else the value as given.
export function tLabel(prefix: string, value: string): string {
  return tOptional(`${prefix}.${value}`) ?? value;
}

if (typeof document !== 'undefined') setLang(current);
