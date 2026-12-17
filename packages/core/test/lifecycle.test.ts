import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readdir, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  BRAGI_SKILL_VERSION,
  DEFAULT_HYGIENE,
  buildQuery,
  effectiveArchiveState,
  hasNewVersionSinceArchive,
  installSkillFile,
  isAutoArchived,
  isDefaultCleanupCandidate,
  isInactiveDraft,
  isPrUnchecked,
  lifecycleOf,
  listDraftLines,
  listDrafts,
  loadSettings,
  parseResponse,
  recordedPrs,
  renderBragiWorkflowSkill,
  scanDrafts,
  setArchived,
  type Draft,
  type GithubClient,
  type HygieneDraftInput,
  type PrInfo,
} from '../src/index.ts';

const DAY_MS = 86_400_000;
const REF_NOW = new Date('2026-12-17T20:09:05.000Z');
const agoIso = (days: number) => new Date(REF_NOW.getTime() - days * DAY_MS).toISOString();

const recPr = (number: number, state: PrInfo['state'], extra: Partial<PrInfo> = {}): PrInfo => ({
  url: `https://github.com/example/site/pull/${number}`,
  number,
  state,
  repo: 'example/site',
  via: 'record',
  ...extra,
});

/**
 * Builds a deterministic 74-item fixture matching Design Doc Part 0.2 & 2.6:
 * - 8 awaiting-confirm (0.7..6.4d) -> draft
 * - 5 pr-unknown (finished, 1.7..12.8d) -> done
 * - 3 writing (2.3, 12.3, 12.3d) -> draft
 * - 9 confirmed (finished, 3.3..11.5d) -> done
 * - 24 published via recorded merged PR (11 without finish record, 13 with finish record;
 *   ages calibrated so >=30d has 2 items, >=14d has 10 items, >=7d has 21 items among all 44 done)
 * - 3 published via manual override (1 without finish record; 2 with recorded merged PR)
 * - 3 published via guessed PR only (all 3 have finish record)
 * - 19 manually archived
 */
