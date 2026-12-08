import { useCallback, useEffect, useRef, useState } from 'react';
import ConfirmDialog, { shortSource } from './confirm-dialog';
import CandidateQueue from './candidates';
import './dashboard.css';
import { t, tLabel } from './i18n';
import { articleTitleFor, sourceDraft } from './provenance.mjs';
import { getJson, failureOf, Loading, LoadError, type LoadFailure } from './load-state';
import { useSlidingIndicator } from './view-transition';
import { ExamplesView, type Example } from './examples';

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

// The scope on one line: medium, article and slug, or all.
export function scopeLabel(m: { scope: 'draft' | 'medium' | 'global'; medium: string | null; draft: string | null }, titles?: Record<string, string>) {
  // An article is named by its title when the list knows it, not by its folder name.
  const draft = m.draft && titles && Object.hasOwn(titles, m.draft) ? titles[m.draft] : m.draft;
  const what = m.scope === 'medium' ? m.medium : m.scope === 'draft' ? draft : null;
  return what ? t('scope.with', { scope: t(`scope.${m.scope}`), what }) : t(`scope.${m.scope}`);
}
// Where a decision came from, in words: the article's title (the list's current one, else the one stored with the source),
// else the name of the file it was read from; a drafts/ path whose article cannot be named says so instead of showing the path.
export function Source({ source, titles }: { source: string; titles?: Record<string, string> }) {
  const title = articleTitleFor(source, titles);
  const s = shortSource(source);
  const label = title ? t('ledger.fromArticle', { title }) : sourceDraft(source) ? t('ledger.fromGone') : s.name;
  return <span className="ledger-source" title={source}><span className="source-name">{label}</span>{!title && !sourceDraft(source) && s.anchor && <small>{s.anchor}</small>}</span>;
}

// The ⋯ of one row (D-10a): a small menu with Retire… only.
function RowMenu({ onRetire }: { onRetire: () => void }) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const close = (e: Event) => { if (!ref.current?.contains(e.target as Node)) setOpen(false); };
    const esc = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(false); };
    document.addEventListener('pointerdown', close); document.addEventListener('keydown', esc);
    return () => { document.removeEventListener('pointerdown', close); document.removeEventListener('keydown', esc); };
  }, [open]);
  return <div className="row-menu" ref={ref} onBlur={e => { if (!ref.current?.contains(e.relatedTarget as Node | null)) setOpen(false); }}>
    <button type="button" className="row-menu-trigger" aria-label={t('ledger.rowActions')} aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen(v => !v)}>⋯</button>
    {open && <div className="row-menu-list" role="menu"><button type="button" role="menuitem" onClick={() => { setOpen(false); onRetire(); }}>{t('ledger.retireMenu')}</button></div>}
  </div>;
}

export type LedgerView = 'rules' | 'examples';

// The two views of the Judgments tab, one sliding underline between them: the rules (with the candidates), and the golden examples.
function ViewSwitch({ view, rules, examples, onView }: { view: LedgerView; rules: number; examples: number | undefined; onView: (v: LedgerView) => void }) {
  const ref = useSlidingIndicator<HTMLDivElement>(view);
  const tabs: [LedgerView, string, number | undefined][] = [['rules', t('ledger.view.rules'), rules], ['examples', t('ledger.view.examples'), examples]];
  return <div className="ledger-views" role="tablist" aria-label={t('ledger.view.aria')} ref={ref}>
    {tabs.map(([id, label, n]) => <button key={id} type="button" role="tab" id={`ledger-view-${id}`} aria-selected={view === id} aria-controls="ledger-view-panel" data-indicator-on={view === id || undefined} onClick={() => onView(id)}>
      {label}{n !== undefined && <span className="ledger-views-count figures">{n}</span>}</button>)}
    <span className="slide-indicator is-underline ledger-views-indicator" aria-hidden="true" />
  </div>;
}

