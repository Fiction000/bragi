import { useCallback, useEffect, useRef, useState, type MouseEvent, type ReactNode } from 'react';
import { t, localeTag } from './i18n';
import { BrandEmblem, BrandWordmark } from './brand-mark';
import { CloseIcon } from './close-icon';
import { BragiIcon } from './icons';
import { viewIconFor } from './icon-resolve';
import { copyHashOf, hashOf, isListView, viewCount, viewLabel, type DraftsSummary, type View } from './routes';
import { GitBadge, useWorkspaces, WorkspaceBar } from './workspaces';
import { HelpIcon } from './help';
import { typing } from './slash-find';

/** The numbers the judgments group shows; each stays at its last good read. */
export type JudgmentCounts = { proposals?: number; ledger?: number };

export type CopyCatalogSummary = {
  catalog_id: string;
  source_key: string;
  label: string;
  adapter: 'xcstrings' | 'json' | 'snapshot';
  entry_count: number;
  changed_count: number;
  blocking_count: number;
  warning_count: number;
  locales: string[];
  supports_pr: boolean;
  available: boolean;
};

type Item = { view: View; count?: number; badge?: boolean; quiet?: boolean };

const LIBRARY_STORAGE_KEY = 'bragi.side.library.open';
const readLibraryOpen = () => {
  try { return localStorage.getItem(LIBRARY_STORAGE_KEY) === '1'; } catch { return false; }
};
const writeLibraryOpen = (open: boolean) => {
  try { localStorage.setItem(LIBRARY_STORAGE_KEY, open ? '1' : '0'); } catch { /* ignore */ }
};
const isSecondaryView = (v: View) => v !== 'mine' && v !== 'proposals' && v !== 'settings';

const SidebarIcon = () => <svg viewBox="0 0 20 20" width="20" height="20" aria-hidden="true"><rect x="2.5" y="3.5" width="15" height="13" rx="2" fill="none" stroke="currentColor" strokeWidth="1.4" /><path d="M7.5 3.5v13" stroke="currentColor" strokeWidth="1.4" /></svg>;
const SearchIcon = () => <svg className="side-search-icon" viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false"><circle cx="7" cy="7" r="4.6" /><path d="M10.4 10.4 14 14" /></svg>;
const ChevronIcon = () => <svg className="side-library-chevron" viewBox="0 0 12 12" width="12" height="12" fill="none" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false"><path d="M3 4.5 6 7.5 9 4.5" /></svg>;

// Cmd/Ctrl/Shift/Alt or a non-primary click keeps the browser's own link behavior (new tab, new window).
const plainClick = (e: MouseEvent) => e.button === 0 && !e.metaKey && !e.ctrlKey && !e.shiftKey && !e.altKey;

// The wordmark: a link home (the first view of the list) when there is one, a plain mark otherwise.
// `go` lets the editor route ask before leaving unsaved changes; plain hash links do the rest.
export function BrandHome({ go, back = false, tone = 'ink' }: { go?: (hash: string) => void; back?: boolean; tone?: 'ink' | 'paper' }) {
  const lockup = <><BrandWordmark /><BrandEmblem className="masthead-brand-emblem" size={18} tone={tone} /></>;
  if (!go) return <span className="masthead-brand">{lockup}</span>;
  return <a className="masthead-brand" href="/#/" aria-label={back ? t('shell.brandHome') : undefined} onClick={e => { if (!plainClick(e)) return; e.preventDefault(); go('#/'); }}>{lockup}</a>;
}

// Primary attention inboxes (Plan C core: only what needs editing + what needs a decision)
// and secondary library items (collapsed by default under Library).
function partitionItems(drafts: DraftsSummary | undefined, ledger: boolean, counts: JudgmentCounts) {
  const c = drafts?.counts;
  const primary: Item[] = [];
  if (c) primary.push({ view: 'mine', count: viewCount('mine', c) });
  if (ledger) primary.push({ view: 'proposals', count: counts.proposals || undefined, badge: true });

  const secondaryDrafts: Item[] = !c ? [] : drafts.plain
    ? (['finished', 'all'] as const).map(view => ({ view, count: viewCount(view, c) }))
    : (['agents', 'others', 'published', 'all'] as const).filter(view => view !== 'others' || c.rest > 0).map(view => ({ view, count: viewCount(view, c) }));
  const secondaryLedger: Item[] = ledger ? [{ view: 'ledger', count: counts.ledger }] : [];
  const secondaryArchived: Item[] = [{ view: 'archived', count: c?.archived, quiet: true }];
  const foot: Item[] = [{ view: 'settings', quiet: true }];
  return { primary, secondaryDrafts, secondaryLedger, secondaryArchived, foot };
}

