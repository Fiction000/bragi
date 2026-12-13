// Help and shortcuts: the one page of help, opened with ? anywhere outside text entry, from the sidebar's foot and from the
// editor's ⋯ menu. A native modal <dialog>: focus stays inside, Esc closes it, and focus goes back to where it was.
import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { t, type MessageKey } from './i18n';
import { CloseIcon } from './close-icon';
import { useMoreBelow } from './more-below';
import './help.css';

type Key = { keys: string[]; label: MessageKey };

const EDITOR_KEYS: Key[] = [
  { keys: ['⌘', 'S'], label: 'help.key.save' },
  { keys: ['⌘', 'K'], label: 'help.key.request' },
  { keys: ['⌘', '⇧', 'K'], label: 'help.key.ask' },
  { keys: ['⌘', 'O'], label: 'help.key.switch' },
  { keys: ['⌘', '⇧', 'O'], label: 'help.key.headings' },
  { keys: ['⌘', '⇧', 'H'], label: 'help.key.search' },
  { keys: ['⌘', '⇧', 'M'], label: 'help.key.source' },
  { keys: ['Tab', '⌘', 'Enter'], label: 'help.key.accept' },
  { keys: ['⌘', 'Z'], label: 'help.key.undo' },
  { keys: ['⌘', '⇧', 'Z'], label: 'help.key.redo' },
  { keys: ['Esc'], label: 'help.key.close' },
];
const LIST_KEYS: Key[] = [
  { keys: ['/'], label: 'help.key.find' },
  { keys: ['j', 'k'], label: 'help.key.move' },
  { keys: ['a'], label: 'help.key.adopt' },
  { keys: ['s'], label: 'help.key.skip' },
  { keys: ['?'], label: 'help.key.help' },
];
const STEPS: MessageKey[] = ['help.step.write', 'help.step.ask', 'help.step.finish', 'help.step.grow'];
const TERMS: [MessageKey, MessageKey][] = [['help.term.ledger', 'help.term.ledgerWhat'], ['help.term.queue', 'help.term.queueWhat'], ['help.term.examples', 'help.term.examplesWhat']];

// Tab and ⌘Enter are two ways to the same thing; every other row is one chord.
function Keys({ keys }: { keys: string[] }) {
  // ⌘ and Enter are one chord: they never part across a line.
  if (keys[0] === 'Tab') return <span className="help-keys"><kbd>Tab</kbd><span className="help-or">{t('help.or')}</span><span className="help-chord"><kbd>⌘</kbd><kbd>Enter</kbd></span></span>;
  if (keys.length === 2 && keys[0] === 'j') return <span className="help-keys"><kbd>j</kbd><kbd>k</kbd></span>;
  return <span className="help-keys">{keys.map(k => <kbd key={k}>{k}</kbd>)}</span>;
}

const KeyList = ({ items }: { items: Key[] }) => <dl className="help-key-list">{items.map(item => <div key={item.label}><dt><Keys keys={item.keys} /></dt><dd>{t(item.label)}</dd></div>)}</dl>;

export function HelpDialog({ onClose }: { onClose: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  // A short window or a phone: the sheet scrolls, and its foot fades while more lies below.
  const { ref: body, more, measure } = useMoreBelow<HTMLDivElement>([]);
  const [returnTo] = useState(() => (document.activeElement instanceof HTMLElement && document.activeElement !== document.body ? document.activeElement : null));
  useEffect(() => {
    const d = ref.current;
    if (d && !d.open) d.showModal();
    d?.querySelector<HTMLElement>('.help-close')?.focus();
    return () => { if (d?.open) d.close(); if (returnTo?.isConnected) returnTo.focus({ preventScroll: true }); };
  }, [returnTo]);
  return <dialog ref={ref} className="help-dialog" aria-labelledby={titleId} onCancel={e => { e.preventDefault(); onClose(); }} onClick={e => { if (e.target === ref.current) onClose(); }}>
    <div className="help-box">
      <header className="help-head">
        <h2 id={titleId}>{t('help.title')}</h2>
        <button type="button" className="help-close" aria-label={t('action.close')} onClick={onClose}><CloseIcon /></button>
      </header>
      <div className={`help-body${more ? ' has-more' : ''}`} ref={body} onScroll={measure}>
        <section className="help-section help-flow" aria-labelledby={`${titleId}-flow`}>
          <h3 id={`${titleId}-flow`}>{t('help.flow')}</h3>
          <ol>{STEPS.map(step => <li key={step}>{t(step)}</li>)}</ol>
          <dl className="help-terms">{TERMS.map(([term, what]) => <div key={term}><dt>{t(term)}</dt><dd>{t(what)}</dd></div>)}</dl>
        </section>
        <section className="help-section help-editor" aria-labelledby={`${titleId}-editor`}>
          <h3 id={`${titleId}-editor`}>{t('help.editorKeys')}</h3>
          <KeyList items={EDITOR_KEYS} />
        </section>
        <section className="help-section help-list" aria-labelledby={`${titleId}-list`}>
          <h3 id={`${titleId}-list`}>{t('help.listKeys')}</h3>
          <KeyList items={LIST_KEYS} />
        </section>
      </div>
    </div>
  </dialog>;
}

// ? opens help anywhere a key is not text: never in a field, the editor's text, Markdown source, or mid-conversion.
const isTextEntry = (target: EventTarget | null) => target instanceof HTMLElement && (target.isContentEditable || Boolean(target.closest('input, textarea, select, [contenteditable="true"], .ProseMirror')));

/** The help dialog's state and the global ? key. */
export function useHelp() {
  const [open, setOpen] = useState(false);
  const show = useCallback(() => setOpen(true), []);
  const close = useCallback(() => setOpen(false), []);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== '?' || e.defaultPrevented || e.isComposing || e.ctrlKey || e.metaKey || e.altKey || isTextEntry(e.target)) return;
      // Another dialog already holds the page.
      if (document.querySelector('dialog[open], [role="dialog"][aria-modal="true"]')) return;
      e.preventDefault();
      setOpen(true);
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, []);
  return { open, show, close, dialog: open ? <HelpDialog onClose={close} /> : null };
}

/** The quiet question-mark the sidebar foot and other frames use to open help. */
export const HelpIcon = () => <svg className="help-icon" viewBox="0 0 16 16" width="14" height="14" aria-hidden="true" focusable="false"><circle cx="8" cy="8" r="5.5" fill="none" stroke="currentColor" strokeWidth="1.25" /><path d="M6.5 6.4a1.65 1.65 0 1 1 2.4 1.45c-.55.28-.9.62-.9 1.15v.25" fill="none" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" strokeLinejoin="round" /><circle cx="8" cy="11.2" r=".7" fill="currentColor" /></svg>;
