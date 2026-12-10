import { useCallback, useEffect, useRef, useState } from 'react';
import { Markdown } from './ledger';
import { formatCandidateScope, formatProvenance, mediumLabel } from './display-names';
import { t } from './i18n';
import { ThreeStrings } from './brand-mark';
import { Fold } from './fold';
import { roving } from './roving';
import { getJson, failureOf, Loading, LoadError, type LoadFailure } from './load-state';
import { afterProposalWrites, trackProposalWrite } from './proposal-writes';
import './candidates.css';

type Scope = 'draft' | 'medium' | 'global';
type Meta = { id: string; proposed_by: string; proposed_at: string; status: 'pending' | 'adopted' | 'rejected'; scope: Scope; medium: string | null; draft: string | null; kind: string; source: string; check: { type: string; pattern?: string } };
/** One edit the proposal rests on (from the article's finish screen); `review: 'dismissed'` was a review proposal set aside. */
type Pair = { id?: string; before: string; after: string; review?: 'applied' | 'dismissed'; offered?: string };
export type Proposal = { meta: Meta; body: string; file: string; evidence?: Pair[] };
type Data = { dir: string; proposals: Proposal[]; problems: { file: string; message: string }[] };
type Action = 'adopt' | 'reject';
/** A choice made on a row and not yet sent: it can be taken back until the undo window closes (or the next choice is made). */
type Held = { p: Proposal; action: Action; scope: Scope };

// Where the judgment came from, in words: the article's title when known, else a localized source label, else the kind of judgment.
export function provenance(p: Proposal, titles?: Record<string, string>) {
  return formatProvenance(p, titles);
}

/** How long Undo stays on offer before the choice is written. */
export const UNDO_MS = 6000;

