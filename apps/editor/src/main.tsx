import './tokens.css';
import '@fontsource/newsreader/400.css';
import '@fontsource/newsreader/500.css';
import '@fontsource/shippori-mincho/400.css';
import '@fontsource/shippori-mincho/500.css';
import '@fontsource/m-plus-1-code/400.css';
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ComponentProps } from 'react';
import { createRoot } from 'react-dom/client';
// The editor's styles stay here, where its module used to be imported, so the cascade is the same as when it was one file;
// only its script waits to be fetched.
import './toolbar.css';
import './workspaces.css';
import './help.css';
import './dashboard.css';
import './examples.css';
import './finish-push.css';
import './ask.css';
import './judgments-rail.css';
import './draft-lifecycle.css';
import './suggestions.css';
import './review-cards.css';
import './frontmatter-drawer.css';
import './source-view.css';
import type EditorApp from './view';
import Dashboard, { authorOf } from './dashboard';
import CandidateQueue from './candidates';
import Ledger from './ledger';
import Settings from './settings';
import Onboarding from './onboarding';
import Setup, { type Scope } from './setup';
import CopyProof from './copy-proof';
import { startOverInNewPlace } from './workspaces';
import Shell, { type CopyCatalogSummary, type JudgmentCounts } from './shell';
import { canonicalHash, copyHashOf, hashOf, isListView, parseCopyHash, viewLabel, viewOf, type DraftsSummary, type View } from './routes';
import { queueCounts } from './drafts-view';
import { confirmLeave, updateApiBase } from './base';
import { applyTheme, getTheme } from './theme';
import { runViewTransition, type Direction } from './view-transition';
import { useHelp } from './help';
import { getLang, t } from './i18n';
import './style.css';
import './table.css';
import './protected.css';
import './brand-mark.css';
import './shell.css';
import './motion.css';
import { COMPACT_HEADERS, expandRow } from './compact-rows.mjs';

// Each view puts its own scroll back (below), so the browser must not move the page on back and forward.
if ('scrollRestoration' in history) history.scrollRestoration = 'manual';

// The editor (Tiptap and everything it brings) is its own file, so the list draws without it. It is fetched once the list is up,
// and an opening waits for it before its transition, so the editor never flashes in empty. Until it has arrived (an article
// opened by its address) nothing is drawn; then the editor mounts in an ordinary render.
// A fetch that fails can be tried again. Only an opening the writer is still waiting on reloads the page (a rebuilt app has new
// file names); a fetch ahead of time, or an opening already left, just stops.
type EditorModule = { default: typeof EditorApp };
let editorLoaded: EditorModule | undefined;
let editorLoading: Promise<EditorModule> | undefined;
const loadEditor = () => editorLoading ??= import('./view').then(m => (editorLoaded = m), error => { editorLoading = undefined; throw error; });
function App(props: ComponentProps<typeof EditorApp>) {
  const [loaded, setLoaded] = useState(editorLoaded);
  useEffect(() => {
    if (loaded) return;
    let live = true;
    loadEditor().then(m => { if (live) setLoaded(m); }, () => { if (live) location.reload(); });
    return () => { live = false; };
  }, [loaded]);
  return loaded ? <loaded.default {...props} /> : null;
}

