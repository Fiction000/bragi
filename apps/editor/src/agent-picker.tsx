// The agent cards of the first-launch screen and of Settings (§4.8), drawn from the registry's list the server sends: a
// CLI found on this machine, or a key to paste. A new provider is one more entry there and no code here. Each screen keeps
// its own quiet card (setup-card / settings-card); the cards say nothing of models.
import { getLang, t } from './i18n';
import { agentFailureText, type AgentFailure } from './agent-error';
import './agent-picker.css';

/** One card, as /api/setup and /api/settings send it. `agent` is the name the settings file keeps (§4.7). */
export type AgentOption = {
  id: string;
  agent: string;
  kind: 'cli' | 'apiKey';
  label: { ja: string; en: string };
  detected: boolean;
  /** Setup only: where the CLI was found. Settings draws no path. */
  bin?: string;
  installUrl?: string;
  keyConfigured?: boolean;
  keyPrefixes?: string[];
};

export const NO_AGENT = 'none';

const usable = (o: AgentOption) => o.kind === 'apiKey' || o.detected;

/**
 * The card chosen when the cards arrive: the one chosen now, else the saved one, while each can still be used; else the
 * only CLI found here; else an already-configured API key card; else NO_AGENT so a brand-new user can start immediately.
 * Two CLIs found and nothing saved: the writer picks.
 */
export function initialAgent(options: AgentOption[], saved: string | null | undefined, current: string | null): string | null {
  for (const name of [current, saved]) if (name && (name === NO_AGENT || options.some(o => o.agent === name && usable(o)))) return name;
  const found = options.filter(o => o.kind === 'cli' && o.detected);
  if (found.length === 1) return found[0].agent;
  if (found.length === 0) {
    const configuredKey = options.find(o => o.kind === 'apiKey' && o.keyConfigured);
    return configuredKey ? configuredKey.agent : NO_AGENT;
  }
  return null;
}

export const optionName = (o: AgentOption) => (o.kind === 'apiKey' ? t('agent.key.name', { name: o.label[getLang()] }) : o.label[getLang()]);
export const keyPlaceholder = (o: AgentOption) => (o.keyPrefixes?.[0] ? `${o.keyPrefixes[0]}…` : '');

/** The writer's sentence for a refused save: a failed connection check by its kind (§4.5), else null. */
export const probeFailureText = (body: AgentFailure) => (body.code === 'probe' ? agentFailureText(body) : null);

type Common = { options: AgentOption[]; choice: string | null; onChoose: (agent: string) => void; busy: boolean; title: string; checking: boolean };

/** While a choice is checked with the agent before it is saved: a CLI can take a few seconds to answer. */
const Checking = () => <p className="agent-picker-checking" aria-live="polite">{t('agent.checking')}</p>;

function Radio({ checked, disabled }: { checked: boolean; disabled?: boolean }) { return <span className={`setup-radio${checked ? ' on' : ''}${disabled ? ' off' : ''}`} aria-hidden="true" />; }

