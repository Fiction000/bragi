import { useEffect, useRef, useState } from 'react';
import { BrandEmblem } from './brand-mark';
import { getLang, t, tLabel, tOptional } from './i18n';
import { WebhooksSection } from './webhooks-settings';
import './onboarding.css';

type Channel = { id: string; label: string; kind: string; active: boolean };
type Places = { workspace: string; channels: Channel[]; copies: { id: string; label: string; adapter: string; catalog: string | null }[]; branch: string | null; commit: boolean };
type Agent = { id: string; name: string; detected: boolean; mcp: string; skill: string; delegates?: { id: string; state: string }[] };
type Report = { rows: Agent[]; checks?: { id: string; status: string }[] };
const label = (key: string) => tLabel('hub', key);
const fresh = { kind: 'notes', folder: '', file: '', label: '' };

async function request<T>(action: string, workspace?: string, fields: object = {}): Promise<T> {
  const response = await fetch('/api/setup/integrations', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action, workspace, lang: getLang(), ...fields }) });
  const data = await response.json();
  if (!response.ok) throw new Error(tOptional('setup.err.' + data.code) ?? tOptional('hub.' + data.code) ?? t('hub.invalid'));
  return data;
}

function Folder({ value, change }: { value: string; change: (value: string) => void }) {
  const choose = (window as unknown as { bragiDesktop?: { chooseFolder?: () => Promise<string | null> } }).bragiDesktop?.chooseFolder;
  return <div className="hub-folder"><label>{t('hub.folder')}<input value={value} onChange={e => change(e.target.value)} /></label>
    {choose && <button type="button" className="btn-secondary" onClick={async () => { const path = await choose(); if (path) change(path); }}>{t('hub.pick')}</button>}
  </div>;
}

function FinishRow({ children }: { children: React.ReactNode }) {
  return <details><summary>{t('hub.notify')}</summary><p>{t('hub.hookNote')}</p>{children}</details>;
}

