import { useCallback, useEffect, useRef, useState } from 'react';
import { Markdown, scopeLabel, Source } from './ledger';
import ConfirmDialog from './confirm-dialog';
import './dashboard.css';
import { getJson, failureOf, Loading, LoadError, type LoadFailure } from './load-state';

type Meta = { id: string; proposed_by: string; proposed_at: string; status: 'pending' | 'adopted' | 'rejected'; scope: 'draft' | 'medium' | 'global'; medium: string | null; draft: string | null; kind: string; source: string; check: { type: string; pattern?: string }; resolved_at?: string; adopted_as?: string };
type Proposal = { meta: Meta; body: string; file: string };
type Data = { dir: string; proposals: Proposal[]; problems: { file: string; message: string }[] };

const SCOPE = { draft: '記事', medium: '媒体', global: '全体' } as const;
const KIND: Record<string, string> = { fact: '事実', phrasing: '言い回し', structure: '構成', 'fact-policy': '事実の方針', 'tag-policy': 'タグの方針' };

// 候補は台帳の外にある提案。ここで「採る」と台帳に新しい判断が1件入り、候補は adopted で残る。「捨てる」は候補を rejected にするだけ。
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
    const verb = action === 'adopt' ? '採れませんでした' : '捨てられませんでした';
    try {
      const r = await fetch(`/api/proposals/${action}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: p.meta.id }) });
      const b = await r.json().catch(() => ({}));
      if (!r.ok) { setError(b.error ?? `${verb}（${r.status}）`); return; }
      setError(''); setJustDone(s => new Map(s).set(p.meta.id, action === 'adopt' ? 'adopted' : 'rejected'));
    } catch (e) {
      setError(`${verb}：${String((e as Error).message ?? e)}`);
    } finally {
      setBusy(false); setAsking(null);
      load(); onChanged?.();
    }
  }

  if (!data && failure) return <main className="dash"><h1>判断の候補</h1><LoadError what="判断の候補" failure={failure} retrying={loading} onRetry={() => void load()} /></main>;
  if (!data) return <main className="dash" aria-busy="true"><h1>判断の候補</h1><Loading /></main>;
  const pending = data.proposals.filter(p => p.meta.status === 'pending' && !justDone.has(p.meta.id));
  const shown = data.proposals.filter(p => showResolved || p.meta.status === 'pending' || justDone.has(p.meta.id));
  const adopted = data.proposals.filter(p => p.meta.status === 'adopted').length, rejected = data.proposals.filter(p => p.meta.status === 'rejected').length;
  return <main className="dash ledger proposals">
    <header><h1>判断の候補</h1><div className="ledger-head-side"><p className="dash-meta">未決 {pending.length}件{showResolved && <>　採った {adopted}件　捨てた {rejected}件</>}</p>
      <label className="ledger-toggle"><input type="checkbox" checked={showResolved} onChange={e => setShowResolved(e.target.checked)} /> 採った・捨てたものも表示</label></div></header>
    <p className="dash-meta ledger-lead">エージェントが出した提案です。採るまで台帳には入りません。</p>
    {error && <p role="alert" className="dash-error">{error}</p>}
    {failure && <LoadError what="最新の判断の候補" failure={failure} retrying={loading} onRetry={() => void load()} />}
    <table className="decision-table">
      <thead><tr><th>範囲</th><th>種類</th><th>候補</th><th>提案日</th><th>出どころ</th><th><span className="sr-only">操作</span></th></tr></thead>
      <tbody>{shown.map(p => <tr key={p.meta.id} data-id={p.meta.id} data-status={p.meta.status} data-scope={p.meta.scope} className={justDone.has(p.meta.id) ? 'is-just-resolved' : undefined}>
        <td className="cell-scope">{scopeLabel(p.meta)}</td>
        <td className="cell-kind">{KIND[p.meta.kind] ?? p.meta.kind}</td>
        <td className="ledger-body"><Markdown text={p.body} />{p.meta.check.type === 'regex' && <small>機械チェック：<code>{p.meta.check.pattern}</code></small>}</td>
        <td className="nowrap cell-date">{p.meta.proposed_at}<small>{p.meta.proposed_by}</small></td>
        <td className="cell-source"><Source source={p.meta.source} /></td>
        <td className="nowrap cell-action">{!justDone.has(p.meta.id) && p.meta.status === 'pending'
          ? <span className="proposal-actions"><button type="button" className="adopt" onClick={() => { if (!busy) setAsking({ p, action: 'adopt' }); }}>採る</button><button type="button" className="reject" onClick={() => { if (!busy) setAsking({ p, action: 'reject' }); }}>捨てる</button></span>
          : justDone.has(p.meta.id) ? <span className="proposal-result" role="status">{justDone.get(p.meta.id) === 'adopted' ? '採りました' : '捨てました'}</span>
          : <span className="tag">{p.meta.status === 'adopted' ? `採った ${p.meta.resolved_at}` : `捨てた ${p.meta.resolved_at}`}</span>}{p.meta.adopted_as && <small>{p.meta.adopted_as}</small>}</td>
      </tr>)}</tbody>
    </table>
    {shown.length === 0 && <p className="dash-empty">未決の候補はありません。</p>}
    {data.problems.length > 0 && <ul className="dash-warnings" role="status">{data.problems.map(p => <li key={p.file}>{p.file}：{p.message}</li>)}</ul>}
    <footer>{data.dir}</footer>
    {asking && <ConfirmDialog busy={busy}
      title={asking.action === 'adopt' ? 'この候補を台帳に入れますか' : 'この候補を捨てますか'}
      confirm={asking.action === 'adopt' ? '採る' : '捨てる'}
      quote={<Markdown text={asking.p.body.split(/\n\s*\n/)[0]} />}
      meta={`${scopeLabel(asking.p.meta)} · ${KIND[asking.p.meta.kind] ?? asking.p.meta.kind} · ${asking.p.meta.proposed_at} ${asking.p.meta.proposed_by}`}
      note={asking.action === 'adopt' ? '以後、この範囲の記事の brief に入ります。' : 'ファイルは残り、状態が「捨てた」になります。台帳には入りません。'}
      onCancel={() => setAsking(null)} onConfirm={() => void resolve(asking.p, asking.action)} />}
  </main>;
}
