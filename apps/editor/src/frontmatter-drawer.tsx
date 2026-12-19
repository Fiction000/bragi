// The article's front matter above the text: one quiet line when closed, a form typed by what each field already holds
// when open. Nothing is written until a value really changes; the server rewrites only the bytes of that field.
import { useCallback, useEffect, useId, useRef, useState, type KeyboardEvent, type MutableRefObject } from 'react';
import { t, tLabel, type MessageKey } from './i18n';
import './frontmatter-drawer.css';

type Kind = 'boolean' | 'date' | 'list' | 'string' | 'multiline' | 'complex';
type Value = boolean | string | string[];
type Field = { key: string; kind: Kind; value?: Value; editable: boolean; empty?: boolean; preview?: string; reason?: string };
type FrontView = {
  status: 'none' | 'ok' | 'invalid'; fields: Field[]; revision: string; raw?: string; sourceRaw?: string; finished: boolean; preview?: string;
  workspace: { keys: { key: string; kind: Kind; count: number }[]; values: Record<string, string[]> } | null;
};
type Save = 'idle' | 'saving' | 'saved' | 'failed' | 'conflict';
type Addition = { key: string; kind: Kind; value: Value };

const KINDS: Exclude<Kind, 'complex'>[] = ['string', 'list', 'boolean', 'date', 'multiline'];
const KEY = /^[A-Za-z0-9_][A-Za-z0-9_-]{0,63}$/;
const same = (a: Value | undefined, b: Value | undefined) => (Array.isArray(a) || Array.isArray(b) ? JSON.stringify(a) === JSON.stringify(b) : a === b);
const today = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
const initial = (kind: Kind): Value => (kind === 'boolean' ? false : kind === 'list' ? [] : kind === 'date' ? today() : '');
// Keys we know read by name; a writer's own key shows as written.
const keyLabel = (key: string) => tLabel('fm.key', key);
const SAVE_TEXT: Record<Save, MessageKey | null> = { idle: null, saving: 'save.saving', saved: 'save.saved', failed: 'save.failed', conflict: 'fm.conflict' };

