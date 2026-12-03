// Judgments distilled from this finish (T0). Shown inside the completion screen: 0-3 candidates the agent read from
// the writer's own edits, each with the edits it rests on. Adopting writes ONE ledger decision with the scope the
// person picks; rejecting marks the proposal. Nothing reaches the ledger without a click here or on the proposals page.
import { useCallback, useEffect, useRef, useState } from 'react';

type Pair = { id: string; before: string; after: string };
type Candidate = { proposalId: string; scope: 'medium' | 'global'; medium: string | null; kind: string; rule: string; why: string; evidence: Pair[]; status: 'pending' | 'adopted' | 'rejected' | 'missing'; adoptedAs?: string | null };
type Recurrence = { id: string; body: string; known: 'active' | 'pending'; evidence: Pair[] };
type Result =
  | { status: 'off' } | { status: 'none' } | { status: 'working' }
  | { status: 'failed'; error: string }
  | { status: 'unreadable'; error: string }
  | { status: 'done'; draft: string; candidates: Candidate[]; recurrence: Recurrence[] };
type Scope = 'draft' | 'medium' | 'global';

const KIND: Record<string, string> = { phrasing: '言い回し', structure: '構成', fact: '事実', 'fact-policy': '事実の扱い', 'tag-policy': 'タグ' };

function Evidence({ pairs }: { pairs: Pair[] }) {
  const [open, setOpen] = useState(false);
  if (!pairs.length) return null;
  return <div className="judgment-evidence">
    <button type="button" className="judgment-evidence-toggle" aria-expanded={open} onClick={() => setOpen(!open)}>根拠の直し {pairs.length}か所 {open ? '▴' : '▾'}</button>
    {open && pairs.map(p => <div className="judgment-pair" key={p.id}>
      {p.before ? <del>{p.before}</del> : <span className="judgment-pair-empty">（なし）</span>}
      {p.after ? <ins>{p.after}</ins> : <span className="judgment-pair-empty">（削除）</span>}
    </div>)}
  </div>;
}

function CandidateRow({ c, medium, onAdopt, onReject }: { c: Candidate; medium: string; onAdopt: (scope: Scope) => Promise<void>; onReject: () => Promise<void> }) {
  const [scope, setScope] = useState<Scope>(c.scope);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const run = async (fn: () => Promise<void>) => { setBusy(true); setError(''); try { await fn(); } catch (e) { setError(e instanceof Error ? e.message : '保存できませんでした'); } finally { setBusy(false); } };
  const options: [Scope, string][] = [['draft', 'この記事'], ['medium', medium], ['global', '全体']];
  const resolved = c.status !== 'pending';
  return <article className={`judgment${resolved ? ' is-resolved' : ''}`} aria-label={c.rule}>
    <p className="judgment-meta">{KIND[c.kind] ?? c.kind} · 新しい判断</p>
    <p className="judgment-rule">{c.rule}</p>
    {c.why && <p className="judgment-why">{c.why}</p>}
    <Evidence pairs={c.evidence} />
    {c.status === 'adopted' ? <p className="judgment-done" role="status">台帳に入れました{c.adoptedAs ? `（${c.adoptedAs}）` : ''}</p>
      : c.status === 'rejected' ? <p className="judgment-done" role="status">捨てました</p>
      : c.status === 'missing' ? <p className="judgment-done">候補のファイルが見つかりません</p>
      : <div className="judgment-actions">
        <div className="judgment-scope" role="radiogroup" aria-label="範囲"><span>範囲</span>
          <div>{options.map(([value, label]) => <button key={value} type="button" role="radio" aria-checked={scope === value} className={scope === value ? 'is-on' : ''} disabled={busy} onClick={() => setScope(value)}>{label}</button>)}</div>
        </div>
        <div className="judgment-buttons">
          <button type="button" className="judgment-reject" disabled={busy} onClick={() => void run(onReject)}>捨てる</button>
          <button type="button" className="judgment-adopt" disabled={busy} onClick={() => void run(() => onAdopt(scope))}>採る</button>
        </div>
      </div>}
    {error && <p className="judgment-error" role="alert">{error}</p>}
  </article>;
}

