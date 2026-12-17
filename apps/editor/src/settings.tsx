// Settings (Figma A-3): where you write, the agent and its key, the MCP clients, the language and the local log, on one
// page. The server decides what exists: server mode answers 404 for the agent, MCP and log parts, so those rows are not
// drawn, nor are changing the range and opening another place; the workspace row and the language are always there.
// No path of this machine and no key is ever drawn.
import { useCallback, useEffect, useRef, useState } from 'react';
import { DEFAULT_HYGIENE, isAutoArchived, type HygieneDays, type HygieneDraftInput, type HygieneSettings } from '@wle/core/lifecycle';
import './dashboard.css';
import './settings.css';
import './connect.css';
import { getLang, setLang, t, type Lang, type MessageKey } from './i18n';
import { buildAgentInstructionsPrompt } from './agent-prompt';
import { copyTextToClipboard } from './clipboard';
import { getTheme, setTheme, THEME_MODES, type ThemeMode } from './theme';
import { getJson, failureOf, Loading, LoadError, type LoadFailure } from './load-state';
import { BragiIcon } from './icons';
import { clientName, McpSnippets, reason as mcpReason, useMcpClients } from './connect';
import type { Scope } from './setup';
import { useSlidingIndicator } from './view-transition';
import { roving } from './roving';
import { GitBadge, useWorkspaces, WorkspaceRows, type GitState } from './workspaces';
import { probeFailureText, SettingsAgentPicker, type AgentOption } from './agent-picker';
import type { AgentFailure } from './agent-error';
import { HttpMcpSection, WebhooksSection } from './webhooks-settings';

type AgentAnswer = { agent: { mode: string | null }; agents: AgentOption[] };
type ScanScope = { kind: 'obsidian' | 'github' | 'folder' | 'sample' | null; folders: string[] | null; frontmatter?: { key: string; value: string }; root: string; count: number; git?: GitState | null };
type Scan = { root: string; drafts: (HygieneDraftInput & { archived?: boolean })[]; scope?: ScanScope; hygiene?: HygieneSettings; hygieneWritable?: boolean };
type HygieneAnswer = { hygiene: HygieneSettings; writable: boolean };
const HYGIENE_CHOICES: readonly HygieneDays[] = [null, 7, 14, 30];
type Desktop = { revealActivityLog?: () => Promise<boolean>; revealWorkspace?: () => Promise<boolean> };
const desktopApi = () => (window as unknown as { bragiDesktop?: Desktop }).bragiDesktop;

