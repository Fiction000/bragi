import { Fragment, useEffect, useRef, type KeyboardEvent, type ReactNode } from 'react';
import { t } from './i18n';

// The ⋯ menu of the editor header (Figma D-5): the version on top, then three short groups (the document, finding your way
// in it, the agent). Finish is never here: the masthead's primary is its one place on every width.
export type EditorMenuProps = {
  version: string;
  // One version only: there is no other to open, so the row is shown but off.
  switchable?: boolean;
  readonly: boolean;
  // After finishing the text is gone, so the tools that act on it are off.
  finished?: boolean;
  sourceMode?: boolean;
  sourceDisabled?: boolean;
  pendingSuggestions: number | null;
  showList: boolean;
  onSwitch: () => void;
  onToggleSource?: () => void;
  onHeadings: () => void;
  onSearch: () => void;
  onReview: () => void;
  reviewUnconfigured?: boolean;
  // Ask about the whole article: it changes nothing, so it stays on for read-only and finished texts.
  onAsk?: () => void;
  onSuggestions: () => void;
  // Ask an agent elsewhere (Orca, through a webhook) to review the saved text: off after finishing and while one is asked.
  onRequestReview?: () => void;
  requestReviewBusy?: boolean;
  onRename?: () => void;
  onDuplicate?: () => void;
  onArchive?: () => void;
  draftActionBusy?: boolean;
  onList: () => void;
  onHelp?: () => void;
  // Escape, or a press outside the menu and its trigger: `refocus` sends focus back to the trigger.
  onDismiss: (refocus: boolean) => void;
};

// `note`: why an item is off, said where its shortcut would be (an off item names no shortcut).
type Entry = { key: string; label: string; kbd?: string; note?: string; disabled?: boolean; onSelect: () => void; href?: string };

const plainClick = (e: { button: number; metaKey: boolean; ctrlKey: boolean; shiftKey: boolean; altKey: boolean }) => e.button === 0 && !e.metaKey && !e.ctrlKey && !e.shiftKey && !e.altKey;
const ITEM = '[role="menuitem"]:not(:disabled)';

