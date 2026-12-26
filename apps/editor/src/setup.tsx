import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { getLang, t, type MessageKey } from './i18n';
import { isImeComposing } from './ime.mjs';
import { BrandEmblem, BrandWordmark, ThreeStrings } from './brand-mark';
import { useSlidingIndicator } from './view-transition';
import { initialAgent, NO_AGENT, probeFailureText, SetupAgentPicker, type AgentOption } from './agent-picker';
import OnboardingFlow from './onboarding-flow';
import './setup.css';

type Kind = 'obsidian' | 'github' | 'folder';
type Step = 'where' | 'scope' | 'agent';
export type Scope = { kind: Kind | 'sample'; folders: string[]; frontmatter?: { key: string; value: string } };
type Missing = { name: string; reason: 'not_found' | 'not_directory' | 'unreadable' };
type Facts = { needed: boolean; home: string; keychain: boolean; agents: AgentOption[]; agent?: string; missingFolder?: Missing; settingsReset?: boolean };
type Row = { path: string; count: number; tag: 'template' | 'daily' | null };
type Inspect = {
  root: string; name: string; obsidian: boolean; total: number; over: boolean; deeper?: boolean; writable?: boolean; folders: Row[]; top: { path: string; sub: number }[];
  git: { available: boolean; repo: boolean; name?: string; branch?: string | null }; suggested: Record<Kind, string[]>; preview: { path: string; title: string }[];
};
type Preview = { count: number; titles: string[]; limits: { files: boolean; deeper: boolean } };
// What the server said about one range. `key` names that range, so an answer is only read for the range it was asked of.
type Counted = { key: string; preview?: Preview; error?: string };
type Desktop = { chooseFolder?: () => Promise<string | null> };
const desktop = (): Desktop | undefined => (window as unknown as { bragiDesktop?: Desktop }).bragiDesktop;

const KINDS: Kind[] = ['folder', 'obsidian'];
const STEPS: Step[] = ['where', 'scope', 'agent'];
const SOON = [{ id: 'notion', name: 'setup.soon.notion' }, { id: 'gdocs', name: 'setup.soon.gdocs' }] as const;

// One slot per card, so a mark is swapped in one place. Obsidian's is a plain faceted stone (1.25px), GitHub uses its official brand mark per ICONS.md, Folder uses 1.25px stroke.
const CARD_ICONS: Record<Kind, ReactNode> = {
  obsidian: <svg viewBox="0 0 16 16" aria-hidden="true" focusable="false"><path d="M8 1.75 12.5 4.8l-1 6.65L8 14.25l-3.5-2.8-1-6.65zM8 1.75 6.4 8 8 14.25M12.5 4.8 6.4 8l-1.9 3.45" fill="none" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" strokeLinejoin="round" /></svg>,
  github: <svg viewBox="0 0 98 96" aria-hidden="true" focusable="false"><path fillRule="evenodd" clipRule="evenodd" d="M48.854 0C21.839 0 0 22 0 49.217c0 21.756 13.993 40.172 33.405 46.69 2.427.49 3.316-1.059 3.316-2.362 0-1.141-.08-5.052-.08-9.127-13.59 2.934-16.42-5.867-16.42-5.867-2.184-5.704-5.42-7.17-5.42-7.17-4.448-3.015.324-3.015.324-3.015 4.934.326 7.523 5.052 7.523 5.052 4.367 7.496 11.404 5.378 14.235 4.074.404-3.178 1.699-5.378 3.074-6.6-10.839-1.141-22.243-5.378-22.243-24.283 0-5.378 1.94-9.778 5.014-13.2-.485-1.222-2.184-6.275.486-13.038 0 0 4.125-1.304 13.426 5.052a46.97 46.97 0 0 1 12.214-1.63c4.125 0 8.33.571 12.213 1.63 9.302-6.356 13.427-5.052 13.427-5.052 2.67 6.763.97 11.816.485 13.038 3.155 3.422 5.015 7.822 5.015 13.2 0 18.905-11.404 23.06-22.324 24.283 1.78 1.548 3.316 4.481 3.316 9.126 0 6.6-.08 11.897-.08 13.526 0 1.304.89 2.853 3.316 2.364 19.412-6.52 33.405-24.935 33.405-46.691C97.707 22 75.788 0 48.854 0z" fill="currentColor" /></svg>,
  folder: <svg viewBox="0 0 16 16" aria-hidden="true" focusable="false"><path d="M2.25 4.2a1.2 1.2 0 0 1 1.2-1.2h3.1l1.4 1.6h4.6a1.2 1.2 0 0 1 1.2 1.2v6a1.2 1.2 0 0 1-1.2 1.2h-9.1a1.2 1.2 0 0 1-1.2-1.2V4.2Z" fill="none" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" strokeLinejoin="round" /></svg>,
};
const ArrowRight = () => <svg className="setup-arrow-icon" width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false"><path d="M3 8h9.75M9 4.25 12.75 8 9 11.75" /></svg>;
const ArrowLeft = () => <svg className="setup-arrow-icon" width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false"><path d="M13 8H3.25M7 4.25 3.25 8 7 11.75" /></svg>;
const ChevronIcon = () => <svg className="setup-chev-icon" width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false"><path d="M4 6.25 8 10.25l4-4" /></svg>;
const CheckSmall = () => <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false"><path d="M3.2 8.4 6.5 11.7 12.8 4.6" /></svg>;

