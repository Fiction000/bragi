import { typing } from './slash-find';
import { useCallback, useEffect, useId, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type MouseEvent, type ReactNode } from 'react';
import { DEFAULT_HYGIENE, isDefaultCleanupCandidate, isInactiveDraft, recordedPrs, type ArchivedBy, type HygieneSettings, type Lifecycle } from '@wle/core/lifecycle';
import { CloseIcon } from './close-icon';
import { BragiIcon } from './icons';
import { channelIconFor, viewIconFor } from './icon-resolve';
import './dashboard.css';
import ActivityLog from './activity-log';
import { t, localeTag, type MessageKey } from './i18n';
import ja from './locales/ja';
import type { Scope as RescopeScope } from './setup';
import { getJson, failureOf, Loading, LoadError, type LoadFailure } from './load-state';
import { GitBadge, type GitState } from './workspaces';
import { EMPTY_QUERY, MAX_ROWS, PAGE, ageInfo, effectiveQuery, folderCounts, folderLabel, isNarrowed, matches, queueCounts, queueOf, sortDrafts, type ListQuery, type SortKey } from './drafts-view';
import { groupDraftsByCategory, readStoredListOrder, resolveListOrder, writeStoredListOrder, type ListOrder } from './draft-sections';
import { formatRowMeta, type RowStatusIndicator } from './row-status';
import { QUEUES, hashOf, viewCount, viewLabel, type DraftsSummary, type ListView, type QueueId } from './routes';
import { CreateDraftDialog, RenameDraftDialog, localizedDraftError, postDuplicateDraft } from './draft-lifecycle-dialogs';
import ConfirmDialog from './confirm-dialog';
import { COMPACT_HEADERS, expandRow } from './compact-rows.mjs';
import { openRunOf, targetProgressOf } from './run-selection.mjs';
import { VirtualRows } from './virtual-rows';

type Ci = { state: 'success' | 'failure' | 'pending' | 'none'; total: number; failing: string[]; pending: number };
type Gate = { verdict: 'MERGE_OK' | 'NEEDS_AUTHOR' | 'MANUAL_CHECK' | 'BLOCKED'; headSha: string | null; stale: boolean; at: string; url: string | null };
type Pr = { url: string; number: number; state: 'open' | 'merged' | 'closed' | 'unknown'; error?: string; via?: 'record' | 'report' | 'branch'; branch?: string; mergedAt?: string | null; ci?: Ci | null; gate?: Gate | null; unresolvedReviews?: number | null };
type Run = { key: string; relPath: string; selection?: 'any' | 'all'; listedAt?: string; createdBy?: 'open' | 'create' | 'submit' | 'duplicate'; targets: { id: string; title: string; finished: boolean; optional?: boolean; editedAt?: string; finishedAt?: string }[] };
type Draft = {
  slug: string; title: string; medium: string | null; stage: string; stageLabel: string; lifecycle?: Lifecycle; waitingOn: 'agent' | 'author' | 'ci' | 'none';
  openDecisions: number | null; placeholders: string[]; due: string | null; dueFrom: string | null; source: 'folder' | 'manual'; hasRepo?: boolean; prs: Pr[]; editorRuns: Run[];
  overridden: boolean; overrideStage?: string; overrideUpdatedAt?: string;
  archived: boolean; archivedBy?: ArchivedBy; archivedExplicit?: boolean; autoArchivedAt?: string;
  prUnchecked?: boolean; hasNewVersion?: boolean; aiWorking?: boolean; untouched?: boolean;
  reasons: string[]; warnings: string[];
  updatedAt?: string; lastActivityAt?: string | null; edited?: boolean; folder?: string; file?: string;
};
type ScanScope = { kind: 'obsidian' | 'github' | 'folder' | 'sample' | null; folders: string[] | null; frontmatter?: { key: string; value: string }; root: string; count: number; limits: { files: boolean; deeper: boolean }; git?: GitState | null };
// plain: a folder of the writer's own files. `signature` then names the state of those files when the list was read.
// github: 'pending' while the server is still reading the PRs in the background; the list asks again until they are in.
type Scan = {
  root: string; author: string; scannedAt: string; drafts: Draft[]; skippedFiles: string[]; warnings: string[];
  scope?: ScanScope; plain?: boolean; signature?: string; github?: 'off' | 'ok' | 'failed' | 'pending';
  hygiene?: HygieneSettings; hygieneWritable?: boolean;
};

type ArchiveEntry = { slug: string; previous: boolean | null };
type ArchiveToast = { id: number; entries: ArchiveEntry[]; archived: boolean; label: string };

const WATCH_MS = 1000;
const GITHUB_WAIT_MS = 1500;
const TOAST_MS = 6000;
const UNTOUCHED_PREVIEW_COUNT = 5;
const HINT_KEY = 'bragi.hint.review.dismissed';
const DRAFT_SNOOZE_KEY = 'bragi.hygiene.draftSnoozeUntil';
const AUTO_NOTICE_KEY = 'bragi.hygiene.autoNoticeSeen';
const hintDismissed = () => { try { return localStorage.getItem(HINT_KEY) === '1'; } catch { return false; } };
const readSnoozeUntil = () => { try { return Number(localStorage.getItem(DRAFT_SNOOZE_KEY) || '0') || 0; } catch { return 0; } };
const writeSnoozeUntil = (until: number) => { try { localStorage.setItem(DRAFT_SNOOZE_KEY, String(until)); } catch { /* ignore */ } };
const readAutoNoticeSeen = () => { try { return localStorage.getItem(AUTO_NOTICE_KEY) ?? ''; } catch { return ''; } };
const writeAutoNoticeSeen = (token: string) => { try { localStorage.setItem(AUTO_NOTICE_KEY, token); } catch { /* ignore */ } };
const safeLocalStorage = (): Storage | null => (typeof localStorage !== 'undefined' ? localStorage : null);
// Below this many drafts the whole list fits in a glance, and search, folders and sort would only be furniture.
const TOOLBAR_MIN = 8;
// The server's stage names and the default author come in Japanese; they read in the writer's language unless the settings changed them.
const STAGE_KEYS = ['writing', 'awaiting-decision', 'awaiting-confirm', 'confirmed', 'awaiting-pr', 'pr-unknown', 'gate-ci', 'merge-ready', 'published'];
const DEFAULT_AUTHOR = ja['dash.author'];
export const authorOf = (author: string) => (author === DEFAULT_AUTHOR ? t('dash.author') : author);

const slugOf = (d: Draft) => d.slug;
// A pause in typing before the text search is asked: one read per word, not per key.
const SEARCH_WAIT_MS = 80;
const openRun = (d: Draft) => openRunOf(d);

const hasOpenRecordedPr = (d: Draft) => recordedPrs(d.prs).some(p => p.state === 'open');
const needsAuthorAttention = (d: Draft) => d.stage === 'awaiting-decision' || d.stage === 'awaiting-confirm';

