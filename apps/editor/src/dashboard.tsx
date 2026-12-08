import { useCallback, useEffect, useRef, useState, type MouseEvent, type ReactNode } from 'react';
import { CloseIcon } from './close-icon';
import './dashboard.css';
import ActivityLog from './activity-log';
import CandidateQueue from './candidates';
import { t, getLang, localeTag, type MessageKey } from './i18n';
import { mediumLabel } from './display-names';
import ja from './locales/ja';
import type { Scope as RescopeScope } from './setup';
import { getJson, failureOf, Loading, LoadError, type LoadFailure } from './load-state';
import { GitBadge, useWorkspaces, WorkspaceBar, type GitState } from './workspaces';
import { EMPTY_QUERY, PAGE, effectiveQuery, folderCounts, folderLabel, isNarrowed, matches, relativeTime, sortDrafts, statusCounts, statusOf, type ListQuery, type SortKey } from './drafts-view';
import { CreateDraftDialog, RenameDraftDialog, localizedDraftError, postDuplicateDraft } from './draft-lifecycle-dialogs';
import { useSlidingIndicator } from './view-transition';

type Ci = { state: 'success' | 'failure' | 'pending' | 'none'; total: number; failing: string[]; pending: number };
type Gate = { verdict: 'MERGE_OK' | 'NEEDS_AUTHOR' | 'MANUAL_CHECK' | 'BLOCKED'; headSha: string | null; stale: boolean; at: string; url: string | null };
type Pr = { url: string; number: number; state: 'open' | 'merged' | 'closed' | 'unknown'; error?: string; via?: 'record' | 'report' | 'branch'; branch?: string; ci?: Ci | null; gate?: Gate | null; unresolvedReviews?: number | null };
type Run = { key: string; relPath: string; targets: { id: string; title: string; finished: boolean }[] };
type Draft = {
  slug: string; title: string; medium: string | null; stage: string; stageLabel: string; waitingOn: 'agent' | 'author' | 'ci' | 'none';
  openDecisions: number | null; placeholders: string[]; due: string | null; dueFrom: string | null; source: 'folder' | 'manual'; prs: Pr[]; editorRuns: Run[]; overridden: boolean; archived: boolean; reasons: string[]; warnings: string[];
  updatedAt?: string; edited?: boolean; folder?: string; file?: string;
};
type ScanScope = { kind: 'obsidian' | 'github' | 'folder' | 'sample' | null; folders: string[] | null; frontmatter?: { key: string; value: string }; root: string; count: number; limits: { files: boolean; deeper: boolean }; git?: GitState | null };
// plain: a folder of the writer's own files. `signature` then names the state of those files when the list was read.
type Scan = { root: string; author: string; scannedAt: string; drafts: Draft[]; skippedFiles: string[]; warnings: string[]; scope?: ScanScope; plain?: boolean; signature?: string };
const WATCH_MS = 1000;
const HINT_KEY = 'bragi.hint.review.dismissed';
const hintDismissed = () => { try { return localStorage.getItem(HINT_KEY) === '1'; } catch { return false; } };
const SORT_KEY = 'bragi.drafts.sort';
const savedSort = (): SortKey => { try { return localStorage.getItem(SORT_KEY) === 'name' ? 'name' : 'updated'; } catch { return 'updated'; } };
// Below this many drafts the whole list fits in a glance, and search, folders and sort would only be furniture.
const TOOLBAR_MIN = 8;
const typing = (el: EventTarget | null) => el instanceof HTMLElement && (el.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName));
// The server's stage names and the default author come in Japanese; they read in the writer's language unless the settings changed them.
const STAGE_KEYS = ['writing', 'awaiting-decision', 'awaiting-confirm', 'awaiting-pr', 'pr-unknown', 'gate-ci', 'merge-ready', 'published'];
const DEFAULT_AUTHOR = ja['dash.author'];

