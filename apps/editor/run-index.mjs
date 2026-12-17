// The plain list served from the workspace index (index.sqlite, kept current by the SyncEngine) instead of reading every
// file on each request. Runs under .bragi/runs are made lazily: a file gets one when it is opened or acted on. The list
// shows the runs that exist (their state: edited, finished, archived, waiting) and, for every other file in range, what
// its run would say before anyone opened it.
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { DEFAULT_HYGIENE, effectiveArchiveState, encodeRunKey, findPlaceholders, scanDrafts } from '@wle/core';
import { listScoped } from './scope.mjs';
import { materialize, plainDrafts, RUNS_DIR, slugFor, TARGET_ID } from './plain.mjs';

const hasRun = async dir => (await fs.readdir(dir).catch(() => [])).some(name => /^v\d+$/.test(name));

/**
 * One per workspace bridge. `bump()` after Bragi writes into the runs; `moved()` after it adds, renames or removes a file.
 * The signature is the index version (files written outside Bragi) and the run revision (Bragi's own writes): O(1).
 */
export function createRunIndex({ bridge, root, draftsRoot, list = listScoped, materialize: materializeRun = materialize }) {
  const engine = bridge.syncEngine();
  if (!engine) throw new Error('The workspace store is closed');
  // listingGen moves with every moved(): a listing read before it is never cached after it.
  let revision = 0, listingCache = null, listingGen = 0, following = null, closed = false;
  // Documents the index saw change: a file that already has a run gets it brought up to date (as the eager sync did).
  const changed = new Set();
  const off = engine.onIndexChanged(event => { for (const id of event.changed) changed.add(id); });
  const runsDir = path.join(root, RUNS_DIR);

  // An index never filled before (first open of this folder) is waited for once; any other answers at once.
  let first = (async () => {
    await engine.ready.catch(() => {});
    if (bridge.indexedDocs().length === 0) await engine.reconciled.catch(() => {});
  })();

  async function listing(scope) {
    const version = engine.version();
    if (listingCache?.version === version && listingCache.scope === scope) return listingCache;
    const gen = listingGen;
    const listed = await list(root, scope);
    const fresh = { version, scope, ...listed, slugs: new Map(listed.files.map(rel => [slugFor(rel), rel])) };
    if (gen === listingGen && version === engine.version()) listingCache = fresh;
    return fresh;
  }

  // One pass at a time: a caller that arrives while runs are being brought up to date waits for that pass (and any
  // change that came in during it) instead of reading the runs half done.
  async function pass() {
    while (changed.size) {
      const ids = [...changed];
      changed.clear();
      for (const rel of bridge.pathsOf(ids)) {
        // A pass that outlives its index (a move, a close) writes no further run.
        if (closed) return;
        if (!(await hasRun(path.join(runsDir, slugFor(rel))))) continue;
        if (closed) return;
        // Only a pass that wrote a version moves the revision (a run equal to its file, as after a save, stays put).
        if (await materializeRun(root, rel).catch(() => false)) revision++;
      }
    }
  }
  // finally() runs on a later turn, so `following` is always cleared after it is set.
  const follow = () => (following ??= pass().finally(() => { following = null; }));

  function synthesized(rel, slug, doc, file) {
    const title = doc?.title ?? path.posix.basename(rel).replace(/\.md$/i, '');
    // The author comes with the list (one settings read), not from a read of the settings file per row.
    const placeholders = doc?.marks?.length ? findPlaceholders(doc.marks.join('\n'), file.author) : [];
    return {
      slug, title, medium: 'article', path: path.join(file.runsReal, slug), stage: 'writing', stageLabel: '', lifecycle: 'draft', waitingOn: 'author',
      openDecisions: placeholders.length, placeholders, due: null, dueFrom: null, source: 'folder', prs: [],
      editorRuns: [{ key: encodeRunKey(`${slug}/v1`), relPath: `${slug}/v1`, targets: [{ id: TARGET_ID, title, medium: 'article', finished: false, placeholders }] }],
      overridden: false, archived: false, untouched: true, reasons: [], warnings: [], edited: false,
    };
  }

  return {
    engine,
    bridge,
    bump() { revision++; },
    moved() { revision++; listingGen++; listingCache = null; },
    signature: () => `i${engine.version()}.${revision}`,
    ready: () => first,
    listing,
    follow,
    /** The file a slug stands for, if it is in range. */
    async relForSlug(slug, scope) { return (await listing(scope)).slugs.get(slug) ?? null; },
    /** Makes a run for a file in range that has none yet; true when the slug has one afterwards. */
    async ensure(slug, scope) {
      if (typeof slug !== 'string' || !/^[a-z0-9][a-z0-9-]{0,120}$/.test(slug)) return false;
      if (await hasRun(path.join(runsDir, slug))) return true;
      const rel = await this.relForSlug(slug, scope);
      if (!rel) return false;
      // The cached list may still hold a file removed a moment ago: that is not found, not an error.
      try { await materialize(root, rel); } catch (error) { if (error.code === 'ENOENT') return false; throw error; }
      revision++;
      return hasRun(path.join(runsDir, slug));
    },
    /** The plain list, from the index and the runs that exist. Reads no file outside .bragi when nothing changed. */
    async dashboard(scope, scanOptions) {
      await first;
      await follow();
      const listed = await listing(scope);
      // The runs are read on every list: only opened files have one, and GitHub, TaskNotes or another process
      // (an agent through MCP) may have changed what they say without this server writing anything.
      await fs.mkdir(draftsRoot, { recursive: true });
      const scan = await scanDrafts(draftsRoot, scanOptions);
      const bySlug = new Map(plainDrafts(scan.drafts).map(d => [d.slug, d]));
      const docs = new Map(bridge.indexedDocs().map(d => [d.rel, d]));
      const file = { runsReal: scan.root, author: scan.author };
      const hygiene = scanOptions?.hygiene ?? scan.hygiene ?? DEFAULT_HYGIENE;
      const now = scanOptions?.now ?? new Date();
      // The listing already holds each file's slug (a hash): it is not worked out again per list.
      const drafts = await Promise.all([...listed.slugs].map(async ([slug, rel]) => {
        const doc = docs.get(rel), dir = path.posix.dirname(rel);
        const draft = bySlug.get(slug) ?? synthesized(rel, slug, doc, file);
        const fileMs = doc ? doc.updatedMs : await fs.stat(path.join(root, rel)).then(s => s.mtimeMs, () => 0);
        const editedMs = Math.max(0, ...draft.editorRuns.flatMap(r => r.targets.flatMap(t => [Date.parse(t.editedAt ?? '') || 0, Date.parse(t.finishedAt ?? '') || 0])));
        const updatedMs = Math.max(fileMs, editedMs);
        const lastActivityAt = updatedMs > 0 ? new Date(updatedMs).toISOString() : null;
        const arch = effectiveArchiveState({ ...draft, lastActivityAt }, hygiene, now);
        const placed = {
          ...draft,
          folder: dir === '.' ? '' : dir,
          file: path.posix.basename(rel),
          archived: arch.archived,
          lastActivityAt,
        };
        if (lastActivityAt) placed.updatedAt = lastActivityAt;
        else delete placed.updatedAt;
        if (arch.archivedBy) placed.archivedBy = arch.archivedBy;
        else delete placed.archivedBy;
        if (arch.autoArchivedAt) placed.autoArchivedAt = arch.autoArchivedAt;
        else delete placed.autoArchivedAt;
        return placed;
      }));
      drafts.sort((a, b) => (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0));
      return { scan, drafts, listing: listed };
    },
    close() { if (closed) return; closed = true; off(); },
  };
}
