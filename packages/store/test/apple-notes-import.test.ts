import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  APPLE_NOTES_AGENT, computeImportFingerprint, createAppleNotesAdapter, createJxaNotesFetcher, createLocalFsAdapter, importAppleNotes, openStore,
  sanitizeImportFilename, sha256Hex, SourceError, workspaceKeyFor, type AppleNoteRaw, type AppleNotesFetcher, type DialectProfile, type ExecFile, type Store,
} from '../src/index.ts';
import { tmpdir, treeHashes } from './helpers.ts';

const NOW = '2026-12-11T00:00:00.000Z';
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('png body')]);
const ID = 'x-coredata://ABC/ICNote/p1';
const NOTE: AppleNoteRaw = {
  id: ID, name: '旅の計画', folder: 'Notes', modifiedAt: '2026-12-01T09:00:00.000Z',
  htmlBody: `<div><h1>旅の計画</h1></div><div>京都へ行く。</div><div><br></div><div>宿は未定。<img src="data:image/png;base64,${PNG.toString('base64')}"></div><div>持ち物を確認する。</div>`,
  attachments: [{ name: 'map.png', contentType: 'image/png' }, { name: 'ticket.pdf', contentType: 'application/pdf' }],
};

/** Notes as a map the test edits; the fetcher reads it like osascript would. */
function fakeNotes(...initial: AppleNoteRaw[]) {
  const notes = new Map(initial.map(n => [n.id, n]));
  const reads: string[] = [];
  const fetcher: AppleNotesFetcher = {
    async listNotes(f = {}) { return [...notes.values()].filter(n => (!f.folder || n.folder === f.folder) && (!f.noteId || n.id === f.noteId)).map(({ id, name, folder, modifiedAt }) => ({ id, name, folder, modifiedAt })); },
    async readNote(id) { reads.push(id); const n = notes.get(id); if (!n) throw new SourceError('NOT_FOUND', 'gone'); return structuredClone(n); },
  };
  return { notes, fetcher, reads, update: (id: string, change: Partial<AppleNoteRaw>) => notes.set(id, { ...notes.get(id)!, ...change }) };
}

async function workspace(t: { after: (fn: () => void) => void }, profile: DialectProfile = 'plain') {
  const vault = await tmpdir('wle-notes-vault-'), stateDir = await tmpdir('wle-notes-state-');
  const store = openStore({ stateDir, workspaceKey: workspaceKeyFor(vault) });
  t.after(() => store.close());
  const adapter = createLocalFsAdapter({ rootPath: vault, dialectProfile: profile });
  store.db.prepare(`INSERT INTO sources (source_id, kind, source_uri, root_realpath, dialect_profile, capabilities_json, created_at, updated_at)
    VALUES (?, 'local_fs', ?, ?, ?, '{}', ?, ?)`).run(adapter.source_id, `file://${vault}`, vault, profile, NOW, NOW);
  const run = (fetcher: AppleNotesFetcher, extra: { dryRun?: boolean; recreateIfDeleted?: boolean; intoFolder?: string } = {}) =>
    importAppleNotes(store, adapter, fetcher, { intoFolder: 'Inbox', dialectProfile: profile, sourceId: adapter.source_id, now: () => new Date(NOW), ...extra });
  /** Everything an import could change: the files, the index and the state rows. */
  const snapshot = async () => ({
    files: await treeHashes(vault),
    records: store.db.prepare('SELECT * FROM state.import_records ORDER BY created_at, import_id').all().map(r => ({ ...r })),
    proposals: store.db.prepare('SELECT * FROM state.proposals ORDER BY proposal_id').all().map(r => ({ ...r })),
    documents: store.db.prepare('SELECT doc_id, relative_path, content_hash FROM documents ORDER BY doc_id').all().map(r => ({ ...r })),
    aliases: store.db.prepare('SELECT * FROM state.doc_aliases ORDER BY alias').all().map(r => ({ ...r })),
    index_version: store.getIndexVersion(),
  });
  return { vault, store, adapter, run, snapshot };
}
const pendingProposals = (store: Store) => store.db.prepare(`SELECT author_agent, category, idempotency_key, expected_before, replacement, status FROM state.proposals WHERE kind = 'text_patch'`).all().map(r => ({ ...r }));

