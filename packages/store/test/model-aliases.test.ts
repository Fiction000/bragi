import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import {
  DEFAULT_MAX_BATCH_SIZE, DEFAULT_MAX_FILE_BYTES, SOURCE_ERROR_CODES, SourceError,
  generateDocId, generateUlid, listAliasesForDoc, normalizeSearchText, openStore, pathKeyFor, resolveDocIdByAlias,
  sha256Hex, sourceIdFor, upsertDocAlias, workspaceKeyFor,
} from '../src/index.ts';
import { tmpdir } from './helpers.ts';

const CROCKFORD = /^[0-9A-HJKMNP-TV-Z]{26}$/;

test('model: doc ids are doc_ + a 26-character Crockford ULID and strictly increase within one millisecond', () => {
  const ids = Array.from({ length: 5000 }, () => generateDocId());
  for (const id of ids) assert.match(id.slice(4), CROCKFORD), assert.ok(id.startsWith('doc_'));
  for (let i = 1; i < ids.length; i++) assert.ok(ids[i]! > ids[i - 1]!, `${ids[i - 1]} !< ${ids[i]}`);
  assert.equal(new Set(ids).size, ids.length);
  const t = Date.now();
  const decoded = [...ids.at(-1)!.slice(4, 14)].reduce((n, c) => n * 32 + '0123456789ABCDEFGHJKMNPQRSTVWXYZ'.indexOf(c), 0);
  assert.ok(Math.abs(decoded - t) < 5000, 'the time part is the current time in ms');
});

test('model: generateUlid takes only the known prefixes', () => {
  for (const p of ['pt_', 'rr_', 'ue_', 'we_', 'im_', 'rq_'] as const) assert.match(generateUlid(p), new RegExp(`^${p}[0-9A-HJKMNP-TV-Z]{26}$`));
  assert.throws(() => generateUlid('xx_' as never), /prefix/);
});

test('model: sourceIdFor, workspaceKeyFor and sha256Hex are stable hashes of the documented shape', () => {
  assert.equal(sha256Hex('abc'), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  assert.equal(sha256Hex(new TextEncoder().encode('abc')), sha256Hex('abc'));
  assert.equal(sourceIdFor('file:///Vault'), `src_${sha256Hex('file:///Vault').slice(0, 16)}`);
  assert.notEqual(sourceIdFor('file:///Vault'), sourceIdFor('file:///vault'));
  const key = workspaceKeyFor('/srv/writer/Vault', 'VOL-1');
  assert.equal(key, sha256Hex('/srv/writer/Vault\0VOL-1').slice(0, 32));
  assert.match(key, /^[0-9a-f]{32}$/);
  assert.equal(workspaceKeyFor('/srv/writer/Vault'), sha256Hex('/srv/writer/Vault\0').slice(0, 32));
  assert.notEqual(workspaceKeyFor('/srv/writer/Vault', 'VOL-2'), key);
});

test('model: pathKeyFor folds case and Unicode form; normalizeSearchText folds width and case', () => {
  const nfd = 'Notes/ガイド.md'.normalize('NFD');
  assert.equal(pathKeyFor(nfd), 'notes/ガイド.md');
  assert.equal(pathKeyFor('NOTES/Ä.md'), pathKeyFor('notes/ä.md'));
  assert.equal(normalizeSearchText('ＡＢＣ　ｶﾞｲﾄﾞ Draft'), 'abc ガイド draft');
});

test('contracts: the shared constants and the fifteen SourceError codes', () => {
  assert.equal(DEFAULT_MAX_BATCH_SIZE, 1000);
  assert.equal(DEFAULT_MAX_FILE_BYTES, 2 * 1024 * 1024);
  assert.equal(SOURCE_ERROR_CODES.length, 15);
  const e = new SourceError('STALE_BASE_HASH', 'changed', { expected: 'a' });
  assert.ok(e instanceof Error);
  assert.deepEqual([e.name, e.code, e.message, e.detail], ['SourceError', 'STALE_BASE_HASH', 'changed', { expected: 'a' }]);
});

test('aliases: register, resolve, list, and move an alias to another document', async () => {
  const s = openStore({ stateDir: path.join(await tmpdir(), 'state'), workspaceKey: 'd'.repeat(32) });
  const a = generateDocId();
  const b = generateDocId();
  assert.equal(resolveDocIdByAlias(s.db, 'slug:none'), null);
  upsertDocAlias(s.db, { alias: 'slug:old', doc_id: a, origin: 'auto' });
  upsertDocAlias(s.db, { alias: 'slug:new', doc_id: a, origin: 'rename' });
  assert.equal(resolveDocIdByAlias(s.db, 'slug:old'), a);
  assert.deepEqual(listAliasesForDoc(s.db, a).map(r => [r.alias, r.origin]), [['slug:new', 'rename'], ['slug:old', 'auto']]);
  const created = listAliasesForDoc(s.db, a).find(r => r.alias === 'slug:old')!.created_at;
  upsertDocAlias(s.db, { alias: 'slug:old', doc_id: b, origin: 'human' });
  assert.equal(resolveDocIdByAlias(s.db, 'slug:old'), b);
  assert.deepEqual(listAliasesForDoc(s.db, b).map(r => [r.alias, r.origin, r.created_at]), [['slug:old', 'human', created]]);
  assert.deepEqual(listAliasesForDoc(s.db, a).map(r => r.alias), ['slug:new']);
  assert.throws(() => upsertDocAlias(s.db, { alias: 'slug:x', doc_id: a, origin: 'agent' as never }), /CHECK/);
  s.close();
});

test('model: pathKeyFor keeps case when the source is case-sensitive', () => {
  assert.equal(pathKeyFor('Notes/A.md', { caseInsensitive: false }), 'Notes/A.md');
  assert.equal(pathKeyFor('Notes/ガイド.md'.normalize('NFD'), { caseInsensitive: false }), 'Notes/ガイド.md');
  assert.notEqual(pathKeyFor('Notes/A.md', { caseInsensitive: false }), pathKeyFor('notes/a.md', { caseInsensitive: false }));
  assert.equal(pathKeyFor('Notes/A.md', { caseInsensitive: true }), pathKeyFor('Notes/A.md'));
});
