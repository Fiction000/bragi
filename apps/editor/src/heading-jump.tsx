import { useEffect, useId, useRef, useState, type KeyboardEvent } from 'react';
import type { Editor } from '@tiptap/core';
import type { SelectionBookmark } from '@tiptap/pm/state';
import { t } from './i18n';
import { useFocusTrap } from './focus-trap';
import { CloseIcon } from './close-icon';
import { useMoreBelow } from './more-below';

export type HeadingItem = {
  ordinal: number;
  level: 1 | 2 | 3 | 4 | 5 | 6;
  text: string;
  pos: number;
};

export type JumpOrigin = {
  scrollY: number;
  bookmark: SelectionBookmark;
  docChanged: boolean;
};

export function collectHeadings(doc: Editor['state']['doc']): HeadingItem[] {
  const items: HeadingItem[] = [];
  doc.descendants((node, pos) => {
    if (node.type.name !== 'heading') return true;
    const rawLevel = Number(node.attrs.level ?? 1);
    const level = Math.min(6, Math.max(1, rawLevel)) as HeadingItem['level'];
    items.push({ ordinal: items.length, level, text: node.textContent.trim(), pos });
    return false;
  });
  return items;
}

export function currentHeadingIndex(items: HeadingItem[], selectionFrom: number): number {
  let active = 0;
  for (let i = 0; i < items.length; i++) {
    if (items[i].pos <= selectionFrom) active = i;
    else break;
  }
  return active;
}

type HeadingJumpProps = {
  items: HeadingItem[];
  activeIndex: number;
  canReturn: boolean;
  onSelect: (item: HeadingItem) => void;
  onReturn: () => void;
  onCancel: () => void;
};

