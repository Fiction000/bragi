import { t, type MessageKey } from './i18n';

export type Tab = 'drafts' | 'ledger' | 'proposals' | 'connect' | 'settings';
export type Counts = Partial<Record<Tab, number>>;

const TABS: { id: Tab; label: MessageKey; hash: string }[] = [
  { id: 'drafts', label: 'shell.tab.drafts', hash: '#/' },
  { id: 'ledger', label: 'shell.tab.ledger', hash: '#/ledger' },
  { id: 'proposals', label: 'shell.tab.proposals', hash: '#/proposals' },
];

export const tabOf = (hash: string): Tab => (hash === '#/ledger' ? 'ledger' : hash === '#/proposals' ? 'proposals' : hash === '#/connect' ? 'connect' : hash === '#/settings' ? 'settings' : 'drafts');
// Not one of the writing pages: it sits apart at the end, and only the desktop app offers it.
const CONNECT: (typeof TABS)[number] = { id: 'connect', label: 'shell.tab.connect', hash: '#/connect' };

const SETTINGS = { id: 'settings', label: 'shell.tab.settings', hash: '#/settings' } as const;
const Gear = () => <svg className="shell-gear" viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><path fill="none" stroke="currentColor" strokeWidth="1.2" strokeLinejoin="round" d="M6.7 1.5h2.6l.4 1.7 1.2.7 1.7-.5 1.3 2.2-1.3 1.2v1.4l1.3 1.2-1.3 2.2-1.7-.5-1.2.7-.4 1.7H6.7l-.4-1.7-1.2-.7-1.7.5-1.3-2.2 1.3-1.2V6.8L2.1 5.6l1.3-2.2 1.7.5 1.2-.7z" /><circle cx="8" cy="8" r="2" fill="none" stroke="currentColor" strokeWidth="1.2" /></svg>;

// One frame for the list, the ledger and the proposals. Wide screens put the tabs on top, phones at the bottom.
// `go` lets the editor route ask before leaving unsaved changes; plain hash links do the rest.
export default function Shell({ current, counts, ledger, connect, inEditor, go }: { current: Tab | null; counts: Counts; ledger: boolean; connect: boolean; inEditor: boolean; go: (hash: string) => void }) {
  const tabs = [...(ledger ? TABS : TABS.slice(0, 1)), ...(connect ? [CONNECT] : []), SETTINGS];
  return <nav className={`shell-tabs${inEditor ? ' in-editor' : ''}`} aria-label="Bragi">
    <span className="shell-brand">Bragi</span>
    {tabs.map(tab => <a key={tab.id} className={tab.id === 'connect' ? 'shell-aside' : tab.id === 'settings' ? 'shell-settings' : undefined} href={`/${tab.hash}`} aria-current={current === tab.id ? 'page' : undefined} onClick={e => { if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return; e.preventDefault(); go(tab.hash); }}>
      {tab.id === 'settings' ? <><Gear /><span className="shell-label">{t(tab.label)}</span></> : t(tab.label)}{counts[tab.id] !== undefined && <span className="shell-count">{counts[tab.id]}</span>}
    </a>)}
  </nav>;
}