test('a new note: one .md created next to its images, the document indexed and the import recorded', async t => {
  const w = await workspace(t);
  const { fetcher } = fakeNotes(NOTE);
  const r = await w.run(fetcher);
  assert.deepEqual([r.dry_run, r.imported, r.update_proposed, r.skipped_duplicate, r.failed], [false, 1, 0, 0, 0]);
  const [item] = r.items;
  assert.deepEqual([item.status, item.relative_path, item.images], ['imported', 'Inbox/旅の計画.md', 1]);
  const md = await readFile(path.join(w.vault, 'Inbox', '旅の計画.md'), 'utf8');
  assert.equal(md, `---\ntitle: "旅の計画"\n---\n\n# 旅の計画\n\n京都へ行く。\n\n宿は未定。![](attachments/${item.import_id}/img-01.png)\n\n持ち物を確認する。\n\n以下の添付ファイルは Apple Notes に残っています:\n- ticket.pdf\n`);
  assert.ok((await readFile(path.join(w.vault, 'Inbox', 'attachments', item.import_id!, 'img-01.png'))).equals(PNG));

  const record = w.store.db.prepare('SELECT * FROM state.import_records').get() as Record<string, string>;
  assert.deepEqual([record.origin, record.origin_id, record.doc_id, record.imported_hash, record.status, record.origin_modified_at, record.import_fingerprint],
    ['apple_notes', ID, item.doc_id, sha256Hex(md), 'imported', NOTE.modifiedAt, computeImportFingerprint(ID, record.normalized_hash, NOTE.modifiedAt, w.adapter.source_id)]);
  const doc = w.store.db.prepare('SELECT relative_path, external_id, title, content_hash, folder, deleted_at FROM documents WHERE doc_id = ?').get(item.doc_id!) as Record<string, unknown>;
  assert.deepEqual({ ...doc }, { relative_path: 'Inbox/旅の計画.md', external_id: ID, title: '旅の計画', content_hash: sha256Hex(md), folder: 'Inbox', deleted_at: null });
  assert.equal((w.store.db.prepare('SELECT doc_id FROM state.doc_aliases WHERE alias LIKE ?').get(`path:${w.adapter.source_id}:%`) as { doc_id: string }).doc_id, item.doc_id);
});

test('the same note again: skipped_duplicate, and no file or row changes', async t => {
  const w = await workspace(t);
  const { fetcher } = fakeNotes(NOTE);
  await w.run(fetcher);
  const before = await w.snapshot();
  const again = await w.run(fetcher);
  assert.deepEqual([again.imported, again.skipped_duplicate, again.items[0].status], [0, 1, 'skipped_duplicate']);
  assert.deepEqual(await w.snapshot(), before);
});

test('a note changed in Notes: the imported .md keeps every byte and the change waits as an apple-notes-import proposal', async t => {
  const w = await workspace(t);
  const notes = fakeNotes(NOTE);
  const first = (await w.run(notes.fetcher)).items[0];
  const file = path.join(w.vault, first.relative_path!);
  const imported = await readFile(file);

  notes.update(ID, { modifiedAt: '2026-12-05T09:00:00.000Z', htmlBody: NOTE.htmlBody.replace('京都へ行く。', '京都と奈良へ行く。') });
  const r = await w.run(notes.fetcher);
  const [item] = r.items;
  assert.deepEqual([r.update_proposed, item.status, item.author_edited, item.needs_manual_import, item.doc_id], [1, 'update_proposed', false, undefined, first.doc_id]);
  assert.ok((await readFile(file)).equals(imported), 'never written over');
  const fingerprint = item.import_fingerprint!;
  assert.deepEqual(pendingProposals(w.store), [{ author_agent: APPLE_NOTES_AGENT, category: 'auto', idempotency_key: `an-${fingerprint.slice(0, 24)}`, expected_before: '京都へ行く。\n', replacement: '京都と奈良へ行く。\n', status: 'pending' }]);
  assert.deepEqual((w.store.db.prepare(`SELECT status, imported_hash FROM state.import_records ORDER BY created_at, status`).all() as Record<string, string>[]).map(r => [r.status, r.imported_hash]),
    [['imported', sha256Hex(imported)], ['update_proposed', sha256Hex(imported)]]);

  const twice = await w.run(notes.fetcher);
  assert.deepEqual([twice.items[0].status, pendingProposals(w.store).length], ['skipped_duplicate', 1]);
});

