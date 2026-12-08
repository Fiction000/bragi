import { t } from './i18n';

// The ⋯ menu of the editor header (Figma D-5). Wide screens: version, other versions, search, review, suggestions, list.
// Phones also get the finish button here because the header has no room for the primary.
export type EditorMenuProps = {
  version: string;
  readonly: boolean;
  // After finishing the text is gone, so the tools that act on it are off.
  finished?: boolean;
  sourceMode?: boolean;
  sourceDisabled?: boolean;
  pendingSuggestions: number | null;
  showList: boolean;
  finishBlocked: boolean;
  onSwitch: () => void;
  onToggleSource?: () => void;
  onHeadings: () => void;
  onSearch: () => void;
  onReview: () => void;
  // Ask about the whole article: it changes nothing, so it stays on for read-only and finished texts.
  onAsk?: () => void;
  onSuggestions: () => void;
  onRename?: () => void;
  onDuplicate?: () => void;
  draftActionBusy?: boolean;
  onList: () => void;
  onFinish: () => void;
};

const plainClick = (e: { button: number; metaKey: boolean; ctrlKey: boolean; shiftKey: boolean; altKey: boolean }) => e.button === 0 && !e.metaKey && !e.ctrlKey && !e.shiftKey && !e.altKey;

export default function EditorMenu(p: EditorMenuProps) {
  return <nav className="mobile-editor-menu" aria-label={t('menu.aria')}>
    <div className="menu-version"><small>{t('menu.version')}</small><p>{p.version}</p></div>
    <button type="button" onClick={p.onSwitch}>{t('menu.switch')}<span className="menu-chevron" aria-hidden="true">›</span></button>
    {p.onToggleSource && <button type="button" disabled={p.finished || p.sourceDisabled} onClick={p.onToggleSource}>{t(p.sourceMode ? 'source.back' : 'source.open')}<kbd aria-hidden="true">⌘⇧M</kbd></button>}
    <button type="button" disabled={p.finished || p.sourceMode} onClick={p.onHeadings}>{t('headings.title')}<kbd aria-hidden="true">⌘⇧O</kbd></button>
    <button type="button" disabled={p.readonly || p.finished || p.sourceMode} onClick={p.onSearch}>{t('search.title')}<kbd aria-hidden="true">⌘⇧H</kbd></button>
    <button type="button" disabled={p.finished || p.sourceMode} onClick={p.onReview}>{t('menu.review')}</button>
    {p.onAsk && <button type="button" disabled={p.sourceMode} onClick={p.onAsk}>{t('menu.askArticle')}</button>}
    {p.pendingSuggestions !== null && <button type="button" disabled={p.finished || p.sourceMode} onClick={p.onSuggestions}>{t('suggestion.count', { n: p.pendingSuggestions })}</button>}
    {p.onRename && <button type="button" disabled={p.draftActionBusy} onClick={p.onRename}>{t('draft.rename.action')}</button>}
    {p.onDuplicate && <button type="button" disabled={p.draftActionBusy} onClick={p.onDuplicate}>{t('draft.duplicate.action')}</button>}
    {p.showList && <a className="to-list" href="/" onClick={e => { if (!plainClick(e)) return; e.preventDefault(); p.onList(); }}>{t('nav.toList')}</a>}
    <button type="button" className="menu-finish" disabled={p.finishBlocked} onClick={p.onFinish}>{t('finish.button')}</button>
  </nav>;
}