const first = (body: string) => { const line = body.trim().split('\n')[0].replace(/[*`]/g, ''); return line.length > 28 ? `${line.slice(0, 28)}…` : line; };
// Keys belong to the page only while nothing is being typed.
const typing = (target: EventTarget | null) => target instanceof HTMLElement && (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName));

function send(held: Held) {
  const { p, action, scope } = held;
  const body = action === 'adopt' ? { id: p.meta.id, scope, medium: p.meta.medium, draft: p.meta.draft } : { id: p.meta.id };
  // keepalive: a choice made just before the page closes is still written.
  return trackProposalWrite(fetch(`/api/proposals/${action}`, { method: 'POST', keepalive: true, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }));
}

/** The edits a candidate rests on, folded until asked for. */
function Evidence({ pairs }: { pairs: Pair[] }) {
  const [open, setOpen] = useState(false);
  if (!pairs.length) return null;
  return <div className="cand-evidence">
    <button type="button" className="cand-evidence-toggle" aria-expanded={open} onClick={() => setOpen(!open)}>{t('queue.evidence', { n: pairs.length })}<span aria-hidden="true">{open ? ' ▴' : ' ▾'}</span></button>
    <Fold open={open} className="cand-evidence-fold"><div className="cand-evidence-pairs">{pairs.map((pair, i) => <div className={`cand-pair${pair.review === 'dismissed' ? ' is-dismissed' : ''}`} key={pair.id ?? i}>
      {pair.before ? <del>{pair.before}</del> : <span className="cand-pair-empty">{t('judge.pairNone')}</span>}
      {pair.review === 'dismissed' ? <span className="cand-pair-empty">{t('judge.reviewDismissed')}: {pair.offered}</span>
        : pair.after ? <ins>{pair.after}</ins> : <span className="cand-pair-empty">{t('judge.pairDeleted')}</span>}
    </div>)}</div></Fold>
  </div>;
}

/** Where an adopted candidate applies, chosen on the row itself: all articles, its medium, or its article. */
function ScopeChoice({ p, value, onChange }: { p: Proposal; value: Scope; onChange: (s: Scope) => void }) {
  const options: [Scope, string][] = [['global', t('scope.global')], ...(p.meta.medium ? [['medium', mediumLabel(p.meta.medium)] as [Scope, string]] : []), ...(p.meta.draft ? [['draft', t('scope.draft')] as [Scope, string]] : [])];
  const keys = roving(options.map(([v]) => v), value, onChange);
  if (options.length < 2) return <span className="cand-scope">{formatCandidateScope(p.meta)}</span>;
  return <div className="cand-scope-choice" role="radiogroup" aria-label={t('queue.scope')} onKeyDown={keys.onKeyDown}>
    <span aria-hidden="true">{t('queue.scope')}</span>
    {options.map(([v, label]) => <button key={v} type="button" role="radio" aria-checked={value === v} tabIndex={keys.tabIndex(v)} onClick={() => onChange(v)}>{label}</button>)}
  </div>;
}

// The judgments the agent saw in the writer's revisions, waiting for a yes or no. Adopt and Skip act at once and offer Undo
// for a few seconds before anything is written; adopting writes ONE decision to the ledger with the scope picked on the row.
// j/k (or ↓/↑ on a row) move between candidates, a adopts and s passes on the one in focus. Nothing enters the ledger on its own.
// `onPending` hears the number still waiting the moment a choice is made, so the sidebar's badge drops at once.
export default function CandidateQueue({ onPending, onWritten, onLedger }: { onPending?: (n: number) => void; onWritten?: () => void; onLedger?: () => void }) {
  const [data, setData] = useState<Data>();
  const [titles, setTitles] = useState<Record<string, string>>();
  const [failure, setFailure] = useState<LoadFailure | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [scopes, setScopes] = useState<Record<string, Scope>>({});
  // Rows taken off the list: written, or held in the undo window.
  const [gone, setGone] = useState<ReadonlySet<string>>(() => new Set());
  const [held, setHeld] = useState<Held | null>(null);
  const heldRef = useRef<Held | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const list = useRef<HTMLUListElement>(null);
  const undoRef = useRef<HTMLButtonElement>(null);
  const loadSeq = useRef(0);
  const onWrittenRef = useRef(onWritten);
  onWrittenRef.current = onWritten;
  const mounted = useRef(true);
  const load = useCallback(() => {
    const seq = ++loadSeq.current; setLoading(true);
    return afterProposalWrites().then(() => getJson<Data>('/api/proposals', b => Array.isArray(b.proposals)))
      .then(b => { if (seq === loadSeq.current) { setData(b); setFailure(null); } })
      .catch(e => { if (seq === loadSeq.current) setFailure(failureOf(e)); })
      .finally(() => { if (seq === loadSeq.current) setLoading(false); });
  }, []);

  // Write the held choice now. A failure brings the row back and says why.
  const commit = useCallback(async () => {
    const h = heldRef.current;
    if (!h) return;
    clearTimeout(timer.current);
    heldRef.current = null;
    if (mounted.current) setHeld(null);
    const verb = t(h.action === 'adopt' ? 'proposals.err.adopt' : 'proposals.err.reject');
    try {
      const r = await send(h);
      // The ledger's number (and the sidebar's) move only now that the choice is on disk, even when the view has gone.
      if (r.ok) onWrittenRef.current?.();
      if (!mounted.current) return;
      if (!r.ok) {
        const b = await r.json().catch(() => ({}));
        setError(b.error ?? t('err.withStatus', { what: verb, status: r.status }));
        setGone(s => { const next = new Set(s); next.delete(h.p.meta.id); return next; });
        return;
      }
      setError('');
    } catch (e) {
      if (!mounted.current) return;
      setError(t('err.withMessage', { what: verb, error: String((e as Error).message ?? e) }));
      setGone(s => { const next = new Set(s); next.delete(h.p.meta.id); return next; });
      return;
    }
    void load();
  }, [load]);

  useEffect(() => {
    mounted.current = true;
    void load();
    // Candidates are named by their article's title; the list knows the titles. If it cannot be read, the row falls back to the file's name.
    getJson<{ drafts: { slug: string; title: string }[] }>('/api/dashboard', b => Array.isArray(b.drafts)).then(b => { if (mounted.current) setTitles(Object.fromEntries(b.drafts.map(d => [d.slug, d.title]))); }).catch(() => {});
    // Leaving the page (another view, or closing the tab) writes what was chosen.
    const leave = () => { void commit(); };
    addEventListener('pagehide', leave);
    return () => { removeEventListener('pagehide', leave); mounted.current = false; loadSeq.current++; void commit(); };
  }, [load, commit]);

  const pending = data?.proposals.filter(p => p.meta.status === 'pending' && !gone.has(p.meta.id)) ?? [];
  const count = pending.length;
  useEffect(() => { if (data) onPending?.(count); }, [data, count, onPending]);

  const focusRow = (index: number) => {
    const rows = [...(list.current?.querySelectorAll<HTMLElement>('.cand-row') ?? [])];
    if (!rows.length) return;
    rows[Math.max(0, Math.min(index, rows.length - 1))].focus();
  };
  const rowIndex = (el: Element | null) => {
    const row = el?.closest('.cand-row');
    return row ? [...(list.current?.querySelectorAll('.cand-row') ?? [])].indexOf(row) : -1;
  };

  const choose = (p: Proposal, action: Action) => {
    if (gone.has(p.meta.id)) return;
    const at = pending.findIndex(x => x.meta.id === p.meta.id);
    // One choice is held at a time: the one before it is written now.
    if (heldRef.current) void commit();
    const next: Held = { p, action, scope: scopes[p.meta.id] ?? p.meta.scope };
    heldRef.current = next; setHeld(next); setError('');
    setGone(s => new Set(s).add(p.meta.id));
    timer.current = setTimeout(() => void commit(), UNDO_MS);
    // Focus moves to the row that takes its place, so the next a or s acts on it; with none left, to Undo.
    requestAnimationFrame(() => { if (pending.length > 1) focusRow(at >= pending.length - 1 ? at - 1 : at); else undoRef.current?.focus(); });
  };
  const undo = () => {
    const h = heldRef.current;
    if (!h) return;
    clearTimeout(timer.current);
    heldRef.current = null; setHeld(null);
    setGone(s => { const next = new Set(s); next.delete(h.p.meta.id); return next; });
    requestAnimationFrame(() => list.current?.querySelector<HTMLElement>(`.cand-row[data-id="${CSS.escape(h.p.meta.id)}"]`)?.focus());
  };

  const pendingRef = useRef(pending);
  pendingRef.current = pending;
  const chooseRef = useRef(choose);
  chooseRef.current = choose;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey || e.isComposing || typing(e.target) || document.querySelector('dialog[open], [role="dialog"][aria-modal="true"]')) return;
      const at = rowIndex(document.activeElement);
      const onRow = document.activeElement?.classList.contains('cand-row') ?? false;
      if (e.key === 'j' || (onRow && e.key === 'ArrowDown')) { e.preventDefault(); focusRow(at + 1); return; }
      if (e.key === 'k' || (onRow && e.key === 'ArrowUp')) { e.preventDefault(); focusRow(at < 0 ? 0 : at - 1); return; }
      if ((e.key === 'a' || e.key === 's') && at >= 0) {
        const p = pendingRef.current[at];
        if (!p) return;
        e.preventDefault();
        chooseRef.current(p, e.key === 'a' ? 'adopt' : 'reject');
      }
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, []);

  const title = <h1 className="cand-title"><ThreeStrings className="cand-strings" height={15} /><span>{t('side.proposals')}</span>{data && count > 0 && <span className="cand-count figures">{count}</span>}</h1>;
  const toast = held && <div className="cand-toast" role="status">
    <span>{t(held.action === 'adopt' ? 'queue.adoptedToast' : 'queue.skippedToast', { rule: first(held.p.body) })}</span>
    <button type="button" ref={undoRef} className="cand-undo" onClick={undo}>{t('action.undo')}</button>
  </div>;
  if (!data) return <main className="dash cand-view" aria-busy={!failure || undefined}>{title}{failure ? <LoadError what={t('proposals.what')} failure={failure} retrying={loading} onRetry={() => void load()} /> : <Loading />}</main>;
  return <main className="dash cand-view" data-count={count}>
    <header className="cand-head">
      {title}
      {count > 0 && <p className="cand-note">{t('queue.lead', { n: count })}</p>}
      {count > 0 && <p className="cand-keys" aria-hidden="true"><kbd>j</kbd><kbd>k</kbd>{t('queue.keys.move')}<kbd>a</kbd>{t('action.adopt')}<kbd>s</kbd>{t('queue.skip')}</p>}
    </header>
    {error && <p role="alert" className="dash-error">{error}</p>}
    {failure && <LoadError what={t('proposals.whatLatest')} failure={failure} retrying={loading} onRetry={() => void load()} />}
    {pending.length === 0 ? <div className="cand-empty">
      <p>{t('queue.empty')}</p>
      {onLedger && <a href="/#/ledger" onClick={e => { if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return; e.preventDefault(); onLedger(); }}>{t('ledger.title')}</a>}
    </div> : <ul className="cand-list stagger" ref={list} aria-label={t('side.proposals')} aria-keyshortcuts="j k a s">{pending.map(p => <li key={p.meta.id} data-id={p.meta.id} data-status={p.meta.status} data-scope={p.meta.scope} className="cand-row" tabIndex={-1} aria-label={first(p.body)}>
      <div className="cand-row-inner">
        <div className="cand-text">
          <div className="cand-statement"><Markdown text={p.body} /></div>
          {p.meta.check.type === 'regex' && <p className="cand-check">{t('proposals.check')}<code>{p.meta.check.pattern}</code></p>}
          <p className="cand-from">{provenance(p, titles)}</p>
          <Evidence pairs={p.evidence ?? []} />
        </div>
        <div className="cand-actions">
          <ScopeChoice p={p} value={scopes[p.meta.id] ?? p.meta.scope} onChange={s => setScopes(m => ({ ...m, [p.meta.id]: s }))} />
          <div className="cand-buttons">
            <button type="button" className="cand-skip" aria-keyshortcuts="s" onClick={() => choose(p, 'reject')}>{t('queue.skip')}</button>
            <button type="button" className="cand-adopt" aria-keyshortcuts="a" onClick={() => choose(p, 'adopt')}>{t('action.adopt')}</button>
          </div>
        </div>
      </div>
    </li>)}</ul>}
    {toast}
  </main>;
}