const CI_LABEL: Record<Ci['state'], MessageKey> = { success: 'dash.ci.success', failure: 'dash.ci.failure', pending: 'dash.ci.pending', none: 'dash.ci.none' };
const GATE_LABEL: Record<Gate['verdict'], MessageKey> = { MERGE_OK: 'dash.gate.MERGE_OK', NEEDS_AUTHOR: 'dash.gate.NEEDS_AUTHOR', MANUAL_CHECK: 'dash.gate.MANUAL_CHECK', BLOCKED: 'dash.gate.BLOCKED' };
const PR_STATE: Record<Pr['state'], MessageKey> = { open: 'dash.pr.open', merged: 'dash.pr.merged', closed: 'dash.pr.closed', unknown: 'dash.pr.unknown' };
const byTitle = (a: Draft, b: Draft) => a.title.localeCompare(b.title, getLang());
// Inside the agents and CI section, CI comes first (closest to done), then the agent.
const AGENT_ORDER = { ci: 0, agent: 1, author: 2, none: 3 } as const;
// A pill and the heading over the rows it keeps use the same word.
const STATUS_LABEL = { all: 'dash.status.all', writing: 'dash.sectionWriting', finished: 'dash.sectionFinished' } as const;
function StatusSegments({ status, states, onSelect }: { status: ListQuery['status']; states: { writing: number; finished: number }; onSelect: (next: ListQuery['status']) => void }) {
  const ref = useSlidingIndicator<HTMLDivElement>(`${status}:${states.writing}:${states.finished}:${getLang()}`);
  return <div className="dash-status" role="group" aria-label={t('dash.status.label')} ref={ref}>
    {(['all', 'writing', 'finished'] as const).map(k => <button type="button" key={k} aria-pressed={status === k} data-indicator-on={status === k || undefined} onClick={() => onSelect(k)}>
      {t(STATUS_LABEL[k])}{k !== 'all' && <span className="dash-status-n figures">{states[k]}</span>}
    </button>)}
    <span className="slide-indicator dash-status-thumb" aria-hidden="true" />
  </div>;
}

const openRun = (d: Draft) => d.editorRuns.find(r => r.targets.some(t => !t.finished)) ?? d.editorRuns[0];

// Archiving only flags the article; the same call with false brings it back.
const postArchived = async (slug: string, archived: boolean) => {
  const r = await fetch('/api/drafts/archive', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ slug, archived }) });
  if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error ?? `HTTP ${r.status}`);
};