type Places = ReturnType<typeof useWorkspaces>;

// A plain folder's head of the sidebar: where the writer is writing, the branch and what was not sent, and New draft.
function SideHead({ places, drafts, onNew, canNew }: { places: Places; drafts: DraftsSummary; onNew: () => void; canNew: boolean }) {
  return <div className="side-head">
    <WorkspaceBar places={places} />
    {drafts.git && <p className="side-git"><GitBadge git={drafts.git} /></p>}
    <button type="button" className="side-new" disabled={!canNew} onClick={onNew}>{t('draft.new.button')}</button>
  </div>;
}

// Quiet 14px icon-only reload button; the last-loaded timestamp lives in its tooltip and accessible label.
function Synced({ at, loaded, reload }: { at: string; loaded: Date; reload?: () => Promise<unknown> }) {
  const [busy, setBusy] = useState(false);
  const running = useRef(false);
  if (!reload) return null;
  const hhmm = loaded.toLocaleTimeString(localeTag(), { hour: '2-digit', minute: '2-digit' });
  const tip = t('dash.reloadTip', { time: hhmm });
  const run = (e: MouseEvent<HTMLButtonElement>) => {
    if (e.detail > 0) e.currentTarget.blur();
    if (running.current) return;
    running.current = true;
    setBusy(true);
    void reload().catch(() => {}).finally(() => { running.current = false; setBusy(false); });
  };
  return <button type="button" className="shell-synced is-button" data-loaded-at={at} aria-busy={busy} aria-label={tip} title={tip} onClick={run}>
    <RefreshIcon />
  </button>;
}

const RefreshIcon = () => <svg className="shell-synced-icon" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false"><path d="M13.5 8a5.5 5.5 0 1 1-1.6-3.9" /><path d="M13.5 2.5v3h-3" /></svg>;

function SideItems({ view, drafts, ledger, counts, copyCatalogs, pick, places, onNew, canNew, onHelp, onSearch, loaded, libraryOpen, onToggleLibrary, drawer = false }: {
  view: View;
  drafts?: DraftsSummary;
  ledger: boolean;
  counts: JudgmentCounts;
  copyCatalogs?: CopyCatalogSummary[];
  pick: (hash: string) => void;
  places: Places;
  onNew: () => void;
  canNew: boolean;
  onHelp?: () => void;
  onSearch?: () => void;
  loaded: Date | null;
  libraryOpen: boolean;
  onToggleLibrary: () => void;
  drawer?: boolean;
}) {
  const { primary, secondaryDrafts, secondaryLedger, secondaryArchived, foot } = partitionItems(drafts, ledger, counts);
  const current = view === 'examples' ? 'ledger' : view;
  const panelId = drawer ? 'drawer-library-panel' : 'side-library-panel';
  const link = (item: Item) => <li key={item.view}><a className={`side-item${item.quiet ? ' is-quiet' : ''}`} href={`/${hashOf(item.view)}`} aria-current={item.view === current ? 'page' : undefined} data-view={item.view}
    onClick={e => { if (!plainClick(e)) return; e.preventDefault(); if (e.detail > 0) e.currentTarget.blur(); pick(hashOf(item.view)); }}>
    <BragiIcon name={viewIconFor(item.view)} size={14} className="side-icon" /><span className="side-label">{viewLabel(item.view, drafts)}</span>
    {item.count !== undefined && <span className={`${item.badge ? 'side-badge' : 'side-count'} figures`}>{item.count}</span>}
  </a></li>;
  const hasSecondary = secondaryDrafts.length > 0 || secondaryLedger.length > 0 || Boolean(copyCatalogs) || secondaryArchived.length > 0;
  const copyGroupId = drawer ? 'drawer-group-copy' : 'side-group-copy';
  return <>
    {!drawer && <div className="side-brand">
      <BrandHome go={pick} />
      {loaded && <Synced at={drafts!.scannedAt!} loaded={loaded} reload={drafts?.reload} />}
    </div>}
    {onSearch && <button type="button" className="side-search" data-testid="side-search" aria-keyshortcuts="Meta+K /" onClick={onSearch}>
      <SearchIcon />
      <span className="side-search-label">{t('side.searchPlaceholder')}</span>
      <kbd className="side-search-kbd" aria-hidden="true">⌘K</kbd>
    </button>}
    {drafts?.plain && <SideHead places={places} drafts={drafts} onNew={onNew} canNew={canNew} />}
    <div className="side-groups">
      <ul className="side-primary" aria-label={t('side.group.drafts')}>{primary.map(link)}</ul>
      {hasSecondary && <div className="side-library">
        <button type="button" className="side-library-toggle" data-testid="side-library-toggle" aria-expanded={libraryOpen} aria-controls={panelId} onClick={e => { if (e.detail > 0) e.currentTarget.blur(); onToggleLibrary(); }}>
          <ChevronIcon />
          <span className="side-library-label">{t('side.library')}</span>
        </button>
        {libraryOpen && <div id={panelId} className="side-library-panel">
          {secondaryDrafts.length > 0 && <ul>{secondaryDrafts.map(link)}</ul>}
          {secondaryLedger.length > 0 && <ul>{secondaryLedger.map(link)}</ul>}
          {copyCatalogs && <div className="side-sub">
            <div className="side-subhead" id={copyGroupId}>{t('side.group.copy')}</div>
            <ul aria-labelledby={copyGroupId}>
            {copyCatalogs.map(cat => {
              const hash = copyHashOf(cat.catalog_id);
              return <li key={cat.catalog_id}><a className="side-item" href={`/${hash}`} data-copy-catalog={cat.catalog_id}
                onClick={e => { if (!plainClick(e)) return; e.preventDefault(); if (e.detail > 0) e.currentTarget.blur(); pick(hash); }}>
                <BragiIcon name="ui-copy" size={14} className="side-icon" />
                <span className="side-label">{cat.label}</span>
                <span className="side-count figures">{cat.entry_count}</span>
              </a></li>;
            })}
            <li><a className="side-item is-quiet" href="/#/copy-demo"
              onClick={e => { if (!plainClick(e)) return; e.preventDefault(); if (e.detail > 0) e.currentTarget.blur(); pick('#/copy-demo'); }}>
              <BragiIcon name="ui-copy" size={14} className="side-icon" />
              <span className="side-label">{t('copy.demo.open')}</span>
            </a></li>
            </ul>
          </div>}
          <ul>{secondaryArchived.map(link)}</ul>
        </div>}
      </div>}
    </div>
    <div className="side-foot">
      <ul>{foot.map(link)}{onHelp && <li><button type="button" className="side-item side-help is-quiet" aria-label={t('help.open')} aria-keyshortcuts="?" onClick={onHelp}><HelpIcon /><span className="side-label">{t('help.side')}</span><kbd className="side-help-key" aria-hidden="true">?</kbd></button></li>}</ul>
    </div>
  </>;
}

