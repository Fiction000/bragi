import { useCallback, useEffect, useId, useRef, useState, type RefObject } from 'react';
import { CloseIcon } from './close-icon';
import ConfirmDialog from './confirm-dialog';
import { BragiIcon, type BragiIconName } from './icons';
import { ledgerScopeIconFor, viewIconFor } from './icon-resolve';
import './dashboard.css';
import { t, tLabel } from './i18n';
import { formatLedgerSource, formatScope, mediumLabel } from './display-names';
import { sourceDraft } from './provenance.mjs';
import { getJson, failureOf, Loading, LoadError, type LoadFailure } from './load-state';
import { afterProposalWrites } from './proposal-writes';
import { useSlidingIndicator } from './view-transition';
import { roving } from './roving';
import { ExamplesView, type Example } from './examples';
import { openRunOf } from './run-selection.mjs';
import { useSlashFind } from './slash-find';

type Meta = { id: string; scope: 'draft' | 'medium' | 'global'; medium: string | null; draft: string | null; kind: string; status: 'active' | 'retired'; decided_by: string; decided_at: string; source: string; check: { type: string }; retired_at?: string };
type Decision = { meta: Meta; body: string; file: string };
type Ledger = { dir?: string; decisions: Decision[]; problems: { file: string; message: string }[] };