// The list is a queue: the author's turn on top, then what agents and CI hold, then anything else. Published and put-away work is folded.
export default function Dashboard({ active = true, onOpen, onCount, onRescope, switchable = false, activityLog = false, candidates = false, onJudgmentsChanged }: { active?: boolean; onOpen?: (path: string) => void; onCount?: (n: number) => void; onRescope?: (scope: RescopeScope) => void; switchable?: boolean; activityLog?: boolean; candidates?: boolean; onJudgmentsChanged?: () => void }) {
  const [scan, setScan] = useState<Scan>();
  const [failure, setFailure] = useState<LoadFailure | null>(null);
  const [loading, setLoading] = useState(true);
  const [showPublished, setShowPublished] = useState(false);
  const [showArchived, setShowArchived] = useState(false);
  const [busy, setBusy] = useState(false);
  // The last archive or restore, for the one-line notice and its undo.
  const [last, setLast] = useState<{ slugs: string[]; archived: boolean; label: string } | null>(null);
  const [lifecycleNotice, setLifecycleNotice] = useState('');
  const [actionError, setActionError] = useState('');
  const [createOpen, setCreateOpen] = useState(false);
  const [renaming, setRenaming] = useState<Draft | null>(null);
  const [openMenuSlug, setOpenMenuSlug] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [hint, setHint] = useState(!hintDismissed());
  const [query, setQuery] = useState<ListQuery>(() => ({ ...EMPTY_QUERY, sort: savedSort() }));
  // How many rows each section shows; a new search or filter starts every section from its first page again.
  const [limits, setLimits] = useState<Record<string, number>>({});
  const findRef = useRef<HTMLInputElement>(null);
  const places = useWorkspaces(switchable && active);
  const narrow = (patch: Partial<ListQuery>) => {
    setQuery(q => ({ ...q, ...patch }));
    if (patch.text !== undefined || patch.folder !== undefined || patch.status !== undefined) setLimits({});
    if (patch.sort) try { localStorage.setItem(SORT_KEY, patch.sort); } catch { /* the order resets next time */ }
  };
  // `/` finds, as in most lists; it never steals a key from a field the writer is typing in.
  useEffect(() => {
    if (!active) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== '/' || e.metaKey || e.ctrlKey || e.altKey || typing(e.target) || !findRef.current || document.querySelector('[aria-modal="true"], dialog[open]')) return;
      e.preventDefault();
      findRef.current.focus();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [active]);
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
          const body = await getJson<Scan>('/api/dashboard', b => Array.isArray(b.drafts));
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
  // Read when the list appears, when the writer comes back to it from an article, and on retry.
  useEffect(() => { if (active) void refresh(); }, [active, attempt, refresh]);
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
  useEffect(() => {
    if (!openMenuSlug) return;
    const onPointerDown = (e: Event) => {
      const target = e.target as HTMLElement | null;
      if (!target?.closest('.q-row-menu')) setOpenMenuSlug(null);
    };
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpenMenuSlug(null); };
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKey);
    return () => { document.removeEventListener('pointerdown', onPointerDown); document.removeEventListener('keydown', onKey); };
  }, [openMenuSlug]);
  useEffect(() => { if (scan) onCount?.(scan.drafts.filter(d => !d.archived && d.stage !== 'published').length); }, [scan, onCount]);
  if (!scan && failure) return <main className="dash"><h1>{t('dash.title')}</h1><LoadError what={t('dash.what')} failure={failure} retrying={loading} onRetry={() => setAttempt(n => n + 1)} /></main>;
  if (!scan) return <main className="dash" aria-busy="true"><h1>{t('dash.title')}</h1><Loading /></main>;
  const setArchived = async (slugs: string[], archived: boolean, label: string, undo = false) => {
    setBusy(true); setActionError(''); setLifecycleNotice(''); changes.current++;
    const done: string[] = [];
    try { for (const slug of slugs) { await postArchived(slug, archived); done.push(slug); } }
    catch (e) { setActionError(t(done.length ? (archived ? 'dash.err.archivePartial' : 'dash.err.restorePartial') : (archived ? 'dash.err.archive' : 'dash.err.restore'), { done: done.length, error: (e as Error).message })); }
    finally {
      changes.current++;
      setScan(s => s && { ...s, drafts: s.drafts.map(d => done.includes(d.slug) ? { ...d, archived } : d) });
      setLast(undo || done.length !== slugs.length ? null : { slugs: done, archived, label });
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
  const archivedList = scan.drafts.filter(d => d.archived).sort(byTitle);
  const live = shown.filter(d => d.stage !== 'published');
  const tools = shown.length >= TOOLBAR_MIN;
  const folders = folderCounts(shown);
  // Pills appear once the writer has started on something.
  const pills = Boolean(scan.plain && live.some(d => d.edited || statusOf(d) === 'finished'));
  const q: ListQuery = effectiveQuery(query, { toolbar: tools, folders, pills });
  const narrowed = isNarrowed(q);
  const states = scan.plain ? statusCounts(live, q) : null;
  const pick = (items: Draft[]) => sortDrafts(items.filter(d => matches(d, q)), q.sort);
  const published = pick(shown.filter(d => d.stage === 'published'));
  const mine = pick(live.filter(d => d.waitingOn === 'author'));
  const agents = pick(live.filter(d => d.waitingOn === 'agent' || d.waitingOn === 'ci')).sort((a, b) => AGENT_ORDER[a.waitingOn] - AGENT_ORDER[b.waitingOn]);
  const rest = pick(live.filter(d => d.waitingOn === 'none'));
  const found = mine.length + agents.length + rest.length + published.length;
  const author = scan.author === DEFAULT_AUTHOR ? t('dash.author') : scan.author;
  const stageText = (d: Draft) => {
    const key = `dash.stage.${d.stage}` as MessageKey;
    return STAGE_KEYS.includes(d.stage) && d.stageLabel === (ja[key] as string).replaceAll('{author}', scan.author) ? t(key, { author }) : d.stageLabel;
  };
  // The first-step card: until the writer has started on anything, it points at the article they touched last.
  const started = scan.drafts.some(d => d.edited || d.stage === 'finished');
  const newest = sortDrafts(live.filter(d => d.waitingOn === 'author' && openRun(d)), 'updated')[0];
  const orient = scan.scope?.kind && hint && !started && newest ? newest : undefined;
  const open = (href: string) => (e: MouseEvent) => { if (onOpen && !newTab(e)) { e.preventDefault(); onOpen(href); } };
  const now = new Date();
  const row = (d: Draft) => {
    const run = openRun(d);
    const href = run ? `/r/${run.key}/` : undefined;
    // A plain folder says only what tells rows apart: where the file is, when it moved, and a state worth reading. Untouched files say nothing more.
    const state = scan.plain && (d.stage === 'finished' ? <span className="q-state q-state-finished">{t('dash.row.finished')}</span>
      : d.openDecisions != null && d.openDecisions > 0 ? <span className="q-state q-state-open">{t('dash.row.open', { n: d.openDecisions })}</span>
      : d.edited ? <span className="q-state q-state-editing">{t('dash.row.editing')}</span> : null);
    const meta = scan.plain ? [] : [d.medium && mediumLabel(d.medium), stageText(d), d.due && t('dash.due', { date: d.due })].filter(Boolean);
    // A finished row in a plain folder already names its way back in (the resume link), which is its arrow.
    const resumable = scan.plain && d.stage === 'finished' && href;
    const menuOpen = openMenuSlug === d.slug;
    const canManage = Boolean(scan.plain && !d.archived && run);
    return <li className={`q-row${href ? ' q-openable' : ''}${menuOpen ? ' is-menu-open' : ''}`} key={d.slug} data-slug={d.slug} data-waiting={d.waitingOn} data-stage={d.stage}>
      <div className="q-body">
      <h3 className="q-title">{href ? <a className="open" href={href} onClick={open(href)}>{d.title}</a> : <span title={t('dash.noRun')}>{d.title}</span>}</h3>
      <p className="q-meta">
        {d.folder ? <span className="q-folder">{folderLabel(d.folder)}</span> : null}
        {d.updatedAt && <time className="q-time figures" dateTime={d.updatedAt} title={t('dash.updatedTitle', { date: new Date(d.updatedAt).toLocaleString(localeTag()) })}>{relativeTime(d.updatedAt, now)}</time>}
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
      </p>
      </div>
      {resumable && <a className="q-resume" href={href} aria-label={t('dash.row.resumeAria', { title: d.title })} onClick={open(href)}>{t('dash.row.resume')}</a>}
      <button type="button" className="q-archive" disabled={busy} aria-label={t(d.archived ? 'dash.restoreAria' : 'dash.archiveAria', { title: d.title })} onClick={() => void setArchived([d.slug], !d.archived, t('dash.quoteTitle', { title: d.title }))}>{t(d.archived ? 'dash.restore' : 'dash.archive')}</button>
      {canManage && <div className="row-menu q-row-menu">
        <button type="button" className="row-menu-trigger q-row-menu-trigger" disabled={busy} aria-label={t('draft.rowActions', { title: d.title })} aria-haspopup="menu" aria-expanded={menuOpen} onClick={() => setOpenMenuSlug(menuOpen ? null : d.slug)}>⋯</button>
        {menuOpen && <div className="row-menu-list" role="menu">
          <button type="button" role="menuitem" onClick={() => { setOpenMenuSlug(null); setActionError(''); setLifecycleNotice(''); setRenaming(d); }}>{t('draft.rename.action')}</button>
          <button type="button" role="menuitem" onClick={() => { setOpenMenuSlug(null); void duplicateRow(d); }}>{t('draft.duplicate.action')}</button>
        </div>}
      </div>}
      {/* A finished row keeps the empty arrow column, so every row's ⋯ stands on one line. */}
      {href && <span className="q-go" aria-hidden="true">{resumable ? '' : '→'}</span>}
    </li>;
  };
  // A long section opens on its first page; the rest is one press away, and a search always looks through all of it.
  const page = (id: string, items: Draft[], stagger = false) => {
    const limit = limits[id] ?? PAGE;
    const left = items.length - limit;
    return <>
      <ul className={stagger ? 'stagger' : undefined}>{items.slice(0, limit).map(row)}</ul>
      {left > 0 && <p className="q-more">
        <button type="button" onClick={() => setLimits(l => ({ ...l, [id]: limit + PAGE }))}>{t('dash.more', { n: left })}</button>
        <button type="button" className="q-more-all" onClick={() => setLimits(l => ({ ...l, [id]: Infinity }))}>{t('dash.moreAll')}</button>
      </p>}
    </>;
  };
  const section = (id: string, label: string, items: Draft[], empty?: string) => narrowed && !items.length ? null : <section className={`q-section q-${id}`} aria-labelledby={`q-${id}`} data-section={id}>
    <h2 id={`q-${id}`}>{label}<span className="q-count figures">{items.length}</span></h2>
    {items.length ? page(id, items, true) : empty && <p className="q-empty">{empty}</p>}
  </section>;
  const clear = () => { narrow({ text: '', folder: null, status: 'all' }); findRef.current?.focus(); };
  // Shown exactly when `q` can narrow anything, so a filter that is on always has its control and its reset on screen.
  const toolbar: ReactNode = tools && <div className="dash-tools" role="search">
    <label className="dash-find">
      <svg className="dash-find-icon" viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><circle cx="7" cy="7" r="4.6" fill="none" stroke="currentColor" strokeWidth="1.3" /><path d="M10.4 10.4 14 14" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" /></svg>
      <span className="sr-only">{t('dash.find.label')}</span>
      <input ref={findRef} type="search" value={query.text} placeholder={t('dash.find.placeholder')} aria-keyshortcuts="/" autoComplete="off" spellCheck={false}
        onChange={e => narrow({ text: e.target.value })}
        onKeyDown={e => { if (e.key === 'Escape') { e.preventDefault(); if (query.text) narrow({ text: '' }); else e.currentTarget.blur(); } }} />
      {!query.text && <kbd className="dash-find-key" aria-hidden="true">/</kbd>}
    </label>
    {folders.length >= 2 && <label className="dash-folder">
      <span className="sr-only">{t('dash.find.folder')}</span>
      <select value={q.folder === null ? '*' : `f:${q.folder}`} onChange={e => narrow({ folder: e.target.value === '*' ? null : e.target.value.slice(2) })}>
        <option value="*">{t('dash.find.allFolders', { n: shown.length })}</option>
        {folders.map(f => <option key={f.folder} value={`f:${f.folder}`}>{t('dash.find.folderOption', { folder: folderLabel(f.folder), n: f.n })}</option>)}
      </select>
    </label>}
    <div className="dash-seg dash-sort" role="group" aria-label={t('dash.find.sort')} data-on={query.sort}>
      {(['updated', 'name'] as const).map(k => <button type="button" key={k} aria-pressed={query.sort === k} onClick={() => narrow({ sort: k })}>{t(`dash.sort.${k}`)}</button>)}
    </div>
    {states && pills && <StatusSegments status={q.status} states={states} onSelect={status => narrow({ status })} />}
    {narrowed && <p className="dash-find-count" role="status">{t('dash.find.count', { n: found, total: shown.length })}</p>}
  </div>;
  const loaded = new Date(scan.scannedAt);
  const createFolders = scan.scope?.folders && scan.scope.folders.length > 0
    ? scan.scope.folders
    : [...new Set(['', ...scan.drafts.map(d => d.folder ?? '')])].sort((a, b) => a.localeCompare(b));
  // With one place the list says where it is in its one quiet line below; with more, the places sit above the list.
  const several = places.list.length >= 2;
  const git = scan.scope?.kind === 'github' ? scan.scope.git : null;
  return <main className="dash">
    <div className="dash-head">
      <h1>{t('dash.title')}</h1>
      {/* A quiet live summary and, in plain workspaces, the button to start a new draft. */}
      <div className="dash-head-right">
        <p className="dash-summary">
          {states ? states.writing > 0 && <span className="dash-pill">{t('dash.sectionWriting')} {states.writing}</span>
            : live.length > 0 && <span className="dash-pill">{t('dash.summary.live', { n: live.length })}</span>}
          {published.length > 0 && <span className="dash-pill">{t('dash.summary.published', { n: published.length })}</span>}
          <time className="dash-synced" dateTime={scan.scannedAt} title={t('dash.loadedAt', { date: loaded.toLocaleString(localeTag()) })}>{t('dash.loadedAt', { date: loaded.toLocaleTimeString(localeTag(), { hour: '2-digit', minute: '2-digit' }) })}</time>
        </p>
        {scan.plain && <button type="button" className="dash-new-btn" disabled={busy} onClick={() => { setActionError(''); setLifecycleNotice(''); setCreateOpen(true); }}>{t('draft.new.button')}</button>}
      </div>
    </div>
    {several && <WorkspaceBar places={places} git={git} />}
    {actionError && <p className="q-notice dash-error" role="alert">{actionError}</p>}
    {lifecycleNotice && !actionError && !last && <p className="q-notice" role="status">{lifecycleNotice}</p>}
    {last && !actionError && <p className="q-notice" role="status">
      {<>{t(last!.archived ? 'dash.noticeArchived' : 'dash.noticeRestored', { label: last!.label })}<button type="button" className="q-undo" disabled={busy} onClick={() => void setArchived(last!.slugs, !last!.archived, last!.label, true)}>{t('action.undo')}</button></>}
    </p>}
    {orient && <section className="dash-orient" aria-labelledby="dash-orient-title">
      <div className="dash-orient-text">
        <h2 className="dash-orient-title" id="dash-orient-title">{t('dash.hint.heading')}</h2>
        <p className="dash-orient-note">{t('dash.hint.note')}</p>
      </div>
      <div className="dash-orient-actions">
        <a className="dash-orient-open" href={`/r/${openRun(orient).key}/`} onClick={open(`/r/${openRun(orient).key}/`)}>{t('dash.hint.title')}<span className="dash-orient-arrow" aria-hidden="true">→</span></a>
        <a className="dash-orient-target" href={`/r/${openRun(orient).key}/`} onClick={open(`/r/${openRun(orient).key}/`)}>{t('dash.hint.target', { title: orient.title })}</a>
        {onRescope && scan.scope && live.length >= PAGE && <button type="button" className="dash-orient-narrow" onClick={() => onRescope(rescopeOf(scan.scope!))}>{t('dash.hint.narrow')}</button>}
      </div>
      <button type="button" className="dash-orient-close" aria-label={t('dash.hint.dismiss')} onClick={() => { try { localStorage.setItem(HINT_KEY, '1'); } catch { /* it comes back next time, which is harmless */ } setHint(false); }}><CloseIcon /></button>
    </section>}
    {candidates && scan.drafts.length > 0 && <CandidateQueue variant="banner" active={active} titles={Object.fromEntries(scan.drafts.map(d => [d.slug, d.title]))} onChanged={onJudgmentsChanged} />}
    {toolbar}
    {scan.drafts.length === 0 ? <p className="dash-empty">{t('dash.emptyRoot', { root: scan.plain ? scan.scope?.root ?? '' : scan.root })}</p> : <>
      {narrowed && found === 0 ? <div className="dash-nomatch" role="status">
        <p>{t('dash.find.none')}</p>
        <button type="button" onClick={clear}>{t('dash.find.clear')}</button>
      </div> : live.length === 0 ? <p className="dash-empty">{t(archivedList.length ? 'dash.emptyLive' : 'dash.emptyAll')}</p> : scan.plain ? <>
        {section('writing', t('dash.sectionWriting'), mine, t('dash.sectionEmpty'))}
        {rest.length > 0 && section('finished', t('dash.sectionFinished'), rest)}
      </> : <>
        {section('author', t('dash.sectionAuthor', { author }), mine, t('dash.sectionEmpty'))}
        {agents.length > 0 && section('agents', t('dash.sectionAgents'), agents)}
        {rest.length > 0 && section('rest', t('dash.sectionRest'), rest)}
      </>}
      {published.length > 0 && !(narrowed && found === 0) && <section className="q-section q-published" data-section="published">
        <h2><button type="button" className="q-fold" aria-expanded={showPublished} onClick={() => setShowPublished(v => !v)}>{t('dash.published', { n: published.length })}<span className="q-chevron" aria-hidden="true" /></button></h2>
        {showPublished && <>
          {page('published', published)}
          <p className="q-bulk"><button type="button" className="q-archive" disabled={busy} onClick={() => void setArchived(published.map(d => d.slug), true, t('dash.published', { n: published.length }))}>{t('dash.archivePublished')}</button></p>
        </>}
      </section>}
      {archivedList.length > 0 && <section className="q-section q-published q-archived" data-section="archived">
        <h2><button type="button" className="q-fold" aria-expanded={showArchived} onClick={() => setShowArchived(v => !v)}>{t('dash.archived', { n: archivedList.length })}<span className="q-chevron" aria-hidden="true" /></button></h2>
        {showArchived && <ul>{archivedList.map(row)}</ul>}
      </section>}
    </>}
    {scan.scope?.kind && <ScopeLine scope={scan.scope} git={several ? null : git} onRescope={onRescope} />}
    {scan.scope?.limits && (scan.scope.limits.files || scan.scope.limits.deeper) && <ul className="dash-warnings" role="status">{scan.scope.limits.files && <li>{t('dash.scope.limitFiles')}</li>}{scan.scope.limits.deeper && <li>{t('dash.scope.limitDeep')}</li>}</ul>}
    {scan.warnings.length > 0 && <ul className="dash-warnings" role="status">{scan.warnings.map(w => <li key={w}>{w}</li>)}</ul>}
    {(scan.skippedFiles.length > 0 || activityLog) && <footer className="dash-foot">
      {scan.skippedFiles.length > 0 && <p>{t('dash.skipped', { n: scan.skippedFiles.length })}</p>}
      {activityLog && <ActivityLog />}
    </footer>}
    {createOpen && <CreateDraftDialog
      folders={createFolders}
      initialFolder={q.folder ?? createFolders[0] ?? ''}
      onCancel={() => setCreateOpen(false)}
      onCreated={created => {
        setCreateOpen(false);
        changes.current++;
        void refresh();
        if (onOpen) onOpen(created.url); else location.assign(created.url);
      }}
    />}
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
