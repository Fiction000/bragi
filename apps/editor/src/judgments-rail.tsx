// "Decisions in effect" (Figma B-1a, B-1b, B-1d): the decisions in force for this article, in the left margin from 1424px
// and as one chip in the editor bar below that. Each row says what happened to it in the section in front: handed to a
// running review, cited by a proposal (with that card's circled number), or not triggered yet. Nothing here changes a decision.
import { useEffect, useRef, useState, type MouseEvent } from 'react';
import { t } from './i18n';
import { numberOf } from './review-card';
import { ThreeStrings } from './brand-mark';
import { railStatus, type RailProposal } from './judgment-rail.mjs';
import './judgments-rail.css';

export type ActiveJudgment = { id: string; scope: string; statement: string };
export type ActiveExample = { id: string; scope: string; before: string; after: string; why: string | null };
/** What is in force for one article: its decisions, and with golden examples on, its examples and the slug they are filed under. */
export type ActiveBrief = { decisions: ActiveJudgment[]; examples: ActiveExample[]; draft: string | null };
export type RailState = { waiting: boolean; proposals: RailProposal[] };
export const NO_RAIL_STATE: RailState = { waiting: false, proposals: [] };
const NO_BRIEF: ActiveBrief = { decisions: [], examples: [], draft: null };

/** The judgments in force for one article. Empty while loading, when there is no ledger, and when the read fails: the margin then stays out of the way. */
export function useActiveJudgments(apiBase: string, targetId: string): ActiveBrief {
  const [brief, setBrief] = useState<ActiveBrief>(NO_BRIEF);
  useEffect(() => {
    let live = true;
    setBrief(NO_BRIEF);
    if (!targetId) return () => { live = false; };
    fetch(`${apiBase}/api/drafts/${encodeURIComponent(targetId)}/active-judgments`)
      .then(response => (response.ok ? response.json() : Promise.reject()))
      .then(body => {
        if (!live || !Array.isArray(body.decisions)) return;
        setBrief({ decisions: body.decisions, examples: Array.isArray(body.examples) ? body.examples : [], draft: typeof body.draft === 'string' ? body.draft : null });
      })
      .catch(() => {});
    return () => { live = false; };
  }, [apiBase, targetId]);
  return brief;
}

type Link = { linked?: number[]; onLink?: (numbers: number[] | null) => void };

// A row that a proposal cites can be pointed at or focused; that lights up the proposal's card, and the card lights the row back.
function Rows({ items, state, linked = [], onLink }: { items: ActiveJudgment[]; state: RailState } & Link) {
  return <ul className="judgments-list">{items.map(item => {
    const status = railStatus(item.id, state);
    const numbers = status.kind === 'applied' ? status.numbers : [];
    const link = numbers.length ? { tabIndex: 0, onMouseEnter: () => onLink?.(numbers), onMouseLeave: () => onLink?.(null), onFocus: () => onLink?.(numbers), onBlur: () => onLink?.(null) } : {};
    return <li key={item.id} data-decision-id={item.id} data-status={status.kind} className={numbers.some(n => linked.includes(n)) ? 'is-linked' : undefined} {...link}>
      <span className="judgments-statement">{item.statement}</span>
      <span className={`judgments-status is-${status.kind}`}>{status.kind === 'passed' ? t('rail.passed') : status.kind === 'applied' ? t('rail.applied', { numbers: status.numbers.map(n => numberOf(n - 1)).join(t('rail.join')) }) : t('rail.idle')}</span>
    </li>;
  })}</ul>;
}

function LedgerLink({ onLedger }: { onLedger?: () => void }) {
  if (!onLedger) return null;
  const open = (event: MouseEvent<HTMLAnchorElement>) => { if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return; event.preventDefault(); onLedger(); };
  return <a className="judgments-ledger" href="/#/ledger" onClick={open}>{t('rail.ledger')}</a>;
}

const SHOWN_EXAMPLES = 4;
const clip = (text: string, max = 36) => { const one = text.replace(/\s+/g, ' ').trim(); return one.length > max ? `${one.slice(0, max)}…` : one; };

