// The places the writer has opened lately (`recentWorkspaces` in the settings file), newest first. A place's folder path stays
// in that file: what leaves this module for the page is `publicWorkspace`, which has the folder's own name and nothing of where it is.
import { createHash } from 'node:crypto';
import path from 'node:path';

export const MAX_RECENT = 5;
const KINDS = ['obsidian', 'github', 'folder', 'sample'];

export const workspaceId = vault => `ws_${createHash('sha256').update(path.resolve(vault)).digest('hex').slice(0, 8)}`;

// The saved list is read leniently: a damaged entry is dropped, and never makes the rest of the settings unreadable.
function entry(raw) {
  if (!raw || typeof raw.vault !== 'string' || !path.isAbsolute(raw.vault)) return null;
  const scope = raw.scope && KINDS.includes(raw.scope.kind) && Array.isArray(raw.scope.folders) ? raw.scope : null;
  return {
    id: workspaceId(raw.vault), vault: raw.vault, name: path.basename(raw.vault), kind: scope?.kind ?? 'folder', scope,
    git: scope?.kind === 'github' ? { commit: true } : null, lastOpenedAt: typeof raw.lastOpenedAt === 'string' ? raw.lastOpenedAt : '',
  };
}

// Newest first; the first mention of a folder wins.
function newest(entries) {
  const seen = new Set();
  return entries.filter(e => e && !seen.has(e.id) && seen.add(e.id)).slice(0, MAX_RECENT);
}

/** The place a settings object points at, or null when it names none (first launch, or a server layout). */
const placeOf = (settings, lastOpenedAt) => (settings?.layout === 'plain' ? entry({ vault: settings.vault, scope: settings.scope, lastOpenedAt }) : null);

/** The list as it stands for these settings: the open place first. A file written before the list existed has that one entry. */
export function recentWorkspaces(settings) {
  const saved = (Array.isArray(settings?.recentWorkspaces) ? settings.recentWorkspaces : []).map(entry);
  const open = placeOf(settings, '');
  if (!open) return newest(saved);
  return newest([{ ...open, lastOpenedAt: saved.find(e => e?.id === open.id)?.lastOpenedAt ?? '' }, ...saved]);
}

/** The list to save when the settings move from `previous` to `next`: the new place, then the one just left, then the rest. */
export function rememberWorkspace(previous, next, at = new Date().toISOString()) {
  return newest([placeOf(next, at), ...recentWorkspaces(previous)]);
}

export const publicWorkspace = (e, { current, available }) => ({ id: e.id, name: e.name, kind: e.kind, folderCount: e.scope?.folders.length ?? 0, current, available });