// A run opened from the list (/r/<key>/) is the editor. At / the list shows when the server has a drafts folder;
// a server started with only --run (or an old server without /api/mode) has the editor at /, as before.
function Root() {
  const [dashboard, setDashboard] = useState<boolean>();
  const [ledger, setLedger] = useState(false);
  const [plain, setPlain] = useState(false);
  const [setup, setSetup] = useState(false);
  const [mcp, setMcp] = useState(false);
  const [refresh, setRefresh] = useState(0);
  // The language is a module-level choice every message reads while it renders; this tick renders everything again after it changes.
  const [, setLangTick] = useState(0);
  const [rescope, setRescope] = useState<Scope | null>(null);
  // Settings → open another place. Until its last press nothing has changed, so leaving it only closes it.
  const [relocating, setRelocating] = useState(false);
  const [canRescope, setCanRescope] = useState(false);
  const [activityLog, setActivityLog] = useState(false);
  const [drafts, setDrafts] = useState<DraftsSummary>();
  const [counts, setCounts] = useState<JudgmentCounts>({});
  const [copyCatalogs, setCopyCatalogs] = useState<CopyCatalogSummary[]>([]);
  const help = useHelp();
  const [page, setPage] = useState(location.hash);
  const [pathname, setPathname] = useState(location.pathname);
  const [dashboardOpened, setDashboardOpened] = useState(!location.pathname.startsWith('/r/'));
  const editorRoute = pathname.startsWith('/r/');
  const view = viewOf(page, drafts?.plain ?? plain);
  const copyRoute = !editorRoute && view === 'copy';
  const copyParsed = copyRoute ? parseCopyHash(page) : null;
  // The tab names the view on screen; an open article or copy proof names itself.
  const lang = getLang();
  useEffect(() => {
    if (editorRoute || copyRoute || !dashboard) return;
    document.title = t('app.pageTitle', { name: view === 'examples' ? t('ledger.view.examples') : viewLabel(view, drafts) });
  }, [editorRoute, copyRoute, dashboard, view, drafts, lang]);
  // Where each view was scrolled to when it was left, so coming back (from another view or an article) lands where it was.
  const scrolls = useRef(new Map<View, number>());
  const here = useRef({ view, editor: editorRoute });
  here.current = { view, editor: editorRoute };
  const remember = () => { if (!here.current.editor) scrolls.current.set(here.current.view, scrollY); };
  // Each history entry this page adds carries its position, so a cancelled back/forward can return exactly where it was.
  const position = () => (typeof history.state?.bragi === 'number' ? history.state.bragi : 0);
  const shown = useRef(position());
  const shownHash = useRef(location.hash);
  const restoring = useRef(false);
  // A hash the sidebar set and a view transition is about to draw; until it does, the hash events must not draw it early.
  const drawing = useRef('');
  // Set when the writer chose to leave the editor from the leave dialog: the history move that follows is not asked about again.
  const leaving = useRef(false);
  // Each move to another page takes the next number; an opening still waiting for the editor file draws only if it is the latest.
  const moves = useRef(0);
  useEffect(() => {
    const onHash = () => {
      if (restoring.current) return;
      if (drawing.current && drawing.current === location.hash) return;
      if (location.hash === shownHash.current) return;
      const asked = leaving.current;
      leaving.current = false;
      const prevHash = shownHash.current;
      const nextHash = location.hash;
      if (!asked && confirmLeave) {
        const proceed = () => {
          leaving.current = true;
          location.hash = nextHash;
        };
        if (!confirmLeave(proceed, nextHash)) {
          history.replaceState(history.state, '', prevHash || '#/');
          return;
        }
      }
      shownHash.current = location.hash;
      remember();
      setPage(location.hash);
    };
    const onPop = () => {
      moves.current += 1;
      if (restoring.current) { restoring.current = false; return; }
      if (drawing.current && drawing.current === location.hash) { shown.current = position(); shownHash.current = location.hash; return; }
      const to = position();
      const hashChanged = location.hash !== shownHash.current;
      const asked = leaving.current;
      leaving.current = false;
      if (!asked && (to !== shown.current || hashChanged) && confirmLeave) {
        const prevHash = shownHash.current;
        const nextHash = location.hash;
        const proceed = () => {
          leaving.current = true;
          if (to !== shown.current) history.go(to - shown.current);
          else location.hash = nextHash;
        };
        if (!confirmLeave(proceed, nextHash)) {
          if (to !== shown.current) {
            restoring.current = true;
            history.go(shown.current - to);
          } else {
            history.pushState(history.state, '', prevHash || '#/');
          }
          return;
        }
      }
      shown.current = to;
      shownHash.current = location.hash;
      remember();
      updateApiBase(location.pathname);
      setPathname(location.pathname);
      setPage(location.hash);
    };
    addEventListener('hashchange', onHash);
    addEventListener('popstate', onPop);
    return () => { removeEventListener('hashchange', onHash); removeEventListener('popstate', onPop); };
  }, []);
  // A view drawn again goes back to where it was left; one never seen starts at the top. The editor keeps its own scroll.
  useLayoutEffect(() => { if (!editorRoute && !copyRoute) scrollTo(0, scrolls.current.get(view) ?? 0); }, [view, editorRoute, copyRoute]);
  // The view an article or copy proof was opened from, for the way back.
  const [backView, setBackView] = useState<View>('mine');
  useEffect(() => { if (!editorRoute && !copyRoute) setBackView(view); }, [view, editorRoute, copyRoute]);
  const readMode = () => fetch('/api/mode').then(r => (r.ok ? r.json() : { dashboard: false })).catch(() => { location.reload(); return new Promise<never>(() => {}); });
  const applyMode = (m: any) => { setDashboard(Boolean(m.dashboard)); setLedger(Boolean(m.ledger)); setPlain(Boolean(m.plain)); setSetup(Boolean(m.setup)); setCanRescope(Boolean(m.rescope)); setMcp(Boolean(m.mcp)); setActivityLog(Boolean(m.activity)); };
  useEffect(() => {
    if (editorRoute || dashboard !== undefined) return;
    readMode().then(applyMode);
  }, [editorRoute, dashboard]);
  // An editor opened directly still needs to know whether there is a list to go back to and a ledger to link. This check only
  // decides that: on failure it tries again on the next navigation; it never settles `dashboard`, so the list keeps its own check.
  const [shellMode, setShellMode] = useState<{ dashboard: boolean; ledger: boolean; mcp: boolean }>();
  useEffect(() => {
    if (!editorRoute || dashboard !== undefined || shellMode) return;
    let live = true;
    fetch('/api/mode').then(r => (r.ok ? r.json() : Promise.reject())).then(m => { if (live) setShellMode({ dashboard: Boolean(m.dashboard), ledger: Boolean(m.ledger), mcp: Boolean(m.mcp) }); }).catch(() => {});
    return () => { live = false; };
  }, [editorRoute, dashboard, shellMode, pathname]);
  const showShell = dashboard ?? shellMode?.dashboard ?? false;
  const ledgerOn = dashboard !== undefined ? ledger : Boolean(shellMode?.ledger);
  const agentSettings = dashboard !== undefined ? mcp : shellMode?.mcp;
  // Redirect retired legacy hashes (#/published, #/others, #/finished -> #/done; #/agents -> #/; #/connect -> #/settings).
  useEffect(() => {
    if (editorRoute || !dashboard) return;
    const target = canonicalHash(page);
    if (!target) return;
    history.replaceState(history.state, '', target);
    shownHash.current = target;
    setPage(target);
  }, [page, dashboard, editorRoute]);
  // The sidebar's judgment counts are cheap file reads; refresh them on every page change and after a change there.
  // A late answer from an earlier page is dropped, and a failed read keeps the last good number.
  const [countTick, setCountTick] = useState(0);
  const queueOpen = useRef(false);
  queueOpen.current = view === 'proposals';
  const refreshCounts = useCallback(() => setCountTick(t => t + 1), []);
  useEffect(() => {
    if (editorRoute || !dashboard) return;
    let live = true;
    fetch('/api/copy/catalogs')
      .then(r => (r.ok ? r.json() : r.text().then(() => null)))
      .then((b: { catalogs?: CopyCatalogSummary[] } | null) => {
        if (live && b && Array.isArray(b.catalogs)) setCopyCatalogs(b.catalogs);
      })
      .catch(() => {});
    return () => { live = false; };
  }, [editorRoute, dashboard, countTick, page]);
  useEffect(() => {
    if (!copyRoute || !copyParsed || copyParsed.catalogId || copyCatalogs.length === 0) return;
    const nextHash = copyHashOf(copyCatalogs[0].catalog_id);
    history.replaceState(history.state, '', nextHash);
    shownHash.current = nextHash;
    setPage(nextHash);
  }, [copyRoute, copyParsed, copyCatalogs]);
  useEffect(() => {
    if (!ledgerOn) return;
    let live = true;
    const n = (url: string, pick: (b: any) => number) => fetch(url).then(r => (r.ok ? r.json() : Promise.reject())).then(pick).catch(() => undefined);
    Promise.all([
      n('/api/ledger', b => b.decisions.filter((d: any) => d.meta.status === 'active').length),
      n('/api/proposals', b => b.proposals.filter((p: any) => p.meta.status === 'pending').length),
    // While the proposals view is open it reports its own number: a choice it holds for Undo is not written yet, so the file
    // count would put it back on the badge.
    ]).then(([l, p]) => { if (!live) return; setCounts(c => ({ ...c, ...(l !== undefined && { ledger: l }), ...(p !== undefined && !queueOpen.current && { proposals: p }) })); });
    return () => { live = false; };
  }, [ledgerOn, page, pathname, countTick]);
  // A decision on a candidate takes it off the badge at once; the ledger's number follows from a fresh read. The queue's first
  // count is the one the shell has just read (or is reading), so only a number that moved asks again.
  const onPending = useCallback((n: number) => {
    setCounts(c => (c.proposals === n ? c : { ...c, proposals: n }));
  }, []);
  // An editor opened without the list still names the view it goes back to: read the list's summary once.
  useEffect(() => {
    if (!showShell || dashboardOpened || drafts) return;
    let live = true;
    fetch('/api/dashboard', { headers: COMPACT_HEADERS }).then(r => (r.ok ? r.json() : Promise.reject())).then(b => { if (live) setDrafts(d => d ?? { plain: Boolean(b.plain), author: authorOf(b.author), counts: queueCounts(b.drafts.map(expandRow)), scannedAt: b.scannedAt }); }).catch(() => {});
    return () => { live = false; };
  }, [showShell, dashboardOpened, drafts]);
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
    shownHash.current = location.hash;
    updateApiBase(path);
  };
  // The address changes at the press; only the drawing of the new page waits for the transition.
  const navigateWith = (path: string, direction: Direction = 'forward', replace = false) => {
    remember();
    pushPath(path, replace);
    const move = ++moves.current;
    const draw = () => { if (move === moves.current) runViewTransition(() => { setPathname(location.pathname); setPage(location.hash); }, direction); };
    if (location.pathname.startsWith('/r/')) loadEditor().then(draw, () => { if (move === moves.current) location.reload(); }); else draw();
  };
  // Once the list has been read and drawn, the editor is fetched while nothing else is going on.
  const listRead = Boolean(drafts);
  useEffect(() => {
    if (!listRead || editorRoute) return;
    if (window.requestIdleCallback) {
      const handle = window.requestIdleCallback(() => void loadEditor().catch(() => {}));
      return () => window.cancelIdleCallback(handle);
    }
    const handle = setTimeout(() => void loadEditor().catch(() => {}), 200);
    return () => clearTimeout(handle);
  }, [listRead, editorRoute]);
  // From the sidebar: the editor asks before leaving unsaved changes; the other views just change the hash.
  const go = useCallback((hash: string) => {
    if (!here.current.editor) {
      // An article still waiting for the editor file has already put its address up: the view takes that entry back to /,
      // so the address and a reload show the view and not the article.
      const opening = location.pathname.startsWith('/r/');
      if (!opening && (location.hash === hash || (hash === '#/' && !location.hash))) return;
      const navigate = () => {
        remember();
        moves.current += 1;
        // The address changes at the press, so a second press during the transition sees it and does nothing.
        // The hash events that follow are left to the transition, which draws the new page itself.
        drawing.current = hash;
        shownHash.current = hash;
        if (opening) pushPath(`/${hash}`, true); else location.hash = hash;
        runViewTransition(() => { drawing.current = ''; setPage(location.hash); }, 'fade');
      };
      if (!confirmLeave || confirmLeave(navigate, hash)) navigate();
      return;
    }
    const leave = () => {
      moves.current += 1;
      pushPath(`/${hash}`);
      runViewTransition(() => { setPathname(location.pathname); setPage(location.hash); }, 'back');
    };
    if (!confirmLeave || confirmLeave(leave, hash)) leave();
  }, []);
  const findAll = useCallback(() => go(hashOf('all')), [go]);
  const [searchTick, setSearchTick] = useState(0);
  const triggerSearch = useCallback(() => {
    const visibleSearch = [...document.querySelectorAll<HTMLInputElement>('[role="search"] input')].find(input => input.getClientRects().length > 0);
    if (visibleSearch) { visibleSearch.focus(); visibleSearch.select(); return; }
    if (isListView(here.current.view)) { setSearchTick(n => n + 1); return; }
    go(hashOf('all'));
    setSearchTick(n => n + 1);
  }, [go]);
  // New draft opens the new-draft dialog over the list, so from another view it first goes to the writing view.
  // The list says whether it can take a new draft now (read, and not busy); until then the button is off.
  const [creating, setCreating] = useState(false);
  const [canCreate, setCanCreate] = useState(false);
  const newDraft = useCallback(() => { if (!isListView(here.current.view)) go(hashOf('mine')); setCreating(true); }, [go]);
  const createClosed = useCallback(() => setCreating(false), []);
  // A press ends when the list goes away under its dialog (another view, an article) or can no longer take it, so it never
  // opens again by itself later.
  const listOnScreen = isListView(view) && !editorRoute;
  useEffect(() => { if (!listOnScreen || !canCreate) setCreating(false); }, [listOnScreen, canCreate]);
  const onSummary = useCallback((s: DraftsSummary) => setDrafts(s), []);
  const backToList = () => navigateWith(`/${hashOf(backView)}`, 'back');
  updateApiBase(pathname);
  if (dashboard === undefined && !editorRoute) return <main />;
  if (rescope && !editorRoute) return <Setup rescope={rescope} onCancel={() => setRescope(null)} onDone={() => { setRescope(null); setRefresh(n => n + 1); }} />;
  if (relocating && !editorRoute) return <Setup relocate onCancel={() => setRelocating(false)} onDone={startOverInNewPlace} />;
  // The workspace's mode is read before the welcome screen gives way, so the transition lands on the list (or sample editor on Skip) and not on a blank page.
  if (!editorRoute && !setup && canRescope && page === '#/setup') return <Onboarding initial={false} />;
  const demo = copyRoute && page === '#/copy-demo';
  if (setup && !editorRoute && !demo) return <Setup onDone={(nextUrl?: string) => {
    const finish = (window as unknown as { bragiDesktop?: { finishOnboarding?: (path?: string) => Promise<boolean> } }).bragiDesktop?.finishOnboarding;
    if (finish) {
      void finish(nextUrl).then(swapped => {
        if (!swapped) void readMode().then(m => {
          if (nextUrl && nextUrl.startsWith('/r/')) { applyMode(m); navigateWith(nextUrl, 'forward', true); }
          else runViewTransition(() => applyMode(m), 'forward');
        });
      });
      return;
    }
    void readMode().then(m => {
      if (nextUrl && nextUrl.startsWith('/r/')) { applyMode(m); navigateWith(nextUrl, 'forward', true); }
      else runViewTransition(() => applyMode(m), 'forward');
    });
  }} />;
  const activeCopyCatalogId = copyParsed?.catalogId ?? copyCatalogs[0]?.catalog_id ?? null;
  const backFromCopy = () => go(dashboard ? hashOf(backView) : '#/');
  const proof = copyRoute && (demo
    ? <CopyProof key="demo" demo catalogId={null} screen={null} onNavigate={go} onBack={backFromCopy} />
    : <CopyProof key={`catalog:${activeCopyCatalogId ?? ''}`} catalogId={activeCopyCatalogId} screen={copyParsed?.screen ?? null} onNavigate={go} onBack={backFromCopy} onChanged={refreshCounts} />);
  if (dashboard === false && !editorRoute) {
    if (proof) return <>{proof}{help.dialog}</>;
    return <><App onHelp={help.show} agentSettings={false} />{help.dialog}</>;
  }
  const list = isListView(view) ? view : null;
  const other = !editorRoute && !copyRoute && dashboard;
  const content = <>
    {dashboard && dashboardOpened && <div className="shell-list" style={list && !editorRoute && !copyRoute ? undefined : { display: 'none' }}><Dashboard key={refresh} view={list} editor={editorRoute || copyRoute} onOpen={navigateWith} onNavigate={go} onSummary={onSummary} onFindAll={findAll} searchTick={searchTick} onRescope={canRescope ? setRescope : undefined} activityLog={activityLog} creating={creating} onCreateClose={createClosed} onCreatable={setCanCreate} /></div>}
    {other && view === 'proposals' && <CandidateQueue onPending={onPending} onWritten={refreshCounts} onLedger={() => go(hashOf('ledger'))} />}
    {/* #/ledger/examples is the same view opened on its examples; switching there only rewrites the address. */}
    {other && (view === 'ledger' || view === 'examples') && <Ledger onChanged={refreshCounts} view={view === 'examples' ? 'examples' : 'rules'} onView={v => { const hash = hashOf(v === 'examples' ? 'examples' : 'ledger'); history.replaceState(history.state, '', hash); shownHash.current = hash; setPage(hash); }} />}
    {/* `mcp` is set exactly when this is the desktop app with a folder chosen: the parts of Settings that change this machine are drawn only then. */}
    {other && view === 'settings' && <Settings desktop={mcp} activity={activityLog} onRescope={canRescope ? setRescope : undefined} onRelocate={canRescope ? () => setRelocating(true) : undefined} onLang={() => setLangTick(n => n + 1)} />}
  </>;
  return <>
    {showShell ? <Shell view={view} drafts={drafts} ledger={ledgerOn} counts={counts} copyCatalogs={copyCatalogs} activeCopyCatalogId={activeCopyCatalogId} go={go} onNew={newDraft} onHelp={help.show} onSearch={triggerSearch} canNew={canCreate} switchable={canRescope} hidden={editorRoute || copyRoute}>{content}</Shell> : content}
    {proof}
    {editorRoute && <App key={pathname} onBack={backToList} backLabel={showShell ? viewLabel(backView, drafts) : undefined} backHref={`/${hashOf(backView)}`} onOpen={navigateWith} onLedger={ledgerOn ? () => go('#/ledger') : undefined} onExamples={ledgerOn ? () => go('#/ledger/examples') : undefined} onHome={showShell ? go : undefined} onSettings={showShell ? () => go('#/settings') : undefined} agentSettings={agentSettings} onHelp={help.show} />}
    {help.dialog}
  </>;
}
// index.html already set data-theme before the first paint; this tells the desktop app's window frame the same choice.
applyTheme(getTheme());
createRoot(document.getElementById('root')!).render(<Root />);