export default function Onboarding({ initial }: { initial: boolean }) {
  const [places, setPlaces] = useState<Places>();
  const [report, setReport] = useState<Report>();
  const [form, setForm] = useState(fresh);
  const [commit, setCommit] = useState(false);
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  const [message, setMessage] = useState({ section: '', error: false, text: '' });
  const copy = ['json', 'xcstrings'].includes(form.kind);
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
  useEffect(() => { if (!initial) void load(); }, [initial]);
  const action = (name: string, fields?: object) => request(name, places?.workspace, fields);
  const check = (client?: string) => run('agents', async () => {
    const result = await request<Report>(client ? 'connect' : 'doctor', places?.workspace, { client });
    setReport(result);
    const row = result.rows.find(r => r.id === client);
    if (row) {
      const ready = row.delegates ? row.delegates.length && row.delegates.every(d => d.state === 'current') : row.mcp === 'current';
      if (!ready || row.skill !== 'current') throw new Error(t('hub.partial'));
      return t('hub.connected', { name: row.name });
    }
  }, client ? t('hub.connecting') : t('hub.busy'));
  const remove = (id: string, name: string, isCopy = false) => {
    if (window.confirm(t('hub.confirm', { name }))) void run('channels', async () => { await action(isCopy ? 'removeCopy' : 'remove', { id }); await reload(); });
  };
  return <main className="hub">
    <header><BrandEmblem size={42} tone="ink" /><a href={initial ? '#/' : '#/settings'}>‹ {t(initial ? 'setup.back' : 'settings.title')}</a></header>
    <h1>{t(initial ? 'hub.start' : 'hub.title')}</h1>
    {initial && <form onSubmit={e => { e.preventDefault(); void run('start', async () => { await action('start', { folder: form.folder.trim() }); location.reload(); }); }}>
      <p>{t('hub.intro')}</p>
      <Folder value={form.folder} change={folder => setForm({ ...form, folder })} />
      <p>{t('hub.default')}</p>
      <button className="btn-primary" disabled={busy}>{t('hub.start')}</button>{status('start')}
    </form>}
    {status('load')}
    {message.section === 'load' && message.error && <button className="btn-secondary" onClick={load}>{t('action.retry')}</button>}
    {places && <>
      <section>
        <h2>{t('hub.channels')}</h2><p>{t('hub.lead')}</p>
        {places.channels.map(c => <div className="hub-line" key={c.id}>
          <div><strong>{c.label}</strong><small>{label(c.kind)}</small></div>
          {c.active ? <span>{t('hub.active')}</span> : <div className="hub-actions">
            <button disabled={busy} onClick={() => run('channels', async () => { await action('open', { id: c.id }); location.reload(); })}>{t('hub.open')}</button>
            {c.kind !== 'home' && <button disabled={busy} onClick={() => remove(c.id, c.label)}>{t('hub.remove')}</button>}
          </div>}
        </div>)}
        {places.copies.map(c => <div className="hub-line" key={c.id}>
          <div><strong>{c.label}</strong><small>{label(c.adapter)}</small></div>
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
        <h2>{t('hub.agents')}</h2><p>{t('hub.agentNote')}</p>
        {report?.rows.map(r => <div className="hub-line" key={r.id}>
          <div><strong>{r.name}</strong> <span>{t(r.detected ? 'hub.found' : 'hub.missing')}</span>
            <small><span>MCP · {label(r.mcp)}</span> <span>{t('hub.skill')} · {label(r.skill)}</span></small>
            {r.delegates?.map(d => <small key={d.id}>{report.rows.find(row => row.id === d.id)?.name ?? d.id} · {label(d.state)}</small>)}
          </div>
          <button className="btn-secondary" disabled={busy || !r.detected || r.mcp === 'unavailable' || r.delegates?.length === 0 || (r.mcp === 'current' && r.skill === 'current')} onClick={() => check(r.id)}>{t(r.mcp === 'current' && r.skill === 'current' ? 'hub.current' : 'hub.connect')}</button>
        </div>)}
        <button className="btn-secondary" disabled={busy} onClick={() => check()}>{t('hub.doctor')}</button>
        {status('agents')}
        {report?.checks && <ul className="hub-checks" role="status">{report.checks.map(c => <li key={c.id} data-status={c.status}>{label(c.id)} · {label(c.status)}</li>)}</ul>}
      </section>
      <section>
        <h2>{t('hub.finish')}</h2>
        <fieldset disabled={busy}>
          <label className="hub-choice"><input type="radio" name="commit" checked={!commit} onChange={() => setCommit(false)} />{t('hub.write')}</label>
          {places.branch ? <label className="hub-choice"><input type="radio" name="commit" checked={commit} onChange={() => setCommit(true)} />{t('hub.git', { branch: places.branch })}</label> : <p>{t('hub.gitNote')}</p>}
          <div className="hub-actions">
            <button className="btn-secondary" onClick={() => run('finish', async () => { await action('test', { commit }); return t('hub.tested'); })}>{t('hub.test')}</button>
            <button className="btn-secondary" disabled={commit === places.commit} onClick={() => run('finish', async () => { await action('return', { commit }); await reload(); return t('hub.saved'); }, t('save.saving'))}>{t('hub.save')}</button>
          </div>
        </fieldset>{status('finish')}
        <WebhooksSection finishWorkspace={places.workspace} Row={FinishRow} />
      </section>
      <section className="hub-lesson">
        <p>{t('hub.lesson')}</p>
        <div className="hub-actions">
          <button className="btn-primary" disabled={busy} onClick={() => run('sample', async () => { const result = await request<{ url: string }>('sample', places.workspace); location.assign(result.url); })}>{t('hub.sample')} →</button>
          <a href="#/">{t('hub.dashboard')}</a>
        </div>{status('sample')}
      </section>
    </>}
  </main>;
}
