// Settings (Figma A-3): where you write, the agent and its key, the MCP clients, the language and the local log, on one
// page. The server decides what exists: server mode answers 404 for the agent, MCP and log parts, so those rows are not
// drawn, nor are changing the range and opening another place; the workspace row and the language are always there.
// No path of this machine and no key is ever drawn.
import { useCallback, useEffect, useRef, useState, type FormEvent, type KeyboardEvent } from 'react';
import './dashboard.css';
import './settings.css';
import './connect.css';
import { getLang, setLang, t, type Lang, type MessageKey } from './i18n';
import { buildAgentInstructionsPrompt } from './agent-prompt';
import { copyTextToClipboard } from './clipboard';
import { getTheme, setTheme, THEME_MODES, type ThemeMode } from './theme';
import { getJson, failureOf, Loading, LoadError, type LoadFailure } from './load-state';
import { clientName, reason as mcpReason, useMcpClients } from './connect';
import type { Scope } from './setup';
import { useSlidingIndicator } from './view-transition';
import { GitBadge, useWorkspaces, WorkspaceRows, type GitState } from './workspaces';

type Agent = { mode: 'claude' | 'anthropic' | null; claudeFound: boolean; keyConfigured: boolean };
type ScanScope = { kind: 'obsidian' | 'github' | 'folder' | 'sample' | null; folders: string[] | null; frontmatter?: { key: string; value: string }; root: string; count: number; git?: GitState | null };
type Scan = { root: string; drafts: unknown[]; scope?: ScanScope };
type Desktop = { revealActivityLog?: () => Promise<boolean>; revealWorkspace?: () => Promise<boolean> };
const desktopApi = () => (window as unknown as { bragiDesktop?: Desktop }).bragiDesktop;

const LANGS: { id: Lang; label: string }[] = [{ id: 'ja', label: '日本語' }, { id: 'en', label: 'English' }];
const LANG_STORAGE_KEY = 'bragi.lang';
const baseName = (path: string) => path.split(/[\\/]/).filter(Boolean).pop() ?? path;
// A server code the screen has words for is shown in the writer's language; anything else shows the server's own sentence.
// It is kept as a message key (not as words) so a language change redraws the sentence that is already on screen.
type Said = { ok: boolean; key: MessageKey } | { ok: boolean; text: string };
const saidText = (said: Said) => ('key' in said ? t(said.key) : said.text);
const agentReason = (body: { code?: string; error?: string }, status: number): Said => {
  const key = `setup.err.${body.code}` as MessageKey;
  return body.code && t(key) !== key ? { ok: false, key } : { ok: false, text: body.error || String(status) };
};

function Row({ id, title, children }: { id: string; title: string; children: React.ReactNode }) {
  return <section className="settings-row" aria-labelledby={`settings-${id}`} data-section={id}>
    <h2 id={`settings-${id}`}>{title}</h2>
    <div className="settings-body">{children}</div>
  </section>;
}

function Workspace({ scan, onRescope, onRelocate }: { scan: Scan; onRescope?: (scope: Scope) => void; onRelocate?: () => void }) {
  const scope = scan.scope;
  const name = scope?.root ?? baseName(scan.root);
  const kind = scope?.kind;
  const title = kind === 'obsidian' || kind === 'github' ? t(`settings.where.${kind}`, { name }) : name;
  const raw = scope?.folders ?? [];
  const n = scope?.count ?? scan.drafts.length;
  const sentence = raw.length === 0 || (raw.length === 1 && raw[0] === '') ? t('settings.where.all', { n }) : raw.length === 1 ? t('settings.where.one', { n }) : t('settings.where.many', { n, k: raw.length });
  const reveal = desktopApi()?.revealWorkspace;
  const [failed, setFailed] = useState(false);
  // Recent places exist where another place can be opened: the desktop app.
  const places = useWorkspaces(Boolean(onRelocate));
  return <>
    <div className="settings-line">
      <div className="settings-main">
        <p className="settings-name" data-testid="settings-workspace">{title}</p>
        <p className="settings-sub" data-testid="settings-count">{sentence}</p>
        {kind === 'github' && scope?.git && <p className="settings-sub"><GitBadge git={scope.git} /></p>}
      </div>
      <div className="settings-actions">
        {onRescope && kind && <button type="button" className="btn-secondary" onClick={() => onRescope({ kind, folders: raw, ...(scope?.frontmatter ? { frontmatter: scope.frontmatter } : {}) })}>{t('dash.scope.change')}</button>}
        {onRelocate && <button type="button" className="btn-secondary" onClick={onRelocate}>{t('settings.where.open')}</button>}
        {reveal && <button type="button" className="btn-quiet" onClick={() => { setFailed(false); void reveal().then(ok => setFailed(!ok), () => setFailed(true)); }}>{t('settings.reveal')}</button>}
      </div>
    </div>
    {failed && <p className="settings-problem" role="alert">{t('settings.reveal.failed')}</p>}
    {places.list.length >= 2 && <div className="settings-places">
      <h3 className="settings-sub">{t('workspace.recent')}</h3>
      <WorkspaceRows places={places} removeAny />
    </div>}
  </>;
}