export default function EditorMenu(p: EditorMenuProps) {
  const box = useRef<HTMLDivElement>(null);
  const dismiss = useRef(p.onDismiss); dismiss.current = p.onDismiss;
  useEffect(() => {
    box.current?.querySelector<HTMLElement>(ITEM)?.focus();
    const away = (event: PointerEvent) => {
      const node = event.target as Element | null;
      if (!node || box.current?.contains(node) || node.closest?.('.mobile-menu-trigger')) return;
      dismiss.current(false);
    };
    document.addEventListener('pointerdown', away);
    return () => document.removeEventListener('pointerdown', away);
  }, []);
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === 'Escape') { e.preventDefault(); p.onDismiss(true); return; }
    if (e.key === 'Tab') { p.onDismiss(false); return; }
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(e.key)) return;
    const items = [...(box.current?.querySelectorAll<HTMLElement>(ITEM) ?? [])];
    if (!items.length) return;
    e.preventDefault();
    const at = items.indexOf(document.activeElement as HTMLElement);
    const next = e.key === 'Home' ? 0 : e.key === 'End' ? items.length - 1 : (at + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length;
    items[e.key === 'ArrowUp' && at < 0 ? items.length - 1 : next].focus();
  };
  const groups: { key: string; label: string; entries: Entry[] }[] = [
    { key: 'document', label: t('menu.group.document'), entries: [
      p.switchable === false
        ? { key: 'switch', label: t('menu.switch'), note: t('menu.switchOnlyOne'), disabled: true, onSelect: p.onSwitch }
        : { key: 'switch', label: t('menu.switch'), kbd: '⌘O', onSelect: p.onSwitch },
      ...(p.onRename ? [{ key: 'rename', label: t('draft.rename.action'), disabled: p.draftActionBusy, onSelect: p.onRename }] : []),
      ...(p.onDuplicate ? [{ key: 'duplicate', label: t('draft.duplicate.action'), disabled: p.draftActionBusy, onSelect: p.onDuplicate }] : []),
      ...(p.onArchive ? [{ key: 'archive', label: t('dash.archive'), disabled: p.draftActionBusy, onSelect: p.onArchive }] : []),
      ...(p.showList ? [{ key: 'list', label: t('nav.toList'), href: '/', onSelect: p.onList }] : []),
    ] },
    { key: 'view', label: t('menu.group.view'), entries: [
      { key: 'headings', label: t('headings.title'), kbd: '⌘⇧O', disabled: p.finished || p.sourceMode, onSelect: p.onHeadings },
      { key: 'search', label: t('search.title'), kbd: '⌘⇧H', disabled: p.readonly || p.finished || p.sourceMode, onSelect: p.onSearch },
      ...(p.onToggleSource ? [{ key: 'source', label: t(p.sourceMode ? 'source.back' : 'source.open'), kbd: '⌘⇧M', disabled: p.finished || p.sourceDisabled, onSelect: p.onToggleSource }] : []),
    ] },
    { key: 'agent', label: t('menu.group.agent'), entries: [
      p.reviewUnconfigured && !p.finished && !p.sourceMode
        ? { key: 'review', label: t('menu.review'), note: t('menu.agentUnconfigured'), disabled: true, onSelect: p.onReview }
        : { key: 'review', label: t('menu.review'), disabled: p.finished || p.sourceMode, onSelect: p.onReview },
      ...(p.onRequestReview ? [{ key: 'request-review', label: t('review.request.menu'), disabled: p.finished || p.readonly || p.sourceMode || p.requestReviewBusy, onSelect: p.onRequestReview }] : []),
      ...(p.onAsk ? [{ key: 'ask', label: t('menu.askArticle'), kbd: '⌘⇧K', disabled: p.sourceMode, onSelect: p.onAsk }] : []),
      ...(p.pendingSuggestions !== null ? [{ key: 'suggestions', label: t('suggestion.count', { n: p.pendingSuggestions }), disabled: p.finished || p.sourceMode, onSelect: p.onSuggestions }] : []),
    ] },
  ];
  const item = (entry: Entry): ReactNode => {
    const body = <><span className="menu-label">{entry.label}</span>{entry.kbd && <kbd aria-hidden="true">{entry.kbd}</kbd>}{entry.note && <span className="menu-note">{entry.note}</span>}</>;
    if (entry.href) return <a key={entry.key} role="menuitem" tabIndex={-1} className="to-list" href={entry.href} onClick={e => { if (!plainClick(e)) return; e.preventDefault(); entry.onSelect(); }} onKeyDown={e => { if (e.key === ' ') { e.preventDefault(); entry.onSelect(); } }}>{body}</a>;
    return <button key={entry.key} type="button" role="menuitem" tabIndex={-1} data-testid={entry.key === 'source' ? 'source-toggle-menu' : entry.key === 'archive' ? 'editor-menu-archive' : undefined} disabled={entry.disabled} aria-keyshortcuts={entry.kbd ? entry.kbd.replace('⌘', 'Meta+').replace('⇧', 'Shift+') : undefined} onClick={entry.onSelect}>{body}</button>;
  };
  return <div className="mobile-editor-menu" ref={box} onKeyDown={onKeyDown}>
    <div className="menu-version"><small>{t('menu.version')}</small><p>{p.version}</p></div>
    <div role="menu" aria-label={t('menu.aria')} aria-orientation="vertical">
      {groups.filter(group => group.entries.length).map((group, index) => <Fragment key={group.key}>
        {index > 0 && <div role="separator" className="menu-separator" />}
        <div role="group" aria-label={group.label} className="menu-group">{group.entries.map(item)}</div>
      </Fragment>)}
      {/* Help belongs to no group: it is about the whole app, so it sits alone at the foot. */}
      {p.onHelp && <><div role="separator" className="menu-separator" />{item({ key: 'help', label: t('help.open'), kbd: '?', onSelect: p.onHelp })}</>}
    </div>
  </div>;
}
