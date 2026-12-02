// The ⋯ menu of the editor header (Figma D-5). Wide screens: version, other versions, search, review, suggestions, list.
// Phones also get 直し終えた here because the header has no room for the primary.
export type EditorMenuProps = {
  version: string;
  readonly: boolean;
  // After 直し終えた the text is gone, so the tools that act on it are off.
  finished?: boolean;
  pendingSuggestions: number | null;
  showList: boolean;
  finishBlocked: boolean;
  onSwitch: () => void;
  onSearch: () => void;
  onReview: () => void;
  onSuggestions: () => void;
  onList: () => void;
  onFinish: () => void;
};

const plainClick = (e: { button: number; metaKey: boolean; ctrlKey: boolean; shiftKey: boolean; altKey: boolean }) => e.button === 0 && !e.metaKey && !e.ctrlKey && !e.shiftKey && !e.altKey;

export default function EditorMenu(p: EditorMenuProps) {
  return <nav className="mobile-editor-menu" aria-label="編集メニュー">
    <div className="menu-version"><small>版</small><p>{p.version}</p></div>
    <button type="button" onClick={p.onSwitch}>別の版を開く<span className="menu-chevron" aria-hidden="true">›</span></button>
    <button type="button" disabled={p.readonly || p.finished} onClick={p.onSearch}>検索・置換<kbd aria-hidden="true">⌘⇧H</kbd></button>
    <button type="button" disabled={p.finished} onClick={p.onReview}>この範囲をレビュー</button>
    {p.pendingSuggestions !== null && <button type="button" disabled={p.finished} onClick={p.onSuggestions}>提案 {p.pendingSuggestions}件</button>}
    {p.showList && <a className="to-list" href="/" onClick={e => { if (!plainClick(e)) return; e.preventDefault(); p.onList(); }}>一覧へ</a>}
    <button type="button" className="menu-finish" disabled={p.finishBlocked} onClick={p.onFinish}>直し終えた</button>
  </nav>;
}