test('a note changed in Notes after the author edited the file: still only a proposal, marked author_edited', async t => {
  const w = await workspace(t);
  const notes = fakeNotes(NOTE);
  const first = (await w.run(notes.fetcher)).items[0];
  const file = path.join(w.vault, first.relative_path!);
  const edited = (await readFile(file, 'utf8')).replace('持ち物を確認する。', '持ち物を確認する。傘も。');
  await writeFile(file, edited);

  notes.update(ID, { modifiedAt: '2026-12-06T09:00:00.000Z', htmlBody: NOTE.htmlBody.replace('京都へ行く。', '大阪へ行く。') });
  const [item] = (await w.run(notes.fetcher)).items;
  assert.deepEqual([item.status, item.author_edited, typeof item.proposal_id], ['update_proposed', true, 'string']);
  assert.equal(await readFile(file, 'utf8'), edited, "the author's edit stays and nothing else is written");
  // Without the imported text Bragi cannot tell the author's edit from the note's change: one patch spans both, for the author to judge.
  const [proposal] = pendingProposals(w.store);
  assert.equal(proposal.status, 'pending');
  assert.match(proposal.expected_before as string, /^京都へ行く。\n[\s\S]*持ち物を確認する。傘も。\n$/);
  assert.match(proposal.replacement as string, /^大阪へ行く。\n[\s\S]*持ち物を確認する。\n$/);

  notes.update(ID, { modifiedAt: '2026-12-07T09:00:00.000Z', htmlBody: `${NOTE.htmlBody}<div><b>新しい太字</b></div>` });
  const [manual] = (await w.run(notes.fetcher)).items;
  assert.deepEqual([manual.status, manual.needs_manual_import, manual.error?.code, manual.proposal_id], ['update_proposed', true, 'SCHEMA_INVALID', null], 'a change a text patch may not make is reported, not forced');
  assert.equal(await readFile(file, 'utf8'), edited);
});

test('--dry-run writes nothing anywhere, for a new note and for an update', async t => {
  const w = await workspace(t);
  const notes = fakeNotes(NOTE);
  const empty = await w.snapshot();
  const dry = await w.run(notes.fetcher, { dryRun: true });
  assert.deepEqual([dry.dry_run, dry.imported, dry.items[0].relative_path, dry.items[0].images], [true, 1, 'Inbox/旅の計画.md', 1]);
  assert.match(dry.items[0].preview as string, /^---\ntitle: "旅の計画"/);
  assert.deepEqual(await w.snapshot(), empty);

  await w.run(notes.fetcher);
  notes.update(ID, { modifiedAt: '2026-12-05T09:00:00.000Z', htmlBody: NOTE.htmlBody.replace('京都へ行く。', '京都と奈良へ行く。') });
  const before = await w.snapshot();
  const dryUpdate = await w.run(notes.fetcher, { dryRun: true });
  assert.deepEqual([dryUpdate.items[0].status, dryUpdate.items[0].preview], ['update_proposed', { expected_before: '京都へ行く。\n', replacement: '京都と奈良へ行く。\n' }]);
  assert.deepEqual(await w.snapshot(), before);
});

