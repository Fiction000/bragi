// Judgments distilled from this finish (T0). Shown inside the completion screen: 0-3 candidates the agent read from
// the writer's own edits, each with the edits it rests on. Adopting writes ONE ledger decision with the scope the
// person picks; rejecting marks the proposal. Nothing reaches the ledger without a click here or on the proposals page.
import { useCallback, useEffect, useRef, useState } from 'react';
import { t, tLabel } from './i18n';
import { mediumLabel } from './display-names';
import { agentErrorText, type AgentFailure } from './agent-error';
import { T } from './i18n-react';
import { Fold } from './fold';
import { useSlidingIndicator } from './view-transition';
import { roving } from './roving';

// A review proposal can be cited as evidence too: `review` says whether it was taken or set aside; a set-aside one never entered the text.
type Pair = { id: string; before: string; after: string; review?: 'applied' | 'dismissed'; offered?: string; reason?: string };
type ReviewFeedback = { applied: number; dismissed: number; withReason: number };
type Candidate = { proposalId: string; scope: 'medium' | 'global'; medium: string | null; kind: string; rule: string; why: string; evidence: Pair[]; status: 'pending' | 'adopted' | 'rejected' | 'missing'; adoptedAs?: string | null };
type Recurrence = { id: string; body: string; known: 'active' | 'pending'; evidence: Pair[] };
type Result =
  | { status: 'off' } | { status: 'none' } | { status: 'working' }
  | ({ status: 'failed'; error: string } & AgentFailure)
  | { status: 'unreadable'; error: string }
  | { status: 'done'; draft: string; candidates: Candidate[]; recurrence: Recurrence[]; reviewFeedback?: ReviewFeedback };
type Scope = 'draft' | 'medium' | 'global';

const EvidenceChevron = () => <svg className="judgment-evidence-chev" width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false"><path d="M4 6.25 8 10.25l4-4" /></svg>;

function Evidence({ pairs }: { pairs: Pair[] }) {
  const [open, setOpen] = useState(false);
  if (!pairs.length) return null;
  return <div className="judgment-evidence">
    <button type="button" className="judgment-evidence-toggle" aria-expanded={open} onClick={() => setOpen(!open)}>{t('judge.evidence', { n: pairs.length })}<EvidenceChevron /></button>
    <Fold open={open} className="judgment-evidence-fold"><div className="judgment-evidence-pairs">{pairs.map(p => p.review === 'dismissed' ? <div className="judgment-pair is-dismissed" key={p.id}>
      <del>{p.before}</del>
      <span className="judgment-pair-empty">{t('judge.reviewDismissed')}: {p.offered}</span>
      {p.reason && <span className="judgment-pair-empty">{t('judge.reviewReason', { reason: p.reason })}</span>}
    </div> : <div className="judgment-pair" key={p.id}>
      {p.before ? <del>{p.before}</del> : <span className="judgment-pair-empty">{t('judge.pairNone')}</span>}
      {p.after ? <ins>{p.after}</ins> : <span className="judgment-pair-empty">{t('judge.pairDeleted')}</span>}
    </div>)}</div></Fold>
  </div>;
}

// Drawn once when the card turns to "taken": the stroke runs from the short arm to the long one (motion.css `.judgment-check`).
const CheckMark = () => <svg className="judgment-check" width="14" height="14" viewBox="0 0 16 16" aria-hidden="true" focusable="false"><path d="M3.2 8.4 6.5 11.7 12.8 4.6" pathLength={1} fill="none" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" strokeLinejoin="round" /></svg>;

