import { typing } from './slash-find';
import { useCallback, useEffect, useRef, useState } from 'react';
import { kindLabel, Markdown } from './ledger';
import { formatCandidateScope, formatProvenance, mediumLabel } from './display-names';
import { t } from './i18n';
import { roving } from './roving';
import { getJson, failureOf, Loading, LoadError, type LoadFailure } from './load-state';
import { afterProposalWrites, trackProposalWrite } from './proposal-writes';
import { BragiIcon } from './icons';
import { viewIconFor } from './icon-resolve';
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
const summaryText = (body: string) => body.trim().split(/\n\s*\n/)[0].replace(/[*`]/g, '');

function send(held: Held) {
  const { p, action, scope } = held;
  const body = action === 'adopt' ? { id: p.meta.id, scope, medium: p.meta.medium, draft: p.meta.draft } : { id: p.meta.id };
  return trackProposalWrite(fetch(`/api/proposals/${action}`, { method: 'POST', keepalive: true, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }));
}

/** Where an adopted candidate applies: all articles, its medium, or its article. */
function ScopeChoice({ p, value, onChange }: { p: Proposal; value: Scope; onChange: (s: Scope) => void }) {
  const options: [Scope, string][] = [['global', t('scope.global')], ...(p.meta.medium ? [['medium', mediumLabel(p.meta.medium)] as [Scope, string]] : []), ...(p.meta.draft ? [['draft', t('scope.draft')] as [Scope, string]] : [])];
  const keys = roving(options.map(([v]) => v), value, onChange);
  if (options.length < 2) return <div className="cand-scope-row"><span className="cand-scope-label">{t('queue.scope')}</span><span className="cand-scope">{formatCandidateScope(p.meta)}</span></div>;
  return <div className="cand-scope-choice" role="radiogroup" aria-label={t('queue.scope')} onKeyDown={keys.onKeyDown}>
    <span className="cand-scope-label" aria-hidden="true">{t('queue.scope')}</span>
    <span className="seg-track">{options.map(([v, label]) => <button key={v} type="button" role="radio" aria-checked={value === v} tabIndex={keys.tabIndex(v)} onClick={() => onChange(v)}>{label}</button>)}</span>
  </div>;
}

// Plan C Focus Triage (Master-Detail): compact 2-line list on the left, single focused decision + evidence + A/S actions on the right.
export default function CandidateQueue({ onPending, onWritten, onLedger }: { onPending?: (n: number) => void; onWritten?: () => void; onLedger?: () => void }) {
  const [data, setData] = useState<Data>();
  const [titles, setTitles] = useState<Record<string, string>>();
  const [failure, setFailure] = useState<LoadFailure | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [scopes, setScopes] = useState<Record<string, Scope>>({});
  const [gone, setGone] = useState<ReadonlySet<string>>(() => new Set());
  const [selectedId, setSelectedId] = useState<string | null>(null);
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

  const commit = useCallback(async () => {
    const h = heldRef.current;
    if (!h) return;
    clearTimeout(timer.current);
    heldRef.current = null;
    if (mounted.current) setHeld(null);
    const verb = t(h.action === 'adopt' ? 'proposals.err.adopt' : 'proposals.err.reject');
    try {
      const r = await send(h);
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
    getJson<{ drafts: { slug: string; title: string }[] }>('/api/dashboard', b => Array.isArray(b.drafts)).then(b => { if (mounted.current) setTitles(Object.fromEntries(b.drafts.map(d => [d.slug, d.title]))); }).catch(() => {});
    const leave = () => { void commit(); };
    addEventListener('pagehide', leave);
    return () => { removeEventListener('pagehide', leave); mounted.current = false; loadSeq.current++; void commit(); };
  }, [load, commit]);

  const pending = data?.proposals.filter(p => p.meta.status === 'pending' && !gone.has(p.meta.id)) ?? [];
  const count = pending.length;
  useEffect(() => { if (data) onPending?.(count); }, [data, count, onPending]);

  const activeIndex = pending.length === 0 ? -1 : Math.max(0, pending.findIndex(p => p.meta.id === selectedId));
  const active = activeIndex >= 0 ? pending[activeIndex] : null;

  useEffect(() => {
    if (active && active.meta.id !== selectedId) setSelectedId(active.meta.id);
    if (!active && selectedId !== null) setSelectedId(null);
  }, [active, selectedId]);

  const selectIndex = useCallback((index: number, moveFocus = false) => {
    if (!pending.length) return;
    const clamped = Math.max(0, Math.min(index, pending.length - 1));
    const target = pending[clamped];
    setSelectedId(target.meta.id);
    if (moveFocus) {
      requestAnimationFrame(() => {
        const row = list.current?.querySelector<HTMLElement>(`.cand-row[data-id="${CSS.escape(target.meta.id)}"]`);
        row?.focus();
        row?.scrollIntoView({ block: 'nearest' });
      });
    }
  }, [pending]);

  const choose = (p: Proposal, action: Action) => {
    if (gone.has(p.meta.id) || heldRef.current?.p.meta.id === p.meta.id) return;
    const at = pending.findIndex(x => x.meta.id === p.meta.id);
    if (heldRef.current) void commit();
    const next: Held = { p, action, scope: scopes[p.meta.id] ?? p.meta.scope };
    heldRef.current = next; setHeld(next); setError('');
    const remaining = pending.filter(x => x.meta.id !== p.meta.id);
    const nextSelected = remaining[Math.min(at, remaining.length - 1)] ?? null;
    setSelectedId(nextSelected?.meta.id ?? null);
    setGone(s => new Set(s).add(p.meta.id));
    timer.current = setTimeout(() => void commit(), UNDO_MS);
    requestAnimationFrame(() => {
      if (nextSelected) list.current?.querySelector<HTMLElement>(`.cand-row[data-id="${CSS.escape(nextSelected.meta.id)}"]`)?.focus();
      else undoRef.current?.focus();
    });
  };
  const undo = () => {
    const h = heldRef.current;
    if (!h) return;
    clearTimeout(timer.current);
    heldRef.current = null; setHeld(null);
    setGone(s => { const next = new Set(s); next.delete(h.p.meta.id); return next; });
    setSelectedId(h.p.meta.id);
    requestAnimationFrame(() => list.current?.querySelector<HTMLElement>(`.cand-row[data-id="${CSS.escape(h.p.meta.id)}"]`)?.focus());
  };

  const pendingRef = useRef(pending);
  pendingRef.current = pending;
  const activeIndexRef = useRef(activeIndex);
  activeIndexRef.current = activeIndex;
  const chooseRef = useRef(choose);
  chooseRef.current = choose;
  const selectIndexRef = useRef(selectIndex);
  selectIndexRef.current = selectIndex;

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey || e.isComposing || typing(e.target) || document.querySelector('dialog[open], [role="dialog"][aria-modal="true"]')) return;
      const listNow = pendingRef.current;
      if (!listNow.length) return;
      const at = activeIndexRef.current;
      const onRow = document.activeElement?.classList.contains('cand-row') ?? false;
      if (e.key === 'j' || (onRow && e.key === 'ArrowDown')) {
        e.preventDefault();
        selectIndexRef.current(at < 0 ? 0 : Math.min(at + 1, listNow.length - 1), true);
        return;
      }
      if (e.key === 'k' || (onRow && e.key === 'ArrowUp')) {
        e.preventDefault();
        selectIndexRef.current(at <= 0 ? 0 : at - 1, true);
        return;
      }
      if (e.key === 'a' || e.key === 's') {
        const target = listNow[at >= 0 ? at : 0];
        if (!target) return;
        e.preventDefault();
        chooseRef.current(target, e.key === 'a' ? 'adopt' : 'reject');
      }
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, []);

  const title = <h1 className="cand-title titlebar-title"><BragiIcon name={viewIconFor('proposals')} size={14} className="titlebar-icon" /><span>{t('side.proposals')}</span>{data && count > 0 && <span className="cand-count titlebar-count figures">{count}</span>}</h1>;
  const toast = held && <div className="cand-toast" role="status">
    <span>{t(held.action === 'adopt' ? 'queue.adoptedToast' : 'queue.skippedToast', { rule: first(held.p.body) })}</span>
    <button type="button" ref={undoRef} className="cand-undo" onClick={undo}>{t('action.undo')}</button>
  </div>;
  if (!data) return <main className="dash cand-view cand-loading" aria-busy={!failure || undefined}><header className="cand-empty-head titlebar">{title}</header>{failure ? <LoadError what={t('proposals.what')} failure={failure} retrying={loading} onRetry={() => void load()} /> : <Loading />}</main>;

  if (pending.length === 0) {
    return <main className="dash cand-view cand-is-empty" data-count={0}>
      <header className="cand-empty-head titlebar">{title}</header>
      {error && <p role="alert" className="dash-error">{error}</p>}
      {failure && <LoadError what={t('proposals.whatLatest')} failure={failure} retrying={loading} onRetry={() => void load()} />}
      <div className="cand-empty">
        <p>{t('queue.empty')}</p>
        {onLedger && <a href="/#/ledger" onClick={e => { if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return; e.preventDefault(); onLedger(); }}>{t('ledger.title')}</a>}
      </div>
      {toast}
    </main>;
  }

  const pairs = active?.evidence ?? [];
  return <main className="dash cand-view cand-split" data-count={count}>
    <section className="cand-list-pane" aria-label={t('side.proposals')}>
      <header className="cand-list-head titlebar">{title}</header>
      {error && <p role="alert" className="dash-error cand-pane-error">{error}</p>}
      {failure && <div className="cand-pane-error"><LoadError what={t('proposals.whatLatest')} failure={failure} retrying={loading} onRetry={() => void load()} /></div>}
      <ul className="cand-list" ref={list} aria-label={t('side.proposals')} aria-keyshortcuts="j k a s">
        {pending.map((p, idx) => {
          const isSel = active?.meta.id === p.meta.id;
          return <li
            key={p.meta.id}
            data-id={p.meta.id}
            data-status={p.meta.status}
            data-scope={p.meta.scope}
            className={`cand-row${isSel ? ' is-selected' : ''}`}
            tabIndex={isSel ? 0 : -1}
            aria-current={isSel ? 'true' : undefined}
            aria-label={first(p.body)}
            onClick={() => selectIndex(idx, false)}
            onFocus={() => setSelectedId(p.meta.id)}
          >
            <p className="cand-row-summary">{summaryText(p.body)}</p>
            <div className="cand-row-meta">
              <span>{kindLabel(p.meta.kind)}</span>
              <span>{formatCandidateScope(p.meta)}</span>
            </div>
          </li>;
        })}
      </ul>
    </section>

    {active && <section className="cand-detail-pane" data-testid="cand-detail" data-id={active.meta.id} aria-label={first(active.body)}>
      <header className="cand-detail-head titlebar">
        <span className="cand-detail-counter figures">{t('queue.counter', { current: activeIndex + 1, total: pending.length })}</span>
        <div className="cand-detail-nav">
          <button type="button" className="cand-nav-btn" disabled={activeIndex <= 0} aria-label={t('queue.prev')} onClick={() => selectIndex(activeIndex - 1, false)}>
            <span aria-hidden="true">↑</span><kbd aria-hidden="true">K</kbd>
          </button>
          <button type="button" className="cand-nav-btn" disabled={activeIndex >= pending.length - 1} aria-label={t('queue.next')} onClick={() => selectIndex(activeIndex + 1, false)}>
            <span aria-hidden="true">↓</span><kbd aria-hidden="true">J</kbd>
          </button>
        </div>
      </header>

      <div className="cand-detail-body">
        <p className="cand-detail-kind">{kindLabel(active.meta.kind)}</p>
        <div className="cand-detail-statement"><Markdown text={active.body} /></div>
        {active.meta.check.type === 'regex' && <p className="cand-check">{t('proposals.check')}<code>{active.meta.check.pattern}</code></p>}
        {(() => {
          const from = provenance(active, titles);
          return from && from !== kindLabel(active.meta.kind) ? <p className="cand-from">{from}</p> : null;
        })()}

        {pairs.length > 0 && <div className="cand-evidence" data-testid="cand-evidence">
          <h2 className="cand-evidence-head">{t('queue.evidenceHead', { n: pairs.length })}</h2>
          <div className="cand-evidence-pairs">
            {pairs.map((pair, i) => <div className={`cand-pair${pair.review === 'dismissed' ? ' is-dismissed' : ''}`} key={pair.id ?? i}>
              <p>
                {pair.before ? <del>{pair.before}</del> : <span className="cand-pair-empty">{t('judge.pairNone')}</span>}
                {' '}
                {pair.review === 'dismissed' ? <span className="cand-pair-empty">{t('judge.reviewDismissed')}: {pair.offered}</span>
                  : pair.after ? <ins>{pair.after}</ins> : <span className="cand-pair-empty">{t('judge.pairDeleted')}</span>}
              </p>
            </div>)}
          </div>
        </div>}

        <div className="cand-detail-scope">
          <ScopeChoice p={active} value={scopes[active.meta.id] ?? active.meta.scope} onChange={s => setScopes(m => ({ ...m, [active.meta.id]: s }))} />
        </div>
      </div>

      <footer className="cand-detail-foot">
        <button type="button" className="cand-adopt" aria-keyshortcuts="a" onClick={() => choose(active, 'adopt')}>
          <span>{t('action.adopt')}</span><kbd aria-hidden="true">A</kbd>
        </button>
        <button type="button" className="cand-skip" aria-keyshortcuts="s" onClick={() => choose(active, 'reject')}>
          <span>{t('queue.skip')}</span><kbd aria-hidden="true">S</kbd>
        </button>
        <p className="cand-adopt-hint">{t('queue.adoptHint')}</p>
      </footer>
    </section>}
    {toast}
  </main>;
}