export function FinishJudgments({ apiBase, targetId, medium }: { apiBase: string; targetId: string; medium: string }) {
  const [result, setResult] = useState<Result | null>(null);
  const [starting, setStarting] = useState(false);
  const url = `${apiBase}/api/drafts/${encodeURIComponent(targetId)}/judgments`;
  // Only the newest request may set the state: an older answer (another target, or a load overtaken by an adopt) is dropped.
  const seq = useRef(0);
  const load = useCallback(async () => {
    const mine = ++seq.current;
    let next: Result;
    try { const r = await fetch(url); next = r.ok ? await r.json() : { status: 'unreadable', error: `読み込めませんでした（${r.status}）` }; }
    catch { next = { status: 'unreadable', error: '読み込めませんでした' }; }
    if (mine === seq.current) setResult(next);
  }, [url]);
  useEffect(() => { setResult(null); void load(); }, [load]);
  // While the agent is working, look again every 2 seconds.
  useEffect(() => {
    if (result?.status !== 'working') return;
    const t = setTimeout(() => void load(), 2000);
    return () => clearTimeout(t);
  }, [result, load]);

  const post = async (path: string, body: unknown) => {
    const r = await fetch(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    if (!r.ok) { const e = await r.json().catch(() => ({})); throw new Error(e.error ?? `保存できませんでした（${r.status}）`); }
  };
  // Start (or start again): the server writes "working" before it answers, so the next load shows it.
  const start = async () => {
    setStarting(true);
    try {
      const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
      // 409: one is already running or done (another tab started it): show that instead of an error.
      if (!r.ok && r.status !== 409) throw new Error(`始められませんでした（${r.status}）`);
      await load();
    }
    catch (e) { seq.current++; setResult({ status: 'failed', error: e instanceof Error ? e.message : '始められませんでした' }); }
    finally { setStarting(false); }
  };

  if (!result || result.status === 'off') return null;
  const heading = (n?: number) => <header className="judgments-head"><h2>この直しから見えた判断{n !== undefined && n > 0 ? `　${n}件` : ''}</h2>
    {n !== undefined && n > 0 && <p>採ったものだけが判断台帳に入り、次の下書きからエージェントが守ります。</p>}</header>;
  if (result.status === 'working') return <section className="judgments" aria-busy="true">{heading()}<p className="judgments-status" role="status">直しを読んで、判断を探しています…</p></section>;
  if (result.status === 'none') return <section className="judgments">{heading()}
    <p className="judgments-status">この確定では、まだ判断を探していません。<button type="button" className="btn-secondary" disabled={starting} onClick={() => void start()}>判断を探す</button></p></section>;
  if (result.status === 'unreadable') return <section className="judgments">{heading()}
    <p className="judgments-status judgments-failed" role="alert">{result.error}<button type="button" className="btn-secondary" onClick={() => void load()}>読み込み直す</button></p></section>;
  if (result.status === 'failed') return <section className="judgments">{heading()}
    <p className="judgments-status judgments-failed" role="alert">判断を探せませんでした（{result.error}）<button type="button" className="btn-secondary" disabled={starting} onClick={() => void start()}>再試行</button></p>
    <p className="judgments-status">確定は済んでいます。</p></section>;
  const n = result.candidates.length + result.recurrence.length;
  if (!n) return <section className="judgments">{heading()}<p className="judgments-status">今回の直しからは、次の記事にも効く判断は見つかりませんでした。</p></section>;
  return <section className="judgments">{heading(n)}
    {result.candidates.map(c => <CandidateRow key={c.proposalId} c={c} medium={medium}
      onAdopt={async scope => { await post('/api/proposals/adopt', { id: c.proposalId, scope, medium, draft: result.draft }); await load(); }}
      onReject={async () => { await post('/api/proposals/reject', { id: c.proposalId }); await load(); }} />)}
    {result.recurrence.map(r => <article className="judgment" key={r.id} aria-label={r.body}>
      <p className="judgment-meta">{r.known === 'active' ? '台帳の判断がまた効いた' : 'また出ました · 未決の候補'}</p>
      <p className="judgment-rule">{r.body}</p>
      <p className="judgment-why">{r.known === 'active' ? 'この判断を、エージェントの下書きがまだ守れていませんでした。' : <>前に出た候補です。<a href="/#/proposals">判断の候補</a>で決められます。</>}</p>
      <Evidence pairs={r.evidence} />
    </article>)}
  </section>;
}
