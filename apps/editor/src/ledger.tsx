import { useCallback, useEffect, useRef, useState } from 'react';
import ConfirmDialog, { shortSource } from './confirm-dialog';
import CandidateQueue from './candidates';
import './dashboard.css';
import { t, tLabel } from './i18n';
import { articleTitleFor, sourceDraft } from './provenance.mjs';
import { getJson, failureOf, Loading, LoadError, type LoadFailure } from './load-state';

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

export default function LedgerPage({ onChanged, focusCandidates = false }: { onChanged?: () => void; focusCandidates?: boolean } = {}) {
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
  useEffect(() => {
    let live = true;
    getJson<{ drafts: { slug: string; title: string }[] }>('/api/dashboard', b => Array.isArray(b.drafts)).then(b => { if (live) setTitles(Object.fromEntries(b.drafts.map(d => [d.slug, d.title]))); }).catch(() => {});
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
  return <main className="dash ledger">
    <header><h1>{t('ledger.title')}</h1><div className="ledger-head-side"><p className="dash-meta">{t('ledger.active', { n: ledger.decisions.length - retired })}{retired > 0 && t('ledger.retiredCount', { n: retired })}</p>
      <label className="ledger-toggle"><input type="checkbox" checked={showRetired} onChange={e => setShowRetired(e.target.checked)} /> {t('ledger.showRetired')}</label></div></header>
    <CandidateQueue variant="section" titles={titles} onChanged={() => { void load(); onChanged?.(); }} focusOnLoad={focusCandidates} />
    {error && <p role="alert" className="dash-error">{error}</p>}
    {failure && <LoadError what={t('ledger.whatLatest')} failure={failure} retrying={loading} onRetry={() => void load()} />}
    {shown.length > 0 ? (
      <table className="decision-table">
        <thead><tr><th>{t('col.scope')}</th><th>{t('col.kind')}</th><th>{t('col.decision')}</th><th>{t('col.decided')}</th><th>{t('col.source')}</th><th><span className="sr-only">{t('col.actions')}</span></th></tr></thead>
        <tbody className="stagger">{shown.map(d => <tr key={d.meta.id} data-id={d.meta.id} data-status={d.meta.status} data-scope={d.meta.scope} className={leaving === d.meta.id ? 'is-leaving' : undefined}>
          <td className="cell-scope">{scopeLabel(d.meta, titles)}</td>
          <td className="cell-kind">{kindLabel(d.meta.kind)}</td>
          <td className="ledger-body"><Markdown text={d.body} /></td>
          <td className="nowrap cell-date">{d.meta.decided_at}<small>{d.meta.decided_by}</small></td>
          <td className="cell-source"><Source source={d.meta.source} titles={titles} /></td>
          <td className="cell-action">{d.meta.status === 'active' ? <RowMenu onRetire={() => { if (!busy) setAsking(d); }} /> : <span className="tag">{t('ledger.retiredTag', { date: d.meta.retired_at ?? '' })}</span>}</td>
        </tr>)}</tbody>
      </table>
    ) : <p className="dash-empty">{t('ledger.empty')}</p>}
    {ledger.problems.length > 0 && <ul className="dash-warnings" role="status">{ledger.problems.map(p => <li key={p.file}>{t('problem.line', { file: p.file, message: p.message })}</li>)}</ul>}
    {asking && <ConfirmDialog title={t('ledger.confirmTitle')} danger busy={busy} confirm={t('ledger.confirm')}
      quote={<Markdown text={asking.body.split(/\n\s*\n/)[0]} />}
      meta={[scopeLabel(asking.meta), kindLabel(asking.meta.kind), `${asking.meta.decided_at} ${asking.meta.decided_by}`].join(t('sep'))}
      note={t('ledger.confirmNote')}
      onCancel={() => setAsking(null)} onConfirm={() => void retire(asking)} />}
  </main>;
}
