import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createEditorServer } from '../server.mjs';
import { syncWorkspace } from '../plain.mjs';
import { canonicalHash, viewOf } from '../src/routes.ts';
import { queueCounts, queueOf } from '../src/drafts-view.ts';

async function startPlainServer({ files, config = null, withConfig = false }) {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'wle-pr1-editor-'));
  const vault = path.join(tmp, 'vault');
  const storeDir = path.join(tmp, 'store');
  await mkdir(vault, { recursive: true });
  for (const [rel, body] of Object.entries(files)) {
    const abs = path.join(vault, rel);
    await mkdir(path.dirname(abs), { recursive: true });
    await writeFile(abs, body);
  }
  let configFile = null;
  if (withConfig || config) {
    configFile = path.join(tmp, 'bragi.config.json');
    await writeFile(configFile, JSON.stringify({ vault, layout: 'plain', ...(config ?? {}) }, null, 2));
  }
  const server = await createEditorServer({
    draftsRoot: path.join(vault, '.bragi', 'runs'),
    ledgerDir: path.join(vault, '.bragi', 'ledger'),
    plainRoot: vault,
    storeDir,
    port: 0,
    github: null,
    taskNotesDir: null,
    distill: null,
    ...(configFile ? { setup: { configFile, env: { ...process.env, BRAGI_CONFIG: configFile } } } : {}),
  });
  const origin = `http://127.0.0.1:${server.address().port}`;
  const get = async (url) => {
    const r = await fetch(origin + url);
    return { status: r.status, body: await r.json() };
  };
  const post = async (url, body) => {
    const r = await fetch(origin + url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin },
      body: JSON.stringify(body),
    });
    return { status: r.status, body: await r.json() };
  };
  const put = async (url, body) => {
    const r = await fetch(origin + url, {
      method: 'PUT',
      headers: { 'content-type': 'application/json', origin },
      body: JSON.stringify(body),
    });
    return { status: r.status, body: await r.json() };
  };
  return {
    tmp,
    vault,
    configFile,
    origin,
    get,
    post,
    put,
    close: async () => {
      await new Promise(resolve => server.close(resolve));
      await rm(tmp, { recursive: true, force: true });
    },
  };
}

test('PR1 #10: legacy URLs redirect to canonical routes (#/published, #/others, #/finished -> #/done; #/agents -> #/)', () => {
  assert.equal(canonicalHash('#/published'), '#/done');
  assert.equal(canonicalHash('#/others'), '#/done');
  assert.equal(canonicalHash('#/finished'), '#/done');
  assert.equal(canonicalHash('#/agents'), '#/');
  assert.equal(canonicalHash('#/connect'), '#/settings');
  assert.equal(canonicalHash('#/done'), null);
  assert.equal(canonicalHash('#/'), null);

  assert.equal(viewOf('#/published'), 'done');
  assert.equal(viewOf('#/others'), 'done');
  assert.equal(viewOf('#/finished'), 'done');
  assert.equal(viewOf('#/agents'), 'mine');
  assert.equal(viewOf('#/done'), 'done');
  assert.equal(viewOf('#/archived'), 'archived');
});

