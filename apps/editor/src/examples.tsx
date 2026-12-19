// Golden examples on screen: the Before → After edits a writer keeps so the next draft can learn their voice from them.
// Kept from the finish screen in one click (SaveAsExample) or typed in by hand, and listed, retired and restored in the
// Judgments tab (ExamplesView). The files live in <ledger>/examples/; the server's /api/examples is the only way in.
import { changedSpan } from './changed-span.mjs';
import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { t } from './i18n';
import { Fold } from './fold';
import { useSlidingIndicator } from './view-transition';
import { roving } from './roving';
import { FilterGroup, FindBox, scopeLabel } from './ledger';
import ConfirmDialog from './confirm-dialog';
import { mediumLabel } from './display-names';
import './examples.css';

export type ExampleScope = 'draft' | 'medium' | 'global';
export type Example = {
  id: string; scope: ExampleScope; medium: string | null; draft: string | null; status: 'active' | 'retired';
  decided_at: string; decided_by: string; source: string; source_title: string | null; linked_decision: string | null;
  before: string; after: string; why: string | null; retired_at?: string; file: string;
};
/** What the server accepts (apps/editor/server.mjs EXAMPLE_LIMITS). */
export const EXAMPLE_LIMITS = { text: 2000, why: 500 };
export type ScopeOption = { value: ExampleScope; label: string };

