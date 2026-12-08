import { useState } from 'react';
import { NodeViewContent, NodeViewWrapper, ReactNodeViewRenderer, type ReactNodeViewProps } from '@tiptap/react';
import CodeBlock from '@tiptap/extension-code-block';
import { canMutateAt } from './mutation-guard.mjs';
import { isImeComposing } from './ime.mjs';
import { t } from './i18n';

const languages = ['text', 'javascript', 'typescript', 'python', 'bash', 'json', 'html', 'css', 'sql', 'yaml', 'markdown', 'rust', 'go'];

function LanguageCodeBlock({ node, updateAttributes, editor, getPos }: ReactNodeViewProps) {
  const [editing, setEditing] = useState(false);
  const language = node.attrs.language ?? '';
  const position = typeof getPos === 'function' ? getPos() : undefined;
  const from = typeof position === 'number' ? position : -1;
  const to = from >= 0 ? from + node.nodeSize : -1;
  const canChangeLanguage = canMutateAt(editor, from, to);
  const setLanguage = (value: string) => {
    if (value !== '__custom' && canMutateAt(editor, from, to)) updateAttributes({ language: value || null });
  };
  return <NodeViewWrapper className="language-code-block" as="pre">
    <button type="button" className="code-language" aria-label={t('code.langLabel', { lang: language || t('code.langUnset') })} onClick={() => setEditing(value => !value)}>{language || 'text'}</button>
    {editing && <span className="code-language-picker">
      <select aria-label={t('code.langSelect')} disabled={!canChangeLanguage} value={languages.includes(language) ? language : '__custom'} onChange={event => { if (event.target.value !== '__custom') { setLanguage(event.target.value); setEditing(false); } }}>
        {languages.map(item => <option key={item} value={item}>{item}</option>)}
        <option value="__custom">{t('code.other')}</option>
      </select>
      <input aria-label={t('code.langInput')} disabled={!canChangeLanguage} value={language} onChange={event => setLanguage(event.target.value)} onKeyDown={event => { if (isImeComposing(event)) return; if (event.key === 'Enter' || event.key === 'Escape') setEditing(false); }} placeholder={t('code.langPlaceholder')} />
      <button type="button" disabled={!canChangeLanguage} onClick={() => setEditing(false)}>{t('code.done')}</button>
    </span>}
    <NodeViewContent<'code'> as="code" />
  </NodeViewWrapper>;
}

export const LanguageCodeBlockExtension = CodeBlock.extend({
  // Attributes such as the changed-block mark reach the block's outer element.
  addNodeView() { return ReactNodeViewRenderer(LanguageCodeBlock, { attrs: ({ HTMLAttributes }) => HTMLAttributes }); },
});
