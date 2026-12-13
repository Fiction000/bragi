// Right-side toggleable Inspector (Plan A: Ghost-style blank canvas by default; toggleable 360px --sunken right panel).
// Holds active decisions, reference examples, and current edits.
import { useCallback, useEffect, useMemo, useState, type MouseEvent } from 'react';
import { t } from './i18n';
import { numberOf } from './review-card';
import { CloseIcon } from './close-icon';
import { plainExcerpt, railStatus, type RailProposal } from './judgment-rail.mjs';
import { compactSegments, summarizeEdits } from './finish-summary.mjs';
import './judgments-rail.css';

export type ActiveJudgment = { id: string; scope: string; statement: string };
export type ActiveExample = { id: string; scope: string; before: string; after: string; why: string | null };
/** What is in force for one article: its decisions, and with golden examples on, its examples and the slug they are filed under. */
export type ActiveBrief = { decisions: ActiveJudgment[]; examples: ActiveExample[]; draft: string | null };
export type RailState = { waiting: boolean; proposals: RailProposal[] };
export const NO_RAIL_STATE: RailState = { waiting: false, proposals: [] };
const NO_BRIEF: ActiveBrief = { decisions: [], examples: [], draft: null };

/** The judgments in force for one article. Empty while loading, when there is no ledger, and when the read fails. */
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

const INSPECTOR_KEY = 'bragi.inspector.open';
const readInspectorOpen = () => {
  try { return localStorage.getItem(INSPECTOR_KEY) === '1'; } catch { return false; }
};

/** Right inspector open state: closed by default for blank-canvas focus, persisted in localStorage. */
export function useInspectorOpen() {
  const [open, setOpen] = useState(readInspectorOpen);
  const toggle = useCallback(() => setOpen(prev => {
    const next = !prev;
    try { localStorage.setItem(INSPECTOR_KEY, next ? '1' : '0'); } catch { /* ignore */ }
    return next;
  }), []);
  const set = useCallback((next: boolean) => {
    setOpen(next);
    try { localStorage.setItem(INSPECTOR_KEY, next ? '1' : '0'); } catch { /* ignore */ }
  }, []);
  return [open, toggle, set] as const;
}

type Link = { linked?: number[]; onLink?: (numbers: number[] | null) => void };

const LONG = 72;

function Statement({ text }: { text: string }) {
  const [open, setOpen] = useState(false);
  if (text.length <= LONG) return <span className="judgments-statement">{text}</span>;
  return <button type="button" className={`judgments-statement is-clamped${open ? ' is-open' : ''}`} aria-expanded={open} onClick={() => setOpen(value => !value)}>{text}</button>;
}

function Rows({ items, state, linked = [], onLink }: { items: ActiveJudgment[]; state: RailState } & Link) {
  const reviewing = state.waiting || state.proposals.length > 0;
  return <ul className="judgments-list">{items.map(item => {
    const status = railStatus(item.id, state);
    const numbers = status.kind === 'applied' ? status.numbers : [];
    const link = numbers.length ? { tabIndex: 0, onMouseEnter: () => onLink?.(numbers), onMouseLeave: () => onLink?.(null), onFocus: () => onLink?.(numbers), onBlur: () => onLink?.(null) } : {};
    return <li key={item.id} data-decision-id={item.id} data-status={status.kind} className={numbers.some(n => linked.includes(n)) ? 'is-linked' : undefined} {...link}>
      <Statement text={item.statement} />
      <div className="judgments-meta">
        <span>{item.scope === 'global' || item.scope === 'medium' || item.scope === 'draft' ? t(`scope.${item.scope}`) : item.scope}</span>
        {reviewing && <span className={`judgments-status is-${status.kind}`}>{status.kind === 'passed' ? t('rail.passed') : status.kind === 'applied' ? t('rail.applied', { numbers: status.numbers.map(n => numberOf(n - 1)).join(t('rail.join')) }) : t('rail.idle')}</span>}
      </div>
    </li>;
  })}</ul>;
}

const SHOWN_EXAMPLES = 4;