/** First launch: a card per provider, plus an optional start-without-agent card so fresh users are never blocked. */
export function SetupAgentPicker({ options, choice, onChoose, busy, title, checking, keychain, apiKey, onApiKey, looking, onLookAgain, allowNone = true }: Common & {
  keychain: boolean; apiKey: string; onApiKey: (value: string) => void; looking: boolean; onLookAgain: () => void; allowNone?: boolean;
}) {
  const cardCount = options.length + (allowNone ? 1 : 0);
  const noneOn = choice === NO_AGENT;
  return <><div className={`setup-cards${cardCount === 2 ? ' two' : ''} agent-picker`} role="radiogroup" aria-label={title}>
    {options.map(o => {
      const on = choice === o.agent, off = !usable(o);
      return <label key={o.id} className={`setup-card${on ? ' on' : ''}${off ? ' unavailable' : ''}`} data-agent={o.agent}>
        <input type="radio" name="agent" className="setup-card-input" checked={on} onChange={() => onChoose(o.agent)} disabled={busy || off} aria-label={optionName(o)} />
        <Radio checked={on} disabled={off} />
        <span className="setup-card-head"><strong>{optionName(o)}</strong></span>
        {o.kind === 'apiKey' ? <>
          <span className="setup-opens">{t('setup.agent.use')}</span>
          <span className="setup-who">{o.keyConfigured ? t('setup.key.saved') : t(keychain ? 'setup.key.keychain' : 'setup.key.session')}</span>
          {on && !o.keyConfigured && <input type="password" className="setup-key" autoComplete="off" aria-label={optionName(o)} placeholder={keyPlaceholder(o)} value={apiKey} onChange={e => onApiKey(e.target.value)} disabled={busy} />}
        </> : o.detected ? <>
          <span className="setup-opens" title={o.bin}>{t('setup.claude.found')}</span>
          {o.bin && <span className="setup-who setup-claude-detail" title={o.bin}>
            <details className="setup-path-details" onClick={e => e.stopPropagation()}>
              <summary>{t('setup.claude.details')}</summary>
              <code className="setup-path-code">{o.bin}</code>
            </details>
          </span>}
        </> : <><span className="setup-opens">{t('setup.claude.missing')}</span><span className="setup-who setup-acts">
          {o.installUrl && <a href={o.installUrl} target="_blank" rel="noreferrer">{t('setup.claude.install')} ›</a>}
          <button type="button" className="setup-link small" disabled={looking} onClick={e => { e.preventDefault(); onLookAgain(); }}>{t('setup.claude.retry')}</button></span></>}
      </label>;
    })}
    {allowNone && <label key={NO_AGENT} className={`setup-card${noneOn ? ' on' : ''}`} data-agent={NO_AGENT}>
      <input type="radio" name="agent" className="setup-card-input" checked={noneOn} onChange={() => onChoose(NO_AGENT)} disabled={busy} aria-label={t('setup.agent.none.name')} />
      <Radio checked={noneOn} />
      <span className="setup-card-head"><strong>{t('setup.agent.none.name')}</strong></span>
      <span className="setup-opens">{t('setup.agent.none.opens')}</span>
      <span className="setup-who">{t('setup.agent.none.note')}</span>
    </label>}
  </div>{checking && <Checking />}</>;
}

/** Settings: the same cards, the key form under them while the key card is chosen. */
export function SettingsAgentPicker({ options, choice, onChoose, busy, title, checking, apiKey, onApiKey, onSaveKey }: Common & {
  apiKey: string; onApiKey: (value: string) => void; onSaveKey: () => void;
}) {
  const chosen = options.find(o => o.agent === choice);
  return <>
    <div className="settings-cards agent-picker" role="radiogroup" aria-label={title}>
      {options.map(o => {
        const on = choice === o.agent, off = !usable(o);
        const note = o.kind === 'apiKey' ? t(o.keyConfigured ? 'settings.agent.api.set' : 'settings.agent.api.unset') : t(o.detected ? 'settings.agent.claude.found' : 'settings.agent.claude.missing');
        return <label key={o.id} className={`settings-card${on ? ' on' : ''}${off ? ' off' : ''}`} data-agent={o.agent}>
          <input type="radio" name="agent" value={o.agent} checked={on} disabled={busy || off} onChange={() => onChoose(o.agent)} />
          <span className="settings-radio" aria-hidden="true" />
          <span className="settings-card-text"><span className="settings-card-name">{optionName(o)}</span><span className="settings-card-note">{note}</span></span>
        </label>;
      })}
    </div>
    {chosen?.kind === 'apiKey'
      ? <form className="settings-key" onSubmit={e => { e.preventDefault(); if (apiKey && !busy) onSaveKey(); }}>
        <label htmlFor="settings-key-input">{t('settings.key.label')}</label>
        <div className="settings-key-line">
          <input id="settings-key-input" type="password" name="apiKey" autoComplete="off" spellCheck={false} value={apiKey} onChange={e => onApiKey(e.target.value)} />
          <button type="submit" className="btn-secondary" disabled={busy || !apiKey}>{t(busy ? 'settings.key.saving' : 'settings.key.save')}</button>
        </div>
        <p className="settings-sub">{t(chosen.keyConfigured ? 'settings.key.note.set' : 'settings.key.note.unset')}</p>
      </form>
      : <p className="settings-sub settings-hint">{t('settings.agent.hint')}</p>}
    {checking && <Checking />}
  </>;
}