export default function LedgerPage({ onChanged, focusCandidates = false, view: asked = 'rules', onView }: { onChanged?: () => void; focusCandidates?: boolean; view?: LedgerView; onView?: (v: LedgerView) => void } = {}) {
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
  const [asking, setAsking] = useState<Decision | null>(null);
  const [busy, setBusy] = useState(false);
  // A retired row fades out before the ledger is read again, so the rows below rise instead of jumping.
  const [leaving, setLeaving] = useState<string | null>(null);
  const [failure, setFailure] = useState<LoadFailure | null>(null);
  const [loading, setLoading] = useState(false);
  const loadSeq = useRef(0);
  const load = useCallback(() => {
    const seq = ++loadSeq.current; setLoading(true);
    return getJson<Ledger>('/api/ledger', b => Array.isArray(b.decisions))
      .then(b => { if (seq === loadSeq.current) { setLedger(b); setFailure(null); } })
      .catch(e => { if (seq === loadSeq.current) setFailure(failureOf(e)); })
      .finally(() => { if (seq === loadSeq.current) setLoading(false); });
  }, []);
  useEffect(() => { load(); }, [load]);
  // Candidates are named by their article's title; the list knows the titles. If it cannot be read, the queue falls back to the file's name.
  const [titles, setTitles] = useState<Record<string, string>>();
  // The examples form picks an article or a medium from the list.
  const [drafts, setDrafts] = useState<{ slug: string; title: string; medium: string | null }[]>([]);
  useEffect(() => {
    let live = true;
    getJson<{ drafts: { slug: string; title: string; medium: string | null; archived?: boolean }[] }>('/api/dashboard', b => Array.isArray(b.drafts)).then(b => {
      if (!live) return;
      setTitles(Object.fromEntries(b.drafts.map(d => [d.slug, d.title])));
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

  if (!ledger && failure) return <main className="dash"><h1>{t('ledger.title')}</h1><LoadError what={t('ledger.what')} failure={failure} retrying={loading} onRetry={() => void load()} /></main>;
  if (!ledger) return <main className="dash" aria-busy="true"><h1>{t('ledger.title')}</h1><Loading /></main>;
  const shown = ledger.decisions.filter(d => showRetired || d.meta.status === 'active');
  const retired = ledger.decisions.length - ledger.decisions.filter(d => d.meta.status === 'active').length;
  const activeExamples = examples?.filter(e => e.status === 'active').length;
  const media = [...new Set([...drafts.map(d => d.medium), ...ledger.decisions.map(d => d.meta.medium), ...(examples ?? []).map(e => e.medium)].filter((m): m is string => Boolean(m)))].sort((a, b) => a.localeCompare(b, 'ja'));
  return <main className="dash ledger" data-view={view}>
    <header><h1>{t('ledger.title')}</h1><div className="ledger-head-side"><p className="dash-meta">{view === 'examples' ? t('ledger.examplesActive', { n: activeExamples ?? 0 }) : <>{t('ledger.active', { n: ledger.decisions.length - retired })}{retired > 0 && t('ledger.retiredCount', { n: retired })}</>}</p>
      <label className="ledger-toggle"><input type="checkbox" checked={showRetired} onChange={e => setShowRetired(e.target.checked)} /> {t('ledger.showRetired')}</label></div></header>
    <ViewSwitch view={view} rules={ledger.decisions.length - retired} examples={activeExamples} onView={pick} />
    <div key={view} id="ledger-view-panel" role="tabpanel" aria-labelledby={`ledger-view-${view}`} className="ledger-view">
    {view === 'examples' ? (examples ? <ExamplesView examples={examples} showRetired={showRetired} titles={titles} drafts={drafts} media={media} reload={loadExamples} onChange={putExample} />
      : examplesFailure ? <LoadError what={t('example.what')} failure={examplesFailure} retrying={examplesLoading} onRetry={() => void loadExamples()} /> : <Loading />) : <>
    <CandidateQueue variant="section" titles={titles} onChanged={() => { void load(); void loadExamples(); onChanged?.(); }} focusOnLoad={focusCandidates} />
    {error && <p role="alert" className="dash-error">{error}</p>}
    {failure && <LoadError what={t('ledger.whatLatest')} failure={failure} retrying={loading} onRetry={() => void load()} />}
    {shown.length > 0 ? (
      <table className="decision-table">
        <thead><tr><th>{t('col.scope')}</th><th>{t('col.kind')}</th><th>{t('col.decision')}</th><th>{t('col.decided')}</th><th>{t('col.source')}</th><th><span className="sr-only">{t('col.actions')}</span></th></tr></thead>
        <tbody className="stagger">{shown.map(d => <tr key={d.meta.id} data-id={d.meta.id} data-status={d.meta.status} data-scope={d.meta.scope} className={leaving === d.meta.id ? 'is-leaving' : undefined}>
          <td className="cell-scope">{scopeLabel(d.meta, titles)}</td>
          <td className="cell-kind">{kindLabel(d.meta.kind)}</td>
          <td className="ledger-body"><Markdown text={d.body} /></td>
          <td className="nowrap cell-date"><span className="figures">{d.meta.decided_at}</span><small>{d.meta.decided_by}</small></td>
          <td className="cell-source"><Source source={d.meta.source} titles={titles} /></td>
          <td className="cell-action">{d.meta.status === 'active' ? <RowMenu onRetire={() => { if (!busy) setAsking(d); }} /> : <span className="tag">{t('ledger.retiredTag', { date: d.meta.retired_at ?? '' })}</span>}</td>
        </tr>)}</tbody>
      </table>
    ) : <p className="dash-empty">{t('ledger.empty')}</p>}
    {ledger.problems.length > 0 && <ul className="dash-warnings" role="status">{ledger.problems.map(p => <li key={p.file}>{t('problem.line', { file: p.file, message: p.message })}</li>)}</ul>}
    </>}
    </div>
    {asking && <ConfirmDialog title={t('ledger.confirmTitle')} danger busy={busy} confirm={t('ledger.confirm')}
      quote={<Markdown text={asking.body.split(/\n\s*\n/)[0]} />}
      meta={[scopeLabel(asking.meta), kindLabel(asking.meta.kind), `${asking.meta.decided_at} ${asking.meta.decided_by}`].join(t('sep'))}
      note={t('ledger.confirmNote')}
      onCancel={() => setAsking(null)} onConfirm={() => void retire(asking)} />}
  </main>;
}