export function FrontmatterDrawer({ apiBase, targetId, readonly, flushRef, beforeWrite, onFrontSync, onDirtyChange, refreshKey = 0 }: { apiBase: string; targetId: string; readonly: boolean; flushRef?: MutableRefObject<(() => Promise<boolean>) | null>; beforeWrite?: () => Promise<string | null>; onFrontSync?: (raw: string, revision: string, sourceRaw?: string) => void; onDirtyChange?: (dirty: boolean) => void; refreshKey?: number }) {
  const [view, setView] = useState<FrontView | null>(null);
  const [open, setOpen] = useState(false);
  const [drafts, setDrafts] = useState<Record<string, Value>>({});
  const [save, setSave] = useState<Save>('idle');
  const [adding, setAdding] = useState(false);
  // The refs are what the async writes read; they change in the same tick as the state, never inside a deferred updater.
  const viewRef = useRef(view), draftsRef = useRef(drafts), inflight = useRef<Promise<boolean> | null>(null), loads = useRef(0);
  // Adds and removes wait here like the drafts, until a write that carried them lands.
  const addsRef = useRef<Addition[]>([]), removesRef = useRef<string[]>([]);
  viewRef.current = view;
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const panelId = useId();
  const url = `${apiBase}/api/drafts/${encodeURIComponent(targetId)}/frontmatter`;
  const replaceDrafts = useCallback((next: Record<string, Value>) => { draftsRef.current = next; setDrafts(next); }, []);
  // Drafts the server now holds, or whose field is gone, are done.
  const pending = (fields: Field[]) => Object.fromEntries(Object.entries(draftsRef.current).filter(([key, value]) => { const field = fields.find(f => f.key === key); return field && !same(value, field.value); }));

  const onFrontSyncRef = useRef(onFrontSync);
  onFrontSyncRef.current = onFrontSync;
  const onDirtyChangeRef = useRef(onDirtyChange);
  onDirtyChangeRef.current = onDirtyChange;
  const notifyDirty = useCallback((fields?: Field[]) => {
    const dirty = Boolean(Object.keys(fields ? pending(fields) : draftsRef.current).length || addsRef.current.length || removesRef.current.length);
    onDirtyChangeRef.current?.(dirty);
  }, []);
  const beforeWriteRef = useRef(beforeWrite);
  beforeWriteRef.current = beforeWrite;
  const reading = useRef<Promise<void>>(undefined);
  // Reads the fields. Edits not yet written stay over what was read; only the reload after a conflict (`discard`) drops them.
  // A write that lands after the read started is newer than the read, so it wins.
  const load = useCallback(async (withWorkspace = false, discard = false) => {
    const mine = ++loads.current;
    try {
      const r = await fetch(withWorkspace ? `${url}?workspace=1` : url);
      if (!r.ok) return;
      const data = await r.json();
      if (mine !== loads.current) return;
      const next = { ...data, workspace: data.workspace ?? viewRef.current?.workspace ?? null };
      viewRef.current = next; setView(next);
      if (discard) { addsRef.current = []; removesRef.current = []; }
      replaceDrafts(discard ? {} : pending(next.fields));
      if (!Object.keys(draftsRef.current).length && !addsRef.current.length && !removesRef.current.length) setSave('idle');
      notifyDirty(next.fields);
      if (typeof data.raw === 'string') onFrontSyncRef.current?.(data.raw, data.revision, data.sourceRaw);
    } catch { /* the line stays as it was */ }
  }, [url, replaceDrafts]);
  const reread = useCallback(() => (reading.current = load()), [load]);
  // The newest read supersedes the ones before it, so a caller that needs the fields waits for whichever is newest.
  const latestRead = useCallback(async () => {
    let waited;
    do { waited = reading.current; await waited; } while (waited !== reading.current);
  }, []);
  useEffect(() => { void reread(); }, [reread, refreshKey]);
  // Closed, the drawer needs only the fields; what the other articles use is read once it is opened, and only that is taken
  // from the answer, so edits and writes made meanwhile stay. An empty field the writer has not touched takes the kind the
  // other articles give that key.
  const workspaceAsked = useRef(false);
  const loadWorkspace = useCallback(async () => {
    if (workspaceAsked.current) return;
    workspaceAsked.current = true;
    try {
      const r = await fetch(`${url}?workspace=1`);
      const data = r.ok ? await r.json() : null;
      if (!data?.workspace) { workspaceAsked.current = false; return; }
      const v = viewRef.current;
      if (!v || v.workspace) return;
      const typed = new Map((data.fields as Field[]).map(f => [f.key, f]));
      const fields = v.fields.map(f => { const t = typed.get(f.key); return f.empty && t?.empty && !Object.hasOwn(draftsRef.current, f.key) ? t : f; });
      viewRef.current = { ...v, workspace: data.workspace, fields }; setView(viewRef.current);
    } catch { workspaceAsked.current = false; }
  }, [url]);

  // A write that did not land opens the drawer, so its error and its retry are in sight wherever the write came from.
  const reveal = useCallback(() => { setOpen(true); if (!viewRef.current?.workspace) void loadWorkspace(); }, [loadWorkspace]);
  // One write at a time; each sends every value that differs from what the server last said, plus every add and remove
  // still waiting. True when nothing is left unwritten.
  const flush = useCallback(async (): Promise<boolean> => {
    clearTimeout(timer.current);
    while (inflight.current) await inflight.current;
    // The editor may still be writing this front matter: its write goes first, and ours starts from what it left.
    const unwrittenHere = Object.keys(viewRef.current ? pending(viewRef.current.fields) : draftsRef.current).length || addsRef.current.length || removesRef.current.length;
    if (unwrittenHere && beforeWriteRef.current) {
      const revision = await beforeWriteRef.current();
      if (revision === null) { setSave('failed'); reveal(); return false; }
      if (revision && revision !== viewRef.current?.revision) { void reread(); await latestRead(); }
      while (inflight.current) await inflight.current;
    }
    const current = viewRef.current;
    const add = addsRef.current, remove = removesRef.current;
    // A field being removed is not also set, whatever was typed into it.
    const set = Object.fromEntries(Object.entries(current ? pending(current.fields) : draftsRef.current).filter(([key]) => !remove.includes(key)));
    if (!Object.keys(set).length && !add.length && !remove.length) return true;
    if (!current || current.finished) { reveal(); return false; }
    const run = (async () => {
      setSave('saving');
      try {
        const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ baseRevision: current.revision, set, add, remove }) });
        const body = await r.json().catch(() => null);
        if (r.ok) {
          addsRef.current = addsRef.current.filter(item => !add.includes(item));
          removesRef.current = removesRef.current.filter(key => !remove.includes(key));
          loads.current++;
          viewRef.current = body; setView(body);
          if (typeof body.raw === 'string') onFrontSyncRef.current?.(body.raw, body.revision, body.sourceRaw);
          replaceDrafts(pending((body as FrontView).fields));
          notifyDirty((body as FrontView).fields);
          setSave('saved');
          return true;
        }
        if (r.status === 409 && body?.error === 'Already finished') { if (viewRef.current) { viewRef.current = { ...viewRef.current, finished: true }; setView(viewRef.current); } setSave('failed'); }
        else setSave(r.status === 409 ? 'conflict' : 'failed');
      } catch { setSave('failed'); }
      return false;
    })();
    inflight.current = run;
    let ok = false;
    try { ok = await run; } finally { inflight.current = null; }
    if (!ok) reveal();
    return ok;
  }, [url, replaceDrafts, reveal, reread, latestRead]);

  useEffect(() => {
    if (!flushRef) return;
    flushRef.current = () => flush();
    return () => { flushRef.current = null; };
  }, [flush, flushRef]);

  // Text settles before it is written; switches, tags and dates are written at once.
  const edit = (key: string, value: Value, delay = 0) => {
    replaceDrafts({ ...draftsRef.current, [key]: value });
    notifyDirty(viewRef.current?.fields);
    clearTimeout(timer.current);
    timer.current = setTimeout(() => void flush(), delay);
  };
  useEffect(() => () => clearTimeout(timer.current), []);

  // The line is there from the first paint, so the text never moves down when the answer arrives.
  if (!view) return <section className="fm is-loading" aria-hidden="true"><span className="fm-toggle" /></section>;
  const locked = readonly || view.finished;
  if (view.status === 'none' && locked) return null;
  const valueOf = (field: Field) => (Object.hasOwn(drafts, field.key) ? drafts[field.key] : field.value);
  const chips = summaryChips(view.fields, valueOf);
  const present = new Set(view.fields.map(f => f.key));
  const suggestions = (view.workspace?.keys ?? []).filter(k => !present.has(k.key)).slice(0, 8);
  const addField = (key: string, kind: Kind) => {
    setAdding(false);
    addsRef.current = [...addsRef.current.filter(item => item.key !== key), { key, kind, value: initial(kind) }];
    notifyDirty(viewRef.current?.fields);
    void flush();
  };
  const removeField = (key: string) => {
    removesRef.current = [...removesRef.current.filter(k => k !== key), key];
    addsRef.current = addsRef.current.filter(item => item.key !== key);
    if (Object.hasOwn(draftsRef.current, key)) replaceDrafts(Object.fromEntries(Object.entries(draftsRef.current).filter(([k]) => k !== key)));
    notifyDirty(viewRef.current?.fields);
    void flush();
  };
  const unwritten = save === 'failed' || save === 'conflict';
  const saveKey = SAVE_TEXT[save];
  const values = view.workspace?.values;
  const valuesOf = (key: string) => (values && Object.hasOwn(values, key) && Array.isArray(values[key]) ? values[key] : []);

  return <section className={`fm${open ? ' is-open' : ''}`} aria-label={t('fm.aria')} data-fm-state={save}>
    <button type="button" className="fm-toggle" aria-expanded={open} aria-controls={panelId} onClick={() => { if (open) { if (!unwritten && !inflight.current) void flush(); } else if (!view.workspace) void loadWorkspace(); setOpen(o => !o); setAdding(false); }}>
      <span className="fm-chevron" aria-hidden="true" />
      <span className="fm-title">{view.fields.length ? t('fm.summary', { n: view.fields.length }) : t(view.status === 'invalid' ? 'fm.summaryInvalid' : 'fm.add')}</span>
      {!open && chips.map(chip => <span key={chip} className="fm-chip">{chip}</span>)}
      {!open && unwritten && saveKey && <span className="fm-alert">{t(saveKey)}</span>}
    </button>
    <div className={`disclose fm-disclose${open ? ' is-open' : ''}`} inert={!open || undefined}>
      <div id={panelId} className="fm-panel">
        {view.status === 'invalid' && <p className="fm-note">{t('fm.invalid')}</p>}
        {view.status === 'invalid' && view.preview && <pre className="fm-raw">{view.preview}</pre>}
        {view.fields.length > 0 && <dl className="fm-fields">
          {view.fields.map(field => <div key={field.key} className="fm-row" data-key={field.key} data-kind={field.editable ? field.kind : 'complex'}>
            <dt><label htmlFor={`${panelId}-${field.key}`} title={field.key}>{keyLabel(field.key)}</label></dt>
            <dd>
              <FieldControl id={`${panelId}-${field.key}`} field={field} value={valueOf(field)} locked={locked} suggestions={valuesOf(field.key)} onChange={edit} onCommit={() => void flush()} />
              {field.editable && !locked && <button type="button" className="fm-remove" aria-label={t('fm.remove', { key: keyLabel(field.key) })} onClick={() => removeField(field.key)}>×</button>}
            </dd>
          </div>)}
        </dl>}
        <div className="fm-foot">
          {!locked && view.status !== 'invalid' && (adding
            ? <AddField suggestions={suggestions} present={present} onAdd={addField} onCancel={() => setAdding(false)} />
            : <button type="button" className="fm-add" onClick={() => setAdding(true)}>{t('fm.addField')}</button>)}
          {locked && view.status !== 'none' && <span className="fm-locked">{t('fm.locked')}</span>}
          <span className="fm-save" role="status">{saveKey && t(saveKey)}{save === 'conflict' && <button type="button" onClick={() => void load(true, true)}>{t('fm.reload')}</button>}{save === 'failed' && !view.finished && <button type="button" onClick={() => void flush()}>{t('action.retry')}</button>}</span>
        </div>
      </div>
    </div>
  </section>;
}

