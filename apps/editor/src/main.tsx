import './tokens.css';
import '@fontsource/bodoni-moda/500.css';
import '@fontsource/shippori-mincho/400.css';
import '@fontsource/shippori-mincho/500.css';
import '@fontsource/shippori-mincho/600.css';
import '@fontsource/m-plus-1-code/400.css';
import '@fontsource/noto-sans-jp/400.css';
import '@fontsource/noto-sans-jp/500.css';
import { useCallback, useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import App from './view';
import Dashboard from './dashboard';
import Ledger from './ledger';
import Settings from './settings';
import Setup, { type Scope } from './setup';
import { fileUnplacedBackups } from './local-backup.mjs';
import Shell, { tabOf, type Counts } from './shell';
import { confirmLeave, updateApiBase } from './base';
import { applyTheme, getTheme } from './theme';
import { runViewTransition, type Direction } from './view-transition';
import './style.css';
import './table.css';
import './protected.css';
import './brand-mark.css';
import './shell.css';
import './motion.css';

// A run opened from the list (/r/<key>/) is the editor. At / the list shows when the server has a drafts folder;
// a server started with only --run (or an old server without /api/mode) has the editor at /, as before.
function Root() {
  const [dashboard, setDashboard] = useState<boolean>();
  const [ledger, setLedger] = useState(false);
  const [setup, setSetup] = useState(false);
  const [mcp, setMcp] = useState(false);
  // #/proposals is the old address of the candidates page: it opens the Judgments tab and asks it to bring the queue into view.
  const [focusCandidates, setFocusCandidates] = useState(false);
  const [refresh, setRefresh] = useState(0);
  // The language is a module-level choice every message reads while it renders; this tick renders everything again after it changes.
  const [, setLangTick] = useState(0);
  const [rescope, setRescope] = useState<Scope | null>(null);
  // Settings → open another place. Until its last press nothing has changed, so leaving it only closes it.
  const [relocating, setRelocating] = useState(false);
  const [canRescope, setCanRescope] = useState(false);
  const [activityLog, setActivityLog] = useState(false);
  const [counts, setCounts] = useState<Counts>({});
  const [page, setPage] = useState(location.hash);
  const [pathname, setPathname] = useState(location.pathname);
  const [dashboardOpened, setDashboardOpened] = useState(!location.pathname.startsWith('/r/'));
  // Each history entry this page adds carries its position, so a cancelled back/forward can return exactly where it was.
  const position = () => (typeof history.state?.bragi === 'number' ? history.state.bragi : 0);
  const shown = useRef(position());
  const restoring = useRef(false);
  // A hash the list tabs set and a view transition is about to draw; until it does, the hash events must not draw it early.
  const drawing = useRef('');
  useEffect(() => {
    const onHash = () => { if (drawing.current && drawing.current === location.hash) return; setPage(location.hash); };
    const onPop = () => {
      if (restoring.current) { restoring.current = false; return; }
      if (drawing.current && drawing.current === location.hash) { shown.current = position(); return; }
      const to = position();
      if (to !== shown.current && confirmLeave && !confirmLeave()) { restoring.current = true; history.go(shown.current - to); return; }
      shown.current = to;
      updateApiBase(location.pathname);
      setPathname(location.pathname);
      setPage(location.hash);
    };
    addEventListener('hashchange', onHash);
    addEventListener('popstate', onPop);
    return () => { removeEventListener('hashchange', onHash); removeEventListener('popstate', onPop); };
  }, []);
  const editorRoute = pathname.startsWith('/r/');
  const readMode = () => fetch('/api/mode').then(r => (r.ok ? r.json() : { dashboard: false })).catch(() => { location.reload(); return new Promise<never>(() => {}); });
  const applyMode = (m: any) => { setDashboard(Boolean(m.dashboard)); setLedger(Boolean(m.ledger)); setSetup(Boolean(m.setup)); setCanRescope(Boolean(m.rescope)); setMcp(Boolean(m.mcp)); setActivityLog(Boolean(m.activity)); };
  useEffect(() => {
    if (editorRoute || dashboard !== undefined) return;
    readMode().then(applyMode);
  }, [editorRoute, dashboard]);
  // An editor opened directly still shows the tabs. This check only decides the tabs: on failure it shows none and
  // tries again on the next navigation; it never settles `dashboard`, so the list keeps its own check and recovery.
  const [shellMode, setShellMode] = useState<{ dashboard: boolean; ledger: boolean }>();
  useEffect(() => {
    if (!editorRoute || dashboard !== undefined || shellMode) return;
    let live = true;
    fetch('/api/mode').then(r => (r.ok ? r.json() : Promise.reject())).then(m => { if (live) setShellMode({ dashboard: Boolean(m.dashboard), ledger: Boolean(m.ledger) }); }).catch(() => {});
    return () => { live = false; };
  }, [editorRoute, dashboard, shellMode, pathname]);
  const showShell = dashboard ?? shellMode?.dashboard ?? false;
  const ledgerTabs = dashboard !== undefined ? ledger : Boolean(shellMode?.ledger);
  // Tab counts for the ledger and the proposals are cheap file reads; refresh them on every page change and after a change there.
  // A late answer from an earlier page is dropped, and a failed read keeps the last good number.
  // Old addresses keep working: #/connect is Settings now, and #/proposals is the candidates at the top of the Judgments tab.
  useEffect(() => {
    if (editorRoute || !dashboard) return;
    if (page === '#/connect') location.replace('#/settings');
    else if (page === '#/proposals') { setFocusCandidates(true); location.replace('#/ledger'); }
    else if (page !== '#/ledger' && page !== '#/ledger/examples' && page !== '#/proposals') setFocusCandidates(false);
  }, [page, dashboard, editorRoute]);
  const [countTick, setCountTick] = useState(0);
  const refreshCounts = useCallback(() => setCountTick(t => t + 1), []);
  useEffect(() => {
    if (!ledgerTabs) return;
    let live = true;
    const n = (url: string, pick: (b: any) => number) => fetch(url).then(r => (r.ok ? r.json() : Promise.reject())).then(pick).catch(() => undefined);
    Promise.all([
      n('/api/ledger', b => b.decisions.filter((d: any) => d.meta.status === 'active').length),
      n('/api/proposals', b => b.proposals.filter((p: any) => p.meta.status === 'pending').length),
    ]).then(([l, p]) => { if (!live) return; setCounts(c => ({ ...c, ...(l !== undefined && { ledger: l }), ...(p !== undefined && { proposals: p }) })); });
    return () => { live = false; };
  }, [ledgerTabs, page, pathname, countTick]);
  // A page opened without the list (an editor or the ledger by URL) still shows the drafts count: read it once.
  useEffect(() => {
    if (!showShell || dashboardOpened || counts.drafts !== undefined) return;
    let live = true;
    fetch('/api/dashboard').then(r => (r.ok ? r.json() : Promise.reject())).then(b => { if (live) setCounts(c => (c.drafts !== undefined ? c : { ...c, drafts: b.drafts.filter((d: any) => d.stage !== 'published').length })); }).catch(() => {});
    return () => { live = false; };
  }, [showShell, dashboardOpened, counts.drafts]);
  const onDraftCount = useCallback((n: number) => setCounts(c => (c.drafts === n ? c : { ...c, drafts: n })), []);
  useEffect(() => {
    if (dashboard && !editorRoute) setDashboardOpened(true);
  }, [dashboard, editorRoute]);
  const pushPath = (path: string, replace = false) => {
    if (replace) {
      history.replaceState({ bragi: shown.current }, '', path);
    } else {
      shown.current = position() + 1;
      history.pushState({ bragi: shown.current }, '', path);
    }
    updateApiBase(path);
  };
  // The address changes at the press; only the drawing of the new page waits for the transition.
  const navigateWith = (path: string, direction: Direction = 'forward', replace = false) => {
    pushPath(path, replace);
    runViewTransition(() => setPathname(location.pathname), direction);
  };
  // From a tab: the editor asks before leaving unsaved changes; the list pages just change the hash.
  const go = (hash: string) => {
    if (!editorRoute) {
      if (location.hash === hash) return;
      // The address changes at the press, so a second press during the transition sees it and does nothing.
      // The hash events that follow are left to the transition, which draws the new page itself.
      drawing.current = hash;
      location.hash = hash;
      runViewTransition(() => { drawing.current = ''; setPage(location.hash); }, 'fade');
      return;
    }
    if (confirmLeave && !confirmLeave()) return;
    pushPath(`/${hash}`);
    runViewTransition(() => { setPathname(location.pathname); setPage(location.hash); }, 'back');
  };
  const backToList = () => navigateWith('/', 'back');
  updateApiBase(pathname);
  if (dashboard === undefined && !editorRoute) return <main />;
  if (rescope && !editorRoute) return <Setup rescope={rescope} onCancel={() => setRescope(null)} onDone={() => { setRescope(null); setRefresh(n => n + 1); }} />;
  // Another place is open: the page starts over from it, so nothing this page holds (lists, an article, its undo history, a
  // review, an ask) can outlive the place it came from. Unsaved copies kept in this browser are filed under the place left first.
  if (relocating && !editorRoute) return <Setup relocate onCancel={() => setRelocating(false)} onDone={left => {
    try { if (left) fileUnplacedBackups(localStorage, left); } catch { /* storage can be blocked; there is then nothing kept to file */ }
    location.replace('/');
  }} />;
  // The workspace's mode is read before the welcome screen gives way, so the transition lands on the list and not on a blank page.
  if (setup && !editorRoute) return <Setup onDone={() => readMode().then(m => runViewTransition(() => applyMode(m), 'forward'))} />;
  if (dashboard === false && !editorRoute) return <App />;
  const shell = showShell && !editorRoute && <Shell current={tabOf(page)} counts={counts} ledger={ledgerTabs} go={go} />;
  // #/ledger/examples is the same tab opened on its examples view; switching views there only rewrites the address.
  if (dashboard && !editorRoute && (page === '#/ledger' || page === '#/ledger/examples' || page === '#/proposals')) return <>{shell}<Ledger onChanged={refreshCounts} focusCandidates={focusCandidates || page === '#/proposals'} view={page === '#/ledger/examples' ? 'examples' : 'rules'} onView={view => { const hash = view === 'examples' ? '#/ledger/examples' : '#/ledger'; history.replaceState(history.state, '', hash); setPage(hash); }} /></>;
  // `mcp` is set exactly when this is the desktop app with a folder chosen: the parts of Settings that change this machine are drawn only then.
  // (#/connect is replaced by #/settings in an effect; it draws Settings meanwhile so the list never flashes.)
  if (dashboard && !editorRoute && (page === '#/settings' || page === '#/connect')) return <>{shell}<Settings desktop={mcp} activity={activityLog} onRescope={canRescope ? setRescope : undefined} onRelocate={canRescope ? () => setRelocating(true) : undefined} onLang={() => setLangTick(n => n + 1)} /></>;
  return <>
    {shell}
    {dashboard && dashboardOpened && <div style={editorRoute ? { display: 'none' } : undefined}><Dashboard key={refresh} active={!editorRoute} onOpen={navigateWith} onCount={onDraftCount} onRescope={canRescope ? setRescope : undefined} activityLog={activityLog} candidates={ledger} onJudgmentsChanged={refreshCounts} /></div>}
    {editorRoute && <App key={pathname} onBack={backToList} onOpen={navigateWith} onLedger={ledgerTabs ? () => go('#/ledger') : undefined} onExamples={ledgerTabs ? () => go('#/ledger/examples') : undefined} onHome={showShell ? go : undefined} />}
  </>;
}
// index.html already set data-theme before the first paint; this tells the desktop app's window frame the same choice.
applyTheme(getTheme());
createRoot(document.getElementById('root')!).render(<Root />);
