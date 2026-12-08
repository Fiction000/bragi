import { useEffect, useRef, useState } from 'react';
import { t, type MessageKey } from './i18n';
import { getJson, failureOf, type LoadFailure } from './load-state';

// The state of the registered MCP clients and the presses that change it, used by the agent connection row of the Settings screen (the old Connect page is gone; #/connect opens Settings).
// `unavailable` is true when the server has no such API (server mode answers 404): the caller then shows nothing.

// Desktop app only: one button per client from the server registry registers Bragi's MCP server (mcp-register.mjs).
export type ClientId = string;
export type RegistrationMode = 'jsonFile' | 'ownCli';
export type State = 'absent' | 'current' | 'outdated' | 'error' | 'unavailable';
export type Client = { id: ClientId; name?: string; mode?: RegistrationMode; available?: boolean; path?: string; state: State; code?: string };
export type Status = { clients: Client[]; entry: { command: string; args: string[]; env: Record<string, string> }; blocked: 'temporary' | 'noServer' | null };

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
