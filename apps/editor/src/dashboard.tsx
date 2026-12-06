import { useCallback, useEffect, useRef, useState } from 'react';
import './dashboard.css';
import ActivityLog from './activity-log';
import CandidateQueue from './candidates';
import { t, getLang, localeTag, tLabel, type MessageKey } from './i18n';
import ja from './locales/ja';
import type { Scope as RescopeScope } from './setup';
import { getJson, failureOf, Loading, LoadError, type LoadFailure } from './load-state';

type Ci = { state: 'success' | 'failure' | 'pending' | 'none'; total: number; failing: string[]; pending: number };
type Gate = { verdict: 'MERGE_OK' | 'NEEDS_AUTHOR' | 'MANUAL_CHECK' | 'BLOCKED'; headSha: string | null; stale: boolean; at: string; url: string | null };
type Pr = { url: string; number: number; state: 'open' | 'merged' | 'closed' | 'unknown'; error?: string; via?: 'record' | 'report' | 'branch'; branch?: string; ci?: Ci | null; gate?: Gate | null; unresolvedReviews?: number | null };
type Run = { key: string; relPath: string; targets: { id: string; title: string; finished: boolean }[] };
type Draft = {
  slug: string; title: string; medium: string | null; stage: string; stageLabel: string; waitingOn: 'agent' | 'author' | 'ci' | 'none';
  openDecisions: number | null; placeholders: string[]; due: string | null; dueFrom: string | null; source: 'folder' | 'manual'; prs: Pr[]; editorRuns: Run[]; overridden: boolean; archived: boolean; reasons: string[]; warnings: string[];
};
type ScanScope = { kind: 'obsidian' | 'github' | 'folder' | 'sample' | null; folders: string[] | null; frontmatter?: { key: string; value: string }; root: string; count: number; limits: { files: boolean; deeper: boolean } };
// plain: a folder of the writer's own files. `signature` then names the state of those files when the list was read.
type Scan = { root: string; author: string; scannedAt: string; drafts: Draft[]; skippedFiles: string[]; warnings: string[]; scope?: ScanScope; plain?: boolean; signature?: string };
const WATCH_MS = 1000;
const HINT_KEY = 'bragi.hint.review.dismissed';
const hintDismissed = () => { try { return localStorage.getItem(HINT_KEY) === '1'; } catch { return false; } };
// The server's stage names and the default author come in Japanese; they read in the writer's language unless the settings changed them.
const STAGE_KEYS = ['writing', 'awaiting-decision', 'awaiting-confirm', 'awaiting-pr', 'pr-unknown', 'gate-ci', 'merge-ready', 'published'];
const DEFAULT_AUTHOR = ja['dash.author'];

const CI_LABEL: Record<Ci['state'], MessageKey> = { success: 'dash.ci.success', failure: 'dash.ci.failure', pending: 'dash.ci.pending', none: 'dash.ci.none' };
const GATE_LABEL: Record<Gate['verdict'], MessageKey> = { MERGE_OK: 'dash.gate.MERGE_OK', NEEDS_AUTHOR: 'dash.gate.NEEDS_AUTHOR', MANUAL_CHECK: 'dash.gate.MANUAL_CHECK', BLOCKED: 'dash.gate.BLOCKED' };
const PR_STATE: Record<Pr['state'], MessageKey> = { open: 'dash.pr.open', merged: 'dash.pr.merged', closed: 'dash.pr.closed', unknown: 'dash.pr.unknown' };
const byTitle = (a: Draft, b: Draft) => a.title.localeCompare(b.title, getLang());
// Inside the agents and CI section, CI comes first (closest to done), then the agent.
const AGENT_ORDER = { ci: 0, agent: 1, author: 2, none: 3 } as const;
const openRun = (d: Draft) => d.editorRuns.find(r => r.targets.some(t => !t.finished)) ?? d.editorRuns[0];

// Archiving only flags the article; the same call with false brings it back.
const postArchived = async (slug: string, archived: boolean) => {
  const r = await fetch('/api/drafts/archive', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ slug, archived }) });
  if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error ?? `HTTP ${r.status}`);
};