function AgentRow() {
  const [agent, setAgent] = useState<Agent>();
  const [failure, setFailure] = useState<LoadFailure | null>(null);
  // The card the writer points at. It differs from the saved mode only while a key is still to be entered.
  const [choice, setChoice] = useState<'claude' | 'anthropic'>('claude');
  const [key, setKey] = useState('');
  const [busy, setBusy] = useState(false);
  const [said, setSaid] = useState<Said | null>(null);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let live = true;
    getJson<{ agent: Agent }>('/api/settings', b => typeof b.agent === 'object').then(b => { if (live) { setAgent(b.agent); setChoice(b.agent.mode ?? 'claude'); setFailure(null); } }).catch(e => { if (live) setFailure(failureOf(e)); });
    return () => { live = false; };
  }, [attempt]);
  const send = useCallback(async (next: 'claude' | 'anthropic', apiKey?: string) => {
    setBusy(true); setSaid(null);
    try {
      const response = await fetch('/api/settings/agent', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ agent: next, ...(apiKey ? { apiKey } : {}) }) });
      const body = await response.json().catch(() => ({}));
      if (!response.ok) { setSaid(agentReason(body, response.status)); return false; }
      setAgent(body.agent); setChoice(body.agent.mode ?? next); setKey('');
      if (apiKey) setSaid({ ok: true, key: 'settings.key.saved' });
      return true;
    } catch (e) { setSaid({ ok: false, text: (e as Error).message }); return false; }
    finally { setBusy(false); }
  }, []);
  if (!agent) return <Row id="agent" title={t('settings.agent.title')}>{failure ? <LoadError what={t('settings.agent.title')} failure={failure} onRetry={() => { setFailure(null); setAttempt(n => n + 1); }} /> : <Loading />}</Row>;
  const pick = (next: 'claude' | 'anthropic') => {
    if (busy || next === choice) return;
    setSaid(null);
    // A key already kept switches at once; without one the form opens first, and the agent changes when the key is saved.
    const before = choice;
    setChoice(next);
    if (next === 'claude' || agent.keyConfigured) void send(next).then(ok => { if (!ok) setChoice(before); });
  };
  const submit = (e: FormEvent) => { e.preventDefault(); if (key && !busy) void send('anthropic', key); };
  const cards: { id: 'claude' | 'anthropic'; name: string; note: string; off?: boolean }[] = [
    { id: 'claude', name: 'Claude Code', note: t(agent.claudeFound ? 'settings.agent.claude.found' : 'settings.agent.claude.missing'), off: !agent.claudeFound },
    { id: 'anthropic', name: t('settings.agent.api'), note: t(agent.keyConfigured ? 'settings.agent.api.set' : 'settings.agent.api.unset') },
  ];
  return <Row id="agent" title={t('settings.agent.title')}>
    <div className="settings-cards" role="radiogroup" aria-label={t('settings.agent.title')}>
      {cards.map(card => <label key={card.id} className={`settings-card${choice === card.id ? ' on' : ''}${card.off ? ' off' : ''}`} data-agent={card.id}>
        <input type="radio" name="agent" value={card.id} checked={choice === card.id} disabled={busy || card.off} onChange={() => pick(card.id)} />
        <span className="settings-radio" aria-hidden="true" />
        <span className="settings-card-text"><span className="settings-card-name">{card.name}</span><span className="settings-card-note">{card.note}</span></span>
      </label>)}
    </div>
    {choice === 'anthropic'
      ? <form className="settings-key" onSubmit={submit}>
        <label htmlFor="settings-key-input">{t('settings.key.label')}</label>
        <div className="settings-key-line">
          <input id="settings-key-input" type="password" name="apiKey" autoComplete="off" spellCheck={false} value={key} onChange={e => setKey(e.target.value)} />
          <button type="submit" className="btn-secondary" disabled={busy || !key}>{t(busy ? 'settings.key.saving' : 'settings.key.save')}</button>
        </div>
        <p className="settings-sub">{t(agent.keyConfigured ? 'settings.key.note.set' : 'settings.key.note.unset')}</p>
      </form>
      : <p className="settings-sub settings-hint">{t('settings.agent.hint')}</p>}
    {said && <p className={said.ok ? 'settings-note' : 'settings-problem'} role={said.ok ? 'status' : 'alert'}>{saidText(said)}</p>}
  </Row>;
}