// The slide-over sidebar under 1024px: a modal dialog over a scrim that keeps focus inside, closes on Esc, on the scrim and on ×,
// and hands focus back to the button that opened it.
function Drawer({ onClose, children }: { onClose: () => void; children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const root = document.documentElement;
    const overflow = root.style.overflow;
    root.style.overflow = 'hidden';
    ref.current?.querySelector<HTMLElement>('[aria-current="page"]')?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); onClose(); return; }
      if (e.key !== 'Tab' || !ref.current) return;
      const stops = [...ref.current.querySelectorAll<HTMLElement>('a[href], button:not(:disabled)')];
      const first = stops[0], last = stops.at(-1)!;
      const at = document.activeElement;
      if (!ref.current.contains(at)) { e.preventDefault(); first.focus(); }
      else if (e.shiftKey && at === first) { e.preventDefault(); last.focus(); }
      else if (!e.shiftKey && at === last) { e.preventDefault(); first.focus(); }
    };
    document.addEventListener('keydown', onKey, true);
    return () => { document.removeEventListener('keydown', onKey, true); root.style.overflow = overflow; };
  }, [onClose]);
  return <>
    <div className="drawer-scrim" aria-hidden="true" onClick={onClose} />
    <div className="drawer" role="dialog" aria-modal="true" aria-label={t('side.drawer')} id="side-drawer" ref={ref}>{children}</div>
  </>;
}

const WIDE = '(min-width: 1024px)';

