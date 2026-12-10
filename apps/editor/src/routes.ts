// The views the sidebar switches between, the address each one owns, and which queues of the drafts list each one draws.
// One table, so the sidebar, the hash router, the list and the editor's way back all read the same names.
import { t, type MessageKey } from './i18n';
import type { GitState } from './workspaces';

/** A queue is where an article stands; every article is in exactly one. */
export type QueueId = 'author' | 'agents' | 'rest' | 'published' | 'archived';
/** The views that draw rows of the drafts list. `finished` is the plain folder's name for the `rest` queue. */
export type ListView = 'mine' | 'agents' | 'others' | 'finished' | 'published' | 'all' | 'archived';
export type View = ListView | 'proposals' | 'ledger' | 'examples' | 'settings';
export type QueueCounts = Record<QueueId, number>;
/** What the sidebar needs to know about the drafts list: its kind, its counts, when it was read, and a clone's branch. */
export type DraftsSummary = { plain: boolean; author: string; counts: QueueCounts; scannedAt?: string; git?: GitState | null; reload?: () => Promise<unknown> };

const HASH: Record<View, string> = {
  mine: '#/', agents: '#/agents', others: '#/others', finished: '#/finished', published: '#/published', all: '#/all', archived: '#/archived',
  proposals: '#/proposals', ledger: '#/ledger', examples: '#/ledger/examples', settings: '#/settings',
};
const BY_HASH = new Map<string, View>([...Object.entries(HASH).map(([v, h]) => [h, v as View] as const), ['', 'mine'], ['#', 'mine'], ['#/connect', 'settings']]);

export const QUEUES: Record<ListView, QueueId[]> = {
  mine: ['author'], agents: ['agents'], others: ['rest'], finished: ['rest'], published: ['published'], archived: ['archived'],
  all: ['author', 'agents', 'rest', 'published'],
};
// A plain folder has no agents and no CI; a CMS has no "finished" pile. An address from the other kind opens the first view.
const CMS_ONLY: readonly View[] = ['agents', 'others', 'published'];
const PLAIN_ONLY: readonly View[] = ['finished'];

export const hashOf = (view: View) => HASH[view];
export const isListView = (view: View): view is ListView => view in QUEUES;
export function viewOf(hash: string, plain: boolean): View {
  const view = BY_HASH.get(hash) ?? 'mine';
  return (plain ? CMS_ONLY : PLAIN_ONLY).includes(view) ? 'mine' : view;
}

/** The name a view goes by in the sidebar, the list heading, the phone header and the editor's way back. */
export function viewLabel(view: View, drafts: Pick<DraftsSummary, 'plain' | 'author'> | undefined): string {
  if (view === 'mine') return drafts?.plain ? t('dash.sectionWriting') : drafts ? t('dash.sectionAuthor', { author: drafts.author }) : t('dash.title');
  const keys: Record<Exclude<View, 'mine'>, MessageKey> = {
    agents: 'dash.sectionAgents', others: 'dash.sectionRest', finished: 'dash.sectionFinished', published: 'side.published', all: 'side.all', archived: 'side.archived',
    proposals: 'side.proposals', ledger: 'ledger.title', examples: 'ledger.title', settings: 'settings.title',
  };
  return t(keys[view]);
}

/** How many rows a view holds (the sidebar's numbers; a search never changes them). */
export const viewCount = (view: ListView, counts: QueueCounts) => QUEUES[view].reduce((n, q) => n + counts[q], 0);
