// Two parts of Settings for agents that run on their own: the local HTTP MCP address (collapsed behind a disclosure
// showing the endpoint inline, token left as a placeholder), and the webhook endpoints of the outbox (tactile switches,
// custom monochrome ink checkboxes, and collapsible add form). A saved URL works like a key: never sent back or shown.
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { t, type MessageKey } from './i18n';
import { copyTextToClipboard } from './clipboard';
import { Fold } from './fold';

export const MCP_HTTP_URL = 'http://127.0.0.1:4328/mcp';
const SNIPPET = JSON.stringify({ mcpServers: { bragi: { type: 'http', url: MCP_HTTP_URL, headers: { Authorization: 'Bearer <BRAGI_MCP_TOKEN>' } } } }, null, 2);
const EVENTS = ['review.requested', 'doc.finalized', 'proposal.accepted', 'proposal.rejected', 'copy.submitted', 'copy.review_requested'] as const;
const MASK = '••••••••';

type Endpoint = { endpoint_id: string; name: string; event_types: string[]; enabled: boolean; legacy_v1: boolean; has_url: boolean; has_signing_secret: boolean; allowed_host?: string };
type Outbox = Record<'pending' | 'sending' | 'retry' | 'sent' | 'dead', number>;
type Webhooks = { endpoints: Endpoint[]; outbox: Outbox };

const ChevronIcon = () => <svg className="settings-fold-chev" width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false"><path d="M4 6.25 8 10.25l4-4" /></svg>;
const PlusIcon = () => <svg className="settings-plus-icon" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false"><path d="M8 3.25v9.5M3.25 8h9.5" /></svg>;
const CheckGlyph = () => <svg className="bragi-check-icon" width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false"><path d="M3.2 8.4 6.5 11.7 12.8 4.6" /></svg>;

export function HttpMcpSection() {
  const [open, setOpen] = useState(false);
  const [copy, setCopy] = useState<'idle' | 'copied' | 'failed'>('idle');
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const mounted = useRef(true);
  useEffect(() => () => { mounted.current = false; clearTimeout(timer.current); }, []);
  const onCopy = async () => {
    const ok = await copyTextToClipboard(SNIPPET);
    if (!mounted.current) return;
    clearTimeout(timer.current);
    setCopy(ok ? 'copied' : 'failed');
    timer.current = setTimeout(() => setCopy('idle'), 2500);
  };
  return <div className="settings-fold" data-testid="http-mcp">
    <button type="button" className="settings-fold-toggle" aria-expanded={open} data-testid="http-mcp-toggle" onClick={() => setOpen(v => !v)}>
      <ChevronIcon />
      <span>{t('settings.httpMcp.title')}</span>
      <code className="settings-fold-code">{MCP_HTTP_URL}</code>
    </button>
    <Fold open={open} className="settings-fold-body">
      <div className="settings-http-inner">
        <p className="settings-sub">{t('settings.httpMcp.lead')}</p>
        <dl className="settings-facts">
          <dt>{t('settings.httpMcp.url')}</dt><dd><code>{MCP_HTTP_URL}</code></dd>
          <dt>{t('settings.httpMcp.start')}</dt><dd><code>bragi-mcp --http</code></dd>
        </dl>
        <p className="settings-sub">{t('settings.httpMcp.token')}</p>
        <pre className="settings-snippet" tabIndex={0}>{SNIPPET}</pre>
        <div className="settings-mcp-prompt-actions">
          <button type="button" className="btn-secondary" data-testid="copy-http-mcp" onClick={() => void onCopy()}>{t('settings.httpMcp.copy')}</button>
          {copy !== 'idle' && <span className={`settings-copy-status${copy === 'failed' ? ' is-failed' : ''}`} role="status">{t(copy === 'copied' ? 'settings.httpMcp.copied' : 'settings.httpMcp.copyFailed')}</span>}
        </div>
      </div>
    </Fold>
  </div>;
}