test('a deleted import is reported until --recreate, which imports it again under a new doc_id', async t => {
  const w = await workspace(t);
  const notes = fakeNotes(NOTE);
  const first = (await w.run(notes.fetcher)).items[0];
  await rm(path.join(w.vault, first.relative_path!));
  notes.update(ID, { modifiedAt: '2026-12-08T09:00:00.000Z', htmlBody: '<div>書き直した。</div>', attachments: [] });
  const reported = await w.run(notes.fetcher);
  assert.deepEqual([reported.target_deleted, reported.items[0].status, (await readdir(path.join(w.vault, 'Inbox'))).sort()], [1, 'target_deleted', ['attachments']]);
  const again = await w.run(notes.fetcher, { recreateIfDeleted: true });
  assert.deepEqual([again.imported, again.items[0].relative_path], [1, 'Inbox/旅の計画.md']);
  assert.notEqual(again.items[0].doc_id, first.doc_id);
  assert.equal(await readFile(path.join(w.vault, 'Inbox', '旅の計画.md'), 'utf8'), '---\ntitle: "旅の計画"\n---\n\n# 旅の計画\n\n書き直した。\n');
});

test('an unchanged note whose file was deleted: target_deleted, then --recreate writes it again with no UNIQUE clash', async t => {
  const w = await workspace(t);
  const notes = fakeNotes(NOTE);
  const first = (await w.run(notes.fetcher)).items[0];
  const bytes = await readFile(path.join(w.vault, first.relative_path!));
  await rm(path.join(w.vault, first.relative_path!));
  const reported = await w.run(notes.fetcher);
  assert.deepEqual([reported.target_deleted, reported.skipped_duplicate, reported.items[0].status, reported.items[0].doc_id], [1, 0, 'target_deleted', first.doc_id]);
  assert.equal((await readdir(path.join(w.vault, 'Inbox'))).includes('旅の計画.md'), false);
  const again = await w.run(notes.fetcher, { recreateIfDeleted: true });
  assert.deepEqual([again.imported, again.failed, again.items[0].status, again.items[0].relative_path], [1, 0, 'imported', 'Inbox/旅の計画.md'], JSON.stringify(again.items[0].error));
  assert.notEqual(again.items[0].doc_id, first.doc_id);
  assert.equal(await readFile(path.join(w.vault, 'Inbox', '旅の計画.md'), 'utf8'), bytes.toString('utf8').replace(first.import_id!, again.items[0].import_id!));
  const records = w.store.db.prepare('SELECT doc_id, import_fingerprint FROM state.import_records').all() as { doc_id: string; import_fingerprint: string }[];
  assert.deepEqual(records.map(r => [r.doc_id, r.import_fingerprint]), [[again.items[0].doc_id, first.import_fingerprint]]);
  // Back to normal: the recreated file is the note, so the next run skips it.
  assert.equal((await w.run(notes.fetcher)).items[0].status, 'skipped_duplicate');
});

