import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  BragiToolError, generateDocId, listDocs, normalizeSearchText, openStore, pathKeyFor, proposeDecisionV2, proposePatch, readDocAst, recordReviewResult,
  sha256Hex, sourceIdFor, upsertDocAlias, type DialectProfile, type DocBytesReader, type DocId, type LegacyDecisionInput, type ProposePatchInput, type Store,
} from '../src/index.ts';
import { tmpdir, treeHashes } from './helpers.ts';

const NOW = '2026-12-11T00:00:00.000Z';
const enc = (s: string) => new TextEncoder().encode(s);

interface Workspace { store: Store; vault: string; reader: DocBytesReader; drafts: Map<string, string>; add: (rel: string, text: string, over?: DocOver) => string }
interface DocOver { title?: string; folder?: string; stage?: string | null; slug?: string; updated_ms?: number; dialect?: DialectProfile; headings?: string; deleted?: boolean }

async function workspace(dialect: DialectProfile = 'plain'): Promise<Workspace> {
  const root = await tmpdir('wle-svc-');
  const vault = path.join(root, 'vault');
  await mkdir(vault);
  const store = openStore({ stateDir: path.join(root, 'state'), workspaceKey: 'c'.repeat(32) });
  const source_id = sourceIdFor(`file://${vault}`);
  store.db.prepare(`INSERT INTO sources (source_id, kind, source_uri, root_realpath, dialect_profile, capabilities_json, created_at, updated_at)
    VALUES (?, 'local_fs', ?, ?, ?, '{}', ?, ?)`).run(source_id, `file://${vault}`, vault, dialect, NOW, NOW);
  const drafts = new Map<string, string>();
  let rowid = 0;
  const add = (rel: string, text: string, over: DocOver = {}) => {
    const file = path.join(vault, ...rel.split('/'));
    const bytes = enc(text);
    const doc_id = generateDocId();
    const title = over.title ?? path.posix.basename(rel, '.md');
    const folder = over.folder ?? path.posix.dirname(rel).replace(/^\.$/, '');
    const slug = over.slug ?? title;
    return (async () => {
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, bytes);
      store.db.prepare(`INSERT INTO documents (doc_id, source_id, relative_path, path_key, dialect_profile, title, content_hash, byte_size, mtime_ns, enc_bom, enc_eol,
          frontmatter_json, stage, folder, updated_ms, indexed_at, deleted_at, slug, search_text, summary)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, 0, 'lf', '{"status":"ok","protectedKeys":[]}', ?, ?, ?, ?, ?, ?, ?, ?)`).run(
        doc_id, source_id, rel, pathKeyFor(rel), over.dialect ?? dialect, title, sha256Hex(bytes), bytes.length, over.stage ?? null, folder,
        over.updated_ms ?? 1, NOW, over.deleted ? NOW : null, slug, normalizeSearchText(`${title} ${folder} ${slug}`), text.slice(0, 20));
      rowid++;
      store.db.prepare('INSERT INTO documents_rowmap (fts_rowid, doc_id) VALUES (?, ?)').run(rowid, doc_id);
      store.db.prepare('INSERT INTO documents_fts (rowid, title, headings, body) VALUES (?, ?, ?, ?)').run(rowid, title, over.headings ?? '', text);
      return doc_id;
    })() as unknown as string;
  };
  const reader: DocBytesReader = {
    original: async doc => new Uint8Array(await readFile(path.join(doc.root_realpath!, ...doc.relative_path.split('/')))),
    authorDraft: async doc => (drafts.has(doc.doc_id) ? { bytes: enc(drafts.get(doc.doc_id)!), revision: 'r1' } : null),
  };
  return { store, vault, reader, drafts, add };
}
const added = async (w: Workspace, rel: string, text: string, over?: DocOver) => w.add(rel, text, over) as unknown as Promise<string>;

const rejects = async (p: Promise<unknown>, code: string) => {
  await assert.rejects(p, (e: unknown) => {
    assert.ok(e instanceof BragiToolError, String(e));
    assert.equal(e.code, code, e.message);
    return true;
  });
};
const proposalCount = (s: Store) => (s.db.prepare('SELECT count(*) AS n FROM state.proposals').get() as { n: number }).n;