type Sent = { ok: true; example: Example; duplicate: boolean } | { ok: false; error: string };
async function send(path: string, body: unknown, what: string): Promise<Sent> {
  try {
    const r = await fetch(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const b = await r.json().catch(() => ({}));
    if (!r.ok || !b?.example) return { ok: false, error: t('err.withStatus', { what, status: r.status }) };
    return { ok: true, example: b.example, duplicate: Boolean(b.duplicate) };
  } catch {
    return { ok: false, error: t('example.err.offline', { what }) };
  }
}
export const keepExample = (body: Record<string, unknown>) => send('/api/examples', body, t('example.err.save'));
export const retireExampleById = (id: string) => send(`/api/examples/${encodeURIComponent(id)}/retire`, {}, t('example.err.retire'));
export const restoreExampleById = (id: string) => send(`/api/examples/${encodeURIComponent(id)}/restore`, {}, t('example.err.restore'));

/** The pair, checked the way the server checks it, in the writer's words. Empty when it can be sent. */
export function pairProblem(before: string, after: string): string {
  const norm = (s: string) => s.replace(/\r\n?/g, '\n').trim();
  if (!norm(before) && !norm(after)) return t('example.err.empty');
  if (norm(before) === norm(after)) return t('example.err.same');
  if (before.length > EXAMPLE_LIMITS.text || after.length > EXAMPLE_LIMITS.text) return t('example.err.long', { n: EXAMPLE_LIMITS.text });
  return '';
}

/** A passage with only its changed middle marked: struck lightly in Before, underlined in brass in After. */
function Marked({ text, from, to, mark }: { text: string; from: number; to: number; mark: 'del' | 'ins' }) {
  const Tag = mark;
  return <>{text.slice(0, from)}{to > from && <Tag className="example-changed">{text.slice(from, to)}</Tag>}{text.slice(to)}</>;
}

// Drawn once when the example is kept: the same 260ms stroke as an adopted judgment (motion.css `.judgment-check`).
export const CheckMark = () => <svg className="judgment-check" width="14" height="14" viewBox="0 0 16 16" aria-hidden="true" focusable="false"><path d="M3.2 8.4 6.5 11.7 12.8 4.6" pathLength={1} fill="none" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" strokeLinejoin="round" /></svg>;
const PlusIcon = () => <svg className="example-plus-icon" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false"><path d="M8 3.25v9.5M3.25 8h9.5" /></svg>;

/** A row of scope choices with one brass thumb that glides to the chosen one. */
export function ScopeSegments({ label, options, value, onChange, disabled }: { label: string; options: ScopeOption[]; value: ExampleScope; onChange: (v: ExampleScope) => void; disabled?: boolean }) {
  const ref = useSlidingIndicator<HTMLDivElement>(`${value}:${options.length}`);
  const keys = roving(options.map(o => o.value), value, onChange, disabled);
  return <div className="example-scope" role="radiogroup" aria-label={label} onKeyDown={keys.onKeyDown}><span>{label}</span>
    <div ref={ref}>{options.map(o => <button key={o.value} type="button" role="radio" aria-checked={value === o.value} tabIndex={keys.tabIndex(o.value)} className={value === o.value ? 'is-on' : ''} data-indicator-on={value === o.value || undefined} disabled={disabled} onClick={() => onChange(o.value)}>{o.label}</button>)}
      <span className="slide-indicator example-scope-thumb" aria-hidden="true" /></div>
  </div>;
}

export type FinishTarget = { draft: string; medium: string | null; mediumLabel: string; title: string };

type SaveState = { phase: 'idle' | 'open' | 'saving' } | { phase: 'saved'; id: string; duplicate: boolean };

/** Under one edited passage on the finish screen: "Save as example" opens a small bar (scope, an optional reason), then a brass "kept" line with undo. */
export function SaveAsExample({ before, after, target }: { before: string; after: string; target: FinishTarget }) {
  const options: ScopeOption[] = [
    { value: 'draft', label: t('example.scope.thisArticle') },
    ...(target.medium ? [{ value: 'medium' as const, label: target.mediumLabel }] : []),
    { value: 'global', label: t('scope.global') },
  ];
  const [state, setState] = useState<SaveState>({ phase: 'idle' });
  const [scope, setScope] = useState<ExampleScope>(target.medium ? 'medium' : 'global');
  const [why, setWhy] = useState('');
  const [error, setError] = useState('');
  // One retire at a time: Undo is disabled until the answer comes back.
  const [undoing, setUndoing] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const field = useRef<HTMLInputElement>(null);
  const undoRef = useRef<HTMLButtonElement>(null);
  // Focus follows the bar: into the reason when it opens, to undo once kept, back to the button when it closes or is undone.
  const focusNext = useRef<'field' | 'undo' | 'trigger' | null>(null);
  useEffect(() => {
    const next = focusNext.current;
    focusNext.current = null;
    (next === 'field' ? field : next === 'undo' ? undoRef : next === 'trigger' ? trigger : null)?.current?.focus();
  }, [state.phase]);
  const problem = pairProblem(before, after);
  const tooLong = before.length > EXAMPLE_LIMITS.text || after.length > EXAMPLE_LIMITS.text;
  if (tooLong) {
    return <div className="example-save" data-testid="example-save" data-phase="too-long">
      <div className="example-save-head"><span className="example-too-long">{t('example.tooLong')}</span></div>
    </div>;
  }
  if (problem) return null;
  const busy = state.phase === 'saving';
  const open = state.phase === 'open' || state.phase === 'saving';
  const save = async (e: FormEvent) => {
    e.preventDefault();
    if (busy) return;
    setState({ phase: 'saving' }); setError('');
    const r = await keepExample({ before, after, why, scope, medium: scope === 'medium' ? target.medium : null, draft: scope === 'draft' ? target.draft : null, source: 'editor:finish', source_title: target.title });
    if (!r.ok) { setState({ phase: 'open' }); setError(r.error); return; }
    focusNext.current = 'undo';
    setState({ phase: 'saved', id: r.example.id, duplicate: r.duplicate });
  };
  const undo = async () => {
    if (state.phase !== 'saved' || undoing) return;
    setUndoing(true); setError('');
    const r = await retireExampleById(state.id);
    setUndoing(false);
    if (!r.ok) { setError(r.error); return; }
    focusNext.current = 'trigger';
    setState({ phase: 'idle' });
  };
  const toggleOpen = () => {
    if (busy) return;
    setError('');
    focusNext.current = open ? 'trigger' : 'field';
    setState(open ? { phase: 'idle' } : { phase: 'open' });
  };
  return <div className="example-save" data-testid="example-save" data-phase={state.phase}>
    <div className="example-save-head">
      {state.phase === 'saved'
        ? <>
          <span className="example-saved-badge" role="status"><CheckMark />{t(state.duplicate ? 'example.already' : 'example.saved')}</span>
          {!state.duplicate && <button type="button" ref={undoRef} className="btn-quiet example-undo-btn" disabled={undoing} onClick={() => void undo()}>{t('example.undo')}</button>}
        </>
        : open
          ? <button type="button" ref={trigger} className="btn-quiet example-cancel-trigger" aria-expanded="true" disabled={busy} onClick={toggleOpen}>{t('example.cancel')}</button>
          : <button type="button" ref={trigger} className="example-save-trigger" aria-expanded="false" disabled={busy} onClick={toggleOpen}><PlusIcon />{t('example.save')}</button>}
    </div>
    <Fold open={open} className="example-save-fold">
      <form className="example-save-bar" aria-busy={busy || undefined} onSubmit={e => void save(e)}>
        <ScopeSegments label={t('example.scope')} options={options} value={scope} onChange={setScope} disabled={busy} />
        <input ref={field} type="text" className="example-why-input" value={why} maxLength={EXAMPLE_LIMITS.why} placeholder={t('example.why')} aria-label={t('example.why')} disabled={busy} onChange={e => setWhy(e.target.value)} />
        <button type="submit" className="example-keep" disabled={busy}>{t('example.keep')}</button>
      </form>
    </Fold>
    {error && <p className="example-error example-save-error" role="alert">{error}</p>}
  </div>;
}

/** One example as a letterpress card: Before on a quiet sunken plate, After in the brass, the reason under it, then where it applies. */
function ExampleCard({ e, titles, busy, onRetire, onRestore }: { e: Example; titles?: Record<string, string>; busy: boolean; onRetire: () => void; onRestore: () => void }) {
  // Where it came from, unless the scope already names that article.
  const title = e.scope === 'draft' ? null : e.source_title;
  const span = e.before && e.after ? changedSpan(e.before, e.after) : null;
  return <article className={`example-card${e.status === 'retired' ? ' is-retired' : ''}`} data-id={e.id} data-status={e.status} data-scope={e.scope} aria-label={e.after || e.before}>
    <div className="example-pair">
      <div className="example-before"><span className="example-label">{t('example.before')}</span>
        {e.before ? <p>{span ? <Marked text={e.before} from={span.start} to={span.beforeEnd} mark="del" /> : e.before}</p> : <p className="example-tag">{t('example.added')}</p>}</div>
      <span className="example-arrow" aria-hidden="true">→</span>
      <div className="example-after"><span className="example-label">{t('example.after')}</span>
        {e.after ? <p>{span ? <Marked text={e.after} from={span.start} to={span.afterEnd} mark="ins" /> : e.after}</p> : <p className="example-tag">{t('example.removed')}</p>}</div>
    </div>
    {e.why && <p className="example-why">{e.why}</p>}
    <footer className="example-meta">
      <span className="example-meta-scope">{scopeLabel(e, titles)}</span>
      {title && <span className="example-meta-source">{t('ledger.fromArticle', { title })}</span>}
      <span className="example-meta-date figures">{e.status === 'retired' ? t('example.retiredOn', { date: e.retired_at ?? '' }) : e.decided_at}</span>
      <span className="example-meta-actions">{e.status === 'retired'
        ? <button type="button" className="example-link" disabled={busy} onClick={onRestore}>{t('action.undo')}</button>
        : <button type="button" className="example-link" disabled={busy} aria-label={t('example.retireAria', { text: (e.after || e.before).split(/\n/)[0].slice(0, 40) })} onClick={onRetire}>{t('example.retire')}</button>}</span>
    </footer>
  </article>;
}

type Filter = 'all' | ExampleScope;
const matches = (e: Example, needle: string, titles?: Record<string, string>) => !needle || [e.before, e.after, e.why ?? '', e.source_title ?? '', scopeLabel(e, titles)].some(text => text.toLowerCase().includes(needle));
const FILTERS: Filter[] = ['all', 'global', 'medium', 'draft'];

/** The form behind "+ Add example": Before, After, an optional reason, and where it applies (with the medium or article picked from the list). */
function AddExample({ media, drafts, onDone, onCancel, onBusy }: { media: string[]; drafts: { slug: string; title: string }[]; onDone: (made: Example, duplicate: boolean) => void; onCancel: () => void; onBusy: (busy: boolean) => void }) {
  const [before, setBefore] = useState('');
  const [after, setAfter] = useState('');
  const [why, setWhy] = useState('');
  const [scope, setScope] = useState<ExampleScope>('global');
  // The lists can arrive after the form opens; until the writer picks, the choice is whatever the select shows first.
  const [pickedMedium, setMedium] = useState('');
  const [pickedDraft, setDraft] = useState('');
  const medium = media.includes(pickedMedium) ? pickedMedium : media[0] ?? '';
  const draft = drafts.some(d => d.slug === pickedDraft) ? pickedDraft : drafts[0]?.slug ?? '';
  const [tried, setTried] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const options: ScopeOption[] = [
    { value: 'global', label: t('scope.global') },
    ...(media.length ? [{ value: 'medium' as const, label: t('scope.medium') }] : []),
    ...(drafts.length ? [{ value: 'draft' as const, label: t('scope.draft') }] : []),
  ];
  const problem = pairProblem(before, after);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setTried(true);
    if (problem || busy) return;
    setBusy(true); onBusy(true); setError('');
    const r = await keepExample({ before, after, why, scope, medium: scope === 'medium' ? medium : null, draft: scope === 'draft' ? draft : null, source: 'editor:ledger', source_title: scope === 'draft' ? drafts.find(d => d.slug === draft)?.title ?? null : null });
    setBusy(false); onBusy(false);
    if (!r.ok) { setError(r.error); return; }
    onDone(r.example, r.duplicate);
  };
  return <form className="example-add" onSubmit={e => void submit(e)} aria-label={t('example.add')} noValidate>
    <div className="example-add-pair">
      <label><span>{t('example.before')}</span><textarea rows={3} value={before} maxLength={EXAMPLE_LIMITS.text} disabled={busy} onChange={e => setBefore(e.target.value)} autoFocus /></label>
      <label><span>{t('example.after')}</span><textarea rows={3} value={after} maxLength={EXAMPLE_LIMITS.text} disabled={busy} onChange={e => setAfter(e.target.value)} /></label>
    </div>
    <label className="example-add-why"><span>{t('example.whyLabel')}</span><input type="text" value={why} maxLength={EXAMPLE_LIMITS.why} disabled={busy} onChange={e => setWhy(e.target.value)} /></label>
    <div className="example-add-scope">
      <ScopeSegments label={t('example.range')} options={options} value={scope} onChange={setScope} disabled={busy} />
      {scope === 'medium' && <select aria-label={t('scope.medium')} value={medium} disabled={busy} onChange={e => setMedium(e.target.value)}>{media.map(m => <option key={m} value={m}>{mediumLabel(m)}</option>)}</select>}
      {scope === 'draft' && <select aria-label={t('scope.draft')} value={draft} disabled={busy} onChange={e => setDraft(e.target.value)}>{drafts.map(d => <option key={d.slug} value={d.slug}>{d.title}</option>)}</select>}
    </div>
    {tried && problem && <p className="example-error" role="alert">{problem}</p>}
    {error && <p className="example-error" role="alert">{error}</p>}
    <div className="example-add-buttons">
      <button type="button" className="btn-secondary" disabled={busy} onClick={onCancel}>{t('example.cancel')}</button>
      <button type="submit" className="btn-primary" disabled={busy}>{t('example.keep')}</button>
    </div>
  </form>;
}

