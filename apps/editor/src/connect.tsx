import { useEffect, useRef, useState, type KeyboardEvent } from 'react';
import { t, type MessageKey } from './i18n';
import { getJson, failureOf, type LoadFailure } from './load-state';

// The state of the registered MCP clients and the presses that change it, used by the agent connection row of the Settings screen (the old Connect page is gone; #/connect opens Settings).
// `unavailable` is true when the server has no such API (server mode answers 404): the caller then shows nothing.

// Desktop app only: one button per client from the server registry registers Bragi's MCP server (mcp-register.mjs).
export type ClientId = string;
export type RegistrationMode = 'jsonFile' | 'ownCli';
export type State = 'absent' | 'current' | 'outdated' | 'error' | 'unavailable';
export type Client = { id: ClientId; name?: string; mode?: RegistrationMode; available?: boolean; path?: string; state: State; code?: string };
export type SnippetFormat = 'json' | 'toml';
export type Snippets = Record<SnippetFormat, string>;
export type Status = { clients: Client[]; entry: { command: string; args: string[]; env: Record<string, string> }; blocked: 'temporary' | 'noServer' | null; snippets?: Snippets | null };

export const NAMES: Record<string, string> = { 'claude-code': 'Claude Code', 'claude-desktop': 'Claude Desktop', cursor: 'Cursor', codex: 'Codex', antigravity: 'Antigravity' };
export const clientName = (client: Pick<Client, 'id' | 'name'>) => client.name || NAMES[client.id] || client.id;
export const doneMessage = (client: Pick<Client, 'id' | 'name'>) => {
  const key = `connect.done.${client.id}` as MessageKey;
  return t(key) !== key ? t(key) : t('connect.done.generic', { name: clientName(client) });
};
// A code the screen has words for is shown in the writer's language; anything else shows the server's own sentence.
export const reason = (code: string | undefined, fallback: string) => {
  const key = `connect.err.${code}` as MessageKey;
  return code && t(key) !== key ? t(key) : fallback;
};

