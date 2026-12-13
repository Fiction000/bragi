import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';
import { BrandEmblem } from './brand-mark';
import { BragiIcon, type BragiIconName } from './icons';
import { getLang, t, tLabel, tOptional } from './i18n';
import { WebhooksSection } from './webhooks-settings';
import './onboarding.css';

type Channel = { id: string; label: string; kind: string; active: boolean };
type Places = { workspace: string; channels: Channel[]; copies: { id: string; label: string; adapter: string; catalog: string | null }[]; branch: string | null; commit: boolean };
type Agent = { id: string; name: string; detected: boolean; mcp: string; skill: string; delegates?: { id: string; state: string }[] };
type Report = { rows: Agent[]; checks?: { id: string; status: string }[] };
const label = (key: string) => tLabel('hub', key);
const fresh = { kind: 'notes', folder: '', file: '', label: '' };

const isAgentReady = (row: Agent) => {
  const mcpReady = row.delegates ? row.delegates.length > 0 && row.delegates.every(d => d.state === 'current') : row.mcp === 'current';
  return mcpReady && row.skill === 'current';
};

const channelIcon = (kind: string): BragiIconName => {
  if (kind === 'blog') return 'ch-site';
  if (kind === 'notes') return 'ch-sns';
  if (kind === 'json' || kind === 'xcstrings') return 'ui-copy';
  return 'setup-folder';
};

async function request<T>(action: string, workspace?: string, fields: object = {}): Promise<T> {
  const response = await fetch('/api/setup/integrations', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action, workspace, lang: getLang(), ...fields }) });
  const data = await response.json();
  if (!response.ok) throw new Error(tOptional('setup.err.' + data.code) ?? tOptional('hub.' + data.code) ?? t('hub.invalid'));
  return data;
}

function desktopPicker() {
  return (window as unknown as { bragiDesktop?: { chooseFolder?: () => Promise<string | null> } }).bragiDesktop?.chooseFolder;
}

function Folder({ value, change, inputRef }: { value: string; change: (value: string) => void; inputRef?: RefObject<HTMLInputElement | null> }) {
  const choose = desktopPicker();
  return <div className="hub-folder"><label>{t('hub.folder')}<input ref={inputRef} value={value} onChange={e => change(e.target.value)} /></label>
    {choose && <button type="button" className="btn-secondary" onClick={async () => { const path = await choose(); if (path) change(path); }}>{t('hub.pick')}</button>}
  </div>;
}

function FinishRow({ children }: { children: React.ReactNode }) {
  return <details><summary>{t('hub.notify')}</summary><p>{t('hub.hookNote')}</p>{children}</details>;
}

const BEATS: { num: string; icon: BragiIconName; titleKey: 'hub.beat.1.title' | 'hub.beat.2.title' | 'hub.beat.3.title'; bodyKey: 'hub.beat.1.body' | 'hub.beat.2.body' | 'hub.beat.3.body' }[] = [
  { num: '01', icon: 'agent-ci', titleKey: 'hub.beat.1.title', bodyKey: 'hub.beat.1.body' },
  { num: '02', icon: 'edit-pen', titleKey: 'hub.beat.2.title', bodyKey: 'hub.beat.2.body' },
  { num: '03', icon: 'ledger', titleKey: 'hub.beat.3.title', bodyKey: 'hub.beat.3.body' },
];

