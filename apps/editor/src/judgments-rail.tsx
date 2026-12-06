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
export type RailState = { waiting: boolean; proposals: RailProposal[] };
export const NO_RAIL_STATE: RailState = { waiting: false, proposals: [] };

/** The judgments in force for one article. Empty while loading, when there is no ledger, and when the read fails: the margin then stays out of the way. */
export function useActiveJudgments(apiBase: string, targetId: string): ActiveJudgment[] {
  const [items, setItems] = useState<ActiveJudgment[]>([]);
  useEffect(() => {
    let live = true;
    setItems([]);
    if (!targetId) return () => { live = false; };
    fetch(`${apiBase}/api/drafts/${encodeURIComponent(targetId)}/active-judgments`)
      .then(response => (response.ok ? response.json() : Promise.reject()))
      .then(body => { if (live && Array.isArray(body.decisions)) setItems(body.decisions); })
      .catch(() => {});
    return () => { live = false; };
  }, [apiBase, targetId]);
  return items;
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

/** Wide screens: a quiet column left of the text. Sticky, so it stays beside the text while scrolling. */
export function JudgmentsRail({ items, state, onLedger, linked, onLink }: { items: ActiveJudgment[]; state: RailState; onLedger?: () => void } & Link) {
  if (!items.length) return null;
  return <div className="judgments-rail-slot"><aside className="judgments-rail" data-testid="judgments-rail" aria-label={t('rail.aria')}>
    <h2 className="judgments-head"><ThreeStrings height={14} />{t('rail.title')}<span className="judgments-count">{items.length}</span></h2>
    <Rows items={items} state={state} linked={linked} onLink={onLink} />
    <LedgerLink onLedger={onLedger} />
  </aside></div>;
}

/** Narrow screens: one chip in the editor bar; it opens the same list under itself. */
export function JudgmentsChip({ items, state, onLedger, linked, onLink }: { items: ActiveJudgment[]; state: RailState; onLedger?: () => void } & Link) {
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    if (!open) return;
    const away = (event: Event) => { if (!box.current?.contains(event.target as Node)) setOpen(false); };
    const escape = (event: KeyboardEvent) => { if (event.key === 'Escape') setOpen(false); };
    document.addEventListener('pointerdown', away); document.addEventListener('keydown', escape);
    return () => { document.removeEventListener('pointerdown', away); document.removeEventListener('keydown', escape); };
  }, [open]);
  useEffect(() => { if (!items.length) setOpen(false); }, [items.length]);
  useEffect(() => { if (!open) onLink?.(null); }, [open, onLink]);
  if (!items.length) return null;
  return <span className="judgments-chip-box" ref={box}>
    <button type="button" className="judgments-chip" data-testid="judgments-chip" data-count={items.length} aria-expanded={open} aria-label={t('rail.chipAria', { n: items.length })} onClick={() => setOpen(value => !value)}><ThreeStrings height={12} /><span className="judgments-chip-label">{t('rail.chip', { n: items.length })}</span></button>
    {open && <section className="judgments-pop" data-testid="judgments-pop" aria-label={t('rail.aria')}>
      <h2 className="judgments-head"><ThreeStrings height={14} />{t('rail.title')}<span className="judgments-count">{items.length}</span></h2>
      <Rows items={items} state={state} linked={linked} onLink={onLink} />
      <LedgerLink onLedger={onLedger} />
    </section>}
  </span>;
}
