// The agent cards of the first-launch screen and of Settings (§4.8), drawn from the registry's list the server sends: a
// CLI found on this machine, or a key to paste. A new provider is one more entry there and no code here. Each screen keeps
// its own card layout and shares the Codex model control.
import type { RefObject } from 'react';
import { getLang, t } from './i18n';
import { T } from './i18n-react';
import { agentFailureText, type AgentFailure } from './agent-error';
import './agent-picker.css';

/** One card, as /api/setup and /api/settings send it. `agent` is the name the settings file keeps (§4.7). */
export type AgentOption = {
  id: string;
  agent: string;
  kind: 'cli' | 'apiKey';
  label: { ja: string; en: string };
  detected: boolean;
  defaultModel?: string;
  model?: string;
  bin?: string;
  installUrl?: string;
  keyConfigured?: boolean;
  keyPrefixes?: string[];
};

export const NO_AGENT = 'none';

const selectable = (o: AgentOption) => o.kind === 'apiKey' || o.detected;
const usable = (o: AgentOption) => (o.kind === 'cli' ? o.detected : Boolean(o.keyConfigured));

/**
 * The card chosen when the cards arrive: the one chosen now (while selectable), else the saved one (only when actually
 * ready: detected CLI or configured API key); else the only CLI found here; else an already-configured API key card;
 * else NO_AGENT so a brand-new user can start immediately. Two CLIs found and nothing saved: the writer picks.
 */
