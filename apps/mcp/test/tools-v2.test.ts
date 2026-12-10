import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { cp, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { createDecision, encodeRunKey } from '@wle/core';
import { generateDocId, normalizeSearchText, openStore, pathKeyFor, recordUserEdit, sha256Hex, sourceIdFor } from '@wle/store';
import { createStoreAccess } from '../src/store-access.ts';
import { registerTools } from '../src/tools.ts';

const KEY = 'e'.repeat(32);
const NOW = '2026-12-11T00:00:00.000Z';
const fixtureDrafts = path.resolve('../../packages/core/test/fixtures/drafts');
const LEGACY = ['get_candidates', 'get_context', 'get_draft', 'get_recurrence', 'list_drafts', 'propose_decision'];
const AGENT = ['get_user_edits_since', 'list_docs', 'propose_decision_v2', 'propose_patch', 'read_doc_ast', 'record_review_result'];
const ARTICLE = '---\ntitle: 取材の記事\n---\n# はじめに\n\n最初の段落😀です。\n\n## 本題\n\n本題の段落です。\n';
const DRAFT_BODY = '# はじめに\n\n最初の段落😀です。\n\n## 本題\n\n本題の段落を直しました。\n';

async function treeHashes(root: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const e of await readdir(root, { withFileTypes: true, recursive: true })) {
    const full = path.join(e.parentPath, e.name);
    if (e.isFile()) out[path.relative(root, full)] = sha256Hex(await readFile(full));
  }
  return out;
}

/** A writing folder with one article, its editor run, a ledger, and a store for it. */
async function setup(t: TestContext) {
  const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'wle-mcp-v2-')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const vault = path.join(dir, 'vault'), drafts = path.join(dir, 'drafts'), ledger = path.join(dir, 'ledger'), stateDir = path.join(dir, 'state');
  await mkdir(vault);
  await writeFile(path.join(vault, 'article.md'), ARTICLE);
  await cp(fixtureDrafts, drafts, { recursive: true });
  await mkdir(path.join(drafts, 'article-run', 'v1', '05_final', 'editor', 'text'), { recursive: true });
  await createDecision(ledger, { id: 'D-2026-11-16-d-q01', scope: 'draft', draft: 'deciding-sample', medium: null, kind: 'fact', status: 'active', decided_by: '著者', decided_at: '2026-11-16', source: 's', body: '既存の判断。' } as never);

  const store = openStore({ stateDir, workspaceKey: KEY });
  const source_id = sourceIdFor(`file://${vault}`);
  store.db.prepare(`INSERT INTO sources (source_id, kind, source_uri, root_realpath, dialect_profile, capabilities_json, created_at, updated_at)
    VALUES (?, 'local_fs', ?, ?, 'plain', '{}', ?, ?)`).run(source_id, `file://${vault}`, vault, NOW, NOW);
  const doc_id = generateDocId();
  const bytes = new TextEncoder().encode(ARTICLE);
  store.db.prepare(`INSERT INTO documents (doc_id, source_id, relative_path, path_key, dialect_profile, title, content_hash, byte_size, mtime_ns, enc_bom, enc_eol,
      frontmatter_json, folder, updated_ms, indexed_at, slug, run_key, search_text, summary)
    VALUES (?, ?, 'article.md', ?, 'plain', '取材の記事', ?, ?, 1, 0, 'lf', '{"status":"ok","protectedKeys":[]}', '', 1000, ?, 'deciding-sample', ?, ?, '最初の段落')`).run(
    doc_id, source_id, pathKeyFor('article.md'), sha256Hex(bytes), bytes.length, NOW, encodeRunKey('article-run/v1'), normalizeSearchText('取材の記事 deciding-sample'));
  store.db.prepare('INSERT INTO documents_rowmap (fts_rowid, doc_id) VALUES (1, ?)').run(doc_id);
  store.db.prepare('INSERT INTO documents_fts (rowid, title, headings, body) VALUES (1, ?, ?, ?)').run('取材の記事', 'はじめに 本題', ARTICLE);
  store.close();
  return { dir, vault, drafts, ledger, stateDir, doc_id, natFinal: path.join(drafts, 'article-run', 'v1', '05_final', 'editor', 'text', 'nat-final.md') };
}