function summaryChips(fields: Field[], valueOf: (field: Field) => Value | undefined): string[] {
  const chips: string[] = [];
  const draft = fields.find(f => f.key === 'draft' && f.kind === 'boolean'), published = fields.find(f => f.key === 'published' && f.kind === 'boolean');
  if (draft) chips.push(t(valueOf(draft) ? 'fm.chip.draft' : 'fm.chip.published'));
  else if (published) chips.push(t(valueOf(published) ? 'fm.chip.published' : 'fm.chip.draft'));
  const list = fields.find(f => f.kind === 'list' && Array.isArray(valueOf(f)) && (valueOf(f) as string[]).length > 0);
  if (list) chips.push(t('fm.chip.count', { key: keyLabel(list.key), n: (valueOf(list) as string[]).length }));
  return chips;
}

function FieldControl({ id, field, value, locked, suggestions, onChange, onCommit }: { id: string; field: Field; value: Value | undefined; locked: boolean; suggestions: string[]; onChange: (key: string, value: Value, delay?: number) => void; onCommit: () => void }) {
  if (!field.editable) return <span className="fm-complex" id={id}><code>{field.preview || '…'}</code><span className="fm-badge">{t('fm.readonly')}</span></span>;
  if (field.kind === 'boolean') {
    const on = value === true;
    return <span className="fm-switch"><button type="button" id={id} role="switch" aria-checked={on} className="fm-switch-track" disabled={locked} onClick={() => onChange(field.key, !on)}><span className="fm-switch-thumb" /></button><span aria-hidden="true">{t(on ? 'fm.yes' : 'fm.no')}</span></span>;
  }
  if (field.kind === 'date') {
    const text = String(value ?? '');
    const rest = text.slice(10);
    return <span className="fm-date"><input id={id} type="date" value={text.slice(0, 10)} disabled={locked} onChange={e => onChange(field.key, e.target.value ? e.target.value + rest : '')} />{rest && <span className="fm-time">{rest.replace(/^[Tt ]/, '')}</span>}</span>;
  }
  if (field.kind === 'list') return <TagList id={id} field={field} tags={Array.isArray(value) ? value : []} locked={locked} suggestions={suggestions} onChange={tags => onChange(field.key, tags)} />;
  if (field.kind === 'multiline') return <textarea id={id} className="fm-text" rows={Math.min(8, Math.max(2, String(value ?? '').split('\n').length))} value={String(value ?? '')} disabled={locked} onChange={e => onChange(field.key, e.target.value, 700)} onBlur={onCommit} />;
  return <input id={id} className="fm-text" type="text" value={String(value ?? '')} disabled={locked} onChange={e => onChange(field.key, e.target.value.replace(/[\r\n]+/g, ' '), 700)} onBlur={onCommit} />;
}

