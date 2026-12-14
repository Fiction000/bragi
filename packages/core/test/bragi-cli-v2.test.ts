import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { cp, mkdir, mkdtemp, readFile, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { cliError, commandWords, EXIT_CODES, runCli, type CliIo } from '../src/cli-commands.ts';
import { mcpTokenPath } from '../src/cli-store.ts';
import { countPipeTables, SourceError as StoreSourceError, type AppleNoteRaw, type AppleNotesFetcher } from '@wle/store';
import {
  createDecision, encodeRunKey, generateDocId, normalizeSearchText, openStore, pathKeyFor, sha256Hex, sourceIdFor, SourceError, upsertWebhookEndpoint,
  workspaceKeyFor, type Store,
} from '../src/index.ts';

const NOW = '2026-12-11T00:00:00.000Z';
const fixtureDrafts = path.resolve(import.meta.dirname, 'fixtures/drafts');

/** A workspace with an indexed source folder, a ledger and drafts, and a `cli` that runs bragi in-process against it. */
async function ws(t: { after: (fn: () => void) => void }) {
  const tmp = realpathSync(await mkdtemp(path.join(os.tmpdir(), 'wle-cli2-')));
  const vault = path.join(tmp, 'vault'), stateDir = path.join(tmp, 'state'), ledger = path.join(tmp, 'ledger'), drafts = path.join(tmp, 'drafts');
  await mkdir(vault);
  await cp(fixtureDrafts, drafts, { recursive: true });
  await createDecision(ledger, { id: 'D-2026-11-16-one', scope: 'global', draft: null, medium: null, kind: 'fact', status: 'active', decided_by: 'author', decided_at: '2026-11-16', source: 'synthetic#Q01', check: { type: 'none' }, body: '合成：全体の判断' });
  const store = openStore({ stateDir, workspaceKey: workspaceKeyFor(vault) });
  t.after(() => store.close());
  const source_id = sourceIdFor(`file://${vault}`);
  store.db.prepare(`INSERT INTO sources (source_id, kind, source_uri, root_realpath, dialect_profile, capabilities_json, created_at, updated_at)
    VALUES (?, 'local_fs', ?, ?, 'plain', '{}', ?, ?)`).run(source_id, `file://${vault}`, vault, NOW, NOW);
  let rowid = 0;
  const add = async (rel: string, text: string, over: { run?: string } = {}) => {
    const doc_id = generateDocId(), title = path.posix.basename(rel, '.md');
    await writeFile(path.join(vault, rel), text);
    store.db.prepare(`INSERT INTO documents (doc_id, source_id, relative_path, path_key, dialect_profile, title, content_hash, byte_size, mtime_ns, enc_bom, enc_eol,
        frontmatter_json, folder, updated_ms, indexed_at, slug, search_text, summary, run_key)
      VALUES (?, ?, ?, ?, 'plain', ?, ?, ?, 1, 0, 'lf', '{"status":"ok","protectedKeys":[]}', '', ?, ?, ?, ?, '', ?)`).run(
      doc_id, source_id, rel, pathKeyFor(rel), title, sha256Hex(text), Buffer.byteLength(text), ++rowid, NOW, title, normalizeSearchText(title), over.run ? encodeRunKey(over.run) : null);
    store.db.prepare('INSERT INTO documents_rowmap (fts_rowid, doc_id) VALUES (?, ?)').run(rowid, doc_id);
    store.db.prepare(`INSERT INTO documents_fts (rowid, title, headings, body) VALUES (?, ?, '', ?)`).run(rowid, title, text);
    return doc_id;
  };
  const common = ['--store-dir', stateDir, '--workspace-root', vault, '--drafts-root', drafts];
  const cli = async (argv: string[], opts: { tty?: boolean; answer?: string | null; env?: Record<string, string>; whileAsking?: () => unknown; appleNotes?: AppleNotesFetcher } = {}) => {
    let out = '', err = '', asked = 0;
    const io: CliIo = {
      stdout: { write: (c: string) => { out += c; } }, stderr: { write: (c: string) => { err += c; } }, env: opts.env ?? {}, isTTY: opts.tty ?? false,
      // whileAsking: what another process does while the person reads the prompt.
      readLine: async () => { asked++; await opts.whileAsking?.(); return opts.answer ?? null; },
      appleNotes: opts.appleNotes,
    };
    const code = await runCli(argv, io);
    return { code, out, err, asked, json: () => JSON.parse(out) };
  };
  return { tmp, vault, stateDir, ledger, drafts, store, add, common, cli };
}
type Ws = Awaited<ReturnType<typeof ws>>;

const ESSAY = '# Essay\n\nThe river was surprisingly quiet that night.\n\nIt was quiet again, and again quiet.\n';
async function withEssay(t: Parameters<typeof ws>[0]) {
  const w = await ws(t);
  const docId = await w.add('essay.md', ESSAY);
  const read = await w.cli(['docs', 'read', docId, '--json', ...w.common]);
  return { ...w, docId, hash: read.json().base_hash as string };
}
const propose = (w: Ws & { docId: string; hash: string }, before: string, after: string, extra: string[] = []) =>
  w.cli(['patch', 'propose', w.docId, '--base-hash', w.hash, '--before', before, '--after', after, '--rationale', 'shorter', '--agent', 'copy-review', '--category', 'auto', '--json', ...extra, ...w.common]);
const proposalStatus = (store: Store, id: string) => (store.db.prepare('SELECT status FROM state.proposals WHERE proposal_id = ?').get(id) as { status: string }).status;

test('docs list / docs read: the MCP output shapes on stdout, usage errors exit 2, a missing workspace 7, an unknown document 3', async t => {
  const w = await ws(t);
  const a = await w.add('river.md', '# River\n\nWater.\n');
  const list = await w.cli(['docs', 'list', '--json', ...w.common]);
  assert.equal(list.code, 0);
  assert.deepEqual(Object.keys(list.json()), ['items', 'next_cursor', 'total_estimate']);
  assert.deepEqual(list.json().items.map((i: { doc_id: string }) => i.doc_id), [a]);
  assert.equal(list.err, '');
  // The same store found by --workspace-key, and by the environment.
  const byKey = await w.cli(['docs', 'list', '--json', '--store-dir', w.stateDir, '--workspace-key', workspaceKeyFor(w.vault)]);
  const byEnv = await w.cli(['docs', 'list', '--json'], { env: { BRAGI_STORE_DIR: w.stateDir, BRAGI_WORKSPACE_ROOT: w.vault } });
  assert.deepEqual([byKey.code, byEnv.code, byEnv.json().total_estimate], [0, 0, 1]);

  const read = await w.cli(['docs', 'read', 'river', '--json', ...w.common]);
  assert.deepEqual([read.code, read.json().doc_id, read.json().base_hash, read.json().view], [0, a, sha256Hex('# River\n\nWater.\n'), 'author_draft']);
  assert.equal((await w.cli(['docs', 'read', a, '--view', 'original', ...w.common])).out, '# River\n\nWater.\n');
  assert.match((await w.cli(['docs', 'read', a, '--ast', ...w.common])).out, /paragraph\tWater\./);

  for (const bad of [['--limit', 'many'], ['--stage', 'nope'], ['--order', 'random'], ['--bogus']]) {
    const r = await w.cli(['docs', 'list', '--json', ...bad, ...w.common]);
    assert.deepEqual([r.code, r.json().error.code], [2, 'USAGE'], bad.join(' '));
  }
  assert.equal((await w.cli(['docs', 'read', '--json', ...w.common])).code, 2, 'the document is required');
  assert.equal((await w.cli(['docs', 'frobnicate', ...w.common])).code, 2);

  const none = await w.cli(['docs', 'list', '--json']);
  assert.deepEqual([none.code, none.json().error.code], [7, 'WORKSPACE_MISSING']);
  const unset = await w.cli(['docs', 'list', '--json', '--store-dir', path.join(w.tmp, 'elsewhere'), '--workspace-root', w.vault]);
  assert.deepEqual([unset.code, unset.json().error.code], [7, 'WORKSPACE_MISSING'], 'a folder Bragi never set up is not created');

  const unknown = await w.cli(['docs', 'read', 'doc_01NOPE', '--json', ...w.common]);
  assert.deepEqual([unknown.code, unknown.json().error.code, unknown.json().error.retryable], [3, 'UNKNOWN_DOC', false]);
  assert.match(unknown.err, /^bragi: No document doc_01NOPE/);
  const section = await w.cli(['docs', 'read', a, '--section', 's-0000000000000000', '--json', ...w.common]);
  assert.deepEqual([section.code, section.json().error.code], [3, 'NOT_FOUND']);
});

test('patch propose: queued (0), a retry is created: false (0), stale/ambiguous/conflicting keys 4, rejected by checks 5', async t => {
  const w = await withEssay(t);
  const first = await propose(w, 'surprisingly quiet', 'quiet');
  assert.equal(first.code, 0, first.err);
  assert.deepEqual([first.json().status, first.json().created, Object.keys(first.json())], ['pending', true, ['proposal_id', 'status', 'created', 'anchor', 'superseded']]);
  assert.match(first.json().proposal_id, /^pt_[0-9A-HJKMNP-TV-Z]{26}$/);
  const again = await propose(w, 'surprisingly quiet', 'quiet');
  assert.deepEqual([again.code, again.json().proposal_id, again.json().created], [0, first.json().proposal_id, false]);

  const cases: Array<[string, Promise<Awaited<ReturnType<typeof propose>>>, number, string]> = [
    ['stale', w.cli(['patch', 'propose', w.docId, '--base-hash', 'a'.repeat(64), '--before', 'river', '--after', 'stream', '--rationale', 'r', '--agent', 'a', '--category', 'auto', '--json', ...w.common]), 4, 'STALE_BASE_HASH'],
    ['not unique', propose(w, 'quiet', 'calm'), 4, 'QUOTE_NOT_UNIQUE'],
    ['key reused', propose(w, 'The river', 'A river', ['--key', 'k-0000001']).then(() => propose(w, 'The river', 'One river', ['--key', 'k-0000001'])), 4, 'IDEMPOTENCY_CONFLICT'],
    ['missing quote', propose(w, 'no such words', 'x'), 5, 'QUOTE_NOT_FOUND'],
    ['heading markup', propose(w, 'that night', '## that night'), 5, 'SCHEMA_INVALID'],
  ];
  for (const [label, pending, exit, code] of cases) {
    const r = await pending;
    assert.deepEqual([r.code, r.json().error.code], [exit, code], label);
  }
  const stale = await cases[0][1];
  assert.equal(stale.json().error.current_hash, w.hash);
  const missing = await w.cli(['patch', 'propose', w.docId, '--base-hash', w.hash, '--before', 'x', '--after', 'y', '--rationale', 'r', '--category', 'auto', '--json', ...w.common]);
  assert.deepEqual([missing.code, missing.json().error.code], [2, 'USAGE'], '--agent is required');
  assert.equal((await w.cli(['patch', 'propose', w.docId, '--base-hash', 'short', '--before', 'x', '--after', 'y', '--rationale', 'r', '--agent', 'a', '--category', 'auto', ...w.common])).code, 2);
});

test('patch list: every text proposal, by document and status; an unknown document is 3', async t => {
  const w = await withEssay(t);
  const id = (await propose(w, 'surprisingly quiet', 'quiet')).json().proposal_id;
  const all = await w.cli(['patch', 'list', '--json', ...w.common]);
  assert.deepEqual(all.json().proposals.map((p: { proposal_id: string; status: string }) => [p.proposal_id, p.status]), [[id, 'pending']]);
  assert.equal((await w.cli(['patch', 'list', w.docId, '--status', 'accepted', '--json', ...w.common])).json().proposals.length, 0);
  assert.equal((await w.cli(['patch', 'list', '--status', 'maybe', ...w.common])).code, 2);
  assert.equal((await w.cli(['patch', 'list', 'doc_01NOPE', '--json', ...w.common])).code, 3);
});

test('patch apply: without a terminal it exits 6 and changes nothing; at a terminal it shows the change and applies only on "y"', async t => {
  const w = await withEssay(t);
  const id = (await propose(w, 'surprisingly quiet', 'quiet')).json().proposal_id;
  const file = path.join(w.vault, 'essay.md');

  const piped = await w.cli(['patch', 'apply', id, '--json', ...w.common], { tty: false, answer: 'y' });
  assert.deepEqual([piped.code, piped.json().error.code, piped.asked], [6, 'READ_ONLY_SOURCE', 0]);
  assert.deepEqual([await readFile(file, 'utf8'), proposalStatus(w.store, id)], [ESSAY, 'pending']);

  for (const answer of ['n', '', null]) {
    const no = await w.cli(['patch', 'apply', id, ...w.common], { tty: true, answer });
    assert.deepEqual([no.code, no.asked], [1, 1]);
    assert.match(no.err, /- surprisingly quiet\n\+ quiet\nApply this change\? \[y\/N\] Not applied/);
  }
  assert.deepEqual([await readFile(file, 'utf8'), proposalStatus(w.store, id)], [ESSAY, 'pending']);

  const yes = await w.cli(['patch', 'apply', id, '--json', ...w.common], { tty: true, answer: 'y' });
  assert.equal(yes.code, 0, yes.err);
  const applied = ESSAY.replace('surprisingly quiet', 'quiet');
  assert.deepEqual(yes.json(), { proposal_id: id, status: 'accepted', applied: true, applied_hash: sha256Hex(applied) });
  assert.deepEqual([await readFile(file, 'utf8'), proposalStatus(w.store, id)], [applied, 'accepted']);
  const edit = w.store.db.prepare('SELECT kind, proposal_id, before_hash, after_hash FROM state.user_edit_events').get() as Record<string, string>;
  assert.deepEqual({ ...edit }, { kind: 'accept_patch', proposal_id: id, before_hash: w.hash, after_hash: sha256Hex(applied) });

  const twice = await w.cli(['patch', 'apply', id, '--json', ...w.common], { tty: true, answer: 'y' });
  assert.deepEqual([twice.code, twice.json().error.code], [4, 'STALE_BASE_HASH']);
  assert.equal((await w.cli(['patch', 'apply', 'pt_01NOPE', '--json', ...w.common], { tty: true })).code, 3);
});

test('patch apply: a document changed since the proposal, or one the editor holds unfinished edits for, is refused with 4', async t => {
  const w = await withEssay(t);
  const id = (await propose(w, 'surprisingly quiet', 'quiet')).json().proposal_id;
  await writeFile(path.join(w.vault, 'essay.md'), `${ESSAY}\nAdded outside.\n`);
  const moved = await w.cli(['patch', 'apply', id, '--json', ...w.common], { tty: true, answer: 'y' });
  assert.deepEqual([moved.code, moved.json().error.code, moved.asked], [4, 'STALE_BASE_HASH', 0]);

  const docId = await w.add('held.md', ESSAY, { run: 'held-run' });
  const draft = path.join(w.drafts, 'held-run', '05_final', 'editor', 'text');
  await mkdir(draft, { recursive: true });
  await writeFile(path.join(draft, 'nat-final.md'), ESSAY.replace('night', 'evening'));
  const hash = (await w.cli(['docs', 'read', docId, '--json', ...w.common])).json().base_hash;
  const held = await w.cli(['patch', 'propose', docId, '--base-hash', hash, '--before', 'surprisingly quiet', '--after', 'quiet', '--rationale', 'r', '--agent', 'a', '--category', 'auto', '--json', ...w.common]);
  assert.equal(held.code, 0, held.err);
  const r = await w.cli(['patch', 'apply', held.json().proposal_id, '--json', ...w.common], { tty: true, answer: 'y' });
  assert.deepEqual([r.code, r.json().error.code, r.asked], [4, 'STALE_BASE_HASH', 0]);
  assert.match(r.json().error.message, /unfinished edits/);
  assert.equal(await readFile(path.join(w.vault, 'held.md'), 'utf8'), ESSAY);
});

test('decision propose / list: proposeDecisionV2 writes one P-*.md (a retry is created: false), list reads the ledger and proposals', async t => {
  const w = await ws(t);
  const ledger = ['--ledger', w.ledger];
  const args = ['decision', 'propose', '--slug', 'no-feelings', '--by', 'copy-review', '--kind', 'fact', '--scope', 'global', '--source', 'report#Q01', '--body', '確認表にない心情は書かない。', '--json', ...ledger, ...w.common];
  const first = await w.cli(args);
  assert.equal(first.code, 0, first.err);
  assert.deepEqual(Object.keys(first.json()), ['proposal_id', 'created', 'status', 'scope', 'file']);
  assert.deepEqual([first.json().created, first.json().status, first.json().scope], [true, 'pending', 'global']);
  assert.deepEqual([(await w.cli(args)).code, (await w.cli(args)).json().created], [0, false]);

  const draftScoped = await w.cli(['decision', 'propose', '--slug', 'per-article', '--by', 'a', '--kind', 'fact', '--scope', 'draft', '--draft', 'deciding-sample', '--source', 's', '--body', 'b', '--json', ...ledger, ...w.common]);
  assert.equal(draftScoped.code, 0, draftScoped.err);
  const unknownDraft = await w.cli(['decision', 'propose', '--slug', 'x', '--by', 'a', '--kind', 'fact', '--scope', 'draft', '--draft', 'no-such-article', '--source', 's', '--body', 'b', '--json', ...ledger, ...w.common]);
  assert.deepEqual([unknownDraft.code, unknownDraft.json().error.code], [3, 'UNKNOWN_DOC']);
  const unknownDoc = await w.cli(['decision', 'propose', '--slug', 'x', '--by', 'a', '--kind', 'fact', '--scope', 'draft', '--doc-id', 'doc_01NOPE', '--source', 's', '--body', 'b', '--json', ...ledger, ...w.common]);
  assert.deepEqual([unknownDoc.code, unknownDoc.json().error.code], [3, 'UNKNOWN_DOC']);
  assert.equal((await w.cli(['decision', 'propose', '--slug', 'x', '--by', 'a', '--kind', 'vibes', '--scope', 'global', '--source', 's', '--body', 'b', ...ledger, ...w.common])).code, 2);

  const pending = await w.cli(['decision', 'list', '--status', 'pending', '--json', ...ledger]);
  assert.deepEqual(pending.json().decisions.map((d: { id: string }) => d.id).sort(), [first.json().proposal_id, draftScoped.json().proposal_id].sort());
  const active = await w.cli(['decision', 'list', '--status', 'active', '--scope', 'global', '--json', ...ledger]);
  assert.deepEqual(active.json().decisions.map((d: { id: string; kind_of_file: string }) => [d.id, d.kind_of_file]), [['D-2026-11-16-one', 'decision']]);
  assert.equal((await w.cli(['decision', 'list', '--scope', 'planet', ...ledger])).code, 2);
  const unconfigured = await w.cli(['decision', 'list', '--json']);
  assert.deepEqual([unconfigured.code, unconfigured.json().error.code], [1, 'CONFIG_MISSING'], 'no ledger is the existing exit 1');

  // 3-layer CLI flags: propose audience (inferred ok, observed without source refused), list --layer filters cleanly.
  const audBad = await w.cli(['decision', 'propose', '--slug', 'aud-bad', '--by', 'a', '--kind', 'structure', '--layer', 'audience', '--evidence-status', 'observed', '--scope', 'global', '--source', 'drafts/x#E00', '--body', '推測。', '--json', ...ledger, ...w.common]);
  assert.deepEqual([audBad.code, audBad.json().error.code], [5, 'SCHEMA_INVALID']);
  const audOk = await w.cli(['decision', 'propose', '--slug', 'aud-ok', '--by', 'a', '--kind', 'structure', '--layer', 'audience', '--evidence-status', 'inferred', '--scope', 'global', '--source', 'drafts/x#E00', '--body', '初学者は専門用語に詰まる想定。', '--json', ...ledger, ...w.common]);
  assert.equal(audOk.code, 0, audOk.err);
  const onlyAud = await w.cli(['decision', 'list', '--layer', 'audience', '--json', ...ledger]);
  assert.equal(onlyAud.code, 0, onlyAud.err);
  assert.deepEqual(onlyAud.json().decisions.map((d: { id: string; layer: string; evidence_status?: string }) => [d.id, d.layer, d.evidence_status]), [[audOk.json().proposal_id, 'audience', 'inferred']]);
});

test('review record: the MCP input as a file; all queued is 0, some patches rejected is 10, a bad file 2 or 5', async t => {
  const w = await withEssay(t);
  const file = path.join(w.tmp, 'review.json');
  const review = (findings: unknown[], key: string) => ({
    doc_id: w.docId, base_hash: w.hash, status: 'ok', author_agent: 'copy-review', summary: 'two notes', findings, questions: [], idempotency_key: key,
  });
  const ok = { id: 'E01', category: 'auto', message: 'shorter', patch: { expected_before: 'surprisingly quiet', replacement: 'quiet' } };
  const bad = { id: 'E02', category: 'auto', message: 'gone', patch: { expected_before: 'not in the text', replacement: 'x' } };

  await writeFile(file, JSON.stringify(review([ok, bad], 'review-key-1')));
  const partial = await w.cli(['review', 'record', '--file', file, '--json', ...w.common]);
  assert.equal(partial.code, 10, partial.err);
  assert.deepEqual(partial.json().proposals.map((p: { finding_id: string; result: string; error_code?: string }) => [p.finding_id, p.result, p.error_code]),
    [['E01', 'queued', undefined], ['E02', 'rejected', 'QUOTE_NOT_FOUND']]);
  assert.match(partial.err, /1 of 2 patches were rejected: E02 QUOTE_NOT_FOUND/);
  assert.equal((await w.cli(['review', 'record', '--file', file, '--json', ...w.common])).json().created, false, 'a retry returns the earlier answer');

  await writeFile(file, JSON.stringify(review([{ id: 'E03', category: 'decision', message: 'ask the author' }], 'review-key-2')));
  const clean = await w.cli(['review', 'record', '--file', file, '--json', ...w.common]);
  assert.deepEqual([clean.code, Object.keys(clean.json())], [0, ['review_result_id', 'created', 'proposals']]);

  await writeFile(file, '{ not json');
  assert.deepEqual([(await w.cli(['review', 'record', '--file', file, '--json', ...w.common])).code], [5]);
  await writeFile(file, JSON.stringify({ ...review([], 'review-key-3'), base_hash: 'nope' }));
  assert.equal((await w.cli(['review', 'record', '--file', file, '--json', ...w.common])).json().error.code, 'SCHEMA_INVALID');
  assert.equal((await w.cli(['review', 'record', '--file', path.join(w.tmp, 'missing.json'), ...w.common])).code, 2);
  assert.equal((await w.cli(['review', 'record', ...w.common])).code, 2);
});

test('webhook test / replay: one test event with data.test for the named endpoint only; replay revives dead events', async t => {
  const w = await ws(t);
  const hook = upsertWebhookEndpoint(w.store, { name: 'orca', url_secret_ref: 'keychain:orca-url', event_types: ['review.requested', 'doc.finalized'] });
  upsertWebhookEndpoint(w.store, { name: 'other', url_secret_ref: 'keychain:other-url', event_types: ['review.requested'] });
  const sent = await w.cli(['webhook', 'test', 'orca', '--json', ...w.common]);
  assert.equal(sent.code, 0, sent.err);
  assert.deepEqual([sent.json().endpoint_id, sent.json().event, sent.json().enqueued.length], [hook.endpoint_id, 'review.requested', 1]);
  const rows = w.store.db.prepare('SELECT event_id, endpoint_id, payload_json FROM state.webhook_outbox').all() as Array<{ event_id: string; endpoint_id: string; payload_json: string }>;
  assert.deepEqual(rows.map(r => r.endpoint_id), [hook.endpoint_id]);
  const payload = JSON.parse(rows[0].payload_json);
  assert.deepEqual([payload.data, payload.actor, payload.workspace.name], [{ test: true }, 'bragi', 'Bragi']);
  assert.doesNotMatch(rows[0].payload_json, new RegExp(w.tmp.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&')), 'no path in the payload');

  assert.equal((await w.cli(['webhook', 'test', 'orca', '--event', 'doc.finalized', '--json', ...w.common])).code, 0);
  assert.deepEqual([(await w.cli(['webhook', 'test', 'other', '--event', 'doc.finalized', '--json', ...w.common])).code], [5]);
  assert.equal((await w.cli(['webhook', 'test', 'nobody', '--json', ...w.common])).code, 3);
  assert.equal((await w.cli(['webhook', 'test', 'orca', '--event', 'party', ...w.common])).code, 2);

  assert.deepEqual((await w.cli(['webhook', 'replay', '--dead', '--json', ...w.common])).json(), { replayed: 0 });
  assert.equal((await w.cli(['webhook', 'replay', rows[0].event_id, '--json', ...w.common])).code, 3, 'a pending event is not dead');
  w.store.db.prepare(`UPDATE state.webhook_outbox SET status = 'dead' WHERE event_id = ?`).run(rows[0].event_id);
  const replay = await w.cli(['webhook', 'replay', rows[0].event_id, '--json', ...w.common]);
  assert.deepEqual([replay.code, replay.json()], [0, { replayed: 1 }]);
  assert.equal((await w.cli(['webhook', 'replay', ...w.common])).code, 2);
  assert.equal((await w.cli(['webhook', 'replay', rows[0].event_id, '--dead', ...w.common])).code, 2);
});

test('index check / rebuild: check reports both files ok; rebuild empties the index and leaves state alone', async t => {
  const w = await ws(t);
  await w.add('a.md', '# A\n');
  const check = await w.cli(['index', 'check', '--json', ...w.common]);
  assert.deepEqual([check.code, check.json().ok, check.json().quick_check, check.json().documents], [0, true, { index: 'ok', state: 'ok' }, 1]);
  upsertWebhookEndpoint(w.store, { name: 'kept', url_secret_ref: 'ref', event_types: ['review.requested'] });
  w.store.close();
  const rebuilt = await w.cli(['index', 'rebuild', '--json', ...w.common]);
  assert.deepEqual([rebuilt.code, rebuilt.json().rebuilt], [0, true]);
  assert.equal((await w.cli(['docs', 'list', '--json', ...w.common])).json().total_estimate, 0);
  assert.equal((await w.cli(['index', 'check', '--json', ...w.common])).json().documents, 0);
  const s = openStore({ stateDir: w.stateDir, workspaceKey: workspaceKeyFor(w.vault) });
  t.after(() => s.close());
  assert.equal((s.db.prepare('SELECT count(*) AS n FROM state.webhook_endpoints').get() as { n: number }).n, 1);
  assert.equal((await w.cli(['index', 'frob', ...w.common])).code, 2);
});

test('mcp token show / rotate: a 0600 token file made once with link(), replaced whole by rotate', async t => {
  const w = await ws(t);
  const tokenPath = path.join(w.tmp, 'mcp', 'token');
  const shown = await w.cli(['mcp', 'token', 'show', '--token-path', tokenPath, '--json']);
  assert.equal(shown.code, 0, shown.err);
  assert.match(shown.json().token, /^[A-Za-z0-9_-]{43}$/);
  assert.deepEqual([shown.json().created, shown.json().token_path], [true, tokenPath]);
  if (process.platform !== 'win32') assert.equal((await stat(tokenPath)).mode & 0o777, 0o600);
  const again = await w.cli(['mcp', 'token', 'show', '--token-path', tokenPath, '--json']);
  assert.deepEqual([again.json().token, again.json().created], [shown.json().token, false]);
  const rotated = await w.cli(['mcp', 'token', 'rotate', '--json'], { env: { BRAGI_MCP_TOKEN_PATH: tokenPath } });
  assert.notEqual(rotated.json().token, shown.json().token);
  assert.equal((await readFile(tokenPath, 'utf8')).trim(), rotated.json().token);
  assert.equal((await w.cli(['mcp', 'token', 'show', '--token-path', tokenPath])).out, `${rotated.json().token}\n`);
  await writeFile(tokenPath, 'not a token\n');
  assert.equal((await w.cli(['mcp', 'token', 'show', '--token-path', tokenPath])).code, 5);
  assert.equal((await w.cli(['mcp', 'token', 'print', '--token-path', tokenPath])).code, 2);
  assert.equal((await w.cli(['mcp', 'serve'])).code, 2);
});

test('exit codes: each error code maps as the design table says; GitHub errors keep their own code', () => {
  const exit = (code: string) => cliError(new SourceError(code as SourceError['code'], 'x')).exit;
  assert.deepEqual(
    ['NOT_FOUND', 'STALE_BASE_HASH', 'EXISTS', 'PUSH_REJECTED', 'DIALECT_VIOLATION', 'ENCODING_CHANGED', 'AUTH_REQUIRED', 'READ_ONLY_SOURCE', 'NETWORK_OFFLINE', 'SIGNING_FAILED', 'IO_ERROR'].map(exit),
    [3, 4, 4, 4, 5, 5, 6, 6, 7, 1, 1]);
  assert.deepEqual(cliError(new SourceError('NETWORK_OFFLINE', 'offline')).body, { error: { code: 'NETWORK_OFFLINE', message: 'offline', retryable: true } });
  assert.deepEqual([EXIT_CODES.WORKSPACE_MISSING, EXIT_CODES.QUOTE_NOT_UNIQUE, EXIT_CODES.RANGE_MISMATCH, EXIT_CODES.PROTECTED_NODE], [7, 4, 5, 5]);
});

test('bragi as a process: stdout is exactly one JSON value, messages go to stderr, and the old commands still answer as before', async t => {
  const w = await ws(t);
  await w.add('a.md', '# A\n');
  const run = promisify(execFile);
  const env = { ...process.env, BRAGI_CONFIG: '', BRAGI_VAULT: '', BRAGI_STORE_DIR: '', BRAGI_WORKSPACE_KEY: '', BRAGI_WORKSPACE_ROOT: '' };
  const ok = await run(process.execPath, ['src/bragi.ts', 'docs', 'list', '--json', ...w.common], { env });
  assert.equal(JSON.parse(ok.stdout).total_estimate, 1);
  assert.equal(ok.stderr, '');
  await assert.rejects(run(process.execPath, ['src/bragi.ts', 'docs', 'list', '--json'], { env }), (e: { code: number; stdout: string; stderr: string }) =>
    e.code === 7 && JSON.parse(e.stdout).error.code === 'WORKSPACE_MISSING' && /^bragi: No writing folder/.test(e.stderr));
  // patch apply from a pipe never reaches a prompt.
  await assert.rejects(run(process.execPath, ['src/bragi.ts', 'patch', 'apply', 'pt_01X', '--json', ...w.common], { env }), (e: { code: number; stdout: string }) =>
    e.code === 6 && JSON.parse(e.stdout).error.code === 'READ_ONLY_SOURCE');
  await assert.rejects(run(process.execPath, ['src/bragi.ts', 'nope'], { env }), (e: { code: number; stderr: string }) =>
    e.code === 2 && e.stderr.startsWith('usage: bragi context <draft> | bragi list |'));
  const legacy = await run(process.execPath, ['src/bragi.ts', 'list', '--drafts-root', w.drafts], { env });
  assert.match(legacy.stdout, /deciding-sample/);
  const ver = await run(process.execPath, ['src/bragi.ts', '--version'], { env });
  assert.match(ver.stdout, /^bragi \d+\.\d+\.\d+/);
  const shortVer = await run(process.execPath, ['src/bragi.ts', '-v'], { env });
  assert.equal(shortVer.stdout, ver.stdout);
  const help = await run(process.execPath, ['src/bragi.ts', '--help'], { env });
  assert.match(help.stdout, /bragi doctor/);
  assert.match(help.stdout, /bragi submit/);
  // No-args usage prints full help summary including modern commands (submit, connect, doctor).
  await assert.rejects(run(process.execPath, ['src/bragi.ts'], { env }), (e: { code: number; stderr: string }) => {
    assert.equal(e.code, 2);
    assert.match(e.stderr, /bragi submit/);
    assert.match(e.stderr, /bragi connect/);
    assert.match(e.stderr, /bragi doctor/);
    assert.match(e.stderr, /bragi --help/);
    return true;
  });
  // bragi list handles a missing drafts directory cleanly without raw ENOENT/realpath noise.
  const missingDrafts = path.join(w.tmp, 'not-created-yet', 'drafts');
  const missingList = await run(process.execPath, ['src/bragi.ts', 'list', '--drafts-root', missingDrafts], { env });
  assert.equal(missingList.stdout, '');
  assert.match(missingList.stderr, /drafts directory does not exist yet/);
  assert.match(missingList.stderr, /bragi submit/);
  assert.doesNotMatch(missingList.stderr, /ENOENT|realpath/);
  const missingListJson = await run(process.execPath, ['src/bragi.ts', 'list', '--drafts-root', missingDrafts, '--json'], { env });
  assert.equal(missingListJson.stdout, '[]\n');
  assert.equal(missingListJson.stderr, '');
  // bragi list on an existing empty drafts directory gives a stderr hint while keeping --json strictly [].
  const emptyDrafts = path.join(w.tmp, 'empty-drafts');
  await mkdir(emptyDrafts, { recursive: true });
  const emptyList = await run(process.execPath, ['src/bragi.ts', 'list', '--drafts-root', emptyDrafts], { env });
  assert.equal(emptyList.stdout, '');
  assert.match(emptyList.stderr, /bragi submit/);
  const emptyListJson = await run(process.execPath, ['src/bragi.ts', 'list', '--drafts-root', emptyDrafts, '--json'], { env });
  assert.equal(emptyListJson.stdout, '[]\n');
  assert.equal(emptyListJson.stderr, '');
});

test('patch apply: what changes while the person reads the prompt is checked again after "y"; nothing is written and the proposal keeps its state', async t => {
  const w = await withEssay(t);
  const file = path.join(w.vault, 'essay.md');
  const id = (await propose(w, 'surprisingly quiet', 'quiet')).json().proposal_id;
  const rejectMeanwhile = () => w.store.db.prepare(`UPDATE state.proposals SET status = 'rejected', resolved_by = 'author', resolved_at = ? WHERE proposal_id = ?`).run(NOW, id);
  const rejected = await w.cli(['patch', 'apply', id, '--json', ...w.common], { tty: true, answer: 'y', whileAsking: rejectMeanwhile });
  assert.deepEqual([rejected.code, rejected.json().error.code, rejected.asked], [4, 'STALE_BASE_HASH', 1]);
  assert.deepEqual([await readFile(file, 'utf8'), proposalStatus(w.store, id)], [ESSAY, 'rejected']);

  const docId = await w.add('later.md', ESSAY, { run: 'later-run' });
  const hash = (await w.cli(['docs', 'read', docId, '--json', ...w.common])).json().base_hash;
  const p = await w.cli(['patch', 'propose', docId, '--base-hash', hash, '--before', 'surprisingly quiet', '--after', 'quiet', '--rationale', 'r', '--agent', 'a', '--category', 'auto', '--json', ...w.common]);
  const editorOpens = async () => {
    const dir = path.join(w.drafts, 'later-run', '05_final', 'editor', 'text');
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, 'nat-final.md'), ESSAY.replace('night', 'evening'));
  };
  const held = await w.cli(['patch', 'apply', p.json().proposal_id, '--json', ...w.common], { tty: true, answer: 'y', whileAsking: editorOpens });
  assert.deepEqual([held.code, held.json().error.code, held.asked], [4, 'STALE_BASE_HASH', 1]);
  assert.deepEqual([await readFile(path.join(w.vault, 'later.md'), 'utf8'), proposalStatus(w.store, p.json().proposal_id)], [ESSAY, 'pending']);
});

test('small refusals: --section "" is a missing section, an empty BRAGI_* variable is unset, and a command option before the command words is read as one', async t => {
  const w = await ws(t);
  const a = await w.add('river.md', '# River\n\nWater.\n');
  const empty = await w.cli(['docs', 'read', a, '--section', '', ...w.common]);
  assert.deepEqual([empty.code, empty.out], [3, ''], 'never the raw text');

  const cwd = process.cwd();
  process.chdir(w.stateDir);
  try {
    // An empty BRAGI_STORE_DIR used to resolve to the current folder, which here holds this workspace's store.
    const r = await w.cli(['docs', 'list', '--json'], { env: { BRAGI_STORE_DIR: '', BRAGI_WORKSPACE_KEY: '', BRAGI_WORKSPACE_ROOT: w.vault } });
    assert.deepEqual([r.code, r.json().error?.code], [7, 'WORKSPACE_MISSING']);
  } finally { process.chdir(cwd); }
  assert.equal(path.basename(mcpTokenPath(undefined, { BRAGI_MCP_TOKEN_PATH: '' })), 'token');
  assert.notEqual(mcpTokenPath(undefined, { BRAGI_MCP_TOKEN_PATH: '' }), path.resolve(''));

  assert.deepEqual(commandWords(['--query', 'River', '--limit', '5', 'docs', 'list']), ['docs', 'list']);
  assert.deepEqual(commandWords(['--base-hash', 'h', 'patch', 'propose', 'doc_1']), ['patch', 'propose']);
  const before = await w.cli(['--query', 'River', 'docs', 'list', '--json', ...w.common]);
  assert.deepEqual([before.code, before.json().total_estimate], [0, 1]);
});

test('PR #131 follow-ups: an empty XDG_STATE_HOME / APPDATA / --proposals is unset, a bad questions entry is 5, patch apply shows control characters escaped', async t => {
  const w = await withEssay(t);
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  for (const os of ['linux', 'win32']) {
    Object.defineProperty(process, 'platform', { ...platform, value: os });
    try {
      const file = mcpTokenPath(undefined, { XDG_STATE_HOME: '', APPDATA: '' });
      assert.ok(!file.startsWith(path.resolve('bragi')) && !file.startsWith(path.resolve('Bragi')), `${os}: ${file} is not under the current folder`);
    } finally { Object.defineProperty(process, 'platform', platform); }
  }

  const ledger = ['--ledger', w.ledger];
  const made = await w.cli(['decision', 'propose', '--slug', 'kept', '--by', 'a', '--kind', 'fact', '--scope', 'global', '--source', 's', '--body', 'b', '--json', ...ledger, ...w.common]);
  assert.equal(made.code, 0, made.err);
  const listed = await w.cli(['decision', 'list', '--status', 'pending', '--proposals', '', '--json', ...ledger]);
  assert.deepEqual(listed.json().decisions.map((d: { id: string }) => d.id), [made.json().proposal_id], 'an empty --proposals reads the default folder');

  const file = path.join(w.tmp, 'questions.json');
  const review = { doc_id: w.docId, base_hash: w.hash, status: 'needs_input', author_agent: 'copy-review', summary: 's', findings: [], idempotency_key: 'k' };
  for (const [questions, findings] of [[[null], []], [[{ id: 'Q1' }], []], [[{ id: 1, question: 'q' }], []], [[], [7]], [[], ['E01']], [[], [null]]] as const) {
    await writeFile(file, JSON.stringify({ ...review, questions, findings, idempotency_key: `k-${JSON.stringify([questions, findings])}` }));
    const r = await w.cli(['review', 'record', '--file', file, '--json', ...w.common]);
    assert.deepEqual([r.code, r.json().error?.code], [5, 'SCHEMA_INVALID'], JSON.stringify([questions, findings]));
  }

  const id = (await propose(w, 'surprisingly quiet', 'quiet\x1b[2K\x1b]0;owned\x07\x01 now\tok')).json().proposal_id;
  const shown = await w.cli(['patch', 'apply', id, ...w.common], { tty: true, answer: 'n' });
  assert.equal(shown.code, 1, shown.err);
  assert.doesNotMatch(shown.err, /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/, 'no raw control characters reach the terminal');
  assert.match(shown.err, /\+ quiet\\x1b\[2K\\x1b\]0;owned\\x07\\x01 now\tok\n/);
});

test('import apple-notes: --dry-run writes nothing, a real run creates the .md, a rerun is unchanged, a Notes change is a proposal; refusals keep their exit codes', async t => {
  const w = await ws(t);
  const note: AppleNoteRaw = { id: 'x-coredata://N/ICNote/p9', name: '買い物', folder: 'Notes', modifiedAt: '2026-12-01T00:00:00.000Z', htmlBody: '<div>牛乳を買う。</div>', attachments: [] };
  const notes = new Map([[note.id, note]]);
  const fetcher: AppleNotesFetcher = {
    async listNotes(f = {}) { return [...notes.values()].filter(n => !f.noteId || n.id === f.noteId).map(({ id, name, folder, modifiedAt }) => ({ id, name, folder, modifiedAt })); },
    async readNote(id) { const n = notes.get(id); if (!n) throw new StoreSourceError('NOT_FOUND', 'gone'); return { ...n }; },
  };
  const run = (extra: string[] = [], f = fetcher) => w.cli(['import', 'apple-notes', '--into', 'Inbox', '--json', ...extra, ...w.common], { appleNotes: f });
  const file = path.join(w.vault, 'Inbox', '買い物.md');
  const count = () => (w.store.db.prepare('SELECT count(*) AS n FROM state.import_records').get() as { n: number }).n;

  const dry = await run(['--dry-run']);
  assert.equal(dry.code, 0, dry.err);
  assert.deepEqual([dry.json().dry_run, dry.json().imported, dry.json().items[0].relative_path], [true, 1, 'Inbox/買い物.md']);
  assert.deepEqual(Object.keys(dry.json()), ['dry_run', 'imported', 'update_proposed', 'skipped_duplicate', 'target_deleted', 'failed', 'items']);
  await assert.rejects(stat(path.join(w.vault, 'Inbox')));
  assert.equal(count(), 0);

  const real = await run();
  assert.deepEqual([real.code, real.json().imported, real.json().items[0].status], [0, 1, 'imported'], real.err);
  assert.equal(await readFile(file, 'utf8'), '---\ntitle: "買い物"\n---\n\n# 買い物\n\n牛乳を買う。\n');
  const docs = await w.cli(['docs', 'list', '--json', ...w.common]);
  assert.deepEqual(docs.json().items.map((i: { relative_path: string }) => i.relative_path), ['Inbox/買い物.md'], 'the new document is listed at once');

  const again = await w.cli(['import', 'apple-notes', '--into', 'Inbox', ...w.common], { appleNotes: fetcher });
  assert.deepEqual([again.code, again.out], [0, `skipped_duplicate\t-\t\t買い物\n0 imported, 0 proposed, 1 unchanged, 0 deleted, 0 failed\n`]);

  notes.set(note.id, { ...note, modifiedAt: '2026-12-02T00:00:00.000Z', htmlBody: '<div>牛乳と卵を買う。</div>' });
  const changed = await run();
  assert.deepEqual([changed.code, changed.json().update_proposed, changed.json().items[0].author_edited], [0, 1, false], changed.err);
  assert.equal(await readFile(file, 'utf8'), '---\ntitle: "買い物"\n---\n\n# 買い物\n\n牛乳を買う。\n', 'never written over');
  const list = await w.cli(['patch', 'list', '--json', ...w.common]);
  assert.deepEqual(list.json().proposals.map((p: Record<string, string>) => [p.proposal_id, p.author_agent, p.expected_before, p.replacement]),
    [[changed.json().items[0].proposal_id, 'apple-notes-import', '牛乳を買う。\n', '牛乳と卵を買う。\n']]);

  notes.set('x-coredata://N/ICNote/broken', { ...note, id: 'x-coredata://N/ICNote/broken', name: '壊れた' });
  const unreadable: AppleNotesFetcher = { listNotes: fetcher.listNotes, async readNote(id) { if (id.endsWith('broken')) throw new StoreSourceError('IO_ERROR', 'osascript failed'); return fetcher.readNote(id); } };
  const partial = await run([], unreadable);
  assert.deepEqual([partial.code, partial.json().failed, partial.json().items.map((i: { status: string }) => i.status)], [10, 1, ['skipped_duplicate', 'failed']]);

  const evilId = 'x-coredata://N/ICNote/evil';
  notes.set(evilId, { ...note, id: evilId, name: 'evil\rname\x1b[2J' });
  const hostile: AppleNotesFetcher = { listNotes: fetcher.listNotes, async readNote(id) { if (id === evilId) throw new StoreSourceError('IO_ERROR', 'bad\x1b]0;x\x07\r'); return fetcher.readNote(id); } };
  const shown = await w.cli(['import', 'apple-notes', '--into', 'Inbox', ...w.common], { appleNotes: hostile });
  assert.equal(shown.code, 10);
  assert.doesNotMatch(shown.out + shown.err, /[\x00-\x08\x0b-\x1f\x7f]/, 'no raw control character (\\r included) reaches the terminal');
  assert.match(shown.err, /evil\\x0dname\\x1b\[2J: IO_ERROR bad\\x1b\]0;x\\x07\\x0d/);
  notes.delete(evilId);
  const oddId = 'x-coredata://N/ICNote/odd';
  notes.set(oddId, { ...note, id: oddId });
  const oddInto = await w.cli(['import', 'apple-notes', '--into', 'In\u009b2Jbox', '--note', oddId, ...w.common], { appleNotes: fetcher });
  assert.equal(oddInto.code, 0, oddInto.err);
  // C1 CSI, not ESC: Windows refuses control characters below 0x20 in a folder name.
  assert.doesNotMatch(oddInto.out, /\u009b/, 'the relative path is shown through visible() too');
  assert.match(oddInto.out, /^imported\tIn\\x9b2Jbox\/買い物\.md\t/);
  const tableId = 'x-coredata://N/ICNote/table';
  notes.set(tableId, { ...note, id: tableId, name: '比較：表', htmlBody: '<table><tr><td>品</td><td>値</td></tr><tr><td>茶</td><td>300</td></tr></table>' });
  const thymer = await w.cli(['import', 'apple-notes', '--into', 'Thymer', '--note', tableId, '--dialect', 'thymer', '--json', ...w.common], { appleNotes: fetcher });
  assert.deepEqual([thymer.code, thymer.json().items[0].relative_path], [0, 'Thymer/比較-表.md'], thymer.err);
  assert.equal(countPipeTables(await readFile(path.join(w.vault, 'Thymer', '比較-表.md'), 'utf8')), 0, '--dialect thymer converts and checks the write as thymer');
  // The other way round: on a thymer source an explicit --dialect plain is what the write is checked against, as it is what the note was converted for.
  const plainId = 'x-coredata://N/ICNote/plain';
  notes.set(plainId, { ...notes.get(tableId)!, id: plainId });
  w.store.db.prepare(`UPDATE sources SET dialect_profile = 'thymer'`).run();
  const plain = await w.cli(['import', 'apple-notes', '--into', 'Plain', '--note', plainId, '--dialect', 'plain', '--json', ...w.common], { appleNotes: fetcher });
  w.store.db.prepare(`UPDATE sources SET dialect_profile = 'plain'`).run();
  assert.deepEqual([plain.code, plain.json().items[0].status, plain.json().items[0].relative_path], [0, 'imported', 'Plain/比較：表.md'], plain.out);
  assert.equal(countPipeTables(await readFile(path.join(w.vault, 'Plain', '比較：表.md'), 'utf8')), 1);
  notes.delete(tableId);
  notes.delete(plainId);
  notes.delete(oddId);
  const denied: AppleNotesFetcher = { async listNotes() { throw new StoreSourceError('AUTH_REQUIRED', 'Allow Bragi in System Settings'); }, readNote: fetcher.readNote };
  assert.deepEqual([(await run([], denied)).code, (await run([], denied)).json().error.code], [6, 'AUTH_REQUIRED']);
  const notMac: AppleNotesFetcher = { async listNotes() { throw new StoreSourceError('READ_ONLY_SOURCE', 'Apple Notes import is only available on macOS'); }, readNote: fetcher.readNote };
  assert.equal((await run([], notMac)).code, 6);
  assert.equal((await w.cli(['import', 'apple-notes', '--json', ...w.common], { appleNotes: fetcher })).code, 2, '--into is required');
  assert.equal((await w.cli(['import', 'apple-notes', '--into', '../outside', '--json', ...w.common], { appleNotes: fetcher })).json().error.code, 'PATH_TRAVERSAL');
  assert.equal((await w.cli(['import', 'apple-notes', '--into', 'Inbox', '--dialect', 'word', ...w.common], { appleNotes: fetcher })).code, 2);
  assert.equal((await w.cli(['import', 'apple-notes', '--into', 'Inbox', '--source', 'src_nope', '--json', ...w.common], { appleNotes: fetcher })).code, 3);
  assert.deepEqual(commandWords(['--into', 'Inbox', 'import', 'apple-notes']), ['import', 'apple-notes']);
});
