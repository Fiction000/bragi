// "What you changed" on the completion screen: up to three edited passages as word/token-level diffs, the rest behind one disclosure.
// With golden examples on (`examples`), each passage can be kept as a Before -> After example in one click.
import { Fragment, useMemo, useState } from 'react';
import { t } from './i18n';
import { compactSegments, summarizeEdits, type DiffSegment, type EditPassage } from './finish-summary.mjs';
import { Fold } from './fold';
import { SaveAsExample, type FinishTarget } from './examples';

const SHOWN = 3;
const CJK_RE = /[\u3000-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uff00-\uffef]/;

const ChevronDown = () => <svg className="finish-diff-chev" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false"><path d="M4 6.25 8 10.25l4-4" /></svg>;

function renderSegment(s: DiffSegment, i: number) {
  if (s.type === 'same') return <span key={i}>{s.text}</span>;
  // Keep any single-side leading/trailing whitespace outside the colored highlight mark.
  const lead = s.text.match(/^\s+/)?.[0] ?? '';
  const trail = s.text.slice(lead.length).match(/\s+$/)?.[0] ?? '';
  const core = s.text.slice(lead.length, s.text.length - trail.length);
  if (!core) return <span key={i}>{s.text}</span>;
  const Tag = s.type;
  const cls = core.length < 10 ? 'diff-nb' : undefined;
  return <Fragment key={i}>{lead}<Tag className={cls}>{core}</Tag>{trail}</Fragment>;
}

function PassageItem({ p, examples }: { p: EditPassage; examples?: FinishTarget | null }) {
  const lang = CJK_RE.test(p.before) || CJK_RE.test(p.after) ? 'ja' : 'en';
  const segments = useMemo(() => compactSegments(p.segments), [p.segments]);
  return <li className="finish-diff-passage" data-testid="diff-passage">
    <p className="finish-diff-text" lang={lang}>{segments.map(renderSegment)}</p>
    {examples && <SaveAsExample before={p.before} after={p.after} target={examples} />}
  </li>;
}

export function FinishDiff({ before, after, examples }: { before: string; after: string; examples?: FinishTarget | null }) {
  const { total, passages } = useMemo(() => summarizeEdits(before, after), [before, after]);
  const [all, setAll] = useState(false);
  const headPassages = passages.slice(0, SHOWN);
  const restPassages = passages.slice(SHOWN);
  const remaining = restPassages.length;
  return <section className="finish-diff" aria-labelledby="finish-diff-title">
    <header className="finish-diff-head">
      <div className="finish-diff-head-row">
        <h2 id="finish-diff-title">{t('completion.diff.title')}</h2>
        {total > 0 && <span className="finish-diff-count">{total > SHOWN && !all ? t('completion.diff.shown', { shown: SHOWN, total }) : t('completion.diff.count', { n: total })}</span>}
        {total > 0 && <span className="finish-diff-legend"><del>{t('completion.diff.legendDel')}</del><ins>{t('completion.diff.legendIns')}</ins></span>}
      </div>
      {total > 0 && <p className="finish-diff-lead">{t('completion.diff.lead')}</p>}
    </header>
    {total === 0 ? <p className="finish-diff-empty">{t('completion.diff.empty')}</p>
      : <>
        <ol className="finish-diff-list">{headPassages.map(p => <PassageItem key={p.id} p={p} examples={examples} />)}</ol>
        {remaining > 0 && <>
          <Fold open={all} className="finish-diff-rest">
            <ol className="finish-diff-list finish-diff-list-rest">{restPassages.map(p => <PassageItem key={p.id} p={p} examples={examples} />)}</ol>
          </Fold>
          <button type="button" className="finish-diff-more" aria-expanded={all} onClick={() => setAll(!all)}>
            <span>{all ? t('completion.diff.fewer') : t('completion.diff.more', { n: remaining })}</span>
            <ChevronDown />
          </button>
        </>}
      </>}
  </section>;
}