export function initialAgent(options: AgentOption[], saved: string | null | undefined, current: string | null): string | null {
  if (current && (current === NO_AGENT || options.some(o => o.agent === current && selectable(o)))) return current;
  if (saved && (saved === NO_AGENT || options.some(o => o.agent === saved && usable(o)))) return saved;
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

type ModelProps = { model: string; onModel: (value: string) => void; onSaveModel?: () => void };
function CodexModel({ option, model, onModel, onSaveModel, busy }: ModelProps & { option: AgentOption; busy: boolean }) {
  const fallback = option.defaultModel ? t('agent.model.inheritNamed', { model: option.defaultModel }) : t('agent.model.inherit');
  return <div className="codex-model">
    <label>
      {t('agent.model.label')}
      <input type="text" list="codex-models" value={model} disabled={busy} maxLength={128} autoComplete="off" spellCheck={false}
        placeholder={fallback} onChange={e => onModel(e.target.value)} />
    </label>
    <datalist id="codex-models"><option value="gpt-6.3-astra">Astra 6.3</option></datalist>
    <div className="codex-model-actions">
      <button type="button" className="btn-quiet" disabled={busy || !model} onClick={() => onModel('')}>{fallback}</button>
      {onSaveModel && <button type="button" className="btn-secondary" disabled={busy || model === (option.model ?? '')} onClick={onSaveModel}>{t('agent.model.save')}</button>}
    </div>
    <p>{t('agent.model.hint')}</p>
  </div>;
}

type Common = ModelProps & { options: AgentOption[]; choice: string | null; onChoose: (agent: string) => void; busy: boolean; title: string; checking: boolean };

/** While a choice is checked with the agent before it is saved: a CLI can take a few seconds to answer. */
const Checking = () => <p className="agent-picker-checking" aria-live="polite">{t('agent.checking')}</p>;

const CheckGlyph = () => <svg className="radio-check-icon" width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false"><path d="M3.2 8.4 6.5 11.7 12.8 4.6" /></svg>;

function Radio({ checked, disabled }: { checked: boolean; disabled?: boolean }) {
  return <span className={`setup-radio${checked ? ' on' : ''}${disabled ? ' off' : ''}`} aria-hidden="true">{checked && <CheckGlyph />}</span>;
}

const MCP_CLIENTS = ['Claude Code', 'Cursor', 'Codex', 'Antigravity'] as const;

/** First launch: clean Direction A hairline rows, ink check radio, inline empty-key recovery, and MCP discoverability strip. */
export function SetupAgentPicker({ model, onModel, options, choice, onChoose, busy, title, checking, keychain, apiKey, onApiKey, keyInputRef, keyInvalid, looking, onLookAgain, allowNone = true }: Common & {
  keychain: boolean; apiKey: string; onApiKey: (value: string) => void; keyInputRef?: RefObject<HTMLInputElement | null>; keyInvalid?: boolean; looking: boolean; onLookAgain: () => void; allowNone?: boolean;
}) {
  const cardCount = options.length + (allowNone ? 1 : 0);
  const noneOn = choice === NO_AGENT;
  return <>
    <div className={`setup-cards${cardCount === 2 ? ' two' : ''} agent-picker`} role="radiogroup" aria-label={title}>
      {options.map(o => {
        const on = choice === o.agent, off = !selectable(o);
        return <div key={o.id} className={`setup-card${on ? ' on' : ''}${off ? ' unavailable' : ''}`} data-agent={o.agent}>
          <label className="setup-card-row">
            <input type="radio" name="agent" className="setup-card-input" checked={on} onChange={() => onChoose(o.agent)} disabled={busy || off} aria-label={optionName(o)} />
            <span className="setup-card-copy">
              <span className="setup-card-head"><strong>{optionName(o)}</strong></span>
              <span className="setup-opens">
                {o.kind === 'apiKey'
                  ? (o.keyConfigured ? t('setup.key.saved') : t(keychain ? 'setup.key.keychain' : 'setup.key.session'))
                  : o.detected ? t('setup.claude.found') : t('setup.claude.missing')}
              </span>
            </span>
            {o.kind === 'cli' && !o.detected
              ? <span className="setup-acts">
                {o.installUrl && <a className="setup-act-quiet" href={o.installUrl} target="_blank" rel="noreferrer">{t('setup.claude.install')}</a>}
                <button type="button" className="setup-act-btn" disabled={looking || busy} onClick={e => { e.preventDefault(); onLookAgain(); }}>{t('setup.claude.retry')}</button>
              </span>
              : <Radio checked={on} disabled={off} />}
          </label>
          {o.kind === 'cli' && o.detected && o.bin && <div className="setup-card-extra setup-claude-detail" title={o.bin}>
            <details className="setup-path-details">
              <summary>{t('setup.claude.details')}</summary>
              <code className="setup-path-code">{o.bin}</code>
            </details>
          </div>}
          {o.agent === 'codex' && on && <CodexModel option={o} model={model} onModel={onModel} busy={busy} />}
          {o.kind === 'apiKey' && !o.keyConfigured && <div className={`disclose setup-key-disclose${on ? ' is-open' : ''}`} inert={!on || undefined}>
            <div>
              <div className="setup-key-box">
                <input
                  ref={keyInputRef}
                  type="password"
                  className={`setup-key${keyInvalid ? ' is-bad' : ''}`}
                  autoComplete="off"
                  aria-label={optionName(o)}
                  aria-describedby="setup-key-hint"
                  aria-invalid={keyInvalid || undefined}
                  placeholder={keyPlaceholder(o)}
                  value={apiKey}
                  onChange={e => onApiKey(e.target.value)}
                  disabled={busy}
                />
                <p id="setup-key-hint" className="setup-key-hint">
                  <T k="setup.key.hint" parts={{ link: <button type="button" className="setup-inline-action" disabled={busy} onClick={() => onChoose(NO_AGENT)}>{t('setup.key.hintAction')}</button> }} />
                </p>
              </div>
            </div>
          </div>}
        </div>;
      })}
      {allowNone && <div key={NO_AGENT} className={`setup-card${noneOn ? ' on' : ''}`} data-agent={NO_AGENT}>
        <label className="setup-card-row">
          <input type="radio" name="agent" className="setup-card-input" checked={noneOn} onChange={() => onChoose(NO_AGENT)} disabled={busy} aria-label={t('setup.agent.none.name')} />
          <span className="setup-card-copy">
            <span className="setup-card-head"><strong>{t('setup.agent.none.name')}</strong></span>
            <span className="setup-opens">{t('setup.agent.none.note')}</span>
          </span>
          <Radio checked={noneOn} />
        </label>
      </div>}
    </div>
    <div className="setup-mcp" data-testid="setup-mcp-strip">
      <span className="setup-mcp-title">{t('setup.mcp.ready')}</span>
      <ul>{MCP_CLIENTS.map(name => <li key={name}>{name}</li>)}</ul>
      <span className="setup-mcp-note">{t('setup.mcp.note')}</span>
    </div>
    {checking && <Checking />}
  </>;
}

export function SettingsAgentPicker({ model, onModel, onSaveModel, options, choice, onChoose, busy, title, checking, apiKey, onApiKey, onSaveKey }: Common & {
  apiKey: string; onApiKey: (value: string) => void; onSaveKey: () => void;
}) {
  const chosen = options.find(o => o.agent === choice);
  const noneOn = choice === NO_AGENT || choice === null;
  return <>
    <div className="settings-cards agent-picker" role="radiogroup" aria-label={title}>
      {options.map(o => {
        const on = choice === o.agent, off = !selectable(o);
        const note = o.kind === 'apiKey' ? t(o.keyConfigured ? 'settings.agent.api.set' : 'settings.agent.api.unset') : t(o.detected ? 'settings.agent.claude.found' : 'settings.agent.claude.missing');
        return <div key={o.id} className="settings-agent-item">
          <label className={`settings-card${on ? ' on' : ''}${off ? ' off' : ''}`} data-agent={o.agent}>
            <input type="radio" name="agent" value={o.agent} checked={on} disabled={busy || off} onChange={() => onChoose(o.agent)} />
            <span className={`settings-radio${on ? ' on' : ''}${off ? ' off' : ''}`} aria-hidden="true">{on && <CheckGlyph />}</span>
            <span className="settings-card-text"><span className="settings-card-name">{optionName(o)}</span><span className="settings-card-note">
              <span className={o.kind === 'cli' ? 'agent-status' : undefined}>{note}</span>
              {o.bin && <code>{o.bin}</code>}
              {on && o.agent === 'codex' && (o.model || o.defaultModel) && <strong>{o.model || o.defaultModel}</strong>}
            </span></span>
          </label>
          {o.agent === 'codex' && on && <CodexModel option={o} model={model} onModel={onModel} onSaveModel={onSaveModel} busy={busy} />}
          {o.kind === 'apiKey' && on && <form className="settings-key" onSubmit={e => { e.preventDefault(); if (apiKey && !busy) onSaveKey(); }}>
            <label htmlFor="settings-key-input">{t('settings.key.label')}</label>
            <div className="settings-key-line">
              <input id="settings-key-input" type="password" name="apiKey" autoComplete="off" spellCheck={false} placeholder={keyPlaceholder(o)} value={apiKey} onChange={e => onApiKey(e.target.value)} />
              <button type="submit" className="btn-primary settings-key-save" disabled={busy || !apiKey}>{t(busy ? 'settings.key.saving' : 'settings.key.save')}</button>
            </div>
            <p className="settings-sub" data-testid="settings-key-safety-note">{t(o.keyConfigured ? 'settings.key.note.set' : 'settings.key.note.unset')}</p>
          </form>}
        </div>;
      })}
      <div className="settings-agent-item">
        <label className={`settings-card${noneOn ? ' on' : ''}`} data-agent={NO_AGENT}>
          <input type="radio" name="agent" value={NO_AGENT} checked={noneOn} disabled={busy} onChange={() => onChoose(NO_AGENT)} />
          <span className={`settings-radio${noneOn ? ' on' : ''}`} aria-hidden="true">{noneOn && <CheckGlyph />}</span>
          <span className="settings-card-text">
            <span className="settings-card-name">{t('settings.agent.none.name')}</span>
            <span className="settings-card-note">{t('settings.agent.none.note')}</span>
          </span>
        </label>
      </div>
    </div>
    {chosen?.kind !== 'apiKey' && <p className="settings-sub settings-hint">{t('settings.agent.hint')}</p>}
    {checking && <Checking />}
  </>;
}