function CandidateRow({ c, medium, retired, onAdopt, onReject, onUndo }: { c: Candidate; medium: string; retired: boolean; onAdopt: (scope: Scope) => Promise<void>; onReject: () => Promise<void>; onUndo: () => Promise<void> }) {
  const [scope, setScope] = useState<Scope>(c.scope);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const run = async (fn: () => Promise<void>) => { setBusy(true); setError(''); try { await fn(); } catch (e) { setError(e instanceof Error ? e.message : t('save.failed')); } finally { setBusy(false); } };
  const options: [Scope, string][] = [['draft', t('judge.scope.draft')], ['medium', mediumLabel(medium)], ['global', t('scope.global')]];
  const adopted = c.status === 'adopted' && !retired;
  const resolved = c.status !== 'pending';
  const segments = useSlidingIndicator<HTMLDivElement>(`${scope}:${c.status}`);
  const keys = roving(options.map(([value]) => value), scope, setScope, busy);
  return <article className={`judgment${adopted ? ' is-adopted' : resolved ? ' is-resolved' : ''}`} aria-label={c.rule}>
    <p className="judgment-meta">{t('judge.newDecision', { kind: tLabel('judge.kind', c.kind) })}</p>
    <p className="judgment-rule">{c.rule}</p>
    {c.why && <p className="judgment-why">{c.why}</p>}
    <Evidence pairs={c.evidence} />
    {c.status === 'adopted' ? (retired ? <p className="judgment-done" role="status">{t('judge.undone')}</p>
      : <div className="judgment-adopted-row"><p className="judgment-done" role="status"><CheckMark />{t('judge.adopted')}</p>
        {c.adoptedAs && <button type="button" className="judgment-undo" disabled={busy} onClick={() => void run(onUndo)}>{t('judge.undo')}</button>}</div>)
      : c.status === 'rejected' ? <p className="judgment-done" role="status">{t('judge.rejected')}</p>
      : c.status === 'missing' ? <p className="judgment-done">{t('judge.missing')}</p>
      : <div className="judgment-actions">
        <div className="judgment-scope" role="radiogroup" aria-label={t('judge.scope')} onKeyDown={keys.onKeyDown}><span>{t('judge.scope')}</span>
          <div ref={segments}>{options.map(([value, label]) => <button key={value} type="button" role="radio" aria-checked={scope === value} tabIndex={keys.tabIndex(value)} className={scope === value ? 'is-on' : ''} data-indicator-on={scope === value || undefined} disabled={busy} onClick={() => setScope(value)}>{label}</button>)}<span className="slide-indicator judgment-scope-thumb" aria-hidden="true" /></div>
        </div>
        <div className="judgment-buttons">
          <button type="button" className="judgment-reject" disabled={busy} onClick={() => void run(onReject)}>{t('action.reject')}</button>
          <button type="button" className="judgment-adopt" disabled={busy} onClick={() => void run(() => onAdopt(scope))}>{t('action.adopt')}</button>
        </div>
      </div>}
    {error && <p className="judgment-error" role="alert">{error}</p>}
  </article>;
}

