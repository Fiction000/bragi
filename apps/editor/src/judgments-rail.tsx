// "Decisions in effect" (Figma B-1a, B-1b, B-1d): the decisions in force for this article, in the left margin from 1424px
// and as one chip in the editor bar below that. Each row says what happened to it in the section in front: handed to a
// running review, cited by a proposal (with that card's circled number), or not triggered yet. Nothing here changes a decision.
import { useCallback, useEffect, useRef, useState, type MouseEvent } from 'react';
import { t } from './i18n';
import { numberOf } from './review-card';
import { ThreeStrings } from './brand-mark';
import { CloseIcon } from './close-icon';
import { plainExcerpt, railStatus, type RailProposal } from './judgment-rail.mjs';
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

// Past this many characters a rule shows its first three lines; a press on it shows the rest.
const LONG = 64;

function Statement({ text }: { text: string }) {
  const [open, setOpen] = useState(false);
  if (text.length <= LONG) return <span className="judgments-statement">{text}</span>;
  return <button type="button" className={`judgments-statement is-clamped${open ? ' is-open' : ''}`} aria-expanded={open} onClick={() => setOpen(value => !value)}>{text}</button>;
}

// A row that a proposal cites can be pointed at or focused; that lights up the proposal's card, and the card lights the row back.
// The status line speaks only while a section review is running or has proposals: at rest every row would say the same thing.
function Rows({ items, state, linked = [], onLink }: { items: ActiveJudgment[]; state: RailState } & Link) {
  const reviewing = state.waiting || state.proposals.length > 0;
  return <ul className="judgments-list">{items.map(item => {
    const status = railStatus(item.id, state);
    const numbers = status.kind === 'applied' ? status.numbers : [];
    const link = numbers.length ? { tabIndex: 0, onMouseEnter: () => onLink?.(numbers), onMouseLeave: () => onLink?.(null), onFocus: () => onLink?.(numbers), onBlur: () => onLink?.(null) } : {};
    return <li key={item.id} data-decision-id={item.id} data-status={status.kind} className={numbers.some(n => linked.includes(n)) ? 'is-linked' : undefined} {...link}>
      <Statement text={item.statement} />
      {reviewing && <span className={`judgments-status is-${status.kind}`}>{status.kind === 'passed' ? t('rail.passed') : status.kind === 'applied' ? t('rail.applied', { numbers: status.numbers.map(n => numberOf(n - 1)).join(t('rail.join')) }) : t('rail.idle')}</span>}
    </li>;
  })}</ul>;
}

const COLLAPSED_KEY = 'bragi.rail.collapsed';
const readCollapsed = () => { try { return localStorage.getItem(COLLAPSED_KEY) === '1'; } catch { return false; } };

/** Whether the rail is folded away, remembered across articles and visits. */
function useCollapsed() {
  const [collapsed, setCollapsed] = useState(readCollapsed);
  const toggle = useCallback(() => setCollapsed(value => {
    try { localStorage.setItem(COLLAPSED_KEY, value ? '0' : '1'); } catch { /* remembered for this page only */ }
    return !value;
  }), []);
  return [collapsed, toggle] as const;
}

/** A fade at the rail's foot while more of it lies below. `shape` names what decides the rail's element and its direct
    children; the observer is set up again only when that changes. */
function useMoreBelow(shape: readonly unknown[]) {
  const ref = useRef<HTMLElement | null>(null);
  const [more, setMore] = useState(false);
  const measure = useCallback(() => { const el = ref.current; setMore(Boolean(el && el.scrollHeight - el.scrollTop - el.clientHeight > 4)); }, []);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    measure();
    const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(measure) : null;
    observer?.observe(el);
    for (const child of el.children) observer?.observe(child);
    return () => observer?.disconnect();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [measure, ...shape]);
  return { ref, more, measure };
}

function LedgerLink({ onLedger }: { onLedger?: () => void }) {
  if (!onLedger) return null;
  const open = (event: MouseEvent<HTMLAnchorElement>) => { if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return; event.preventDefault(); onLedger(); };
  return <a className="judgments-ledger" href="/#/ledger" onClick={open}>{t('rail.ledger')}</a>;
}

const SHOWN_EXAMPLES = 4;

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
        {e.before ? <del>{plainExcerpt(e.before)}</del> : <span className="judgments-example-tag">{t('example.added')}</span>}
        <span className="judgments-example-arrow" aria-hidden="true">→</span>
        {e.after ? <ins>{plainExcerpt(e.after)}</ins> : <span className="judgments-example-tag">{t('example.removed')}</span>}
      </a></li>)}</ul>
    {more > 0 && <p className="judgments-example-more">{t('rail.examplesMore', { n: more })}</p>}
  </section>;
}

type Shared = { items: ActiveJudgment[]; examples?: ActiveExample[]; state: RailState; onLedger?: () => void; onExamples?: () => void } & Link;