test('PR1 #11: 300-file plain folder starts with 0 drafts (even with frontmatter published: false); opening does not add a draft; editing 1 makes 1 draft', async () => {
  const files = {};
  for (let i = 0; i < 300; i++) {
    files[`note-${String(i).padStart(3, '0')}.md`] = `---\ntitle: Note ${i}\npublished: false\n---\n\nBody ${i}.\n`;
  }
  const app = await startPlainServer({ files });
  try {
    const initial = (await app.get('/api/dashboard')).body;
    assert.equal(initial.drafts.length, 300);
    assert.equal(initial.drafts.every(d => d.untouched === true), true, 'all 300 files start untouched');
    assert.deepEqual(queueCounts(initial.drafts), { draft: 0, done: 0, archived: 0 });

    // Open one file without editing -> still 0 drafts!
    const first = initial.drafts[0];
    const base = `/r/${first.editorRuns[0].key}`;
    const opened = (await app.get(`${base}/api/drafts/text`)).body;
    const afterOpen = (await app.get('/api/dashboard')).body;
    assert.deepEqual(queueCounts(afterOpen.drafts), { draft: 0, done: 0, archived: 0 }, 'opening alone does not increase drafts count');

    // Edit that one file -> now exactly 1 draft!
    const saved = await app.put(`${base}/api/drafts/text`, {
      state: { markdown: `---\ntitle: Note 0\npublished: false\n---\n\nEdited body.\n`, notes: [] },
      baseRevision: opened.revision,
    });
    assert.equal(saved.status, 200);
    const afterEdit = (await app.get('/api/dashboard')).body;
    assert.deepEqual(queueCounts(afterEdit.drafts), { draft: 1, done: 0, archived: 0 });
    const editedRow = afterEdit.drafts.find(d => d.slug === first.slug);
    assert.equal(editedRow.untouched, undefined);
    assert.equal(editedRow.edited, true);
    assert.equal(queueOf(editedRow), 'draft');

    // Creating a new draft enters Drafts immediately (createdBy: 'create').
    const created = await app.post('/api/drafts/create', { title: 'Brand New Draft' });
    assert.equal(created.status, 201);
    const afterCreate = (await app.get('/api/dashboard')).body;
    assert.deepEqual(queueCounts(afterCreate.drafts), { draft: 2, done: 0, archived: 0 });
  } finally {
    await app.close();
  }
});

test('PR1 #6: aiWorking is true while an active review session runs and clears immediately on completion, failure, or cancellation', async () => {
  const app = await startPlainServer({ files: { 'alpha.md': '# Alpha\n\nParagraph.\n' } });
  try {
    const initial = (await app.get('/api/dashboard')).body;
    const d = initial.drafts[0];
    const base = `/r/${d.editorRuns[0].key}`;
    const opened = (await app.get(`${base}/api/drafts/text`)).body;
    await app.put(`${base}/api/drafts/text`, { state: { markdown: '# Alpha\n\nEdited.\n', notes: [] }, baseRevision: opened.revision });

    // No active AI work initially.
    assert.equal((await app.get('/api/dashboard')).body.drafts[0].aiWorking, undefined);

    const reviewsDir = path.join(app.vault, '.bragi', 'runs', d.slug, 'v1', '05_final', 'editor', 'text', 'reviews');
    await mkdir(reviewsDir, { recursive: true });
    const sessionFile = path.join(reviewsDir, `${'a'.repeat(32)}.json`);

    // Running -> aiWorking: true
    await writeFile(sessionFile, JSON.stringify({ id: 'a'.repeat(32), status: 'running' }));
    assert.equal((await app.get('/api/dashboard')).body.drafts[0].aiWorking, true);

    // Failed -> clears immediately
    await writeFile(sessionFile, JSON.stringify({ id: 'a'.repeat(32), status: 'failed' }));
    assert.equal((await app.get('/api/dashboard')).body.drafts[0].aiWorking, undefined);

    // Running again -> aiWorking: true, then Cancelled -> clears immediately
    await writeFile(sessionFile, JSON.stringify({ id: 'a'.repeat(32), status: 'running' }));
    assert.equal((await app.get('/api/dashboard')).body.drafts[0].aiWorking, true);
    await writeFile(sessionFile, JSON.stringify({ id: 'a'.repeat(32), status: 'cancelled' }));
    assert.equal((await app.get('/api/dashboard')).body.drafts[0].aiWorking, undefined);

    // Completed with result -> clears immediately
    await writeFile(sessionFile, JSON.stringify({ id: 'a'.repeat(32), status: 'completed', result: { findings: [] } }));
    assert.equal((await app.get('/api/dashboard')).body.drafts[0].aiWorking, undefined);
  } finally {
    await app.close();
  }
});

