// Pure resolvers mapping Bragi channels, normalized categories, views, and ledger scopes to Plan A icon names.
import { normalizeDraftCategory, OTHER_CATEGORY_KEY } from './draft-sections.ts';
import type { BragiIconName } from './icons.tsx';
import type { View } from './routes.ts';

const DOMAIN_SUBSTR_RE = /(?:^|[\s(/\uff08])[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+(?:$|[\s/)\uff09])/;

// Unicode escapes for Japanese channel keywords (keeps apps/editor/src free of raw Japanese literals outside locales/).
const JA_SNS_RE = /\u77ed\u6587|\u6295\u7a3f/; // short post / social post
const JA_TECH_RE = /\u6280\u8853\u8a18\u4e8b/; // tech article
const JA_SITE_RE = /\u30b5\u30a4\u30c8|\u30a6\u30a7\u30d6|\u30d6\u30ed\u30b0/; // site / web / blog
const JA_POETRY_RE = /\u8a69|\u77ed\u6b4c|\u4ff3\u53e5|\u6587\u82b8|\u66f8\u7c4d/; // poem / tanka / haiku / literature / book
const JA_NOTE_RE = /\u30ce\u30fc\u30c8|\u30a8\u30c3\u30bb\u30a4|\u30b3\u30e9\u30e0|\u8a18\u4e8b|\u89e3\u8aac|\u30cb\u30e5\u30fc\u30b9\u30ec\u30bf\u30fc/; // note / essay / column / article / explainer / newsletter

const MEDIUM_ICON: Readonly<Record<string, BragiIconName>> = {
  note: 'ch-note',
  essay: 'ch-note',
  column: 'ch-note',
  article: 'ch-note',
  doc: 'ch-note',
  docs: 'ch-note',
  newsletter: 'ch-note',
  explainer: 'ch-note',
  blog: 'ch-site',
  book: 'ch-poetry',
};

const VIEW_ICON: Readonly<Record<View, BragiIconName>> = {
  mine: 'my-turn',
  agents: 'agent-ci',
  others: 'others',
  finished: 'published',
  published: 'published',
  all: 'all-drafts',
  proposals: 'proposals',
  ledger: 'ledger',
  examples: 'ledger',
  archived: 'archived',
  settings: 'settings',
  copy: 'ui-copy',
};

const SCOPE_ICON: Readonly<Record<'draft' | 'medium' | 'global', BragiIconName>> = {
  draft: 'ch-note',
  medium: 'ch-poetry',
  global: 'ch-site',
};

function iconForCanonicalKey(key: string): BragiIconName | null {
  if (key === OTHER_CATEGORY_KEY) return 'all-drafts';
  if (key === 'x') return 'ch-sns';
  if (key === 'zenn') return 'ch-zenn';
  if (key.startsWith('site:')) return 'ch-site';
  if (key.startsWith('medium:')) return MEDIUM_ICON[key.slice('medium:'.length).trim()] ?? 'all-drafts';
  return null;
}

/**
 * Resolve a normalized category key (e.g. `x`, `zenn`, `site:garden.example`, `medium:note`, `custom:...`, `__other__`)
 * or raw draft medium string to one of the 5 channel icons, falling back to `all-drafts` for unknown channels.
 */
export function channelIconFor(mediumOrKey: string | null | undefined): BragiIconName {
  if (typeof mediumOrKey !== 'string') return 'all-drafts';
  const raw = mediumOrKey.normalize('NFKC').trim().toLowerCase();
  if (!raw) return 'all-drafts';

  const direct = iconForCanonicalKey(raw);
  if (direct) return direct;

  const isCustomKey = raw.startsWith('custom:');
  if (!isCustomKey) {
    const normalized = iconForCanonicalKey(normalizeDraftCategory(mediumOrKey).key);
    if (normalized) return normalized;
  }

  const value = isCustomKey ? raw.slice('custom:'.length).trim() : raw;
  if (!value) return 'all-drafts';

  if (
    value === 'x'
    || /^x(?:\s+|[/\-\u30fb])/.test(value)
    || /\b(?:sns|twitter|threads|bluesky|mastodon|instagram)\b/.test(value)
    || JA_SNS_RE.test(value)
  ) {
    return 'ch-sns';
  }

  if (/\b(?:zenn|qiita)\b/.test(value) || JA_TECH_RE.test(value)) {
    return 'ch-zenn';
  }

  if (
    DOMAIN_SUBSTR_RE.test(value)
    || /\b(?:web|site|website|blog|homepage|lp)\b/.test(value)
    || JA_SITE_RE.test(value)
  ) {
    return 'ch-site';
  }

  if (
    /\b(?:poem|poems|poetry|just a poem|book|books|literature)\b/.test(value)
    || JA_POETRY_RE.test(value)
  ) {
    return 'ch-poetry';
  }

  if (
    /\b(?:note|essay|column|article|newsletter|explainer|doc|docs)\b/.test(value)
    || JA_NOTE_RE.test(value)
  ) {
    return 'ch-note';
  }

  return 'all-drafts';
}

export function viewIconFor(view: View): BragiIconName {
  return VIEW_ICON[view];
}

export function ledgerScopeIconFor(scope: 'draft' | 'medium' | 'global'): BragiIconName {
  return SCOPE_ICON[scope];
}
