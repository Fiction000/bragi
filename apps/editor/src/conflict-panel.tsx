import { useEffect, useId, useRef, useState } from 'react';
import { t } from './i18n';
import { CloseIcon } from './close-icon';
import { mergeDraft, type ConflictResolution, type ConflictView } from './conflict-resolve.mjs';
import './conflict.css';

// The quiet notice above the text when the article's file changed outside Bragi. No accent bar: a plain bordered line.
export function ConflictBand({ deleted, onReview }: { deleted: boolean; onReview: () => void }) {
  return <aside className="conflict-band" role="status" data-testid="conflict-band">
    <div className="conflict-band-text"><strong>{t('conflict.band.title')}</strong><span>{t(deleted ? 'conflict.deleted' : 'conflict.band.note')}</span></div>
    {!deleted && <button type="button" className="btn-secondary" onClick={onReview}>{t('conflict.band.review')}</button>}
  </aside>;
}

// Outside version on the left, the common original between, the writer's on the right (design §2.4).
const SIDES = ['external', 'base', 'author'] as const;
const sideLabel = { base: 'conflict.base', external: 'conflict.external', author: 'conflict.author' } as const;

// The three versions block by block: the version changed outside, the common original and the writer's. Three columns on
// a wide screen, one stack per block on a narrow one. Resolving always names the outside version shown here.
export function ConflictPanel({ conflict, busy, notice, onResolve, onClose }: {
  conflict: ConflictView; busy: boolean; notice: string;
  onResolve: (resolution: ConflictResolution, mergedMarkdown?: string) => void; onClose: () => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const [manual, setManual] = useState<string | null>(null);
  const [returnTo] = useState(() => (document.activeElement instanceof HTMLElement && document.activeElement !== document.body ? document.activeElement : null));
  useEffect(() => {
    const d = ref.current;
    if (d && !d.open) d.showModal();
    return () => {
      if (d?.open) d.close();
      if (returnTo?.isConnected) returnTo.focus({ preventScroll: true });
    };
  }, [returnTo]);
  // A newer outside version (after a refused resolve) starts the hand merge again from it.
  useEffect(() => { setManual(null); }, [conflict.currentHash]);
  const close = () => { if (!busy) onClose(); };
  const conflicts = conflict.diff.blocks.filter(block => block.status === 'conflict').length;
  return <dialog ref={ref} className="conflict-dialog" aria-labelledby={titleId} aria-busy={busy || undefined} data-testid="conflict-panel" onCancel={e => { e.preventDefault(); close(); }} onClick={e => { if (e.target === ref.current) close(); }}>
    <div className="conflict-box">
      <header className="conflict-head">
        <div><h2 id={titleId}>{t('conflict.title')}</h2><p className="conflict-meta">{t('conflict.count', { n: conflicts })}</p></div>
        <button type="button" className="conflict-close" aria-label={t('action.close')} disabled={busy} onClick={close}><CloseIcon /></button>
      </header>
      <p className="conflict-kept">{t('conflict.kept')}</p>
      {notice && <p className="conflict-notice" role="alert">{notice}</p>}
      {manual === null ? <>
        <div className="conflict-grid" role="table" aria-label={t('conflict.title')}>
          <div className="conflict-row conflict-row-head" role="row">{SIDES.map(side => <span key={side} role="columnheader">{t(sideLabel[side])}</span>)}</div>
          {conflict.diff.blocks.map((block, index) => <div key={index} className={`conflict-row is-${block.status}`} role="row" data-status={block.status}>
            {SIDES.map(side => {
              const changed = block.status === 'conflict' ? side !== 'base' : (block.status === 'external_only' && side === 'external') || (block.status === 'author_only' && side === 'author');
              return <div key={side} role="cell" className={`conflict-cell${changed ? ' is-changed' : ''}`} data-side={side}>
                <span className="conflict-cell-label">{t(sideLabel[side])}</span>
                {block[side] ? <p>{block[side]}</p> : <p className="conflict-empty">—</p>}
              </div>;
            })}
            {block.status !== 'unchanged' && <span className="conflict-state">{t(`conflict.state.${block.status}`)}</span>}
          </div>)}
        </div>
        <div className="conflict-actions">
          <button type="button" className="btn-secondary" disabled={busy} onClick={() => onResolve('adopt_external')}>{t('conflict.adoptExternal')}</button>
          <button type="button" className="btn-secondary" disabled={busy} onClick={() => onResolve('keep_author')}>{t('conflict.keepAuthor')}</button>
          <button type="button" className="btn-quiet" disabled={busy} onClick={() => setManual(mergeDraft(conflict.diff.blocks))}>{t('conflict.manual')}</button>
        </div>
      </> : <div className="conflict-manual">
        <label htmlFor={`${titleId}-merge`}>{t('conflict.manualNote')}</label>
        <textarea id={`${titleId}-merge`} value={manual} disabled={busy} spellCheck={false} onChange={e => setManual(e.target.value)} />
        <div className="conflict-actions">
          <button type="button" className="btn-quiet" disabled={busy} onClick={() => setManual(null)}>{t('conflict.back')}</button>
          <button type="button" className="btn-ink" disabled={busy || !manual.trim()} onClick={() => onResolve('manual', manual)}>{t('conflict.manualApply')}</button>
        </div>
      </div>}
    </div>
  </dialog>;
}