test('listDocs: 3+ characters search the body through FTS5, 1–2 characters the title and folder through LIKE; deleted documents never show', async () => {
  const w = await workspace();
  const a = await added(w, 'notes/取材メモ.md', '# 取材\n\n今日の編集記録を残す。\n', { updated_ms: 3000 });
  const b = await added(w, 'essays/随筆.md', '別の話題について書く。\n', { updated_ms: 2000, stage: 'writing' });
  await added(w, 'old/消えた.md', '編集記録の古い版。\n', { deleted: true });
  assert.deepEqual(listDocs(w.store, { query: '編集記録' }).items.map(i => i.doc_id), [a]);
  assert.deepEqual(listDocs(w.store, { query: '随筆' }).items.map(i => i.doc_id), [b], 'two characters match the title');
  assert.deepEqual(listDocs(w.store, { query: '記録' }).items, [], 'two characters do not search the body');
  assert.deepEqual(listDocs(w.store, { query: 'no' }).items.map(i => i.doc_id), [a], 'folder "notes" is in search_text');
  assert.deepEqual(listDocs(w.store, { stage: 'writing' }).items.map(i => i.doc_id), [b]);
  assert.deepEqual(listDocs(w.store, { folder: 'essays/' }).items.map(i => i.doc_id), [b]);
  const all = listDocs(w.store);
  assert.deepEqual(all.items.map(i => i.doc_id), [a, b]);
  assert.equal(all.total_estimate, 2);
  const item = all.items[0];
  assert.deepEqual(Object.keys(item).sort(), ['byte_size', 'content_hash', 'dialect_profile', 'doc_id', 'pending_proposals', 'relative_path', 'slug_aliases', 'snippet', 'source_id', 'stage', 'title', 'updated_at']);
  assert.match(item.doc_id, /^doc_[0-9A-HJKMNP-TV-Z]{26}$/);
  assert.equal(item.updated_at, new Date(3000).toISOString());
});

test('listDocs: the cursor pages through every document once; a cursor from another query is refused; pending counts and slug aliases', async () => {
  const w = await workspace();
  const ids: string[] = [];
  for (let i = 0; i < 5; i++) ids.push(await added(w, `d${i}.md`, `本文 ${i}\n`, { updated_ms: 1000 - i }));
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
  const id = await added(w, 'a.md', ARTICLE, { slug: 'article-a' });
  const original = await readDocAst(w.store, w.reader, { doc_id: id, view: 'original' });
  assert.equal(original.base_hash, sha256Hex(enc(ARTICLE)));
  assert.equal(original.base_revision, null);
  const draftText = ARTICLE.replace('二つ目', '2 つ目');
  w.drafts.set(id, draftText);
  const draft = await readDocAst(w.store, w.reader, { doc_id: id });
  assert.equal(draft.view, 'author_draft');
  assert.equal(draft.base_hash, sha256Hex(enc(draftText)));
  assert.equal(draft.base_revision, 'r1');
  assert.ok(draft.nodes.some(n => n.text?.includes('2 つ目')) && !original.nodes.some(n => n.text?.includes('2 つ目')));
  assert.deepEqual(draft.frontmatter, { present: true, status: 'ok', raw: '---\ntitle: 記事\n---\n', protected_keys: [], revision: sha256Hex('---\ntitle: 記事\n---\n').slice(0, 16) });
  assert.deepEqual(draft.body_offset, { utf8: enc('---\ntitle: 記事\n---\n').length, utf16: '---\ntitle: 記事\n---\n'.length });

  const second = draft.nodes.find(n => n.type === 'heading' && n.text === '## 二章')!.section_id;
  const only = await readDocAst(w.store, w.reader, { slug: 'article-a', section_id: second, include_text: false });
  assert.ok(only.nodes.length === 2 && only.nodes.every(n => n.section_id === second && !('text' in n)));
  assert.equal('pending_proposals' in only, false);
  await rejects(readDocAst(w.store, w.reader, { doc_id: id, section_id: 's-0000000000000000' }), 'NOT_FOUND');
  await rejects(readDocAst(w.store, w.reader, { doc_id: id, slug: 'article-a' }), 'SCHEMA_INVALID');

  await proposePatch(w.store, w.reader, { doc_id: id, base_hash: draft.base_hash, section_id: second, expected_before: '2 つ目', replacement: '二番目', rationale: 'r', author_agent: 'a', category: 'style', idempotency_key: 'key-00002' });
  const withPending = await readDocAst(w.store, w.reader, { doc_id: id, include_pending_proposals: true });
  assert.deepEqual(withPending.pending_proposals!.map(p => [p.expected_before, p.replacement]), [['2 つ目', '二番目']]);

  const unknown = await readDocAst(w.store, w.reader, { slug: 'nope' }).catch((e: BragiToolError) => e);
  assert.ok(unknown instanceof BragiToolError && unknown.code === 'UNKNOWN_DOC');
  assert.deepEqual(unknown.known_ids, ['article-a']);
  assert.deepEqual((unknown.toJSON().error.known_ids), ['article-a']);
});

