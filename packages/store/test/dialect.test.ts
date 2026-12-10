import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { SourceError, countPipeTables, detectDialectProfile, frontmatterLines, extractExternalId, isBlockProtected, validateFilenameForDialect, validateWriteForDialect, type DialectProfile, type SourceErrorCode } from '../src/index.ts';
import { tmpdir } from './helpers.ts';

const isCode = (code: SourceErrorCode) => (e: unknown) => e instanceof SourceError && e.code === code;
const u8 = (s: string) => new TextEncoder().encode(s);
const FIXTURE = path.join(import.meta.dirname, 'fixtures', 'thymer-sample.md');
const thymer = async () => (await readFile(FIXTURE, 'utf8'));
const write = (before: string | null, after: string, profile: DialectProfile) =>
  validateWriteForDialect({ beforeBytes: before === null ? null : u8(before), afterBytes: u8(after), profile, relativePath: 'Notes/a.md' });

test('dialect: obsidian, thymer and plain roots are told apart', async () => {
  const obsidian = await tmpdir();
  await mkdir(path.join(obsidian, '.obsidian'));
  assert.equal(detectDialectProfile(obsidian), 'obsidian');

  const mirror = await tmpdir();
  for (const d of ['Journal', 'Notes', 'Tasks']) await mkdir(path.join(mirror, d));
  assert.equal(detectDialectProfile(mirror), 'plain', 'folders alone are not enough');
  await writeFile(path.join(mirror, 'Notes', 'a.md'), await thymer());
  assert.equal(detectDialectProfile(mirror), 'thymer');

  const partial = await tmpdir();
  for (const d of ['Journal', 'Notes']) await mkdir(path.join(partial, d));
  await writeFile(path.join(partial, 'Notes', 'a.md'), await thymer());
  assert.equal(detectDialectProfile(partial), 'plain');
  assert.equal(detectDialectProfile(await tmpdir()), 'plain');
});

test('dialect: filenames and titles each profile cannot keep are refused', () => {
  for (const profile of ['plain', 'obsidian', 'thymer'] as const) {
    for (const bad of ['', '.', '..', 'a/b', 'a\\b', 'a:b', 'a\0b', 'a\nb', 'a\u007fb']) {
      assert.throws(() => validateFilenameForDialect(bad, profile), isCode('DIALECT_VIOLATION'), `${profile} ${JSON.stringify(bad)}`);
    }
    validateFilenameForDialect('原稿 2026-12-11.md', profile);
  }
  for (const bad of ['a#b', 'a^b', '[a]', 'a|b']) {
    assert.throws(() => validateFilenameForDialect(bad, 'obsidian'), isCode('DIALECT_VIOLATION'), bad);
    validateFilenameForDialect(bad, 'plain');
  }
  for (const bad of ['会議：議事録', '会議:議事録', 'A／B', 'A｜B', 'A/B']) {
    assert.throws(() => validateFilenameForDialect(bad, 'thymer'), isCode('DIALECT_VIOLATION'), bad);
  }
  validateFilenameForDialect('会議：議事録', 'obsidian');
});

test('dialect: the thymer guid is read as the external id, other profiles have none', async () => {
  const bytes = u8(await thymer());
  assert.equal(extractExternalId(bytes, 'thymer'), '1A2B3C4D');
  assert.equal(extractExternalId(u8('---\nguid: "Q-1"\n---\n'), 'thymer'), 'Q-1');
  assert.equal(extractExternalId(bytes, 'obsidian'), null);
  assert.equal(extractExternalId(u8('# no frontmatter\nguid: x\n'), 'thymer'), null);
});

test('dialect: protected blocks per profile', () => {
  const common: Array<[string, string]> = [['[^1]: 注', 'footnote'], ['> [!note] 注意', 'callout'], ['<!-- メモ -->', 'comment'], ['<details><summary>x</summary>', 'details'], ['<div class="x">', 'html']];
  for (const profile of ['plain', 'obsidian', 'thymer'] as const) {
    for (const [block, reason] of common) assert.equal(isBlockProtected(block, profile), reason, `${profile} ${block}`);
    assert.equal(isBlockProtected('ただの段落です。', profile), null);
  }
  assert.equal(isBlockProtected('前に [[別のノート]] がある', 'obsidian'), 'wikilink');
  assert.equal(isBlockProtected('![[図.png]]', 'obsidian'), 'embed');
  assert.equal(isBlockProtected('%%隠し%%', 'obsidian'), 'comment');
  assert.equal(isBlockProtected('段落の終わり ^abc-1', 'obsidian'), 'dialect');
  assert.equal(isBlockProtected('前に [[別のノート]] がある', 'plain'), null);
  const table = '| a | b |\n|---|---|\n| 1 | 2 |';
  assert.equal(isBlockProtected(table, 'thymer'), 'dialect');
  assert.equal(isBlockProtected(table, 'plain'), null);
  assert.equal(isBlockProtected('| a | b |', 'thymer'), null, 'a pipe line without a separator is not a table');
});

