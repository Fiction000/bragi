import {
  useCallback,
  useLayoutEffect,
  useRef,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from 'react';
import {
  findPlaceholderSample,
  scanPlaceholders,
  type CopyPlaceholder,
  type CopyValidationResult,
} from './copy-client';

export interface DraftEdit {
  entry_id: string;
  locale: string;
  form: string;
  before: string | null;
  after: string;
  check: CopyValidationResult;
  saving?: boolean;
  saveError?: boolean;
}

function serializeEditableNode(root: HTMLElement): string {
  let out = '';
  const walk = (node: Node) => {
    if (node.nodeType === Node.TEXT_NODE) {
      out += node.textContent ?? '';
      return;
    }
    if (node.nodeType === Node.ELEMENT_NODE) {
      const el = node as HTMLElement;
      const phToken = el.dataset.phToken;
      if (phToken !== undefined) {
        out += phToken;
        return;
      }
      if (el.tagName === 'BR') {
        out += '\n';
        return;
      }
      for (const child of el.childNodes) walk(child);
    }
  };
  for (const child of root.childNodes) walk(child);
  return out;
}

function populateEditableDom(el: HTMLElement, value: string, placeholders: readonly CopyPlaceholder[]) {
  const { spans } = scanPlaceholders(value);
  const frag = document.createDocumentFragment();
  let cursor = 0;
  for (const span of spans) {
    if (span.start > cursor) {
      frag.appendChild(document.createTextNode(value.slice(cursor, span.start)));
    }
    const tokenEl = document.createElement('span');
    tokenEl.className = 'cp-ph';
    tokenEl.contentEditable = 'false';
    tokenEl.dataset.phToken = span.placeholder.token;
    const sample = findPlaceholderSample(span.placeholder, placeholders);
    tokenEl.textContent = sample ?? span.placeholder.token;
    frag.appendChild(tokenEl);
    cursor = span.end;
  }
  if (cursor < value.length) {
    frag.appendChild(document.createTextNode(value.slice(cursor)));
  }
  el.replaceChildren(frag);
}

export function renderStaticWithPlaceholders(value: string, placeholders: readonly CopyPlaceholder[]) {
  const { spans } = scanPlaceholders(value);
  if (!spans.length) return value;
  const parts: ReactNode[] = [];
  let cursor = 0;
  spans.forEach((span, idx) => {
    if (span.start > cursor) parts.push(value.slice(cursor, span.start));
    const sample = findPlaceholderSample(span.placeholder, placeholders);
    parts.push(<span key={idx} className="cp-ph">{sample ?? span.placeholder.token}</span>);
    cursor = span.end;
  });
  if (cursor < value.length) parts.push(value.slice(cursor));
  return parts;
}

export function EditableCopyLine({
  value,
  placeholders,
  className,
  ariaLabel,
  readOnly,
  allowMultiline,
  focusRef,
  onFocus,
  onBlur,
  onChange,
  onCommit,
  onCancel,
  onKeyDownExtra,
}: {
  value: string;
  placeholders: readonly CopyPlaceholder[];
  className: string;
  ariaLabel: string;
  readOnly: boolean;
  allowMultiline: boolean;
  focusRef?: (el: HTMLSpanElement | null) => void;
  onFocus: () => void;
  onBlur: () => void;
  onChange: (next: string) => void;
  onCommit: () => void;
  onCancel?: (restoreValue: string) => void;
  onKeyDownExtra?: (e: ReactKeyboardEvent<HTMLSpanElement>) => void;
}) {
  const elRef = useRef<HTMLSpanElement | null>(null);
  const composingRef = useRef(false);
  const initialValueRef = useRef(value);
  const escapedRef = useRef(false);

  const setRef = useCallback((node: HTMLSpanElement | null) => {
    elRef.current = node;
    focusRef?.(node);
  }, [focusRef]);

  useLayoutEffect(() => {
    const el = elRef.current;
    if (!el || composingRef.current) return;
    if (serializeEditableNode(el) !== value) {
      populateEditableDom(el, value, placeholders);
    }
  }, [value, placeholders]);

  const emitChange = () => {
    const el = elRef.current;
    if (!el) return;
    onChange(serializeEditableNode(el));
  };

  return (
    <span
      ref={setRef}
      className={className}
      role="textbox"
      aria-label={ariaLabel}
      aria-readonly={readOnly || undefined}
      data-readonly={readOnly ? 'true' : undefined}
      contentEditable={!readOnly}
      suppressContentEditableWarning
      spellCheck={false}
      tabIndex={0}
      onFocus={() => {
        initialValueRef.current = value;
        escapedRef.current = false;
        onFocus();
      }}
      onBlur={() => {
        if (escapedRef.current) {
          escapedRef.current = false;
          composingRef.current = false;
          return;
        }
        if (composingRef.current) {
          composingRef.current = false;
          emitChange();
        }
        onBlur();
      }}
      onCompositionStart={() => { composingRef.current = true; }}
      onCompositionEnd={() => {
        composingRef.current = false;
        emitChange();
      }}
      onInput={() => {
        if (composingRef.current) return;
        emitChange();
      }}
      onPaste={e => {
        if (readOnly) { e.preventDefault(); return; }
        e.preventDefault();
        const raw = e.clipboardData.getData('text/plain');
        const cleaned = allowMultiline ? raw : raw.replace(/\r?\n/g, ' ');
        const sel = window.getSelection();
        if (sel && sel.rangeCount > 0) {
          const range = sel.getRangeAt(0);
          range.deleteContents();
          const textNode = document.createTextNode(cleaned);
          range.insertNode(textNode);
          range.setStartAfter(textNode);
          range.collapse(true);
          sel.removeAllRanges();
          sel.addRange(range);
        }
        emitChange();
      }}
      onKeyDown={e => {
        if (e.nativeEvent.isComposing || composingRef.current) return;
        onKeyDownExtra?.(e);
        if (e.defaultPrevented) return;
        if (e.key === 'Enter' && (!allowMultiline || !e.shiftKey)) {
          e.preventDefault();
          onCommit();
          elRef.current?.blur();
        } else if (e.key === 'Escape') {
          e.preventDefault();
          escapedRef.current = true;
          const restore = initialValueRef.current;
          if (elRef.current) {
            populateEditableDom(elRef.current, restore, placeholders);
          }
          onCancel?.(restore);
          elRef.current?.blur();
        }
      }}
    />
  );
}