async function patchFixture(dialect: DialectProfile = 'plain', text = ARTICLE) {
  const w = await workspace(dialect);
  const id = await added(w, 'a.md', text);
  const { base_hash } = await readDocAst(w.store, w.reader, { doc_id: id });
  const base: ProposePatchInput = { doc_id: id, base_hash, expected_before: '二つ目の段落', replacement: '二番目の段落', rationale: '言い換え', author_agent: 'copy-review', category: 'style', idempotency_key: 'idem-0001' };
  return { w, id, base };
}

test('proposePatch: queues one pending row anchored at the quote; the source file is untouched; a retry returns it; another request on the key conflicts', async () => {
  const { w, id, base } = await patchFixture();
  const before = await treeHashes(w.vault);
  const r = await proposePatch(w.store, w.reader, base);
  assert.equal(r.created, true);
  assert.equal(r.status, 'pending');
  assert.match(r.proposal_id, /^pt_[0-9A-HJKMNP-TV-Z]{26}$/);
  const bytes = enc(ARTICLE);
  assert.equal(new TextDecoder().decode(bytes.subarray(r.anchor.utf8_start, r.anchor.utf8_end)), '二つ目の段落');
  assert.equal(ARTICLE.slice(r.anchor.utf16_start, r.anchor.utf16_end), '二つ目の段落');
  const ast = await readDocAst(w.store, w.reader, { doc_id: id });
  assert.equal(ast.nodes.find(n => n.node_id === r.anchor.node_id)!.text, '二つ目の段落です。最初の段落😀です。');
  assert.deepEqual(await treeHashes(w.vault), before, 'the manuscript is never written');

  const again = await proposePatch(w.store, w.reader, base);
  assert.deepEqual([again.proposal_id, again.created], [r.proposal_id, false]);
  await rejects(proposePatch(w.store, w.reader, { ...base, replacement: '別の案' }), 'IDEMPOTENCY_CONFLICT');
  assert.equal(proposalCount(w.store), 1);
});