const LANGS: { id: Lang; label: string }[] = [{ id: 'ja', label: '日本語' }, { id: 'en', label: 'English' }];
const LANG_STORAGE_KEY = 'bragi.lang';
const baseName = (path: string) => path.split(/[\\/]/).filter(Boolean).pop() ?? path;
// A server code the screen has words for is shown in the writer's language; anything else shows the server's own sentence.
// It is kept as a message key (not as words) so a language change redraws the sentence that is already on screen.
// A failed connection check is kept as the server's answer, and read through its kind each time it is drawn.
type Said = { ok: boolean; key: MessageKey } | { ok: boolean; text: string } | { ok: false; failure: AgentFailure };
const saidText = (said: Said) => ('key' in said ? t(said.key) : 'failure' in said ? probeFailureText(said.failure) ?? '' : said.text);
const agentReason = (body: AgentFailure, status: number): Said => {
  if (probeFailureText(body)) return { ok: false, failure: body };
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
  const archived = scan.drafts.filter(d => d.archived).length;
  const split = t('settings.where.split', { active: scan.drafts.length - archived, archived });
  const reveal = desktopApi()?.revealWorkspace;
  const [failed, setFailed] = useState(false);
  // Recent places exist where another place can be opened: the desktop app.
  const places = useWorkspaces(Boolean(onRelocate));
  return <>
    <div className="settings-line">
      <div className="settings-main">
        <p className="settings-name" data-testid="settings-workspace">{title}</p>
        <p className="settings-sub" data-testid="settings-count">{sentence}</p>
        <p className="settings-sub" data-testid="settings-split">{split}</p>
        {kind === 'github' && scope?.git && <p className="settings-sub"><GitBadge git={scope.git} /></p>}
      </div>
      <div className="settings-actions">
        {onRescope && kind && <button type="button" className="btn-secondary" onClick={() => onRescope({ kind, folders: raw, ...(scope?.frontmatter ? { frontmatter: scope.frontmatter } : {}) })}>{t('dash.scope.change')}</button>}
        {onRelocate && <a className="btn-secondary" href="#/setup">{t('hub.title')}</a>}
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
  const [agent, setAgent] = useState<AgentAnswer>();
  const [failure, setFailure] = useState<LoadFailure | null>(null);
  // The card the writer points at. It differs from the saved mode only while a key is still to be entered.
  const [choice, setChoice] = useState<string | null>(null);
  const [key, setKey] = useState('');
  const [busy, setBusy] = useState(false);
  const [said, setSaid] = useState<Said | null>(null);
  const [attempt, setAttempt] = useState(0);
  // The card of the agent in use, or null when none is configured yet so either card can be picked cleanly.
  const take = useCallback((b: AgentAnswer) => { setAgent(b); setChoice(b.agent.mode); }, []);
  useEffect(() => {
    let live = true;
    getJson<AgentAnswer>('/api/settings', b => typeof b.agent === 'object' && Array.isArray(b.agents)).then(b => { if (live) { take(b); setFailure(null); } }).catch(e => { if (live) setFailure(failureOf(e)); });
    return () => { live = false; };
  }, [attempt, take]);
  const send = useCallback(async (next: string, apiKey?: string) => {
    setBusy(true); setSaid(null);
    try {
      const response = await fetch('/api/settings/agent', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ agent: next, ...(apiKey ? { apiKey } : {}) }) });
      const body = await response.json().catch(() => ({}));
      if (!response.ok) { setSaid(agentReason(body, response.status)); return false; }
      setAgent(body); setChoice(body.agent.mode ?? next); setKey('');
      if (apiKey) setSaid({ ok: true, key: 'settings.key.saved' });
      return true;
    } catch (e) { setSaid({ ok: false, text: (e as Error).message }); return false; }
    finally { setBusy(false); }
  }, []);
  if (!agent) return <Row id="agent" title={t('settings.agent.title')}>{failure ? <LoadError what={t('settings.agent.title')} failure={failure} onRetry={() => { setFailure(null); setAttempt(n => n + 1); }} /> : <Loading />}</Row>;
  const pick = (next: string) => {
    if (busy || next === choice) return;
    setSaid(null);
    // A CLI, or a key already kept, switches at once (after its check); without a key the form opens first, and the agent
    // changes when the key is saved.
    const before = choice;
    setChoice(next);
    const option = agent.agents.find(o => o.agent === next);
    if (option?.kind === 'cli' || option?.keyConfigured) void send(next).then(ok => { if (!ok) setChoice(before); });
  };
  return <Row id="agent" title={t('settings.agent.title')}>
    <SettingsAgentPicker options={agent.agents} choice={choice} onChoose={pick} busy={busy} checking={busy} title={t('settings.agent.title')}
      apiKey={key} onApiKey={setKey} onSaveKey={() => void send(choice!, key)} />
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
      const rowError = c.state === 'error' ? mcpReason(c.code, t('connect.err.cli')) : null;
      return <li key={c.id} data-client={c.id} data-state={c.state}>
        <div className="settings-client-line">
          <span className="settings-client-name">{clientName(c)}</span>
          <span className="settings-client-actions">
            {c.state === 'current' && <><span className="settings-done" data-testid={`registered-${c.id}`}><BragiIcon name="editor-done" size={15} />{t('settings.mcp.done')}</span>
              <button type="button" className="btn-quiet" disabled={off} onClick={() => void unregister(c.id)}>{t('settings.mcp.remove')}</button></>}
            {c.state === 'unavailable' && <span className="settings-client-missing">{t('connect.state.unavailable')}</span>}
            {c.state === 'error' && <button type="button" className="btn-secondary" disabled={off} onClick={recheck}>{t('connect.recheck')}</button>}
            {(c.state === 'absent' || c.state === 'outdated') && <button type="button" className="btn-secondary" disabled={off || status.blocked !== null} onClick={() => void register(c.id)}>{t(busy === c.id ? 'connect.writing' : c.state === 'absent' ? 'connect.register' : 'connect.update')}</button>}
          </span>
        </div>
        {c.state === 'unavailable' && <p className="settings-note">{t('connect.unavailable', { name: clientName(c) })}</p>}
        {c.state === 'outdated' && <p className="settings-note">{t('connect.outdated')}</p>}
        {note?.ok && <p className="settings-note" role="status">{note.text}</p>}
        {rowError && <p className="settings-problem" role="alert">{rowError}</p>}
        {note && !note.ok && note.text !== rowError && <p className="settings-problem" role="alert">{note.text}</p>}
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
    {!status.blocked && <McpSnippets snippets={status.snippets} />}
    <HttpMcpSection />
  </Row>;
}

