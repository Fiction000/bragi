// Whole-article raw Markdown (Source) editor: quiet monospace surface with IME-safe editing and front matter validation.
import { useEffect, useId, useLayoutEffect, useRef, type KeyboardEvent } from 'react';
import { t } from './i18n';
import type { SourceValidationError } from './source-mode.mjs';
import './source-view.css';

export type SourceViewProps = {
  value: string;
  readonly: boolean;
  error: SourceValidationError | null;
  schemaError: boolean;
  canRevert: boolean;
  onChange: (next: string, composing: boolean) => void;
  onCompositionChange: (composing: boolean, value: string) => void;
  onBack: () => void;
  onRevert: () => void;
  onSaveNow: () => void;
};

function errorText(error: SourceValidationError | null, schemaError: boolean): string | null {
  if (schemaError) return t('source.err.schema');
  if (!error) return null;
  if (error.code === 'unclosed_frontmatter') return t('source.err.unclosed_frontmatter');
  if (error.code === 'not_mapping') return t('source.err.not_mapping');
  return t('source.err.invalid_yaml', { line: error.line ?? 2 });
}

export default function SourceView({
  value,
  readonly,
  error,
  schemaError,
  canRevert,
  onChange,
  onCompositionChange,
  onBack,
  onRevert,
  onSaveNow,
}: SourceViewProps) {
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const composingRef = useRef(false);
  const message = errorText(error, schemaError);
  const errorId = useId();
  const hintId = useId();

  useEffect(() => {
    textareaRef.current?.focus({ preventScroll: true });
  }, []);

  // Size the textarea to its content so the page scrolls naturally like the prose editor.
  useLayoutEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.max(460, el.scrollHeight + 4)}px`;
  }, [value]);

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    // Never intercept keys while an IME composition is active (including Safari's keyCode 229 fallback).
    if (composingRef.current || e.nativeEvent.isComposing || e.keyCode === 229) return;
    if ((e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 's') {
      e.preventDefault();
      if (!readonly) onSaveNow();
    }
  };

  return <section className="source-view" data-testid="source-view" aria-label={t('source.heading')}>
    <div className="source-bar">
      <div className="source-meta">
        <span className="source-heading">{t('source.heading')}</span>
        <span id={hintId} className="source-hint">{readonly ? t('source.readonly') : t('source.hint')}</span>
      </div>
      <div className="source-actions">
        {!readonly && canRevert && <button type="button" className="btn-quiet source-revert" onClick={onRevert}>{t('source.revert')}</button>}
        <button type="button" className="btn-secondary source-back" onClick={onBack}>{t('source.back')}</button>
      </div>
    </div>
    {message && <p id={errorId} className="source-error" role="alert" data-testid="source-error">{message}</p>}
    <textarea
      ref={textareaRef}
      className="source-textarea"
      data-testid="source-textarea"
      aria-label={t('source.aria')}
      aria-invalid={Boolean(message) || undefined}
      aria-describedby={message ? `${errorId} ${hintId}` : hintId}
      value={value}
      readOnly={readonly}
      spellCheck={false}
      autoCapitalize="off"
      autoCorrect="off"
      onCompositionStart={() => {
        composingRef.current = true;
        onCompositionChange(true, textareaRef.current?.value ?? value);
      }}
      onCompositionEnd={e => {
        composingRef.current = false;
        onCompositionChange(false, e.currentTarget.value);
      }}
      onChange={e => onChange(e.target.value, composingRef.current || Boolean((e.nativeEvent as InputEvent).isComposing))}
      onKeyDown={onKeyDown}
    />
  </section>;
}