export default function HeadingJump({ items, activeIndex, canReturn, onSelect, onReturn, onCancel }: HeadingJumpProps) {
  const findRef = useRef<HTMLInputElement | null>(null);
  const boxRef = useRef<HTMLElement | null>(null);
  const listId = useId();
  useFocusTrap(boxRef);
  // Typing narrows the list; the highlight (where Enter goes) starts on the heading the caret is under.
  const [query, setQuery] = useState('');
  const needle = query.trim().toLowerCase();
  const shown = needle ? items.filter(item => (item.text || t('headings.untitled')).toLowerCase().includes(needle)) : items;
  const [highlight, setHighlight] = useState(() => Math.min(Math.max(0, activeIndex), Math.max(0, items.length - 1)));
  const at = Math.min(highlight, Math.max(0, shown.length - 1));
  // A long outline fades at its foot while more headings lie below.
  const { ref: listRef, more, measure } = useMoreBelow<HTMLOListElement>([shown.length, shown[0]?.ordinal, shown[shown.length - 1]?.ordinal]);

  // Focus starts on the heading the caret is under (a button, so the article's own caret is left where it was); the first
  // character typed moves to the filter and narrows the list.
  useEffect(() => {
    const first = listRef.current?.querySelectorAll<HTMLElement>('.heading-jump-item')[at];
    if (first) first.focus(); else boxRef.current?.querySelector<HTMLElement>('.heading-jump-close')?.focus();
  // Only on open; later highlights move with the arrow keys.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  useEffect(() => {
    listRef.current?.querySelectorAll<HTMLElement>('.heading-jump-item')[at]?.scrollIntoView({ block: 'nearest' });
  }, [at, shown.length]);
  const typeToFilter = (event: KeyboardEvent) => {
    const input = findRef.current;
    if (!input || event.target === input || event.metaKey || event.ctrlKey || event.altKey || event.nativeEvent.isComposing) return;
    // A printable key, or the first key of an IME conversion (Japanese starts there), so the conversion opens in the filter.
    if ((event.key.length === 1 && event.key !== ' ') || event.key === 'Process' || event.keyCode === 229) input.focus();
  };

  const move = (key: string) => {
    if (!shown.length) return;
    if (key === 'ArrowDown') setHighlight((at + 1) % shown.length);
    else if (key === 'ArrowUp') setHighlight((at + shown.length - 1) % shown.length);
    else if (key === 'Home') setHighlight(0);
    else if (key === 'End') setHighlight(shown.length - 1);
  };

  const moveFocus = (index: number, key: string) => {
    const buttons = listRef.current ? [...listRef.current.querySelectorAll<HTMLButtonElement>('.heading-jump-item')] : [];
    if (!buttons.length) return;
    let next = index;
    if (key === 'ArrowDown') next = (index + 1) % buttons.length;
    else if (key === 'ArrowUp') next = (index + buttons.length - 1) % buttons.length;
    else if (key === 'Home') next = 0;
    else if (key === 'End') next = buttons.length - 1;
    else return;
    buttons[next].focus();
    buttons[next].scrollIntoView({ block: 'nearest' });
  };

  return (
    <div
      className="switcher-backdrop heading-jump-backdrop"
      onMouseDown={event => {
        if (event.target === event.currentTarget) {
          event.preventDefault();
          onCancel();
        }
      }}
    >
      <section ref={boxRef} className="heading-jump" role="dialog" aria-modal="true" aria-label={t('headings.title')} onKeyDown={typeToFilter}>
        <header className="heading-jump-head">
          <h2>{t('headings.title')}</h2>
          <div className="heading-jump-actions">
            {canReturn && (
              <button type="button" className="heading-jump-back" onClick={onReturn}>
                {t('headings.back')}
              </button>
            )}
            <button type="button" className="heading-jump-close" onClick={onCancel} aria-label={t('action.close')}>
              <CloseIcon />
            </button>
          </div>
        </header>
        {items.length > 0 && <div className="heading-jump-find">
          <input
            ref={findRef}
            type="search"
            role="combobox"
            aria-expanded={shown.length > 0}
            aria-autocomplete="list"
            aria-controls={shown.length > 0 ? listId : undefined}
            aria-activedescendant={shown.length ? `${listId}-${at}` : undefined}
            aria-label={t('headings.find')}
            placeholder={t('headings.find')}
            value={query}
            autoComplete="off"
            spellCheck={false}
            onChange={event => { setQuery(event.target.value); setHighlight(0); }}
            onKeyDown={event => {
              if (event.nativeEvent.isComposing) return;
              if (event.key === 'ArrowDown' || event.key === 'ArrowUp' || ((event.key === 'Home' || event.key === 'End') && !query)) { event.preventDefault(); move(event.key); return; }
              if (event.key === 'Enter' && shown[at]) { event.preventDefault(); onSelect(shown[at]); }
            }}
          />
          {query && <button type="button" className="heading-jump-clear" aria-label={t('ledger.find.clearText')} onClick={() => { setQuery(''); setHighlight(0); findRef.current?.focus(); }}><CloseIcon /></button>}
        </div>}
        {items.length === 0 ? (
          <p className="heading-jump-empty">{t('headings.empty')}</p>
        ) : shown.length === 0 ? (
          <p className="heading-jump-empty" role="status">{t('headings.none')}</p>
        ) : (
          <ol className={`heading-jump-list${more ? ' has-more' : ''}`} ref={listRef} onScroll={measure} id={listId} role="listbox" aria-label={t('headings.list')}>
            {shown.map((item, index) => (
              <li key={`${item.ordinal}-${item.pos}`} role="none">
                <button
                  type="button"
                  role="option"
                  aria-selected={index === at}
                  id={`${listId}-${index}`}
                  className="heading-jump-item"
                  data-level={item.level}
                  data-highlighted={index === at || undefined}
                  aria-current={item.ordinal === activeIndex ? 'location' : undefined}
                  tabIndex={-1}
                  onKeyDown={event => {
                    if (event.key === 'ArrowDown' || event.key === 'ArrowUp' || event.key === 'Home' || event.key === 'End') {
                      event.preventDefault();
                      moveFocus(index, event.key);
                    }
                  }}
                  onMouseEnter={() => setHighlight(index)}
                  onFocus={() => setHighlight(index)}
                  onClick={() => onSelect(item)}
                >
                  <span className="heading-jump-text">{item.text || t('headings.untitled')}</span>
                </button>
              </li>
            ))}
          </ol>
        )}
      </section>
    </div>
  );
}
