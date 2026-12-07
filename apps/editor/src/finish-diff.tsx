// "What you changed" on the completion screen: up to three edited passages as character-level diffs, the rest behind one toggle.
// With golden examples on (`examples`), each passage can be kept as a Before → After example in one click.
import { useMemo, useState } from 'react';
import { t } from './i18n';
import { compactSegments, summarizeEdits } from './finish-summary.mjs';
import { SaveAsExample, type FinishTarget } from './examples';

const SHOWN = 3;

export function FinishDiff({ before, after, examples }: { before: string; after: string; examples?: FinishTarget | null }) {
  const { total, passages } = useMemo(() => summarizeEdits(before, after), [before, after]);
  const [all, setAll] = useState(false);
  const visible = all ? passages : passages.slice(0, SHOWN);
  return <section className="finish-diff" aria-labelledby="finish-diff-title">
    <header className="finish-diff-head">
      <h2 id="finish-diff-title">{t('completion.diff.title')}</h2>
      {total > 0 && <span className="finish-diff-count">{t('completion.diff.count', { n: total })}</span>}
      {total > SHOWN && <button type="button" className="finish-diff-toggle" aria-expanded={all} onClick={() => setAll(!all)}>{all ? t('completion.diff.fewer') : t('completion.diff.all', { n: total })}</button>}
    </header>
    {total === 0 ? <p className="finish-diff-empty">{t('completion.diff.empty')}</p>
      : <ol className="finish-diff-list">{visible.map(p => <li key={p.id} className="finish-diff-passage" data-testid="diff-passage">
        <p>{compactSegments(p.segments).map((s, i) => s.type === 'del' ? <del key={i}>{s.text}</del> : s.type === 'ins' ? <ins key={i}>{s.text}</ins> : <span key={i}>{s.text}</span>)}</p>
        {examples && <SaveAsExample before={p.before} after={p.after} target={examples} />}
      </li>)}</ol>}
    {total > 0 && <p className="finish-diff-legend"><del>{t('completion.diff.legendDel')}</del><ins>{t('completion.diff.legendIns')}</ins></p>}
  </section>;
}