// Archiving only flags the article (true | false | null); response carries the prior value for exact Undo.
const postArchived = async (slug: string, archived: boolean | null): Promise<{ slug: string; archived: boolean | null; previous: boolean | null }> => {
  const r = await fetch('/api/drafts/archive', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ slug, archived }) });
  if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error ?? `HTTP ${r.status}`);
  const body = await r.json().catch(() => ({}));
  const previous: boolean | null = typeof body.previous === 'boolean' ? body.previous : null;
  return { slug, archived, previous };
};

// Which queue a section of rows is, and the data-section attribute over it.
const SECTION: Record<QueueId, { cms: string; plain: string }> = {
  draft: { cms: 'draft', plain: 'draft' },
  done: { cms: 'done', plain: 'done' },
  archived: { cms: 'archived', plain: 'archived' },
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

function SlidersIcon() {
  return <svg className="dash-display-icon" viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
    <path d="M2.5 5h3M9 5h4.5M2.5 11h7M13 11h.5" />
    <circle cx="7.25" cy="5" r="1.6" />
    <circle cx="11.25" cy="11" r="1.6" />
  </svg>;
}

function SearchIcon() {
  return <svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
    <circle cx="7" cy="7" r="4.6" />
    <path d="M10.4 10.4 14 14" />
  </svg>;
}

function DismissCheckIcon() {
  return <svg className="q-dismiss-check" viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
    <circle cx="8" cy="8" r="5.75" />
    <path d="M5.5 8.15 7.25 9.9 10.6 6.25" />
  </svg>;
}

export default function Dashboard({ view, editor = false, onOpen, onNavigate, onSummary, onFindAll, searchTick = 0, onRescope, activityLog = false, creating = false, onCreateClose, onCreatable }: {
  view: ListView | null;
  editor?: boolean;
  onOpen?: (path: string) => void;
  onNavigate?: (hash: string) => void;
  onSummary?: (summary: DraftsSummary) => void;
  onFindAll?: () => void;
  searchTick?: number;
  onRescope?: (scope: RescopeScope) => void;
  activityLog?: boolean;
  creating?: boolean;
  onCreateClose?: () => void;
  onCreatable?: (ready: boolean) => void;
}) {
  const active = view !== null && !editor;
  const [scan, setScan] = useState<Scan>();
  const [failure, setFailure] = useState<LoadFailure | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  // The last archive or restore, for the bottom undo toast.
  const [last, setLast] = useState<ArchiveToast | null>(null);
  const toastSeq = useRef(0);
  const [toastPaused, setToastPaused] = useState(false);
  // Bulk archive confirm dialog.
  const [bulkAsk, setBulkAsk] = useState<{ slugs: string[]; label: string } | null>(null);
  // Multi-select state for cleanup / bulk archiving.
  const [selectMode, setSelectMode] = useState(false);
  const [selectedSlugs, setSelectedSlugs] = useState<ReadonlySet<string>>(() => new Set());
  // Snooze timestamp for inactive draft banner & token for one-time auto-archive notice.
  const [snoozeUntil, setSnoozeUntil] = useState<number>(readSnoozeUntil);
  const [autoNoticeSeen, setAutoNoticeSeen] = useState<string>(readAutoNoticeSeen);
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
  const mainRef = useRef<HTMLElement>(null);
  const mobileSearchRef = useRef<HTMLButtonElement>(null);
  const findRef = useRef<HTMLInputElement>(null);
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchFocusSeq, setSearchFocusSeq] = useState(0);
  const searchFocusPending = useRef(false);
  const prevShownView = useRef<ListView>(view ?? 'mine');
  const [displayOpen, setDisplayOpen] = useState(false);
  const displayTriggerRef = useRef<HTMLButtonElement>(null);
  const displayMenuRef = useRef<HTMLDivElement>(null);
  const displayFocusTarget = useRef<'checked' | 'first' | 'last' | null>(null);
  const displayTriggerId = useId();
  const displayMenuId = useId();
  const shownView = view ?? 'mine';
  const text = texts[shownView] ?? '';
  const showSearchBar = searchOpen || text.trim() !== '';

  // Keep last settled GitHub PR states so background revalidation (`github: 'pending'`) never flickers rows between Drafts and Done.
  const lastGithubRef = useRef<{ root: string; bySlug: Map<string, Pick<Draft, 'prs' | 'lifecycle' | 'stage' | 'stageLabel' | 'waitingOn' | 'prUnchecked' | 'archived' | 'archivedBy' | 'autoArchivedAt'>> } | null>(null);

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
  const exitSelect = useCallback(() => {
    setSelectMode(false);
    setSelectedSlugs(new Set());
  }, []);
  useEffect(() => { exitSelect(); setDisplayOpen(false); }, [shownView, exitSelect]);
  useEffect(() => {
    if (prevShownView.current === shownView) return;
    prevShownView.current = shownView;
    if (!searchFocusPending.current) setSearchOpen((texts[shownView] ?? '').trim() !== '');
  }, [shownView, texts]);

  // `/` finds, as in most lists; it never steals a key from a field the writer is typing in, nor reaches under a dialog.
  useEffect(() => {
    if (editor) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== '/' || e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey || typing(e.target) || document.querySelector('[aria-modal="true"], dialog[open]')) return;
      if (view === null && (document.querySelector('main.ledger') || [...document.querySelectorAll('[role="search"] input')].some(input => input.getClientRects().length > 0))) return;
      if (view !== null) {
        e.preventDefault();
        setDisplayOpen(false);
        searchFocusPending.current = true;
        setSearchOpen(true);
        setSearchFocusSeq(n => n + 1);
        return;
      }
      if (!onFindAll) return;
      e.preventDefault();
      setDisplayOpen(false);
      searchFocusPending.current = true;
      setSearchOpen(true);
      setSearchFocusSeq(n => n + 1);
      onFindAll();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [editor, view, onFindAll]);
  const lastSearchTick = useRef(searchTick);
  useEffect(() => {
    if (searchTick === lastSearchTick.current) return;
    if (editor) return;
    lastSearchTick.current = searchTick;
    setDisplayOpen(false);
    searchFocusPending.current = true;
    setSearchOpen(true);
    setSearchFocusSeq(n => n + 1);
  }, [searchTick, editor]);
  const hasScan = Boolean(scan);
  useEffect(() => {
    if (editor || !view || !showSearchBar || !hasScan || !searchFocusPending.current) return;
    if (findRef.current) {
      searchFocusPending.current = false;
      findRef.current.focus();
      findRef.current.select();
    }
  }, [editor, view, showSearchBar, hasScan, searchFocusSeq]);
  useEffect(() => {
    if (!displayOpen) return;
    const menu = displayMenuRef.current;
    if (menu) {
      const items = [...menu.querySelectorAll<HTMLElement>('[role="menuitemradio"]:not(:disabled)')];
      const target = displayFocusTarget.current;
      displayFocusTarget.current = null;
      if (items.length > 0) {
        const picked = target === 'last'
          ? items.at(-1)
          : target === 'first'
            ? items[0]
            : items.find(el => el.getAttribute('aria-checked') === 'true') ?? items[0];
        picked?.focus();
      }
    }
    const onPointerDown = (e: Event) => {
      const target = e.target as HTMLElement | null;
      if (!target?.closest('.dash-display')) setDisplayOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        setDisplayOpen(false);
        displayTriggerRef.current?.focus();
      }
    };
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKey, true);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKey, true);
    };
  }, [displayOpen]);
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
          const read = await getJson<Scan>('/api/dashboard', b => Array.isArray(b.drafts), { headers: COMPACT_HEADERS });
          const expanded = read.drafts.map(d => expandRow<Draft>(d));
          let drafts = expanded;
          if (read.github === 'ok') {
            const bySlug = new Map<string, Pick<Draft, 'prs' | 'lifecycle' | 'stage' | 'stageLabel' | 'waitingOn' | 'prUnchecked' | 'archived' | 'archivedBy' | 'autoArchivedAt'>>();
            for (const d of expanded) {
              bySlug.set(d.slug, {
                prs: d.prs, lifecycle: d.lifecycle, stage: d.stage, stageLabel: d.stageLabel,
                waitingOn: d.waitingOn, prUnchecked: d.prUnchecked,
                archived: d.archived, archivedBy: d.archivedBy, autoArchivedAt: d.autoArchivedAt,
              });
            }
            lastGithubRef.current = { root: read.root, bySlug };
          } else if (read.github === 'pending' && lastGithubRef.current?.root === read.root) {
            const prevMap = lastGithubRef.current.bySlug;
            const autoEnabled = (read.hygiene?.autoArchiveDoneDays ?? null) !== null;
            drafts = expanded.map(d => {
              const prev = prevMap.get(d.slug);
              if (!prev) return d;
              // Preserve last settled GitHub state while pending to prevent rows jumping between Drafts and Done.
              const next: Draft = { ...d, prs: prev.prs, lifecycle: prev.lifecycle, stage: prev.stage, stageLabel: prev.stageLabel, waitingOn: prev.waitingOn, prUnchecked: prev.prUnchecked };
              // Also preserve PR-merge-derived auto-archive while pending unless the author manually changed archive state or disabled auto-archive.
              if (autoEnabled && prev.archived && prev.archivedBy === 'auto' && !d.archived && d.archivedExplicit === undefined) {
                next.archived = true;
                next.archivedBy = 'auto';
                if (prev.autoArchivedAt) next.autoArchivedAt = prev.autoArchivedAt;
              }
              return next;
            });
          } else if (lastGithubRef.current && lastGithubRef.current.root !== read.root) {
            lastGithubRef.current = null;
          }
          const body = { ...read, drafts };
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
  const everRead = useRef(false);
  useEffect(() => { if (active || !everRead.current) { everRead.current = true; void refresh(); } }, [active, attempt, refresh]);
  useEffect(() => {
    if (!active) return;
    let due: ReturnType<typeof setTimeout> | undefined;
    const back = () => { if (document.visibilityState !== 'visible') return; clearTimeout(due); due = setTimeout(() => void refresh(), 50); };
    window.addEventListener('focus', back);
    document.addEventListener('visibilitychange', back);
    return () => { clearTimeout(due); window.removeEventListener('focus', back); document.removeEventListener('visibilitychange', back); };
  }, [active, refresh]);
  const signature = useRef<string | undefined>(undefined);
  signature.current = scan?.signature;
  useEffect(() => {
    if (!active || !scan?.plain) return;
    let live = true, next: ReturnType<typeof setTimeout>;
    const watch = async () => {
      if (document.visibilityState === 'visible') {
        try {
          const body = await getJson<{ signature: string }>('/api/dashboard/signature', b => typeof b.signature === 'string');
          if (live && body.signature !== signature.current) await refresh();
        } catch { /* retry next turn */ }
      }
      if (live) next = setTimeout(() => void watch(), WATCH_MS);
    };
    next = setTimeout(() => void watch(), WATCH_MS);
    return () => { live = false; clearTimeout(next); };
  }, [active, scan?.plain, refresh]);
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
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape' && !document.querySelector('dialog[open], [role="dialog"][aria-modal="true"]')) { setOpenMenuSlug(null); menuTrigger.current?.focus(); } };
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKey);
    return () => { document.removeEventListener('pointerdown', onPointerDown); document.removeEventListener('keydown', onKey); };
  }, [openMenuSlug]);
  useEffect(() => { if (scan) onSummary?.({ plain: Boolean(scan.plain), author: authorOf(scan.author), counts: queueCounts(scan.drafts), scannedAt: scan.scannedAt, git: scan.scope?.kind === 'github' ? scan.scope.git ?? null : null, reload: refresh }); }, [scan, onSummary, refresh]);
  useEffect(() => { onCreatable?.(Boolean(scan) && !busy); }, [scan, busy, onCreatable]);
  useEffect(() => () => onCreatable?.(false), [onCreatable]);
  useEffect(() => {
    if (!active) { setLast(null); setToastPaused(false); }
  }, [active]);
  useEffect(() => {
    if (!last || toastPaused || busy) return;
    const id = last.id;
    const due = setTimeout(() => setLast(cur => (cur?.id === id ? null : cur)), TOAST_MS);
    return () => clearTimeout(due);
  }, [last, toastPaused, busy]);
  useEffect(() => { if (creating) { setActionError(''); setLifecycleNotice(''); } }, [creating]);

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
  }, [words, scan?.plain, scan?.root, scan?.signature]);

  const heading = viewLabel(shownView, scan && { plain: Boolean(scan.plain), author: authorOf(scan.author) });
  const viewIcon = viewIconFor(shownView);
  const bareTitlebar = <div className="dash-head titlebar"><div className="dash-head-left"><h1 className="dash-view-title titlebar-title"><BragiIcon name={viewIcon} size={14} className="dash-view-icon titlebar-icon" /><span>{heading}</span></h1></div></div>;
  if (!scan && failure) return <main className="dash">{bareTitlebar}<LoadError what={t('dash.what')} failure={failure} retrying={loading} onRetry={() => setAttempt(n => n + 1)} /></main>;
  if (!scan) return <main className="dash" aria-busy="true">{bareTitlebar}<Loading /></main>;

  const hygiene: HygieneSettings = scan.hygiene ?? DEFAULT_HYGIENE;
  const now = new Date();

  const applyArchiveBatch = async (slugs: string[], targetValue: boolean | null, label: string) => {
    setBusy(true); setActionError(''); setLifecycleNotice(''); changes.current++;
    const done: ArchiveEntry[] = [];
    const archiving = targetValue === true;
    try {
      for (const slug of slugs) {
        const res = await postArchived(slug, targetValue);
        done.push({ slug, previous: res.previous });
      }
    } catch (e) {
      setActionError(t(done.length ? (archiving ? 'dash.err.archivePartial' : 'dash.err.restorePartial') : (archiving ? 'dash.err.archive' : 'dash.err.restore'), { done: done.length, error: (e as Error).message }));
    } finally {
      changes.current++;
      const doneSet = new Set(done.map(e => e.slug));
      if (lastGithubRef.current) {
        for (const slug of doneSet) {
          const cached = lastGithubRef.current.bySlug.get(slug);
          if (cached) {
            lastGithubRef.current.bySlug.set(slug, {
              ...cached,
              archived: targetValue === true,
              archivedBy: targetValue === true ? 'author' : undefined,
              autoArchivedAt: undefined,
            });
          }
        }
      }
      setScan(s => s && {
        ...s,
        drafts: s.drafts.map(d => {
          if (!doneSet.has(d.slug)) return d;
          if (targetValue === true) return { ...d, archived: true, archivedBy: 'author', archivedExplicit: true };
          const next: Draft = { ...d, archived: false };
          delete next.archivedBy;
          delete next.autoArchivedAt;
          if (targetValue === false) next.archivedExplicit = false;
          else delete next.archivedExplicit;
          return next;
        }),
      });
      setToastPaused(false);
      setLast(done.length === 0 ? null : {
        id: ++toastSeq.current,
        entries: done,
        archived: archiving,
        label: done.length === slugs.length ? label : t('dash.partialLabel', { n: done.length }),
      });
      exitSelect();
      setBusy(false);
      void refresh();
    }
  };

  const undoLastArchive = async (toast: ArchiveToast) => {
    setBusy(true); setActionError(''); setLifecycleNotice(''); changes.current++;
    let reverted = 0;
    const remaining: ArchiveEntry[] = [];
    let firstError: Error | null = null;
    try {
      for (const entry of toast.entries) {
        try {
          await postArchived(entry.slug, entry.previous);
          reverted++;
          if (lastGithubRef.current) {
            const cached = lastGithubRef.current.bySlug.get(entry.slug);
            if (cached) {
              lastGithubRef.current.bySlug.set(entry.slug, {
                ...cached,
                archived: entry.previous === true,
                archivedBy: entry.previous === true ? 'author' : undefined,
                autoArchivedAt: undefined,
              });
            }
          }
        } catch (e) {
          if (!firstError) firstError = e as Error;
          remaining.push(entry);
        }
      }
      if (firstError) {
        const key = toast.archived
          ? (reverted > 0 ? 'dash.err.restorePartial' : 'dash.err.restore')
          : (reverted > 0 ? 'dash.err.archivePartial' : 'dash.err.archive');
        setActionError(t(key, { done: reverted, failed: remaining.length, error: firstError.message }));
      }
    } finally {
      changes.current++;
      if (remaining.length === 0) {
        setLast(null);
      } else {
        setToastPaused(false);
        setLast({
          id: ++toastSeq.current,
          entries: remaining,
          archived: toast.archived,
          label: t('dash.partialLabel', { n: remaining.length }),
        });
      }
      setBusy(false);
      void refresh();
    }
  };

  const restoreValueForHygiene = (): boolean | null => (hygiene.autoArchiveDoneDays !== null ? false : null);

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

  const untouchedDrafts = scan.plain ? sortDrafts(scan.drafts.filter(d => d.untouched && !d.archived), 'updated') : [];
  const activeDrafts = scan.drafts.filter(d => !d.archived && !d.untouched);
  const draftQueueItems = activeDrafts.filter(d => queueOf(d) === 'draft');
  const autoArchivedItems = scan.drafts.filter(d => d.archived && d.archivedBy === 'auto');
  const inactiveDrafts = draftQueueItems.filter(d => isInactiveDraft(d, hygiene, now));

  const autoNoticeToken = hygiene.autoArchiveDoneDays !== null ? `${scan.root}:${hygiene.autoArchiveDoneDays}` : '';
  const showAutoNotice = Boolean(autoNoticeToken && autoArchivedItems.length > 0 && autoNoticeSeen !== autoNoticeToken && shownView !== 'archived');
  const dismissAutoNotice = () => {
    if (autoNoticeToken) {
      writeAutoNoticeSeen(autoNoticeToken);
      setAutoNoticeSeen(autoNoticeToken);
    }
  };
  const undoAutoArchiveSetting = async () => {
    setBusy(true); setActionError('');
    try {
      const r = await fetch('/api/settings/hygiene', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ autoArchiveDoneDays: null, inactiveDraftDays: hygiene.inactiveDraftDays }),
      });
      if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error ?? `HTTP ${r.status}`);
      dismissAutoNotice();
      await refresh();
    } catch (e) {
      setActionError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const showInactiveBanner = shownView === 'mine' && !selectMode && inactiveDrafts.length > 0 && hygiene.inactiveDraftDays !== null && now.getTime() >= snoozeUntil;
  const startCleanupSelection = () => {
    const preselected = inactiveDrafts.filter(isDefaultCleanupCandidate).map(d => d.slug);
    setSelectedSlugs(new Set(preselected));
    setSelectMode(true);
  };
  const snoozeInactiveBanner = () => {
    const until = now.getTime() + 7 * 86_400_000;
    writeSnoozeUntil(until);
    setSnoozeUntil(until);
  };
  const toggleSelected = (slug: string) => {
    setSelectedSlugs(prev => {
      const next = new Set(prev);
      if (next.has(slug)) next.delete(slug); else next.add(slug);
      return next;
    });
  };

  // Folder dropdown reflects only rows that belong to the active view's non-archived/archived scope so archiving the last item in a folder resets cleanly.
  const folderPool = shownView === 'archived' ? scan.drafts.filter(d => d.archived) : scan.drafts.filter(d => !d.archived);
  const folders = folderCounts(folderPool);
  const tools = scan.drafts.length >= TOOLBAR_MIN || showSearchBar || folders.length >= 2;
  const canGroup = !scan.plain;
  const showOrder = tools || (canGroup && activeDrafts.length >= 2) || scan.drafts.length >= 2;
  const order: ListOrder = showOrder ? resolveListOrder(storedOrder, Boolean(scan.plain)) : (canGroup ? 'category' : 'updated');
  const grouped = canGroup && order === 'category';
  const flatSort: SortKey = order === 'name' ? 'name' : 'updated';
  const q: ListQuery = effectiveQuery({ ...query, text, sort: flatSort }, { toolbar: tools, folders, pills: false });
  const narrowed = isNarrowed(q);
  const searching = q.text.trim() !== '';

  const rowMatches = (d: Draft) => {
    const inBody = scan.plain && bodyHits && bodyHits.words === q.text.trim() ? bodyHits.slugs : null;
    return matches(d, q) || Boolean(inBody?.has(d.slug) && matches(d, { ...q, text: '' }));
  };

  const sortQueue = (id: QueueId, list: Draft[]): Draft[] => {
    const sorted = sortDrafts(list, flatSort);
    if (grouped) return sorted;
    if (id === 'draft') {
      // Needs attention (awaiting-decision / awaiting-confirm) above other drafts.
      return [...sorted.filter(needsAuthorAttention), ...sorted.filter(d => !needsAuthorAttention(d))];
    }
    if (id === 'done') {
      // Open recorded PRs always float to the top of Done so CI failures or merges are never missed.
      return [...sorted.filter(hasOpenRecordedPr), ...sorted.filter(d => !hasOpenRecordedPr(d))];
    }
    return sorted;
  };

  const inQueue = (id: QueueId) => {
    const list = scan.drafts.filter(d => {
      if (d.untouched && !d.archived) return false;
      return queueOf(d) === id && rowMatches(d);
    });
    return sortQueue(id, list);
  };

  // When searching outside Archive, also include matching archived drafts (tagged) and matching untouched files so nothing feels lost.
  const searchArchivedMatches = searching && shownView !== 'archived'
    ? sortDrafts(scan.drafts.filter(d => d.archived && rowMatches(d)), flatSort)
    : [];
  const searchUntouchedMatches = searching && scan.plain && shownView !== 'archived'
    ? sortDrafts(scan.drafts.filter(d => d.untouched && !d.archived && rowMatches(d)), flatSort)
    : [];
  const allUntouchedMatches = !searching && shownView === 'all' && scan.plain
    ? sortDrafts(scan.drafts.filter(d => d.untouched && !d.archived && rowMatches(d)), flatSort)
    : [];
  const filteredUntouched = !searching && shownView === 'mine' && scan.plain && q.folder !== null
    ? sortDrafts(scan.drafts.filter(d => d.untouched && !d.archived && rowMatches(d)), flatSort)
    : [];

  const sections = QUEUES[shownView].map(id => ({ id, items: inQueue(id) }));
  const visibleSelectableSlugs = new Set(
    sections.flatMap(s => s.items).filter(d => !d.archived && !d.untouched).map(d => d.slug),
  );
  const activeSelectedSlugs = [...selectedSlugs].filter(slug => visibleSelectableSlugs.has(slug));
  const found = sections.reduce((n, s) => n + s.items.length, 0) + searchArchivedMatches.length + searchUntouchedMatches.length + allUntouchedMatches.length + filteredUntouched.length;
  const counts = queueCounts(scan.drafts);
  const total = viewCount(shownView, counts);
  const doneVisible = sections.find(s => s.id === 'done')?.items ?? [];
  const author = authorOf(scan.author);
  const stageText = (d: Draft) => {
    const key = `dash.stage.${d.stage}` as MessageKey;
    return STAGE_KEYS.includes(d.stage) && d.stageLabel === (ja[key] as string).replaceAll('{author}', scan.author) ? t(key, { author }) : d.stageLabel;
  };
  const started = scan.drafts.some(d => d.edited || d.lifecycle === 'done' || d.stage === 'finished');
  const newest = sortDrafts((activeDrafts.length > 0 ? activeDrafts : untouchedDrafts).filter(d => queueOf(d) === 'draft' && openRun(d)), 'updated')[0];
  const orient = scan.scope?.kind && hint && !started && newest ? newest : undefined;
  const orientRun = orient ? openRun(orient) : undefined;
  const open = (href: string) => (e: MouseEvent) => { if (onOpen && !newTab(e)) { e.preventDefault(); onOpen(href); } };
  const single = sections.length === 1 && !searchArchivedMatches.length && !searchUntouchedMatches.length && !allUntouchedMatches.length;
  const GroupHeading = single ? 'h2' : 'h3';
  const Title = single ? (grouped ? 'h3' : 'h2') : (grouped ? 'h4' : 'h3');
  const canSelectView = shownView === 'mine' || shownView === 'done';

  const renderStatus = (status: RowStatusIndicator): ReactNode => {
    switch (status.kind) {
      case 'ai':
        return <span className="badge badge-ai" data-testid={status.testId} title={status.title}>{status.label}</span>;
      case 'unfinished':
        return <span className="badge warn badge-unfinished" data-testid={status.testId} title={status.title}>{status.label}</span>;
      case 'archived-tag':
        return <span className="badge badge-archived-tag" data-testid={status.testId} title={status.title}>{status.label}</span>;
      case 'archive-source':
        return <span className={`badge ${status.testId === 'archive-source-auto' ? 'badge-archive-auto' : 'badge-archive-manual'}`} data-testid={status.testId} title={status.title}>{status.label}</span>;
      case 'plain-state':
        return <span className={`q-state q-state-${status.variant}`} title={status.title}>{status.label}</span>;
      case 'stage':
        return <span className="q-meta-text q-status-text" title={status.title}>{status.label}</span>;
      case 'open':
        return <span className="badge" title={status.title}>{status.label}</span>;
      case 'warn':
        return <span className="badge warn" title={status.title}>{status.label}</span>;
      case 'pr':
        return <span className={`q-pr pr-${status.pr.state}`}>
          <a className="badge" href={status.pr.url} target="_blank" rel="noreferrer" title={status.title}>{status.label}</a>
          {status.ci && <span className={`badge ci-${status.ci.state}`} title={status.ci.title}>{status.ci.label}</span>}
          {status.gate && <a className={`badge gate-${status.gate.verdict}`} href={status.gate.url ?? undefined} target="_blank" rel="noreferrer" title={status.gate.title}>{status.gate.label}</a>}
          {status.unresolved && <span className="badge">{status.unresolved}</span>}
        </span>;
    }
  };

  const presentDraft = (d: Draft) => formatRowMeta({
    plain: Boolean(scan.plain),
    shownView,
    grouped,
    searching,
    rawAuthor: scan.author,
    now,
    stageText: stageText(d),
    draft: d,
  });
  const anyDesktopMenu = [
    ...sections.flatMap(s => s.items),
    ...searchArchivedMatches,
    ...searchUntouchedMatches,
    ...allUntouchedMatches,
  ].some(d => Boolean(scan.plain && !d.archived && openRun(d)) || (d.prs.length > 0 && presentDraft(d).hiddenPrLinks.length > 0));

  const row = (d: Draft) => {
    const run = openRun(d);
    const href = run ? `/r/${run.key}/` : undefined;
    const isDraft = (d.lifecycle ?? (queueOf(d) === 'done' ? 'done' : 'draft')) === 'draft';
    const isDone = (d.lifecycle ?? (queueOf(d) === 'done' ? 'done' : 'draft')) === 'done';
    const activityIso = d.lastActivityAt ?? d.updatedAt ?? null;
    const age = ageInfo(activityIso, now, { isDraft: isDraft && !d.archived && !d.untouched, inactiveDays: hygiene.inactiveDraftDays });
    const presented = presentDraft(d);
    const progress = scan.plain ? null : targetProgressOf(d);
    const resumable = scan.plain && isDone && !d.archived && href;
    const menuOpen = openMenuSlug === d.slug;
    const canManage = Boolean(scan.plain && !d.archived && run);
    const hiddenPrs = presented.hiddenPrLinks;
    const hasDesktopMenu = canManage || hiddenPrs.length > 0;
    const menuArchive = !d.archived;
    const selectable = selectMode && canSelectView && !d.archived && !d.untouched;
    const checked = selectedSlugs.has(d.slug);
    const hiddenNotesTooltip = !presented.status && presented.tooltipNotes.length > 0
      ? presented.tooltipNotes.join('\n')
      : undefined;
    const noRunTitle = hiddenNotesTooltip ? `${t('dash.noRun')}\n${hiddenNotesTooltip}` : t('dash.noRun');
    return <li className={`q-row${href ? ' q-openable' : ''}${menuOpen ? ' is-menu-open' : ''}${checked ? ' is-selected' : ''}`} key={d.slug} data-slug={d.slug} data-waiting={d.waitingOn} data-stage={d.stage} data-lifecycle={isDone ? 'done' : 'draft'}>
      {selectable ? <label className="q-select-cell">
        <input type="checkbox" className="q-select-box" checked={checked} aria-label={t('clean.selectAria', { title: d.title })} onChange={() => toggleSelected(d.slug)} />
      </label> : !d.archived ? <span className="q-lead">
        <button
          type="button"
          className="q-dismiss"
          disabled={busy}
          aria-label={t('dash.archiveAria', { title: d.title })}
          title={t('dash.archive')}
          onClick={e => { e.preventDefault(); e.stopPropagation(); void applyArchiveBatch([d.slug], true, t('dash.quoteTitle', { title: d.title })); }}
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
        <Title className="q-title">{href ? <a className="open" href={href} title={hiddenNotesTooltip} onClick={open(href)}>{d.title}</a> : <span title={noRunTitle}>{d.title}</span>}</Title>
        {presented.hasInlineMeta && <p className="q-meta">
          {presented.folder ? <span className="q-folder">{presented.folder}</span> : null}
          {presented.contextParts.length > 0 && <span className="q-meta-text" title={presented.contextTitle}>{presented.contextParts.join(t('sep'))}</span>}
          {presented.status && renderStatus(presented.status)}
          {presented.newVersionTag && <span className="badge badge-new-version" data-testid={presented.newVersionTag.testId}>{presented.newVersionTag.label}</span>}
        </p>}
      </div>
      <div className="q-row-end">
        {resumable && <a className="q-resume" href={href} aria-label={t('dash.row.resumeAria', { title: d.title })} onClick={open(href)}>{t('dash.row.resume')}</a>}
        {d.archived && <button type="button" className="q-archive" disabled={busy} aria-label={t('dash.restoreAria', { title: d.title })} onClick={e => { e.preventDefault(); e.stopPropagation(); void applyArchiveBatch([d.slug], restoreValueForHygiene(), t('dash.quoteTitle', { title: d.title })); }}>{t('dash.restore')}</button>}
        {progress && <span className="q-progress figures" data-testid="draft-progress">{progress.done}/{progress.total}</span>}
        {(hasDesktopMenu || menuArchive) && <div className={`row-menu q-row-menu${hasDesktopMenu ? '' : ' is-phone-only'}`}>
          <button type="button" className="row-menu-trigger q-row-menu-trigger" disabled={busy} aria-label={t('draft.rowActions', { title: d.title })} aria-haspopup="menu" aria-expanded={menuOpen} onClick={e => { menuTrigger.current = e.currentTarget; setOpenMenuSlug(menuOpen ? null : d.slug); }}>⋯</button>
          {menuOpen && <div className="row-menu-list" role="menu" aria-label={t('draft.rowActions', { title: d.title })} ref={focusFirstItem} onKeyDown={menuKeys}>
            {hiddenPrs.map(p => <a
              key={p.url}
              role="menuitem"
              href={p.url}
              target="_blank"
              rel="noreferrer"
              title={p.error || undefined}
              onClick={() => setOpenMenuSlug(null)}
            >{t('dash.pr.openLink', { n: p.number })}</a>)}
            {canManage && <button type="button" role="menuitem" onClick={() => { setOpenMenuSlug(null); setActionError(''); setLifecycleNotice(''); setRenaming(d); }}>{t('draft.rename.action')}</button>}
            {canManage && <button type="button" role="menuitem" onClick={() => { setOpenMenuSlug(null); void duplicateRow(d); }}>{t('draft.duplicate.action')}</button>}
            {menuArchive && <button type="button" role="menuitem" className="q-menu-archive" aria-label={t('dash.archiveAria', { title: d.title })} onClick={() => { setOpenMenuSlug(null); void applyArchiveBatch([d.slug], true, t('dash.quoteTitle', { title: d.title })); }}>{t('dash.archive')}</button>}
          </div>}
        </div>}
        {anyDesktopMenu && !hasDesktopMenu && <span className="q-row-menu-spacer" aria-hidden="true" />}
        {activityIso
          ? <time className={`q-time figures${age.tone === 'muted' ? ' is-muted' : age.tone === 'stale' ? ' is-stale' : ''}`} dateTime={activityIso} title={age.title ?? t('dash.updatedTitle', { date: new Date(activityIso).toLocaleString(localeTag()) })}>{age.label}</time>
          : <span className="q-time is-muted">{age.label}</span>}
      </div>
    </li>;
  };

  const page = (id: string, items: Draft[], stagger = false) => {
    const key = `${shownView}:${id}`;
    const limit = limits[key] ?? PAGE;
    const left = items.length - limit;
    return <>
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
  const sectionLabel = (id: QueueId) => viewLabel(id === 'draft' ? 'mine' : id === 'done' ? 'done' : 'archived', { plain: Boolean(scan.plain), author });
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
            <BragiIcon name={channelIconFor(group.key)} size={13} className="q-group-icon" />
            <span className="q-group-name">{group.label}</span>
            <span className="q-group-count figures">{group.items.length}</span>
          </button>
        </GroupHeading>
        {!collapsed && <div id={panelId} className="q-group-body">{page(`${id}:${group.key}`, group.items, true)}</div>}
      </div>;
    });
  };

  const queue = ({ id, items }: { id: QueueId; items: Draft[] }) => single
    ? <section className={`q-section q-${sectionId(id)}`} aria-labelledby="dash-view-title" data-section={sectionId(id)} key={id}>
      {items.length ? renderQueueBody(id, items) : <p className="q-empty">{t('dash.sectionEmpty')}</p>}
    </section>
    : items.length > 0 && <section className={`q-section q-${sectionId(id)}`} aria-labelledby={`q-${id}`} data-section={sectionId(id)} key={id}>
      <h2 id={`q-${id}`}>{sectionLabel(id)}<span className="q-count figures">{items.length}</span></h2>
      {renderQueueBody(id, items)}
    </section>;

  const closeSearchBar = () => {
    setSearchOpen(false);
    requestAnimationFrame(() => {
      const mobileTrigger = mobileSearchRef.current;
      if (mobileTrigger && mobileTrigger.getClientRects().length > 0) {
        mobileTrigger.focus();
        return;
      }
      const sideTrigger = document.querySelector<HTMLElement>('.shell-frame > nav.side [data-testid="side-search"]');
      if (sideTrigger && sideTrigger.getClientRects().length > 0) {
        sideTrigger.focus();
        return;
      }
      mainRef.current?.focus();
    });
  };
  const openMobileSearch = () => {
    setDisplayOpen(false);
    searchFocusPending.current = true;
    setSearchOpen(true);
    setSearchFocusSeq(n => n + 1);
  };
  const clear = () => { setSearchOpen(true); narrow({ text: '', folder: null }); findRef.current?.focus(); };
  const orderChoices: readonly ListOrder[] = canGroup ? ['category', 'updated', 'name'] : ['updated', 'name'];
  const onDisplayMenuKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (e.key === 'Tab') {
      setDisplayOpen(false);
      return;
    }
    const items = [...e.currentTarget.querySelectorAll<HTMLElement>('[role="menuitemradio"]:not(:disabled)')];
    if (!items.length) return;
    const at = items.indexOf(document.activeElement as HTMLElement);
    const next = e.key === 'ArrowDown'
      ? (at + 1) % items.length
      : e.key === 'ArrowUp'
        ? (at - 1 + items.length) % items.length
        : e.key === 'Home'
          ? 0
          : e.key === 'End'
            ? items.length - 1
            : -1;
    if (next < 0) return;
    e.preventDefault();
    items[next].focus();
  };
  const onDisplayTriggerKeyDown = (e: ReactKeyboardEvent<HTMLButtonElement>) => {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      displayFocusTarget.current = 'first';
      setDisplayOpen(true);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      displayFocusTarget.current = 'last';
      setDisplayOpen(true);
    }
  };
  const pickOrder = (next: ListOrder) => {
    chooseOrder(next);
    setDisplayOpen(false);
    displayTriggerRef.current?.focus();
  };
  const toolbar: ReactNode = (folders.length >= 2 || showOrder) && <div className="dash-tools">
    {folders.length >= 2 && <label className="dash-folder">
      <span className="sr-only">{t('dash.find.folder')}</span>
      <select value={q.folder === null ? '*' : `f:${q.folder}`} onChange={e => narrow({ folder: e.target.value === '*' ? null : e.target.value.slice(2) })}>
        <option value="*">{t('dash.find.allFolders', { n: folderPool.length })}</option>
        {folders.map(f => <option key={f.folder} value={`f:${f.folder}`}>{t('dash.find.folderOption', { folder: folderLabel(f.folder), n: f.n })}</option>)}
      </select>
    </label>}
    {showOrder && <div className="dash-display">
      <button
        ref={displayTriggerRef}
        id={displayTriggerId}
        type="button"
        className="dash-display-trigger"
        data-testid="dash-display-trigger"
        aria-haspopup="menu"
        aria-expanded={displayOpen}
        aria-controls={displayOpen ? displayMenuId : undefined}
        onKeyDown={onDisplayTriggerKeyDown}
        onClick={() => {
          if (!displayOpen) displayFocusTarget.current = 'checked';
          setDisplayOpen(open => !open);
        }}
      >
        <SlidersIcon />
        <span>{t('dash.display.button')}</span>
      </button>
      {displayOpen && <div
        ref={displayMenuRef}
        id={displayMenuId}
        className="dash-display-menu"
        data-testid="dash-display-menu"
        role="menu"
        aria-labelledby={displayTriggerId}
        onKeyDown={onDisplayMenuKeyDown}
      >
        <div role="group" aria-label={t('dash.find.sort')}>
          <div className="dash-display-heading" aria-hidden="true">{t('dash.find.sort')}</div>
          {orderChoices.map(k => <button
            type="button"
            key={k}
            role="menuitemradio"
            aria-checked={order === k}
            onClick={() => pickOrder(k)}
          >{t(`dash.sort.${k}`)}</button>)}
        </div>
      </div>}
    </div>}
  </div>;
  const createFolders = scan.scope?.folders && scan.scope.folders.length > 0
    ? scan.scope.folders
    : [...new Set(['', ...scan.drafts.map(d => d.folder ?? '')])].sort((a, b) => a.localeCompare(b));
  const git = !scan.plain && scan.scope?.kind === 'github' ? scan.scope.git : null;
  const liveView = shownView === 'mine' || shownView === 'all';
  const showUntouchedSection = shownView === 'mine' && !narrowed && scan.plain && untouchedDrafts.length > 0;
  const selectableCount = shownView === 'mine' ? draftQueueItems.length : shownView === 'done' ? doneVisible.length : 0;

  return <main ref={mainRef} tabIndex={-1} className="dash" data-view={shownView}>
    <div className="dash-head titlebar">
      <div className="dash-head-left">
        <h1 id="dash-view-title" className="dash-view-title titlebar-title">
          <BragiIcon name={viewIcon} size={14} className="dash-view-icon titlebar-icon" />
          <span>{heading}</span>
          {shownView !== 'done' && <span className="dash-view-count titlebar-count figures">{total}</span>}
        </h1>
      </div>
      <button
        ref={mobileSearchRef}
        type="button"
        className="dash-mobile-search"
        data-testid="dash-mobile-search"
        aria-label={t('side.searchPlaceholder')}
        aria-expanded={showSearchBar}
        onClick={openMobileSearch}
      ><SearchIcon /></button>
      <div className="dash-head-right">
        {canSelectView && selectableCount > 0 && !selectMode && <button type="button" className="q-archive q-select-toggle" data-testid="select-mode-toggle" disabled={busy} onClick={() => setSelectMode(true)}>{t('clean.select')}</button>}
        {shownView === 'done' && doneVisible.length > 0 && !selectMode && <button type="button" className="q-archive q-bulk" data-testid="archive-all-done" disabled={busy} onClick={() => setBulkAsk({ slugs: doneVisible.map(d => d.slug), label: t('clean.doneLabel', { n: doneVisible.length }) })}>{t('clean.archiveDone')}</button>}
        {toolbar}
      </div>
    </div>
    {showSearchBar && <div className="dash-search-bar" role="search" data-testid="dash-search-bar">
      <label className="dash-find">
        <svg className="dash-find-icon" viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><circle cx="7" cy="7" r="4.6" fill="none" stroke="currentColor" strokeWidth="1.25" /><path d="M10.4 10.4 14 14" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" /></svg>
        <span className="sr-only">{t('dash.find.label')}</span>
        <input ref={findRef} type="search" value={text} placeholder={t('dash.find.placeholder')} aria-keyshortcuts="/" autoComplete="off" spellCheck={false}
          onFocus={() => setSearchOpen(true)}
          onChange={e => { setSearchOpen(true); narrow({ text: e.target.value }); }}
          onKeyDown={e => {
            if (e.key === 'Escape') {
              e.preventDefault();
              if (text) { setSearchOpen(true); narrow({ text: '' }); }
              else closeSearchBar();
            }
          }} />
        {text && <button type="button" className="ledger-find-clear" aria-label={t('ledger.find.clearText')} onClick={() => { setSearchOpen(true); narrow({ text: '' }); findRef.current?.focus(); }}><CloseIcon /></button>}
      </label>
      <button type="button" className="dash-search-close" aria-label={t('action.close')} onClick={() => { narrow({ text: '' }); closeSearchBar(); }}><CloseIcon /></button>
    </div>}
    {selectMode && canSelectView && <div className="dash-select-bar" role="region" aria-label={t('clean.review')} data-testid="select-bar">
      <button type="button" className="btn-primary dash-select-archive" data-testid="archive-selected" disabled={busy || activeSelectedSlugs.length === 0} onClick={() => { const slugs = [...activeSelectedSlugs]; void applyArchiveBatch(slugs, true, t('dash.partialLabel', { n: slugs.length })); }}>
        {t('clean.archive', { n: activeSelectedSlugs.length })}
      </button>
      <button type="button" className="btn-quiet dash-select-cancel" onClick={exitSelect}>{t('clean.cancel')}</button>
    </div>}
    {showAutoNotice && <div className="dash-banner dash-banner-auto" role="status" data-testid="auto-archive-notice">
      <span className="dash-banner-text">{t('auto.moved', { n: autoArchivedItems.length })}</span>
      <div className="dash-banner-actions">
        <button type="button" className="dash-banner-btn" onClick={() => { dismissAutoNotice(); if (onNavigate) onNavigate(hashOf('archived')); else location.hash = hashOf('archived'); }}>{t('auto.show')}</button>
        {scan.hygieneWritable && <button type="button" className="dash-banner-btn" disabled={busy} onClick={() => void undoAutoArchiveSetting()}>{t('auto.undo')}</button>}
        <button type="button" className="dash-banner-close" aria-label={t('action.close')} onClick={dismissAutoNotice}><CloseIcon /></button>
      </div>
    </div>}
    {showInactiveBanner && <div className="dash-banner dash-banner-inactive" role="status" data-testid="inactive-drafts-banner">
      <span className="dash-banner-text">{t('clean.bannerDraft', { days: hygiene.inactiveDraftDays!, n: inactiveDrafts.length })}</span>
      <div className="dash-banner-actions">
        <button type="button" className="dash-banner-btn is-primary" data-testid="inactive-review-btn" onClick={startCleanupSelection}>{t('clean.review')}</button>
        <button type="button" className="dash-banner-btn" data-testid="inactive-snooze-btn" onClick={snoozeInactiveBanner}>{t('clean.later')}</button>
      </div>
    </div>}
    {narrowed && <p className="dash-find-count" role="status">{t('dash.find.count', { n: found, total: searching ? scan.drafts.length : total })}</p>}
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
        {onRescope && scan.scope && activeDrafts.length >= PAGE && <button type="button" className="dash-orient-narrow" onClick={() => onRescope(rescopeOf(scan.scope!))}>{t('dash.hint.narrow')}</button>}
      </div>
      <button type="button" className="dash-orient-close" aria-label={t('dash.hint.dismiss')} onClick={() => { try { localStorage.setItem(HINT_KEY, '1'); } catch { /* harmless */ } setHint(false); }}><CloseIcon /></button>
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
      : liveView && activeDrafts.length === 0 && !showUntouchedSection && !searching && !allUntouchedMatches.length ? <p className="dash-empty">{t(scan.drafts.some(d => d.archived) ? 'dash.emptyLive' : 'dash.emptyAll')}</p>
      : !single && found === 0 && !showUntouchedSection ? <p className="q-empty">{t('dash.sectionEmpty')}</p>
      : <>
        {!(showUntouchedSection && sections.every(s => s.items.length === 0)) && sections.map(queue)}
        {searchArchivedMatches.length > 0 && <section className="q-section q-archived" aria-labelledby="q-search-archived" data-section="archived" data-testid="search-archived-section">
          <h2 id="q-search-archived">{t('side.archived')}<span className="q-count figures">{searchArchivedMatches.length}</span></h2>
          {page('search-archived', searchArchivedMatches, false)}
        </section>}
        {searchUntouchedMatches.length > 0 && <section className="q-section q-untouched" aria-labelledby="q-search-untouched" data-section="untouched">
          <h2 id="q-search-untouched">{t('files.untouched')}<span className="q-count figures">{searchUntouchedMatches.length}</span></h2>
          {page('search-untouched', searchUntouchedMatches, false)}
        </section>}
        {allUntouchedMatches.length > 0 && <section className="q-section q-untouched" aria-labelledby="q-all-untouched" data-section="untouched">
          <h2 id="q-all-untouched">{t('files.untouched')}<span className="q-count figures">{allUntouchedMatches.length}</span></h2>
          {page('all-untouched', allUntouchedMatches, false)}
        </section>}
        {filteredUntouched.length > 0 && <section className="q-section q-untouched" aria-labelledby="q-filtered-untouched" data-section="untouched">
          <h2 id="q-filtered-untouched">{t('files.untouched')}<span className="q-count figures">{filteredUntouched.length}</span></h2>
          {page('filtered-untouched', filteredUntouched, false)}
        </section>}
        {showUntouchedSection && <section className="q-section q-untouched" aria-labelledby="q-untouched-head" data-section="untouched" data-testid="untouched-files">
          <div className="q-untouched-head">
            <h2 id="q-untouched-head">{t('files.untouched')}<span className="q-count figures">{untouchedDrafts.length}</span></h2>
            {untouchedDrafts.length > UNTOUCHED_PREVIEW_COUNT && <a className="q-untouched-all" href={`/${hashOf('all')}`} onClick={e => { if (onNavigate && !newTab(e)) { e.preventDefault(); onNavigate(hashOf('all')); } }}>{t('files.untouchedAll')}</a>}
          </div>
          <ul>{untouchedDrafts.slice(0, UNTOUCHED_PREVIEW_COUNT).map(row)}</ul>
        </section>}
      </>}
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
      onCancel={() => setBulkAsk(null)} onConfirm={() => { const ask = bulkAsk; setBulkAsk(null); void applyArchiveBatch(ask.slugs, true, ask.label); }} />}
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
      <button type="button" className="dash-toast-undo" disabled={busy} onClick={() => void undoLastArchive(last)}>{t('action.undo')}</button>
    </div>}
  </main>;
}

// Cmd/Ctrl/Shift/Alt or a non-primary click keeps the browser's own link behavior (new tab, new window).
const newTab = (e: { button: number; metaKey: boolean; ctrlKey: boolean; shiftKey: boolean; altKey: boolean }) => e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey;

const rescopeOf = (scope: ScanScope): RescopeScope => ({ kind: scope.kind!, folders: scope.folders ?? [], ...(scope.frontmatter ? { frontmatter: scope.frontmatter } : {}) });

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