function Examples({ examples, onExamples }: { examples: ActiveExample[]; onExamples?: () => void }) {
  if (!examples.length) return null;
  const open = (event: MouseEvent<HTMLAnchorElement>) => { if (!onExamples || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return; event.preventDefault(); onExamples(); };
  return <section className="judgments-examples" data-testid="rail-examples" aria-label={t('rail.examplesAria')}>
    <h3>{t('rail.examples')}<span className="judgments-count figures">{examples.length}</span></h3>
    <ul className="judgments-example-list">{examples.slice(0, SHOWN_EXAMPLES).map(e => <li key={e.id} data-example-id={e.id}>
      <a href="/#/ledger/examples" onClick={open} title={`${e.before} → ${e.after}`}>
        {e.before ? <del>{plainExcerpt(e.before)}</del> : <span className="judgments-example-tag">{t('example.added')}</span>}
        <span className="judgments-example-arrow" aria-hidden="true">→</span>
        {e.after ? <ins>{plainExcerpt(e.after)}</ins> : <span className="judgments-example-tag">{t('example.removed')}</span>}
      </a></li>)}</ul>
    <a className="judgments-examples-all" href="/#/ledger/examples" onClick={open}>{t('inspector.examplesAll', { n: examples.length })}</a>
  </section>;
}

export type InspectorProps = {
  open: boolean;
  onClose: () => void;
  items: ActiveJudgment[];
  examples?: ActiveExample[];
  state: RailState;
  source: string;
  markdown: string;
  changedCount: number;
  onLedger?: () => void;
  onExamples?: () => void;
} & Link;

export function EditorInspector({ open, onClose, items, examples = [], state, source, markdown, changedCount, onLedger, onExamples, linked, onLink }: InspectorProps) {
  const [tab, setTab] = useState<'judgments' | 'changes'>('judgments');
  useEffect(() => {
    if (!open) onLink?.(null);
  }, [open, onLink]);
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented) return;
      if (e.key === 'Escape' && !document.querySelector('dialog[open], [role="dialog"][aria-modal="true"]')) {
        e.preventDefault();
        onClose();
      }
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [open, onClose]);
  const edits = useMemo(() => (open && tab === 'changes' ? summarizeEdits(source, markdown) : { total: changedCount, passages: [] }), [open, tab, source, markdown, changedCount]);
  if (!open) return null;
  const openLedger = (event: MouseEvent<HTMLAnchorElement>) => { if (!onLedger || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return; event.preventDefault(); onLedger(); };
  return <aside className="editor-inspector" data-testid="judgments-rail" aria-label={t('inspector.aria')}>
    <div className="insp-head">
      <div className="insp-tabs" role="tablist" aria-label={t('inspector.aria')}>
        <button id="insp-tab-judgments" type="button" role="tab" aria-selected={tab === 'judgments'} aria-controls="insp-panel-judgments" className={`insp-tab${tab === 'judgments' ? ' is-on' : ''}`} onClick={() => setTab('judgments')}>
          {t('inspector.tabJudgments')} <span className="figures">{items.length}</span>
        </button>
        <button id="insp-tab-changes" type="button" role="tab" aria-selected={tab === 'changes'} aria-controls="insp-panel-changes" className={`insp-tab${tab === 'changes' ? ' is-on' : ''}`} onClick={() => setTab('changes')}>
          {t('inspector.tabChanges')} <span className="figures">{changedCount}</span>
        </button>
      </div>
      <button type="button" className="insp-close" aria-label={t('action.close')} onClick={onClose}><CloseIcon /></button>
    </div>
    {tab === 'judgments' ? <div id="insp-panel-judgments" className="insp-body" role="tabpanel" aria-labelledby="insp-tab-judgments">
      {items.length > 0 ? <section className="insp-section">
        <h3 className="insp-section-head">{t('rail.title')}<span className="judgments-count figures">{items.length}</span></h3>
        <Rows items={items} state={state} linked={linked} onLink={onLink} />
      </section>
        : examples.length === 0 && <p className="insp-empty">{t('inspector.noJudgments')}</p>}
      <Examples examples={examples} onExamples={onExamples} />
      {onLedger && <a className="judgments-ledger" href="/#/ledger" onClick={openLedger}>{t('rail.ledger')}</a>}
    </div> : <div id="insp-panel-changes" className="insp-body" role="tabpanel" aria-labelledby="insp-tab-changes">
      {edits.passages.length === 0 ? <p className="insp-empty">{t('inspector.noChanges')}</p>
        : <ol className="insp-changes">{edits.passages.map(p => <li key={p.id} className="insp-change-item">
          <p>{compactSegments(p.segments).map((s, i) => s.type === 'del' ? <del key={i}>{s.text}</del> : s.type === 'ins' ? <ins key={i}>{s.text}</ins> : <span key={i}>{s.text}</span>)}</p>
        </li>)}</ol>}
    </div>}
  </aside>;
}
