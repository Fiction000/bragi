import { useCallback, useEffect, useRef, useState } from 'react';
import { Markdown, kindLabel, scopeLabel } from './ledger';
import ConfirmDialog, { shortSource } from './confirm-dialog';
import { t } from './i18n';
import { ThreeStrings } from './brand-mark';
import { getJson, failureOf, Loading, LoadError, type LoadFailure } from './load-state';
import './candidates.css';

type Meta = { id: string; proposed_by: string; proposed_at: string; status: 'pending' | 'adopted' | 'rejected'; scope: 'draft' | 'medium' | 'global'; medium: string | null; draft: string | null; kind: string; source: string; check: { type: string; pattern?: string } };
export type Proposal = { meta: Meta; body: string; file: string };
type Data = { dir: string; proposals: Proposal[]; problems: { file: string; message: string }[] };

// Where the judgment came from, in words: the article's title when the list knows it, else the name of the file it was
// read from (never a path), else the kind of judgment.
export function provenance(p: Proposal, titles?: Record<string, string>) {
  const title = p.meta.draft && titles && Object.hasOwn(titles, p.meta.draft) ? titles[p.meta.draft] : undefined;
  if (title) return t('queue.fromDraft', { title });
  const name = shortSource(p.meta.source).name;
  return name ? t('queue.fromSource', { name }) : kindLabel(p.meta.kind);
}

// The range a judgment would apply to, in a word or two (the article's own name is already in the line before it).
const scopeChip = (m: Meta) => (m.scope === 'medium' && m.medium ? `${t('scope.medium')} ${m.medium}` : t(`scope.${m.scope}`));

// How long a handled row shows its result before it folds, and how long the fold takes (the CSS transition, 220ms, with room).
const SAY_MS = 900;
const FOLD_MS = 260;

const useNarrow = () => {
  const query = '(max-width: 640px)';
  const [narrow, setNarrow] = useState(() => typeof matchMedia === 'function' && matchMedia(query).matches);
  useEffect(() => {
    if (typeof matchMedia !== 'function') return;
    const m = matchMedia(query), on = () => setNarrow(m.matches);
    on(); m.addEventListener('change', on);
    return () => m.removeEventListener('change', on);
  }, []);
  return narrow;
};