function TagList({ id, field, tags, locked, suggestions, onChange }: { id: string; field: Field; tags: string[]; locked: boolean; suggestions: string[]; onChange: (tags: string[]) => void }) {
  const [text, setText] = useState('');
  const listId = `${id}-options`;
  const commit = () => {
    const tag = text.trim();
    if (!tag) return;
    if (!tags.includes(tag)) onChange([...tags, tag]);
    setText('');
  };
  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    // A Japanese IME's Enter confirms the conversion; only an Enter outside composition adds the tag.
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    if (e.key === 'Enter') { e.preventDefault(); commit(); }
    else if (e.key === 'Backspace' && !text && tags.length) onChange(tags.slice(0, -1));
  };
  return <span className="fm-tags">
    {tags.map(tag => <span key={tag} className="fm-tag">{tag}{!locked && <button type="button" aria-label={t('fm.tagRemove', { tag })} onClick={() => onChange(tags.filter(x => x !== tag))}>×</button>}</span>)}
    {!locked && <input id={id} className="fm-tag-input" type="text" value={text} list={listId} placeholder={t('fm.tagAdd')} aria-label={t('fm.tagAddAria', { key: keyLabel(field.key) })} onChange={e => setText(e.target.value)} onKeyDown={onKeyDown} onBlur={commit} />}
    {!locked && <datalist id={listId}>{suggestions.filter(s => !tags.includes(s)).map(s => <option key={s} value={s} />)}</datalist>}
  </span>;
}