export default function Shell({ view, drafts, ledger, counts, copyCatalogs, go, onNew, onHelp, onSearch, canNew = false, switchable = false, hidden, children }: {
  view: View;
  drafts?: DraftsSummary;
  ledger: boolean;
  counts: JudgmentCounts;
  copyCatalogs?: CopyCatalogSummary[];
  go: (hash: string) => void;
  onNew: () => void;
  onHelp?: () => void;
  onSearch?: () => void;
  canNew?: boolean;
  switchable?: boolean;
  hidden: boolean;
  children: ReactNode;
}) {
  const [drawer, setDrawer] = useState(false);
  const [libraryOpen, setLibraryOpen] = useState(() => readLibraryOpen() || isSecondaryView(view));
  const menu = useRef<HTMLButtonElement>(null);
  const places = useWorkspaces(switchable && Boolean(drafts?.plain) && !hidden);
  const close = useCallback(() => { setDrawer(false); menu.current?.focus(); }, []);
  const pickFromDrawer = useCallback((hash: string) => { close(); go(hash); }, [close, go]);
  const newFromDrawer = useCallback(() => { close(); onNew(); }, [close, onNew]);
  const helpFromDrawer = useCallback(() => { close(); onHelp?.(); }, [close, onHelp]);
  const searchFromDrawer = useCallback(() => { close(); onSearch?.(); }, [close, onSearch]);
  const toggleLibrary = useCallback(() => {
    setLibraryOpen(prev => {
      const next = !prev;
      writeLibraryOpen(next);
      return next;
    });
  }, []);
  // Auto-open the secondary library whenever an active route lives inside it.
  useEffect(() => {
    if (isSecondaryView(view)) setLibraryOpen(true);
  }, [view]);
  // ⌘K / Ctrl+K from non-editor views focuses search.
  useEffect(() => {
    if (hidden || !onSearch) return;
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'k') {
        if (typing(e.target) || document.querySelector('dialog[open], [role="dialog"][aria-modal="true"]')) return;
        e.preventDefault();
        onSearch();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [hidden, onSearch]);
  // Widening the window past 1024px puts the sidebar back, so an open drawer has nothing left to do.
  useEffect(() => {
    if (!drawer || typeof matchMedia !== 'function') return;
    const m = matchMedia(WIDE), on = () => { if (m.matches) setDrawer(false); };
    m.addEventListener('change', on);
    return () => m.removeEventListener('change', on);
  }, [drawer]);
  useEffect(() => { if (hidden) setDrawer(false); }, [hidden]);
  const label = viewLabel(view, drafts);
  const count = isListView(view) ? (drafts && viewCount(view, drafts.counts)) : view === 'proposals' ? counts.proposals : undefined;
  const pending = ledger ? counts.proposals ?? 0 : 0;
  const loaded = drafts?.scannedAt ? new Date(drafts.scannedAt) : null;
  return <div className="shell" style={hidden ? { display: 'none' } : undefined}>
    <header className="mhead">
      <button type="button" className="mhead-menu" ref={menu} aria-label={t('side.open')} aria-expanded={drawer} aria-controls={drawer ? 'side-drawer' : undefined} onClick={() => setDrawer(true)}><SidebarIcon /></button>
      <p className="mhead-title"><span className="mhead-label">{label}</span>{count !== undefined && count > 0 && <span className="mhead-count figures">{count}</span>}</p>
      {pending > 0 && view !== 'proposals' && <a className="mhead-pending" href={`/${hashOf('proposals')}`} onClick={e => { if (!plainClick(e)) return; e.preventDefault(); go(hashOf('proposals')); }}>
        <span className="mhead-dot" aria-hidden="true" />{t('side.pendingLink', { n: pending })}
      </a>}
    </header>
    <div className="shell-frame">
      <nav className="side" aria-label={t('side.aria')}><SideItems view={view} drafts={drafts} ledger={ledger} counts={counts} copyCatalogs={copyCatalogs} pick={go} places={places} onNew={onNew} canNew={canNew} onHelp={onHelp} onSearch={onSearch} loaded={loaded} libraryOpen={libraryOpen} onToggleLibrary={toggleLibrary} /></nav>
      <div className="shell-main">{children}</div>
    </div>
    {drawer && <Drawer onClose={close}>
      <div className="drawer-head"><BrandHome go={pickFromDrawer} /><button type="button" className="drawer-close" aria-label={t('action.close')} onClick={close}><CloseIcon /></button></div>
      <nav className="side is-drawer" aria-label={t('side.aria')}><SideItems view={view} drafts={drafts} ledger={ledger} counts={counts} copyCatalogs={copyCatalogs} pick={pickFromDrawer} places={places} onNew={newFromDrawer} canNew={canNew} onHelp={onHelp ? helpFromDrawer : undefined} onSearch={onSearch ? searchFromDrawer : undefined} loaded={loaded} libraryOpen={libraryOpen} onToggleLibrary={toggleLibrary} drawer /></nav>
      {loaded && <div className="drawer-foot"><Synced at={drafts!.scannedAt!} loaded={loaded} reload={drafts?.reload} /></div>}
    </Drawer>}
  </div>;
}