function HygieneRow({ scan }: { scan?: Scan }) {
  const [saved, setSaved] = useState<HygieneSettings>(() => scan?.hygiene ?? DEFAULT_HYGIENE);
  const [writable, setWritable] = useState<boolean>(() => Boolean(scan?.hygieneWritable));
  const [pendingAuto, setPendingAuto] = useState<HygieneDays | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [loaded, setLoaded] = useState(Boolean(scan?.hygiene));
  // Monotonic generation counter: any save() advances genRef so a slower mount GET cannot clobber newer saved state.
  const genRef = useRef(0);
  const scanRef = useRef(scan);
  scanRef.current = scan;

  useEffect(() => {
    if (!loaded && genRef.current === 0 && scan?.hygiene) {
      setSaved(scan.hygiene);
      setWritable(Boolean(scan.hygieneWritable));
      setLoaded(true);
    }
  }, [loaded, scan?.hygiene, scan?.hygieneWritable]);

  useEffect(() => {
    let live = true;
    const gen = genRef.current;
    getJson<HygieneAnswer>('/api/settings/hygiene', b => typeof b.hygiene === 'object' && b.hygiene !== null)
      .then(b => {
        if (!live || genRef.current !== gen) return;
        setSaved(b.hygiene);
        setWritable(Boolean(b.writable));
        setLoaded(true);
      })
      .catch(() => {
        const fallback = scanRef.current;
        if (live && genRef.current === gen && fallback?.hygiene) {
          setSaved(fallback.hygiene);
          setWritable(Boolean(fallback.hygieneWritable));
          setLoaded(true);
        }
      });
    return () => { live = false; };
  }, []);

  const save = useCallback(async (next: HygieneSettings) => {
    const gen = ++genRef.current;
    setBusy(true); setError('');
    try {
      const r = await fetch('/api/settings/hygiene', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(next),
      });
      const body = await r.json().catch(() => ({}));
      if (!r.ok) {
        if (genRef.current === gen) setError(body.error || `HTTP ${r.status}`);
        return;
      }
      if (genRef.current === gen) {
        setSaved(body.hygiene ?? next);
        setPendingAuto(undefined);
      }
    } catch (e) {
      if (genRef.current === gen) setError((e as Error).message);
    } finally {
      if (genRef.current === gen) setBusy(false);
    }
  }, []);

  const displayAuto = pendingAuto !== undefined ? pendingAuto : saved.autoArchiveDoneDays;
  const now = new Date();
  const previewCount = displayAuto !== null && scan?.drafts
    ? scan.drafts.filter(d => isAutoArchived(d, { autoArchiveDoneDays: displayAuto }, now)).length
    : null;
  const needsConfirm = writable && pendingAuto !== undefined && pendingAuto !== saved.autoArchiveDoneDays && pendingAuto !== null;
  const autoKey = (v: HygieneDays) => (v === null ? 'off' : String(v));
  const autoLabel = (v: HygieneDays) => (v === null ? t('settings.hygiene.off') : t('settings.hygiene.days', { n: v }));

  const chooseAuto = (next: HygieneDays) => {
    if (!writable || busy) return;
    if (next === null) {
      setPendingAuto(undefined);
      if (saved.autoArchiveDoneDays !== null) void save({ ...saved, autoArchiveDoneDays: null });
      return;
    }
    if (next === saved.autoArchiveDoneDays) {
      setPendingAuto(undefined);
      return;
    }
    // Show live preview count before enabling auto-archive.
    setPendingAuto(next);
  };

  const chooseDraft = (next: HygieneDays) => {
    if (!writable || busy || next === saved.inactiveDraftDays) return;
    void save({ ...saved, inactiveDraftDays: next });
  };

  const autoKeys = roving(HYGIENE_CHOICES.map(autoKey), autoKey(displayAuto), k => chooseAuto(k === 'off' ? null : (Number(k) as HygieneDays)));
  const draftKeys = roving(HYGIENE_CHOICES.map(autoKey), autoKey(saved.inactiveDraftDays), k => chooseDraft(k === 'off' ? null : (Number(k) as HygieneDays)));

  if (!loaded) return null;

  return <Row id="hygiene" title={t('settings.hygiene.title')}>
    <div className="settings-hygiene-list">
      <div className="settings-line">
        <div className="settings-main">
          <p className="settings-name">{t('settings.hygiene.auto')}</p>
          {previewCount !== null && <p className="settings-sub" data-testid="hygiene-auto-preview">{t('settings.hygiene.preview', { n: previewCount })}</p>}
        </div>
        <div className="settings-actions">
          <div className="settings-segments" role="radiogroup" aria-label={t('settings.hygiene.auto')} onKeyDown={autoKeys.onKeyDown} data-testid="hygiene-auto-group">
            {HYGIENE_CHOICES.map(v => {
              const id = autoKey(v);
              const on = displayAuto === v;
              return <button key={id} type="button" role="radio" aria-checked={on} tabIndex={autoKeys.tabIndex(id)} disabled={!writable || busy} data-hygiene-auto={id} className={on ? 'on' : undefined} onClick={() => chooseAuto(v)}>{autoLabel(v)}</button>;
            })}
          </div>
          {needsConfirm && <button type="button" className="btn-secondary" data-testid="hygiene-auto-apply" disabled={busy} onClick={() => void save({ ...saved, autoArchiveDoneDays: pendingAuto! })}>{t('clean.apply')}</button>}
        </div>
      </div>
      <div className="settings-line settings-hygiene-sep">
        <div className="settings-main">
          <p className="settings-name">{t('settings.hygiene.draft')}</p>
        </div>
        <div className="settings-actions">
          <div className="settings-segments" role="radiogroup" aria-label={t('settings.hygiene.draft')} onKeyDown={draftKeys.onKeyDown} data-testid="hygiene-draft-group">
            {HYGIENE_CHOICES.map(v => {
              const id = autoKey(v);
              const on = saved.inactiveDraftDays === v;
              return <button key={id} type="button" role="radio" aria-checked={on} tabIndex={draftKeys.tabIndex(id)} disabled={!writable || busy} data-hygiene-draft={id} className={on ? 'on' : undefined} onClick={() => chooseDraft(v)}>{autoLabel(v)}</button>;
            })}
          </div>
        </div>
      </div>
    </div>
    {!writable && <p className="settings-note" data-testid="hygiene-readonly-note">{t('settings.hygiene.file')}</p>}
    {error && <p className="settings-problem" role="alert">{error}</p>}
  </Row>;
}