// The golden examples the agent is handed for this article, under the decisions: a few short Before → After lines, each a
// way into the Judgments tab's examples view.
function Examples({ examples, onExamples }: { examples: ActiveExample[]; onExamples?: () => void }) {
  if (!examples.length) return null;
  const open = (event: MouseEvent<HTMLAnchorElement>) => { if (!onExamples || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return; event.preventDefault(); onExamples(); };
  const more = examples.length - SHOWN_EXAMPLES;
  return <section className="judgments-examples" data-testid="rail-examples" aria-label={t('rail.examplesAria')}>
    <h3 className="judgments-sub">{t('rail.examples')}<span className="judgments-count figures">{examples.length}</span></h3>
    <ul className="judgments-example-list">{examples.slice(0, SHOWN_EXAMPLES).map(e => <li key={e.id} data-example-id={e.id}>
      <a href="/#/ledger/examples" onClick={open} title={`${e.before} → ${e.after}`}>
        {e.before ? <del>{clip(e.before)}</del> : <span className="judgments-example-tag">{t('example.added')}</span>}
        <span className="judgments-example-arrow" aria-hidden="true">→</span>
        {e.after ? <ins>{clip(e.after)}</ins> : <span className="judgments-example-tag">{t('example.removed')}</span>}
      </a></li>)}</ul>
    {more > 0 && <p className="judgments-example-more">{t('rail.examplesMore', { n: more })}</p>}
  </section>;
}

type Shared = { items: ActiveJudgment[]; examples?: ActiveExample[]; state: RailState; onLedger?: () => void; onExamples?: () => void } & Link;

/** Wide screens: a quiet column left of the text. Sticky, so it stays beside the text while scrolling. */
export function JudgmentsRail({ items, examples = [], state, onLedger, onExamples, linked, onLink }: Shared) {
  if (!items.length && !examples.length) return null;
  return <div className="judgments-rail-slot"><aside className="judgments-rail" data-testid="judgments-rail" aria-label={t('rail.aria')}>
    {items.length > 0 && <>
      <h2 className="judgments-head"><ThreeStrings height={14} />{t('rail.title')}<span className="judgments-count figures">{items.length}</span></h2>
      <Rows items={items} state={state} linked={linked} onLink={onLink} />
    </>}
    <Examples examples={examples} onExamples={onExamples} />
    <LedgerLink onLedger={onLedger} />
  </aside></div>;
}

/** Narrow screens: one chip in the editor bar; it opens the same list under itself. */
export function JudgmentsChip({ items, examples = [], state, onLedger, onExamples, linked, onLink }: Shared) {
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLSpanElement>(null);
  const any = items.length + examples.length;
  useEffect(() => {
    if (!open) return;
    const away = (event: Event) => { if (!box.current?.contains(event.target as Node)) setOpen(false); };
    const escape = (event: KeyboardEvent) => { if (event.key === 'Escape') setOpen(false); };
    document.addEventListener('pointerdown', away); document.addEventListener('keydown', escape);
    return () => { document.removeEventListener('pointerdown', away); document.removeEventListener('keydown', escape); };
  }, [open]);
  useEffect(() => { if (!any) setOpen(false); }, [any]);
  useEffect(() => { if (!open) onLink?.(null); }, [open, onLink]);
  if (!any) return null;
  // The chip counts decisions as before; an article with examples but no decisions names the examples instead.
  const label = items.length ? t('rail.chip', { n: items.length }) : t('rail.chipExamples', { n: examples.length });
  return <span className="judgments-chip-box" ref={box}>
    <button type="button" className="judgments-chip" data-testid="judgments-chip" data-count={items.length || examples.length} aria-expanded={open} aria-label={items.length ? t('rail.chipAria', { n: items.length }) : label} onClick={() => setOpen(value => !value)}><ThreeStrings height={12} /><span className="judgments-chip-label">{label}</span></button>
    {open && <section className="judgments-pop" data-testid="judgments-pop" aria-label={t('rail.aria')}>
      {items.length > 0 && <>
        <h2 className="judgments-head"><ThreeStrings height={14} />{t('rail.title')}<span className="judgments-count figures">{items.length}</span></h2>
        <Rows items={items} state={state} linked={linked} onLink={onLink} />
      </>}
      <Examples examples={examples} onExamples={onExamples ? () => { setOpen(false); onExamples(); } : undefined} />
      <LedgerLink onLedger={onLedger} />
    </section>}
  </span>;
}
