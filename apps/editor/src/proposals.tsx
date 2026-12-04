import { useCallback, useEffect, useRef, useState } from 'react';
import { Markdown, kindLabel, scopeLabel, Source } from './ledger';
import { t } from './i18n';
import ConfirmDialog from './confirm-dialog';
import './dashboard.css';
import { getJson, failureOf, Loading, LoadError, type LoadFailure } from './load-state';

type Meta = { id: string; proposed_by: string; proposed_at: string; status: 'pending' | 'adopted' | 'rejected'; scope: 'draft' | 'medium' | 'global'; medium: string | null; draft: string | null; kind: string; source: string; check: { type: string; pattern?: string }; resolved_at?: string; adopted_as?: string };
type Proposal = { meta: Meta; body: string; file: string };
type Data = { dir: string; proposals: Proposal[]; problems: { file: string; message: string }[] };

// A proposal lives outside the ledger. Adopting it here adds one new decision to the ledger and the proposal stays as adopted;
// rejecting only marks the proposal as rejected.
export default function ProposalsPage({ onChanged }: { onChanged?: () => void } = {}) {
  const [data, setData] = useState<Data>();
  const [error, setError] = useState('');
  const [showResolved, setShowResolved] = useState(false);
  const [asking, setAsking] = useState<{ p: Proposal; action: 'adopt' | 'reject' } | null>(null);
  const [busy, setBusy] = useState(false);
  // Rows handled on this visit stay where they were, faded, so the next row doesn't slide under the finger (spec D-19).
  const [justDone, setJustDone] = useState<Map<string, 'adopted' | 'rejected'>>(() => new Map());
  const [failure, setFailure] = useState<LoadFailure | null>(null);
  const [loading, setLoading] = useState(false);
  const loadSeq = useRef(0);
  const load = useCallback(() => {
    const seq = ++loadSeq.current; setLoading(true);
    return getJson<Data>('/api/proposals', b => Array.isArray(b.proposals))
      .then(b => { if (seq === loadSeq.current) { setData(b); setFailure(null); } })
      .catch(e => { if (seq === loadSeq.current) setFailure(failureOf(e)); })
      .finally(() => { if (seq === loadSeq.current) setLoading(false); });
  }, []);
  useEffect(() => { load(); }, [load]);

  async function resolve(p: Proposal, action: 'adopt' | 'reject') {
    if (busy) return;
    setBusy(true);
    const verb = t(action === 'adopt' ? 'proposals.err.adopt' : 'proposals.err.reject');
    try {
      const r = await fetch(`/api/proposals/${action}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: p.meta.id }) });
      const b = await r.json().catch(() => ({}));
      if (!r.ok) { setError(b.error ?? t('err.withStatus', { what: verb, status: r.status })); return; }
      setError(''); setJustDone(s => new Map(s).set(p.meta.id, action === 'adopt' ? 'adopted' : 'rejected'));
    } catch (e) {
      setError(t('err.withMessage', { what: verb, error: String((e as Error).message ?? e) }));
    } finally {
      setBusy(false); setAsking(null);
      load(); onChanged?.();
    }
  }

  if (!data && failure) return <main className="dash"><h1>{t('shell.tab.proposals')}</h1><LoadError what={t('proposals.what')} failure={failure} retrying={loading} onRetry={() => void load()} /></main>;
  if (!data) return <main className="dash" aria-busy="true"><h1>{t('shell.tab.proposals')}</h1><Loading /></main>;
  const pending = data.proposals.filter(p => p.meta.status === 'pending' && !justDone.has(p.meta.id));
  const shown = data.proposals.filter(p => showResolved || p.meta.status === 'pending' || justDone.has(p.meta.id));
  const adopted = data.proposals.filter(p => p.meta.status === 'adopted').length, rejected = data.proposals.filter(p => p.meta.status === 'rejected').length;
  return <main className="dash ledger proposals">
    <header><h1>{t('shell.tab.proposals')}</h1><div className="ledger-head-side"><p className="dash-meta">{t('proposals.open', { n: pending.length })}{showResolved && t('proposals.resolvedCounts', { adopted, rejected })}</p>
      <label className="ledger-toggle"><input type="checkbox" checked={showResolved} onChange={e => setShowResolved(e.target.checked)} /> {t('proposals.showResolved')}</label></div></header>
    <p className="dash-meta ledger-lead">{t('proposals.lead')}</p>
    {error && <p role="alert" className="dash-error">{error}</p>}
    {failure && <LoadError what={t('proposals.whatLatest')} failure={failure} retrying={loading} onRetry={() => void load()} />}
    <table className="decision-table">
      <thead><tr><th>{t('col.scope')}</th><th>{t('col.kind')}</th><th>{t('col.proposal')}</th><th>{t('col.proposedAt')}</th><th>{t('col.source')}</th><th><span className="sr-only">{t('col.actions')}</span></th></tr></thead>
      <tbody>{shown.map(p => <tr key={p.meta.id} data-id={p.meta.id} data-status={p.meta.status} data-scope={p.meta.scope} className={justDone.has(p.meta.id) ? 'is-just-resolved' : undefined}>
        <td className="cell-scope">{scopeLabel(p.meta)}</td>
        <td className="cell-kind">{kindLabel(p.meta.kind)}</td>
        <td className="ledger-body"><Markdown text={p.body} />{p.meta.check.type === 'regex' && <small>{t('proposals.check')}<code>{p.meta.check.pattern}</code></small>}</td>
        <td className="nowrap cell-date">{p.meta.proposed_at}<small>{p.meta.proposed_by}</small></td>
        <td className="cell-source"><Source source={p.meta.source} /></td>
        <td className="nowrap cell-action">{!justDone.has(p.meta.id) && p.meta.status === 'pending'
          ? <span className="proposal-actions"><button type="button" className="adopt" onClick={() => { if (!busy) setAsking({ p, action: 'adopt' }); }}>{t('action.adopt')}</button><button type="button" className="reject" onClick={() => { if (!busy) setAsking({ p, action: 'reject' }); }}>{t('action.reject')}</button></span>
          : justDone.has(p.meta.id) ? <span className="proposal-result" role="status">{t(justDone.get(p.meta.id) === 'adopted' ? 'proposals.adopted' : 'proposals.rejected')}</span>
          : <span className="tag">{t(p.meta.status === 'adopted' ? 'proposals.adoptedTag' : 'proposals.rejectedTag', { date: p.meta.resolved_at ?? '' })}</span>}{p.meta.adopted_as && <small>{p.meta.adopted_as}</small>}</td>
      </tr>)}</tbody>
    </table>
    {shown.length === 0 && <p className="dash-empty">{t('proposals.empty')}</p>}
    {data.problems.length > 0 && <ul className="dash-warnings" role="status">{data.problems.map(p => <li key={p.file}>{t('problem.line', { file: p.file, message: p.message })}</li>)}</ul>}
    <footer>{data.dir}</footer>
    {asking && <ConfirmDialog busy={busy}
      title={t(asking.action === 'adopt' ? 'proposals.confirmAdoptTitle' : 'proposals.confirmRejectTitle')}
      confirm={t(asking.action === 'adopt' ? 'action.adopt' : 'action.reject')}
      quote={<Markdown text={asking.p.body.split(/\n\s*\n/)[0]} />}
      meta={`${scopeLabel(asking.p.meta)} · ${kindLabel(asking.p.meta.kind)} · ${asking.p.meta.proposed_at} ${asking.p.meta.proposed_by}`}
      note={t(asking.action === 'adopt' ? 'proposals.confirmAdoptNote' : 'proposals.confirmRejectNote')}
      onCancel={() => setAsking(null)} onConfirm={() => void resolve(asking.p, asking.action)} />}
  </main>;
}
