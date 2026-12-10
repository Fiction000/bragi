import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  BragiToolError, generateDocId, listDocs, normalizeSearchText, openStore, pathKeyFor, proposeDecisionV2, proposePatch, readDocAst, recordReviewResult,
  sha256Hex, sourceIdFor, upsertDocAlias, type DialectProfile, type DocBytesReader, type DocId, type LegacyDecisionInput, type ProposePatchInput, type RecordReviewInput, type Store,
} from '../src/index.ts';
import { tmpdir, treeHashes } from './helpers.ts';

const NOW = '2026-12-11T00:00:00.000Z';
const enc = (s: string) => new TextEncoder().encode(s);

interface DocOver { stage?: string; slug?: string; updated_ms?: number; deleted?: boolean; summary?: string }

/** A store over one source folder; `add` writes a file and indexes it, `drafts` holds the author's unfinished versions. */
async function workspace(dialect: DialectProfile = 'plain') {
  const root = await tmpdir('wle-svc-');
  const vault = path.join(root, 'vault');
  const store = openStore({ stateDir: path.join(root, 'state'), workspaceKey: 'c'.repeat(32) });
  const source_id = sourceIdFor(`file://${vault}`);
  store.db.prepare(`INSERT INTO sources (source_id, kind, source_uri, root_realpath, dialect_profile, capabilities_json, created_at, updated_at)
    VALUES (?, 'local_fs', ?, ?, ?, '{}', ?, ?)`).run(source_id, `file://${vault}`, vault, dialect, NOW, NOW);
  const drafts = new Map<string, string>();
  let rowid = 0;
  const add = async (rel: string, text: string, over: DocOver = {}) => {
    const bytes = enc(text), doc_id = generateDocId(), title = path.posix.basename(rel, '.md'), folder = path.posix.dirname(rel).replace(/^\.$/, '');
    await mkdir(path.join(vault, folder), { recursive: true });
    await writeFile(path.join(vault, rel), bytes);
    store.db.prepare(`INSERT INTO documents (doc_id, source_id, relative_path, path_key, dialect_profile, title, content_hash, byte_size, mtime_ns, enc_bom, enc_eol,
        frontmatter_json, stage, folder, updated_ms, indexed_at, deleted_at, slug, search_text, summary)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, 0, 'lf', '{"status":"ok","protectedKeys":[]}', ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      doc_id, source_id, rel, pathKeyFor(rel), dialect, title, sha256Hex(bytes), bytes.length, over.stage ?? null, folder, over.updated_ms ?? 1, NOW,
      over.deleted ? NOW : null, over.slug ?? title, normalizeSearchText(`${title} ${folder} ${over.slug ?? title}`), over.summary ?? text.slice(0, 20));
    store.db.prepare('INSERT INTO documents_rowmap (fts_rowid, doc_id) VALUES (?, ?)').run(++rowid, doc_id);
    store.db.prepare(`INSERT INTO documents_fts (rowid, title, headings, body) VALUES (?, ?, '', ?)`).run(rowid, title, text);
    return doc_id;
  };
  const reader: DocBytesReader = {
    original: async doc => new Uint8Array(await readFile(path.join(doc.root_realpath!, doc.relative_path))),
    authorDraft: async doc => (drafts.has(doc.doc_id) ? { bytes: enc(drafts.get(doc.doc_id)!), revision: 'r1' } : null),
  };
  return { store, vault, reader, drafts, add };
}

const rejects = (p: Promise<unknown>, code: string) => assert.rejects(p, (e: unknown) => e instanceof BragiToolError && e.code === code);
const proposalCount = (s: Store) => (s.db.prepare('SELECT count(*) AS n FROM state.proposals').get() as { n: number }).n;

test('listDocs: 3+ characters search the body through FTS5, 1–2 characters the title and folder through LIKE; deleted documents never show', async () => {
  const w = await workspace();
  const a = await w.add('notes/取材メモ.md', '# 取材\n\n今日の編集記録を残す。\n', { updated_ms: 3000 });
  const b = await w.add('essays/随筆.md', '別の話題について書く。\n', { updated_ms: 2000, stage: 'writing' });
  await w.add('old/消えた.md', '編集記録の古い版。\n', { deleted: true });
  const ids = (query: Parameters<typeof listDocs>[1]) => listDocs(w.store, query).items.map(i => i.doc_id);
  // 3+ characters hit the body; 1–2 only title and folder ("no" is in notes/).
  assert.deepEqual([ids({ query: '編集記録' }), ids({ query: '随筆' }), ids({ query: '記録' }), ids({ query: 'no' })], [[a], [b], [], [a]]);
  assert.deepEqual([ids({ stage: 'writing' }), ids({ folder: 'essays/' }), ids({})], [[b], [b], [a, b]]);
  const { items: [item], total_estimate } = listDocs(w.store);
  assert.equal(total_estimate, 2);
  assert.deepEqual([/^doc_[0-9A-HJKMNP-TV-Z]{26}$/.test(item.doc_id), item.updated_at], [true, new Date(3000).toISOString()]);
  // A snippet is at most 300 UTF-16 units (the tool's output schema) and never splits a surrogate pair.
  await w.add('emoji.md', 'x\n', { updated_ms: 9000, summary: 'a' + '😀'.repeat(200) });
  const { snippet } = listDocs(w.store, { limit: 1 }).items[0];
  assert.deepEqual([snippet!.length, /\p{Cs}/u.test(snippet!)], [299, false], "no lone surrogate");
});

test('listDocs: the cursor pages through every document once; a cursor from another query is refused; pending counts and slug aliases', async () => {
  const w = await workspace();
  const ids: string[] = [];
  for (let i = 0; i < 5; i++) ids.push(await w.add(`d${i}.md`, `本文 ${i}\n`, { updated_ms: 1000 - i }));
  upsertDocAlias(w.store.db, { alias: 'slug:old-name', doc_id: ids[0] as DocId, origin: 'rename' });
  const seen: string[] = [];
  let cursor: string | undefined;
  do {
    const page = listDocs(w.store, { limit: 2, cursor });
    assert.equal(page.total_estimate, 5);
    seen.push(...page.items.map(i => i.doc_id));
    cursor = page.next_cursor ?? undefined;
  } while (cursor);
  assert.deepEqual(seen, ids);
  const first = listDocs(w.store, { limit: 2 });
  assert.throws(() => listDocs(w.store, { limit: 2, cursor: first.next_cursor!, query: 'x' }), (e: unknown) => e instanceof BragiToolError && e.code === 'SCHEMA_INVALID');
  assert.deepEqual(first.items[0].slug_aliases, ['d0', 'old-name']);

  const doc = await readDocAst(w.store, w.reader, { doc_id: ids[1] });
  await proposePatch(w.store, w.reader, { doc_id: ids[1], base_hash: doc.base_hash, expected_before: '本文', replacement: '本文です', rationale: 'r', author_agent: 'a', category: 'style', idempotency_key: 'key-00001' });
  assert.deepEqual(listDocs(w.store, { has_pending_proposals: true }).items.map(i => [i.doc_id, i.pending_proposals]), [[ids[1], 1]]);
  assert.equal(listDocs(w.store, { has_pending_proposals: false }).items.length, 4);
});

const ARTICLE = '---\ntitle: 記事\n---\n# 一章\n\n最初の段落😀です。\n\n> [!note] 触れない\n\n## 二章\n\n二つ目の段落です。最初の段落😀です。\n';

test('readDocAst: author_draft reads the unfinished version, original the source file; section filter, text toggle, pending proposals, slugs', async () => {
  const w = await workspace();
  const id = await w.add('a.md', ARTICLE, { slug: 'article-a' });
  const draftText = ARTICLE.replace('二つ目', '2 つ目');
  w.drafts.set(id, draftText);
  const original = await readDocAst(w.store, w.reader, { doc_id: id, view: 'original' });
  const draft = await readDocAst(w.store, w.reader, { doc_id: id });
  assert.deepEqual([original.base_hash, original.base_revision, draft.view, draft.base_hash, draft.base_revision], [sha256Hex(ARTICLE), null, 'author_draft', sha256Hex(draftText), 'r1']);
  assert.ok(draft.nodes.some(n => n.text?.includes('2 つ目')) && !original.nodes.some(n => n.text?.includes('2 つ目')));
  const front = '---\ntitle: 記事\n---\n';
  assert.deepEqual(draft.frontmatter, { present: true, status: 'ok', raw: front, protected_keys: [], revision: sha256Hex(front).slice(0, 16) });
  assert.deepEqual(draft.body_offset, { utf8: enc(front).length, utf16: front.length });

  const second = draft.nodes.find(n => n.type === 'heading' && n.text === '## 二章')!.section_id;
  const only = await readDocAst(w.store, w.reader, { slug: 'article-a', section_id: second, include_text: false });
  assert.ok(only.nodes.length === 2 && only.nodes.every(n => n.section_id === second && !('text' in n)));
  assert.equal('pending_proposals' in only, false);
  await rejects(readDocAst(w.store, w.reader, { doc_id: id, section_id: 's-0000000000000000' }), 'NOT_FOUND');
  await rejects(readDocAst(w.store, w.reader, { doc_id: id, slug: 'article-a' }), 'SCHEMA_INVALID');

  await proposePatch(w.store, w.reader, { doc_id: id, base_hash: draft.base_hash, section_id: second, expected_before: '2 つ目', replacement: '二番目', rationale: 'r', author_agent: 'a', category: 'style', idempotency_key: 'key-00002' });
  const withPending = await readDocAst(w.store, w.reader, { doc_id: id, include_pending_proposals: true });
  assert.deepEqual(withPending.pending_proposals!.map(p => [p.expected_before, p.replacement]), [['2 つ目', '二番目']]);

  // A slug alias left on a deleted document gives way to the live document with that slug.
  const gone = await w.add('old.md', '古い。\n', { slug: 'old-a', deleted: true });
  upsertDocAlias(w.store.db, { alias: 'slug:article-a', doc_id: gone as DocId, origin: 'rename' });
  assert.equal((await readDocAst(w.store, w.reader, { slug: 'article-a' })).doc_id, id);

  const unknown = await readDocAst(w.store, w.reader, { slug: 'nope' }).then(() => assert.fail('resolved'), (e: BragiToolError) => e.toJSON().error);
  assert.deepEqual([unknown.code, unknown.known_ids], ['UNKNOWN_DOC', ['article-a']], 'deleted documents are not offered');
});

async function patchFixture(dialect: DialectProfile = 'plain', text = ARTICLE) {
  const w = await workspace(dialect);
  const id = await w.add('a.md', text);
  const { base_hash } = await readDocAst(w.store, w.reader, { doc_id: id });
  const base: ProposePatchInput = { doc_id: id, base_hash, expected_before: '二つ目の段落', replacement: '二番目の段落', rationale: '言い換え', author_agent: 'copy-review', category: 'style', idempotency_key: 'idem-0001' };
  return { w, id, base };
}

test('proposePatch: queues one pending row at the quote without touching the file; a retry returns it, another request on the key conflicts, a newer one supersedes', async () => {
  const { w, id, base } = await patchFixture();
  const before = await treeHashes(w.vault);
  const r = await proposePatch(w.store, w.reader, base);
  assert.deepEqual([r.created, r.status, /^pt_[0-9A-HJKMNP-TV-Z]{26}$/.test(r.proposal_id)], [true, 'pending', true]);
  const { utf8_start, utf8_end, utf16_start, utf16_end, node_id } = r.anchor;
  assert.deepEqual([Buffer.from(enc(ARTICLE).subarray(utf8_start, utf8_end)).toString(), ARTICLE.slice(utf16_start, utf16_end)], ['二つ目の段落', '二つ目の段落']);
  const ast = await readDocAst(w.store, w.reader, { doc_id: id });
  assert.equal(ast.nodes.find(n => n.node_id === node_id)!.text, '二つ目の段落です。最初の段落😀です。');
  assert.deepEqual(await treeHashes(w.vault), before, 'the manuscript is never written');

  const again = await proposePatch(w.store, w.reader, base);
  assert.deepEqual([again.proposal_id, again.created], [r.proposal_id, false]);
  await rejects(proposePatch(w.store, w.reader, { ...base, replacement: '別の案' }), 'IDEMPOTENCY_CONFLICT');
  assert.equal(proposalCount(w.store), 1);

  // The same author over the same text supersedes the older pending proposal; another author does not.
  const other = await proposePatch(w.store, w.reader, { ...base, author_agent: 'someone-else', idempotency_key: 'idem-0002' });
  const second = await proposePatch(w.store, w.reader, { ...base, expected_before: '二つ目の段落です', replacement: '二番目の段落です', idempotency_key: 'idem-0003' });
  const status = (id: string) => ({ ...w.store.db.prepare('SELECT status, superseded_by FROM state.proposals WHERE proposal_id = ?').get(id) });
  assert.deepEqual([second.superseded, status(r.proposal_id), status(other.proposal_id).status], [[r.proposal_id], { status: 'superseded', superseded_by: second.proposal_id }, 'pending']);
});

test('proposePatch: each of the nine checks refuses on its own and writes nothing', async () => {
  const { w, id, base } = await patchFixture();
  const refused = async (input: Partial<ProposePatchInput>, code: string, opts = {}) => {
    const n = proposalCount(w.store);
    await rejects(proposePatch(w.store, w.reader, { ...base, idempotency_key: `k-${code}-${n}-${Math.random()}`, ...input }, opts), code);
    assert.equal(proposalCount(w.store), n, `${code} wrote nothing`);
  };
  // 1
  await refused({ doc_id: generateDocId() }, 'UNKNOWN_DOC');
  const gone = await w.add('gone.md', 'x\n', { deleted: true });
  await refused({ doc_id: gone }, 'UNKNOWN_DOC');
  // 2
  const stale = await proposePatch(w.store, w.reader, { ...base, base_hash: sha256Hex('old') }).catch((e: BragiToolError) => e);
  assert.ok(stale instanceof BragiToolError && stale.code === 'STALE_BASE_HASH' && stale.current_hash === base.base_hash && stale.retryable);
  w.drafts.set(id, ARTICLE.replace('二つ目', '三つ目'));
  await refused({}, 'STALE_BASE_HASH');
  w.drafts.delete(id);
  // 3
  await refused({ expected_before: '存在しない文' }, 'QUOTE_NOT_FOUND');
  await refused({ expected_before: '最初の段落😀です。' }, 'QUOTE_NOT_UNIQUE');
  const ast = await readDocAst(w.store, w.reader, { doc_id: id });
  const first = ast.nodes.find(n => n.text === '最初の段落😀です。')!;
  const ok = await proposePatch(w.store, w.reader, { ...base, expected_before: '最初の段落😀です。', replacement: '最初の段落です。', section_id: first.section_id, idempotency_key: 'in-section' });
  assert.equal(ok.created, true, 'a section narrows an ambiguous quote to one');
  await refused({ section_id: 's-0000000000000000' }, 'QUOTE_NOT_FOUND');
  // 4
  const quote = ARTICLE.indexOf('二つ目の段落');
  const utf8 = enc(ARTICLE.slice(0, quote)).length;
  await refused({ range: { utf16_start: quote + 1, utf16_end: quote + 7 } }, 'RANGE_MISMATCH');
  await refused({ range: { utf16_start: quote, utf16_end: quote + 6, utf8_start: quote, utf8_end: quote + 6 } }, 'RANGE_MISMATCH');
  const exact = await proposePatch(w.store, w.reader, { ...base, range: { utf16_start: quote, utf16_end: quote + 6, utf8_start: utf8, utf8_end: utf8 + 18 }, idempotency_key: 'exact-range' });
  assert.equal(exact.created, true);
  // 5
  await refused({ expected_before: 'title: 記事' }, 'PROTECTED_NODE');
  await refused({ expected_before: '触れない' }, 'PROTECTED_NODE');
  // 6
  await refused({ replacement: '二つ目の<!-- メモ -->段落' }, 'DIALECT_VIOLATION');
  // 7
  await refused({ replacement: '**二つ目**の段落' }, 'SCHEMA_INVALID');
  await refused({ replacement: '[二つ目](https://example.com)の段落' }, 'SCHEMA_INVALID');
  // 8
  await proposePatch(w.store, w.reader, { ...base, idempotency_key: 'conflict-key' });
  await refused({ idempotency_key: 'conflict-key', replacement: '違う案' }, 'IDEMPOTENCY_CONFLICT');
  // 9
  await refused({ author_agent: 'fresh-agent' }, 'RATE_LIMITED', { limits: { maxPendingPerDoc: (w.store.db.prepare(`SELECT count(*) AS n FROM state.proposals WHERE status = 'pending'`).get() as { n: number }).n } });
  await refused({}, 'RATE_LIMITED', { limits: { maxPerAgentPerMinute: 1 } });
  const later = await proposePatch(w.store, w.reader, { ...base, idempotency_key: 'a-minute-later' }, { limits: { maxPerAgentPerMinute: 1 }, now: () => new Date(Date.now() + 61_000) });
  assert.equal(later.created, true, 'the per-minute window moves on');
});

test('proposePatch: a quote is unique only if no other occurrence overlaps it; an empty quote is refused', async () => {
  const { w, base } = await patchFixture('plain', '句点。。。で終わる。\n');
  await rejects(proposePatch(w.store, w.reader, { ...base, expected_before: '', replacement: 'x' }), 'SCHEMA_INVALID');
  await rejects(proposePatch(w.store, w.reader, { ...base, expected_before: '。。', replacement: '。' }), 'QUOTE_NOT_UNIQUE');
  assert.equal(proposalCount(w.store), 0);
});

test('proposePatch and recordReviewResult: the same words in two sections of one version are two proposals, and neither supersedes the other', async () => {
  const { w, id, base } = await patchFixture('plain', '# 一\n\n同じ文です。\n\n# 二\n\n同じ文です。\n');
  const sections = (await readDocAst(w.store, w.reader, { doc_id: id })).nodes.filter(n => n.text === '同じ文です。').map(n => n.section_id);
  const patch = { expected_before: '同じ文です。', replacement: '違う文です。' };
  const first = await proposePatch(w.store, w.reader, { ...base, ...patch, section_id: sections[0], idempotency_key: 'sec-0001' });
  const second = await proposePatch(w.store, w.reader, { ...base, ...patch, section_id: sections[1], idempotency_key: 'sec-0002' });
  assert.deepEqual([first.superseded, second.superseded], [[], []]);
  await recordReviewResult(w.store, w.reader, {
    doc_id: id, base_hash: base.base_hash, status: 'ok', author_agent: 'reviewer', summary: '2 件', idempotency_key: 'review-sec-01', questions: [],
    findings: sections.map((section_id, i) => ({ id: `E0${i + 1}`, category: 'auto', message: 'm', patch: { ...patch, section_id } })),
  });
  const statuses = w.store.db.prepare('SELECT status FROM state.proposals').all().map(r => r.status);
  assert.deepEqual(statuses, ['pending', 'pending', 'pending', 'pending']);
});

test('proposePatch: dialect rules of obsidian and thymer, and the line endings of the file', async () => {
  const attempt = async (dialect: DialectProfile, text: string, expected_before: string, replacement = expected_before) => {
    const { w, base } = await patchFixture(dialect, text);
    return proposePatch(w.store, w.reader, { ...base, expected_before, replacement });
  };
  await rejects(attempt('obsidian', '[[リンク]] がある。\n\n普通の段落。\n', '普通の段落', '[[新しいリンク]]の段落'), 'DIALECT_VIOLATION');
  await rejects(attempt('obsidian', '[[リンク]] がある。\n', 'がある'), 'PROTECTED_NODE');
  const thymer = '---\nCollection: Notes\nguid: abc\n---\n段落。\n';
  await rejects(attempt('thymer', thymer, '段落。', '| a | b |\n|---|---|\n| 1 | 2 |'), 'DIALECT_VIOLATION');
  assert.equal((await attempt('thymer', thymer, '段落。', '段落です。')).created, true);
  await rejects(attempt('thymer', '段落。\n', '段落。', '段落です。'), 'DIALECT_VIOLATION');
  await rejects(attempt('plain', '一行目。\r\n二行目。\r\n', '一行目。', '一行目。\n追加。'), 'ENCODING_CHANGED');
});

test('proposeDecisionV2: writes a candidate through the legacy writer only, resolves the article from doc_id, keeps evidence in state, returns no absolute path', async () => {
  const w = await workspace();
  const id = await w.add('a.md', '本文。\n', { slug: 'article-a' });
  const calls: LegacyDecisionInput[] = [];
  const proposalsDir = path.join(w.vault, '..', 'proposals');
  const legacy = async (input: LegacyDecisionInput) => {
    calls.push(input);
    if (input.draft !== 'article-a') throw new Error(`unknown draft "${input.draft}"`);
    const file = path.join(proposalsDir, `P-2026-12-11-${input.slug}.md`);
    const created = calls.filter(c => c.body === input.body).length === 1;
    return { created, proposal: { meta: { id: `P-2026-12-11-${input.slug}`, status: 'pending', scope: input.scope }, file } };
  };
  const input = { slug: 'no-feelings', proposed_by: 'agent-x', body: '心情は書かない。', kind: 'fact', source: 'review#Q01', scope: 'draft' as const, doc_id: id,
    check: { type: 'regex' as const, pattern: '気持ち' }, evidence: [{ kind: 'review_finding' as const, ref: 'rr_1#E01' }] };
  const r = await proposeDecisionV2(w.store, legacy, input);
  assert.deepEqual(r, { proposal_id: 'P-2026-12-11-no-feelings', created: true, status: 'pending', scope: 'draft', file: 'P-2026-12-11-no-feelings.md' });
  assert.equal(calls[0].draft, 'article-a');
  assert.deepEqual(calls[0].check, { type: 'regex', pattern: '気持ち', message: undefined });
  const row = () => ({ ...(w.store.db.prepare(`SELECT kind, canonical, doc_id, status, evidence_json FROM state.proposals WHERE proposal_id = ?`).get(r.proposal_id) as object) });
  assert.deepEqual(row(), { kind: 'decision', canonical: 'file', doc_id: id, status: 'pending', evidence_json: '[{"kind":"review_finding","ref":"rr_1#E01"}]' });
  const again = await proposeDecisionV2(w.store, legacy, { ...input, evidence: [{ kind: 'user_edit', ref: 'ue:3' }, { kind: 'review_finding', ref: 'rr_1#E01' }] });
  assert.equal(again.created, false);
  assert.equal((row() as { evidence_json: string }).evidence_json, '[{"kind":"review_finding","ref":"rr_1#E01"},{"kind":"user_edit","ref":"ue:3"}]');
  w.store.db.prepare(`UPDATE state.proposals SET evidence_json = '' WHERE proposal_id = ?`).run(r.proposal_id);
  await proposeDecisionV2(w.store, legacy, input);
  assert.equal((row() as { evidence_json: string }).evidence_json, '[{"kind":"review_finding","ref":"rr_1#E01"}]', 'an empty evidence column is read as none');

  await rejects(proposeDecisionV2(w.store, legacy, { ...input, doc_id: generateDocId() }), 'UNKNOWN_DOC');
  await rejects(proposeDecisionV2(w.store, legacy, { ...input, doc_id: undefined, draft: 'nope' }), 'UNKNOWN_DOC');
  await rejects(proposeDecisionV2(w.store, legacy, { ...input, draft: 'other' }), 'SCHEMA_INVALID');
  const schema = Object.assign(new Error('bad'), { issues: [{ path: ['slug'], message: 'Invalid' }] });
  const refused = await proposeDecisionV2(w.store, async () => { throw schema; }, input).then(() => assert.fail('resolved'), (e: BragiToolError) => e);
  assert.deepEqual([refused.code, refused.issues], ['SCHEMA_INVALID', [{ path: 'slug', message: 'Invalid' }]]);
});

test('recordReviewResult: one row per review; auto patches are queued through the patch checks and may fail one by one; decision and needs_input never become patches', async () => {
  const { w, id, base } = await patchFixture();
  const before = await treeHashes(w.vault);
  const input: RecordReviewInput = {
    doc_id: id, base_hash: base.base_hash, status: 'needs_input', author_agent: 'copy-review', summary: '3 件', idempotency_key: 'review-0001',
    findings: [
      { id: 'E01', category: 'auto', message: '言い換え', patch: { expected_before: '二つ目の段落', replacement: '二番目の段落' } },
      { id: 'E02', category: 'auto', message: '見つからない', patch: { expected_before: '存在しない', replacement: 'x' } },
      { id: 'E03', category: 'decision', message: '意味が変わる', patch: { expected_before: '一章', replacement: '序章' } },
      { id: 'E04', category: 'needs_input', message: '確認' },
      { id: 'E05', category: 'auto', message: '強調', patch: { expected_before: '二章', replacement: '**二章**' } },
    ],
    questions: [{ id: 'Q01', question: 'どちら？', options: ['A', 'B'] }],
  };
  const r = await recordReviewResult(w.store, w.reader, input);
  assert.deepEqual([r.created, /^rr_[0-9A-HJKMNP-TV-Z]{26}$/.test(r.review_result_id)], [true, true]);
  assert.deepEqual(r.proposals.map(p => [p.finding_id, p.result, p.error_code ?? null]), [
    ['E01', 'queued', null], ['E02', 'rejected', 'QUOTE_NOT_FOUND'], ['E03', 'rejected', 'SCHEMA_INVALID'], ['E05', 'rejected', 'SCHEMA_INVALID'],
  ]);
  const rows = w.store.db.prepare(`SELECT finding_ref, category, review_result_id FROM state.proposals`).all().map(row => ({ ...row }));
  assert.deepEqual(rows, [{ finding_ref: 'E01', category: 'auto', review_result_id: r.review_result_id }], 'only the auto patch is queued');
  const review = { ...(w.store.db.prepare('SELECT doc_id, status, summary, questions_json FROM state.review_results').get() as object) };
  assert.deepEqual(review, { doc_id: id, status: 'needs_input', summary: '3 件', questions_json: JSON.stringify(input.questions) });
  assert.deepEqual(await treeHashes(w.vault), before);

  const again = await recordReviewResult(w.store, w.reader, input);
  assert.deepEqual(again, { ...r, created: false });
  await rejects(recordReviewResult(w.store, w.reader, { ...input, summary: '別' }), 'IDEMPOTENCY_CONFLICT');
  await rejects(recordReviewResult(w.store, w.reader, { ...input, idempotency_key: 'review-0002', base_hash: sha256Hex('x') }), 'STALE_BASE_HASH');
  await rejects(recordReviewResult(w.store, w.reader, { ...input, idempotency_key: 'review-0003', doc_id: generateDocId() }), 'UNKNOWN_DOC');
  assert.equal((w.store.db.prepare('SELECT count(*) AS n FROM state.review_results').get() as { n: number }).n, 1);
});

test('recordReviewResult: the review and its patches commit together; a failure leaves nothing behind and the retry succeeds once', async () => {
  const { w, id, base } = await patchFixture();
  const input: RecordReviewInput = {
    doc_id: id, base_hash: base.base_hash, status: 'ok', author_agent: 'copy-review', summary: '1 件', idempotency_key: 'review-atomic', questions: [],
    findings: [{ id: 'E01', category: 'auto', message: '言い換え', patch: { expected_before: '二つ目の段落', replacement: '二番目の段落' } }],
  };
  w.store.db.exec(`CREATE TEMP TRIGGER fail_review BEFORE INSERT ON state.review_results BEGIN SELECT RAISE(ABORT, 'disk full'); END`);
  await assert.rejects(recordReviewResult(w.store, w.reader, input), /disk full/);
  assert.equal(proposalCount(w.store), 0, 'no patch is left without its review');
  w.store.db.exec('DROP TRIGGER temp.fail_review');
  const r = await recordReviewResult(w.store, w.reader, input);
  assert.deepEqual(r.proposals.map(p => p.result), ['queued']);
  assert.deepEqual(await recordReviewResult(w.store, w.reader, input), { ...r, created: false });
  assert.equal(proposalCount(w.store), 1);
});

test('recordReviewResult reads the document once, however many auto findings it checks', async () => {
  const { w, id, base } = await patchFixture();
  let reads = 0;
  const counting: DocBytesReader = { original: async doc => { reads++; return w.reader.original(doc); }, authorDraft: w.reader.authorDraft };
  const r = await recordReviewResult(w.store, counting, {
    doc_id: id, base_hash: base.base_hash, status: 'ok', author_agent: 'copy-review', summary: '3 件', idempotency_key: 'review-once', questions: [],
    findings: [
      { id: 'E01', category: 'auto', message: 'a', patch: { expected_before: '二つ目の段落', replacement: '二番目の段落' } },
      { id: 'E02', category: 'auto', message: 'b', patch: { section_id: undefined, expected_before: '存在しない', replacement: 'x' } },
      { id: 'E03', category: 'auto', message: 'c', patch: { expected_before: '二つ目の段落です', replacement: '二番目の段落です' } },
    ],
  });
  assert.deepEqual(r.proposals.map(p => [p.finding_id, p.result]), [['E01', 'queued'], ['E02', 'rejected'], ['E03', 'queued']]);
  assert.equal(reads, 1);
});

test('proposePatch: the decision:<id> keys of propose_decision_v2 are reserved, so a patch never replays or collides with a decision row', async () => {
  const { w, base } = await patchFixture();
  const legacy = async () => ({ created: true, proposal: { meta: { id: 'P-2026-12-11-x', status: 'pending', scope: 'global' }, file: '/p/P-2026-12-11-x.md' } });
  await proposeDecisionV2(w.store, legacy as never, { slug: 'x', proposed_by: 'copy-review', body: 'b', kind: 'fact', source: 's', scope: 'global', evidence: [{ kind: 'proposal', ref: 'pt_1' }] });
  await rejects(proposePatch(w.store, w.reader, { ...base, idempotency_key: 'decision:P-2026-12-11-x' }), 'SCHEMA_INVALID');
  await rejects(proposePatch(w.store, w.reader, { ...base, idempotency_key: 'decision:P-2026-12-11-other' }), 'SCHEMA_INVALID');
  assert.equal(proposalCount(w.store), 1);
});