export function FinishJudgments({ apiBase, targetId, medium, edited = true, canSuggestRules = true, hasAgentSettings, onSettings, onCount }: { apiBase: string; targetId: string; medium: string; edited?: boolean; canSuggestRules?: boolean; hasAgentSettings?: boolean; onSettings?: () => void; onCount?: (count: number | null) => void }) {
  const [result, setResult] = useState<Result | null>(null);
  // Decisions this finish put in the ledger that were taken back out again (the ledger is where that is recorded).
  const [retired, setRetired] = useState<Set<string>>(new Set());
  const [starting, setStarting] = useState(false);
  const url = `${apiBase}/api/drafts/${encodeURIComponent(targetId)}/judgments`;
  // Only the newest request may set the state: an older answer (another target, or a load overtaken by an adopt) is dropped.
  const seq = useRef(0);
  const load = useCallback(async () => {
    const mine = ++seq.current;
    let next: Result;
    try { const r = await fetch(url); next = r.ok ? await r.json() : { status: 'unreadable', error: t('judge.loadFailedStatus', { status: r.status }) }; }
    catch { next = { status: 'unreadable', error: t('judge.loadFailed') }; }
    if (mine === seq.current) setResult(next);
  }, [url]);
  useEffect(() => { setResult(null); void load(); }, [load]);
  const adoptedIds = result?.status === 'done' ? result.candidates.flatMap(c => (c.status === 'adopted' && c.adoptedAs ? [c.adoptedAs] : [])) : [];
  const adoptedKey = adoptedIds.join(',');
  // Only the newest ledger read may speak, and a decision once seen retired stays retired: a late or failed read cannot bring a card back.
  const ledgerSeq = useRef(0);
  const readRetired = useCallback(async () => {
    const mine = ++ledgerSeq.current;
    if (!adoptedKey) { setRetired(new Set()); return; }
    const ids = adoptedKey.split(',');
    try {
      const r = await fetch('/api/ledger');
      if (!r.ok || mine !== ledgerSeq.current) return;
      const { decisions } = await r.json() as { decisions: { meta: { id: string; status: string } }[] };
      if (mine !== ledgerSeq.current) return;
      const gone = decisions.filter(d => d.meta.status === 'retired' && ids.includes(d.meta.id)).map(d => d.meta.id);
      setRetired(prev => new Set([...[...prev].filter(id => ids.includes(id)), ...gone]));
    } catch { /* the cards keep what is already known */ }
  }, [adoptedKey]);
  // The ledger accepted the retirement, so the card says so at once; the read afterwards only confirms.
  const undo = async (id: string) => {
    let r: Response;
    try { r = await fetch('/api/ledger/retire', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id }) }); }
    catch { throw new Error(t('judge.undoFailed')); }
    if (!r.ok) { const e = await r.json().catch(() => ({})); throw new Error(e.error || t('judge.undoFailed')); }
    setRetired(prev => new Set([...prev, id]));
    void readRetired();
  };
  useEffect(() => { void readRetired(); }, [readRetired]);
  // While the agent is working, look again every 2 seconds.
  useEffect(() => {
    if (result?.status !== 'working') return;
    const t = setTimeout(() => void load(), 2000);
    return () => clearTimeout(t);
  }, [result, load]);

  useEffect(() => {
    if (!onCount) return;
    if (result?.status === 'done') onCount(result.candidates.length + result.recurrence.length);
    else onCount(null);
  }, [result, onCount]);

  const post = async (path: string, body: unknown) => {
    const r = await fetch(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    if (!r.ok) { const e = await r.json().catch(() => ({})); throw new Error(e.error ?? t('judge.saveFailedStatus', { status: r.status })); }
  };
  // Start (or start again): the server writes "working" before it answers, so the next load shows it.
  const start = async () => {
    setStarting(true);
    try {
      const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
      // 409: one is already running or done (another tab started it): show that instead of an error.
      if (!r.ok && r.status !== 409) throw new Error(t('judge.startFailedStatus', { status: r.status }));
      await load();
    }
    catch (e) { seq.current++; setResult({ status: 'failed', error: e instanceof Error ? e.message : t('judge.startFailed') }); }
    finally { setStarting(false); }
  };

  if (!result) return null;
  const heading = (n?: number) => <header className="judgments-head">
    <h2 className="judgments-head-row">
      <span>{t('judge.title')}</span>
      {n !== undefined && n > 0 && <>{' '}<span className="judgments-count">{t('judge.count', { n })}</span></>}
    </h2>
    {n !== undefined && n > 0 && <p>{t('judge.lead')}</p>}
  </header>;
  if (result.status === 'off') {
    if (!edited || !canSuggestRules || hasAgentSettings === undefined) return null;
    const settingsLink = <a href="/#/settings" className="judgment-settings-link" onClick={e => { if (onSettings && e.button === 0 && !e.metaKey && !e.ctrlKey && !e.shiftKey && !e.altKey) { e.preventDefault(); onSettings(); } }}>{t('shell.tab.settings')}</a>;
    return <section className="judgments" data-testid="judgments-off">{heading()}
      <div className="judgment judgment-info">
        <p className="judgment-info-body">{hasAgentSettings ? <T k="judge.off.settings" parts={{ link: settingsLink }} /> : t('judge.off.cli')}</p>
        <p className="judgment-why">{t('judge.off.manual')}</p>
      </div>
    </section>;
  }
  if (result.status === 'working') return <section className="judgments" aria-busy="true">{heading()}<p className="judgments-status" role="status">{t('judge.working')}</p></section>;
  if (result.status === 'none') return <section className="judgments">{heading()}
    <p className="judgments-status">{t('judge.none')}<button type="button" className="btn-secondary" disabled={starting} onClick={() => void start()}>{t('judge.find')}</button></p></section>;
  if (result.status === 'unreadable') return <section className="judgments">{heading()}
    <p className="judgments-status judgments-failed" role="alert">{result.error}<button type="button" className="btn-secondary" onClick={() => void load()}>{t('judge.reload')}</button></p></section>;
  if (result.status === 'failed') return <section className="judgments">{heading()}
    <p className="judgments-status judgments-failed" role="alert">{t('judge.failed', { error: agentErrorText(result, t('judge.startFailed'), { hasSettings: hasAgentSettings }) })}<button type="button" className="btn-secondary" disabled={starting} onClick={() => void start()}>{t('action.retry')}</button></p>
    <p className="judgments-status">{t('judge.finished')}</p></section>;
  const n = result.candidates.length + result.recurrence.length;
  // Only when the writer decided on review proposals: what the agent was told about them. Results saved before this carry none.
  const summary = result.reviewFeedback && <p className="judgments-status judgments-review-summary" data-testid="judgments-review-summary">{t('judge.reviewSummary', { applied: result.reviewFeedback.applied, dismissed: result.reviewFeedback.dismissed, withReason: result.reviewFeedback.withReason })}</p>;
  if (!n) return <section className="judgments">{heading()}{summary}<p className="judgments-status">{t(edited || result.reviewFeedback ? 'judge.empty' : 'judge.emptyNoEdits')}</p></section>;
  return <section className="judgments">{heading(n)}{summary}
    {result.candidates.map(c => <CandidateRow key={c.proposalId} c={c} medium={medium} retired={Boolean(c.adoptedAs && retired.has(c.adoptedAs))}
      onAdopt={async scope => { await post('/api/proposals/adopt', { id: c.proposalId, scope, medium, draft: result.draft, from: 'finish' }); await load(); }}
      onReject={async () => { await post('/api/proposals/reject', { id: c.proposalId, from: 'finish' }); await load(); }}
      onUndo={() => undo(c.adoptedAs!)} />)}
    {result.recurrence.map(r => <article className="judgment" key={r.id} aria-label={r.body}>
      <p className="judgment-meta">{t(r.known === 'active' ? 'judge.recurActive' : 'judge.recurPending')}</p>
      <p className="judgment-rule">{r.body}</p>
      <p className="judgment-why">{r.known === 'active' ? t('judge.recurActiveWhy') : <T k="judge.recurPendingWhy" parts={{ link: <a href="/#/proposals">{t('queue.link')}</a> }} />}</p>
      <Evidence pairs={r.evidence} />
    </article>)}
  </section>;
}