test('dialect: obsidian refuses a write that drops or changes a wikilink', () => {
  const before = '本文 [[A]] と ![[図.png]]\n';
  write(before, '書き直した本文 [[A]] と ![[図.png]]\n', 'obsidian');
  write(null, '新規 [[B]]\n', 'obsidian');
  assert.throws(() => write(before, '本文 と ![[図.png]]\n', 'obsidian'), isCode('DIALECT_VIOLATION'));
  assert.throws(() => write(before, '本文 [[A2]] と ![[図.png]]\n', 'obsidian'), isCode('DIALECT_VIOLATION'));
  assert.throws(() => write(before, '本文 [[A]] と [[図.png]]\n', 'obsidian'), isCode('DIALECT_VIOLATION'));
  write(before, '本文 [[A]] と ![[図.png]]\n', 'plain');
});

test('dialect: thymer keeps Collection and guid byte for byte', async () => {
  const before = await thymer();
  write(before, before.replace('次回の打ち合わせ', '来週の打ち合わせ'), 'thymer');
  write(before, before.replace('modified: 2026-11-03T04:05:06.000Z', 'modified: 2026-12-11T00:00:00.000Z'), 'thymer');
  const changes = [
    before.replace('guid: 1A2B3C4D', 'guid: 1A2B3C4E'),
    before.replace('guid: 1A2B3C4D', 'guid: "1A2B3C4D"'),
    before.replace('guid: 1A2B3C4D', 'guid:  1A2B3C4D'),
    before.replace('Collection: Notes', 'Collection: Tasks'),
    before.replace('Collection: Notes', 'collection: Notes'),
    before.replace('Collection: Notes\n', ''),
    before.replace('guid: 1A2B3C4D\ncollection_guid: 9Z8Y7X6W', 'collection_guid: 9Z8Y7X6W\nguid: 1A2B3C4D'),
    before.replace(/^---\n[\s\S]*?\n---\n/, ''),
  ];
  for (const after of changes) assert.throws(() => write(before, after, 'thymer'), isCode('DIALECT_VIOLATION'), after.slice(0, 120));
});

test('dialect: a thymer file without Collection or guid is read-only', () => {
  assert.throws(() => write('---\ntitle: x\n---\n本文\n', '---\ntitle: x\n---\n本文2\n', 'thymer'), isCode('DIALECT_VIOLATION'));
  assert.throws(() => write('本文\n', '本文2\n', 'thymer'), isCode('DIALECT_VIOLATION'));
  write('---\nguid: X\n---\n本文\n', '---\nguid: X\n---\n本文2\n', 'thymer');
});

test('dialect: thymer refuses a new pipe table, keeps existing ones', async () => {
  const before = await thymer();
  const table = '\n| 列 | 値 |\n| --- | --- |\n| a | 1 |\n';
  write(before, `${before}\n- 列: a は 1\n`, 'thymer');
  assert.throws(() => write(before, `${before}${table}`, 'thymer'), isCode('DIALECT_VIOLATION'));
  assert.throws(() => write(null, `---\nguid: N\nCollection: Notes\n---\n${table}`, 'thymer'), isCode('DIALECT_VIOLATION'));
  write(before, `${before}\n\`\`\`\n${table}\`\`\`\n`, 'thymer');
  write(before, before.replace('| `old.call()` | `new.call()` |', '| `old.call()` | `newer.call()` |'), 'thymer');
  write(null, `${table}`, 'plain');
});

test('dialect: pipe tables without edge pipes count, fences close only on a bare fence line', () => {
  assert.equal(countPipeTables('a | b\n--- | ---\n1 | 2'), 1);
  assert.equal(countPipeTables('a | b\r\n:--- | ---:\r\n'), 1);
  assert.equal(countPipeTables('---\n\n| a |'), 0);
  assert.equal(countPipeTables('```\r\n| a | b |\r\n|---|---|\r\n```\r\n'), 0);
  assert.equal(countPipeTables('```\n```js\n| a | b |\n|---|---|\n```\n'), 0, 'a fence with an info string does not close');
  assert.equal(isBlockProtected('a | b\n--- | ---', 'thymer'), 'dialect');
  assert.throws(() => write('---\nguid: X\n---\n本文\n', '---\nguid: X\n---\n本文\n\n列 | 値\n--- | ---\na | 1\n', 'thymer'), isCode('DIALECT_VIOLATION'));
});

test('dialect: frontmatter lines never include the closing delimiter', () => {
  for (const text of ['---\na: 1\nguid: X\n---\nbody', '---\na: 1\nguid: X\n---', '---\r\na: 1\r\nguid: X\r\n---\r\n']) {
    const lines = frontmatterLines(u8(text))!;
    assert.deepEqual(lines.map(l => l.replace(/\r$/, '')), ['a: 1', 'guid: X'], JSON.stringify(text));
  }
  assert.equal(frontmatterLines(u8('no frontmatter')), null);
});