export const kindLabel = (kind: string) => tLabel('kind', kind);
// The decision text is Markdown, but only the little that decisions use: paragraphs, line breaks, **bold**, `code`.
// It is built as React elements from plain text, so nothing in a file can become HTML.
function inline(text: string, key: string) {
  return text.split(/(\*\*[^*]+\*\*|`[^`]+`)/).filter(Boolean).map((part, i) => {
    if (part.startsWith('**') && part.endsWith('**') && part.length > 4) return <strong key={`${key}${i}`}>{part.slice(2, -2)}</strong>;
    if (part.startsWith('`') && part.endsWith('`') && part.length > 2) return <code key={`${key}${i}`}>{part.slice(1, -1)}</code>;
    return part;
  });
}
export function Markdown({ text }: { text: string }) {
  return <>{text.trim().split(/\n\s*\n/).map((para, i) => <p key={i}>{para.split('\n').flatMap((line, j) => [j > 0 ? <br key={`b${j}`} /> : null, ...inline(line, `${i}-${j}-`)])}</p>)}</>;
}

// The scope on one line: localized medium, article and title, or all.
export function scopeLabel(m: { scope: 'draft' | 'medium' | 'global'; medium: string | null; draft: string | null }, titles?: Record<string, string>) {
  return formatScope(m, titles);
}

// Compact single-line chip label for the ledger table; full scope stays in the title attribute.
function scopeChipLabel(m: { scope: 'draft' | 'medium' | 'global'; medium: string | null; draft: string | null }, titles?: Record<string, string>): string {
  if (m.scope === 'global') return t('scope.global');
  if (m.scope === 'medium') return m.medium ? mediumLabel(m.medium) : t('scope.medium');
  const title = m.draft && titles && Object.hasOwn(titles, m.draft) ? titles[m.draft] : m.draft;
  return title || t('scope.draft');
}
// Where a decision came from, in words: the article's title (the list's current one, else the one stored with the source),
// else a localized source label; a drafts/ path whose article cannot be named says so instead of showing the path.
// An article that can still be opened is a real link to it; anything else is plain text, never a link look-alike.
export function Source({ source, titles, runs }: { source: string; titles?: Record<string, string>; runs?: Record<string, string> }) {
  const { label, anchor } = formatLedgerSource(source, titles);
  const folder = sourceDraft(source);
  const href = folder && runs && Object.hasOwn(runs, folder) ? runs[folder] : null;
  return <span className="ledger-source">{href ? <a className="source-name is-link" href={href}>{label}</a> : <span className="source-name">{label}</span>}{anchor && <small>{t('ledger.sourceAnchor', { anchor })}</small>}</span>;
}

type ScopeFilter = 'all' | Meta['scope'];
const SCOPE_ORDER: Meta['scope'][] = ['global', 'medium', 'draft'];
const KIND_ORDER = ['phrasing', 'structure', 'fact', 'fact-policy', 'tag-policy'];

/** One row of choices for a filter bar on either ledger tab: a radiogroup that is one tab stop (arrow keys choose). The
    static label stands apart; the choices sit on one sunken track, the chosen one a paper tile. */
export function FilterGroup<T extends string>({ label, options, value, onChange }: { label: string; options: [T, string][]; value: T; onChange: (v: T) => void }) {
  const keys = roving(options.map(([v]) => v), value, onChange);
  return <div className="ledger-filter" role="radiogroup" aria-label={label} onKeyDown={keys.onKeyDown}>
    <span className="ledger-filter-label" aria-hidden="true">{label}</span>
    <span className="seg-track">{options.map(([v, text]) => <button key={v} type="button" role="radio" aria-checked={value === v} tabIndex={keys.tabIndex(v)} onClick={() => onChange(v)}>{text}</button>)}</span>
  </div>;
}

/** A filter with more choices than a row can show at a glance: the label, then one select that reads like the list's folder picker. */
function FilterSelect({ label, options, value, onChange }: { label: string; options: [string, string][]; value: string; onChange: (v: string) => void }) {
  const id = useId();
  return <div className="ledger-filter ledger-filter-select">
    <label className="ledger-filter-label" htmlFor={id}>{label}</label>
    <span className="dash-folder ledger-select"><select id={id} value={value} onChange={e => onChange(e.target.value)}>{options.map(([v, text]) => <option key={v} value={v}>{text}</option>)}</select></span>
  </div>;
}

/** The search box of either ledger tab, with its own clear button; `/` comes here. */
export function FindBox({ inputRef, value, onChange, label, placeholder }: { inputRef: RefObject<HTMLInputElement | null>; value: string; onChange: (v: string) => void; label: string; placeholder: string }) {
  useSlashFind(inputRef);
  return <label className="dash-find ledger-find">
    <svg className="dash-find-icon" viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><circle cx="7" cy="7" r="4.6" fill="none" stroke="currentColor" strokeWidth="1.25" /><path d="M10.4 10.4 14 14" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" /></svg>
    <span className="sr-only">{label}</span>
    <input ref={inputRef} type="search" value={value} placeholder={placeholder} aria-keyshortcuts="/" autoComplete="off" spellCheck={false}
      onChange={e => onChange(e.target.value)} onKeyDown={e => { if (e.key === 'Escape' && value) { e.preventDefault(); onChange(''); } }} />
    {value ? <button type="button" className="ledger-find-clear" aria-label={t('ledger.find.clearText')} onClick={() => { onChange(''); inputRef.current?.focus(); }}><CloseIcon /></button>
      : <kbd className="dash-find-key" aria-hidden="true">/</kbd>}
  </label>;
}

export type LedgerView = 'rules' | 'examples';

// The two views of the judgments ledger, one sliding underline between them: the rules and the golden examples.
function ViewSwitch({ view, rules, examples, onView }: { view: LedgerView; rules: number; examples: number | undefined; onView: (v: LedgerView) => void }) {
  const ref = useSlidingIndicator<HTMLDivElement>(view);
  const tabs: [LedgerView, BragiIconName, string, number | undefined][] = [
    ['rules', 'ledger', t('ledger.view.rules'), rules],
    ['examples', 'editor-source', t('ledger.view.examples'), examples],
  ];
  const keys = roving(tabs.map(([id]) => id), view, onView);
  return <div className="ledger-views" role="tablist" aria-label={t('ledger.view.aria')} onKeyDown={keys.onKeyDown} ref={ref}>
    {tabs.map(([id, icon, label, n]) => <button key={id} type="button" role="tab" id={`ledger-view-${id}`} aria-selected={view === id} tabIndex={keys.tabIndex(id)} aria-controls="ledger-view-panel" data-indicator-on={view === id || undefined} onClick={() => onView(id)}>
      <BragiIcon name={icon} size={14} className="ledger-tab-icon" />{label}{n !== undefined && <span className="ledger-views-count figures">{n}</span>}</button>)}
    <span className="slide-indicator is-underline ledger-views-indicator" aria-hidden="true" />
  </div>;
}

export default function LedgerPage({ onChanged, view: asked = 'rules', onView }: { onChanged?: () => void; view?: LedgerView; onView?: (v: LedgerView) => void } = {}) {
  // The address owns the view when there is one (main.tsx); without it the page keeps its own.
  const [ownView, setOwnView] = useState<LedgerView>(asked);
  useEffect(() => setOwnView(asked), [asked]);
  const view = ownView;
  const pick = (v: LedgerView) => { setOwnView(v); onView?.(v); };
  const [examples, setExamples] = useState<Example[]>();
  // A failed read keeps the list already shown; with nothing shown yet it is an error with a retry.
  const [examplesFailure, setExamplesFailure] = useState<LoadFailure | null>(null);
  const [examplesLoading, setExamplesLoading] = useState(false);
  const examplesSeq = useRef(0);
  const loadExamples = useCallback(() => {
    const seq = ++examplesSeq.current; setExamplesLoading(true);
    return getJson<{ examples: Example[] }>('/api/examples', b => Array.isArray(b.examples))
      .then(b => { if (seq === examplesSeq.current) { setExamples(b.examples); setExamplesFailure(null); } })
      .catch(e => { if (seq === examplesSeq.current) setExamplesFailure(failureOf(e)); })
      .finally(() => { if (seq === examplesSeq.current) setExamplesLoading(false); });
  }, []);
  useEffect(() => { void loadExamples(); }, [loadExamples]);
  const putExample = useCallback((made: Example) => setExamples(list => (list?.some(e => e.id === made.id) ? list.map(e => (e.id === made.id ? made : e)) : [made, ...(list ?? [])])), []);
  const [ledger, setLedger] = useState<Ledger>();
  const [error, setError] = useState('');
  const [showRetired, setShowRetired] = useState(false);
  const [find, setFind] = useState('');
  const [scopeFilter, setScopeFilter] = useState<ScopeFilter>('all');
  const [kindFilter, setKindFilter] = useState('all');
  const findRef = useRef<HTMLInputElement>(null);
  const [asking, setAsking] = useState<Decision | null>(null);
  const [busy, setBusy] = useState(false);
  // A retired row fades out before the ledger is read again, so the rows below rise instead of jumping.
  const [leaving, setLeaving] = useState<string | null>(null);
  const [failure, setFailure] = useState<LoadFailure | null>(null);
  const [loading, setLoading] = useState(false);
  const loadSeq = useRef(0);
  const load = useCallback(() => {
    const seq = ++loadSeq.current; setLoading(true);
    return afterProposalWrites().then(() => getJson<Ledger>('/api/ledger', b => Array.isArray(b.decisions)))
      .then(b => { if (seq === loadSeq.current) { setLedger(b); setFailure(null); } })
      .catch(e => { if (seq === loadSeq.current) setFailure(failureOf(e)); })
      .finally(() => { if (seq === loadSeq.current) setLoading(false); });
  }, []);
  useEffect(() => { load(); }, [load]);
  // Sources are named by their article's title; the list knows the titles. If it cannot be read, a source falls back to the file's name.
  const [titles, setTitles] = useState<Record<string, string>>();
  // The examples form picks an article or a medium from the list.
  const [drafts, setDrafts] = useState<{ slug: string; title: string; medium: string | null }[]>([]);
  // An article's editor address, when it has one, so a decision's source can link to it.
  const [runs, setRuns] = useState<Record<string, string>>();
  useEffect(() => {
    let live = true;
    getJson<{ drafts: { slug: string; title: string; medium: string | null; archived?: boolean; hasRepo?: boolean; prs?: unknown[]; editorRuns?: { key: string; relPath?: string; listedAt?: string; selection?: 'any' | 'all'; targets: { finished?: boolean; optional?: boolean; editedAt?: string; finishedAt?: string }[] }[] }[] }>('/api/dashboard', b => Array.isArray(b.drafts)).then(b => {
      if (!live) return;
      setTitles(Object.fromEntries(b.drafts.map(d => [d.slug, d.title])));
      setRuns(Object.fromEntries(b.drafts.flatMap(d => { const run = openRunOf(d); return run ? [[d.slug, `/r/${run.key}/`]] : []; })));
      setDrafts(b.drafts.filter(d => !d.archived).map(d => ({ slug: d.slug, title: d.title, medium: d.medium ?? null })));
    }).catch(() => {});
    return () => { live = false; };
  }, []);

  async function retire(d: Decision) {
    if (busy) return;
    setBusy(true);
    try {
      const r = await fetch('/api/ledger/retire', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: d.meta.id }) });
      const b = await r.json().catch(() => ({}));
      if (!r.ok) { setError(b.error ?? t('err.withStatus', { what: t('ledger.err.retire'), status: r.status })); return; }
      setError('');
      if (!showRetired) { setAsking(null); setLeaving(d.meta.id); await new Promise(done => setTimeout(done, 240)); }
    } catch (e) {
      setError(t('err.withMessage', { what: t('ledger.err.retire'), error: String((e as Error).message ?? e) }));
    } finally {
      setBusy(false); setAsking(null);
      void load().finally(() => setLeaving(null)); onChanged?.();
    }
  }

  const bareTitlebar = <header className="ledger-head titlebar"><div className="ledger-head-left"><h1 className="titlebar-title"><BragiIcon name={viewIconFor('ledger')} size={14} className="titlebar-icon" />{t('ledger.title')}</h1></div></header>;
  if (!ledger && failure) return <main className="dash ledger">{bareTitlebar}<LoadError what={t('ledger.what')} failure={failure} retrying={loading} onRetry={() => void load()} /></main>;
  if (!ledger) return <main className="dash ledger" aria-busy="true">{bareTitlebar}<Loading /></main>;
  const listed = ledger.decisions.filter(d => showRetired || d.meta.status === 'active');
  // The filters offer only what the listed decisions hold; one no longer offered falls back to all.
  const scopes = SCOPE_ORDER.filter(sc => listed.some(d => d.meta.scope === sc));
  const kinds = [...KIND_ORDER.filter(k => listed.some(d => d.meta.kind === k)), ...[...new Set(listed.map(d => d.meta.kind))].filter(k => !KIND_ORDER.includes(k))];
  const scopeOn: ScopeFilter = scopeFilter === 'all' || scopes.includes(scopeFilter) ? scopeFilter : 'all';
  const kindOn = kindFilter === 'all' || kinds.includes(kindFilter) ? kindFilter : 'all';
  const needle = find.trim().toLowerCase();
  const shown = listed.filter(d => (scopeOn === 'all' || d.meta.scope === scopeOn) && (kindOn === 'all' || d.meta.kind === kindOn)
    && (!needle || [d.body, scopeLabel(d.meta, titles), kindLabel(d.meta.kind), formatLedgerSource(d.meta.source, titles).label].some(text => text.toLowerCase().includes(needle))));
  const narrowed = Boolean(needle) || scopeOn !== 'all' || kindOn !== 'all';
  const clearFilters = () => { setFind(''); setScopeFilter('all'); setKindFilter('all'); findRef.current?.focus(); };
  const retired = ledger.decisions.length - ledger.decisions.filter(d => d.meta.status === 'active').length;
  const activeExamples = examples?.filter(e => e.status === 'active').length;
  const media = [...new Set([...drafts.map(d => d.medium), ...ledger.decisions.map(d => d.meta.medium), ...(examples ?? []).map(e => e.medium)].filter((m): m is string => Boolean(m)))].sort((a, b) => a.localeCompare(b, 'ja'));
  const activeRules = ledger.decisions.length - retired;
  return <main className="dash ledger" data-view={view}>
    <header className="ledger-head titlebar">
      <div className="ledger-head-left">
        <h1 className="titlebar-title"><BragiIcon name={viewIconFor(view === 'examples' ? 'examples' : 'ledger')} size={14} className="titlebar-icon" />{view === 'examples' ? t('example.viewTitle') : t('ledger.title')}</h1>
        <span className="ledger-head-count titlebar-count figures">{view === 'examples' ? (activeExamples ?? 0) : activeRules}</span>
        <ViewSwitch view={view} rules={activeRules} examples={activeExamples} onView={pick} />
      </div>
      <div className="ledger-head-side">
        {retired > 0 && view === 'rules' && <p className="dash-meta">{t('ledger.retiredCount', { n: retired })}</p>}
        <label className="ledger-toggle"><input type="checkbox" checked={showRetired} onChange={e => setShowRetired(e.target.checked)} /> {t(view === 'examples' ? 'example.showRetired' : 'ledger.showRetired')}</label>
      </div>
    </header>
    <div key={view} id="ledger-view-panel" role="tabpanel" aria-labelledby={`ledger-view-${view}`} className="ledger-view">
    {view === 'examples' ? (examples ? <ExamplesView examples={examples} showRetired={showRetired} titles={titles} drafts={drafts} media={media} reload={loadExamples} onChange={putExample} />
      : examplesFailure ? <LoadError what={t('example.what')} failure={examplesFailure} retrying={examplesLoading} onRetry={() => void loadExamples()} /> : <Loading />) : <>
    {error && <p role="alert" className="dash-error">{error}</p>}
    {failure && <LoadError what={t('ledger.whatLatest')} failure={failure} retrying={loading} onRetry={() => void load()} />}
    {listed.length > 1 && <div className="ledger-tools" role="search">
      <FindBox inputRef={findRef} value={find} onChange={setFind} label={t('ledger.find.label')} placeholder={t('ledger.find.placeholder')} />
      {scopes.length > 1 && <FilterGroup<ScopeFilter> label={t('col.scope')} value={scopeOn} onChange={setScopeFilter} options={[['all', t('ledger.filter.all')], ...scopes.map(sc => [sc, t(`scope.${sc}`)] as [ScopeFilter, string])]} />}
      {kinds.length > 1 && <FilterSelect label={t('col.kind')} value={kindOn} onChange={setKindFilter} options={[['all', t('ledger.filter.all')], ...kinds.map(k => [k, kindLabel(k)] as [string, string])]} />}
      {narrowed && <p className="ledger-find-count figures" role="status">{t('ledger.find.count', { n: shown.length, total: listed.length })}</p>}
    </div>}
    {shown.length > 0 ? (
      <table className="decision-table">
        <thead><tr><th className="col-body">{t('col.decision')}</th><th className="col-scope">{t('col.scope')}</th><th className="col-kind">{t('col.kind')}</th><th className="col-date">{t('col.decided')}</th><th className="col-action"><span className="sr-only">{t('col.actions')}</span></th></tr></thead>
        <tbody className="stagger">{shown.map(d => {
          const fullScope = scopeLabel(d.meta, titles);
          const chipText = scopeChipLabel(d.meta, titles);
          return <tr key={d.meta.id} data-id={d.meta.id} data-status={d.meta.status} data-scope={d.meta.scope} data-kind={d.meta.kind} className={leaving === d.meta.id ? 'is-leaving' : undefined}>
            <td className="ledger-body">
              <Markdown text={d.body} />
              <div className="ledger-row-source"><Source source={d.meta.source} titles={titles} runs={runs} /></div>
            </td>
            <td className="cell-scope" data-kind-label={kindLabel(d.meta.kind)}>
              <span className="scope-chip" title={fullScope}><BragiIcon name={ledgerScopeIconFor(d.meta.scope)} size={12} className="cell-scope-icon" /><span className="scope-chip-text">{chipText}</span></span>
            </td>
            <td className="cell-kind">{kindLabel(d.meta.kind)}</td>
            <td className="nowrap cell-date"><span className="figures">{d.meta.decided_at}</span></td>
            <td className="cell-action">{d.meta.status === 'active' ? <button type="button" className="ledger-retire" disabled={busy} aria-label={t('ledger.retireAria', { rule: d.body.split(/\n/)[0].slice(0, 40) })} onClick={() => { if (!busy) setAsking(d); }}>{t('ledger.confirm')}</button> : <span className="tag">{t('ledger.retiredTag', { date: d.meta.retired_at ?? '' })}</span>}</td>
          </tr>;
        })}</tbody>
      </table>
    ) : narrowed && listed.length > 0 ? <div className="dash-nomatch ledger-nomatch" role="status">
      <p>{t('ledger.find.none')}</p>
      <button type="button" onClick={clearFilters}>{t('ledger.find.reset')}</button>
    </div> : <p className="dash-empty">{t('ledger.empty')}</p>}
    {ledger.problems.length > 0 && <ul className="dash-warnings" role="status">{ledger.problems.map(p => <li key={p.file}>{t('problem.line', { file: p.file, message: p.message })}</li>)}</ul>}
    </>}
    </div>
    {asking && <ConfirmDialog title={t('ledger.confirmTitle')} danger busy={busy} confirm={t('ledger.confirm')}
      quote={<Markdown text={asking.body.split(/\n\s*\n/)[0]} />}
      meta={[scopeLabel(asking.meta, titles), kindLabel(asking.meta.kind), `${asking.meta.decided_at} ${asking.meta.decided_by}`].join(t('sep'))}
      note={t('ledger.confirmNote')}
      onCancel={() => setAsking(null)} onConfirm={() => void retire(asking)} />}
  </main>;
}
