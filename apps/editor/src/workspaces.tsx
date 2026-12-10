// The recent places, shown once there are two or more: as a fold above the drafts list and as rows in Settings. The server
// names a place by id, so no folder path of this machine is ever here. A switch starts the page over on the new place.
import { useCallback, useEffect, useState } from 'react';
import './workspaces.css';
import { confirmLeave } from './base';
import { t, type MessageKey } from './i18n';
import { fileUnplacedBackups } from './local-backup.mjs';

export type Workspace = { id: string; name: string; kind: 'obsidian' | 'github' | 'folder' | 'sample'; current: boolean; available: boolean };
export type GitState = { branch: string | null; detached: boolean; ahead: number | null; hasUpstream: boolean };

/**
 * Another place is open on the server: load the page again from its top, so nothing this page holds (lists, an article, its undo
 * history) outlives the place it came from. Unsaved copies kept in this browser are filed under the place left first.
 */
export function startOverInNewPlace(left?: string) {
  try { if (left) fileUnplacedBackups(localStorage, left); } catch { /* storage can be blocked; there is then nothing kept to file */ }
  location.replace('/');
}

const kindName = (kind: Workspace['kind']) => t((kind === 'sample' ? 'workspace.kind.sample' : `setup.kind.${kind}.name`) as MessageKey);

const reasonKey = (code?: string): MessageKey => {
  if (code === 'unknownWorkspace') return 'workspace.err.unknown';
  const key = `setup.err.${code}` as MessageKey;
  return code && t(key) !== key ? key : 'workspace.err.failed';
};

/** The branch, and how many commits have not been sent. Nothing is said about a count of zero or one that cannot be made. */
export function GitBadge({ git }: { git: GitState }) {
  return <span className="git-state" data-testid="git-state">
    <span className="git-branch" title={t('git.branch')}><span className="sr-only">{t('git.branch')} </span>{git.detached ? t('git.detached') : git.branch}</span>
    {Boolean(git.ahead) && <span className="git-ahead">{t('git.unpushed', { n: git.ahead! })}</span>}
  </span>;
}

/** The list, read again whenever `live` turns on. A server that has no such list (or an unreadable one) leaves it empty. */
export function useWorkspaces(live: boolean) {
  const [list, setList] = useState<Workspace[]>([]);
  const [busy, setBusy] = useState<string | null>(null);
  const [problem, setProblem] = useState<MessageKey | null>(null);
  const read = useCallback(async () => {
    try {
      const r = await fetch('/api/workspaces');
      const body = await r.json();
      if (r.ok && Array.isArray(body.workspaces)) setList(body.workspaces);
    } catch { /* the rows on screen stay */ }
  }, []);
  useEffect(() => { if (live) void read(); }, [live, read]);
  const post = useCallback(async (route: 'switch' | 'remove', id: string, confirmed = false): Promise<void> => {
    if (route === 'switch' && !confirmed && confirmLeave && !confirmLeave(() => void post(route, id, true))) return;
    setBusy(id); setProblem(null);
    try {
      const r = await fetch(`/api/workspaces/${route}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id }) });
      const body = await r.json().catch(() => ({}));
      if (r.ok && route === 'switch') return startOverInNewPlace(body.previous);
      if (r.ok) setList(body.workspaces);
      else { setProblem(reasonKey(body.code)); await read(); }
    } catch { setProblem('workspace.err.failed'); }
    setBusy(null);
  }, [read]);
  return { list, busy, problem, open: (id: string) => void post('switch', id), remove: (id: string) => void post('remove', id) };
}

type Places = ReturnType<typeof useWorkspaces>;

/** One row per place. `removeAny`: every place but the open one can be taken off; otherwise only the ones that are gone. */
export function WorkspaceRows({ places, removeAny = false }: { places: Places; removeAny?: boolean }) {
  const { list, busy, problem } = places;
  return <>
    <ul className="ws-rows" aria-label={t('workspace.recent')}>{list.map(w => <li key={w.id} data-workspace={w.name} data-current={w.current || undefined} data-available={w.available}>
      {w.current || !w.available
        ? <span className="ws-place"><span className="ws-name">{w.name}</span><span className="ws-kind">{kindName(w.kind)}</span></span>
        : <button type="button" className="ws-place ws-open" disabled={busy !== null} aria-label={t('workspace.openAria', { name: w.name, kind: kindName(w.kind) })} onClick={() => places.open(w.id)}>
          <span className="ws-name">{w.name}</span><span className="ws-kind">{kindName(w.kind)}</span>
        </button>}
      {w.current && <span className="ws-note">{t('workspace.current')}</span>}
      {!w.current && w.available && busy === w.id && <span className="ws-note" role="status">{t('workspace.opening')}</span>}
      {!w.available && <span className="ws-note ws-missing">{t('workspace.missing')}</span>}
      {!w.current && (removeAny || !w.available) && <button type="button" className="ws-remove" disabled={busy !== null} aria-label={t('workspace.removeAria', { name: w.name })} onClick={() => places.remove(w.id)}>{t('workspace.remove')}</button>}
    </li>)}</ul>
    {problem && <p className="ws-problem" role="alert">{t(problem)}</p>}
  </>;
}

/** At the head of the sidebar: the open place by name and kind, and with two or more places the others one press away. */
export function WorkspaceBar({ places }: { places: Places }) {
  const [open, setOpen] = useState(false);
  const current = places.list.find(w => w.current);
  if (!current) return null;
  const place = <><span className="ws-name">{current.name}</span><span className="ws-kind">{kindName(current.kind)}</span></>;
  if (places.list.length < 2) return <div className="ws-bar is-single" data-testid="workspace-bar"><p className="ws-here">{place}</p></div>;
  return <div className="ws-bar" data-testid="workspace-bar" onKeyDown={e => { if (e.key === 'Escape' && open) { setOpen(false); (e.currentTarget.querySelector('.ws-toggle') as HTMLElement | null)?.focus(); } }}>
    <button type="button" className="ws-toggle" aria-expanded={open} onClick={() => setOpen(v => !v)}>
      <span className="sr-only">{t('workspace.switch')} </span>
      {place}
      <span className="ws-chevron" aria-hidden="true" />
    </button>
    {open && <WorkspaceRows places={places} />}
  </div>;
}
