import { useEffect, useRef } from 'react';
import type { Editor } from '@tiptap/core';
import type { SelectionBookmark } from '@tiptap/pm/state';
import { t } from './i18n';
import { useFocusTrap } from './focus-trap';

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
  const listRef = useRef<HTMLOListElement | null>(null);
  const closeRef = useRef<HTMLButtonElement | null>(null);
  const boxRef = useRef<HTMLElement | null>(null);
  useFocusTrap(boxRef);

  useEffect(() => {
    const buttons = listRef.current?.querySelectorAll<HTMLButtonElement>('.heading-jump-item');
    if (buttons && buttons.length > 0) {
      const target = buttons[Math.min(Math.max(0, activeIndex), buttons.length - 1)];
      target.focus();
      target.scrollIntoView({ block: 'nearest' });
    } else {
      closeRef.current?.focus();
    }
  }, [activeIndex, items.length]);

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
      <section ref={boxRef} className="heading-jump" role="dialog" aria-modal="true" aria-label={t('headings.title')}>
        <header className="heading-jump-head">
          <h2>{t('headings.title')}</h2>
          <div className="heading-jump-actions">
            {canReturn && (
              <button type="button" className="heading-jump-back" onClick={onReturn}>
                {t('headings.back')}
              </button>
            )}
            <button type="button" ref={closeRef} className="heading-jump-close" onClick={onCancel} aria-label={t('action.close')}>
              {t('action.close')}
            </button>
          </div>
        </header>
        {items.length === 0 ? (
          <p className="heading-jump-empty">{t('headings.empty')}</p>
        ) : (
          <ol className="heading-jump-list" ref={listRef} aria-label={t('headings.list')}>
            {items.map((item, index) => (
              <li key={`${item.ordinal}-${item.pos}`}>
                <button
                  type="button"
                  className="heading-jump-item"
                  data-level={item.level}
                  aria-current={index === activeIndex ? 'location' : undefined}
                  onKeyDown={event => {
                    if (event.key === 'ArrowDown' || event.key === 'ArrowUp' || event.key === 'Home' || event.key === 'End') {
                      event.preventDefault();
                      moveFocus(index, event.key);
                    }
                  }}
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
