import { useEffect, useState } from 'react';
import { compactSegments } from './finish-summary.mjs';
import { readableDiff, replaceReviewQuote } from './review-diff.mjs';
import { t, tOptional } from './i18n';
import { statementFor } from './judgment-rail.mjs';
import { ThreeStrings } from './brand-mark';
import { cardEditKey } from './card-edit.mjs';

export type StructuralKind = 'unsupported_connective_tissue' | 'epistemic_inflation' | 'argument_self_commentary' | 'performed_voice' | 'over_resolved_endings';
export type Finding = { finding_id: string; section_id: string; base_revision: string; anchor: { quote: string; occurrence: number }; category: 'auto' | 'decision'; structural_kind?: StructuralKind | null; rationale: string; proposal: string; decision_required: boolean; source_refs: string[] };
export const NUMBERS = ['①', '②', '③', '④', '⑤', '⑥', '⑦', '⑧', '⑨', '⑩'];
export const numberOf = (index: number) => NUMBERS[index] ?? `#${index + 1}`;

// A source ref that names a decision reads as one; links and paths are not decision titles.
export const effectiveDecision = (finding: Finding) => finding.source_refs.find(ref => ref.trim() && !/^(https?:|\/|\.|~|[a-z]:\\)/i.test(ref.trim()) && !/\.\w{1,5}(#|$)/.test(ref.trim())) ?? '';

const shortTitle = (finding: Finding) => { const text = finding.rationale.replace(/[\u3002.].*$/s, '').trim(); const chars = Array.from(text); return chars.length > 16 ? `${chars.slice(0, 16).join('')}…` : text; };

// The paragraph the quote sits in, as written, and the same paragraph once the proposal (or the writer's edit of it) replaces the quote.
const paragraphPair = (sectionContent: string, finding: Finding, proposal: string) => {
  const block = sectionContent.split(/\n{2,}/).find(item => item.includes(finding.anchor.quote)) ?? finding.anchor.quote;
  const index = block.indexOf(finding.anchor.quote);
  return { before: block, after: replaceReviewQuote(block, index, finding.anchor.quote.length, proposal) };
};

export function Diff({ before, after, compact }: { before: string; after: string; compact?: boolean }) {
  const all = readableDiff(before, after);
  const segments = compact ? compactSegments(all, 40) : all;
  return <>{segments.map((segment, index) => segment.type === 'del' ? <del key={index}>{segment.text}</del> : segment.type === 'ins' ? <ins key={index}>{segment.text}</ins> : <span key={index}>{segment.text}</span>)}</>;
}

const BookIcon = () => <svg className="review-icon" width="14" height="14" viewBox="0 0 16 16" aria-hidden="true"><path d="M3 2.5h7.5a2 2 0 0 1 2 2V13H5a2 2 0 0 1-2-2zM3 11a2 2 0 0 1 2-2h7.5" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinejoin="round" /></svg>;

// `ghost`: the card is folding away after it was decided or set aside. It keeps its look while it shrinks, but it is no longer
// a card to find, read out, or press.
export function ProposalCard({ nodeRef, finding, index, total, position, sectionContent, judgments, busy, notice, focused, ghost = false, linked = false, onLink, onAdopt, onSkip, onAsk, children }: { nodeRef: (node: HTMLElement | null) => void; finding: Finding; index: number; total: number; position: number; sectionContent: string; judgments?: { id: string; statement: string }[]; busy: boolean; notice: string; focused: boolean; ghost?: boolean; linked?: boolean; onLink?: (numbers: number[] | null) => void; onAdopt: (text?: string) => void; onSkip: (reason: string) => void; onAsk: () => void; children?: React.ReactNode }) {
  const [compare, setCompare] = useState(false);
  const [reason, setReason] = useState('');
  // The writer's own version of the proposal while its edit box is open; the diff follows it as they type.
  const [edit, setEdit] = useState<string | null>(null);
  const proposal = edit ?? finding.proposal;
  const pair = paragraphPair(sectionContent, finding, proposal);
  const canAdopt = !busy && !notice && (proposal === '' || Boolean(proposal.trim()));
  const adopt = () => { if (canAdopt) onAdopt(proposal === finding.proposal ? undefined : proposal); };
  const decision = effectiveDecision(finding);
  const structuralLabel = finding.structural_kind ? tOptional(`review.structural.${finding.structural_kind}`) : null;
  const id = `review-compare-${finding.finding_id}`;
  // A card folding away is no longer under the pointer, whatever the last mouse event said.
  useEffect(() => { if (ghost) onLink?.(null); }, [ghost, onLink]);
  const link = ghost ? {} : { onMouseEnter: () => onLink?.([index + 1]), onMouseLeave: () => onLink?.(null), onFocus: () => onLink?.([index + 1]), onBlur: () => onLink?.(null) };
  return <article className={ghost ? 'review-card-ghost' : `review-finding review-card${focused ? ' focused' : ''}${linked ? ' is-linked' : ''}`} data-finding-id={ghost ? undefined : finding.finding_id} aria-label={ghost ? undefined : t('review.cardAria', { n: position })} aria-hidden={ghost || undefined} inert={ghost} tabIndex={ghost ? undefined : -1} ref={ghost ? undefined : nodeRef} {...link}>
    <header className="review-card-head"><span className="review-card-number" aria-hidden="true">{numberOf(index)}</span><span className="review-card-category">{t(finding.category === 'decision' ? 'review.decision' : 'review.fix')}</span>{structuralLabel && <span className="review-card-structural" data-structural-kind={finding.structural_kind ?? undefined}>{structuralLabel}</span>}<span className="review-card-counter figures">{t('review.counter', { n: position, total })}</span></header>
    <p className="review-card-reason">{finding.rationale}</p>
    <div className="review-diff" data-compare={compare ? 'paragraph' : 'sentence'}><Diff before={compare ? pair.before : finding.anchor.quote} after={compare ? pair.after : proposal} compact={compare} />{proposal === '' && <small className="review-card-category"> {t('inline.deleteLabel')}</small>}</div>
    {edit !== null && <textarea className="review-edit-input" aria-label={t('review.editLabel')} autoFocus value={edit} maxLength={4000} disabled={busy} onChange={event => setEdit(event.target.value)} onKeyDown={event => { const action = cardEditKey(event.nativeEvent); if (!action) return; event.preventDefault(); if (action === 'close') setEdit(null); else adopt(); }} />}
    {decision && <p className="review-effective"><BookIcon /><span>{t('review.effective')}</span><strong>{statementFor(decision, judgments ?? []) || decision}</strong></p>}
    {notice && <p className="review-card-notice" role="alert">{notice}</p>}
    <div className="review-card-actions">
      <button type="button" className="review-btn review-btn-secondary" disabled={!canAdopt} onClick={adopt}>{t('action.accept')}</button>
      <button type="button" className="review-btn review-btn-quiet review-edit-toggle" aria-pressed={edit !== null} disabled={busy || Boolean(notice)} onClick={() => setEdit(current => current === null ? finding.proposal : null)}>{t(edit === null ? 'review.editBeforeAdopt' : 'review.editRevert')}</button>
      <button type="button" className="review-btn review-btn-quiet" disabled={busy} onClick={() => onSkip(reason)}>{t('review.skip')}</button>
      <span className="review-switch"><span id={id}>{t('review.compare')}</span><button type="button" role="switch" aria-checked={compare} aria-labelledby={id} className="review-switch-track" onClick={() => setCompare(value => !value)}><span className="review-switch-thumb" /></button></span>
    </div>
    <input className="review-reason-input" type="text" aria-label={t('review.reasonLabel')} placeholder={t('review.reasonLabel')} value={reason} maxLength={500} onChange={event => setReason(event.target.value)} onKeyDown={event => { if (event.key === 'Enter' && !event.nativeEvent.isComposing && !busy) { event.preventDefault(); onSkip(reason); } }} />
    <button type="button" className="review-btn review-btn-quiet review-ask" disabled={busy} onClick={onAsk}>{t('review.talk')}</button>
    {!ghost && children}
  </article>;
}

export function ProposalPill({ finding, index, onOpen }: { finding: Finding; index: number; onOpen: () => void }) {
  return <button type="button" className="review-pill" data-pill-finding-id={finding.finding_id} onClick={onOpen}><span className="review-pill-number" aria-hidden="true">{numberOf(index)}</span><span className="review-pill-title">{shortTitle(finding)}</span><span className="review-pill-open">{t('review.pillOpen')}</span></button>;
}

export function DonePill({ index, action }: { index: number; action: string }) {
  return <p className={`review-pill is-done is-${action}`} data-done-action={action} role="status"><span className="review-pill-number" aria-hidden="true">{numberOf(index)}</span><span className="review-pill-title">{t(action === 'applied' ? 'review.accepted' : action === 'proposed' ? 'review.proposed' : 'review.skipped')}</span></p>;
}

export function WaitingCard({ seconds, judgments, busy, onCancel }: { seconds: number; judgments: number; busy: boolean; onCancel: () => void }) {
  return <section className="review-waiting" data-testid="review-waiting" role="status" aria-live="polite">
    <header><ThreeStrings animated /><strong>{t('review.waitingTitle')}</strong><span className="review-elapsed figures" data-testid="review-elapsed">{t('review.seconds', { n: seconds })}</span></header>
    <div className="review-progress-track" aria-hidden="true"><span className="review-progress-bar" /></div>
    {judgments > 0 && <p className="review-waiting-note">{t('review.passedJudgments', { n: judgments })}</p>}
    <button type="button" className="review-btn review-btn-quiet" disabled={busy} onClick={onCancel}>{t('review.cancel')}</button>
  </section>;
}