async function connectInMemory(t: TestContext, env: NodeJS.ProcessEnv, options: { draftsRoot: string; ledgerDir: string }) {
  const access = createStoreAccess({ env, draftsRoot: options.draftsRoot });
  const server = new McpServer({ name: 'writing-local-editor', version: '0.2.0' });
  registerTools(server, { options, store: access });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  const client = new Client({ name: 'test', version: '0' });
  await client.connect(clientSide);
  t.after(async () => { await client.close(); access.close(); });
  return client;
}

async function connectStdio(t: TestContext, args: string[], extraEnv: Record<string, string>) {
  const env = Object.fromEntries(Object.entries(process.env).filter((e): e is [string, string] => typeof e[1] === 'string' && !e[0].startsWith('BRAGI_')));
  const client = new Client({ name: 'test', version: '0' });
  await client.connect(new StdioClientTransport({ command: 'node', args: [path.resolve('src/server.ts'), ...args], env: { ...env, ...extraEnv }, stderr: 'pipe' }));
  t.after(() => client.close());
  return client;
}

type Result = { isError?: boolean; content: { text: string }[]; structuredContent?: any };
const call = async (client: Client, name: string, args: Record<string, unknown>) => (await client.callTool({ name, arguments: args })) as Result;
const errorOf = (r: Result) => { assert.equal(r.isError, true, r.content[0].text); assert.equal(r.structuredContent, undefined); return JSON.parse(r.content[0].text).error; };
const ok = (r: Result) => { assert.ok(!r.isError, r.content[0].text); assert.deepEqual(JSON.parse(r.content[0].text), r.structuredContent); return r.structuredContent; };

test('mcp v2 over stdio: with a store the six agent tools sit next to the six frozen ones, which are defined exactly as without one; the version is 0.2.0', async t => {
  const w = await setup(t);
  const args = ['--drafts-root', w.drafts, '--ledger', w.ledger];
  const client = await connectStdio(t, args, { BRAGI_STORE_DIR: w.stateDir, BRAGI_WORKSPACE_KEY: KEY });
  assert.deepEqual(client.getServerVersion(), { name: 'writing-local-editor', version: '0.2.0' });
  const tools = (await client.listTools()).tools;
  assert.deepEqual(tools.map(x => x.name).sort(), [...LEGACY, ...AGENT].sort());
  for (const name of ['list_docs', 'read_doc_ast', 'get_user_edits_since']) assert.equal(tools.find(x => x.name === name)!.annotations?.readOnlyHint, true, name);
  for (const name of ['propose_patch', 'propose_decision_v2', 'record_review_result']) {
    assert.deepEqual(tools.find(x => x.name === name)!.annotations, { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false }, name);
  }
  assert.ok(AGENT.every(name => tools.find(x => x.name === name)!.outputSchema?.type === 'object'));
  assert.deepEqual(ok(await call(client, 'list_docs', {})).items.map((i: any) => i.doc_id), [w.doc_id]);

  const plain = await connectStdio(t, args, {});
  const without = (await plain.listTools()).tools;
  assert.deepEqual(without.map(x => x.name).sort(), LEGACY, 'without a store only the frozen six are offered');
  assert.deepEqual(tools.filter(x => LEGACY.includes(x.name)), without);

  // A store folder that has no store for this workspace: the agent tools say so, create nothing, and the frozen six still work.
  const empty = path.join(w.dir, 'empty-state');
  const missing = await connectStdio(t, args, { BRAGI_STORE_DIR: empty, BRAGI_WORKSPACE_KEY: 'd'.repeat(32) });
  for (const [name, input] of [['list_docs', {}], ['read_doc_ast', { slug: 'a' }], ['get_user_edits_since', {}]] as const) {
    const e = errorOf(await call(missing, name, input));
    assert.deepEqual([e.code, e.retryable], ['WORKSPACE_MISSING', false], name);
  }
  await assert.rejects(readdir(empty), { code: 'ENOENT' });
  const drafts = await call(missing, 'list_drafts', {});
  assert.ok(!drafts.isError);
  assert.ok(JSON.parse(drafts.content[0].text).drafts.some((d: { slug: string }) => d.slug === 'deciding-sample'));
});