function build74Fixture(withGithub = true): HygieneDraftInput[] {
  const items: HygieneDraftInput[] = [];
  const prState = (s: PrInfo['state']): PrInfo['state'] => (withGithub ? s : 'unknown');

  // 1..8: awaiting-confirm -> draft (8)
  const awaitingDays = [0.7, 1.3, 1.4, 1.7, 2.4, 4.3, 6.4, 6.4];
  awaitingDays.forEach((d, i) => {
    items.push({
      stage: 'awaiting-confirm',
      prs: [],
      editorRuns: [{ relPath: `await-${i}/v1`, listedAt: agoIso(d), targets: [{ id: 't', finished: false }] }],
      lastActivityAt: agoIso(d),
    });
  });

  // 9..13: pr-unknown (finished) -> done (5). Ages: 1.7, 1.7, 1.7, 5.3, 12.8 (1 item >= 7d)
  [1.7, 1.7, 1.7, 5.3, 12.8].forEach((d, i) => {
    items.push({
      stage: 'pr-unknown',
      hasRepo: true,
      prs: [],
      editorRuns: [{ relPath: `pru-${i}/v1`, listedAt: agoIso(d), targets: [{ id: 't', finished: true, finishedAt: agoIso(d) }] }],
      lastActivityAt: agoIso(d),
    });
  });

  // 14..16: writing -> draft (3). Ages: 2.3, 12.3, 12.3 (2 items become >=14d after 2 days)
  [2.3, 12.3, 12.3].forEach((d) => {
    items.push({
      stage: 'writing',
      prs: [],
      editorRuns: [],
      lastActivityAt: agoIso(d),
    });
  });

  // 17..25: confirmed (finished) -> done (9). Ages: 3.3, 3.4, 5.6, 5.6, 5.6, 5.8, 6.3, 10.3, 11.5 (2 items >= 7d)
  [3.3, 3.4, 5.6, 5.6, 5.6, 5.8, 6.3, 10.3, 11.5].forEach((d, i) => {
    items.push({
      stage: 'confirmed',
      prs: [],
      editorRuns: [{ relPath: `conf-${i}/v1`, listedAt: agoIso(d), targets: [{ id: 't', finished: true, finishedAt: agoIso(d) }] }],
      lastActivityAt: agoIso(d),
    });
  });

  // 26..49: 24 recorded merged PR items -> done (24).
  // 11 of these have NO finish record (merge is the sole reason -> become prUnchecked without GitHub).
  // Ages:
  //   12 items < 7d (4.3, 5.7 [with unfinished edits], 6.2 x10)
  //   7 items 7..14d (8.2, 10.7, 10.7, 12.3, 12.5, 12.6, 12.7) -> +1 more = 8 items 7..14d
  //   3 items 14..30d (19.4, 24.3, 25.0)
  //   2 items >= 30d (32.7, 33.8)
  const mergedSpecs: { age: number; finished: boolean; edited?: boolean }[] = [
    { age: 4.3, finished: false },
    { age: 5.7, finished: false, edited: true }, // merged PR with unfinished local edits
    { age: 6.2, finished: false },
    { age: 6.2, finished: false },
    { age: 6.2, finished: false },
    { age: 6.2, finished: false },
    { age: 6.2, finished: false },
    { age: 6.2, finished: false },
    { age: 6.2, finished: false },
    { age: 6.2, finished: false },
    { age: 6.2, finished: false },
    { age: 6.2, finished: true },
    { age: 8.2, finished: true },
    { age: 10.7, finished: true },
    { age: 10.7, finished: true },
    { age: 12.3, finished: true },
    { age: 12.5, finished: true },
    { age: 12.6, finished: true },
    { age: 12.7, finished: true },
    { age: 12.7, finished: true },
    { age: 19.4, finished: true },
    { age: 24.3, finished: true },
    { age: 32.7, finished: true },
    { age: 33.8, finished: true },
  ];
  mergedSpecs.forEach((s, i) => {
    items.push({
      stage: withGithub ? 'published' : 'awaiting-confirm',
      hasRepo: true,
      prs: [recPr(100 + i, prState('merged'), { mergedAt: agoIso(s.age) })],
      editorRuns: s.finished
        ? [{ relPath: `m-${i}/v1`, listedAt: agoIso(s.age + 1), targets: [{ id: 't', finished: true, finishedAt: agoIso(s.age) }] }]
        : [{ relPath: `m-${i}/v1`, listedAt: agoIso(s.age + 1), targets: [{ id: 't', finished: false, ...(s.edited ? { editedAt: agoIso(s.age) } : {}) }] }],
      edited: Boolean(s.edited),
      lastActivityAt: agoIso(s.age),
    });
  });

  // 50..52: 3 guessed PRs only (via report / branch), all finished -> done (3). Ages: 18.5, 20.3, 27.4 (3 items 14..30d)
  [18.5, 20.3, 27.4].forEach((d, i) => {
    items.push({
      stage: 'published',
      prs: [{ state: prState('merged'), via: i % 2 === 0 ? 'report' : 'branch' }],
      editorRuns: [{ relPath: `g-${i}/v1`, listedAt: agoIso(d), targets: [{ id: 't', finished: true, finishedAt: agoIso(d) }] }],
      lastActivityAt: agoIso(d),
    });
  });

  // 53..55: 3 manual override published -> done (3). Ages: 25.4, 25.6, 29.5 (3 items 14..30d; note 29.5 < 30 so total >=30d is 2, >=14d is 10, >=7d is 21)
  [
    { age: 25.4, pr: recPr(56, prState('merged')) },
    { age: 25.6, pr: null },
    { age: 29.5, pr: recPr(50, prState('merged')) },
  ].forEach((o, i) => {
    items.push({
      stage: 'published',
      overridden: true,
      overrideStage: 'published',
      overrideUpdatedAt: agoIso(o.age),
      prs: o.pr ? [o.pr] : [],
      editorRuns: i === 0 ? [] : [{ relPath: `ov-${i}/v1`, listedAt: agoIso(o.age + 1), targets: [{ id: 't', finished: true, finishedAt: agoIso(o.age) }] }],
      lastActivityAt: agoIso(o.age),
    });
  });

  // 56..74: 19 manually archived -> Archive (19)
  for (let i = 0; i < 19; i++) {
    items.push({
      stage: i < 10 ? 'awaiting-confirm' : i < 14 ? 'confirmed' : i === 14 ? 'pr-unknown' : 'published',
      archivedExplicit: true,
      prs: i >= 15 ? [recPr(400 + i, prState('merged'))] : [],
      editorRuns: [{ relPath: `ar-${i}/v1`, listedAt: agoIso(10 + i), targets: [{ id: 't', finished: i >= 10 }] }],
      lastActivityAt: agoIso(10 + i),
    });
  }

  assert.equal(items.length, 74);
  return items;
}

