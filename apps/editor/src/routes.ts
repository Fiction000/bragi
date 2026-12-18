// The views the sidebar switches between, the address each one owns, and which queues of the drafts list each one draws.
// One table, so the sidebar, the hash router, the list and the editor's way back all read the same names.
import { t, type MessageKey } from './i18n.ts';
import type { GitState } from './workspaces.tsx';

/** A queue is where an article stands; every article (except untouched plain files) is in exactly one. */
export type QueueId = 'draft' | 'done' | 'archived';
/** The views that draw rows of the drafts list. */
export type ListView = 'mine' | 'done' | 'all' | 'archived';
export type View = ListView | 'proposals' | 'ledger' | 'examples' | 'settings' | 'copy';
export type CopyRoute = { catalogId: string | null; screen: string | null };
export type QueueCounts = Record<QueueId, number>;
/** What the sidebar needs to know about the drafts list: its kind, its counts, when it was read, and a clone's branch. */
export type DraftsSummary = { plain: boolean; author: string; counts: QueueCounts; scannedAt?: string; git?: GitState | null; reload?: () => Promise<unknown> };

const HASH: Record<View, string> = {
  mine: '#/', done: '#/done', all: '#/all', archived: '#/archived',
  proposals: '#/proposals', ledger: '#/ledger', examples: '#/ledger/examples', settings: '#/settings', copy: '#/copy',
};

/** Legacy hashes kept as compatibility redirects (design doc 1.5). */
const LEGACY_REDIRECTS: Readonly<Record<string, string>> = {
  '#/published': '#/done',
  '#/others': '#/done',
  '#/finished': '#/done',
  '#/agents': '#/',
  '#/connect': '#/settings',
};

const BY_HASH = new Map<string, View>([
  ...Object.entries(HASH).map(([v, h]) => [h, v as View] as const),
  ['', 'mine'],
  ['#', 'mine'],
  ['#/published', 'done'],
  ['#/others', 'done'],
  ['#/finished', 'done'],
  ['#/agents', 'mine'],
  ['#/connect', 'settings'],
]);

const COPY_HASH_RE = /^#\/copy(?:\/([^/?#]+)(?:\/([^/?#]+))?)?\/?$/;

export function parseCopyHash(hash: string): CopyRoute | null {
  const m = COPY_HASH_RE.exec(hash);
  if (!m) return null;
  const decode = (s: string | undefined) => {
    if (!s) return null;
    try { return decodeURIComponent(s); } catch { return s; }
  };
  return { catalogId: decode(m[1]), screen: decode(m[2]) };
}

export function copyHashOf(catalogId: string, screen?: string | null): string {
  const base = `#/copy/${encodeURIComponent(catalogId)}`;
  if (!screen) return base;
  return `${base}/${screen === '~' ? '~' : encodeURIComponent(screen)}`;
}

export const QUEUES: Record<ListView, QueueId[]> = {
  mine: ['draft'],
  done: ['done'],
  archived: ['archived'],
  all: ['draft', 'done'],
};

export const hashOf = (view: View) => HASH[view];
export const isListView = (view: View): view is ListView => view in QUEUES;

/** Returns the canonical hash when `hash` is a retired legacy URL, or null otherwise. */
export function canonicalHash(hash: string): string | null {
  return Object.hasOwn(LEGACY_REDIRECTS, hash) ? LEGACY_REDIRECTS[hash] : null;
}

export function viewOf(hash: string, _plain = false): View {
  if (hash === '#/copy-demo' || parseCopyHash(hash)) return 'copy';
  return BY_HASH.get(hash) ?? 'mine';
}

/** The name a view goes by in the sidebar, the list heading, the phone header and the editor's way back. */
export function viewLabel(view: View, _drafts?: Pick<DraftsSummary, 'plain' | 'author'>): string {
  const keys: Record<View, MessageKey> = {
    mine: 'side.drafts',
    done: 'side.done',
    all: 'side.all',
    archived: 'side.archived',
    proposals: 'side.proposals',
    ledger: 'side.styleRules',
    examples: 'side.examples',
    settings: 'settings.title',
    copy: 'side.group.copy',
  };
  return t(keys[view]);
}

/** How many rows a view holds (the sidebar's numbers; a search never changes them). */
export const viewCount = (view: ListView, counts: QueueCounts) => QUEUES[view].reduce((n, q) => n + counts[q], 0);