// The judgments the agent saw in the writer's revisions and has not yet been told about. Adopting one adds one decision
// to the ledger (after asking); passing on one only marks the proposal. Nothing enters the ledger on its own.
// `variant="banner"` is the calm band on the Drafts list (one line on a phone); `"section"` is the full review on the
// Judgments tab, which shows the whole text. With no candidate waiting, nothing is drawn.
export default function CandidateQueue({ variant, titles, onChanged, focusOnLoad = false, active = true }: { variant: 'banner' | 'section'; titles?: Record<string, string>; onChanged?: () => void; focusOnLoad?: boolean; active?: boolean }) {
  const [data, setData] = useState<Data>();
  const [failure, setFailure] = useState<LoadFailure | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [asking, setAsking] = useState<{ p: Proposal; action: 'adopt' | 'reject' } | null>(null);
  const [busy, setBusy] = useState(false);
  // A handled row first says what happened in place of its buttons, then folds away. The confirmation dialog sits between
  // the press and the fold, so the next row never slides under a finger that is still on the band.
  const [justDone, setJustDone] = useState<Map<string, 'adopted' | 'rejected'>>(() => new Map());
  const [folding, setFolding] = useState<ReadonlySet<string>>(() => new Set());
  const [folded, setFolded] = useState<ReadonlySet<string>>(() => new Set());
  const timers = useRef<ReturnType<typeof setTimeout>[]>([]);
  const fold = (id: string) => {
    timers.current.push(setTimeout(() => setFolding(s => new Set(s).add(id)), SAY_MS));
    timers.current.push(setTimeout(() => setFolded(s => new Set(s).add(id)), SAY_MS + FOLD_MS));
  };
  const resetFolds = () => { timers.current.forEach(clearTimeout); timers.current = []; setFolding(new Set()); setFolded(new Set()); };
  const narrow = useNarrow();
  const loadSeq = useRef(0);
  const mounted = useRef(true);
  const heading = useRef<HTMLHeadingElement>(null);
  const focused = useRef(false);
  const load = useCallback(() => {
    const seq = ++loadSeq.current; setLoading(true);
    return getJson<Data>('/api/proposals', b => Array.isArray(b.proposals))
      .then(b => { if (seq === loadSeq.current) { setData(b); setFailure(null); } })
      .catch(e => { if (seq === loadSeq.current) setFailure(failureOf(e)); })
      .finally(() => { if (seq === loadSeq.current) setLoading(false); });
  }, []);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; loadSeq.current++; timers.current.forEach(clearTimeout); }; }, []);
  // The list stays mounted (hidden) while an article is open, so a candidate made there is read again when the list comes
  // back: every time `active` turns on, the faded rows of the last visit go and the queue is read afresh.
  useEffect(() => { if (!active) return; setJustDone(new Map()); resetFolds(); void load(); }, [active, load]);

  const pending = data?.proposals.filter(p => p.meta.status === 'pending' && !justDone.has(p.meta.id)) ?? [];
  const shown = data?.proposals.filter(p => (p.meta.status === 'pending' || justDone.has(p.meta.id)) && !folded.has(p.meta.id)) ?? [];
  // The last row folding takes the whole band with it, so the drafts below rise instead of jumping.
  // A failure or an error stays on screen, so the band only folds when it has nothing left to say.
  const closing = !error && !failure && pending.length === 0 && shown.length > 0 && shown.every(p => folding.has(p.meta.id));
  // A link that means "the candidates" (#/proposals) lands here: bring the queue into view once it has loaded.
  useEffect(() => {
    if (!focusOnLoad || focused.current) return;
    if (data && shown.length === 0) { focused.current = true; return; }
    if (!heading.current) return;
    focused.current = true;
    heading.current.scrollIntoView({ block: 'start' });
    heading.current.focus({ preventScroll: true });
  });

  async function resolve(p: Proposal, action: 'adopt' | 'reject') {
    if (busy) return;
    setBusy(true);
    const verb = t(action === 'adopt' ? 'proposals.err.adopt' : 'proposals.err.reject');
    try {
      const r = await fetch(`/api/proposals/${action}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: p.meta.id }) });
      const b = await r.json().catch(() => ({}));
      if (!r.ok) { setError(b.error ?? t('err.withStatus', { what: verb, status: r.status })); return; }
      setError(''); setJustDone(s => new Map(s).set(p.meta.id, action === 'adopt' ? 'adopted' : 'rejected')); fold(p.meta.id);
    } catch (e) {
      setError(t('err.withMessage', { what: verb, error: String((e as Error).message ?? e) }));
    } finally {
      setBusy(false); setAsking(null);
      if (mounted.current) void load();
      onChanged?.();
    }
  }

  if (!data) {
    // The list never waits on, or is interrupted by, this band: its first failure is left to the Judgments tab.
    if (variant === 'banner') return null;
    if (failure) return <LoadError what={t('proposals.what')} failure={failure} retrying={loading} onRetry={() => void load()} />;
    return <Loading />;
  }
  if (shown.length === 0 && !error && !failure) return null;
  const count = pending.length;
  const first = pending[0] ?? shown[0];

  if (variant === 'banner' && narrow && count > 0 && justDone.size === 0) {
    return <section className="cand cand-compact" aria-label={t('queue.compact.title', { n: count })} data-count={count}>
      <div className="cand-compact-text"><p className="cand-compact-title">{t('queue.compact.title', { n: count })}</p><p className="cand-from">{provenance(first, titles)}</p></div>
      <a className="cand-review" href="#/proposals">{t('queue.compact.review')}<span aria-hidden="true"> ›</span></a>
    </section>;
  }

  const full = variant === 'section';
  return <div className={`disclose cand-fold${closing ? '' : ' is-open'}`}><section className={`cand cand-${variant}`} aria-labelledby={`cand-title-${variant}`} data-count={count}>
    <header className="cand-head">
      <h2 id={`cand-title-${variant}`} ref={heading} tabIndex={-1}><ThreeStrings className="cand-strings" height={13} />{t(count > 0 ? 'queue.title' : 'queue.resolved.title', { n: count })}</h2>
      <p className="cand-note">{t('queue.note')}</p>
    </header>
    {error && <p role="alert" className="dash-error">{error}</p>}
    {failure && <LoadError what={t('proposals.whatLatest')} failure={failure} retrying={loading} onRetry={() => void load()} />}
    <ul className="cand-list">{shown.map(p => {
      const done = justDone.get(p.meta.id);
      return <li key={p.meta.id} data-id={p.meta.id} data-status={p.meta.status} data-scope={p.meta.scope} className={`cand-row${done ? ' is-just-resolved' : ''}${folding.has(p.meta.id) ? ' is-folding' : ''}`}><div className="cand-row-fold"><div className="cand-row-inner">
        <div className="cand-text">
          <div className="cand-statement"><Markdown text={full ? p.body : p.body.split(/\n\s*\n/)[0]} /></div>
          {full && p.meta.check.type === 'regex' && <p className="cand-check">{t('proposals.check')}<code>{p.meta.check.pattern}</code></p>}
          <p className="cand-from">{provenance(p, titles)}{full && <span className="cand-scope">{scopeChip(p.meta)}</span>}</p>
        </div>
        <div className="cand-actions">{done
          ? <span className="cand-result" role="status">{t(done === 'adopted' ? 'proposals.adopted' : 'proposals.rejected')}</span>
          : <><button type="button" className="cand-adopt" disabled={busy} onClick={() => setAsking({ p, action: 'adopt' })}>{t('action.adopt')}</button><button type="button" className="cand-skip" disabled={busy} onClick={() => setAsking({ p, action: 'reject' })}>{t('queue.skip')}</button></>}
        </div>
      </div></div></li>;
    })}</ul>
    {asking && <ConfirmDialog busy={busy}
      title={t(asking.action === 'adopt' ? 'proposals.confirmAdoptTitle' : 'proposals.confirmRejectTitle')}
      confirm={t(asking.action === 'adopt' ? 'action.adopt' : 'queue.skip')}
      quote={<Markdown text={asking.p.body.split(/\n\s*\n/)[0]} />}
      meta={[scopeLabel(asking.p.meta), kindLabel(asking.p.meta.kind), `${asking.p.meta.proposed_at} ${asking.p.meta.proposed_by}`].join(t('sep'))}
      note={t(asking.action === 'adopt' ? 'proposals.confirmAdoptNote' : 'proposals.confirmRejectNote')}
      onCancel={() => setAsking(null)} onConfirm={() => void resolve(asking.p, asking.action)} />}
  </section></div>;
}