function McpRow() {
  const { status, failure, unavailable, loading, busy, said, reload, recheck, register, unregister } = useMcpClients();
  const [promptCopy, setPromptCopy] = useState<{ state: 'idle' | 'copied' | 'failed'; tick: number }>({ state: 'idle', tick: 0 });
  const copyTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(copyTimer.current), []);
  const copyPrompt = async () => {
    const ok = await copyTextToClipboard(buildAgentInstructionsPrompt(getLang()));
    clearTimeout(copyTimer.current);
    setPromptCopy(prev => ({ state: ok ? 'copied' : 'failed', tick: prev.tick + 1 }));
    copyTimer.current = setTimeout(() => setPromptCopy(prev => ({ ...prev, state: 'idle' })), 2500);
  };
  // Server mode has no such API, and until the first answer there is nothing to draw: no row, no error.
  if (unavailable || (!status && !failure)) return null;
  if (!status) return <Row id="mcp" title={t('settings.mcp.title')}><LoadError what={t('connect.what')} failure={failure!} retrying={loading} onRetry={reload} /></Row>;
  const copyStatusText = promptCopy.state === 'idle'
    ? ''
    : t(promptCopy.state === 'copied' ? 'settings.mcp.promptCopied' : 'settings.mcp.promptFailed') + (promptCopy.tick % 2 === 0 ? '\u00A0' : '');
  return <Row id="mcp" title={t('settings.mcp.title')}>
    <p className="settings-sub settings-lead">{t('settings.mcp.lead')}</p>
    {status.blocked && <p className="settings-problem" role="alert">{t(`connect.blocked.${status.blocked}`)}</p>}
    {/* A read that failed after an earlier one succeeded: the rows below are the last known state, and this says so. */}
    {failure && <LoadError what={t('connect.what')} failure={failure} retrying={loading} onRetry={reload} />}
    <ul className="settings-clients">{status.clients.map(c => {
      const note = said[c.id];
      const off = loading || busy !== null;
      return <li key={c.id} data-client={c.id} data-state={c.state}>
        <div className="settings-client-line">
          <span className="settings-client-name">{clientName(c)}</span>
          <span className="settings-client-actions">
            {c.state === 'current' && <><span className="settings-done" data-testid={`registered-${c.id}`}><svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><path d="M3 8.5l3.2 3.2L13 4.8" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" /></svg>{t('settings.mcp.done')}</span>
              <button type="button" className="btn-quiet" disabled={off} onClick={() => void unregister(c.id)}>{t('settings.mcp.remove')}</button></>}
            {c.state === 'unavailable' && <span className="settings-client-missing">{t('connect.state.unavailable')}</span>}
            {c.state === 'error' && <button type="button" className="btn-secondary" disabled={off} onClick={recheck}>{t('connect.recheck')}</button>}
            {(c.state === 'absent' || c.state === 'outdated') && <button type="button" className="btn-secondary" disabled={off || status.blocked !== null} onClick={() => void register(c.id)}>{t(busy === c.id ? 'connect.writing' : c.state === 'absent' ? 'connect.register' : 'connect.update')}</button>}
          </span>
        </div>
        {c.state === 'unavailable' && <p className="settings-note">{t('connect.unavailable', { name: clientName(c) })}</p>}
        {c.state === 'outdated' && <p className="settings-note">{t('connect.outdated')}</p>}
        {note?.ok && <p className="settings-note" role="status">{note.text}</p>}
        {c.state === 'error' && <p className="settings-problem" role="alert">{mcpReason(c.code, t('connect.err.cli'))}</p>}
        {note && !note.ok && note.text !== mcpReason(c.code, '') && <p className="settings-problem" role="alert">{note.text}</p>}
      </li>;
    })}</ul>
    <div className="settings-mcp-prompt">
      <div className="settings-mcp-prompt-head">
        <p className="settings-mcp-prompt-title">{t('settings.mcp.promptHeading')}</p>
        <p className="settings-sub">{t('settings.mcp.promptNote')}</p>
      </div>
      <div className="settings-mcp-prompt-actions">
        <button type="button" className="btn-secondary" data-testid="copy-agent-prompt" data-copied={promptCopy.state === 'copied' || undefined} data-failed={promptCopy.state === 'failed' || undefined} onClick={() => void copyPrompt()}>{t('settings.mcp.promptCopy')}</button>
        {promptCopy.state !== 'idle' && <span className={`settings-copy-status${promptCopy.state === 'failed' ? ' is-failed' : ''}`} role="status" data-testid="copy-agent-prompt-status">{copyStatusText}</span>}
      </div>
    </div>
    {!status.blocked && <details className="connect-manual"><summary>{t('connect.manual')}</summary>
      <p>{t('connect.manual.note')}</p>
      <pre>{JSON.stringify({ mcpServers: { bragi: status.entry } }, null, 2)}</pre>
    </details>}
  </Row>;
}

