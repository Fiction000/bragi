import { useState } from 'react';
import { NodeViewContent, NodeViewWrapper, ReactNodeViewRenderer, type ReactNodeViewProps } from '@tiptap/react';
import CodeBlock from '@tiptap/extension-code-block';

const languages = ['text', 'javascript', 'typescript', 'python', 'bash', 'json', 'html', 'css', 'sql', 'yaml', 'markdown', 'rust', 'go'];

function LanguageCodeBlock({ node, updateAttributes }: ReactNodeViewProps) {
  const [editing, setEditing] = useState(false);
  const language = node.attrs.language ?? '';
  return <NodeViewWrapper className="language-code-block" as="pre">
    <button type="button" className="code-language" aria-label={`コード言語: ${language || '未指定'}`} onClick={() => setEditing(value => !value)}>{language || 'text'}</button>
    {editing && <span className="code-language-picker">
      <select aria-label="コード言語を選択" value={languages.includes(language) ? language : '__custom'} onChange={event => { if (event.target.value !== '__custom') { updateAttributes({ language: event.target.value || null }); setEditing(false); } }}>
        {languages.map(item => <option key={item} value={item}>{item}</option>)}
        <option value="__custom">その他…</option>
      </select>
      <input aria-label="コード言語を入力" value={language} onChange={event => updateAttributes({ language: event.target.value || null })} onKeyDown={event => { if (event.key === 'Enter' || event.key === 'Escape') setEditing(false); }} placeholder="言語" />
      <button type="button" onClick={() => setEditing(false)}>完了</button>
    </span>}
    <NodeViewContent<'code'> as="code" />
  </NodeViewWrapper>;
}

export const LanguageCodeBlockExtension = CodeBlock.extend({
  addNodeView() { return ReactNodeViewRenderer(LanguageCodeBlock); },
});
