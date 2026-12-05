import { useEffect, useRef, useState } from 'react';
import './dashboard.css';
import './connect.css';
import { t, type MessageKey } from './i18n';
import { getJson, failureOf, Loading, LoadError, type LoadFailure } from './load-state';

// Desktop app only: one button per client writes Bragi's MCP server into that client's own settings (mcp-register.mjs).
type ClientId = 'claude-code' | 'claude-desktop';
type State = 'absent' | 'current' | 'outdated' | 'error';
type Client = { id: ClientId; path: string; state: State; code?: string };
type Status = { clients: Client[]; entry: { command: string; args: string[]; env: Record<string, string> }; blocked: 'temporary' | 'noServer' | null };

const NAMES: Record<ClientId, string> = { 'claude-code': 'Claude Code', 'claude-desktop': 'Claude Desktop' };
const ACTION: Record<State, MessageKey> = { absent: 'connect.register', outdated: 'connect.update', current: 'connect.again', error: 'connect.register' };
// A code the screen has words for is shown in the writer's language; anything else shows the server's own sentence.
const reason = (code: string | undefined, fallback: string) => {
  const key = `connect.err.${code}` as MessageKey;
  return code && t(key) !== key ? t(key) : fallback;
};

export default function Connect() {
  const [status, setStatus] = useState<Status>();
  const [failure, setFailure] = useState<LoadFailure | null>(null);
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
    getJson<Status>('/api/mcp', b => Array.isArray(b.clients)).then(body => { if (current()) { setStatus(body); setFailure(null); } }).catch(e => { if (current()) setFailure(failureOf(e)); }).finally(() => { if (live) setLoading(false); });
    return () => { live = false; };
  }, [attempt]);
  // `loading` is set with the request for a new read, so no frame in between offers the buttons.
  const reload = () => { setLoading(true); setAttempt(n => n + 1); };
  if (!status) return <main className="dash connect" aria-busy={!failure || undefined}><h1>{t('connect.title')}</h1>{failure ? <LoadError what={t('connect.what')} failure={failure} retrying={loading} onRetry={reload} /> : <Loading />}</main>;
  const recheck = () => { setSaid({}); reload(); };
  const register = async (id: ClientId) => {
    if (busyRef.current) return;
    busyRef.current = true; generation.current++; setBusy(id); setSaid(s => ({ ...s, [id]: undefined }));
    try {
      const response = await fetch('/api/mcp/register', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ client: id }) });
      const body = await response.json().catch(() => ({}));
      generation.current++;
      if (response.ok) {
        setStatus(s => s && { ...s, clients: s.clients.map(c => (c.id === id ? body as Client : c)) });
        setSaid(s => ({ ...s, [id]: { ok: true, text: t(`connect.done.${id}`) } }));
      } else {
        setSaid(s => ({ ...s, [id]: { ok: false, text: reason(body.code, body.error || String(response.status)) } }));
        reload();
      }
    } catch (e) { generation.current++; setSaid(s => ({ ...s, [id]: { ok: false, text: (e as Error).message } })); }
    finally { busyRef.current = false; setBusy(null); }
  };
  return <main className="dash connect">
    <h1>{t('connect.title')}</h1>
    <p className="connect-lead">{t('connect.lead')}</p>
    {status.blocked && <p className="connect-problem" role="alert">{t(`connect.blocked.${status.blocked}`)}</p>}
    <ul className="connect-clients">{status.clients.map(c => {
      const note = said[c.id];
      return <li key={c.id} data-client={c.id} data-state={c.state}>
        <div className="connect-body">
          <h2>{NAMES[c.id]}<span className="badge connect-state">{t(`connect.state.${c.state}`)}</span></h2>
          <p className="connect-path">{c.path}</p>
          {c.state === 'outdated' && <p className="connect-note">{t('connect.outdated')}</p>}
          {note?.ok && <p className="connect-note connect-done" role="status">{note.text}</p>}
          {/* The file's own problem stays on screen; a refused press adds its reason only when it says something else. */}
          {c.state === 'error' && <p className="connect-problem" role="alert">{reason(c.code, c.code ?? '')}</p>}
          {note && !note.ok && note.text !== reason(c.code, '') && <p className="connect-problem" role="alert">{note.text}</p>}
        </div>
        {c.state === 'error'
          ? <button type="button" className="btn-secondary" disabled={loading || busy !== null} onClick={recheck}>{t('connect.recheck')}</button>
          : <button type="button" className={c.state === 'current' ? 'btn-secondary' : 'btn-ink'} disabled={loading || busy !== null || status.blocked !== null} onClick={() => void register(c.id)}>{t(busy === c.id ? 'connect.writing' : ACTION[c.state])}</button>}
      </li>;
    })}</ul>
    {failure && <p className="connect-problem" role="alert">{failure.detail}</p>}
    {!status.blocked && <details className="connect-manual"><summary>{t('connect.manual')}</summary>
      <p>{t('connect.manual.note')}</p>
      <pre>{JSON.stringify({ mcpServers: { bragi: status.entry } }, null, 2)}</pre>
    </details>}
  </main>;
}
