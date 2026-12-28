// Direction A ("Proof Sheet"): 640x480 frameless 4-screen onboarding flow.
// 1 Welcome (1-sentence proofread demo) -> 2 Source pick (Folder / Local Git, Obsidian Vault, Sample) ->
// 3 Auto-detected Agent confirmation -> 4 Interactive 1-sentence first edit + opt-in "Add rule".
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { getLang, t, type MessageKey } from './i18n';
import { isImeComposing } from './ime.mjs';
import { resolveFinishOutcome } from './onboarding-finish.mjs';
import { initialAgent, keyPlaceholder, NO_AGENT, optionName, probeFailureText, type AgentOption } from './agent-picker';
import type { Scope } from './setup';
import './onboarding-flow.css';

type SourceKind = 'folder' | 'obsidian';
type StepIndex = 0 | 1 | 2 | 3;
type EditPhase = 'idle' | 'editing' | 'edited' | 'learned' | 'saveFailed';
type Missing = { name: string; reason: 'not_found' | 'not_directory' | 'unreadable' };
type Facts = {
  needed: boolean;
  home: string;
  keychain: boolean;
  agents: AgentOption[];
  agent?: string;
  missingFolder?: Missing;
  settingsReset?: boolean;
};
type Row = { path: string; count: number; tag: 'template' | 'daily' | null };
type Inspect = {
  root: string;
  name: string;
  obsidian: boolean;
  total: number;
  over: boolean;
  deeper?: boolean;
  writable?: boolean;
  folders: Row[];
  top: { path: string; sub: number }[];
  git: { available: boolean; repo: boolean; name?: string; branch?: string | null };
  suggested: Record<'obsidian' | 'github' | 'folder', string[]>;
  preview: { path: string; title: string }[];
};
type DesktopBridge = {
  chooseFolder?: () => Promise<string | null>;
  closeWindow?: () => Promise<boolean>;
};

const desktop = (): DesktopBridge | undefined => (window as unknown as { bragiDesktop?: DesktopBridge }).bragiDesktop;

const reason = (body: { code?: string; error?: string; errorCode?: string; provider?: string }, status: number) => {
  const key = `setup.err.${body.code}` as MessageKey;
  return probeFailureText(body) ?? (body.code && t(key) !== key ? t(key) : body.error || String(status));
};

const postJson = async (url: string, body: unknown) => {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(reason(data, response.status));
  return data;
};

const FolderIcon = () => (
  <svg viewBox="0 0 16 16" aria-hidden="true" focusable="false">
    <path d="M2.25 4.2a1.2 1.2 0 0 1 1.2-1.2h3.1l1.4 1.6h4.6a1.2 1.2 0 0 1 1.2 1.2v6a1.2 1.2 0 0 1-1.2 1.2h-9.1a1.2 1.2 0 0 1-1.2-1.2z" />
  </svg>
);

const VaultIcon = () => (
  <svg viewBox="0 0 16 16" aria-hidden="true" focusable="false">
    <path d="M8 1.75 12.5 4.8l-1 6.65L8 14.25l-3.5-2.8-1-6.65zM8 1.75 6.4 8 8 14.25M12.5 4.8 6.4 8l-1.9 3.45" />
  </svg>
);

const SampleIcon = () => (
  <svg viewBox="0 0 16 16" aria-hidden="true" focusable="false">
    <path d="M4 2.2h5.6L12.5 5v8.8H4zM9.4 2.4V5h2.8M6 8h4.4M6 10.6h3" />
  </svg>
);

const ArrowRightIcon = () => (
  <svg viewBox="0 0 16 16" aria-hidden="true" focusable="false">
    <path d="M3 8h10M9 4l4 4-4 4" />
  </svg>
);

const ThreeStringsMark = () => (
  <span className="ob-strings" aria-hidden="true">
    <i />
    <i />
    <i />
  </span>
);

function ProofreadFix({ before, after, onClick }: { before: string; after: string; onClick?: () => void }) {
  if (onClick) {
    return (
      <button type="button" className="ob-fix ob-fix-btn" onClick={onClick} aria-label={t('ob.edit.inputAria')}>
        <span className="ob-fix-new">{after}</span>
        <span className="ob-fix-old">{before}</span>
      </button>
    );
  }
  return (
    <span className="ob-fix">
      <span className="ob-fix-new">{after}</span>
      <span className="ob-fix-old">{before}</span>
    </span>
  );
}

