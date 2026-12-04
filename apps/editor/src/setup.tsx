import { useEffect, useState } from 'react';
import { getLang, t, type MessageKey } from './i18n';
import './setup.css';

type Facts = { needed: boolean; home: string; claude: string | null; keychain: boolean; hasKey: boolean };
type Desktop = { chooseFolder?: () => Promise<string | null> };
const desktop = (): Desktop | undefined => (window as unknown as { bragiDesktop?: Desktop }).bragiDesktop;

// First launch: pick the folder of .md files, pick the agent, then the list. Nothing else is asked.
export default function Setup({ onDone }: { onDone: () => void }) {
  const [facts, setFacts] = useState<Facts>();
  const [folder, setFolder] = useState('');
  const [agent, setAgent] = useState<'claude' | 'anthropic'>('claude');
  const [apiKey, setApiKey] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    fetch('/api/setup').then(r => (r.ok ? r.json() : Promise.reject(new Error(String(r.status))))).then((f: Facts) => {
      setFacts(f);
      if (!f.claude) setAgent('anthropic');
    }).catch(() => setError(t('setup.loadFailed')));
  }, []);
  const choose = async () => {
    setBusy(true);
    try {
      const picked = await desktop()?.chooseFolder?.();
      if (picked) setFolder(picked);
    } catch (e) { setError((e as Error).message); }
    finally { setBusy(false); }
  };
  const submit = async () => {
    setBusy(true); setError('');
    try {
      const response = await fetch('/api/setup', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ folder: folder.trim(), agent, apiKey: agent === 'anthropic' ? apiKey.trim() || undefined : undefined, lang: getLang() }) });
      const body = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(body.code ? t(`setup.err.${body.code}` as MessageKey) : body.error || String(response.status));
      onDone();
    } catch (e) { setError((e as Error).message); setBusy(false); }
  };
  if (!facts) return <main className="setup">{error && <p role="alert">{error}</p>}</main>;
  const canPick = Boolean(desktop()?.chooseFolder);
  const needsKey = agent === 'anthropic' && !facts.hasKey;
  const ready = folder.trim() !== '' && (agent === 'claude' ? Boolean(facts.claude) : !needsKey || apiKey.trim() !== '') && !busy;
  return <main className="setup">
    <h1>{t('setup.title')}</h1>
    <p className="setup-lead">{t('setup.lead')}</p>
    <section>
      <h2>{t('setup.folder')}</h2>
      <p>{t('setup.folderNote')}</p>
      <div className="setup-row">
        {canPick && <button type="button" onClick={() => void choose()} disabled={busy}>{t('setup.choose')}</button>}
        <input aria-label={t('setup.folderPath')} placeholder={canPick ? '' : `${facts.home}/Documents/notes`} value={folder} onChange={e => setFolder(e.target.value)} readOnly={canPick} disabled={busy} />
      </div>
    </section>
    <section>
      <h2>{t('setup.agent')}</h2>
      <label className="setup-choice"><input type="radio" name="agent" checked={agent === 'claude'} onChange={() => setAgent('claude')} disabled={busy || !facts.claude} />
        <span><strong>{t('setup.claude')}</strong><small>{facts.claude ? t('setup.claudeFound', { path: facts.claude }) : t('setup.claudeMissing')}</small></span></label>
      <label className="setup-choice"><input type="radio" name="agent" checked={agent === 'anthropic'} onChange={() => setAgent('anthropic')} disabled={busy} />
        <span><strong>{t('setup.apiKey')}</strong><small>{facts.hasKey ? t('setup.keySaved') : t(facts.keychain ? 'setup.keyKeychain' : 'setup.keySession')}</small></span></label>
      {agent === 'anthropic' && !facts.hasKey && <input type="password" autoComplete="off" aria-label={t('setup.apiKey')} placeholder="sk-ant-…" value={apiKey} onChange={e => setApiKey(e.target.value)} disabled={busy} />}
    </section>
    {error && <p role="alert" className="setup-error">{error}</p>}
    <button type="button" className="setup-go" disabled={!ready} onClick={() => void submit()}>{t('setup.start')}</button>
  </main>;
}