function LanguageRow({ onLang }: { onLang: () => void }) {
  const current = getLang();
  const choose = (lang: Lang) => {
    if (lang === current) return;
    try { localStorage.setItem(LANG_STORAGE_KEY, lang); } catch { /* the choice then lasts for this page only */ }
    setLang(lang); onLang();
  };
  const segments = useSlidingIndicator<HTMLDivElement>(current);
  const keys = roving(LANGS.map(l => l.id), current, choose);
  return <Row id="language" title={t('settings.lang.title')}>
    <div className="settings-line">
      <div className="settings-main">
        <p className="settings-name" aria-hidden="true">{t('settings.lang.title')}</p>
      </div>
      <div className="settings-actions">
        <div className="settings-segments" role="radiogroup" aria-label={t('settings.lang.title')} onKeyDown={keys.onKeyDown} ref={segments}>
          {LANGS.map(l => <button key={l.id} type="button" role="radio" aria-checked={current === l.id} tabIndex={keys.tabIndex(l.id)} lang={l.id} className={current === l.id ? 'on' : undefined} data-indicator-on={current === l.id || undefined} onClick={() => choose(l.id)}>{l.label}</button>)}
          <span className="slide-indicator settings-thumb" aria-hidden="true" />
        </div>
      </div>
    </div>
  </Row>;
}

// Appearance: follow the system, or stay light or dark. It applies at once, no restart; Settings is the only place it is set.
function ThemeRow() {
  const [mode, setMode] = useState<ThemeMode>(getTheme);
  const choose = (next: ThemeMode) => { setMode(next); setTheme(next); };
  const keys = roving(THEME_MODES, mode, choose);
  const segments = useSlidingIndicator<HTMLDivElement>(mode);
  return <Row id="theme" title={t('settings.theme.title')}>
    <div className="settings-line">
      <div className="settings-main">
        <p className="settings-name" aria-hidden="true">{t('settings.theme.title')}</p>
        <p className="settings-sub">{t('settings.theme.hint')}</p>
      </div>
      <div className="settings-actions">
        <div className="settings-segments" role="radiogroup" aria-label={t('settings.theme.title')} onKeyDown={keys.onKeyDown} ref={segments}>
          {THEME_MODES.map(m => <button key={m} type="button" role="radio" aria-checked={mode === m} tabIndex={keys.tabIndex(m)} data-theme-choice={m} className={mode === m ? 'on' : undefined} data-indicator-on={mode === m || undefined} onClick={() => choose(m)}>{t(`settings.theme.${m}` as MessageKey)}</button>)}
          <span className="slide-indicator settings-thumb" aria-hidden="true" />
        </div>
      </div>
    </div>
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
    <div className="settings-wrap">
      <h1>{t('settings.title')}</h1>
      <p className="settings-lede">{t('settings.lede')}</p>
      {scan ? <Row id="where" title={t('settings.where.title')}><Workspace scan={scan} onRescope={desktop ? onRescope : undefined} onRelocate={desktop ? onRelocate : undefined} /></Row>
        : failure ? <Row id="where" title={t('settings.where.title')}><LoadError what={t('settings.where.title')} failure={failure} onRetry={() => setAttempt(n => n + 1)} /></Row> : null}
      {desktop && <AgentRow />}
      {desktop && <McpRow />}
      <HygieneRow scan={scan} />
      <WebhooksSection Row={Row} canRegister={desktop} />
      <LanguageRow onLang={onLang} />
      <ThemeRow />
      {desktop && activity && <ActivityRow />}
    </div>
  </main>;
}