function AddField({ suggestions, present, onAdd, onCancel }: { suggestions: { key: string; kind: Kind }[]; present: Set<string>; onAdd: (key: string, kind: Kind) => void; onCancel: () => void }) {
  const [key, setKey] = useState('');
  const [kind, setKind] = useState<Exclude<Kind, 'complex'>>('string');
  const keyOk = KEY.test(key) && key !== '__proto__';
  const valid = keyOk && !present.has(key);
  return <div className="fm-adder">
    {suggestions.length > 0 && <p className="fm-suggest"><span>{t('fm.suggested')}</span>{suggestions.map(s => <button key={s.key} type="button" title={s.key} onClick={() => onAdd(s.key, s.kind)}>{keyLabel(s.key)}</button>)}</p>}
    <form className="fm-custom" onSubmit={e => { e.preventDefault(); if (valid) onAdd(key, kind); }}>
      <input type="text" value={key} aria-label={t('fm.customKey')} placeholder={t('fm.customKey')} aria-invalid={key !== '' && !valid} onChange={e => setKey(e.target.value.trim())} />
      <select value={kind} aria-label={t('fm.customKind')} onChange={e => setKind(e.target.value as Exclude<Kind, 'complex'>)}>{KINDS.map(k => <option key={k} value={k}>{t(`fm.kind.${k}` as MessageKey)}</option>)}</select>
      <button type="submit" disabled={!valid}>{t('fm.addConfirm')}</button>
      <button type="button" className="fm-cancel" onClick={onCancel}>{t('action.close')}</button>
    </form>
    {key !== '' && !keyOk && <p className="fm-hint">{t('fm.keyInvalid')}</p>}
  </div>;
}
