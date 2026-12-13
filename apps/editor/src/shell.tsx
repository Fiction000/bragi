import { useCallback, useEffect, useRef, useState, type MouseEvent, type ReactNode } from 'react';
import { t, localeTag } from './i18n';
import { BrandEmblem, BrandWordmark } from './brand-mark';
import { CloseIcon } from './close-icon';
import { copyHashOf, hashOf, isListView, viewCount, viewLabel, type DraftsSummary, type View } from './routes';
import { GitBadge, useWorkspaces, WorkspaceBar } from './workspaces';
import { HelpIcon } from './help';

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

type Item = { view: View; count?: number; badge?: boolean; quiet?: boolean; gear?: boolean };

const Gear = () => <svg className="shell-gear" viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><path fill="none" stroke="currentColor" strokeWidth="1.2" strokeLinejoin="round" d="M6.7 1.5h2.6l.4 1.7 1.2.7 1.7-.5 1.3 2.2-1.3 1.2v1.4l1.3 1.2-1.3 2.2-1.7-.5-1.2.7-.4 1.7H6.7l-.4-1.7-1.2-.7-1.7.5-1.3-2.2 1.3-1.2V6.8L2.1 5.6l1.3-2.2 1.7.5 1.2-.7z" /><circle cx="8" cy="8" r="2" fill="none" stroke="currentColor" strokeWidth="1.2" /></svg>;
const SidebarIcon = () => <svg viewBox="0 0 20 20" width="20" height="20" aria-hidden="true"><rect x="2.5" y="3.5" width="15" height="13" rx="2" fill="none" stroke="currentColor" strokeWidth="1.4" /><path d="M7.5 3.5v13" stroke="currentColor" strokeWidth="1.4" /></svg>;

// Cmd/Ctrl/Shift/Alt or a non-primary click keeps the browser's own link behavior (new tab, new window).
const plainClick = (e: MouseEvent) => e.button === 0 && !e.metaKey && !e.ctrlKey && !e.shiftKey && !e.altKey;

// The wordmark in a masthead: a link home (the first view of the list) when there is one, a plain mark otherwise.
// `go` lets the editor route ask before leaving unsaved changes; plain hash links do the rest.
// The emblem is the narrow editor's stand-in for the wordmark; shell.css shows one of the two.
export function BrandHome({ go, back = false }: { go?: (hash: string) => void; back?: boolean }) {
  const lockup = <><BrandWordmark /><BrandEmblem className="masthead-brand-emblem" size={20} tone="paper" /></>;
  if (!go) return <span className="masthead-brand">{lockup}</span>;
  return <a className="masthead-brand" href="/#/" aria-label={back ? t('shell.brandHome') : undefined} onClick={e => { if (!plainClick(e)) return; e.preventDefault(); go('#/'); }}>{lockup}</a>;
}

// The items, in the sidebar's order: the drafts queues (a plain folder has three), the judgments while there is a ledger,
// and at the foot what was put away and Settings. The rest-of-the-queue item appears only while it holds something.
function groups(drafts: DraftsSummary | undefined, ledger: boolean, counts: JudgmentCounts) {
  const c = drafts?.counts;
  const draftItems: Item[] = !c ? [] : drafts.plain
    ? (['mine', 'finished', 'all'] as const).map(view => ({ view, count: viewCount(view, c) }))
    : (['mine', 'agents', 'others', 'published', 'all'] as const).filter(view => view !== 'others' || c.rest > 0).map(view => ({ view, count: viewCount(view, c) }));
  const judgments: Item[] | null = ledger ? [{ view: 'proposals', count: counts.proposals || undefined, badge: true }, { view: 'ledger', count: counts.ledger }] : null;
  const foot: Item[] = [{ view: 'archived', count: c?.archived, quiet: true }, { view: 'settings', gear: true }];
  return { draftItems, judgments, foot };
}

type Places = ReturnType<typeof useWorkspaces>;

// A plain folder's head of the sidebar (Figma IA-5): where the writer is writing, the branch and what was not sent, and New draft.
// The button is the screen's one black; shell.css steps it down to an outline while the view shows a black of its own.
function SideHead({ places, drafts, onNew, canNew }: { places: Places; drafts: DraftsSummary; onNew: () => void; canNew: boolean }) {
  return <div className="side-head">
    <WorkspaceBar places={places} />
    {drafts.git && <p className="side-git"><GitBadge git={drafts.git} /></p>}
    <button type="button" className="side-new" disabled={!canNew} onClick={onNew}>{t('draft.new.button')}</button>
  </div>;
}