test('PR1 #1 & #2: 74-item fixture classifies into 11 draft / 44 done / 19 archived, and auto-archive 7/14/30d moves 21/10/2 items non-destructively', () => {
  const items = build74Fixture(true);
  const count = (autoArchiveDoneDays: null | 7 | 14 | 30) => {
    let draft = 0;
    let done = 0;
    let archived = 0;
    let autoMoved = 0;
    for (const item of items) {
      const lifecycle = lifecycleOf(item);
      const arch = effectiveArchiveState({ ...item, lifecycle }, { autoArchiveDoneDays }, REF_NOW);
      if (arch.archived) {
        archived++;
        if (arch.archivedBy === 'auto') autoMoved++;
      } else if (lifecycle === 'done') {
        done++;
      } else {
        draft++;
      }
    }
    return { draft, done, archived, autoMoved };
  };

  assert.deepEqual(count(null), { draft: 11, done: 44, archived: 19, autoMoved: 0 });
  assert.deepEqual(count(7), { draft: 11, done: 23, archived: 40, autoMoved: 21 });
  assert.deepEqual(count(14), { draft: 11, done: 34, archived: 29, autoMoved: 10 });
  assert.deepEqual(count(30), { draft: 11, done: 42, archived: 21, autoMoved: 2 });
  // Turning back off returns every single item to 11/44/19.
  assert.deepEqual(count(null), { draft: 11, done: 44, archived: 19, autoMoved: 0 });
});