function LanguageRow({ onLang }: { onLang: () => void }) {
  const current = getLang();
  const choose = (lang: Lang) => {
    if (lang === current) return;
    // The same remembered choice ?lang= makes, so the next start opens in it too.
    try { localStorage.setItem(LANG_STORAGE_KEY, lang); } catch { /* the choice then lasts for this page only */ }
    setLang(lang); onLang();
  };
  const segments = useSlidingIndicator<HTMLDivElement>(current);
  return <Row id="language" title={t('settings.lang.title')}>
    <div className="settings-segments" role="radiogroup" aria-label={t('settings.lang.title')} ref={segments}>
      {LANGS.map(l => <button key={l.id} type="button" role="radio" aria-checked={current === l.id} lang={l.id} className={current === l.id ? 'on' : undefined} data-indicator-on={current === l.id || undefined} onClick={() => choose(l.id)}>{l.label}</button>)}
      <span className="slide-indicator settings-thumb" aria-hidden="true" />
    </div>
  </Row>;
}

// Appearance: follow the system, or stay light or dark. It applies at once, no restart; Settings is the only place it is set.
function ThemeRow() {
  const [mode, setMode] = useState<ThemeMode>(getTheme);
  const choose = (next: ThemeMode) => { setMode(next); setTheme(next); };
  // A radiogroup moves with the arrow keys: the chosen segment is the one tab stop, and an arrow chooses the next one.
  const onKey = (e: KeyboardEvent<HTMLDivElement>) => {
    const step = e.key === 'ArrowRight' || e.key === 'ArrowDown' ? 1 : e.key === 'ArrowLeft' || e.key === 'ArrowUp' ? -1 : 0;
    if (!step) return;
    e.preventDefault();
    const group = e.currentTarget;
    const next = THEME_MODES[(THEME_MODES.indexOf(mode) + step + THEME_MODES.length) % THEME_MODES.length];
    choose(next);
    requestAnimationFrame(() => (group.querySelector('[aria-checked="true"]') as HTMLElement | null)?.focus());
  };
  const segments = useSlidingIndicator<HTMLDivElement>(mode);
  return <Row id="theme" title={t('settings.theme.title')}>
    <div className="settings-segments" role="radiogroup" aria-label={t('settings.theme.title')} onKeyDown={onKey} ref={segments}>
      {THEME_MODES.map(m => <button key={m} type="button" role="radio" aria-checked={mode === m} tabIndex={mode === m ? 0 : -1} data-theme-choice={m} className={mode === m ? 'on' : undefined} data-indicator-on={mode === m || undefined} onClick={() => choose(m)}>{t(`settings.theme.${m}` as MessageKey)}</button>)}
      <span className="slide-indicator settings-thumb" aria-hidden="true" />
    </div>
    <p className="settings-sub settings-hint">{t('settings.theme.hint')}</p>
  </Row>;
}

function ActivityRow() {
  const reveal = desktopApi()?.revealActivityLog;
  const [failed, setFailed] = useState(false);
  return <Row id="activity" title={t('settings.activity.title')}>
    <div className="settings-line">
      <p className="settings-sub settings-main">{t('settings.activity.note')}</p>
      {reveal && <div className="settings-actions"><button type="button" className="btn-quiet" onClick={() => { setFailed(false); void reveal().then(ok => setFailed(!ok), () => setFailed(true)); }}>{t('settings.reveal')}</button></div>}
    </div>
    {failed && <p className="settings-problem" role="alert">{t('settings.reveal.failed')}</p>}
  </Row>;
}

export default function Settings({ desktop, activity, onRescope, onRelocate, onLang }: { desktop: boolean; activity: boolean; onRescope?: (scope: Scope) => void; onRelocate?: () => void; onLang: () => void }) {
  const [scan, setScan] = useState<Scan>();
  const [failure, setFailure] = useState<LoadFailure | null>(null);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let live = true;
    getJson<Scan>('/api/dashboard', b => Array.isArray(b.drafts)).then(b => { if (live) { setScan(b); setFailure(null); } }).catch(e => { if (live) setFailure(failureOf(e)); });
    return () => { live = false; };
  }, [attempt]);
  return <main className="dash settings" data-testid="settings">
    <h1>{t('settings.title')}</h1>
    {scan ? <Row id="where" title={t('settings.where.title')}><Workspace scan={scan} onRescope={desktop ? onRescope : undefined} onRelocate={desktop ? onRelocate : undefined} /></Row>
      : failure ? <Row id="where" title={t('settings.where.title')}><LoadError what={t('settings.where.title')} failure={failure} onRetry={() => setAttempt(n => n + 1)} /></Row> : null}
    {desktop && <AgentRow />}
    {desktop && <McpRow />}
    <LanguageRow onLang={onLang} />
    <ThemeRow />
    {desktop && activity && <ActivityRow />}
  </main>;
}
