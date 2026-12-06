import { t, type MessageKey } from './i18n';

export type Tab = 'drafts' | 'ledger' | 'settings';
// `proposals` is not a tab: it is the number of judgment candidates waiting, which the list and the Judgments tab show.
export type Counts = Partial<Record<Tab | 'proposals', number>>;

const TABS: { id: Tab; label: MessageKey; hash: string }[] = [
  { id: 'drafts', label: 'shell.tab.drafts', hash: '#/' },
  { id: 'ledger', label: 'shell.tab.ledger', hash: '#/ledger' },
];
const SETTINGS = { id: 'settings', label: 'shell.tab.settings', hash: '#/settings' } as const;

// The old pages keep working as addresses: the candidates queue now lives at the top of the Judgments tab,
// and the agent connection lives in Settings.
export const tabOf = (hash: string): Tab => (hash === '#/ledger' || hash === '#/proposals' ? 'ledger' : hash === '#/settings' || hash === '#/connect' ? 'settings' : 'drafts');

const Gear = () => <svg className="shell-gear" viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><path fill="none" stroke="currentColor" strokeWidth="1.2" strokeLinejoin="round" d="M6.7 1.5h2.6l.4 1.7 1.2.7 1.7-.5 1.3 2.2-1.3 1.2v1.4l1.3 1.2-1.3 2.2-1.7-.5-1.2.7-.4 1.7H6.7l-.4-1.7-1.2-.7-1.7.5-1.3-2.2 1.3-1.2V6.8L2.1 5.6l1.3-2.2 1.7.5 1.2-.7z" /><circle cx="8" cy="8" r="2" fill="none" stroke="currentColor" strokeWidth="1.2" /></svg>;

// One frame for the list, the Judgments tab and Settings: two tabs and a settings link. Wide screens put all of it in one
// bar; phones put the name and Settings on the first row and the two tabs, equally wide, on the second.
// `go` lets the editor route ask before leaving unsaved changes; plain hash links do the rest.
export default function Shell({ current, counts, ledger, inEditor, go }: { current: Tab | null; counts: Counts; ledger: boolean; inEditor: boolean; go: (hash: string) => void }) {
  const tabs = [...(ledger ? TABS : TABS.slice(0, 1)), SETTINGS];
  return <nav className={`shell-tabs${inEditor ? ' in-editor' : ''}`} aria-label="Bragi">
    <span className="shell-brand">Bragi</span>
    {tabs.map(tab => <a key={tab.id} className={`shell-tab-${tab.id}${tab.id === 'settings' ? ' shell-settings' : ''}`} href={`/${tab.hash}`} aria-current={current === tab.id ? 'page' : undefined} onClick={e => { if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return; e.preventDefault(); go(tab.hash); }}>
      {tab.id === 'settings' ? <><Gear /><span className="shell-label">{t(tab.label)}</span></> : t(tab.label)}{counts[tab.id] !== undefined && <span className="shell-count">{counts[tab.id]}</span>}
    </a>)}
  </nav>;
}