test('PR1 #2 (disk non-destructive) & #3 (archived: false persists across reloads)', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'wle-pr1-auto-'));
  try {
    const root = path.join(tmp, 'drafts');
    const dir = path.join(root, 'done-old');
    const run = path.join(dir, 'editor-run-v1');
    const ed = path.join(run, '05_final', 'editor', 't1');
    await mkdir(ed, { recursive: true });
    await writeFile(path.join(run, 'source.md'), '# Done\n');
    await writeFile(path.join(run, 'editor-targets.json'), JSON.stringify({ targets: [{ id: 't1', title: 'Done', source: 'source.md' }] }));
    const oldDate = new Date('2026-11-20T00:00:00.000Z');
    await writeFile(path.join(ed, 'finished.json'), JSON.stringify({ finishedAt: oldDate.toISOString() }));
    await utimes(path.join(run, 'editor-targets.json'), oldDate, oldDate);
    await utimes(path.join(ed, 'finished.json'), oldDate, oldDate);

    const snapshotFiles = async (d: string): Promise<string[]> => {
      const out: string[] = [];
      for (const e of await readdir(d, { withFileTypes: true })) {
        const p = path.join(d, e.name);
        if (e.isDirectory()) out.push(...await snapshotFiles(p));
        else {
          const s = await stat(p);
          out.push(`${path.relative(root, p)}:${s.size}:${Math.trunc(s.mtimeMs)}`);
        }
      }
      return out.sort();
    };
    const before = await snapshotFiles(root);

    // Auto-archive ON (14d): computed in memory without touching any files on disk.
    const onScan = await scanDrafts(root, { github: null, indexFile: null, hygiene: { autoArchiveDoneDays: 14, inactiveDraftDays: 14 }, now: REF_NOW });
    assert.equal(onScan.drafts[0].lifecycle, 'done');
    assert.equal(onScan.drafts[0].archived, true);
    assert.equal(onScan.drafts[0].archivedBy, 'auto');
    assert.ok(onScan.drafts[0].autoArchivedAt);
    assert.deepEqual(await snapshotFiles(root), before, 'auto-archive never writes to disk');

    // Auto-archive OFF: returns immediately to Done, still zero writes.
    const offScan = await scanDrafts(root, { github: null, indexFile: null, hygiene: { autoArchiveDoneDays: null, inactiveDraftDays: 14 }, now: REF_NOW });
    assert.equal(offScan.drafts[0].archived, false);
    assert.equal(offScan.drafts[0].archivedBy, undefined);
    assert.deepEqual(await snapshotFiles(root), before);

    // Restore 1 auto-archived item with archived: false -> persists in status.override.json and survives reload.
    const res = await setArchived(root, 'done-old', false);
    assert.equal(res.previous, null);
    assert.deepEqual(JSON.parse(await readFile(path.join(dir, 'status.override.json'), 'utf8')), { archived: false });

    const afterOptOut = await scanDrafts(root, { github: null, indexFile: null, hygiene: { autoArchiveDoneDays: 7, inactiveDraftDays: 14 }, now: REF_NOW });
    assert.equal(afterOptOut.drafts[0].archived, false);
    assert.equal(afterOptOut.drafts[0].archivedExplicit, false);
    assert.equal(afterOptOut.drafts[0].lifecycle, 'done');
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('PR1 #4: new version after PR merge or manual override returns to draft; missing mergedAt keeps done; manual archive shows hasNewVersion', () => {
  // Merged PR with mergedAt older than unfinished v2.listedAt -> draft
  assert.equal(
    lifecycleOf({
      prs: [recPr(10, 'merged', { mergedAt: '2026-12-10T00:00:00Z' })],
      editorRuns: [
        { relPath: 'a/editor-run-v1', listedAt: '2026-12-09T00:00:00Z', targets: [{ finished: true, finishedAt: '2026-12-09T12:00:00Z' }] },
        { relPath: 'a/editor-run-v2', listedAt: '2026-12-11T00:00:00Z', targets: [{ finished: false }] },
      ],
    }),
    'draft',
  );

  // Merged PR with mergedAt missing -> stays done
  assert.equal(
    lifecycleOf({
      prs: [recPr(10, 'merged')],
      editorRuns: [
        { relPath: 'a/editor-run-v2', listedAt: '2026-12-11T00:00:00Z', targets: [{ finished: false }] },
      ],
    }),
    'done',
  );

  // Manual override published with overrideUpdatedAt older than unfinished v2.listedAt -> draft
  assert.equal(
    lifecycleOf({
      overrideStage: 'published',
      overrideUpdatedAt: '2026-12-10T00:00:00Z',
      editorRuns: [
        { relPath: 'a/editor-run-v2', listedAt: '2026-12-11T00:00:00Z', targets: [{ finished: false }] },
      ],
    }),
    'draft',
  );

  // Manual override confirmed with overrideUpdatedAt newer than unfinished v1.listedAt -> stays done
  assert.equal(
    lifecycleOf({
      overrideStage: 'confirmed',
      overrideUpdatedAt: '2026-12-12T00:00:00Z',
      editorRuns: [
        { relPath: 'a/editor-run-v1', listedAt: '2026-12-11T00:00:00Z', targets: [{ finished: false }] },
      ],
    }),
    'done',
  );

  // Manual archive keeps archived: true and sets hasNewVersion when a newer unfinished run arrives
  const manualArchived: HygieneDraftInput = {
    archivedExplicit: true,
    overrideUpdatedAt: '2026-12-10T00:00:00Z',
    editorRuns: [{ relPath: 'a/editor-run-v2', listedAt: '2026-12-12T00:00:00Z', targets: [{ finished: false }] }],
  };
  assert.equal(effectiveArchiveState(manualArchived, { autoArchiveDoneDays: null }, REF_NOW).archived, true);
  assert.equal(effectiveArchiveState(manualArchived, { autoArchiveDoneDays: null }, REF_NOW).archivedBy, 'author');
  assert.equal(hasNewVersionSinceArchive(manualArchived), true);
});

test('PR1 #5: drafts are NEVER auto-archived under any setting, and all exclusion guards hold', () => {
  const veryOld = agoIso(365);
  for (const days of [7, 14, 30] as const) {
    assert.equal(isAutoArchived({ lifecycle: 'draft', lastActivityAt: veryOld }, { autoArchiveDoneDays: days }, REF_NOW), false);
  }
  const baseDone: HygieneDraftInput = { lifecycle: 'done', lastActivityAt: agoIso(20), prs: [] };
  assert.equal(isAutoArchived(baseDone, { autoArchiveDoneDays: 14 }, REF_NOW), true);
  // Open recorded PR -> excluded
  assert.equal(isAutoArchived({ ...baseDone, prs: [recPr(5, 'open')] }, { autoArchiveDoneDays: 14 }, REF_NOW), false);
  // prUnchecked -> excluded
  assert.equal(isAutoArchived({ ...baseDone, prUnchecked: true }, { autoArchiveDoneDays: 14 }, REF_NOW), false);
  // Upcoming due -> excluded; past due -> allowed
  assert.equal(isAutoArchived({ ...baseDone, due: '2026-12-20' }, { autoArchiveDoneDays: 14 }, REF_NOW), false);
  assert.equal(isAutoArchived({ ...baseDone, due: '2026-12-17' }, { autoArchiveDoneDays: 14 }, REF_NOW), false);
  assert.equal(isAutoArchived({ ...baseDone, due: '2026-12-01' }, { autoArchiveDoneDays: 14 }, REF_NOW), true);
  // Unfinished edits -> excluded
  assert.equal(isAutoArchived({ ...baseDone, edited: true }, { autoArchiveDoneDays: 14 }, REF_NOW), false);
  // AI working -> excluded
  assert.equal(isAutoArchived({ ...baseDone, aiWorking: true }, { autoArchiveDoneDays: 14 }, REF_NOW), false);
  // archivedExplicit: false -> excluded
  assert.equal(isAutoArchived({ ...baseDone, archivedExplicit: false }, { autoArchiveDoneDays: 14 }, REF_NOW), false);
  // Unknown date -> excluded
  assert.equal(isAutoArchived({ ...baseDone, lastActivityAt: null, updatedAt: undefined }, { autoArchiveDoneDays: 14 }, REF_NOW), false);
});

test('PR1 #7: guessed PRs (via report or branch) are excluded from lifecycle done and recordedPrs badges', () => {
  const guessedOnly: PrInfo[] = [
    { url: 'https://github.com/example/site/pull/1', number: 1, state: 'merged', via: 'report' },
    { url: 'https://github.com/example/site/pull/2', number: 2, state: 'merged', via: 'branch' },
  ];
  assert.deepEqual(recordedPrs(guessedOnly), []);
  // Without finished run or manual override, guessed merged PR does NOT make it done.
  assert.equal(lifecycleOf({ prs: guessedOnly, editorRuns: [{ relPath: 'x/v1', targets: [{ finished: false }] }] }), 'draft');
  // With finished run, it is done (from step 3) and still has no recorded PR badges.
  assert.equal(lifecycleOf({ prs: guessedOnly, editorRuns: [{ relPath: 'x/v1', targets: [{ finished: true }] }] }), 'done');
});

test('PR1 #8: reading 74-item fixture without GitHub marks exactly 11 items prUnchecked and excludes them from cleanup & auto-archive', () => {
  const items = build74Fixture(false);
  const unchecked = items.filter((item) => !item.archivedExplicit && isPrUnchecked(item));
  assert.equal(unchecked.length, 11);
  for (const item of unchecked) {
    assert.equal(isAutoArchived({ ...item, prUnchecked: true }, { autoArchiveDoneDays: 7 }, REF_NOW), false);
    assert.equal(isInactiveDraft({ ...item, prUnchecked: true }, { inactiveDraftDays: 7 }, REF_NOW), false);
  }
});

test('PR1 #9: MCP listDrafts returns lifecycle, archived, archivedBy, prUnchecked, lastActivityAt while preserving stage; CLI hides archived by default and shows with --archived', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'wle-pr1-mcp-'));
  try {
    const root = path.join(tmp, 'drafts');
    // 1) Active draft with recorded PR (unchecked without GitHub)
    const d1 = path.join(root, 'pr-only');
    await mkdir(d1, { recursive: true });
    await writeFile(path.join(d1, 'article.yaml'), 'repo: example/site\npr: [99]\n');
    // 2) Manually archived confirmed draft
    const d2 = path.join(root, 'archived-done');
    const ed2 = path.join(d2, 'editor-run-v1', '05_final', 'editor', 't1');
    await mkdir(ed2, { recursive: true });
    await writeFile(path.join(d2, 'editor-run-v1', 'source.md'), '# A\n');
    await writeFile(path.join(d2, 'editor-run-v1', 'editor-targets.json'), JSON.stringify({ targets: [{ id: 't1', title: 'Archived Done', source: 'source.md' }] }));
    await writeFile(path.join(ed2, 'finished.json'), JSON.stringify({ finishedAt: '2026-12-01T00:00:00Z' }));
    await writeFile(path.join(d2, 'status.override.json'), JSON.stringify({ archived: true }));

    const res = await listDrafts({ draftsRoot: root, taskNotesDir: null, draftsIndex: null, github: null, now: REF_NOW });
    const by = Object.fromEntries(res.drafts.map((d) => [d.slug, d]));

    assert.equal(by['pr-only'].stage, 'awaiting-confirm');
    assert.equal(by['pr-only'].lifecycle, 'draft');
    assert.equal(by['pr-only'].archived, false);
    assert.equal(by['pr-only'].prUnchecked, true);
    assert.equal(by['pr-only'].lastActivityAt, null);

    assert.equal(by['archived-done'].stage, 'confirmed');
    assert.equal(by['archived-done'].lifecycle, 'done');
    assert.equal(by['archived-done'].archived, true);
    assert.equal(by['archived-done'].archivedBy, 'author');
    assert.ok(typeof by['archived-done'].lastActivityAt === 'string');

    // CLI default hides archived; --archived includes it.
    const defaultLines = await listDraftLines({ draftsRoot: root, taskNotesDir: null, draftsIndex: null, github: null });
    assert.deepEqual(defaultLines.lines.map((l) => l.split('\t')[0]), ['pr-only']);
    const withArchived = await listDraftLines({ draftsRoot: root, taskNotesDir: null, draftsIndex: null, github: null, includeArchived: true });
    assert.deepEqual(withArchived.lines.map((l) => l.split('\t')[0]).sort(), ['archived-done', 'pr-only']);

    // With GitHub returning merged PR + mergedAt -> pr-only becomes done, prUnchecked cleared
    const gh: GithubClient = async () => ({
      'example/site': [recPr(99, 'merged', { mergedAt: '2026-12-10T00:00:00Z' })],
    });
    const resGh = await listDrafts({ draftsRoot: root, taskNotesDir: null, draftsIndex: null, github: gh, now: REF_NOW });
    const prOnlyGh = resGh.drafts.find((d) => d.slug === 'pr-only')!;
    assert.equal(prOnlyGh.stage, 'published');
    assert.equal(prOnlyGh.lifecycle, 'done');
    assert.equal(prOnlyGh.prUnchecked, undefined);
    assert.equal(prOnlyGh.prs[0].mergedAt, '2026-12-10T00:00:00Z');
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('PR1 #12: invalid hygiene values in BRAGI_CONFIG warn and fall back to defaults without failing startup', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'wle-pr1-cfg-'));
  try {
    const cfg1 = path.join(tmp, 'bad-values.json');
    await writeFile(cfg1, JSON.stringify({ hygiene: { autoArchiveDoneDays: 99, inactiveDraftDays: 'invalid', extra: true } }));
    const s1 = loadSettings({ BRAGI_CONFIG: cfg1 });
    assert.deepEqual(s1.hygiene, DEFAULT_HYGIENE);
    assert.ok(s1.warnings.some((w) => w.includes('hygiene.autoArchiveDoneDays')));
    assert.ok(s1.warnings.some((w) => w.includes('hygiene.inactiveDraftDays')));

    const cfg2 = path.join(tmp, 'bad-shape.json');
    await writeFile(cfg2, JSON.stringify({ hygiene: 'not-an-object' }));
    const s2 = loadSettings({ BRAGI_CONFIG: cfg2 });
    assert.deepEqual(s2.hygiene, DEFAULT_HYGIENE);
    assert.ok(s2.warnings.some((w) => w.includes('"hygiene"')));

    const cfg3 = path.join(tmp, 'valid.json');
    await writeFile(cfg3, JSON.stringify({ hygiene: { autoArchiveDoneDays: 14, inactiveDraftDays: 30 } }));
    const s3 = loadSettings({ BRAGI_CONFIG: cfg3 });
    assert.deepEqual(s3.hygiene, { autoArchiveDoneDays: 14, inactiveDraftDays: 30 });
    assert.deepEqual(s3.warnings, []);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('GitHub GraphQL query includes mergedAt and parseResponse preserves it', () => {
  const q = buildQuery({ 'example/site': [42] });
  assert.match(q, /\bmergedAt\b/);
  const parsed = parseResponse(
    { 'example/site': [42] },
    {
      r0: {
        list: { nodes: [] },
        n42: {
          number: 42,
          title: 'Ship',
          url: 'https://github.com/example/site/pull/42',
          state: 'MERGED',
          isDraft: false,
          mergedAt: '2026-12-10T12:34:56Z',
          headRefName: 'feat/ship',
          headRefOid: 'abcdef1234567890',
        },
      },
    },
  );
  assert.equal(parsed['example/site'][0].mergedAt, '2026-12-10T12:34:56Z');
});

test('Skill v2 skips archived drafts and never overwrites user-customized SKILL.md', async () => {
  assert.equal(BRAGI_SKILL_VERSION, 2);
  const rendered = renderBragiWorkflowSkill();
  assert.match(rendered, /Skip archived drafts/);
  assert.match(rendered, /bragi-managed: v2/);

  const tmp = await mkdtemp(path.join(os.tmpdir(), 'wle-pr1-skill-'));
  try {
    const file = path.join(tmp, 'SKILL.md');
    const custom = '# My custom bragi skill\n';
    await writeFile(file, custom);
    const res = await installSkillFile(file);
    assert.equal(res.action, 'skip_customized');
    assert.equal(await readFile(file, 'utf8'), custom);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('isDefaultCleanupCandidate excludes drafts with due date, open decisions, unfinished edits, or AI work', () => {
  assert.equal(isDefaultCleanupCandidate({ due: null, openDecisions: 0, edited: false, aiWorking: false }), true);
  assert.equal(isDefaultCleanupCandidate({ due: '2026-12-30', openDecisions: 0, edited: false }), false);
  assert.equal(isDefaultCleanupCandidate({ due: null, openDecisions: 2, edited: false }), false);
  assert.equal(isDefaultCleanupCandidate({ due: null, openDecisions: 0, edited: true }), false);
  assert.equal(isDefaultCleanupCandidate({ due: null, openDecisions: 0, edited: false, aiWorking: true }), false);
});

test('B5 regression: archiving/restoring/opting-out status.override.json never reverts a newer draft back to done, separates archivedAt, and still respects manual override edits', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'wle-pr1-b5-'));
  try {
    const root = path.join(tmp, 'drafts');
    const dir = path.join(root, 'override-new-ver');
    const v2 = path.join(dir, 'editor-run-v2');
    await mkdir(v2, { recursive: true });
    await writeFile(path.join(v2, 'source.md'), '# v2\n');
    const targetsFile = path.join(v2, 'editor-targets.json');
    await writeFile(targetsFile, JSON.stringify({ targets: [{ id: 't1', title: 'v2', source: 'source.md' }] }));
    const overrideFile = path.join(dir, 'status.override.json');
    await writeFile(overrideFile, JSON.stringify({ stage: 'published' }, null, 2) + '\n');

    // T1: status.override.json written; T2 (> T1): unfinished v2 listed -> lifecycle must be 'draft'.
    const t1 = new Date('2026-11-01T00:00:00.000Z');
    const t2 = new Date('2026-11-10T00:00:00.000Z');
    await utimes(overrideFile, t1, t1);
    await utimes(targetsFile, t2, t2);
    await utimes(path.join(v2, 'source.md'), t2, t2);

    const before = (await scanDrafts(root, { github: null, indexFile: null, hygiene: { autoArchiveDoneDays: 7, inactiveDraftDays: 14 }, now: REF_NOW })).drafts[0];
    assert.equal(before.lifecycle, 'draft');
    assert.equal(before.archived, false);

    // Manually archive -> status.override.json mtime advances to now (> t2), but stageSetAt stays at T1!
    await setArchived(root, 'override-new-ver', true);
    const archivedScan = (await scanDrafts(root, { github: null, indexFile: null, hygiene: { autoArchiveDoneDays: 7, inactiveDraftDays: 14 }, now: REF_NOW })).drafts[0];
    assert.equal(archivedScan.archived, true);
    assert.equal(archivedScan.archivedBy, 'author');
    assert.equal(archivedScan.lifecycle, 'draft', 'archiving must not turn a draft with a newer run into done');
    assert.equal(archivedScan.hasNewVersion, undefined, 'v2 arrived before archiving, so hasNewVersion must stay false');

    // Repeating setArchived(true) is a no-op and does not touch status.override.json mtime.
    const mtimeBeforeRepeat = (await stat(overrideFile)).mtimeMs;
    await new Promise((r) => setTimeout(r, 25));
    const rep = await setArchived(root, 'override-new-ver', true);
    assert.equal(rep.previous, true);
    assert.equal((await stat(overrideFile)).mtimeMs, mtimeBeforeRepeat);

    // A genuinely newer unfinished v3 arriving AFTER archive sets hasNewVersion: true.
    const v3 = path.join(dir, 'editor-run-v3');
    await mkdir(v3, { recursive: true });
    await writeFile(path.join(v3, 'source.md'), '# v3\n');
    const t3File = path.join(v3, 'editor-targets.json');
    await writeFile(t3File, JSON.stringify({ targets: [{ id: 't1', title: 'v3', source: 'source.md' }] }));
    const tAfterArchive = new Date(Date.now() + 60_000);
    await utimes(t3File, tAfterArchive, tAfterArchive);
    const withV3 = (await scanDrafts(root, { github: null, indexFile: null, now: REF_NOW })).drafts[0];
    assert.equal(withV3.hasNewVersion, true, 'v3 arrived after archive so hasNewVersion must be true');
    await rm(v3, { recursive: true, force: true });

    // Restore / opt-out (archived: false) and Undo (archived: null) -> MUST stay draft (not done, not auto-archived)!
    await setArchived(root, 'override-new-ver', false);
    const afterFalse = (await scanDrafts(root, { github: null, indexFile: null, hygiene: { autoArchiveDoneDays: 7, inactiveDraftDays: 14 }, now: REF_NOW })).drafts[0];
    assert.equal(afterFalse.lifecycle, 'draft', 'restoring with archived:false must keep lifecycle draft');
    assert.equal(afterFalse.archived, false);

    await setArchived(root, 'override-new-ver', null);
    const afterNull = (await scanDrafts(root, { github: null, indexFile: null, hygiene: { autoArchiveDoneDays: 7, inactiveDraftDays: 14 }, now: REF_NOW })).drafts[0];
    assert.equal(afterNull.lifecycle, 'draft', 'undoing to archived:null must keep lifecycle draft and not auto-archive');
    assert.equal(afterNull.archived, false);

    // External manual edit of status.override.json with a newer mtime (> t2) DOES take effect and mark done.
    await writeFile(overrideFile, JSON.stringify({ stage: 'published', note: 're-published manually' }, null, 2) + '\n');
    const tManual = new Date(Date.now() + 120_000);
    await utimes(overrideFile, tManual, tManual);
    const afterManual = (await scanDrafts(root, { github: null, indexFile: null, now: REF_NOW })).drafts[0];
    assert.equal(afterManual.lifecycle, 'done', 'external manual edit of status.override.json restores done');
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});
