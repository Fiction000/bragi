import { useCallback, useEffect, useRef, useState } from 'react';
import ConfirmDialog, { shortSource } from './confirm-dialog';
import './dashboard.css';
import { getJson, failureOf, Loading, LoadError, type LoadFailure } from './load-state';

type Meta = { id: string; scope: 'draft' | 'medium' | 'global'; medium: string | null; draft: string | null; kind: string; status: 'active' | 'retired'; decided_by: string; decided_at: string; source: string; check: { type: string }; retired_at?: string };
type Decision = { meta: Meta; body: string; file: string };
type Ledger = { dir: string; decisions: Decision[]; problems: { file: string; message: string }[] };

const SCOPE = { draft: '記事', medium: '媒体', global: '全体' } as const;
const KIND: Record<string, string> = { fact: '事実', phrasing: '言い回し', structure: '構成', 'fact-policy': '事実の方針', 'tag-policy': 'タグの方針' };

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

// 範囲 on one line: 媒体・<medium>, 記事・<slug>, 全体.
export function scopeLabel(m: { scope: 'draft' | 'medium' | 'global'; medium: string | null; draft: string | null }) {
  const what = m.scope === 'medium' ? m.medium : m.scope === 'draft' ? m.draft : null;
  return what ? `${SCOPE[m.scope]}・${what}` : SCOPE[m.scope];
}
export function Source({ source }: { source: string }) {
  const s = shortSource(source);
  return <span className="ledger-source" title={source}><span className="source-name">{s.name}</span>{s.anchor && <small>{s.anchor}</small>}</span>;
}

// The ⋯ of one row (D-10a): a small menu with 取り消す… only.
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
    <button type="button" className="row-menu-trigger" aria-label="この判断の操作" aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen(v => !v)}>⋯</button>
    {open && <div className="row-menu-list" role="menu"><button type="button" role="menuitem" onClick={() => { setOpen(false); onRetire(); }}>取り消す…</button></div>}
  </div>;
}

export default function LedgerPage({ onChanged }: { onChanged?: () => void } = {}) {
  const [ledger, setLedger] = useState<Ledger>();
  const [error, setError] = useState('');
  const [showRetired, setShowRetired] = useState(false);
  const [asking, setAsking] = useState<Decision | null>(null);
  const [busy, setBusy] = useState(false);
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

  async function retire(d: Decision) {
    if (busy) return;
    setBusy(true);
    try {
      const r = await fetch('/api/ledger/retire', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: d.meta.id }) });
      const b = await r.json().catch(() => ({}));
      if (!r.ok) { setError(b.error ?? `取り消せませんでした（${r.status}）`); return; }
      setError('');
    } catch (e) {
      setError(`取り消せませんでした：${String((e as Error).message ?? e)}`);
    } finally {
      setBusy(false); setAsking(null);
      load(); onChanged?.();
    }
  }

  if (!ledger && failure) return <main className="dash"><h1>判断台帳</h1><LoadError what="判断台帳" failure={failure} retrying={loading} onRetry={() => void load()} /></main>;
  if (!ledger) return <main className="dash" aria-busy="true"><h1>判断台帳</h1><Loading /></main>;
  const shown = ledger.decisions.filter(d => showRetired || d.meta.status === 'active');
  const retired = ledger.decisions.length - ledger.decisions.filter(d => d.meta.status === 'active').length;
  return <main className="dash ledger">
    <header><h1>判断台帳</h1><div className="ledger-head-side"><p className="dash-meta">有効 {ledger.decisions.length - retired}件{retired > 0 && <>　取り消し済み {retired}件</>}</p>
      <label className="ledger-toggle"><input type="checkbox" checked={showRetired} onChange={e => setShowRetired(e.target.checked)} /> 取り消し済みも表示</label></div></header>
    {error && <p role="alert" className="dash-error">{error}</p>}
    {failure && <LoadError what="最新の判断台帳" failure={failure} retrying={loading} onRetry={() => void load()} />}
    <table className="decision-table">
      <thead><tr><th>範囲</th><th>種類</th><th>判断</th><th>決めた日</th><th>出どころ</th><th><span className="sr-only">操作</span></th></tr></thead>
      <tbody>{shown.map(d => <tr key={d.meta.id} data-id={d.meta.id} data-status={d.meta.status} data-scope={d.meta.scope}>
        <td className="cell-scope">{scopeLabel(d.meta)}</td>
        <td className="cell-kind">{KIND[d.meta.kind] ?? d.meta.kind}</td>
        <td className="ledger-body"><Markdown text={d.body} /></td>
        <td className="nowrap cell-date">{d.meta.decided_at}<small>{d.meta.decided_by}</small></td>
        <td className="cell-source"><Source source={d.meta.source} /></td>
        <td className="cell-action">{d.meta.status === 'active' ? <RowMenu onRetire={() => { if (!busy) setAsking(d); }} /> : <span className="tag">取り消し済み {d.meta.retired_at}</span>}</td>
      </tr>)}</tbody>
    </table>
    {shown.length === 0 && <p className="dash-empty">表示する判断がありません。</p>}
    {ledger.problems.length > 0 && <ul className="dash-warnings" role="status">{ledger.problems.map(p => <li key={p.file}>{p.file}：{p.message}</li>)}</ul>}
    <footer>{ledger.dir}</footer>
    {asking && <ConfirmDialog title="この判断を取り消しますか" danger busy={busy} confirm="取り消す"
      quote={<Markdown text={asking.body.split(/\n\s*\n/)[0]} />}
      meta={`${scopeLabel(asking.meta)} · ${KIND[asking.meta.kind] ?? asking.meta.kind} · ${asking.meta.decided_at} ${asking.meta.decided_by}`}
      note="ファイルは残り、状態が「取り消し済み」になります。「取り消し済みも表示」で見られます。"
      onCancel={() => setAsking(null)} onConfirm={() => void retire(asking)} />}
  </main>;
}