/** The examples view of the Judgments tab. */
export function ExamplesView({ examples, showRetired, titles, drafts, media, reload, onChange }: {
  examples: Example[]; showRetired: boolean; titles?: Record<string, string>; drafts: { slug: string; title: string }[]; media: string[];
  /** Reads the list again; a failed read keeps the list as it is. */
  reload: () => Promise<unknown>;
  /** Puts one example, as the server answered it, into the list at once, so a later failed read cannot undo what was done. */
  onChange: (example: Example) => void;
}) {
  const [filter, setFilter] = useState<Filter>('all');
  const [adding, setAdding] = useState(false);
  // Each opening of the add form is a fresh form, even when it reopens while still folding shut.
  const [formKey, setFormKey] = useState(0);
  const liveKey = useRef(0);
  const openForm = (open: boolean) => { if (open) { liveKey.current++; setFormKey(liveKey.current); } setAdding(open); };
  // While the form's save is in flight its trigger cannot close it; a stale form's answer cannot close a newer one.
  const [saving, setSaving] = useState(false);
  const [busy, setBusy] = useState(false);
  // One change at a time: `busy` disables every card's buttons until the list has been read again.
  const begin = () => { if (busy) return false; setBusy(true); setError(''); return true; };
  const end = () => setBusy(false);
  const [error, setError] = useState('');
  // A retired card folds shut before the list is read again; the notice under the toolbar offers to bring it back.
  const [leaving, setLeaving] = useState<string | null>(null);
  const [undoable, setUndoable] = useState<Example | null>(null);
  const [notice, setNotice] = useState('');
  const [asking, setAsking] = useState<Example | null>(null);
  const [find, setFind] = useState('');
  const findRef = useRef<HTMLInputElement>(null);
  const shown = examples.filter(e => showRetired || e.status === 'active');
  const scopes = useMemo(() => new Set(shown.map(e => e.scope)), [shown]);
  const filters = FILTERS.filter(f => f === 'all' || scopes.has(f));
  const current = filters.includes(filter) ? filter : 'all';
  const needle = find.trim().toLowerCase();
  const visible = shown.filter(e => (current === 'all' || e.scope === current) && matches(e, needle, titles));
  const narrowed = current !== 'all' || Boolean(needle);
  const clearFilters = () => { setFind(''); setFilter('all'); findRef.current?.focus(); };
  useEffect(() => { if (!notice) return; const timer = setTimeout(() => setNotice(''), 4000); return () => clearTimeout(timer); }, [notice]);

  const retire = async (e: Example) => {
    if (!begin()) return;
    const r = await retireExampleById(e.id);
    if (!r.ok) { end(); setError(r.error); return; }
    setNotice('');
    if (!showRetired) { setLeaving(e.id); await new Promise(done => setTimeout(done, 260)); }
    onChange(r.example); setUndoable(r.example); setLeaving(null);
    await reload();
    end();
  };
  const restore = async (e: Example) => {
    if (!begin()) return;
    const r = await restoreExampleById(e.id);
    if (!r.ok) { end(); setError(r.error); return; }
    onChange(r.example); setUndoable(null); setNotice(t('example.restored'));
    await reload();
    end();
  };

  // The same search and scope filter as the rules tab, then the one way to add.
  const toolbar = <div className="examples-toolbar">
    <div className="ledger-tools" role="search">
      {/* Kept while a search is typed, so a search that retiring has left with nothing to find can still be cleared. */}
      {(shown.length > 1 || Boolean(find)) && <FindBox inputRef={findRef} value={find} onChange={setFind} label={t('example.find.label')} placeholder={t('example.find.placeholder')} />}
      {filters.length > 2 && <FilterGroup<Filter> label={t('col.scope')} value={current} onChange={setFilter} options={filters.map(f => [f, f === 'all' ? t('example.filter.all') : t(`scope.${f}`)] as [Filter, string])} />}
      {narrowed && <p className="ledger-find-count figures" role="status">{t('ledger.find.count', { n: visible.length, total: shown.length })}</p>}
    </div>
    <button type="button" className="btn-secondary example-add-trigger" aria-expanded={adding} disabled={busy || saving} onClick={() => openForm(!adding)}>{t('example.add')}</button>
  </div>;

  return <section className="examples" aria-label={t('example.viewTitle')}>
    {shown.length > 0 && toolbar}
    <Fold open={adding} className="example-add-fold">
      <AddExample key={formKey} media={media} drafts={drafts} onBusy={setSaving} onCancel={() => openForm(false)} onDone={(made, duplicate) => { onChange(made); void reload(); if (formKey !== liveKey.current) return; openForm(false); if (current !== 'all' && current !== made.scope) setFilter('all'); setUndoable(null); setNotice(t(duplicate ? 'example.already' : 'example.added.notice')); }} />
    </Fold>
    {undoable && <p className="example-notice" role="status"><span>{t('example.retiredNotice')}</span><button type="button" className="example-link" disabled={busy} onClick={() => void restore(undoable)}>{t('action.undo')}</button></p>}
    {notice && <p className="example-notice" role="status">{notice}</p>}
    {error && <p className="example-error" role="alert">{error}</p>}
    {shown.length === 0 && !adding ? <div className="examples-empty">
      <p>{t('example.empty1')}</p><p>{t('example.empty2')}</p>
      <button type="button" className="btn-secondary example-add-trigger" onClick={() => openForm(true)}>{t('example.add')}</button>
    </div>
      : narrowed && visible.length === 0 ? <div className="dash-nomatch ledger-nomatch" role="status">
        <p>{t('example.find.none')}</p>
        <button type="button" onClick={clearFilters}>{t('ledger.find.reset')}</button>
      </div>
      : <div className="example-list stagger">{visible.map(e => <Fold key={e.id} open={leaving !== e.id} className="example-fold">
        <ExampleCard e={e} titles={titles} busy={busy} onRetire={() => { if (!busy) setAsking(e); }} onRestore={() => void restore(e)} />
      </Fold>)}</div>}
    {asking && <ConfirmDialog title={t('example.retireAsk')} danger busy={busy} confirm={t('example.retire')}
      quote={<>{asking.before && <del>{asking.before}</del>}{asking.before && asking.after && ' → '}{asking.after && <ins>{asking.after}</ins>}</>}
      meta={[scopeLabel(asking, titles), asking.decided_at].join(t('sep'))}
      note={t('example.retireNote')}
      onCancel={() => setAsking(null)} onConfirm={() => { const e = asking; setAsking(null); void retire(e); }} />}
  </section>;
}