/** Wide screens: a quiet column left of the text. Sticky, so it stays beside the text while scrolling. It folds to one
    small button for a single-column read, and comes back with one press. */
export function JudgmentsRail({ items, examples = [], state, onLedger, onExamples, linked, onLink }: Shared) {
  const [collapsed, toggle] = useCollapsed();
  const { ref, more, measure } = useMoreBelow([collapsed, items.length > 0, examples.length > 0]);
  if (!items.length && !examples.length) return null;
  const count = items.length || examples.length;
  if (collapsed) return <div className="judgments-rail-slot is-collapsed"><div className="judgments-rail is-collapsed" data-testid="judgments-rail">
    <button type="button" className="judgments-rail-toggle is-open-button" aria-expanded="false" aria-label={t('rail.expand', { n: count })} onClick={toggle}><ThreeStrings height={14} /><span className="judgments-count figures">{count}</span></button>
  </div></div>;
  return <div className="judgments-rail-slot"><aside className={`judgments-rail${more ? ' has-more' : ''}`} data-testid="judgments-rail" aria-label={t('rail.aria')} ref={ref} onScroll={measure}>
    {items.length > 0 ? <h2 className="judgments-head"><ThreeStrings height={14} />{t('rail.title')}<span className="judgments-count figures">{items.length}</span>
      <button type="button" className="judgments-rail-toggle" aria-expanded="true" aria-label={t('rail.collapse')} onClick={toggle}><CollapseIcon /></button></h2>
      : <p className="judgments-head is-bare"><button type="button" className="judgments-rail-toggle" aria-expanded="true" aria-label={t('rail.collapse')} onClick={toggle}><CollapseIcon /></button></p>}
    {items.length > 0 && <Rows items={items} state={state} linked={linked} onLink={onLink} />}
    <Examples examples={examples} onExamples={onExamples} />
    <LedgerLink onLedger={onLedger} />
  </aside></div>;
}

const CollapseIcon = () => <svg width="14" height="14" viewBox="0 0 14 14" aria-hidden="true"><path d="M8.5 3.5 5 7l3.5 3.5" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" /></svg>;

/** Narrow screens: one chip in the editor bar; it opens the same list under itself. */
export function JudgmentsChip({ items, examples = [], state, onLedger, onExamples, linked, onLink }: Shared) {
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLSpanElement>(null);
  const chip = useRef<HTMLButtonElement>(null);
  const any = items.length + examples.length;
  const { ref: pop, more, measure } = useMoreBelow([open, items.length, examples.length]);
  // Closed with × or Escape, focus goes back to the chip; a press elsewhere leaves it where it went.
  const close = useCallback(() => { setOpen(false); chip.current?.focus(); }, []);
  useEffect(() => {
    if (!open) return;
    const away = (event: Event) => { if (!box.current?.contains(event.target as Node)) setOpen(false); };
    // An Escape meant for a dialog over the card closes only that dialog.
    const escape = (event: KeyboardEvent) => { if (event.key === 'Escape' && !document.querySelector('dialog[open], [role="dialog"][aria-modal="true"]')) close(); };
    document.addEventListener('pointerdown', away); document.addEventListener('keydown', escape);
    return () => { document.removeEventListener('pointerdown', away); document.removeEventListener('keydown', escape); };
  }, [open, close]);
  useEffect(() => { if (!any) setOpen(false); }, [any]);
  useEffect(() => { if (!open) onLink?.(null); }, [open, onLink]);
  if (!any) return null;
  // The chip counts decisions as before; an article with examples but no decisions names the examples instead.
  const label = items.length ? t('rail.chip', { n: items.length }) : t('rail.chipExamples', { n: examples.length });
  return <span className="judgments-chip-box" ref={box}>
    <button type="button" ref={chip} className="judgments-chip" data-testid="judgments-chip" data-count={items.length || examples.length} aria-expanded={open} aria-label={items.length ? t('rail.chipAria', { n: items.length }) : label} onClick={() => setOpen(value => !value)}><ThreeStrings height={12} /><span className="judgments-chip-label">{label}</span></button>
    {open && <section className={`judgments-pop${more ? ' has-more' : ''}`} data-testid="judgments-pop" aria-label={t('rail.aria')} ref={pop} onScroll={measure}>
      <button type="button" className="judgments-pop-close" aria-label={t('action.close')} onClick={close}><CloseIcon /></button>
      {items.length > 0 && <>
        <h2 className="judgments-head"><ThreeStrings height={14} />{t('rail.title')}<span className="judgments-count figures">{items.length}</span></h2>
        <Rows items={items} state={state} linked={linked} onLink={onLink} />
      </>}
      <Examples examples={examples} onExamples={onExamples ? () => { setOpen(false); onExamples(); } : undefined} />
      <LedgerLink onLedger={onLedger} />
    </section>}
  </span>;
}
