import { typing } from './slash-find';
import { useCallback, useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type MouseEvent, type ReactNode } from 'react';
import { CloseIcon } from './close-icon';
import { BragiIcon } from './icons';
import { channelIconFor, viewIconFor } from './icon-resolve';
import './dashboard.css';
import ActivityLog from './activity-log';
import { t, getLang, localeTag, type MessageKey } from './i18n';
import { mediumLabel } from './display-names';
import ja from './locales/ja';
import type { Scope as RescopeScope } from './setup';
import { getJson, failureOf, Loading, LoadError, type LoadFailure } from './load-state';
import { GitBadge, type GitState } from './workspaces';
import { EMPTY_QUERY, MAX_ROWS, PAGE, effectiveQuery, folderCounts, folderLabel, isNarrowed, matches, queueCounts, queueOf, relativeTime, sortDrafts, type ListQuery, type SortKey } from './drafts-view';
import { groupDraftsByCategory, readStoredListOrder, resolveListOrder, writeStoredListOrder, type ListOrder } from './draft-sections';
import { QUEUES, viewCount, viewLabel, type DraftsSummary, type ListView, type QueueId } from './routes';
import { CreateDraftDialog, RenameDraftDialog, localizedDraftError, postDuplicateDraft } from './draft-lifecycle-dialogs';
import ConfirmDialog from './confirm-dialog';
import { COMPACT_HEADERS, expandRow } from './compact-rows.mjs';
import { openRunOf, targetProgressOf } from './run-selection.mjs';
import { VirtualRows } from './virtual-rows';

type Ci = { state: 'success' | 'failure' | 'pending' | 'none'; total: number; failing: string[]; pending: number };
type Gate = { verdict: 'MERGE_OK' | 'NEEDS_AUTHOR' | 'MANUAL_CHECK' | 'BLOCKED'; headSha: string | null; stale: boolean; at: string; url: string | null };
type Pr = { url: string; number: number; state: 'open' | 'merged' | 'closed' | 'unknown'; error?: string; via?: 'record' | 'report' | 'branch'; branch?: string; ci?: Ci | null; gate?: Gate | null; unresolvedReviews?: number | null };
type Run = { key: string; relPath: string; selection?: 'any' | 'all'; listedAt?: string; targets: { id: string; title: string; finished: boolean; optional?: boolean; editedAt?: string; finishedAt?: string }[] };
type Draft = {
  slug: string; title: string; medium: string | null; stage: string; stageLabel: string; waitingOn: 'agent' | 'author' | 'ci' | 'none';
  openDecisions: number | null; placeholders: string[]; due: string | null; dueFrom: string | null; source: 'folder' | 'manual'; hasRepo?: boolean; prs: Pr[]; editorRuns: Run[]; overridden: boolean; archived: boolean; reasons: string[]; warnings: string[];
  updatedAt?: string; edited?: boolean; folder?: string; file?: string;
};
type ScanScope = { kind: 'obsidian' | 'github' | 'folder' | 'sample' | null; folders: string[] | null; frontmatter?: { key: string; value: string }; root: string; count: number; limits: { files: boolean; deeper: boolean }; git?: GitState | null };
// plain: a folder of the writer's own files. `signature` then names the state of those files when the list was read.
// github: 'pending' while the server is still reading the PRs in the background; the list asks again until they are in.
type Scan = { root: string; author: string; scannedAt: string; drafts: Draft[]; skippedFiles: string[]; warnings: string[]; scope?: ScanScope; plain?: boolean; signature?: string; github?: 'off' | 'ok' | 'failed' | 'pending' };
const WATCH_MS = 1000;
const GITHUB_WAIT_MS = 1500;
const TOAST_MS = 6000;
const HINT_KEY = 'bragi.hint.review.dismissed';
const hintDismissed = () => { try { return localStorage.getItem(HINT_KEY) === '1'; } catch { return false; } };
const safeLocalStorage = (): Storage | null => (typeof localStorage !== 'undefined' ? localStorage : null);
// Below this many drafts the whole list fits in a glance, and search, folders and sort would only be furniture.
const TOOLBAR_MIN = 8;
// The server's stage names and the default author come in Japanese; they read in the writer's language unless the settings changed them.
const STAGE_KEYS = ['writing', 'awaiting-decision', 'awaiting-confirm', 'confirmed', 'awaiting-pr', 'pr-unknown', 'gate-ci', 'merge-ready', 'published'];
const DEFAULT_AUTHOR = ja['dash.author'];
export const authorOf = (author: string) => (author === DEFAULT_AUTHOR ? t('dash.author') : author);

const CI_LABEL: Record<Ci['state'], MessageKey> = { success: 'dash.ci.success', failure: 'dash.ci.failure', pending: 'dash.ci.pending', none: 'dash.ci.none' };
const GATE_LABEL: Record<Gate['verdict'], MessageKey> = { MERGE_OK: 'dash.gate.MERGE_OK', NEEDS_AUTHOR: 'dash.gate.NEEDS_AUTHOR', MANUAL_CHECK: 'dash.gate.MANUAL_CHECK', BLOCKED: 'dash.gate.BLOCKED' };
const PR_STATE: Record<Pr['state'], MessageKey> = { open: 'dash.pr.open', merged: 'dash.pr.merged', closed: 'dash.pr.closed', unknown: 'dash.pr.unknown' };
const byTitle = (a: Draft, b: Draft) => a.title.localeCompare(b.title, getLang());
// Inside the agents and CI section, CI comes first (closest to done), then the agent.
const AGENT_ORDER = { ci: 0, agent: 1, author: 2, none: 3 } as const;
const slugOf = (d: Draft) => d.slug;
// A pause in typing before the text search is asked: one read per word, not per key.
const SEARCH_WAIT_MS = 80;
const openRun = (d: Draft) => openRunOf(d);

// Archiving only flags the article; the same call with false brings it back.
const postArchived = async (slug: string, archived: boolean) => {
  const r = await fetch('/api/drafts/archive', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ slug, archived }) });
  if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error ?? `HTTP ${r.status}`);
};