test('the title in documents and frontmatter_json is the one the Markdown heading shows', async t => {
  const w = await workspace(t);
  const { fetcher } = fakeNotes({ ...NOTE, name: '  旅の\u0007計画\u0085  ', htmlBody: '<div>本文。</div>', attachments: [] });
  const [item] = (await w.run(fetcher)).items;
  const doc = w.store.db.prepare('SELECT title, frontmatter_json, search_text FROM documents WHERE doc_id = ?').get(item.doc_id!) as { title: string; frontmatter_json: string };
  assert.equal(doc.title, '旅の 計画');
  assert.equal(JSON.parse(doc.frontmatter_json).values.title, '旅の 計画');
  assert.match(await readFile(path.join(w.vault, item.relative_path!), 'utf8'), /^---\ntitle: "旅の 計画"\n---\n\n# 旅の 計画\n/);
  assert.equal(item.relative_path, 'Inbox/旅の 計画.md');
});

test('file names: forbidden characters per profile, numbered when taken; a thymer import turns tables into lists', async t => {
  assert.equal(sanitizeImportFilename('会議：議事録 / 12:00｜A', 'thymer'), '会議-議事録 - 12-00-A.md');
  assert.equal(sanitizeImportFilename('#tag [[link]] ^b|c', 'obsidian'), '-tag --link-- -b-c.md');
  assert.equal(sanitizeImportFilename('a\\b:c\u0007d', 'plain'), 'a-b-c d.md');
  assert.equal(sanitizeImportFilename('a\u0085b\u009bc\u0080', 'plain'), 'a b c.md');
  assert.equal(sanitizeImportFilename('  ..hidden. ', 'plain'), 'hidden.md');
  assert.equal(sanitizeImportFilename('', 'plain'), 'Untitled.md');
  assert.equal(sanitizeImportFilename('Memo', 'plain', ['memo.md', 'Memo-2.md']), 'Memo-3.md');
  assert.ok(Buffer.byteLength(sanitizeImportFilename('あ'.repeat(200), 'plain')) <= 203);

  const w = await workspace(t, 'thymer');
  const table = { ...NOTE, id: 'x-coredata://ABC/ICNote/p2', name: '比較：表', htmlBody: '<table><tr><td>品</td><td>値</td></tr><tr><td>茶</td><td>300</td></tr></table>', attachments: [] };
  const { fetcher } = fakeNotes(table);
  await writeFile(path.join(w.vault, 'taken.md'), 'x');
  const r = await w.run(fetcher, { intoFolder: 'Notes' });
  assert.deepEqual([r.imported, r.items[0].relative_path], [1, 'Notes/比較-表.md'], JSON.stringify(r.items[0].error));
  assert.equal(await readFile(path.join(w.vault, 'Notes', '比較-表.md'), 'utf8'),
    '---\ntitle: "比較：表"\n---\n\n# 比較：表\n\n（表は Thymer で保てないため、行ごとの箇条書きに変換しました。）\n\n- 茶\n  - 値: 300\n');
});

test('the Apple Notes adapter only reads: write_atomic always refuses with READ_ONLY_SOURCE', async () => {
  const { fetcher } = fakeNotes(NOTE);
  const adapter = createAppleNotesAdapter(fetcher);
  assert.deepEqual([adapter.kind, adapter.capabilities.import_only, adapter.capabilities.bidirectional, adapter.capabilities.supports_watch], ['apple_notes', true, false, false]);
  for (const [rel, hash] of [[ID, null], [ID, sha256Hex('x')], ['Inbox/new.md', null]] as const) {
    await assert.rejects(adapter.write_atomic(rel, new TextEncoder().encode('x'), hash, { actor: 'author' }), (e: unknown) => e instanceof SourceError && e.code === 'READ_ONLY_SOURCE');
  }
  assert.deepEqual((await adapter.list()).items, [{ relative_path: ID }]);
  const read = await adapter.read(ID);
  assert.equal(Buffer.from(read.bytes).toString('utf8'), NOTE.htmlBody);
  await (await adapter.watch_or_sync(() => assert.fail('no deltas')))();
});

test('the JXA fetcher: osascript without a shell and with a timeout, macOS only, automation refusal is AUTH_REQUIRED', async () => {
  const calls: Array<{ file: string; args: readonly string[]; options: Parameters<ExecFile>[2] }> = [];
  const answer = (stdout: string): ExecFile => async (file, args, options) => { calls.push({ file, args, options }); return { stdout, stderr: '' }; };
  const list = await createJxaNotesFetcher({ platform: 'darwin', execFile: answer(JSON.stringify([{ id: ID, name: 'n', folder: 'Notes', modifiedAt: NOTE.modifiedAt }])) }).listNotes({ folder: 'Notes"); evil("' });
  assert.deepEqual(list, [{ id: ID, name: 'n', folder: 'Notes', modifiedAt: NOTE.modifiedAt }]);
  assert.deepEqual([calls[0].file, calls[0].args.slice(0, 3), JSON.parse(calls[0].args[4] as string), calls[0].options.shell, calls[0].options.timeout > 0], ['osascript', ['-l', 'JavaScript', '-e'], { folder: 'Notes"); evil("', noteId: null }, false, true]);
  assert.doesNotMatch(calls[0].args[3] as string, /evil/, 'the folder name is data, never code');
  assert.doesNotMatch(calls[0].args[3] as string, /body\(\)/, 'the listing reads no bodies');

  const read = await createJxaNotesFetcher({ platform: 'darwin', execFile: answer(JSON.stringify({ ...NOTE, attachments: [{ name: 'scan.PDF' }, { name: 'p.jpeg' }] })) }).readNote(ID);
  assert.deepEqual(read.attachments, [{ name: 'scan.PDF', contentType: 'application/pdf' }, { name: 'p.jpeg', contentType: 'image/jpeg' }]);

  const code = (e: unknown) => (e as SourceError).code;
  await assert.rejects(createJxaNotesFetcher({ platform: 'linux', execFile: () => assert.fail('never runs') }).listNotes(), (e: unknown) => code(e) === 'READ_ONLY_SOURCE' && /only available on macOS/.test((e as Error).message));
  const denied: ExecFile = async () => { throw Object.assign(new Error('Command failed'), { stderr: 'execution error: Not authorized to send Apple events to Notes. (-1743)', code: 1 }); };
  await assert.rejects(createJxaNotesFetcher({ platform: 'darwin', execFile: denied }).listNotes(), (e: unknown) => code(e) === 'AUTH_REQUIRED' && /Automation/.test((e as Error).message));
  await assert.rejects(createJxaNotesFetcher({ platform: 'darwin', execFile: answer('[{"id": 5}]') }).listNotes(), (e: unknown) => code(e) === 'IO_ERROR');
});

test('static check: no file of the Apple Notes adapter names the Notes database or its container', async () => {
  const dir = path.resolve(import.meta.dirname, '../src/apple-notes');
  const files = (await readdir(dir, { recursive: true, withFileTypes: true })).filter(e => e.isFile()).map(e => path.join(e.parentPath, e.name));
  assert.ok(files.length >= 4, files.join(', '));
  for (const file of files) {
    const text = await readFile(file, 'utf8');
    for (const forbidden of [/NoteStore/i, /group\.com\.apple\.notes/i, /Group Containers/i]) assert.doesNotMatch(text, forbidden, `${path.basename(file)} mentions ${forbidden}`);
  }
});

test('an image swapped in Notes (same count, other bytes) is IMAGES_CHANGED, with or without a text change: no skip, no patch', async t => {
  const w = await workspace(t);
  const notes = fakeNotes(NOTE);
  const first = (await w.run(notes.fetcher)).items[0];
  const otherPng = Buffer.concat([PNG, Buffer.from('another picture')]).toString('base64');
  const swapped = NOTE.htmlBody.replace(PNG.toString('base64'), otherPng);
  for (const [at, htmlBody] of [['2026-12-02T09:00:00.000Z', swapped], ['2026-12-03T09:00:00.000Z', swapped.replace('京都へ行く。', '京都と奈良へ行く。')]] as const) {
    notes.update(ID, { modifiedAt: at, htmlBody });
    const before = await w.snapshot();
    const [item] = (await w.run(notes.fetcher)).items;
    assert.deepEqual([item.status, item.needs_manual_import, item.error?.code, item.proposal_id, item.doc_id], ['update_proposed', true, 'IMAGES_CHANGED', null, first.doc_id], at);
    assert.deepEqual(await w.snapshot(), before, `${at}: no file, record or proposal`);
  }
});

test('two sources in one store: a note imported into A is imported into B on its own, never proposed against A', async t => {
  const w = await workspace(t);
  const notes = fakeNotes(NOTE);
  const inA = (await w.run(notes.fetcher)).items[0];
  const fileA = path.join(w.vault, inA.relative_path!);
  const bytesA = await readFile(fileA);
  for (const existing of [false, true]) {
    const vaultB = await tmpdir('wle-notes-vault-b-');
    const adapterB = createLocalFsAdapter({ rootPath: vaultB, dialectProfile: 'plain' });
    w.store.db.prepare(`INSERT INTO sources (source_id, kind, source_uri, root_realpath, dialect_profile, capabilities_json, created_at, updated_at)
      VALUES (?, 'local_fs', ?, ?, 'plain', '{}', ?, ?)`).run(adapterB.source_id, `file://${vaultB}`, vaultB, NOW, NOW);
    if (existing) { await mkdir(path.join(vaultB, 'Inbox')); await writeFile(path.join(vaultB, 'Inbox', '旅の計画.md'), '# 旅の計画\n\nB の自分のメモ。\n'); }
    const runB = () => importAppleNotes(w.store, adapterB, notes.fetcher, { intoFolder: 'Inbox', dialectProfile: 'plain', sourceId: adapterB.source_id, now: () => new Date(NOW) });
    const r = await runB();
    const [item] = r.items;
    assert.deepEqual([r.imported, item.status, item.relative_path], [1, 'imported', existing ? 'Inbox/旅の計画-2.md' : 'Inbox/旅の計画.md'], JSON.stringify(item));
    assert.notEqual(item.doc_id, inA.doc_id);
    assert.equal((w.store.db.prepare('SELECT source_id FROM documents WHERE doc_id = ?').get(item.doc_id!) as { source_id: string }).source_id, adapterB.source_id);
    assert.deepEqual(pendingProposals(w.store), [], 'nothing proposed against A');
    assert.ok((await readFile(fileA)).equals(bytesA));
    if (existing) assert.equal(await readFile(path.join(vaultB, 'Inbox', '旅の計画.md'), 'utf8'), '# 旅の計画\n\nB の自分のメモ。\n');
    assert.equal((await runB()).items[0].status, 'skipped_duplicate', 'B remembers its own import');
  }
  assert.equal((await w.run(notes.fetcher)).items[0].status, 'skipped_duplicate', 'and A its own');
});

test("a record that points at another source's document is never read through this source or proposed against", async t => {
  const w = await workspace(t);
  const notes = fakeNotes(NOTE);
  const inA = (await w.run(notes.fetcher)).items[0];
  const vaultB = await tmpdir('wle-notes-vault-b-');
  const adapterB = createLocalFsAdapter({ rootPath: vaultB, dialectProfile: 'plain' });
  w.store.db.prepare(`INSERT INTO sources (source_id, kind, source_uri, root_realpath, dialect_profile, capabilities_json, created_at, updated_at)
    VALUES (?, 'local_fs', ?, ?, 'plain', '{}', ?, ?)`).run(adapterB.source_id, `file://${vaultB}`, vaultB, NOW, NOW);
  // A stale alias (say, left by a move between sources) ties A's document to B; B has a file at the same path.
  w.store.db.prepare(`INSERT INTO state.doc_aliases (alias, doc_id, origin, created_at) VALUES (?, ?, 'auto', ?)`).run(`path:${adapterB.source_id}:inbox/旅の計画.md`, inA.doc_id!, NOW);
  await mkdir(path.join(vaultB, 'Inbox'));
  await writeFile(path.join(vaultB, 'Inbox', '旅の計画.md'), '# 旅の計画\n\nB の自分のメモ。\n');
  const [item] = (await importAppleNotes(w.store, adapterB, notes.fetcher, { intoFolder: 'Inbox', dialectProfile: 'plain', sourceId: adapterB.source_id, now: () => new Date(NOW) })).items;
  assert.notEqual(item.status, 'update_proposed', JSON.stringify(item));
  assert.deepEqual(pendingProposals(w.store), []);
});