const bump = (id: string) => { try { localStorage.setItem(`bragi.soon.${id}`, String(Number(localStorage.getItem(`bragi.soon.${id}`) ?? 0) + 1)); } catch { /* the count is only a note to ourselves */ } };
// A server code the screen has words for is shown in the writer's language; anything else shows the server's own sentence.
const reason = (body: { code?: string; error?: string; errorCode?: string; provider?: string }, status: number) => {
  const key = `setup.err.${body.code}` as MessageKey;
  return probeFailureText(body) ?? (body.code && t(key) !== key ? t(key) : body.error || String(status));
};
const post = async (url: string, body: unknown) => {
  const response = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(reason(data, response.status));
  return data;
};


// First launch: where you write, which part of it is an article, which agent. Nothing else is asked.
// With `rescope` it is only the middle step, for the folder already chosen, and it saves the range back.
// With `relocate` (Settings → open another place) it is the first two steps: the agent is not asked again, and nothing is written
// until the last press. `onDone` is then told the name of the place left.
export default function Setup({ onDone, rescope, relocate = false, onCancel }: { onDone: (left?: string) => void; rescope?: Scope; relocate?: boolean; onCancel?: () => void }) {
  if (!rescope && !relocate) return <OnboardingFlow onDone={onDone} />;
  return <SetupManage onDone={onDone} rescope={rescope} relocate={relocate} onCancel={onCancel} />;
}