// Which queue a section of rows is, and the words over it in the All view (the single-queue views say it in their heading).
const SECTION: Record<QueueId, { cms: string; plain: string }> = {
  author: { cms: 'author', plain: 'writing' }, agents: { cms: 'agents', plain: 'agents' }, rest: { cms: 'rest', plain: 'finished' },
  published: { cms: 'published', plain: 'published' }, archived: { cms: 'archived', plain: 'archived' },
};

// A row menu opens on its first item; the arrows, Home and End move through its items, wrapping at the ends.
const focusFirstItem = (menu: HTMLDivElement | null) => { menu?.querySelector<HTMLElement>('[role="menuitem"]:not(:disabled)')?.focus(); };
const menuKeys = (e: ReactKeyboardEvent<HTMLDivElement>) => {
  const items = [...e.currentTarget.querySelectorAll<HTMLElement>('[role="menuitem"]:not(:disabled)')];
  if (!items.length) return;
  const at = items.indexOf(document.activeElement as HTMLElement);
  const next = e.key === 'ArrowDown' ? (at + 1) % items.length : e.key === 'ArrowUp' ? (at - 1 + items.length) % items.length : e.key === 'Home' ? 0 : e.key === 'End' ? items.length - 1 : -1;
  if (next < 0) return;
  e.preventDefault();
  items[next].focus();
};

// The list draws one view at a time, the one the sidebar picked: a queue (the author's turn, agents and CI, the rest, published,
// put away) or all of the live ones under small headings. It stays mounted while another view or an article is on screen, so each
// view keeps its own search, its pages and (in main.tsx) its scroll; `view` is null while it is hidden behind another view.
// `creating`: the sidebar's New draft was pressed; the new-draft dialog opens over this list, and `onCreateClose` hears it close.
function ProgressRing({ progress, done, editing, className = 'q-ring' }: { progress: { done: number; total: number } | null; done: boolean; editing: boolean; className?: string }) {
  const ratio = progress && progress.total > 0 ? Math.max(0, Math.min(1, progress.done / progress.total)) : done ? 1 : 0;
  let sector: ReactNode = null;
  if (ratio >= 1) {
    sector = <circle cx="7" cy="7" r="3.6" fill="var(--accent-mark)" />;
  } else if (ratio > 0) {
    const angle = ratio * Math.PI * 2;
    const r = 3.8;
    const x = 7 + r * Math.sin(angle);
    const y = 7 - r * Math.cos(angle);
    const large = ratio > 0.5 ? 1 : 0;
    sector = <path d={`M7 7 L7 ${7 - r} A${r} ${r} 0 ${large} 1 ${x.toFixed(2)} ${y.toFixed(2)} Z`} fill="var(--accent-mark)" />;
  } else if (editing) {
    sector = <circle cx="7" cy="7" r="2" fill="var(--accent-mark)" />;
  }
  return <svg className={className} viewBox="0 0 14 14" width="14" height="14" aria-hidden="true" focusable="false">
    <circle cx="7" cy="7" r="5.5" fill="none" stroke={ratio > 0 || editing ? 'var(--accent-mark)' : 'var(--rule)'} strokeWidth="1.25" />
    {sector}
  </svg>;
}

function DismissCheckIcon() {
  return <svg className="q-dismiss-check" viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
    <circle cx="8" cy="8" r="5.75" />
    <path d="M5.5 8.15 7.25 9.9 10.6 6.25" />
  </svg>;
}