test('proposePatch: the same author proposing over the same text supersedes the older pending proposal; another author does not', async () => {
  const { w, base } = await patchFixture();
  const first = await proposePatch(w.store, w.reader, base);
  const other = await proposePatch(w.store, w.reader, { ...base, author_agent: 'someone-else', idempotency_key: 'idem-0002' });
  const second = await proposePatch(w.store, w.reader, { ...base, expected_before: '二つ目の段落です', replacement: '二番目の段落です', idempotency_key: 'idem-0003' });
  assert.deepEqual(second.superseded, [first.proposal_id]);
  const status = (id: string) => (w.store.db.prepare('SELECT status, superseded_by FROM state.proposals WHERE proposal_id = ?').get(id) as { status: string; superseded_by: string | null });
  assert.deepEqual({ ...status(first.proposal_id) }, { status: 'superseded', superseded_by: second.proposal_id });
  assert.equal(status(other.proposal_id).status, 'pending');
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
  const gone = await added(w, 'gone.md', 'x\n', { deleted: true });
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

test('proposePatch: dialect rules of obsidian and thymer, and the line endings of the file', async () => {
  const obs = await patchFixture('obsidian', '本文に [[リンク]] がある。\n\n普通の段落。\n');
  await rejects(proposePatch(obs.w.store, obs.w.reader, { ...obs.base, expected_before: '普通の段落', replacement: '[[新しいリンク]]の段落' }), 'DIALECT_VIOLATION');
  await rejects(proposePatch(obs.w.store, obs.w.reader, { ...obs.base, expected_before: 'リンク' }), 'PROTECTED_NODE');
  const thymer = await patchFixture('thymer', '---\nCollection: Notes\nguid: abc\n---\n段落。\n');
  await rejects(proposePatch(thymer.w.store, thymer.w.reader, { ...thymer.base, expected_before: '段落。', replacement: '| a | b |\n|---|---|\n| 1 | 2 |' }), 'DIALECT_VIOLATION');
  assert.equal((await proposePatch(thymer.w.store, thymer.w.reader, { ...thymer.base, expected_before: '段落。', replacement: '段落です。' })).created, true);
  const bare = await patchFixture('thymer', '段落。\n');
  await rejects(proposePatch(bare.w.store, bare.w.reader, { ...bare.base, expected_before: '段落。', replacement: '段落です。' }), 'DIALECT_VIOLATION');
  const crlf = await patchFixture('plain', '一行目。\r\n二行目。\r\n');
  await rejects(proposePatch(crlf.w.store, crlf.w.reader, { ...crlf.base, expected_before: '一行目。', replacement: '一行目。\n追加。' }), 'ENCODING_CHANGED');
});

test('proposeDecisionV2: writes a candidate through the legacy writer only, resolves the article from doc_id, keeps evidence in state, returns no absolute path', async () => {
  const w = await workspace();
  const id = await added(w, 'a.md', '本文。\n', { slug: 'article-a' });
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
  assert.ok(!JSON.stringify(r).includes(path.sep + 'proposals'), 'no absolute path');

  await rejects(proposeDecisionV2(w.store, legacy, { ...input, doc_id: generateDocId() }), 'UNKNOWN_DOC');
  await rejects(proposeDecisionV2(w.store, legacy, { ...input, doc_id: undefined, draft: 'nope' }), 'UNKNOWN_DOC');
  await rejects(proposeDecisionV2(w.store, legacy, { ...input, draft: 'other' }), 'SCHEMA_INVALID');
  const schema = Object.assign(new Error('bad'), { issues: [{ path: ['slug'], message: 'Invalid' }] });
  const refused = await proposeDecisionV2(w.store, async () => { throw schema; }, input).catch((e: BragiToolError) => e);
  assert.ok(refused instanceof BragiToolError && refused.code === 'SCHEMA_INVALID');
  assert.deepEqual(refused.issues, [{ path: 'slug', message: 'Invalid' }]);
});

test('recordReviewResult: one row per review; auto patches are queued through the patch checks and may fail one by one; decision and needs_input never become patches', async () => {
  const { w, id, base } = await patchFixture();
  const before = await treeHashes(w.vault);
  const input = {
    doc_id: id, base_hash: base.base_hash, status: 'needs_input' as const, author_agent: 'copy-review', summary: '3 件', idempotency_key: 'review-0001',
    findings: [
      { id: 'E01', category: 'auto' as const, message: '言い換え', patch: { expected_before: '二つ目の段落', replacement: '二番目の段落' } },
      { id: 'E02', category: 'auto' as const, message: '見つからない', patch: { expected_before: '存在しない', replacement: 'x' } },
      { id: 'E03', category: 'decision' as const, message: '意味が変わる', patch: { expected_before: '一章', replacement: '序章' } },
      { id: 'E04', category: 'needs_input' as const, message: '確認' },
      { id: 'E05', category: 'auto' as const, message: '強調', patch: { expected_before: '二章', replacement: '**二章**' } },
    ],
    questions: [{ id: 'Q01', question: 'どちら？', options: ['A', 'B'] }],
  };
  const r = await recordReviewResult(w.store, w.reader, input);
  assert.equal(r.created, true);
  assert.match(r.review_result_id, /^rr_[0-9A-HJKMNP-TV-Z]{26}$/);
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