export default function OnboardingFlow({ onDone }: { onDone: (nextUrl?: string) => void }) {
  const [facts, setFacts] = useState<Facts>();
  const [step, setStep] = useState<StepIndex>(0);
  const [sourceKind, setSourceKind] = useState<SourceKind | null>(null);
  const [manualKind, setManualKind] = useState<SourceKind | null>(null);
  const [folderPath, setFolderPath] = useState('');
  const [sample, setSample] = useState(false);
  const [info, setInfo] = useState<Inspect | null>(null);
  const [vaultSel, setVaultSel] = useState<string[]>([]);
  const [overPick, setOverPick] = useState<string | null>(null);
  const [agent, setAgent] = useState<string | null>(null);
  const [key, setKey] = useState('');
  const [keyInvalid, setKeyInvalid] = useState(false);
  const [editPhase, setEditPhase] = useState<EditPhase>('idle');
  const [pendingNextUrl, setPendingNextUrl] = useState<string | undefined>(undefined);
  const [editedText, setEditedText] = useState('');
  const [draftInput, setDraftInput] = useState('');
  const [busy, setBusy] = useState(false);
  const [looking, setLooking] = useState(false);
  const [error, setError] = useState('');

  const busyRef = useRef(false);
  const lookingRef = useRef(false);
  const turnRef = useRef(0);
  const composingRef = useRef(false);
  const pathInputRef = useRef<HTMLInputElement>(null);
  const keyInputRef = useRef<HTMLInputElement>(null);
  const editInputRef = useRef<HTMLInputElement>(null);

  const hold = (on: boolean) => {
    busyRef.current = on;
    setBusy(on);
  };

  const loadFacts = useCallback(async () => {
    if (lookingRef.current) return;
    lookingRef.current = true;
    setLooking(true);
    try {
      const response = await fetch('/api/setup');
      if (!response.ok) throw new Error(String(response.status));
      const next: Facts = await response.json();
      setFacts(next);
      setAgent(current => initialAgent(next.agents, next.agent, current));
    } catch {
      setError(t('setup.loadFailed'));
    } finally {
      lookingRef.current = false;
      setLooking(false);
    }
  }, []);

  useEffect(() => {
    void loadFacts();
    return () => {
      turnRef.current += 1;
    };
  }, [loadFacts]);

  useEffect(() => {
    if (manualKind && !info) {
      queueMicrotask(() => pathInputRef.current?.focus());
    }
  }, [manualKind, info]);

  useEffect(() => {
    if (editPhase === 'editing') {
      queueMicrotask(() => {
        editInputRef.current?.focus();
        editInputRef.current?.select();
      });
    }
  }, [editPhase]);

  const canPick = Boolean(desktop()?.chooseFolder);
  const canClose = Boolean(desktop()?.closeWindow);

  const lessonPrefix = t('ob.lesson.prefix');
  const lessonBefore = t('ob.lesson.before');
  const lessonAfter = t('ob.lesson.after');
  const lessonSuffix = t('ob.lesson.suffix');
  const activeAfter = editedText || lessonAfter;
  const activeRule = t('ob.lesson.rule', { before: lessonBefore, after: activeAfter });

  const cliOptions = useMemo(() => (facts?.agents ?? []).filter(o => o.kind === 'cli'), [facts]);
  const keyOption = useMemo(() => (facts?.agents ?? []).find(o => o.kind === 'apiKey') ?? null, [facts]);
  const detectedClis = useMemo(() => cliOptions.filter(o => o.detected), [cliOptions]);

  const vaultRows = useMemo(() => {
    if (!info) return [];
    return [...info.folders.filter(f => f.path !== ''), ...info.folders.filter(f => f.path === '')].filter(
      f => f.count > 0 || vaultSel.includes(f.path),
    );
  }, [info, vaultSel]);

  const scope = useMemo((): Scope | null => {
    if (!info || !sourceKind) return null;
    if (sourceKind === 'folder') {
      if (info.total === 0) return null;
      // Local Git repos intentionally stay kind: 'folder' (no auto-commit); setup excludes .bragi/ via .git/info/exclude.
      if (!info.over) return { kind: 'folder', folders: info.suggested.folder };
      return overPick === null
        ? null
        : {
            kind: 'folder',
            folders: info.folders.filter(f => f.path === overPick || f.path.startsWith(`${overPick}/`)).map(f => f.path),
          };
    }
    const folders = info.folders.map(f => f.path).filter(p => vaultSel.includes(p));
    return { kind: 'obsidian', folders };
  }, [info, sourceKind, vaultSel, overPick]);

  const selectedCount = useMemo(() => {
    if (!info || !sourceKind) return 0;
    if (sourceKind === 'obsidian') {
      return info.folders.reduce((sum, row) => sum + (vaultSel.includes(row.path) ? row.count : 0), 0);
    }
    if (info.over) {
      return info.top.find(row => row.path === overPick)?.sub ?? 0;
    }
    return info.total;
  }, [info, sourceKind, vaultSel, overPick]);

  const applyInspected = (found: Inspect, kind: SourceKind) => {
    setInfo(found);
    setSourceKind(kind);
    setManualKind(null);
    setSample(false);
    setOverPick(null);
    // Pre-select suggested folders for Obsidian vaults under 500 files (excluding daily/templates); keep >500 unselected.
    setVaultSel(kind === 'obsidian' && !found.over ? found.suggested.obsidian : []);
  };

  const inspectPath = async (rawPath: string, kind: SourceKind) => {
    const trimmed = rawPath.trim();
    if (!trimmed || busyRef.current) return;
    const mine = ++turnRef.current;
    hold(true);
    setError('');
    try {
      const response = await fetch(`/api/setup/inspect?folder=${encodeURIComponent(trimmed)}`);
      const data = await response.json().catch(() => ({}));
      if (mine !== turnRef.current) return;
      if (!response.ok) throw new Error(reason(data, response.status));
      const found = data as Inspect;
      if (found.writable === false) {
        setError(t('setup.err.readOnly'));
        return;
      }
      setFolderPath(found.root);
      applyInspected(found, kind);
    } catch (e) {
      if (mine === turnRef.current) setError((e as Error).message);
    } finally {
      if (mine === turnRef.current) hold(false);
    }
  };

  const handlePickSource = async (kind: SourceKind) => {
    if (busyRef.current) return;
    setError('');
    if (canPick) {
      const mine = ++turnRef.current;
      hold(true);
      try {
        const picked = await desktop()!.chooseFolder!();
        if (!picked || mine !== turnRef.current) return;
        const response = await fetch(`/api/setup/inspect?folder=${encodeURIComponent(picked)}`);
        const data = await response.json().catch(() => ({}));
        if (mine !== turnRef.current) return;
        if (!response.ok) throw new Error(reason(data, response.status));
        const found = data as Inspect;
        if (found.writable === false) {
          setError(t('setup.err.readOnly'));
          return;
        }
        setFolderPath(found.root);
        applyInspected(found, kind);
      } catch (e) {
        if (mine === turnRef.current) setError((e as Error).message);
      } finally {
        if (mine === turnRef.current) hold(false);
      }
      return;
    }
    setManualKind(kind);
  };

  const handlePickSample = () => {
    if (busyRef.current) return;
    setError('');
    setSample(true);
    setInfo(null);
    setSourceKind(null);
    setManualKind(null);
    setStep(2);
  };

  const handleSkip = async () => {
    if (busyRef.current || facts?.missingFolder) return;
    hold(true);
    setError('');
    try {
      // Skip always starts without probing any local CLI so a signed-out CLI can never block Skip.
      const done = await postJson('/api/setup', {
        sample: true,
        agent: NO_AGENT,
        lang: getLang(),
      });
      onDone(typeof done.sampleUrl === 'string' ? done.sampleUrl : undefined);
    } catch (e) {
      setError((e as Error).message);
      hold(false);
    }
  };

  const handleAgentNext = async () => {
    if (busyRef.current) return;
    if (!agent) {
      setError(t('setup.err.agent'));
      return;
    }
    const usingKey = Boolean(keyOption && agent === keyOption.agent);
    if (usingKey && !keyOption?.keyConfigured && key.trim() === '') {
      setKeyInvalid(true);
      setError(t('setup.err.noKey'));
      keyInputRef.current?.focus();
      return;
    }
    setKeyInvalid(false);
    hold(true);
    setError('');
    try {
      const payload: Record<string, unknown> = { agent };
      if (usingKey && key.trim()) payload.apiKey = key.trim();
      await postJson('/api/setup/check-agent', payload);
      setStep(3);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      hold(false);
    }
  };

  const handleFinish = async () => {
    if (busyRef.current) return;
    if (editPhase === 'saveFailed') {
      hold(true);
      onDone(pendingNextUrl);
      return;
    }
    hold(true);
    setError('');
    try {
      const usingKey = Boolean(keyOption && agent === keyOption.agent);
      const payload: Record<string, unknown> = {
        ...(sample || !info ? { sample: true } : { folder: info.root, ...(scope ? { scope } : {}) }),
        agent: agent ?? NO_AGENT,
        lang: getLang(),
        ...(editPhase === 'learned' ? { initialRule: { scope: 'global', kind: 'phrasing', body: activeRule } } : {}),
      };
      if (usingKey && key.trim()) payload.apiKey = key.trim();
      const done = await postJson('/api/setup', payload);
      const outcome = resolveFinishOutcome({ sample, done });
      if (outcome.kind === 'rule_save_failed') {
        setPendingNextUrl(outcome.nextUrl);
        setEditPhase('saveFailed');
        hold(false);
        return;
      }
      onDone(outcome.nextUrl);
    } catch (e) {
      setError((e as Error).message);
      hold(false);
    }
  };

  const startEditingPhrase = () => {
    setDraftInput(editedText || lessonBefore);
    setEditPhase('editing');
  };

  const commitEditedPhrase = (value: string) => {
    const cleaned = value.trim();
    if (!cleaned || cleaned === lessonBefore) {
      setEditPhase(editedText ? 'edited' : 'idle');
      return;
    }
    setEditedText(cleaned);
    setEditPhase('edited');
  };

  const applyQuickEdit = () => {
    setEditedText(lessonAfter);
    setDraftInput(lessonAfter);
    setEditPhase('edited');
  };

  const goBack = () => {
    if (busyRef.current) return;
    setError('');
    if (step === 1 && (info || manualKind)) {
      setInfo(null);
      setSourceKind(null);
      setManualKind(null);
      return;
    }
    if (step > 0) setStep((step - 1) as StepIndex);
  };

  const step2CanContinue = Boolean(
    info &&
      sourceKind &&
      (sourceKind === 'folder'
        ? !info.over || overPick !== null
        : vaultSel.length > 0 && selectedCount > 0),
  );

  const agentHeading = useMemo(() => {
    if (detectedClis.length === 1) {
      return [t('ob.agent.oneTitle', { agent: optionName(detectedClis[0]) }), t('ob.agent.oneSub')] as const;
    }
    if (detectedClis.length >= 2) {
      return [t('ob.agent.twoTitle'), t('ob.agent.twoSub')] as const;
    }
    return [t('ob.agent.noneTitle'), t('ob.agent.noneSub')] as const;
  }, [detectedClis]);

  const step4Copy = useMemo(() => {
    if (editPhase === 'saveFailed') {
      return [t('ob.edit.saveFailedTitle'), t('ob.edit.saveFailedSub')] as const;
    }
    if (editPhase === 'learned') {
      return [
        t('ob.edit.learnedTitle'),
        agent === NO_AGENT ? t('ob.edit.learnedSubNone') : t('ob.edit.learnedSub'),
      ] as const;
    }
    if (editPhase === 'edited') {
      return [t('ob.edit.editedTitle'), t('ob.edit.editedSub')] as const;
    }
    return [t('ob.edit.idleTitle'), t('ob.edit.idleSub', { after: lessonAfter })] as const;
  }, [editPhase, agent, lessonAfter]);

  const step2PickedSubtitle = () => {
    if (!info || !sourceKind) return '';
    if (sourceKind === 'obsidian') {
      return info.over ? t('ob.source.vaultOverSub') : t('ob.source.vaultSub');
    }
    if (info.over) return t('ob.source.overSub');
    if (info.git.repo) {
      return info.git.branch ? t('ob.source.gitSub', { branch: info.git.branch }) : t('ob.source.gitDetachedSub');
    }
    if (info.total === 0) return t('ob.source.folderEmptySub');
    return t('ob.source.folderSub');
  };

  const rootLabel = (p: string) => (p === '' ? t(sourceKind === 'obsidian' ? 'setup.root.obsidian' : 'setup.root.folder') : p);

  if (!facts) {
    return (
      <div className="ob-backdrop">
        <main className="ob-frame" aria-busy="true">
          {error && (
            <p role="alert" className="ob-error ob-error-center">
              {error}
            </p>
          )}
        </main>
      </div>
    );
  }

  return (
    <div className="ob-backdrop">
      <main className="ob-frame" data-onboarding-step={step + 1}>
        <div className="ob-drag" aria-hidden="true" />
        {canClose && (
          <button
            type="button"
            className="ob-close"
            aria-label={t('ob.close')}
            onClick={() => void desktop()?.closeWindow?.()}
          />
        )}

        {step === 0 && (
          <section className="ob-screen ob-welcome" aria-labelledby="ob-h-welcome">
            <div className="ob-demo-stage" aria-hidden="true">
              <p className="ob-sentence">
                {lessonPrefix}
                <ProofreadFix before={lessonBefore} after={lessonAfter} />
                {lessonSuffix}
              </p>
              <div className="ob-rule-row is-animated">
                <ThreeStringsMark />
                <span>{t('ob.lesson.rule', { before: lessonBefore, after: lessonAfter })}</span>
              </div>
            </div>
            <div className="ob-welcome-copy">
              <h1 id="ob-h-welcome" className="ob-heading">
                {t('ob.welcome.title')}
              </h1>
              <p className="ob-sub">
                {t('ob.welcome.sub1')}
                <br />
                {t('ob.welcome.sub2')}
              </p>
              {(facts.missingFolder || facts.settingsReset) && (
                <p className="ob-recovery" role="status">
                  {facts.missingFolder
                    ? t(`setup.missing.${facts.missingFolder.reason}` as MessageKey, { name: facts.missingFolder.name })
                    : t('setup.settingsReset')}
                </p>
              )}
            </div>
          </section>
        )}

        {step === 1 && (
          <section className="ob-screen ob-content" aria-labelledby="ob-h-source">
            {info && sourceKind ? (
              <>
                <h1 id="ob-h-source" className="ob-heading">
                  {sourceKind === 'folder' && info.total === 0
                    ? t('ob.source.pickedEmptyTitle', { name: info.name })
                    : t('ob.source.pickedTitle', { name: info.name, n: selectedCount })}
                </h1>
                <p className="ob-sub ob-sub-inline">
                  <span>{step2PickedSubtitle()}</span>
                  <button
                    type="button"
                    className="ob-link"
                    disabled={busy}
                    onClick={() => {
                      setInfo(null);
                      setSourceKind(null);
                      setError('');
                    }}
                  >
                    {t('ob.source.repick')}
                  </button>
                  {sourceKind === 'folder' && info.obsidian && (
                    <button
                      type="button"
                      className="ob-link"
                      disabled={busy}
                      onClick={() => applyInspected(info, 'obsidian')}
                    >
                      {t('setup.folder.asObsidian')}
                    </button>
                  )}
                </p>

                {sourceKind === 'obsidian' ? (
                  <div className="ob-rows ob-rows-scroll">
                    {vaultRows.map(row => {
                      const checked = vaultSel.includes(row.path);
                      return (
                        <button
                          key={row.path}
                          type="button"
                          className="ob-row ob-row-compact"
                          aria-pressed={checked}
                          disabled={busy}
                          onClick={() =>
                            setVaultSel(cur =>
                              cur.includes(row.path) ? cur.filter(p => p !== row.path) : [...cur, row.path],
                            )
                          }
                        >
                          <span className={`ob-check${checked ? ' is-on' : ''}`} aria-hidden="true">
                            {checked ? '✓' : ''}
                          </span>
                          <span className="ob-row-text">
                            <strong>{rootLabel(row.path)}</strong>
                          </span>
                          <span className="ob-row-meta">
                            {row.tag ? `${t(`setup.tag.${row.tag}` as MessageKey)}${t('sep')}` : ''}
                            {t('setup.n', { n: row.count })}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                ) : info.over ? (
                  <div className="ob-rows ob-rows-scroll" role="radiogroup" aria-label={t('ob.source.title')}>
                    {info.top.map(row => {
                      const on = overPick === row.path;
                      return (
                        <button
                          key={row.path}
                          type="button"
                          role="radio"
                          aria-checked={on}
                          className="ob-row ob-row-compact"
                          disabled={busy}
                          onClick={() => setOverPick(row.path)}
                        >
                          <span className={`ob-radio${on ? ' is-on' : ''}`} aria-hidden="true" />
                          <span className="ob-row-text">
                            <strong>{row.path}</strong>
                          </span>
                          <span className="ob-row-meta">{t('setup.n', { n: row.sub })}</span>
                        </button>
                      );
                    })}
                  </div>
                ) : (
                  <div className="ob-rows">
                    {info.preview.slice(0, 3).map(item => (
                      <div key={item.path} className="ob-row ob-row-compact ob-row-static">
                        <span className="ob-row-text">
                          <strong>{item.title}</strong>
                        </span>
                      </div>
                    ))}
                    {info.total > 3 && (
                      <div className="ob-row ob-row-compact ob-row-static">
                        <span className="ob-row-text">
                          <small>{t('setup.folder.more', { n: info.total - 3 })}</small>
                        </span>
                      </div>
                    )}
                  </div>
                )}
              </>
            ) : (
              <>
                <h1 id="ob-h-source" className="ob-heading">
                  {t('ob.source.title')}
                </h1>
                <p className="ob-sub">{t('ob.source.sub')}</p>
                <div className="ob-rows ob-source-list">
                  <button
                    type="button"
                    className={`ob-row${manualKind === 'folder' ? ' is-active' : ''}`}
                    disabled={busy}
                    onClick={() => void handlePickSource('folder')}
                  >
                    <FolderIcon />
                    <span className="ob-row-text">
                      <strong>{t('ob.source.folder.name')}</strong>
                      <small>{t('ob.source.folder.desc')}</small>
                    </span>
                    <ArrowRightIcon />
                  </button>
                  <button
                    type="button"
                    className={`ob-row${manualKind === 'obsidian' ? ' is-active' : ''}`}
                    disabled={busy}
                    onClick={() => void handlePickSource('obsidian')}
                  >
                    <VaultIcon />
                    <span className="ob-row-text">
                      <strong>{t('ob.source.vault.name')}</strong>
                      <small>{t('ob.source.vault.desc')}</small>
                    </span>
                    <ArrowRightIcon />
                  </button>
                  <button type="button" className="ob-row" disabled={busy} onClick={handlePickSample}>
                    <SampleIcon />
                    <span className="ob-row-text">
                      <strong>{t('ob.source.sample.name')}</strong>
                      <small>{t('ob.source.sample.desc')}</small>
                    </span>
                    <ArrowRightIcon />
                  </button>
                </div>

                {!canPick && manualKind && (
                  <form
                    className="ob-path-form"
                    onSubmit={e => {
                      e.preventDefault();
                      void inspectPath(folderPath, manualKind);
                    }}
                  >
                    <input
                      ref={pathInputRef}
                      type="text"
                      className="ob-input"
                      aria-label={t('setup.folderPath')}
                      placeholder={t('ob.source.pathPrompt')}
                      value={folderPath}
                      disabled={busy}
                      onChange={e => setFolderPath(e.target.value)}
                      onKeyDown={e => {
                        if (isImeComposing(e)) return;
                        if (e.key === 'Enter' && folderPath.trim()) {
                          e.preventDefault();
                          void inspectPath(folderPath, manualKind);
                        }
                      }}
                    />
                    <button type="submit" className="ob-cta ob-cta-sm" disabled={busy || !folderPath.trim()}>
                      {t('ob.source.pathCheck')}
                    </button>
                  </form>
                )}
              </>
            )}
          </section>
        )}

        {step === 2 && (
          <section className="ob-screen ob-content" aria-labelledby="ob-h-agent">
            <h1 id="ob-h-agent" className="ob-heading">
              {agentHeading[0]}
            </h1>
            <p className="ob-sub">{agentHeading[1]}</p>

            <div className="ob-rows" role="radiogroup" aria-label={agentHeading[0]}>
              {cliOptions.map(option => {
                const on = agent === option.agent;
                if (option.detected) {
                  return (
                    <button
                      key={option.id}
                      type="button"
                      role="radio"
                      aria-checked={on}
                      data-agent={option.agent}
                      className="ob-row"
                      disabled={busy}
                      onClick={() => {
                        setAgent(option.agent);
                        setKeyInvalid(false);
                        setError('');
                      }}
                    >
                      <span className={`ob-radio${on ? ' is-on' : ''}`} aria-hidden="true" />
                      <span className="ob-row-text">
                        <strong>{optionName(option)}</strong>
                        <small>{t('setup.claude.found')}</small>
                      </span>
                    </button>
                  );
                }
                return (
                  <div key={option.id} className="ob-row ob-row-off" data-agent={option.agent}>
                    <span className="ob-radio is-off" aria-hidden="true" />
                    <span className="ob-row-text">
                      <strong>{optionName(option)}</strong>
                      <small>{t('setup.claude.missing')}</small>
                    </span>
                    {option.installUrl && (
                      <a className="ob-link" href={option.installUrl} target="_blank" rel="noreferrer">
                        {t('setup.claude.install')}
                      </a>
                    )}
                  </div>
                );
              })}
            </div>

            <div className="ob-agent-alt">
              {keyOption && (
                <button
                  type="button"
                  className="ob-link"
                  aria-pressed={agent === keyOption.agent}
                  disabled={busy}
                  onClick={() => {
                    setAgent(keyOption.agent);
                    setKeyInvalid(false);
                    setError('');
                    queueMicrotask(() => keyInputRef.current?.focus());
                  }}
                >
                  {agent === keyOption.agent ? '✓ ' : ''}
                  {t('ob.agent.useKey')}
                </button>
              )}
              {detectedClis.length === 0 ? (
                <button
                  type="button"
                  className="ob-link"
                  disabled={looking || busy}
                  onClick={() => {
                    setError('');
                    void loadFacts();
                  }}
                >
                  {t('ob.agent.rescan')}
                </button>
              ) : (
                <button
                  type="button"
                  className="ob-link"
                  aria-pressed={agent === NO_AGENT}
                  disabled={busy}
                  onClick={() => {
                    setAgent(NO_AGENT);
                    setKeyInvalid(false);
                    setError('');
                  }}
                >
                  {agent === NO_AGENT ? '✓ ' : ''}
                  {t('ob.agent.skipAgent')}
                </button>
              )}
            </div>

            {keyOption && agent === keyOption.agent && !keyOption.keyConfigured && (
              <div className="ob-key-row">
                <input
                  ref={keyInputRef}
                  type="password"
                  className={`ob-input${keyInvalid ? ' is-bad' : ''}`}
                  autoComplete="off"
                  aria-label={optionName(keyOption)}
                  aria-invalid={keyInvalid || undefined}
                  placeholder={keyPlaceholder(keyOption)}
                  value={key}
                  disabled={busy}
                  onChange={e => {
                    setKey(e.target.value);
                    if (keyInvalid) setKeyInvalid(false);
                  }}
                  onKeyDown={e => {
                    if (isImeComposing(e)) return;
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      void handleAgentNext();
                    }
                  }}
                />
              </div>
            )}
          </section>
        )}

        {step === 3 && (
          <section className="ob-screen ob-edit-screen" aria-labelledby="ob-h-edit">
            <div className="ob-edit-head">
              <h1 id="ob-h-edit" className="ob-heading">
                {step4Copy[0]}
              </h1>
              <p
                key={editPhase}
                className={`ob-sub${editPhase === 'saveFailed' ? ' is-alert' : ''}`}
                role={editPhase === 'saveFailed' ? 'alert' : undefined}
              >
                {step4Copy[1]}
              </p>
            </div>

            <div className="ob-edit-stage">
              <p className="ob-sentence">
                {lessonPrefix}
                {editPhase === 'idle' && (
                  <button type="button" className="ob-hot" onClick={startEditingPhrase}>
                    {lessonBefore}
                  </button>
                )}
                {editPhase === 'editing' && (
                  <span className="ob-edit-inline">
                    <input
                      ref={editInputRef}
                      type="text"
                      className="ob-edit-input"
                      aria-label={t('ob.edit.inputAria')}
                      value={draftInput}
                      size={Math.max(draftInput.length + 2, 8)}
                      onCompositionStart={() => {
                        composingRef.current = true;
                      }}
                      onCompositionEnd={() => {
                        composingRef.current = false;
                      }}
                      onChange={e => setDraftInput(e.target.value)}
                      onKeyDown={e => {
                        if (composingRef.current || isImeComposing(e)) return;
                        if (e.key === 'Enter') {
                          e.preventDefault();
                          commitEditedPhrase(draftInput);
                        } else if (e.key === 'Escape') {
                          e.preventDefault();
                          setEditPhase(editedText ? 'edited' : 'idle');
                        }
                      }}
                    />
                  </span>
                )}
                {(editPhase === 'edited' || editPhase === 'learned' || editPhase === 'saveFailed') && (
                  <ProofreadFix
                    before={lessonBefore}
                    after={activeAfter}
                    onClick={editPhase === 'edited' ? startEditingPhrase : undefined}
                  />
                )}
                {lessonSuffix}
              </p>

              <div className="ob-edit-action-slot">
                {editPhase === 'editing' && (
                  <div className="ob-edit-controls">
                    <button
                      type="button"
                      className="ob-cta ob-cta-soft ob-cta-sm"
                      onClick={() => commitEditedPhrase(draftInput)}
                      disabled={!draftInput.trim() || draftInput.trim() === lessonBefore}
                    >
                      {t('ob.edit.confirmEdit')}
                    </button>
                    {draftInput.trim() !== lessonAfter && (
                      <button type="button" className="ob-link" onClick={applyQuickEdit}>
                        {t('ob.edit.applyQuick', { after: lessonAfter })}
                      </button>
                    )}
                  </div>
                )}

                {(editPhase === 'edited' || editPhase === 'learned' || editPhase === 'saveFailed') && (
                  <div className={`ob-rule-row${editPhase === 'saveFailed' ? ' is-unsaved' : ''}`}>
                    <ThreeStringsMark />
                    <span>{activeRule}</span>
                  </div>
                )}

                {editPhase === 'edited' && (
                  <div className="ob-learn-btn-wrap">
                    <button
                      type="button"
                      className="ob-cta"
                      disabled={busy}
                      onClick={() => setEditPhase('learned')}
                    >
                      {t('ob.edit.addRule')}
                    </button>
                  </div>
                )}
              </div>
            </div>
          </section>
        )}

        {error && (
          <p role="alert" className="ob-error">
            {error}
          </p>
        )}

        <footer className="ob-foot">
          <div className="ob-foot-left">
            {step === 0 ? (
              !facts.missingFolder && (
                <button type="button" className="ob-quiet" disabled={busy} onClick={() => void handleSkip()}>
                  {t('ob.skip')}
                </button>
              )
            ) : editPhase !== 'saveFailed' ? (
              <button type="button" className="ob-quiet" disabled={busy} onClick={goBack}>
                {t('ob.back')}
              </button>
            ) : null}
          </div>

          <span className="ob-dots" role="img" aria-label={t('ob.dots', { total: 4, current: step + 1 })}>
            {[0, 1, 2, 3].map(idx => (
              <i key={idx} className={idx === step ? 'is-on' : ''} />
            ))}
          </span>

          <div className="ob-foot-right">
            {step === 0 && (
              <button type="button" className="ob-cta" disabled={busy} onClick={() => setStep(1)}>
                {t('ob.welcome.cta')}
              </button>
            )}
            {step === 1 &&
              (info ? (
                <button
                  type="button"
                  className="ob-cta"
                  disabled={busy || !step2CanContinue}
                  onClick={() => {
                    setError('');
                    setStep(2);
                  }}
                >
                  {t('ob.next')}
                </button>
              ) : (
                !facts.missingFolder && (
                  <button type="button" className="ob-quiet ob-quiet-right" disabled={busy} onClick={() => void handleSkip()}>
                    {t('ob.skip')}
                  </button>
                )
              ))}
            {step === 2 && (
              <button
                type="button"
                className="ob-cta"
                disabled={busy || !agent}
                aria-busy={busy || undefined}
                onClick={() => void handleAgentNext()}
              >
                {busy
                  ? t('ob.agent.checking')
                  : agent === NO_AGENT
                    ? t('ob.agent.nextNone')
                    : t('ob.next')}
              </button>
            )}
            {step === 3 && (
              <button
                type="button"
                className={`ob-cta${editPhase === 'learned' || editPhase === 'saveFailed' ? '' : ' ob-cta-soft'}`}
                disabled={busy}
                aria-busy={busy || undefined}
                onClick={() => void handleFinish()}
              >
                {busy
                  ? t('ob.edit.opening')
                  : editPhase === 'saveFailed'
                    ? t('ob.edit.continueEditor')
                    : t('ob.edit.openEditor')}
              </button>
            )}
          </div>
        </footer>
      </main>
    </div>
  );
}