export default function Dashboard({ view, editor = false, onOpen, onSummary, onFindAll, searchTick = 0, onRescope, activityLog = false, creating = false, onCreateClose, onCreatable }: { view: ListView | null; editor?: boolean; onOpen?: (path: string) => void; onSummary?: (summary: DraftsSummary) => void; onFindAll?: () => void; searchTick?: number; onRescope?: (scope: RescopeScope) => void; activityLog?: boolean; creating?: boolean; onCreateClose?: () => void; onCreatable?: (ready: boolean) => void }) {
  const active = view !== null && !editor;
  const [scan, setScan] = useState<Scan>();
  const [failure, setFailure] = useState<LoadFailure | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  // The last archive or restore, for the bottom undo toast.
  const [last, setLast] = useState<{ id: number; slugs: string[]; archived: boolean; label: string } | null>(null);
  const toastSeq = useRef(0);
  const [toastPaused, setToastPaused] = useState(false);
  // Archiving every published row asks first: it moves them all at once.
  const [bulkAsk, setBulkAsk] = useState<{ slugs: string[]; label: string } | null>(null);
  const [lifecycleNotice, setLifecycleNotice] = useState('');
  const [actionError, setActionError] = useState('');
  const [renaming, setRenaming] = useState<Draft | null>(null);
  const [openMenuSlug, setOpenMenuSlug] = useState<string | null>(null);
  // The ⋯ that opened the row menu, so Escape can hand focus back to it.
  const menuTrigger = useRef<HTMLButtonElement | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [hint, setHint] = useState(!hintDismissed());
  // The folder and the order are one choice for the whole list; the search words belong to each view.
  const [query, setQuery] = useState<Omit<ListQuery, 'text'>>(() => ({ ...EMPTY_QUERY }));
  const [storedOrder, setStoredOrder] = useState<ListOrder | null>(() => readStoredListOrder(safeLocalStorage()));
  const [collapsedGroups, setCollapsedGroups] = useState<ReadonlySet<string>>(() => new Set());
  const [texts, setTexts] = useState<Partial<Record<ListView, string>>>({});
  // How many rows each section of each view shows; a new search or folder starts that view from its first page again.
  const [limits, setLimits] = useState<Record<string, number>>({});
  const findRef = useRef<HTMLInputElement>(null);
  const [searchRevealed, setSearchRevealed] = useState(false);
  const shownView = view ?? 'mine';
  const text = texts[shownView] ?? '';
  const narrow = (patch: Partial<ListQuery>) => {
    const { text: words, ...rest } = patch;
    if (words !== undefined) setTexts(all => ({ ...all, [shownView]: words }));
    setQuery(q => ({ ...q, ...rest }));
    if (words !== undefined) setLimits(l => Object.fromEntries(Object.entries(l).filter(([k]) => !k.startsWith(`${shownView}:`))));
    if (patch.folder !== undefined) setLimits({});
  };
  const chooseOrder = (next: ListOrder) => {
    setStoredOrder(next);
    writeStoredListOrder(safeLocalStorage(), next);
  };
  const toggleGroup = (key: string) => {
    setCollapsedGroups(prev => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key); else next.add(key);
      return next;
    });
  };
  // `/` finds, as in most lists; it never steals a key from a field the writer is typing in, nor reaches under a dialog.
  // From a view with no search (the candidates, Settings) it opens the All view and finds there; the ledger is never left for it.
  const findOnShow = useRef(false);
  useEffect(() => {
    if (editor) return;
    const onKey = (e: KeyboardEvent) => {
      // A view with its own search (the ledger's two tabs) has already taken the key.
      if (e.key !== '/' || e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey || typing(e.target) || document.querySelector('[aria-modal="true"], dialog[open]')) return;
      if (view === null && (document.querySelector('main.ledger') || [...document.querySelectorAll('[role="search"] input')].some(input => input.getClientRects().length > 0))) return;
      if (view !== null) { if (!findRef.current) return; e.preventDefault(); findRef.current.focus(); return; }
      if (!onFindAll) return;
      e.preventDefault();
      findOnShow.current = true;
      onFindAll();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [editor, view, onFindAll]);
  useEffect(() => { if (view && findOnShow.current) { findOnShow.current = false; findRef.current?.focus(); } }, [view]);
  useEffect(() => {
    if (!searchTick || editor) return;
    setSearchRevealed(true);
    requestAnimationFrame(() => findRef.current?.focus());
  }, [searchTick, editor]);
  const mounted = useRef(true);
  const reading = useRef<Promise<void> | null>(null);
  const readAgain = useRef(false);
  // Moves when an archive or restore starts and when it ends; a read that straddles either is out of date.
  const changes = useRef(0);
  // One read of the list at a time. A request that arrives during a read gets one more read after it.
  const refresh = useCallback(() => {
    if (reading.current) { readAgain.current = true; return reading.current; }
    const run = (async () => {
      setLoading(true);
      do {
        readAgain.current = false;
        const seen = changes.current;
        try {
          // Unopened files of a plain folder come compact (a fifth of the bytes) and are filled in here.
          const read = await getJson<Scan>('/api/dashboard', b => Array.isArray(b.drafts), { headers: COMPACT_HEADERS });
          const body = { ...read, drafts: read.drafts.map(d => expandRow<Draft>(d)) };
          if (!mounted.current) return;
          if (seen !== changes.current) readAgain.current = true;
          else { setScan(body); setFailure(null); }
        } catch (e) { if (mounted.current) setFailure(failureOf(e)); }
      } while (readAgain.current && mounted.current);
      setLoading(false);
    })().finally(() => { reading.current = null; });
    reading.current = run;
    return run;
  }, []);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  // Read when the list appears, when the writer comes back to it from an article or another view, and on retry. A list mounted
  // behind another view reads once, so the sidebar has its numbers.
  const everRead = useRef(false);
  useEffect(() => { if (active || !everRead.current) { everRead.current = true; void refresh(); } }, [active, attempt, refresh]);
  useEffect(() => {
    if (!active) return;
    // Coming back to a tab fires both events; one read answers them.
    let due: ReturnType<typeof setTimeout> | undefined;
    const back = () => { if (document.visibilityState !== 'visible') return; clearTimeout(due); due = setTimeout(() => void refresh(), 50); };
    window.addEventListener('focus', back);
    document.addEventListener('visibilitychange', back);
    return () => { clearTimeout(due); window.removeEventListener('focus', back); document.removeEventListener('visibilitychange', back); };
  }, [active, refresh]);
  const signature = useRef<string | undefined>(undefined);
  signature.current = scan?.signature;
  // A plain folder changes behind the page's back (Finder, an agent, sync), so a visible list asks whether it has.
  useEffect(() => {
    if (!active || !scan?.plain) return;
    let live = true, next: ReturnType<typeof setTimeout>;
    const watch = async () => {
      if (document.visibilityState === 'visible') {
        try {
          const body = await getJson<{ signature: string }>('/api/dashboard/signature', b => typeof b.signature === 'string');
          if (live && body.signature !== signature.current) await refresh();
        } catch { /* the next turn asks again; a list already on screen stays */ }
      }
      if (live) next = setTimeout(() => void watch(), WATCH_MS);
    };
    next = setTimeout(() => void watch(), WATCH_MS);
    return () => { live = false; clearTimeout(next); };
  }, [active, scan?.plain, refresh]);
  // While GitHub is still being read, the list asks again; a read that fails is followed by the next one.
  useEffect(() => {
    if (!active || scan?.github !== 'pending') return;
    let live = true, next: ReturnType<typeof setTimeout>;
    const ask = () => { next = setTimeout(() => void refresh().catch(() => {}).finally(() => { if (live) ask(); }), GITHUB_WAIT_MS); };
    ask();
    return () => { live = false; clearTimeout(next); };
  }, [active, scan?.github, refresh]);
  useEffect(() => {
    if (!openMenuSlug) return;
    const onPointerDown = (e: Event) => {
      const target = e.target as HTMLElement | null;
      if (!target?.closest('.q-row-menu')) setOpenMenuSlug(null);
    };
    // An Escape meant for a dialog over the menu (help, a confirm) closes only that dialog.
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape' && !document.querySelector('dialog[open], [role="dialog"][aria-modal="true"]')) { setOpenMenuSlug(null); menuTrigger.current?.focus(); } };
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKey);
    return () => { document.removeEventListener('pointerdown', onPointerDown); document.removeEventListener('keydown', onKey); };
  }, [openMenuSlug]);
  useEffect(() => { if (scan) onSummary?.({ plain: Boolean(scan.plain), author: authorOf(scan.author), counts: queueCounts(scan.drafts), scannedAt: scan.scannedAt, git: scan.scope?.kind === 'github' ? scan.scope.git ?? null : null, reload: refresh }); }, [scan, onSummary, refresh]);
  // New draft can be pressed once the list has been read and nothing is in flight; a list that goes away takes that back.
  useEffect(() => { onCreatable?.(Boolean(scan) && !busy); }, [scan, busy, onCreatable]);
  useEffect(() => () => onCreatable?.(false), [onCreatable]);
  // Clear any archive toast when leaving the list for an article or another view.
  useEffect(() => {
    if (!active) { setLast(null); setToastPaused(false); }
  }, [active]);
  // Auto-dismiss the bottom archive toast after TOAST_MS unless hovered, focused, or busy.
  useEffect(() => {
    if (!last || toastPaused || busy) return;
    const id = last.id;
    const due = setTimeout(() => setLast(cur => (cur?.id === id ? null : cur)), TOAST_MS);
    return () => clearTimeout(due);
  }, [last, toastPaused, busy]);
  // A press of New draft clears the last notice, as the dialog's own button did.
  useEffect(() => { if (creating) { setActionError(''); setLifecycleNotice(''); } }, [creating]);
  // The words are also looked for in the files' text, by the server's index. Each change of the words cancels the read
  // before it, and an answer is kept with the words it was for, so a late answer to old words never narrows the list.
  const [bodyHits, setBodyHits] = useState<{ words: string; slugs: Set<string> } | null>(null);
  const words = text.trim();
  useEffect(() => {
    if (!scan?.plain || !words) return;
    const ctrl = new AbortController();
    const due = setTimeout(() => {
      getJson<{ results: { slug: string }[] }>(`/api/search?q=${encodeURIComponent(words)}&limit=1000`, b => Array.isArray(b.results), { signal: ctrl.signal })
        .then(b => { if (!ctrl.signal.aborted) setBodyHits({ words, slugs: new Set(b.results.map(r => r.slug)) }); })
        .catch(() => { /* the list still narrows by title, folder and name */ });
    }, SEARCH_WAIT_MS);
    return () => { clearTimeout(due); ctrl.abort(); };
    // A new read of the list (another place, a file changed) asks again: the text may now be found in other files.
  }, [words, scan?.plain, scan?.root, scan?.signature]);
  const heading = viewLabel(shownView, scan && { plain: Boolean(scan.plain), author: authorOf(scan.author) });
  const viewIcon = viewIconFor(shownView);
  if (!scan && failure) return <main className="dash"><h1 className="dash-view-title"><BragiIcon name={viewIcon} size={18} className="dash-view-icon" /><span>{heading}</span></h1><LoadError what={t('dash.what')} failure={failure} retrying={loading} onRetry={() => setAttempt(n => n + 1)} /></main>;
  if (!scan) return <main className="dash" aria-busy="true"><h1 className="dash-view-title"><BragiIcon name={viewIcon} size={18} className="dash-view-icon" /><span>{heading}</span></h1><Loading /></main>;
  const setArchived = async (slugs: string[], archived: boolean, label: string, undo = false) => {
    setBusy(true); setActionError(''); setLifecycleNotice(''); changes.current++;
    const done: string[] = [];
    try { for (const slug of slugs) { await postArchived(slug, archived); done.push(slug); } }
    catch (e) { setActionError(t(done.length ? (archived ? 'dash.err.archivePartial' : 'dash.err.restorePartial') : (archived ? 'dash.err.archive' : 'dash.err.restore'), { done: done.length, error: (e as Error).message })); }
    finally {
      changes.current++;
      setScan(s => s && { ...s, drafts: s.drafts.map(d => done.includes(d.slug) ? { ...d, archived } : d) });
      // A batch that stopped part way still offers to undo the rows it did move.
      setToastPaused(false);
      setLast(undo || done.length === 0 ? null : { id: ++toastSeq.current, slugs: done, archived, label: done.length === slugs.length ? label : t('dash.partialLabel', { n: done.length }) });
      setBusy(false);
    }
  };
  const duplicateRow = async (d: Draft) => {
    setBusy(true); setActionError(''); setLast(null); setLifecycleNotice(''); changes.current++;
    try {
      await postDuplicateDraft(d.slug);
      changes.current++;
      await refresh();
      setLifecycleNotice(t('draft.duplicate.notice', { label: t('dash.quoteTitle', { title: d.title }) }));
    } catch (e) {
      setActionError(localizedDraftError(e, 'draft.err.duplicate'));
    } finally {
      setBusy(false);
    }
  };
  const shown = scan.drafts.filter(d => !d.archived);
  const live = shown.filter(d => d.stage !== 'published');
  // The tools follow the drafts the view draws from: what was put away has its own search once there are enough of them.
  const pool = shownView === 'archived' ? scan.drafts.filter(d => d.archived) : shown;
  const tools = pool.length >= TOOLBAR_MIN || searchRevealed || text.trim() !== '';
  const canGroup = !scan.plain;
  const showOrder = tools || (canGroup && pool.length >= 2);
  const order: ListOrder = showOrder ? resolveListOrder(storedOrder, Boolean(scan.plain)) : (canGroup ? 'category' : 'updated');
  const grouped = canGroup && order === 'category';
  const flatSort: SortKey = order === 'name' ? 'name' : 'updated';
  const folders = folderCounts(pool);
  // The sidebar is the one switch between states now, so the list itself narrows only by words and folder.
  const q: ListQuery = effectiveQuery({ ...query, text, sort: flatSort }, { toolbar: tools, folders, pills: false });
  const narrowed = isNarrowed(q);
  const inQueue = (id: QueueId) => {
    const inBody = scan.plain && bodyHits && bodyHits.words === q.text.trim() ? bodyHits.slugs : null;
    const items = sortDrafts(scan.drafts.filter(d => queueOf(d) === id && (matches(d, q) || (inBody?.has(d.slug) && matches(d, { ...q, text: '' })))), flatSort);
    return id === 'agents' && !grouped ? items.sort((a, b) => AGENT_ORDER[a.waitingOn] - AGENT_ORDER[b.waitingOn]) : items;
  };
  const sections = QUEUES[shownView].map(id => ({ id, items: inQueue(id) }));
  const found = sections.reduce((n, s) => n + s.items.length, 0);
  const total = viewCount(shownView, queueCounts(scan.drafts));
  const published = sections.find(s => s.id === 'published')?.items ?? [];
  const author = authorOf(scan.author);
  const stageText = (d: Draft) => {
    const key = `dash.stage.${d.stage}` as MessageKey;
    return STAGE_KEYS.includes(d.stage) && d.stageLabel === (ja[key] as string).replaceAll('{author}', scan.author) ? t(key, { author }) : d.stageLabel;
  };
  // The first-step card: until the writer has started on anything, it points at the article they touched last.
  const started = scan.drafts.some(d => d.edited || d.stage === 'finished');
  const newest = sortDrafts(live.filter(d => d.waitingOn === 'author' && openRun(d)), 'updated')[0];
  const orient = scan.scope?.kind && hint && !started && newest ? newest : undefined;
  const orientRun = orient ? openRun(orient) : undefined;
  const open = (href: string) => (e: MouseEvent) => { if (onOpen && !newTab(e)) { e.preventDefault(); onOpen(href); } };
  const now = new Date();
  // Keep headings strictly sequential with no skipped levels:
  // single-queue flat: h1 -> h2; single-queue grouped: h1 -> h2 (category) -> h3;
  // all-queues flat: h1 -> h2 (queue) -> h3; all-queues grouped: h1 -> h2 (queue) -> h3 (category) -> h4.
  const single = sections.length === 1;
  const GroupHeading = single ? 'h2' : 'h3';
  const Title = single ? (grouped ? 'h3' : 'h2') : (grouped ? 'h4' : 'h3');
  const row = (d: Draft) => {
    const run = openRun(d);
    const href = run ? `/r/${run.key}/` : undefined;
    const state = scan.plain && (d.stage === 'finished' ? <span className="q-state q-state-finished">{t('dash.row.finished')}</span>
      : d.openDecisions != null && d.openDecisions > 0 ? <span className="q-state q-state-open">{t('dash.row.open', { n: d.openDecisions })}</span>
      : d.edited ? <span className="q-state q-state-editing">{t('dash.row.editing')}</span> : null);
    // Subtract redundant metadata: omit medium when already grouped by category, and omit redundant stage label in single-queue 'mine' view.
    const showMedium = !scan.plain && !grouped && Boolean(d.medium);
    const showStage = !scan.plain && shownView !== 'mine' && shownView !== 'published' && shownView !== 'archived';
    const meta = scan.plain ? [] : [showMedium && d.medium && mediumLabel(d.medium), showStage && stageText(d), d.due && t('dash.due', { date: d.due })].filter(Boolean);
    const progress = scan.plain ? null : targetProgressOf(d);
    const resumable = scan.plain && d.stage === 'finished' && href;
    const menuOpen = openMenuSlug === d.slug;
    const canManage = Boolean(scan.plain && !d.archived && run);
    const menuArchive = !d.archived;
    const isDone = d.stage === 'published' || d.stage === 'confirmed' || d.stage === 'finished';
    const hasInlineMeta = Boolean(d.folder || state || meta.length > 0 || (!scan.plain && d.openDecisions != null && d.openDecisions > 0) || d.overridden || d.source === 'manual' || d.warnings.length > 0 || d.prs.length > 0);
    return <li className={`q-row${href ? ' q-openable' : ''}${menuOpen ? ' is-menu-open' : ''}`} key={d.slug} data-slug={d.slug} data-waiting={d.waitingOn} data-stage={d.stage}>
      {!d.archived ? <span className="q-lead">
        <button
          type="button"
          className="q-dismiss"
          disabled={busy}
          aria-label={t('dash.archiveAria', { title: d.title })}
          title={t('dash.archive')}
          onClick={e => { e.preventDefault(); e.stopPropagation(); void setArchived([d.slug], true, t('dash.quoteTitle', { title: d.title })); }}
        >
          <ProgressRing progress={progress} done={isDone} editing={Boolean(d.edited)} />
          <DismissCheckIcon />
          <span className="q-dismiss-tip" aria-hidden="true">{t('dash.archive')}</span>
        </button>
        <span className="q-ring-touch" aria-hidden="true">
          <ProgressRing progress={progress} done={isDone} editing={Boolean(d.edited)} className="q-ring-static" />
        </span>
      </span> : <ProgressRing progress={progress} done={isDone} editing={Boolean(d.edited)} />}
      <div className="q-body">
        <Title className="q-title">{href ? <a className="open" href={href} onClick={open(href)}>{d.title}</a> : <span title={t('dash.noRun')}>{d.title}</span>}</Title>
        {hasInlineMeta && <p className="q-meta">
          {d.folder ? <span className="q-folder">{folderLabel(d.folder)}</span> : null}
          {state}
          {meta.length > 0 && <span className="q-meta-text" title={[d.reasons.join('\n'), d.dueFrom && t('dash.dueFrom', { source: d.dueFrom })].filter(Boolean).join('\n') || undefined}>{meta.join(t('sep'))}</span>}
          {!scan.plain && d.openDecisions != null && d.openDecisions > 0 && <span className="badge" title={d.placeholders.length ? t('dash.placeholders', { items: d.placeholders.join(' / ') }) : undefined}>{t('dash.open', { n: d.openDecisions })}</span>}
          {d.overridden && <span className="badge">{t('dash.manual')}</span>}
          {d.source === 'manual' && <span className="badge" title={t('dash.handAddedTitle')}>{t('dash.handAdded')}</span>}
          {d.warnings.length > 0 && <span className="badge warn" title={d.warnings.join('\n')}>{t('dash.check')}</span>}
          {d.prs.map(p => <span className={`q-pr pr-${p.state}`} key={p.url}>
            <a className="badge" href={p.url} target="_blank" rel="noreferrer" title={[p.error, p.via && p.via !== 'record' ? (p.via === 'branch' ? t('dash.viaBranch', { branch: p.branch ?? '' }) : t('dash.viaReport')) : ''].filter(Boolean).join('\n') || undefined}>PR #{p.number} {t(PR_STATE[p.state])}{p.via && p.via !== 'record' && t('dash.guess')}</a>
            {p.state === 'open' && p.ci && <span className={`badge ci-${p.ci.state}`} title={p.ci.failing.length ? t('dash.ci.failing', { items: p.ci.failing.join(', ') }) : undefined}>{t(CI_LABEL[p.ci.state])}</span>}
            {p.state === 'open' && (p.gate ? <a className={`badge gate-${p.gate.verdict}`} href={p.gate.url ?? undefined} target="_blank" rel="noreferrer" title={p.gate.stale ? t('dash.staleTitle') : undefined}>{t(GATE_LABEL[p.gate.verdict], { author: scan.author })}{p.gate.stale && t('dash.stale')}</a> : null)}
            {p.state === 'open' && !!p.unresolvedReviews && <span className="badge">{t('dash.unresolved', { n: p.unresolvedReviews })}</span>}
          </span>)}
        </p>}
      </div>
      <div className="q-row-end">
        {resumable && <a className="q-resume" href={href} aria-label={t('dash.row.resumeAria', { title: d.title })} onClick={open(href)}>{t('dash.row.resume')}</a>}
        {d.archived && <button type="button" className="q-archive" disabled={busy} aria-label={t('dash.restoreAria', { title: d.title })} onClick={e => { e.preventDefault(); e.stopPropagation(); void setArchived([d.slug], false, t('dash.quoteTitle', { title: d.title })); }}>{t('dash.restore')}</button>}
        {progress && <span className="q-progress figures" data-testid="draft-progress">{progress.done}/{progress.total}</span>}
        {(canManage || menuArchive) && <div className={`row-menu q-row-menu${canManage ? '' : ' is-phone-only'}`}>
          <button type="button" className="row-menu-trigger q-row-menu-trigger" disabled={busy} aria-label={t('draft.rowActions', { title: d.title })} aria-haspopup="menu" aria-expanded={menuOpen} onClick={e => { menuTrigger.current = e.currentTarget; setOpenMenuSlug(menuOpen ? null : d.slug); }}>⋯</button>
          {menuOpen && <div className="row-menu-list" role="menu" aria-label={t('draft.rowActions', { title: d.title })} ref={focusFirstItem} onKeyDown={menuKeys}>
            {canManage && <button type="button" role="menuitem" onClick={() => { setOpenMenuSlug(null); setActionError(''); setLifecycleNotice(''); setRenaming(d); }}>{t('draft.rename.action')}</button>}
            {canManage && <button type="button" role="menuitem" onClick={() => { setOpenMenuSlug(null); void duplicateRow(d); }}>{t('draft.duplicate.action')}</button>}
            {menuArchive && <button type="button" role="menuitem" className="q-menu-archive" aria-label={t('dash.archiveAria', { title: d.title })} onClick={() => { setOpenMenuSlug(null); void setArchived([d.slug], true, t('dash.quoteTitle', { title: d.title })); }}>{t('dash.archive')}</button>}
          </div>}
        </div>}
        {d.updatedAt && <time className="q-time figures" dateTime={d.updatedAt} title={t('dash.updatedTitle', { date: new Date(d.updatedAt).toLocaleString(localeTag()) })}>{relativeTime(d.updatedAt, now)}</time>}
      </div>
    </li>;
  };
  // A long section opens on its first page; the rest is one press away, and a search always looks through all of it.
  const page = (id: string, items: Draft[], stagger = false) => {
    const key = `${shownView}:${id}`;
    const limit = limits[key] ?? PAGE;
    const left = items.length - limit;
    return <>
      {/* More rows than fit at once: only those near the screen are in the page (no stagger: rows come and go on scroll). */}
      {found > MAX_ROWS
        ? <VirtualRows items={items.slice(0, limit)} keyOf={slugOf} row={row} />
        : <ul className={stagger ? 'stagger' : undefined}>{items.slice(0, limit).map(row)}</ul>}
      {left > 0 && <p className="q-more">
        <button type="button" onClick={() => setLimits(l => ({ ...l, [key]: limit + PAGE }))}>{t('dash.more', { n: left })}</button>
        <button type="button" className="q-more-all" onClick={() => setLimits(l => ({ ...l, [key]: Infinity }))}>{t('dash.moreAll')}</button>
      </p>}
    </>;
  };
  const sectionId = (id: QueueId) => SECTION[id][scan.plain ? 'plain' : 'cms'];
  const sectionLabel = (id: QueueId) => viewLabel(id === 'author' ? 'mine' : id === 'agents' ? 'agents' : id === 'rest' ? (scan.plain ? 'finished' : 'others') : id, { plain: Boolean(scan.plain), author });
  const renderQueueBody = (id: QueueId, items: Draft[]) => {
    if (!grouped) return page(id, items, true);
    const groups = groupDraftsByCategory(items);
    return groups.map((group, index) => {
      const collapseKey = `${shownView}:${id}:${group.key}`;
      const collapsed = collapsedGroups.has(collapseKey);
      const panelId = `q-panel-${shownView}-${id}-${index}`;
      return <div className={`q-group${collapsed ? ' is-collapsed' : ''}`} data-category={group.key} key={group.key}>
        <GroupHeading className="q-group-head">
          <button
            type="button"
            className="q-group-toggle"
            aria-expanded={!collapsed}
            aria-controls={panelId}
            onClick={() => toggleGroup(collapseKey)}
          >
            <svg className="q-group-chevron" viewBox="0 0 12 12" width="12" height="12" aria-hidden="true">
              <path d="M3 4.5 6 7.5 9 4.5" fill="none" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
            <BragiIcon name={channelIconFor(group.key)} size={14} className="q-group-icon" />
            <span className="q-group-name">{group.label}</span>
            <span className="q-group-count figures">{group.items.length}</span>
          </button>
        </GroupHeading>
        {!collapsed && <div id={panelId} className="q-group-body">{page(`${id}:${group.key}`, group.items, true)}</div>}
      </div>;
    });
  };
  // A view of one queue is that queue: its heading is the page's. The All view keeps the queue order under small headings.
  const queue = ({ id, items }: { id: QueueId; items: Draft[] }) => single
    ? <section className={`q-section q-${sectionId(id)}`} aria-labelledby="dash-view-title" data-section={sectionId(id)} key={id}>
      {items.length ? renderQueueBody(id, items) : <p className="q-empty">{t('dash.sectionEmpty')}</p>}
    </section>
    : items.length > 0 && <section className={`q-section q-${sectionId(id)}`} aria-labelledby={`q-${id}`} data-section={sectionId(id)} key={id}>
      <h2 id={`q-${id}`}>{sectionLabel(id)}<span className="q-count figures">{items.length}</span></h2>
      {renderQueueBody(id, items)}
    </section>;
  const clear = () => { narrow({ text: '', folder: null }); findRef.current?.focus(); };
  const orderChoices: readonly ListOrder[] = canGroup ? ['category', 'updated', 'name'] : ['updated', 'name'];
  // Shown exactly when `q` can narrow anything, or when CMS grouping can be switched on/off.
  const toolbar: ReactNode = (tools || showOrder) && <div className="dash-tools" role={tools ? 'search' : undefined}>
    {tools && <label className="dash-find">
      <svg className="dash-find-icon" viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><circle cx="7" cy="7" r="4.6" fill="none" stroke="currentColor" strokeWidth="1.25" /><path d="M10.4 10.4 14 14" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" /></svg>
      <span className="sr-only">{t('dash.find.label')}</span>
      <input ref={findRef} type="search" value={text} placeholder={t('dash.find.placeholder')} aria-keyshortcuts="/" autoComplete="off" spellCheck={false}
        onChange={e => narrow({ text: e.target.value })}
        onKeyDown={e => { if (e.key === 'Escape') { e.preventDefault(); if (text) narrow({ text: '' }); else e.currentTarget.blur(); } }} />
      {text ? <button type="button" className="ledger-find-clear" aria-label={t('ledger.find.clearText')} onClick={() => { narrow({ text: '' }); findRef.current?.focus(); }}><CloseIcon /></button>
        : <kbd className="dash-find-key" aria-hidden="true">/</kbd>}
    </label>}
    {tools && folders.length >= 2 && <label className="dash-folder">
      <span className="sr-only">{t('dash.find.folder')}</span>
      <select value={q.folder === null ? '*' : `f:${q.folder}`} onChange={e => narrow({ folder: e.target.value === '*' ? null : e.target.value.slice(2) })}>
        <option value="*">{t('dash.find.allFolders', { n: pool.length })}</option>
        {folders.map(f => <option key={f.folder} value={`f:${f.folder}`}>{t('dash.find.folderOption', { folder: folderLabel(f.folder), n: f.n })}</option>)}
      </select>
    </label>}
    {showOrder && <div className={`dash-seg dash-sort${canGroup ? ' is-three' : ''}`} role="group" aria-label={t('dash.find.sort')} data-on={order}>
      {orderChoices.map(k => <button type="button" key={k} aria-pressed={order === k} onClick={() => chooseOrder(k)}>{t(`dash.sort.${k}`)}</button>)}
    </div>}
  </div>;
  const createFolders = scan.scope?.folders && scan.scope.folders.length > 0
    ? scan.scope.folders
    : [...new Set(['', ...scan.drafts.map(d => d.folder ?? '')])].sort((a, b) => a.localeCompare(b));
  // A plain folder's branch heads the sidebar; a CMS has no sidebar head, so its branch stays in the line below the list.
  const git = !scan.plain && scan.scope?.kind === 'github' ? scan.scope.git : null;
  const liveView = shownView === 'mine' || shownView === 'all';
  return <main className="dash" data-view={shownView}>
    <div className="dash-head">
      <h1 id="dash-view-title" className="dash-view-title"><BragiIcon name={viewIcon} size={18} className="dash-view-icon" /><span>{heading}</span><span className="dash-view-count figures">{total}</span></h1>
      <div className="dash-head-right">
        {shownView === 'published' && published.length > 0 && <button type="button" className="q-archive q-bulk" disabled={busy} onClick={() => setBulkAsk({ slugs: published.map(d => d.slug), label: t('dash.published', { n: published.length }) })}>{t('dash.archivePublished')}</button>}
        {toolbar}
      </div>
    </div>
    {narrowed && <p className="dash-find-count" role="status">{t('dash.find.count', { n: found, total })}</p>}
    {actionError && <p className="q-notice dash-error" role="alert">{actionError}</p>}
    {lifecycleNotice && !actionError && !last && <p className="q-notice" role="status">{lifecycleNotice}</p>}
    {orient && orientRun && liveView && active && <section className="dash-orient" aria-labelledby="dash-orient-title">
      <div className="dash-orient-text">
        <h2 className="dash-orient-title" id="dash-orient-title">{t('dash.hint.heading')}</h2>
        <p className="dash-orient-note">{t('dash.hint.note')}</p>
      </div>
      <div className="dash-orient-actions">
        <a className="dash-orient-open" href={`/r/${orientRun.key}/`} onClick={open(`/r/${orientRun.key}/`)}>{t('dash.hint.title')}<span className="dash-orient-arrow" aria-hidden="true">→</span></a>
        <a className="dash-orient-target" href={`/r/${orientRun.key}/`} onClick={open(`/r/${orientRun.key}/`)}>{t('dash.hint.target', { title: orient.title })}</a>
        {onRescope && scan.scope && live.length >= PAGE && <button type="button" className="dash-orient-narrow" onClick={() => onRescope(rescopeOf(scan.scope!))}>{t('dash.hint.narrow')}</button>}
      </div>
      <button type="button" className="dash-orient-close" aria-label={t('dash.hint.dismiss')} onClick={() => { try { localStorage.setItem(HINT_KEY, '1'); } catch { /* it comes back next time, which is harmless */ } setHint(false); }}><CloseIcon /></button>
    </section>}
    {scan.drafts.length === 0 ? <div className="dash-empty">
      <p>{t('dash.emptyRoot', { root: scan.plain ? scan.scope?.root ?? '' : scan.root })}</p>
      {!scan.plain && <div className="dash-empty-hints">
        <p>{t('dash.emptyHintSubmit', { cmd: 'bragi submit <file.md>' })}</p>
        <p>{t('dash.emptyHintMore', { connect: 'bragi connect', desktop: 'node apps/editor/server.mjs --desktop' })}</p>
      </div>}
    </div>
      : narrowed && found === 0 ? <div className="dash-nomatch" role="status">
        <p>{t('dash.find.none')}</p>
        <button type="button" onClick={clear}>{t('dash.find.clear')}</button>
      </div>
      : liveView && live.length === 0 && !(shownView === 'all' && published.length) ? <p className="dash-empty">{t(scan.drafts.some(d => d.archived) ? 'dash.emptyLive' : 'dash.emptyAll')}</p>
      : !single && found === 0 ? <p className="q-empty">{t('dash.sectionEmpty')}</p>
      : sections.map(queue)}
    {scan.scope?.kind && <ScopeLine scope={scan.scope} git={git} onRescope={onRescope} />}
    {scan.scope?.limits && (scan.scope.limits.files || scan.scope.limits.deeper) && <ul className="dash-warnings" role="status">{scan.scope.limits.files && <li>{t('dash.scope.limitFiles')}</li>}{scan.scope.limits.deeper && <li>{t('dash.scope.limitDeep')}</li>}</ul>}
    {scan.warnings.length > 0 && <ul className="dash-warnings" role="status">{scan.warnings.map(w => <li key={w}>{w}</li>)}</ul>}
    {(scan.skippedFiles.length > 0 || activityLog) && <footer className="dash-foot">
      {scan.skippedFiles.length > 0 && <details className="dash-skipped">
        <summary>{t('dash.skipped', { n: scan.skippedFiles.length })}</summary>
        <p className="dash-skipped-why">{t('dash.skipped.why')}</p>
        <ul className="dash-skipped-list">{scan.skippedFiles.map(f => <li key={f}><code>{f}</code></li>)}</ul>
      </details>}
      {activityLog && <ActivityLog />}
    </footer>}
    {creating && active && <CreateDraftDialog
      folders={createFolders}
      initialFolder={q.folder ?? createFolders[0] ?? ''}
      onCancel={() => onCreateClose?.()}
      onCreated={created => {
        onCreateClose?.();
        changes.current++;
        void refresh();
        if (onOpen) onOpen(created.url); else location.assign(created.url);
      }}
    />}
    {bulkAsk && <ConfirmDialog title={t('dash.bulk.title', { n: bulkAsk.slugs.length })} note={t('dash.bulk.note')} confirm={t('dash.bulk.confirm')}
      onCancel={() => setBulkAsk(null)} onConfirm={() => { const ask = bulkAsk; setBulkAsk(null); void setArchived(ask.slugs, true, ask.label); }} />}
    {renaming && <RenameDraftDialog
      slug={renaming.slug}
      currentFilename={renaming.file ?? `${renaming.title}.md`}
      folder={renaming.folder ?? ''}
      onCancel={() => setRenaming(null)}
      onRenamed={renamed => {
        setRenaming(null);
        setLast(null);
        changes.current++;
        setLifecycleNotice(t('draft.rename.notice', { name: renamed.filename }));
        void refresh();
      }}
    />}
    {last && <div
      className="dash-toast"
      role="status"
      aria-live="polite"
      data-testid="archive-toast"
      onMouseEnter={() => setToastPaused(true)}
      onMouseLeave={() => setToastPaused(false)}
      onFocus={() => setToastPaused(true)}
      onBlur={e => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setToastPaused(false); }}
    >
      <span className="dash-toast-text">{t(last.archived ? 'dash.noticeArchived' : 'dash.noticeRestored', { label: last.label })}</span>
      <span className="dash-toast-sep" aria-hidden="true" />
      <button type="button" className="dash-toast-undo" disabled={busy} onClick={() => void setArchived(last.slugs, !last.archived, last.label, true)}>{t('action.undo')}</button>
    </div>}
  </main>;
}