export default function Onboarding({ initial }: { initial: boolean }) {
  const [places, setPlaces] = useState<Places>();
  const [report, setReport] = useState<Report>();
  const [webhookCount, setWebhookCount] = useState<number>(0);
  const [form, setForm] = useState(fresh);
  const [commit, setCommit] = useState(false);
  const [busy, setBusy] = useState(false);
  const [initialStarted, setInitialStarted] = useState(false);
  const startedWorkspaceRef = useRef<string | undefined>(undefined);
  const altDetailsRef = useRef<HTMLDetailsElement | null>(null);
  const altInputRef = useRef<HTMLInputElement | null>(null);
  const pending = useRef(false);
  const [message, setMessage] = useState({ section: '', error: false, text: '' });
  const copy = ['json', 'xcstrings'].includes(form.kind);
  const handleWebhookCount = useCallback((count: number) => setWebhookCount(count), []);

  const run = async (section: string, work: () => Promise<string | void>, progress = t('hub.busy')) => {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setMessage({ section, error: false, text: progress });
    try { setMessage({ section, error: false, text: await work() || '' }); }
    catch (error) { setMessage({ section, error: true, text: error instanceof Error && !(error instanceof TypeError) ? error.message : t('hub.invalid') }); }
    finally { pending.current = false; setBusy(false); }
  };
  const status = (section: string) => message.section === section && message.text && <p role={message.error ? 'alert' : 'status'}>{message.text}</p>;
  const reload = async (resetReturn = false) => {
    const list = await request<Places>('list');
    setPlaces(list);
    if (resetReturn || !list.branch) setCommit(Boolean(list.branch && list.commit));
    return list.workspace;
  };
  const load = () => run('load', async () => {
    const workspace = await reload(true);
    setReport(await request<Report>('agents', workspace));
  });

  useEffect(() => {
    if (!initial) {
      void load();
      return;
    }
    let live = true;
    request<Report>('agents')
      .then(result => { if (live) setReport(result); })
      .catch(() => { /* Quiet fallback when agent discovery is unavailable */ });
    return () => { live = false; };
  }, [initial]);

  const action = (name: string, fields?: object) => request(name, places?.workspace ?? startedWorkspaceRef.current, fields);

  const ensureStarted = async () => {
    if (startedWorkspaceRef.current) return startedWorkspaceRef.current;
    const started = await request<{ workspace: string }>('start', undefined, { folder: '' });
    startedWorkspaceRef.current = started.workspace;
    setInitialStarted(true);
    return started.workspace;
  };

  const startWithSample = () => run('start', async () => {
    const workspace = await ensureStarted();
    const result = await request<{ url: string }>('sample', workspace);
    location.assign(result.url);
  });

  const connectInitialAgent = (client: string) => run('agents', async () => {
    const workspace = await ensureStarted();
    const result = await request<Report>('connect', workspace, { client });
    setReport(result);
    const row = result.rows.find(r => r.id === client);
    if (row) {
      if (!isAgentReady(row)) throw new Error(t('hub.partial'));
      return t('hub.connected', { name: row.name });
    }
  }, t('hub.connecting'));

  const pickLocalFolder = async () => {
    const choose = desktopPicker();
    if (choose) {
      const path = await choose();
      if (path) setForm(f => ({ ...f, folder: path }));
    }
    if (altDetailsRef.current) altDetailsRef.current.open = true;
    queueMicrotask(() => altInputRef.current?.focus());
  };

  const check = (client?: string) => run('agents', async () => {
    const result = await request<Report>(client ? 'connect' : 'doctor', places?.workspace, { client });
    setReport(result);
    const row = result.rows.find(r => r.id === client);
    if (row) {
      if (!isAgentReady(row)) throw new Error(t('hub.partial'));
      return t('hub.connected', { name: row.name });
    }
  }, client ? t('hub.connecting') : t('hub.busy'));

  const remove = (id: string, name: string, isCopy = false) => {
    if (window.confirm(t('hub.confirm', { name }))) void run('channels', async () => { await action(isCopy ? 'removeCopy' : 'remove', { id }); await reload(); });
  };

  const detectedAgents = (report?.rows.filter(r => r.detected && !r.delegates && r.mcp !== 'unavailable') ?? []).slice(0, 2);
  const totalChannels = places ? places.channels.length + places.copies.length : 0;
  const connectedAgentCount = report?.rows.filter(isAgentReady).length ?? 0;
  const detectedAgentCount = report?.rows.filter(r => r.detected).length ?? 0;

  return <main className="hub">
    <header className="hub-head">
      <div className="hub-brand">
        <span className="hub-mark"><BrandEmblem size={20} tone="ink" /></span>
        <span className="hub-brand-name">Bragi</span>
      </div>
      <div className="hub-head-right">
        {initial && <span className="hub-meta">{t('hub.initial.meta')}</span>}
        <a href={initial ? '#/' : '#/settings'}>‹ {t(initial ? 'setup.back' : 'settings.title')}</a>
      </div>
    </header>

    {initial ? (
      <div className="hub-initial">
        <h1>{t('hub.initial.headline')}</h1>
        <p className="hub-hero-lead">{t('hub.initial.lead')}</p>

        <ol className="hub-beats" aria-label={t('hub.beats.aria')}>
          {BEATS.map((beat, idx) => (
            <li key={beat.num} className="hub-beat-item">
              <div className="hub-beat-card">
                <div className="hub-card-top">
                  <span className="hub-step-num">{beat.num}</span>
                  <span className="hub-icon-tile"><BragiIcon name={beat.icon} size={16} /></span>
                </div>
                <strong className="hub-beat-title">{t(beat.titleKey)}</strong>
                <p className="hub-beat-body">{t(beat.bodyKey)}</p>
              </div>
              {idx < BEATS.length - 1 && <span className="hub-step-arrow" aria-hidden="true">→</span>}
            </li>
          ))}
        </ol>

        <div className="hub-cta-box">
          <div className="hub-cta-row">
            <button type="button" className="btn-primary hub-btn-icon" disabled={busy} onClick={() => void startWithSample()}>
              <BragiIcon name="editor-done" size={15} />
              <span>{t('hub.cta.sample')} →</span>
            </button>
            <a className="btn-secondary hub-btn-icon" href="#/copy-demo">
              <BragiIcon name="ui-copy" size={15} />
              <span>{t('hub.cta.copyDemo')}</span>
            </a>
          </div>
          <p className="hub-cta-note">{t('hub.cta.note')}</p>
          {status('start')}
        </div>

        <section className="hub-connect-section">
          <p className="hub-connect-heading">{t('hub.connect.heading')}</p>
          <div className="hub-connect-grid">
            {detectedAgents.length > 0 ? detectedAgents.map(agent => {
              const ready = isAgentReady(agent);
              return (
                <div className="hub-connect-card" key={agent.id} data-agent-card={agent.id}>
                  <div className="hub-card-top">
                    <span className="hub-card-icon"><BragiIcon name="setup-agent" size={16} /></span>
                    <span className="hub-card-badge is-brass">
                      <span className="hub-dot is-on" aria-hidden="true" />
                      {t(ready ? 'hub.current' : 'hub.found')}
                    </span>
                  </div>
                  <strong className="hub-connect-title">{agent.name}</strong>
                  <p className="hub-connect-desc">{t('hub.connect.agentDesc')}</p>
                  {ready ? (
                    <span className="hub-card-done"><BragiIcon name="editor-done" size={14} />{t('hub.current')}</span>
                  ) : (
                    <button type="button" className="hub-card-action" disabled={busy} onClick={() => void connectInitialAgent(agent.id)}>
                      {t('hub.connect.oneClick')} →
                    </button>
                  )}
                </div>
              );
            }) : (
              <div className="hub-connect-card is-quiet" data-agent-fallback="true">
                <div className="hub-card-top">
                  <span className="hub-card-icon"><BragiIcon name="setup-agent" size={16} /></span>
                  <span className="hub-card-badge">{t('hub.connect.fallbackMeta')}</span>
                </div>
                <strong className="hub-connect-title">{t('hub.connect.fallbackTitle')}</strong>
                <p className="hub-connect-desc">{t('hub.connect.fallbackDesc')}</p>
              </div>
            )}

            <div className="hub-connect-card" data-local-folder-card="true">
              <div className="hub-card-top">
                <span className="hub-card-icon"><BragiIcon name="setup-folder" size={16} /></span>
                <span className="hub-card-badge">{t('hub.connect.localMeta')}</span>
              </div>
              <strong className="hub-connect-title">{t('hub.connect.localTitle')}</strong>
              <p className="hub-connect-desc">{t('hub.connect.localDesc')}</p>
              <button type="button" className="hub-card-action" disabled={busy} onClick={() => void pickLocalFolder()}>
                {t('hub.connect.pickFolder')} →
              </button>
            </div>
          </div>
          {status('agents')}
          {initialStarted && (
            <p className="hub-continue-row">
              <button type="button" className="hub-card-action" onClick={() => location.reload()}>
                {t('hub.connect.openSetup')} →
              </button>
            </p>
          )}
        </section>

        <footer className="hub-initial-footer">
          <p className="hub-default-path">
            {t('hub.footer.default')} <code>~/Documents/Bragi</code> {t('hub.footer.auto')}
          </p>
          <details className="hub-alt-folder" ref={altDetailsRef}>
            <summary>{t('hub.footer.other')}</summary>
            <form onSubmit={e => {
              e.preventDefault();
              void run('alt', async () => {
                await action('start', { folder: form.folder.trim() });
                location.reload();
              });
            }}>
              <p>{t('hub.intro')}</p>
              <Folder value={form.folder} change={folder => setForm({ ...form, folder })} inputRef={altInputRef} />
              <p>{t('hub.default')}</p>
              <button className="btn-secondary" disabled={busy}>{t('hub.start')}</button>
              {status('alt')}
            </form>
          </details>
        </footer>
      </div>
    ) : (
      <>
        <h1>{t('hub.title')}</h1>
        {status('load')}
        {message.section === 'load' && message.error && <button className="btn-secondary" onClick={load}>{t('action.retry')}</button>}
        {places && <>
          <ol className="hub-flow" aria-label={t('hub.flow.aria')}>
            <li className="hub-flow-item">
              <div className="hub-flow-card">
                <div className="hub-card-top">
                  <span className="hub-step-num">01</span>
                  <span className="hub-card-icon"><BragiIcon name="setup-folder" size={17} /></span>
                </div>
                <strong className="hub-flow-title">{t('hub.flow.1.title')}</strong>
                <p className="hub-flow-detail">{t('hub.flow.1.count', { n: totalChannels })}</p>
                <p className="hub-flow-sub">{t('hub.flow.1.note')}</p>
              </div>
              <span className="hub-step-arrow" aria-hidden="true">→</span>
            </li>
            <li className="hub-flow-item">
              <div className="hub-flow-card">
                <div className="hub-card-top">
                  <span className="hub-step-num">02</span>
                  <span className="hub-card-icon"><BragiIcon name="setup-agent" size={17} /></span>
                </div>
                <strong className="hub-flow-title">{t('hub.flow.2.title')}</strong>
                {report ? (
                  <>
                    <p className="hub-flow-detail">{connectedAgentCount > 0 ? t('hub.flow.2.connected', { n: connectedAgentCount }) : t('hub.flow.2.none')}</p>
                    <p className="hub-flow-sub">{t('hub.flow.2.detected', { n: detectedAgentCount })}</p>
                  </>
                ) : (
                  <p className="hub-flow-detail">{t('hub.flow.2.checking')}</p>
                )}
              </div>
              <span className="hub-step-arrow" aria-hidden="true">→</span>
            </li>
            <li className="hub-flow-item">
              <div className="hub-flow-card">
                <div className="hub-card-top">
                  <span className="hub-step-num">03</span>
                  <span className="hub-card-icon"><BragiIcon name="setup-return" size={17} /></span>
                </div>
                <strong className="hub-flow-title">{t('hub.flow.3.title')}</strong>
                <p className="hub-flow-detail">{places.branch && places.commit ? t('hub.flow.3.git', { branch: places.branch }) : t('hub.flow.3.write')}</p>
                <p className="hub-flow-sub">{webhookCount > 0 ? t('hub.flow.3.webhooks', { n: webhookCount }) : t('hub.flow.3.noWebhooks')}</p>
              </div>
            </li>
          </ol>

          <section>
            <h2 className="hub-sec-heading"><BragiIcon name="setup-folder" size={17} className="hub-sec-icon" />{t('hub.channels')}</h2>
            <p>{t('hub.lead')}</p>
            {places.channels.map(c => <div className="hub-line" key={c.id}>
              <div className="hub-line-main">
                <span className="hub-row-icon"><BragiIcon name={channelIcon(c.kind)} size={16} /></span>
                <div><strong>{c.label}</strong><small>{label(c.kind)}</small></div>
              </div>
              {c.active ? <span className="hub-active-badge"><span className="hub-dot is-on" aria-hidden="true" />{t('hub.active')}</span> : <div className="hub-actions">
                <button disabled={busy} onClick={() => run('channels', async () => { await action('open', { id: c.id }); location.reload(); })}>{t('hub.open')}</button>
                {c.kind !== 'home' && <button disabled={busy} onClick={() => remove(c.id, c.label)}>{t('hub.remove')}</button>}
              </div>}
            </div>)}
            {places.copies.map(c => <div className="hub-line" key={c.id}>
              <div className="hub-line-main">
                <span className="hub-row-icon"><BragiIcon name="ui-copy" size={16} /></span>
                <div><strong>{c.label}</strong><small>{label(c.adapter)}</small></div>
              </div>
              <div className="hub-actions"><a href={c.catalog ? '#/copy/' + c.catalog : '#/copy'}>{t('hub.copy')}</a><button disabled={busy} onClick={() => remove(c.id, c.label, true)}>{t('hub.remove')}</button></div>
            </div>)}
            <details><summary>+ {t('hub.add')}</summary>
              <form onSubmit={e => { e.preventDefault(); void run('channels', async () => {
                await action('add', { ...form, folder: form.folder.trim(), file: form.file.trim() });
                setForm(fresh); await reload(); return t('hub.saved');
              }, t('save.saving')); }}>
                <fieldset disabled={busy}>
                  <label>{t('hub.kind')}<select value={form.kind} onChange={e => setForm({ ...fresh, kind: e.target.value })}>
                    {['notes', 'blog', 'xcstrings', 'json'].map(k => <option key={k} value={k}>{label(k)}</option>)}
                  </select></label>
                  <label>{t('hub.label')}<input required maxLength={80} value={form.label} onChange={e => setForm({ ...form, label: e.target.value })} /></label>
                  <Folder value={form.folder} change={folder => setForm({ ...form, folder })} />
                  {form.kind === 'notes' && <p>{t('hub.auto')}</p>}
                  {copy && <label>{t('hub.file')}<input required value={form.file} onChange={e => setForm({ ...form, file: e.target.value })} /></label>}
                  <button className="btn-secondary">{t('hub.save')}</button>
                </fieldset>
              </form>
            </details>{status('channels')}
          </section>

          <section>
            <h2 className="hub-sec-heading"><BragiIcon name="setup-agent" size={17} className="hub-sec-icon" />{t('hub.agents')}</h2>
            <p>{t('hub.agentNote')}</p>
            {report?.rows.map(r => {
              const ready = isAgentReady(r);
              return <div className="hub-line" key={r.id}>
                <div className="hub-line-main">
                  <span className="hub-row-icon"><BragiIcon name="agent-ci" size={16} /></span>
                  <div>
                    <strong>{r.name}</strong> <span>{t(r.detected ? 'hub.found' : 'hub.missing')}</span>
                    <small className={ready ? 'hub-agent-meta is-ready' : 'hub-agent-meta'}>
                      <span className={ready ? 'hub-dot is-on' : 'hub-dot'} aria-hidden="true" />
                      <span>MCP · {label(r.mcp)}</span> <span>{t('hub.skill')} · {label(r.skill)}</span>
                    </small>
                    {r.delegates?.map(d => <small key={d.id}>{report.rows.find(row => row.id === d.id)?.name ?? d.id} · {label(d.state)}</small>)}
                  </div>
                </div>
                <button className="btn-secondary hub-btn-icon" disabled={busy || !r.detected || r.mcp === 'unavailable' || r.delegates?.length === 0 || ready} onClick={() => check(r.id)}>
                  {ready && <BragiIcon name="editor-done" size={14} />}
                  <span>{t(ready ? 'hub.current' : 'hub.connect')}</span>
                </button>
              </div>;
            })}
            <button className="btn-secondary" disabled={busy} onClick={() => check()}>{t('hub.doctor')}</button>
            {status('agents')}
            {report?.checks && <ul className="hub-checks" role="status">{report.checks.map(c => <li key={c.id} data-status={c.status}>{label(c.id)} · {label(c.status)}</li>)}</ul>}
          </section>

          <section>
            <h2 className="hub-sec-heading"><BragiIcon name="setup-return" size={17} className="hub-sec-icon" />{t('hub.finish')}</h2>
            <fieldset disabled={busy}>
              <label className="hub-choice"><input type="radio" name="commit" checked={!commit} onChange={() => setCommit(false)} />{t('hub.write')}</label>
              {places.branch ? <label className="hub-choice"><input type="radio" name="commit" checked={commit} onChange={() => setCommit(true)} />{t('hub.git', { branch: places.branch })}</label> : <p>{t('hub.gitNote')}</p>}
              <div className="hub-actions">
                <button className="btn-secondary" onClick={() => run('finish', async () => { await action('test', { commit }); return t('hub.tested'); })}>{t('hub.test')}</button>
                <button className="btn-secondary" disabled={commit === places.commit} onClick={() => run('finish', async () => { await action('return', { commit }); await reload(); return t('hub.saved'); }, t('save.saving'))}>{t('hub.save')}</button>
              </div>
            </fieldset>{status('finish')}
            <WebhooksSection finishWorkspace={places.workspace} Row={FinishRow} onCount={handleWebhookCount} />
          </section>

          <section className="hub-lesson">
            <p>{t('hub.lesson')}</p>
            <div className="hub-actions">
              <button className="btn-primary" disabled={busy} onClick={() => run('sample', async () => { const result = await request<{ url: string }>('sample', places.workspace); location.assign(result.url); })}>{t('hub.sample')} →</button>
              <a href="#/">{t('hub.dashboard')}</a>
            </div>{status('sample')}
          </section>
        </>}
      </>
    )}
  </main>;
}
