import { t, type MessageKey } from './i18n';

export type Tab = 'drafts' | 'ledger' | 'proposals' | 'connect';
export type Counts = Partial<Record<Tab, number>>;

const TABS: { id: Tab; label: MessageKey; hash: string }[] = [
  { id: 'drafts', label: 'shell.tab.drafts', hash: '#/' },
  { id: 'ledger', label: 'shell.tab.ledger', hash: '#/ledger' },
  { id: 'proposals', label: 'shell.tab.proposals', hash: '#/proposals' },
];

export const tabOf = (hash: string): Tab => (hash === '#/ledger' ? 'ledger' : hash === '#/proposals' ? 'proposals' : hash === '#/connect' ? 'connect' : 'drafts');
// Not one of the writing pages: it sits apart at the end, and only the desktop app offers it.
const CONNECT: (typeof TABS)[number] = { id: 'connect', label: 'shell.tab.connect', hash: '#/connect' };

// One frame for the list, the ledger and the proposals. Wide screens put the tabs on top, phones at the bottom.
// `go` lets the editor route ask before leaving unsaved changes; plain hash links do the rest.
export default function Shell({ current, counts, ledger, connect, inEditor, go }: { current: Tab | null; counts: Counts; ledger: boolean; connect: boolean; inEditor: boolean; go: (hash: string) => void }) {
  const tabs = [...(ledger ? TABS : TABS.slice(0, 1)), ...(connect ? [CONNECT] : [])];
  return <nav className={`shell-tabs${inEditor ? ' in-editor' : ''}`} aria-label="Bragi">
    <span className="shell-brand">Bragi</span>
    {tabs.map(tab => <a key={tab.id} className={tab.id === 'connect' ? 'shell-aside' : undefined} href={`/${tab.hash}`} aria-current={current === tab.id ? 'page' : undefined} onClick={e => { if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return; e.preventDefault(); go(tab.hash); }}>
      {t(tab.label)}{counts[tab.id] !== undefined && <span className="shell-count">{counts[tab.id]}</span>}
    </a>)}
  </nav>;
}