// Cmd/Ctrl/Shift/Alt or a non-primary click keeps the browser's own link behavior (new tab, new window).
const newTab = (e: { button: number; metaKey: boolean; ctrlKey: boolean; shiftKey: boolean; altKey: boolean }) => e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey;

const rescopeOf = (scope: ScanScope): RescopeScope => ({ kind: scope.kind!, folders: scope.folders ?? [], ...(scope.frontmatter ? { frontmatter: scope.frontmatter } : {}) });

// What the list holds, in a line, with the way to change it. The range is the writer's own choice, so it is always said.
function ScopeLine({ scope, git, onRescope }: { scope: ScanScope; git?: GitState | null; onRescope?: (scope: RescopeScope) => void }) {
  const raw = scope.folders ?? [];
  const tops = new Set(raw.map(f => f.split('/')[0]));
  const folderSub = scope.kind === 'folder' && raw.length > 0 && raw.every(f => f !== '') && tops.size === 1 ? (raw.length === 1 ? raw[0] : [...tops][0]) : null;
  const named = scope.kind === 'obsidian' || scope.kind === 'github';
  const folders = raw.map(f => (f === '' ? t('dash.scope.top') : f));
  const list = folderSub ?? (folders.length > 2 ? t('dash.scope.more', { first: folders[0], n: folders.length - 1 }) : folders.join(t('sep')));
  const where = (folderSub || (named && folders.length)) ? t('dash.scope.line', { root: scope.root, folders: list, n: scope.count }) : t('dash.scope.whole', { root: scope.root, n: scope.count });
  return <p className="dash-scope">{where}{scope.frontmatter && t('dash.scope.fm', scope.frontmatter)}{git && <> <GitBadge git={git} /></>}{onRescope && <button type="button" className="dash-scope-change" onClick={() => onRescope(rescopeOf(scope))}>{t('dash.scope.change')}</button>}</p>;
}