export function WebhooksSection({ Row, canRegister = true, finishWorkspace, onCount, onAvailable }: { finishWorkspace?: string; Row: (p: { id: string; title: string; children: React.ReactNode }) => React.ReactElement; canRegister?: boolean; onCount?: (count: number) => void; onAvailable?: (available: boolean) => void }) {
  const [data, setData] = useState<Webhooks | null>(null);
  const [absent, setAbsent] = useState(false);
  const [busy, setBusy] = useState(false);
  const [formOpen, setFormOpen] = useState(Boolean(finishWorkspace));
  // Set before the first await: a second click in the same moment (before `busy` renders) sends nothing.
  const sending = useRef(false);
  const [said, setSaid] = useState<{ ok: boolean; text: string } | null>(null);
  const [form, setForm] = useState({ name: finishWorkspace ? 'bragi-finish' : '', url: '', signingSecret: '', allowHttpsHost: false, eventTypes: [finishWorkspace ? 'doc.finalized' : 'review.requested'] as string[] });
  useEffect(() => {
    let live = true;
    fetch('/api/webhooks').then(async r => {
      if (!live) return;
      if (r.status === 404) { setAbsent(true); onAvailable?.(false); }
      else if (r.ok) { const answer = await r.json(); if (live) { setData(answer); onAvailable?.(true); } }
    }).catch(() => {});
    return () => { live = false; };
  }, [onAvailable]);
  useEffect(() => {
    if (data) onCount?.(data.endpoints.filter(e => e.enabled).length);
  }, [data, onCount]);
  if (absent || !data) return null;
  const send = async (url: string, body: unknown, done?: (answer: Webhooks & { replayed?: number }) => string) => {
    if (sending.current) return false;
    sending.current = true; setBusy(true); setSaid(null);
    try {
      const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(finishWorkspace ? { ...body as object, finishWorkspace } : body) });
      const answer = await r.json().catch(() => ({}));
      if (!r.ok) { setSaid({ ok: false, text: finishWorkspace ? t('hub.webhook') : typeof answer.error === 'string' ? answer.error : String(r.status) }); return false; }
      setData({ endpoints: answer.endpoints, outbox: answer.outbox });
      if (done) setSaid({ ok: true, text: done(answer) });
      return true;
    } catch (e) { setSaid({ ok: false, text: (e as Error).message }); return false; }
    finally { sending.current = false; setBusy(false); }
  };
  const testFinish = async (id: string) => {
    if (sending.current) return;
    sending.current = true; setBusy(true); setSaid(null);
    try {
      const r = await fetch('/api/setup/integrations', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action: 'testWebhook', id, workspace: finishWorkspace }) });
      setSaid({ ok: r.ok, text: t(r.ok ? 'hub.checked' : 'hub.webhook') });
    } catch { setSaid({ ok: false, text: t('hub.webhook') }); }
    finally { sending.current = false; setBusy(false); }
  };
  const save = async (e: FormEvent) => {
    e.preventDefault();
    const { url, signingSecret, ...rest } = form;
    if (finishWorkspace) {
      const existing = data.endpoints.find(e => e.name === rest.name.trim());
      if (existing) { setSaid({ ok: false, text: t('hub.duplicate') }); return; }
    }
    // Only what was sent is cleared: a URL or secret typed again while saving stays in its field.
    if (await send('/api/webhooks', { ...rest, ...(url ? { url } : {}), ...(signingSecret ? { signingSecret } : {}) }, () => t('settings.webhooks.saved'))) {
      setForm(f => ({ ...f, ...(finishWorkspace && { name: '' }), url: f.url === url ? '' : f.url, signingSecret: f.signingSecret === signingSecret ? '' : f.signingSecret }));
    }
  };
  const toggleEvent = (event: string) => setForm(f => ({ ...f, eventTypes: f.eventTypes.includes(event) ? f.eventTypes.filter(x => x !== event) : [...f.eventTypes, event] }));
  const waiting = data.outbox.pending + data.outbox.retry + data.outbox.sending;
  const known = data.endpoints.some(e => e.name === form.name.trim());
  const addForm = <form className="settings-webhook-form" onSubmit={e => void save(e)} data-testid="webhook-form" autoComplete="off">
    {finishWorkspace && <p className="settings-mcp-prompt-title">{t('hub.newHook')}</p>}
    <div className="settings-webhook-grid">
      <label className="settings-field-label" htmlFor="webhook-name-input">{t('settings.webhooks.name')}</label>
      <input id="webhook-name-input" className="settings-input" name="name" value={form.name} placeholder={t('settings.webhooks.namePlaceholder')} maxLength={64} required onChange={e => setForm(f => ({ ...f, name: e.target.value }))} />

      <label className="settings-field-label" htmlFor="webhook-url-input">{t('settings.webhooks.url')}</label>
      <input id="webhook-url-input" className="settings-input" name="url" type="password" autoComplete="off" spellCheck={false} value={form.url} placeholder={!finishWorkspace && known ? t('settings.webhooks.urlKeep') : 'http://127.0.0.1:…'} required={Boolean(finishWorkspace) || !known} onChange={e => setForm(f => ({ ...f, url: e.target.value }))} />

      <label className="settings-field-label" htmlFor="webhook-secret-input">{t('settings.webhooks.secret')}</label>
      <input id="webhook-secret-input" className="settings-input" name="signingSecret" type="password" autoComplete="off" spellCheck={false} value={form.signingSecret} onChange={e => setForm(f => ({ ...f, signingSecret: e.target.value }))} />

      {!finishWorkspace && <>
        <span className="settings-field-label" id="webhook-events-label">{t('settings.webhooks.events')}</span>
        <div className="settings-events" role="group" aria-labelledby="webhook-events-label">
          {EVENTS.map(ev => <label key={ev} className="bragi-check">
            <input type="checkbox" checked={form.eventTypes.includes(ev)} onChange={() => toggleEvent(ev)} />
            <span className="bragi-check-box" aria-hidden="true"><CheckGlyph /></span>
            <span>{t(`settings.webhooks.event.${ev}` as MessageKey)}</span>
          </label>)}
        </div>
      </>}

      <span className="settings-field-label settings-field-spacer" aria-hidden="true" />
      <label className="bragi-check">
        <input type="checkbox" name="allowHttpsHost" checked={form.allowHttpsHost} onChange={e => setForm(f => ({ ...f, allowHttpsHost: e.target.checked }))} />
        <span className="bragi-check-box" aria-hidden="true"><CheckGlyph /></span>
        <span>{t('settings.webhooks.allowHost')}</span>
      </label>

      <span className="settings-field-label settings-field-spacer" aria-hidden="true" />
      <div className="settings-webhook-submit">
        <button type="submit" className="btn-primary settings-key-save" disabled={busy || form.eventTypes.length === 0}>{t('settings.webhooks.save')}</button>
      </div>
    </div>
  </form>;

  return <Row id="webhooks" title={t('settings.webhooks.title')}>
    {data.endpoints.length > 0 && <ul className="settings-clients" data-testid="webhook-endpoints">{data.endpoints.map(e => <li key={e.endpoint_id} data-endpoint={e.name}>
      <div className="settings-client-line">
        <span className="settings-webhook-main">
          <span className="settings-client-name">{e.name}</span>
          <span className="settings-sub settings-webhook-meta">
            <span data-testid="webhook-url-mask">{e.has_url ? MASK : '—'}</span>
            <span>{t(e.enabled ? 'settings.webhooks.on' : 'settings.webhooks.off')}</span>
            {e.has_signing_secret && <span>{t('settings.webhooks.signed')}</span>}
            {e.allowed_host && <span>{t('settings.webhooks.host', { host: e.allowed_host })}</span>}
            {e.event_types.map(ev => <span key={ev}>{t(`settings.webhooks.event.${ev}` as MessageKey)}</span>)}
          </span>
        </span>
        <span className="settings-client-actions">
          {finishWorkspace && e.enabled && e.event_types.includes('doc.finalized') && <button type="button" className="btn-secondary" disabled={busy} onClick={() => void testFinish(e.endpoint_id)}>{t('hub.testWebhook')}</button>}
          <label className="bragi-switch" title={t(e.enabled ? 'settings.webhooks.turnOff' : 'settings.webhooks.turnOn')}>
            <input type="checkbox" role="switch" checked={e.enabled} disabled={busy} aria-label={t('settings.webhooks.toggleAria', { name: e.name })} onChange={() => void send(`/api/webhooks/${e.endpoint_id}/toggle`, { enabled: !e.enabled })} />
            <span className="bragi-switch-track" aria-hidden="true" />
          </label>
        </span>
      </div>
    </li>)}</ul>}
    {data.endpoints.length === 0 && <p className="settings-sub" data-testid="webhooks-none">{t('settings.webhooks.none')}</p>}
    {(waiting > 0 || data.outbox.dead > 0) && <div className="settings-mcp-prompt-actions" data-testid="webhook-outbox">
      {waiting > 0 && <span className="settings-sub">{t('settings.webhooks.waiting', { n: waiting })}</span>}
      {data.outbox.dead > 0 && <><span className="settings-sub" data-testid="webhook-dead">{t('settings.webhooks.dead', { n: data.outbox.dead })}</span>
        <button type="button" className="btn-secondary" disabled={busy} onClick={() => void send('/api/webhooks/replay', { allDead: true }, a => t('settings.webhooks.replayed', { n: a.replayed ?? 0 }))}>{t('settings.webhooks.replay')}</button></>}
    </div>}
    {canRegister && (finishWorkspace
      ? addForm
      : <div className="settings-add-hook-wrap">
        <button type="button" className="btn-secondary settings-add-hook" data-testid="webhook-add-toggle" aria-expanded={formOpen} onClick={() => setFormOpen(v => !v)}>
          <PlusIcon />
          <span>{t(formOpen ? 'action.close' : 'settings.webhooks.add')}</span>
        </button>
        <Fold open={formOpen} className="settings-fold-body">{addForm}</Fold>
      </div>)}
    {said && <p className={said.ok ? 'settings-note' : 'settings-problem'} role={said.ok ? 'status' : 'alert'} data-testid="webhook-said">{said.text}</p>}
  </Row>;
}