function SetupManage({ onDone, rescope, relocate = false, onCancel }: { onDone: (left?: string) => void; rescope?: Scope; relocate?: boolean; onCancel?: () => void }) {
  const [facts, setFacts] = useState<Facts>();
  const [step, setStep] = useState<Step>(rescope ? 'scope' : 'where');
  const [kind, setKind] = useState<Kind>(rescope ? (rescope.kind === 'sample' ? 'folder' : rescope.kind) : 'folder');
  // The entry step opens with no source chosen; choosing a card is what opens the folder field under the cards.
  const [picked, setPicked] = useState(Boolean(rescope));
  const [folder, setFolder] = useState('');
  const [sample, setSample] = useState(false);
  const [info, setInfo] = useState<Inspect>();
  const [sel, setSel] = useState<string[]>([]);
  const [overPick, setOverPick] = useState<string | null>(null);
  const [fm, setFm] = useState({ open: Boolean(rescope?.frontmatter), key: rescope?.frontmatter?.key ?? '', value: rescope?.frontmatter?.value ?? '' });
  const [counted, setCounted] = useState<Counted>();
  const [previewTry, setPreviewTry] = useState(0);
  const retriedKeyRef = useRef('');
  // The count the writer saw on the range step; the preview itself is dropped once that step is left.
  const [chosenCount, setChosenCount] = useState(0);
  const [agent, setAgent] = useState<string | null>(null);
  const [model, setModel] = useState<string>();
  const [apiKey, setApiKey] = useState('');
  const [keyInvalid, setKeyInvalid] = useState(false);
  const [otherWaysOpen, setOtherWaysOpen] = useState(false);
  const keyInputRef = useRef<HTMLInputElement>(null);
  const [said, setSaid] = useState<{ id: string; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  // Everything here that waits on the server is one request at a time, and only the newest one may show its result. `busy` is what the
  // screen shows; `busyRef` is what a handler reads, because a press can run before the screen has redrawn. `turn` numbers the requests
  // that read a folder (leaving the screen takes a turn too, so a late answer finds nobody).
  const busyRef = useRef(false), turn = useRef(0);
  const hold = (on: boolean) => { busyRef.current = on; setBusy(on); };
  const [looking, setLooking] = useState(false);
  const lookingRef = useRef(false);
  const loadFacts = useCallback(async () => {
    if (lookingRef.current) return;
    lookingRef.current = true; setLooking(true);
    try {
      const r = await fetch('/api/setup');
      if (!r.ok) throw new Error(String(r.status));
      const f: Facts = await r.json();
      // The agent chosen before is chosen again, as long as it is still on this machine; a lone CLI found is chosen for the writer.
      setModel(draft => draft ?? f.agents.find(o => o.agent === 'codex')?.model ?? '');
      setFacts(f); setAgent(a => initialAgent(f.agents, f.agent, a));
    } catch { setError(t('setup.loadFailed')); }
    finally { lookingRef.current = false; setLooking(false); }
  }, []);
  useEffect(() => { void loadFacts(); }, [loadFacts]);
  useEffect(() => () => { turn.current += 1; }, []);

  const startScope = useCallback((found: Inspect, k: Kind) => {
    setInfo(found); setCounted(undefined);
    // Changing the range of a folder over 500: the top folder already chosen is the one that starts picked.
    const kept = rescope && rescope.kind === k && k === 'folder' ? found.top.find(f => rescope.folders.length > 0 && rescope.folders.every(p => p === f.path || p.startsWith(`${f.path}/`)))?.path : undefined;
    setOverPick(kept ?? null);
    // A vault starts with nothing ticked, so a large one is never taken whole by default; changing the range keeps the saved one.
    // A repository has one article folder, so its likeliest folder still starts chosen.
    setSel(rescope && rescope.kind === k ? rescope.folders : k === 'github' ? found.suggested.github : []);
  }, [rescope]);
  const inspect = useCallback(async (path?: string): Promise<Inspect> => {
    const r = await fetch(`/api/setup/inspect${path ? `?folder=${encodeURIComponent(path)}${relocate ? '&location=1' : ''}` : ''}`);
    const body = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(reason(body, r.status));
    return body;
  }, [relocate]);
  // Rescope: the folder is the one already chosen, so there is nothing to ask for.
  useEffect(() => {
    if (!rescope) return;
    const mine = ++turn.current;
    inspect().then(found => { if (mine === turn.current) startScope(found, kind); }).catch(e => { if (mine === turn.current) setError((e as Error).message); });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const asVault = kind === 'folder' && info?.obsidian;
  const scope = useMemo((): Scope | null => {
    if (!info) return null;
    if (kind === 'folder') {
      if (info.total === 0) return null;
      if (!info.over) return { kind, folders: info.suggested.folder };
      return overPick === null ? null : { kind, folders: info.folders.filter(f => f.path === overPick || f.path.startsWith(`${overPick}/`)).map(f => f.path) };
    }
    const folders = info.folders.map(f => f.path).filter(p => sel.includes(p));
    return { kind, folders, ...(kind === 'obsidian' && fm.key.trim() && fm.value.trim() ? { frontmatter: { key: fm.key.trim(), value: fm.value.trim() } } : {}) };
  }, [info, kind, sel, overPick, fm.key, fm.value]);
  const needsPreview = step === 'scope' && info && scope !== null && !(kind === 'folder' && !info.over);
  const scopeKey = needsPreview && scope ? JSON.stringify([info.root, scope]) : null;
  const previewKey = scopeKey !== null ? `${previewTry}:${scopeKey}` : null;
  useEffect(() => {
    if (previewKey === null || !scope) return;
    if (scope.folders.length === 0) { setCounted({ key: previewKey, preview: { count: 0, titles: [], limits: { files: false, deeper: false } } }); return; }
    let live = true;
    const timer = setTimeout(() => {
      post('/api/setup/preview', { folder: info!.root, scope, ...(relocate ? { location: true } : {}) })
        .then(p => { if (live) setCounted({ key: previewKey, preview: p }); })
        .catch(e => { if (live) setCounted({ key: previewKey, error: (e as Error).message }); });
    }, 120);
    return () => { live = false; clearTimeout(timer); };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [previewKey]);
  // The answer for the range on screen now; while it is being asked, or if it failed, there is none.
  const current = previewKey !== null && counted?.key === previewKey ? counted : undefined;
  const preview = current?.preview;
  const shownError = error || current?.error || '';
  const retryPreview = () => {
    if (busyRef.current || !previewKey || !current?.error || retriedKeyRef.current === previewKey) return;
    retriedKeyRef.current = previewKey;
    setCounted(undefined);
    setPreviewTry(n => n + 1);
  };
  const canPick = Boolean(desktop()?.chooseFolder);
  // `k` is the kind the writer chose when this was pressed: the answer is read as that, not as whatever the screen has become since.
  const chooseAndInspect = async (k: Kind) => {
    if (busyRef.current) return;
    const mine = ++turn.current;
    hold(true); setError('');
    try {
      const picked = canPick ? await desktop()!.chooseFolder!() : folder.trim();
      if (!picked) return;
      const found = await inspect(picked);
      if (mine !== turn.current) return;
      if (found.writable === false) { setError(t('setup.err.readOnly')); return; }
      setFolder(found.root); startScope(found, k); setSample(false); setStep('scope');
    } catch (e) { if (mine === turn.current) setError((e as Error).message); }
    finally { if (mine === turn.current) hold(false); }
  };
  const tryLesson = async () => {
    if (busyRef.current) return;
    hold(true); setError('');
    const url = '/api/setup/integrations';
    try {
      const { workspace } = await post(url, { action: 'start', lang: getLang() });
      const sample = await post(url, { action: 'sample', lang: getLang(), workspace }).catch(() => null);
      location.assign(sample?.url ?? '/#/setup');
      if (!sample) location.reload();
    } catch { setError(t('hub.invalid')); hold(false); }
  };
  const goSample = () => { if (busyRef.current) return; if (relocate) return void openPlace(true); setSample(true); setInfo(undefined); setError(''); setStep('agent'); };
  const back = () => {
    if (busyRef.current) return;
    setError('');
    if (rescope || (relocate && step === 'where')) return onCancel?.();
    setStep(step === 'agent' && !sample ? 'scope' : 'where');
  };
  const submit = async () => {
    if (busyRef.current) return;
    if (!agent) {
      setError(t('setup.err.agent'));
      document.querySelector<HTMLInputElement>('.agent-picker input[type="radio"]:not(:disabled)')?.focus();
      return;
    }
    const activeChoice = facts?.agents.find(o => o.agent === agent);
    if (agent !== NO_AGENT && activeChoice?.kind === 'apiKey' && !activeChoice.keyConfigured && apiKey.trim() === '') {
      setKeyInvalid(true);
      keyInputRef.current?.focus();
      return;
    }
    setKeyInvalid(false);
    hold(true); setError('');
    try {
      await post('/api/setup', {
        ...(sample ? { sample: true } : { folder: info!.root, ...(scope ? { scope } : {}) }),
        agent, ...(agent === 'codex' ? { model } : {}), apiKey: agent !== NO_AGENT && activeChoice?.kind === 'apiKey' ? apiKey.trim() || undefined : undefined, lang: getLang(),
      });
      onDone();
    } catch (e) { setError((e as Error).message); hold(false); }
  };
  // Opening another place: the one write of that flow. A refusal keeps the screen, and the place and settings as they were.
  const openPlace = async (asSample: boolean) => {
    if (busyRef.current) return;
    hold(true); setError('');
    try {
      const done = await post('/api/setup/location', asSample ? { sample: true, lang: getLang() } : { folder: info!.root, ...(scope ? { scope } : {}), lang: getLang() });
      onDone(done.previous);
    } catch (e) { setError((e as Error).message); hold(false); }
  };
  const saveScope = async () => {
    if (busyRef.current) return;
    hold(true); setError('');
    try { await post('/api/setup/scope', { scope }); onDone(); } catch (e) { setError((e as Error).message); hold(false); }
  };
  const toggle = (path: string, one: boolean) => setSel(cur => (one ? [path] : cur.includes(path) ? cur.filter(p => p !== path) : [...cur, path]));

  const stepIndex = STEPS.indexOf(step);
  // Which way the last step change went, so the new step slides in from that side. It changes only when the step does.
  // Kept as state and adjusted while rendering (React's "previous render" pattern), so render stays free of ref writes.
  const [moved, setMoved] = useState({ index: stepIndex, dir: 'none' as 'none' | 'forward' | 'back' });
  if (moved.index !== stepIndex) setMoved({ index: stepIndex, dir: stepIndex > moved.index ? 'forward' : 'back' });
  const steps = useSlidingIndicator<HTMLElement>(`${stepIndex}:${Boolean(facts)}`);

  if (!facts) return <main className="setup">{error && <p role="alert" className="setup-error">{error}</p>}</main>;
  const rootLabel = (path: string) => (path === '' ? t(`setup.root.${kind}` as MessageKey) : path);
  // A folder with no .md of its own (only subfolders) has nothing to pick, so it is left out; ones already picked stay.
  const rows = info ? [...info.folders.filter(f => f.path !== ''), ...info.folders.filter(f => f.path === '')].filter(f => f.count > 0 || sel.includes(f.path)) : [];
  const gitBad = kind === 'github' && info && (!info.git.available || !info.git.repo);
  const readOnly = info?.writable === false;
  const count = kind === 'folder' && info && !info.over ? info.total : preview?.count ?? 0;
  // A range that must be asked can be taken only once its own answer says there is something in it. A plain folder with every .md of its own
  // needs no asking, and an empty one is allowed: the first launch puts the welcome article in it.
  // Changing the range of a folder that has since lost its last .md is not that first launch: there is nothing to keep, so it cannot be saved.
  const wholeFolder = kind === 'folder' && Boolean(info) && !info?.over && !(rescope && info?.total === 0);
  const hasArticles = wholeFolder || (scope !== null && count > 0);

  const nextReady = step === 'where' && picked && (canPick || folder.trim() !== '');
  let primary: { label: string; disabled: boolean; run: () => void };
  if (step === 'where') primary = { label: t('setup.next'), disabled: busy || !nextReady, run: () => void chooseAndInspect(kind) };
  else if (step === 'scope') {
    primary = { label: rescope ? t('setup.rescope.save') : relocate ? t('setup.relocate.open') : t(kind === 'folder' ? 'setup.go.folder' : 'setup.go.scope'), disabled: busy || !info || readOnly || Boolean(gitBad) || !hasArticles || (kind === 'github' && sel.length !== 1), run: () => (rescope ? void saveScope() : relocate ? void openPlace(false) : (setError(''), setChosenCount(count), setStep('agent'))) };
  } else {
    // Keep Start Bragi clickable except while submitting (`busy`); empty API key is guided inline on press.
    primary = { label: busy ? t('setup.starting') : t('setup.start'), disabled: busy, run: () => void submit() };
  }

  const previewLine = () => {
    if (!preview) return null;
    if (preview.count === 0) return <p className="setup-count">{t('setup.count.none')}</p>;
    const titles = preview.titles.join(t('setup.count.join'));
    return <>
      <p className="setup-count">{t('setup.count', { n: preview.count })}</p>
      <p className="setup-titles">{preview.count > 3 ? t('setup.count.more', { titles, n: preview.count - 3 }) : titles}{preview.limits.files && ` ${t('setup.count.limit')}`}</p>
    </>;
  };
  const footNote = () => {
    if (step === 'scope') return kind === 'folder' && info && !info.over ? null : kind === 'folder' && info?.over && overPick === null ? <p className="setup-titles">{t('setup.over.hint')}</p> : kind !== 'folder' && info && sel.length === 0 ? <p className="setup-titles">{t('setup.pick.hint')}</p> : previewLine();
    if (step === 'agent') return <p className="setup-summary">{sample ? t('setup.summary.sample', { path: '~/Documents/Bragi' }) : t('setup.summary', { name: info?.name ?? '', n: chosenCount })}</p>;
    return null;
  };

  // Wide screens: an obsidian panel with the wordmark on the left and the steps on the paper at the right. Narrow screens drop the panel
  // for a compact obsidian bar (the wordmark and "1 / 3").
  return <div className="setup">
    <aside className="setup-panel" aria-label="Bragi">
      <BrandWordmark className="setup-panel-word" />
      <p className="setup-panel-tagline">{t('setup.brand.tagline')}</p>
      {/* The product in one glance: a line of prose is revised directly on the obsidian panel, and the revision leaves a judgment behind. */}
      <figure className="setup-vignette" aria-hidden="true">
        <p className="setup-vignette-line">{t('setup.vignette.before')}<del>{t('setup.vignette.cut').trim()}</del><ins>{t('setup.vignette.add')}</ins>{t('setup.vignette.end')}</p>
        <span className="setup-vignette-link" />
        <p className="setup-vignette-chip"><ThreeStrings className="setup-vignette-strings" height={12} />{t('setup.vignette.judgment')}</p>
      </figure>
    </aside>
    <div className="setup-pane">
    <header className="setup-top">
      <BrandWordmark className="setup-brand" />
      {!rescope && !relocate && <span className="setup-stepof">{t('setup.stepOf', { n: stepIndex + 1 })}<strong>{t(`setup.step.${step}` as MessageKey)}</strong></span>}
      {!rescope && !relocate && <div className="setup-progress" aria-hidden="true">{STEPS.map((s, i) => <span key={s} className={i <= stepIndex ? 'on' : ''} />)}</div>}
      {!rescope && !relocate && <nav aria-label={t('setup.steps')} ref={steps}><ol>{STEPS.map((s, i) => <li key={s} aria-current={i === stepIndex ? 'step' : undefined} className={i === stepIndex ? 'now' : i < stepIndex ? 'done' : ''}>
        <span className="setup-step" data-indicator-on={i === stepIndex || undefined}><span className="setup-step-num">{i < stepIndex ? <CheckSmall /> : i + 1}</span>{' '}{t(`setup.step.${s}` as MessageKey)}</span></li>)}</ol><span className="slide-indicator is-underline setup-step-indicator" aria-hidden="true" /></nav>}
    </header>
    <main className="setup-body">
      <div key={step} className={`setup-step-pane is-${moved.dir}`}>
      {step === 'where' && <>
        <BrandEmblem className="setup-body-emblem" size={64} tone="ink" />
        <h1>{t(relocate ? 'setup.relocate.title' : 'setup.where.title')}</h1>
        <p className="setup-sub">{t(relocate ? 'setup.relocate.sub' : 'setup.where.sub')}</p>
        {!rescope && !relocate && (facts.missingFolder || facts.settingsReset) && <p className="setup-recovery" role="status">
          {facts.missingFolder ? t(`setup.missing.${facts.missingFolder.reason}` as MessageKey, { name: facts.missingFolder.name }) : t('setup.settingsReset')}
        </p>}
        <div className="setup-cards setup-sources" role="radiogroup" aria-label={t('setup.sample.heading')}>
          {KINDS.map(k => { const on = picked && kind === k; return <label key={k} className={`setup-card setup-card-kind${on ? ' on' : ''}`}>
            <input type="radio" name="kind" className="setup-card-input" checked={on} onChange={() => { if (!busyRef.current) { setKind(k); setPicked(true); } }} disabled={busy} aria-label={t(`setup.kind.${k}.name` as MessageKey)} />
            <span className="setup-icon">{CARD_ICONS[k]}</span>
            <span className="setup-card-text"><strong>{t(`setup.kind.${k}.name` as MessageKey)}</strong><span className="setup-opens">{t(`setup.kind.${k}.opens` as MessageKey)}</span></span>
            <span className="setup-source-go" aria-hidden="true"><ArrowRight /></span>
          </label>; })}
        </div>
        {/* The folder is asked for only once a source is chosen; until then the field is closed and out of the tab order. */}
        <div className={`disclose setup-reveal-wrap${picked ? ' is-open' : ''}`} inert={!picked || undefined}>
          <div><div className="setup-reveal">
            {!canPick && <input className="setup-path-input" aria-label={t('setup.folderPath')} placeholder="~/Documents/notes" value={folder} onChange={e => setFolder(e.target.value)} disabled={busy} onKeyDown={e => { if (isImeComposing(e)) return; if (e.key === 'Enter' && folder.trim()) void chooseAndInspect(kind); }} />}
            <button type="button" className="setup-reveal-go" disabled={primary.disabled} onClick={primary.run}>{primary.label}<ArrowRight /></button>
          </div></div>
        </div>
        <button type="button" className={`setup-sample-card${nextReady ? ' is-secondary' : ''}`} onClick={goSample} disabled={busy}>
          <span className="setup-sample-text"><strong>{t('setup.sample.link')}</strong><span>{t('setup.sample.note')}</span></span>
          <span className="setup-sample-go" aria-hidden="true"><ArrowRight /></span>
        </button>
        <div className="setup-end">
          {!relocate && <div className="setup-other-ways">
            <button type="button" className="setup-other-toggle" aria-expanded={otherWaysOpen} onClick={() => setOtherWaysOpen(v => !v)}>
              <span>{t('setup.otherWays')}</span><ChevronIcon />
            </button>
            <div className={`disclose setup-other-fold${otherWaysOpen ? ' is-open' : ''}`} inert={!otherWaysOpen || undefined}>
              <div><div className="hub-actions hub-links">
                {!rescope && <a className="hub-link" href="#/copy-demo">{t('copy.demo.open')}</a>}
                <a className="hub-link" href="#/setup">{t('hub.title')}</a>
                {!facts.missingFolder && <button type="button" className="setup-link" disabled={busy} onClick={tryLesson}>{t('hub.quick')}</button>}
              </div></div>
            </div>
          </div>}
          <p className="setup-soon">
            <span className="setup-soon-label">{t('setup.soon')}</span>
            {SOON.map(s => <button key={s.id} type="button" className={said?.id === s.id ? 'pressed' : ''} onClick={() => { bump(s.id); setSaid({ id: s.id, text: t('setup.soon.said', { name: t(s.name) }) }); }}>{t(s.name)}</button>)}
            {said && <span className="setup-soon-said" role="status">{said.text}</span>}
          </p>
        </div>
      </>}
      {step === 'scope' && info && <>
        <h1>{kind === 'github' ? t('setup.github.title') : kind === 'folder' ? (info.over ? t('setup.over.title') : t('setup.folder.title')) : t('setup.obsidian.title')}</h1>
        <p className="setup-where"><span className="setup-vault"><span className="setup-vault-label">{t(`setup.where.chosen.${kind}` as MessageKey)}</span><strong className="setup-vault-name">{info.name}</strong></span>
          {!rescope && <button type="button" className="setup-link small" disabled={busy} onClick={() => { if (!busyRef.current) { if (canPick) void chooseAndInspect(kind); else setStep('where'); } }}>{t('setup.change')}</button>}
          {kind === 'folder' && info.over && <span className="setup-pill">{t('setup.over.exceeds')}</span>}</p>
        {kind === 'github' && info.git.repo && <p className="setup-git"><span className="setup-git-label">{t('setup.git.label')}</span><span>{info.git.name}</span><span className="setup-git-branch">{info.git.branch ? t('setup.git.branch', { branch: info.git.branch }) : t('setup.git.detached')}</span></p>}
        {kind === 'obsidian' && !info.obsidian && <p className="setup-note">{t('setup.obsidian.missing')}</p>}
        {asVault && !rescope && <p className="setup-note">{t('setup.folder.obsidian')} <button type="button" className="setup-link small" disabled={busy} onClick={() => { if (busyRef.current) return; setKind('obsidian'); startScope(info, 'obsidian'); }}>{t('setup.folder.asObsidian')} ›</button></p>}
        {kind === 'folder' && !info.over && (info.total === 0 && rescope
          ? <div className="setup-empty-folder">
            <p className="setup-note">{t('setup.folder.empty')}</p>
            <button type="button" className="setup-act-btn" disabled={busy} onClick={() => { if (!busyRef.current) { if (canPick) void chooseAndInspect(kind); else setStep('where'); } }}>{t('setup.folder.chooseAnother')}</button>
          </div>
          : <table className="setup-table"><thead><tr><th>{t('setup.folder.count', { n: info.total })}</th><th className="num">{t('setup.folder.first', { n: info.preview.length })}</th></tr></thead>
            <tbody>{info.preview.map(p => <tr key={p.path} className="title-row"><td colSpan={2}>{p.title}</td></tr>)}{info.total > info.preview.length && <tr><td colSpan={2} className="muted">{t('setup.folder.more', { n: info.total - info.preview.length })}</td></tr>}</tbody></table>)}
        {kind === 'folder' && info.over && <>
          <p className="setup-lead">{t('setup.over.note')}</p>
          <table className="setup-table"><thead><tr><th>{t('setup.table.folder')}</th><th className="num">{t('setup.table.md')}</th></tr></thead>
            <tbody>{info.top.map(f => <tr key={f.path}><td><label className="setup-pick"><input type="radio" name="over" checked={overPick === f.path} onChange={() => setOverPick(f.path)} disabled={busy} /><span>{f.path}</span></label></td><td className="num">{t('setup.n', { n: f.sub })}</td></tr>)}</tbody></table>
        </>}
        {kind === 'obsidian' && rows.length > 0 && <div className="setup-pick-bar">
          <span className="setup-pick-count" aria-live="polite">{t('setup.pick.selected', { n: sel.length })}</span>
          <button type="button" className="setup-link small" disabled={busy || rows.every(r => sel.includes(r.path))} onClick={() => setSel(rows.map(r => r.path))}>{t('setup.pick.all')}</button>
          <button type="button" className="setup-link small" disabled={busy || sel.length === 0} onClick={() => setSel([])}>{t('setup.pick.none')}</button>
        </div>}
        {kind !== 'folder' && <table className="setup-table"><thead><tr><th>{t(kind === 'github' ? 'setup.github.table' : 'setup.table.folder')}</th><th className="num">{t('setup.table.md')}</th></tr></thead>
          <tbody>{rows.map(r => <tr key={r.path} className={r.tag ? 'muted' : ''}><td><label className="setup-pick"><input type={kind === 'github' ? 'radio' : 'checkbox'} name="pick" checked={sel.includes(r.path)} onChange={() => toggle(r.path, kind === 'github')} disabled={busy} /><span>{rootLabel(r.path)}</span>
            {r.tag && <span className="setup-pill">{t(`setup.tag.${r.tag}` as MessageKey)}</span>}</label></td><td className="num">{t('setup.n', { n: r.count })}</td></tr>)}</tbody></table>}
        {kind === 'obsidian' && <div className="setup-fm"><button type="button" className="setup-link small" aria-expanded={fm.open} disabled={busy} onClick={() => setFm(f => ({ ...f, open: !f.open }))}>{fm.open ? '⌄' : '›'} {t('setup.fm.toggle')}</button>
          {fm.open && <div className="setup-fm-body"><input aria-label={t('setup.fm.key')} placeholder={t('setup.fm.key')} value={fm.key} onChange={e => setFm(f => ({ ...f, key: e.target.value }))} disabled={busy} /><input aria-label={t('setup.fm.value')} placeholder={t('setup.fm.value')} value={fm.value} onChange={e => setFm(f => ({ ...f, value: e.target.value }))} disabled={busy} /><p>{t('setup.fm.note')}</p></div>}</div>}
        {(info.deeper || preview?.limits.deeper) && <p className="setup-note setup-deeper" role="status">{t('dash.scope.limitDeep')}</p>}
        {kind === 'github' && info.git.repo && <p className="setup-commit">{t('setup.github.commit')}</p>}
        {readOnly && <p className="setup-error" role="alert">{t('setup.err.readOnly')}</p>}
        {gitBad && <p className="setup-error" role="alert">{t(info.git.available ? 'setup.err.notRepo' : 'setup.err.noGit')}</p>}
      </>}
      {step === 'agent' && <>
        <h1>{t('setup.agent.title')}</h1>
        <SetupAgentPicker model={model ?? ''} onModel={setModel} options={facts.agents} choice={agent} onChoose={next => { setAgent(next); setKeyInvalid(false); setError(''); }} busy={busy} checking={busy && agent !== NO_AGENT} title={t('setup.agent.title')} keychain={facts.keychain}
          apiKey={apiKey} onApiKey={v => { setApiKey(v); if (keyInvalid) setKeyInvalid(false); }} keyInputRef={keyInputRef} keyInvalid={keyInvalid} looking={looking} onLookAgain={() => { if (lookingRef.current) return; setError(''); void loadFacts(); }} />
      </>}
      </div>
      {shownError && <div className="setup-error-row"><p role="alert" className="setup-error">{shownError}</p>{current?.error && !error && <button type="button" className="setup-link small" disabled={busy} onClick={retryPreview}>{t('action.retry')}</button>}</div>}
    </main>
    {(step !== 'where' || rescope || relocate) && <footer className="setup-foot">
      <div className="setup-foot-body">
        <button type="button" className="setup-back" onClick={back} disabled={busy}><ArrowLeft />{t('setup.back')}</button>
        <div className="setup-foot-note" aria-live="polite">{footNote()}</div>
        {step !== 'where' && <button type="button" className="setup-go" disabled={primary.disabled} aria-busy={busy || undefined} onClick={primary.run}>{primary.label}{step === 'agent' && !busy && <ArrowRight />}</button>}
      </div>
    </footer>}
    </div>
  </div>;
}