function SideItems({ view, drafts, ledger, counts, copyCatalogs, pick, places, onNew, canNew, onHelp, drawer = false }: { view: View; drafts?: DraftsSummary; ledger: boolean; counts: JudgmentCounts; copyCatalogs?: CopyCatalogSummary[]; pick: (hash: string) => void; places: Places; onNew: () => void; canNew: boolean; onHelp?: () => void; drawer?: boolean }) {
  const { draftItems, judgments, foot } = groups(drafts, ledger, counts);
  const current = view === 'examples' ? 'ledger' : view;
  const link = (item: Item) => <li key={item.view}><a className={`side-item${item.quiet ? ' is-quiet' : ''}`} href={`/${hashOf(item.view)}`} aria-current={item.view === current ? 'page' : undefined} data-view={item.view}
    onClick={e => { if (!plainClick(e)) return; e.preventDefault(); pick(hashOf(item.view)); }}>
    {item.gear && <Gear />}<span className="side-label">{viewLabel(item.view, drafts)}</span>
    {item.count !== undefined && <span className={`${item.badge ? 'side-badge' : 'side-count'} figures`}>{item.count}</span>}
  </a></li>;
  return <>
    {drafts?.plain && <SideHead places={places} drafts={drafts} onNew={onNew} canNew={canNew} />}
    <div className="side-groups">
      <p className="side-group" id={drawer ? 'drawer-group-drafts' : 'side-group-drafts'}>{t('side.group.drafts')}</p>
      <ul aria-labelledby={drawer ? 'drawer-group-drafts' : 'side-group-drafts'}>{draftItems.map(link)}</ul>
      {judgments && <>
        <p className="side-group" id={drawer ? 'drawer-group-judgments' : 'side-group-judgments'}>{t('side.group.judgments')}</p>
        <ul aria-labelledby={drawer ? 'drawer-group-judgments' : 'side-group-judgments'}>{judgments.map(link)}</ul>
      </>}
      {copyCatalogs && <>
        <p className="side-group" id={drawer ? 'drawer-group-copy' : 'side-group-copy'}>{t('side.group.copy')}</p>
        <ul aria-labelledby={drawer ? 'drawer-group-copy' : 'side-group-copy'}>
          {copyCatalogs.map(cat => {
            const hash = copyHashOf(cat.catalog_id);
            return <li key={cat.catalog_id}><a className="side-item" href={`/${hash}`} data-copy-catalog={cat.catalog_id}
              onClick={e => { if (!plainClick(e)) return; e.preventDefault(); pick(hash); }}>
              <span className="side-label">{cat.label}</span>
              <span className="side-count figures">{cat.entry_count}</span>
            </a></li>;
          })}
          <li><a className="side-item is-quiet" href="/#/copy-demo"
            onClick={e => { if (!plainClick(e)) return; e.preventDefault(); pick('#/copy-demo'); }}>
            <span className="side-label">{t('copy.demo.open')}</span>
          </a></li>
        </ul>
      </>}
    </div>
    <div className="side-foot">
      <ul>{foot.map(link)}{onHelp && <li><button type="button" className="side-item side-help is-quiet" aria-label={t('help.open')} aria-keyshortcuts="?" onClick={onHelp}><HelpIcon /><span className="side-label">{t('help.side')}</span><kbd className="side-help-key" aria-hidden="true">?</kbd></button></li>}</ul>
      {/* `/` finds in the ledger's own tab there, and in the drafts everywhere else. */}
      {!drawer && <p className="side-find"><kbd aria-hidden="true">/</kbd>{t(view === 'ledger' ? 'side.findHintLedger' : view === 'examples' ? 'side.findHintExamples' : 'side.findHint')}</p>}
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

// The frame for every page but the editor: the 60px obsidian masthead, and under it a 232px sidebar beside the one view it picked.
// Under 1024px the masthead and the sidebar give way to a 56px header (menu, the view and its count, and the waiting candidates)
// whose menu opens the same items in a drawer. While an article is open the whole frame stays mounted but hidden, so the list
// keeps its place. (The editor has its own masthead in view.tsx; it uses BrandHome and the same bar styles.)
// A plain folder heads the sidebar with its place, its branch and New draft (`onNew`, off until `canNew`); `switchable` reads the recent places.
// The time the list was read, and a way to read it again. Without a list mounted there is nothing to reload, so it is only the time.
function Synced({ at, loaded, reload }: { at: string; loaded: Date; reload?: () => Promise<unknown> }) {
  const [busy, setBusy] = useState(false);
  // Two quick presses start one read: the state is not set until the next render, the ref is set at once.
  const running = useRef(false);
  const time = <time dateTime={at}>{t('dash.loadedAt', { date: loaded.toLocaleTimeString(localeTag(), { hour: '2-digit', minute: '2-digit' }) })}</time>;
  const full = t('dash.loadedAt', { date: loaded.toLocaleString(localeTag()) });
  if (!reload) return <span className="shell-synced" title={full}>{time}</span>;
  // The list shows its own read failure; here a rejected reload only ends the busy state.
  const run = () => { if (running.current) return; running.current = true; setBusy(true); void reload().catch(() => {}).finally(() => { running.current = false; setBusy(false); }); };
  return <button type="button" className="shell-synced is-button" aria-busy={busy} title={full} onClick={run}>
    <RefreshIcon />{busy ? <span>{t('dash.reloading')}</span> : time}<span className="sr-only">{t('dash.reload')}</span>
  </button>;
}

const RefreshIcon = () => <svg className="shell-synced-icon" width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" aria-hidden="true"><path d="M13.5 8a5.5 5.5 0 1 1-1.6-3.9" /><path d="M13.5 2.5v3h-3" /></svg>;

export default function Shell({ view, drafts, ledger, counts, copyCatalogs, go, onNew, onHelp, canNew = false, switchable = false, hidden, children }: { view: View; drafts?: DraftsSummary; ledger: boolean; counts: JudgmentCounts; copyCatalogs?: CopyCatalogSummary[]; go: (hash: string) => void; onNew: () => void; onHelp?: () => void; canNew?: boolean; switchable?: boolean; hidden: boolean; children: ReactNode }) {
  const [drawer, setDrawer] = useState(false);
  const menu = useRef<HTMLButtonElement>(null);
  const places = useWorkspaces(switchable && Boolean(drafts?.plain) && !hidden);
  const close = useCallback(() => { setDrawer(false); menu.current?.focus(); }, []);
  const pickFromDrawer = useCallback((hash: string) => { close(); go(hash); }, [close, go]);
  const newFromDrawer = useCallback(() => { close(); onNew(); }, [close, onNew]);
  const helpFromDrawer = useCallback(() => { close(); onHelp?.(); }, [close, onHelp]);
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
    <header className="shell-masthead">
      <BrandHome go={go} />
      {loaded && <Synced at={drafts!.scannedAt!} loaded={loaded} reload={drafts?.reload} />}
    </header>
    <header className="mhead">
      <button type="button" className="mhead-menu" ref={menu} aria-label={t('side.open')} aria-expanded={drawer} aria-controls={drawer ? 'side-drawer' : undefined} onClick={() => setDrawer(true)}><SidebarIcon /></button>
      <p className="mhead-title"><span className="mhead-label">{label}</span>{count !== undefined && count > 0 && <span className="mhead-count figures">{count}</span>}</p>
      {pending > 0 && view !== 'proposals' && <a className="mhead-pending" href={`/${hashOf('proposals')}`} onClick={e => { if (!plainClick(e)) return; e.preventDefault(); go(hashOf('proposals')); }}>
        <span className="mhead-dot" aria-hidden="true" />{t('side.pendingLink', { n: pending })}
      </a>}
    </header>
    <div className="shell-frame">
      <nav className="side" aria-label={t('side.aria')}><SideItems view={view} drafts={drafts} ledger={ledger} counts={counts} copyCatalogs={copyCatalogs} pick={go} places={places} onNew={onNew} canNew={canNew} onHelp={onHelp} /></nav>
      <div className="shell-main">{children}</div>
    </div>
    {drawer && <Drawer onClose={close}>
      <div className="drawer-head"><BrandHome go={pickFromDrawer} /><button type="button" className="drawer-close" aria-label={t('action.close')} onClick={close}><CloseIcon /></button></div>
      <nav className="side is-drawer" aria-label={t('side.aria')}><SideItems view={view} drafts={drafts} ledger={ledger} counts={counts} copyCatalogs={copyCatalogs} pick={pickFromDrawer} places={places} onNew={newFromDrawer} canNew={canNew} onHelp={onHelp ? helpFromDrawer : undefined} drawer /></nav>
      {/* Under 1024px there is no masthead for the read time, so the drawer's foot carries it, and reading again. */}
      {loaded && <div className="drawer-foot"><Synced at={drafts!.scannedAt!} loaded={loaded} reload={drafts?.reload} /></div>}
    </Drawer>}
  </div>;
}
