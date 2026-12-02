export type Tab = 'drafts' | 'ledger' | 'proposals';
export type Counts = Partial<Record<Tab, number>>;

const TABS: { id: Tab; label: string; hash: string }[] = [
  { id: 'drafts', label: '下書き', hash: '#/' },
  { id: 'ledger', label: '判断台帳', hash: '#/ledger' },
  { id: 'proposals', label: '判断の候補', hash: '#/proposals' },
];

export const tabOf = (hash: string): Tab => (hash === '#/ledger' ? 'ledger' : hash === '#/proposals' ? 'proposals' : 'drafts');

// One frame for the list, the ledger and the proposals. Wide screens put the tabs on top, phones at the bottom.
// `go` lets the editor route ask before leaving unsaved changes; plain hash links do the rest.
export default function Shell({ current, counts, ledger, inEditor, go }: { current: Tab | null; counts: Counts; ledger: boolean; inEditor: boolean; go: (hash: string) => void }) {
  const tabs = ledger ? TABS : TABS.slice(0, 1);
  return <nav className={`shell-tabs${inEditor ? ' in-editor' : ''}`} aria-label="Bragi">
    <span className="shell-brand">Bragi</span>
    {tabs.map(t => <a key={t.id} href={`/${t.hash}`} aria-current={current === t.id ? 'page' : undefined} onClick={e => { if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return; e.preventDefault(); go(t.hash); }}>
      {t.label}{counts[t.id] !== undefined && <span className="shell-count">{counts[t.id]}</span>}
    </a>)}
  </nav>;
}