test('mcp v2: read, propose, review and edits over one store; structuredContent matches the text; the manuscript and the ledger are never written', async t => {
  const w = await setup(t);
  const client = await connectInMemory(t, { BRAGI_STORE_DIR: w.stateDir, BRAGI_WORKSPACE_KEY: KEY }, { draftsRoot: w.drafts, ledgerDir: w.ledger });
  const vaultBefore = await treeHashes(w.vault);
  const ledgerBefore = await treeHashes(w.ledger);

  const list = ok(await call(client, 'list_docs', { query: '本題の段落' }));
  assert.deepEqual(list.items.map((i: any) => [i.doc_id, i.title, i.slug_aliases, i.pending_proposals]), [[w.doc_id, '取材の記事', ['deciding-sample'], 0]]);
  assert.deepEqual(ok(await call(client, 'list_docs', { query: 'zz' })).items, []);

  const original = ok(await call(client, 'read_doc_ast', { doc_id: w.doc_id }));
  assert.equal(original.base_hash, sha256Hex(ARTICLE));
  await writeFile(w.natFinal, DRAFT_BODY);
  const draft = ok(await call(client, 'read_doc_ast', { slug: 'deciding-sample' }));
  assert.equal(draft.view, 'author_draft');
  assert.equal(draft.base_hash, sha256Hex(`---\ntitle: 取材の記事\n---\n${DRAFT_BODY}`), 'the frontmatter comes from the source file, the body from the editor');
  assert.equal(draft.base_revision, sha256Hex(DRAFT_BODY).slice(0, 16));
  assert.ok(draft.nodes.some((n: any) => n.text === '本題の段落を直しました。'));
  const originalView = ok(await call(client, 'read_doc_ast', { doc_id: w.doc_id, view: 'original' }));
  assert.equal(originalView.base_hash, sha256Hex(ARTICLE));

  const patchArgs = { doc_id: w.doc_id, base_hash: draft.base_hash, expected_before: '直しました', replacement: '改めました', rationale: '語の統一', author_agent: 'copy-review', category: 'style', idempotency_key: 'mcp-patch-01' };
  const patch = ok(await call(client, 'propose_patch', patchArgs));
  assert.equal(patch.created, true);
  assert.equal(patch.status, 'pending');
  assert.deepEqual(patch.superseded, []);
  assert.equal(ok(await call(client, 'propose_patch', patchArgs)).proposal_id, patch.proposal_id);
  const stale = errorOf(await call(client, 'propose_patch', { ...patchArgs, base_hash: original.base_hash, idempotency_key: 'mcp-patch-02' }));
  assert.deepEqual([stale.code, stale.retryable, stale.current_hash], ['STALE_BASE_HASH', true, draft.base_hash]);
  assert.equal(errorOf(await call(client, 'propose_patch', { ...patchArgs, replacement: '# 改めました', idempotency_key: 'mcp-patch-03' })).code, 'SCHEMA_INVALID');
  assert.equal(errorOf(await call(client, 'propose_patch', { ...patchArgs, expected_before: 'title', idempotency_key: 'mcp-patch-04' })).code, 'PROTECTED_NODE');
  const unknown = errorOf(await call(client, 'read_doc_ast', { slug: 'nope' }));
  assert.deepEqual([unknown.code, unknown.known_ids], ['UNKNOWN_DOC', ['deciding-sample']]);
  assert.equal(errorOf(await call(client, 'read_doc_ast', {})).code, 'SCHEMA_INVALID');
  const invalid = await call(client, 'propose_patch', { ...patchArgs, doc_id: 'doc_bad' });
  assert.equal(invalid.isError, true, 'the input schema refuses a malformed doc_id');
  assert.equal(ok(await call(client, 'list_docs', { has_pending_proposals: true })).items[0].pending_proposals, 1);

  const review = ok(await call(client, 'record_review_result', {
    doc_id: w.doc_id, base_hash: draft.base_hash, status: 'ok', author_agent: 'copy-review', summary: '2 件', idempotency_key: 'mcp-review-01', questions: [],
    findings: [
      { id: 'E01', category: 'auto', message: '表記', patch: { expected_before: '最初の段落', replacement: '一つ目の段落' } },
      { id: 'E02', category: 'decision', message: '判断', patch: { expected_before: 'はじめに', replacement: '序' } },
    ],
  }));
  assert.deepEqual(review.proposals.map((p: any) => [p.finding_id, p.result]), [['E01', 'queued'], ['E02', 'rejected']]);

  const decision = ok(await call(client, 'propose_decision_v2', {
    slug: 'no-feelings', proposed_by: 'mcp-agent', body: '確認表にない心情は書かない。', kind: 'fact', source: 'drafts/deciding-sample/copy-review-report-sample.md#Q01',
    scope: 'draft', doc_id: w.doc_id, evidence: [{ kind: 'proposal', ref: patch.proposal_id }],
  }));
  assert.match(decision.proposal_id, /^P-\d{4}-\d{2}-\d{2}-no-feelings$/);
  assert.deepEqual([decision.created, decision.status, decision.scope, decision.file], [true, 'pending', 'draft', `${decision.proposal_id}.md`]);
  const proposalFile = await readFile(path.join(w.dir, 'proposals', decision.file), 'utf8');
  assert.match(proposalFile, /^draft: deciding-sample$/m);
  assert.equal(errorOf(await call(client, 'propose_decision_v2', { slug: 'x-one', proposed_by: 'a', body: 'b', kind: 'fact', source: 's', scope: 'draft', draft: 'no-such-article' })).code, 'UNKNOWN_DOC');

  const store = openStore({ stateDir: w.stateDir, workspaceKey: KEY });
  t.after(() => store.close());
  const evidence = store.db.prepare('SELECT evidence_json FROM state.proposals WHERE proposal_id = ?').get(decision.proposal_id) as { evidence_json: string };
  assert.deepEqual(JSON.parse(evidence.evidence_json), [{ kind: 'proposal', ref: patch.proposal_id }]);
  const pairs = [{ id: 'E00', before: '本題の段落です。', after: '本題の段落を直しました。' }];
  recordUserEdit(store, { doc_id: w.doc_id, run_ref: 'article-run/v1', kind: 'save', before_hash: sha256Hex(ARTICLE), after_hash: draft.base_hash, pairs, actor: 'author', durable_ref: 'nat-final.md' });
  recordUserEdit(store, { doc_id: w.doc_id, run_ref: 'article-run/v1', kind: 'external_change', before_hash: 'a', after_hash: 'b', pairs: [], actor: 'external', durable_ref: 'article.md' });
  const edits = ok(await call(client, 'get_user_edits_since', { doc_id: w.doc_id }));
  assert.deepEqual(edits.events.map((e: any) => [e.kind, e.actor, e.pairs]), [['save', 'author', pairs]]);
  assert.equal(edits.next_cursor, null);
  assert.equal(ok(await call(client, 'get_user_edits_since', { doc_id: w.doc_id, include_external: true, cursor: edits.events[0].cursor })).events[0].kind, 'external_change');
  assert.equal(errorOf(await call(client, 'get_user_edits_since', { since_hash: sha256Hex('x') })).code, 'SCHEMA_INVALID');

  assert.deepEqual(await treeHashes(w.vault), vaultBefore, 'the manuscript is untouched');
  assert.deepEqual(await treeHashes(w.ledger), ledgerBefore, 'the ledger is untouched');
});