test('PR1 hygiene API: GET/POST /api/settings/hygiene persists to config file, rejects invalid values, and is read-only without config file', async () => {
  // With config file -> writable
  const app = await startPlainServer({ files: { 'a.md': '# A\n' }, withConfig: true });
  try {
    const g1 = await app.get('/api/settings/hygiene');
    assert.equal(g1.status, 200);
    assert.equal(g1.body.writable, true);
    assert.deepEqual(g1.body.hygiene, { autoArchiveDoneDays: null, inactiveDraftDays: 14 });

    const bad = await app.post('/api/settings/hygiene', { autoArchiveDoneDays: 99, inactiveDraftDays: 14 });
    assert.equal(bad.status, 400);

    const saved = await app.post('/api/settings/hygiene', { autoArchiveDoneDays: 14, inactiveDraftDays: 30 });
    assert.equal(saved.status, 200);
    assert.deepEqual(saved.body.hygiene, { autoArchiveDoneDays: 14, inactiveDraftDays: 30 });

    const onDisk = JSON.parse(await readFile(app.configFile, 'utf8'));
    assert.deepEqual(onDisk.hygiene, { autoArchiveDoneDays: 14, inactiveDraftDays: 30 });

    const dash = (await app.get('/api/dashboard')).body;
    assert.deepEqual(dash.hygiene, { autoArchiveDoneDays: 14, inactiveDraftDays: 30 });
    assert.equal(dash.hygieneWritable, true);
  } finally {
    await app.close();
  }

  // Without config file -> readable defaults, POST returns 409 noConfigFile
  const noCfg = await startPlainServer({ files: { 'a.md': '# A\n' }, withConfig: false });
  try {
    const g = await noCfg.get('/api/settings/hygiene');
    assert.equal(g.status, 200);
    assert.equal(g.body.writable, false);
    const p = await noCfg.post('/api/settings/hygiene', { autoArchiveDoneDays: 7, inactiveDraftDays: 14 });
    assert.equal(p.status, 409);
    assert.equal(p.body.code, 'noConfigFile');
  } finally {
    await noCfg.close();
  }
});

test('PR1 plain mode respects status.override.json stage and bumps index signature on 3-value archive', async () => {
  const app = await startPlainServer({ files: { 'a.md': '# A\n' } });
  try {
    const d = (await app.get('/api/dashboard')).body.drafts[0];
    // Write manual override stage: confirmed into the run folder
    await app.get(`/r/${d.editorRuns[0].key}/api/drafts/text`);
    await writeFile(path.join(app.vault, '.bragi', 'runs', d.slug, 'status.override.json'), JSON.stringify({ stage: 'confirmed' }));
    const afterOverride = (await app.get('/api/dashboard')).body.drafts[0];
    assert.equal(afterOverride.lifecycle, 'done');
    assert.equal(afterOverride.stage, 'confirmed');
    assert.equal(afterOverride.untouched, undefined);

    // Archive 3-value round-trip bumps index signature every time
    const s1 = (await app.get('/api/dashboard/signature')).body.signature;
    const r1 = await app.post('/api/drafts/archive', { slug: d.slug, archived: true });
    assert.equal(r1.status, 200);
    assert.equal(r1.body.previous, null);
    const s2 = (await app.get('/api/dashboard/signature')).body.signature;
    assert.notEqual(s2, s1);

    const r2 = await app.post('/api/drafts/archive', { slug: d.slug, archived: false });
    assert.equal(r2.status, 200);
    assert.equal(r2.body.previous, true);
    const s3 = (await app.get('/api/dashboard/signature')).body.signature;
    assert.notEqual(s3, s2);

    const r3 = await app.post('/api/drafts/archive', { slug: d.slug, archived: null });
    assert.equal(r3.status, 200);
    assert.equal(r3.body.previous, false);
    const s4 = (await app.get('/api/dashboard/signature')).body.signature;
    assert.notEqual(s4, s3);
  } finally {
    await app.close();
  }
});