// The list is a queue: the author's turn on top, then what agents and CI hold, then anything else. Published and put-away work is folded.
export default function Dashboard({ active = true, onOpen, onCount, onRescope, activityLog = false, candidates = false, onJudgmentsChanged }: { active?: boolean; onOpen?: (path: string) => void; onCount?: (n: number) => void; onRescope?: (scope: RescopeScope) => void; activityLog?: boolean; candidates?: boolean; onJudgmentsChanged?: () => void }) {
  const [scan, setScan] = useState<Scan>();
  const [failure, setFailure] = useState<LoadFailure | null>(null);
  const [loading, setLoading] = useState(true);
  const [showPublished, setShowPublished] = useState(false);
  const [showArchived, setShowArchived] = useState(false);
  const [busy, setBusy] = useState(false);
  // The last archive or restore, for the one-line notice and its undo.
  const [last, setLast] = useState<{ slugs: string[]; archived: boolean; label: string } | null>(null);
  const [actionError, setActionError] = useState('');
  const [attempt, setAttempt] = useState(0);
  const [hint, setHint] = useState(!hintDismissed());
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
  useEffect(() => { if (scan) onCount?.(scan.drafts.filter(d => !d.archived && d.stage !== 'published').length); }, [scan, onCount]);
  if (!scan && failure) return <main className="dash"><h1>{t('dash.title')}</h1><LoadError what={t('dash.what')} failure={failure} retrying={loading} onRetry={() => setAttempt(n => n + 1)} /></main>;
  if (!scan) return <main className="dash" aria-busy="true"><h1>{t('dash.title')}</h1><Loading /></main>;
  const setArchived = async (slugs: string[], archived: boolean, label: string, undo = false) => {
    setBusy(true); setActionError(''); changes.current++;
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
  const shown = scan.drafts.filter(d => !d.archived);
  const archivedList = scan.drafts.filter(d => d.archived).sort(byTitle);
  const live = shown.filter(d => d.stage !== 'published');
  const published = shown.filter(d => d.stage === 'published').sort(byTitle);
  const mine = live.filter(d => d.waitingOn === 'author').sort(byTitle);
  const agents = live.filter(d => d.waitingOn === 'agent' || d.waitingOn === 'ci').sort((a, b) => AGENT_ORDER[a.waitingOn] - AGENT_ORDER[b.waitingOn] || byTitle(a, b));
  const rest = live.filter(d => d.waitingOn === 'none').sort(byTitle);
  const author = scan.author === DEFAULT_AUTHOR ? t('dash.author') : scan.author;
  const stageText = (d: Draft) => {
    const key = `dash.stage.${d.stage}` as MessageKey;
    return STAGE_KEYS.includes(d.stage) && d.stageLabel === (ja[key] as string).replaceAll('{author}', scan.author) ? t(key, { author }) : d.stageLabel;
  };
  const firstSlug = scan.scope?.kind && hint ? (mine[0] ?? agents[0] ?? rest[0])?.slug : undefined;
  const row = (d: Draft) => {
    const run = openRun(d);
    const href = run ? `/r/${run.key}/` : undefined;
    // In a plain folder the section already says writing or finished, so the second line is one short phrase, never a joined string.
    const meta = scan.plain
      ? [d.openDecisions != null && d.openDecisions > 0 ? t('dash.row.open', { n: d.openDecisions }) : t(d.stage === 'finished' ? 'dash.row.finished' : 'dash.row.writing')]
      : [d.medium && tLabel('dash.medium', d.medium), stageText(d), d.due && t('dash.due', { date: d.due })].filter(Boolean);
    const hinted = d.slug === firstSlug && href;
    // A finished row in a plain folder already names its way back in (the resume link), which is its arrow.
    const resumable = scan.plain && d.stage === 'finished' && href;
    return <li className={`q-row${hinted ? ' q-hinted' : ''}${href ? ' q-openable' : ''}`} key={d.slug} data-slug={d.slug} data-waiting={d.waitingOn} data-stage={d.stage}>
      <div className="q-body">
      <h3 className="q-title">{href ? <a className="open" href={href} onClick={e => { if (onOpen && !newTab(e)) { e.preventDefault(); onOpen(href); } }}>{d.title}</a> : <span title={t('dash.noRun')}>{d.title}</span>}</h3>
      <p className="q-meta">
        <span className="q-meta-text" title={[d.reasons.join('\n'), d.dueFrom && t('dash.dueFrom', { source: d.dueFrom })].filter(Boolean).join('\n') || undefined}>{meta.join(t('sep'))}</span>
        {d.openDecisions != null && d.openDecisions > 0 && <span className="badge" title={d.placeholders.length ? t('dash.placeholders', { items: d.placeholders.join(' / ') }) : undefined}>{t('dash.open', { n: d.openDecisions })}</span>}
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
      {resumable && <a className="q-resume" href={href} aria-label={t('dash.row.resumeAria', { title: d.title })} onClick={e => { if (onOpen && !newTab(e)) { e.preventDefault(); onOpen(href); } }}>{t('dash.row.resume')}</a>}
      {hinted && <div className="q-hint"><a href={href} onClick={e => { if (onOpen && !newTab(e)) { e.preventDefault(); onOpen(href!); } }}>{t('dash.hint.title')} ›</a><p>{t('dash.hint.note')}</p></div>}
      {hinted && <button type="button" className="q-hint-close" aria-label={t('dash.hint.dismiss')} onClick={() => { try { localStorage.setItem(HINT_KEY, '1'); } catch { /* it comes back next time, which is harmless */ } setHint(false); }}>×</button>}
      <button type="button" className="q-archive" disabled={busy} aria-label={t(d.archived ? 'dash.restoreAria' : 'dash.archiveAria', { title: d.title })} onClick={() => void setArchived([d.slug], !d.archived, t('dash.quoteTitle', { title: d.title }))}>{t(d.archived ? 'dash.restore' : 'dash.archive')}</button>
      {href && !resumable && <span className="q-go" aria-hidden="true">→</span>}
    </li>;
  };
  const section = (id: string, label: string, items: Draft[], empty?: string) => <section className={`q-section q-${id}`} aria-labelledby={`q-${id}`} data-section={id}>
    <h2 id={`q-${id}`}>{label}<span className="q-count">{items.length}</span></h2>
    {items.length ? <ul className="stagger">{items.map(row)}</ul> : empty && <p className="q-empty">{empty}</p>}
  </section>;
  const loaded = new Date(scan.scannedAt);
  return <main className="dash">
    <div className="dash-head">
      <h1>{t('dash.title')}</h1>
      {/* A quiet live summary: what is in progress, what is out, and when the list was read (the full date on hover). */}
      <p className="dash-summary">
        {live.length > 0 && <span className="dash-pill">{t('dash.summary.live', { n: live.length })}</span>}
        {published.length > 0 && <span className="dash-pill">{t('dash.summary.published', { n: published.length })}</span>}
        <time className="dash-synced" dateTime={scan.scannedAt} title={t('dash.loadedAt', { date: loaded.toLocaleString(localeTag()) })}>{t('dash.loadedAt', { date: loaded.toLocaleTimeString(localeTag(), { hour: '2-digit', minute: '2-digit' }) })}</time>
      </p>
    </div>
    {actionError && <p className="q-notice dash-error" role="alert">{actionError}</p>}
    {last && !actionError && <p className="q-notice" role="status">
      {<>{t(last!.archived ? 'dash.noticeArchived' : 'dash.noticeRestored', { label: last!.label })}<button type="button" className="q-undo" disabled={busy} onClick={() => void setArchived(last!.slugs, !last!.archived, last!.label, true)}>{t('action.undo')}</button></>}
    </p>}
    {candidates && scan.drafts.length > 0 && <CandidateQueue variant="banner" active={active} titles={Object.fromEntries(scan.drafts.map(d => [d.slug, d.title]))} onChanged={onJudgmentsChanged} />}
    {scan.drafts.length === 0 ? <p className="dash-empty">{t('dash.emptyRoot', { root: scan.root })}</p> : <>
      {live.length === 0 ? <p className="dash-empty">{t(archivedList.length ? 'dash.emptyLive' : 'dash.emptyAll')}</p> : scan.plain ? <>
        {section('writing', t('dash.sectionWriting'), mine, t('dash.sectionEmpty'))}
        {rest.length > 0 && section('finished', t('dash.sectionFinished'), rest)}
      </> : <>
        {section('author', t('dash.sectionAuthor', { author }), mine, t('dash.sectionEmpty'))}
        {agents.length > 0 && section('agents', t('dash.sectionAgents'), agents)}
        {rest.length > 0 && section('rest', t('dash.sectionRest'), rest)}
      </>}
      {published.length > 0 && <section className="q-section q-published" data-section="published">
        <h2><button type="button" className="q-fold" aria-expanded={showPublished} onClick={() => setShowPublished(v => !v)}>{t('dash.published', { n: published.length })}<span className="q-chevron" aria-hidden="true" /></button></h2>
        {showPublished && <>
          <ul>{published.map(row)}</ul>
          <p className="q-bulk"><button type="button" className="q-archive" disabled={busy} onClick={() => void setArchived(published.map(d => d.slug), true, t('dash.published', { n: published.length }))}>{t('dash.archivePublished')}</button></p>
        </>}
      </section>}
      {archivedList.length > 0 && <section className="q-section q-published q-archived" data-section="archived">
        <h2><button type="button" className="q-fold" aria-expanded={showArchived} onClick={() => setShowArchived(v => !v)}>{t('dash.archived', { n: archivedList.length })}<span className="q-chevron" aria-hidden="true" /></button></h2>
        {showArchived && <ul>{archivedList.map(row)}</ul>}
      </section>}
    </>}
    {scan.scope?.kind && <ScopeLine scope={scan.scope} onRescope={onRescope} />}
    {scan.scope?.limits && (scan.scope.limits.files || scan.scope.limits.deeper) && <ul className="dash-warnings" role="status">{scan.scope.limits.files && <li>{t('dash.scope.limitFiles')}</li>}{scan.scope.limits.deeper && <li>{t('dash.scope.limitDeep')}</li>}</ul>}
    {scan.warnings.length > 0 && <ul className="dash-warnings" role="status">{scan.warnings.map(w => <li key={w}>{w}</li>)}</ul>}
    {(scan.skippedFiles.length > 0 || activityLog) && <footer className="dash-foot">
      {scan.skippedFiles.length > 0 && <p>{t('dash.skipped', { n: scan.skippedFiles.length })}</p>}
      {activityLog && <ActivityLog />}
    </footer>}
  </main>;
}

// Cmd/Ctrl/Shift/Alt or a non-primary click keeps the browser's own link behavior (new tab, new window).
const newTab = (e: { button: number; metaKey: boolean; ctrlKey: boolean; shiftKey: boolean; altKey: boolean }) => e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey;

// What the list holds, in a line, with the way to change it. The range is the writer's own choice, so it is always said.
function ScopeLine({ scope, onRescope }: { scope: ScanScope; onRescope?: (scope: RescopeScope) => void }) {
  const raw = scope.folders ?? [];
  const tops = new Set(raw.map(f => f.split('/')[0]));
  const folderSub = scope.kind === 'folder' && raw.length > 0 && raw.every(f => f !== '') && tops.size === 1 ? (raw.length === 1 ? raw[0] : [...tops][0]) : null;
  const named = scope.kind === 'obsidian' || scope.kind === 'github';
  const folders = raw.map(f => (f === '' ? t('dash.scope.top') : f));
  const list = folderSub ?? (folders.length > 2 ? t('dash.scope.more', { first: folders[0], n: folders.length - 1 }) : folders.join(t('sep')));
  const where = (folderSub || (named && folders.length)) ? t('dash.scope.line', { root: scope.root, folders: list, n: scope.count }) : t('dash.scope.whole', { root: scope.root, n: scope.count });
  return <p className="dash-scope">{where}{scope.frontmatter && t('dash.scope.fm', scope.frontmatter)}{onRescope && <button type="button" className="dash-scope-change" onClick={() => onRescope({ kind: scope.kind!, folders: raw, ...(scope.frontmatter ? { frontmatter: scope.frontmatter } : {}) })}>{t('dash.scope.change')}</button>}</p>;
}
