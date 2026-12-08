// The unsaved copy of an article the editor keeps in this browser (localStorage) until the server has the text.
// A copy is filed under the place the article belongs to (`workspace`, a name the server gives that does not reveal the path):
// two places can hold an article at the same path, and so at the same address, and a copy must only ever open where it was made.
// Copies kept before they were filed by place have no place in their key (`wle:<run>:<target>`); they belong to the place that was
// open then, so the editor takes one when it opens its article, and leaving a place files all that are left under it.
const UNPLACED = 'wle:';

export const backupKey = (workspace, runId, id) => (workspace ? `wle@${workspace}:${runId}:${id}` : `${UNPLACED}${runId}:${id}`);

/** The copy for this article of this place, or null. An unplaced copy of the same address is filed under this place on the way. */
export function takeBackup(storage, workspace, runId, id) {
  const key = backupKey(workspace, runId, id);
  const filed = storage.getItem(key);
  if (filed !== null || !workspace) return filed;
  const unplaced = `${UNPLACED}${runId}:${id}`;
  const raw = storage.getItem(unplaced);
  if (raw === null) return null;
  storage.setItem(key, raw);
  storage.removeItem(unplaced);
  return raw;
}

/** Leaving `previous`: every copy not yet filed by place is filed under it. A copy already filed there is newer and is kept. */
export function fileUnplacedBackups(storage, previous) {
  const keys = [];
  for (let i = 0; i < storage.length; i += 1) { const key = storage.key(i); if (key?.startsWith(UNPLACED)) keys.push(key); }
  for (const key of keys) {
    const filed = `wle@${previous}:${key.slice(UNPLACED.length)}`;
    if (storage.getItem(filed) === null) storage.setItem(filed, storage.getItem(key));
    storage.removeItem(key);
  }
}