test('B1 regression: external edit on a newly created or duplicated plain draft preserves createdBy and keeps it in Drafts', async () => {
  const app = await startPlainServer({ files: { 'existing.md': '# Existing\n\nBody.\n' } });
  try {
    const created = await app.post('/api/drafts/create', { title: 'Fresh Draft' });
    assert.equal(created.status, 201);
    const init = (await app.get('/api/dashboard')).body;
    const existing = init.drafts.find(d => d.title === 'Existing');
    const dup = await app.post('/api/drafts/duplicate', { slug: existing.slug });
    assert.equal(dup.status, 200);

    // Before external edits: 2 Bragi-created drafts (Fresh Draft + Existing copy), 1 untouched (Existing).
    const before = (await app.get('/api/dashboard')).body;
    assert.deepEqual(queueCounts(before.drafts), { draft: 2, done: 0, archived: 0 });
    const createdRow = before.drafts.find(d => d.slug === created.body.slug);
    const dupRow = before.drafts.find(d => d.slug === dup.body.slug);
    assert.equal(createdRow.untouched, undefined);
    assert.equal(dupRow.untouched, undefined);

    // Externally edit both .md files before opening/saving in Bragi, then run syncWorkspace.
    await writeFile(path.join(app.vault, createdRow.file), '# Fresh Draft\n\nEdited externally in Obsidian.\n');
    await writeFile(path.join(app.vault, dupRow.file), '# Existing\n\nCopy edited externally.\n');
    await syncWorkspace(app.vault);

    const after = (await app.get('/api/dashboard')).body;
    assert.deepEqual(queueCounts(after.drafts), { draft: 2, done: 0, archived: 0 }, 'externally edited created/duplicated drafts must stay in Drafts count');
    assert.equal(after.drafts.find(d => d.slug === created.body.slug).untouched, undefined);
    assert.equal(after.drafts.find(d => d.slug === dup.body.slug).untouched, undefined);
  } finally {
    await app.close();
  }
});

test('B2 regression: finishing v1 and then externally editing the file produces a draft v2 that stays out of untouched', async () => {
  const app = await startPlainServer({ files: { 'story.md': '# Story\n\nFirst draft.\n' } });
  try {
    const init = (await app.get('/api/dashboard')).body;
    const story = init.drafts[0];
    assert.equal(story.untouched, true);
    const base = `/r/${story.editorRuns[0].key}`;
    const opened = (await app.get(`${base}/api/drafts/text`)).body;
    const saved = await app.put(`${base}/api/drafts/text`, {
      state: { markdown: '# Story\n\nEdited in Bragi.\n', notes: [] },
      baseRevision: opened.revision,
    });
    assert.equal(saved.status, 200);
    const finished = await app.post(`${base}/api/drafts/text/finish`, { baseRevision: saved.body.revision });
    assert.equal(finished.status, 200);

    const afterFinish = (await app.get('/api/dashboard')).body;
    assert.deepEqual(queueCounts(afterFinish.drafts), { draft: 0, done: 1, archived: 0 });

    // Externally modify story.md -> syncWorkspace creates an unedited, unfinished v2.
    await writeFile(path.join(app.vault, 'story.md'), '# Story\n\nEdited externally after finish.\n');
    await syncWorkspace(app.vault);

    const afterExternal = (await app.get('/api/dashboard')).body;
    const row = afterExternal.drafts.find(d => d.slug === story.slug);
    assert.equal(row.lifecycle, 'draft');
    assert.equal(row.untouched, undefined, 'previously finished file must not vanish into untouched when v2 is created externally');
    assert.deepEqual(queueCounts(afterExternal.drafts), { draft: 1, done: 0, archived: 0 });
  } finally {
    await app.close();
  }
});

test('Hardening #1 & #2: POST /api/settings/hygiene enforces Origin + JSON CSRF guard and rejects non-plain-object config files', async () => {
  const app = await startPlainServer({ files: { 'a.md': '# A\n' }, withConfig: true });
  try {
    // Bad Origin -> 403
    const badOrigin = await fetch(app.origin + '/api/settings/hygiene', {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: 'http://evil.example' },
      body: JSON.stringify({ autoArchiveDoneDays: 14, inactiveDraftDays: 14 }),
    });
    assert.equal(badOrigin.status, 403);

    // Non-JSON content-type -> 415
    const badCt = await fetch(app.origin + '/api/settings/hygiene', {
      method: 'POST',
      headers: { 'content-type': 'text/plain', origin: app.origin },
      body: JSON.stringify({ autoArchiveDoneDays: 14, inactiveDraftDays: 14 }),
    });
    assert.equal(badCt.status, 415);

    // Array / null JSON config file -> 409 unreadableConfig without corrupting the file
    for (const raw of ['[]\n', 'null\n']) {
      await writeFile(app.configFile, raw);
      const r = await app.post('/api/settings/hygiene', { autoArchiveDoneDays: 14, inactiveDraftDays: 14 });
      assert.equal(r.status, 409, `expected 409 for config ${raw.trim()}`);
      assert.equal(r.body.code, 'unreadableConfig');
      assert.equal(await readFile(app.configFile, 'utf8'), raw);
    }
  } finally {
    await app.close();
  }
});