export function useMcpClients() {
  const [status, setStatus] = useState<Status>();
  const [failure, setFailure] = useState<LoadFailure | null>(null);
  const [unavailable, setUnavailable] = useState(false);
  const [loading, setLoading] = useState(true);
  const [attempt, setAttempt] = useState(0);
  const [busy, setBusy] = useState<ClientId | null>(null);
  const busyRef = useRef(false);
  // A registration starts a new generation and ends it: a read of the state sent before either moment may describe the
  // files before the write, so its answer is not shown.
  const generation = useRef(0);
  // What the last press said, per client: success or the reason it was refused.
  const [said, setSaid] = useState<Partial<Record<ClientId, { ok: boolean; text: string }>>>({});
  useEffect(() => {
    let live = true; setLoading(true);
    const asked = generation.current, current = () => live && asked === generation.current;
    getJson<Status>('/api/mcp', b => Array.isArray(b.clients)).then(body => { if (current()) { setStatus(body); setFailure(null); setUnavailable(false); } }).catch(e => { if (!current()) return; const f = failureOf(e); setUnavailable(f.kind === 'server' && f.detail.startsWith('404')); setFailure(f); }).finally(() => { if (live) setLoading(false); });
    return () => { live = false; };
  }, [attempt]);
  // `loading` is set with the request for a new read, so no frame in between offers the buttons.
  const reload = () => { setLoading(true); setAttempt(n => n + 1); };
  const recheck = () => { setSaid({}); reload(); };
  const press = async (id: ClientId, action: 'register' | 'unregister') => {
    if (busyRef.current) return;
    busyRef.current = true; generation.current++; setBusy(id); setSaid(s => ({ ...s, [id]: undefined }));
    try {
      const response = await fetch(`/api/mcp/${action}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ client: id }) });
      const body = await response.json().catch(() => ({}));
      generation.current++;
      if (response.ok) {
        const updated = body as Client;
        const prior = status?.clients.find(c => c.id === id);
        const merged: Client = { ...(prior ? { name: prior.name, mode: prior.mode } : {}), ...updated };
        setStatus(s => s && { ...s, clients: s.clients.map(c => (c.id === id ? { ...c, ...updated } : c)) });
        if (action === 'register') setSaid(s => ({ ...s, [id]: { ok: true, text: doneMessage(merged) } }));
      } else {
        setSaid(s => ({ ...s, [id]: { ok: false, text: reason(body.code, t('connect.err.cli')) } }));
        reload();
      }
    } catch (e) { generation.current++; setSaid(s => ({ ...s, [id]: { ok: false, text: (e as Error).message } })); }
    finally { busyRef.current = false; setBusy(null); }
  };
  return { status, failure, unavailable, loading, busy, said, reload, recheck, register: (id: ClientId) => press(id, 'register'), unregister: (id: ClientId) => press(id, 'unregister') };
}

const SNIPPET_FORMATS: { id: SnippetFormat; label: string }[] = [{ id: 'json', label: 'JSON' }, { id: 'toml', label: 'TOML' }];

// Clipboard copy with a readonly-textarea fallback for contexts where the Async Clipboard API is unavailable or denied.
async function copySnippetText(text: string): Promise<boolean> {
  if (!text) return false;
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch { /* fall through to legacy copy */ }
  if (typeof document === 'undefined' || !document.body) return false;
  const previousFocus = document.activeElement as HTMLElement | null;
  const field = document.createElement('textarea');
  field.value = text;
  field.setAttribute('readonly', '');
  field.setAttribute('aria-hidden', 'true');
  field.style.cssText = 'position:fixed;inset-block-start:0;inset-inline-start:0;opacity:0;pointer-events:none;';
  document.body.append(field);
  field.select();
  field.setSelectionRange(0, text.length);
  try {
    return typeof document.execCommand === 'function' && document.execCommand('copy');
  } catch {
    return false;
  } finally {
    field.remove();
    previousFocus?.focus?.({ preventScroll: true });
  }
}

export function McpSnippets({ snippets }: { snippets: Snippets | null | undefined }) {
  const [format, setFormat] = useState<SnippetFormat>('json');
  const [copy, setCopy] = useState<{ state: 'idle' | 'copied' | 'failed'; tick: number }>({ state: 'idle', tick: 0 });
  const timerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(timerRef.current), []);
  if (!snippets) return null;
  const text = snippets[format];
  const choose = (next: SnippetFormat) => {
    if (next === format) return;
    clearTimeout(timerRef.current);
    setCopy(prev => ({ state: 'idle', tick: prev.tick }));
    setFormat(next);
  };
  const onFormatKey = (e: KeyboardEvent<HTMLDivElement>) => {
    const step = e.key === 'ArrowRight' || e.key === 'ArrowDown' ? 1 : e.key === 'ArrowLeft' || e.key === 'ArrowUp' ? -1 : 0;
    if (!step) return;
    e.preventDefault();
    const group = e.currentTarget;
    const idx = SNIPPET_FORMATS.findIndex(f => f.id === format);
    const next = SNIPPET_FORMATS[(idx + step + SNIPPET_FORMATS.length) % SNIPPET_FORMATS.length].id;
    choose(next);
    requestAnimationFrame(() => (group.querySelector('[aria-checked="true"]') as HTMLElement | null)?.focus());
  };
  const handleCopy = async () => {
    const ok = await copySnippetText(text);
    clearTimeout(timerRef.current);
    setCopy(prev => ({ state: ok ? 'copied' : 'failed', tick: prev.tick + 1 }));
    timerRef.current = setTimeout(() => setCopy(prev => ({ ...prev, state: 'idle' })), 2500);
  };
  return <details className="connect-manual" data-testid="mcp-snippets">
    <summary>{t('connect.manual')}</summary>
    <p className="connect-snippet-note">{t(`connect.manual.note.${format}` as MessageKey)}</p>
    <div className="connect-snippet-bar">
      <div className="connect-snippet-formats" role="radiogroup" aria-label={t('connect.manual.format')} onKeyDown={onFormatKey}>
        {SNIPPET_FORMATS.map(f => <button key={f.id} type="button" role="radio" aria-checked={format === f.id} tabIndex={format === f.id ? 0 : -1} data-snippet-format={f.id} className={format === f.id ? 'on' : undefined} onClick={() => choose(f.id)}>{f.label}</button>)}
      </div>
      <button type="button" className="btn-secondary" data-testid="copy-mcp-snippet" data-format={format} data-copy-state={copy.state} onClick={() => void handleCopy()}>{t(`connect.manual.copy.${format}` as MessageKey)}</button>
      {copy.state !== 'idle' && <span key={copy.tick} className={`connect-snippet-status${copy.state === 'failed' ? ' is-failed' : ''}`} role={copy.state === 'failed' ? 'alert' : 'status'} data-testid="copy-mcp-snippet-status">{t(copy.state === 'copied' ? 'connect.manual.copied' : 'connect.manual.copyFailed')}</span>}
    </div>
    <pre data-testid="mcp-snippet-code" data-format={format}>{text}</pre>
  </details>;
}
