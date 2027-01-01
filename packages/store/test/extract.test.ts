import { test } from 'node:test';
import assert from 'node:assert/strict';
import { countWords, extractIndexedFields, findPlaceholderMarks, slugForPath } from '../src/index.ts';

const enc = (s: string) => new TextEncoder().encode(s);

test('slugForPath: the editor\'s slugFor rule (ASCII stem from the path, then 8 hex of its SHA-256)', () => {
  assert.equal(slugForPath('a.md'), 'a-fecccc97');
  assert.match(slugForPath('Essays/My Post.md'), /^essays-my-post-[0-9a-f]{8}$/);
  assert.match(slugForPath('日本語だけ.md'), /^md-[0-9a-f]{8}$/);
  assert.notEqual(slugForPath('a.md'), slugForPath('b/a.md'));
});

test('countWords: Han, kana and Hangul one each; a run of other letters or digits one; mixed runs split at the script change', () => {
  assert.equal(countWords('本文です'), 4);
  assert.equal(countWords('hello world 42'), 3);
  assert.equal(countWords('abc漢字def'), 4);
  assert.equal(countWords('  …！？ '), 0);
});

test('findPlaceholderMarks: each 〔…〕 once, in order, never across lines', () => {
  assert.deepEqual(findPlaceholderMarks('〔A〕 x 〔B〕 〔A〕 〔broken\n〕'), ['〔A〕', '〔B〕']);
});

test('extractIndexedFields: BOM, CRLF and frontmatter are read without changing what the list shows', () => {
  const f = extractIndexedFields(enc('\ufeff---\r\ntitle: "Quoted: title"\r\nguid: G\r\n---\r\n\r\n# H1\r\n\r\n> quoted *line*\r\n- item [[Target|label]]\r\n'), 'dir/x.md', 'thymer');
  assert.equal(f.title, 'Quoted: title');
  assert.equal(f.external_id, 'G');
  assert.equal(f.encoding.bom, true);
  assert.equal(f.encoding.eol, 'crlf');
  assert.equal(f.headings, 'H1');
  assert.equal(f.summary, 'quoted line item label');
  assert.equal(f.folder, 'dir');
  assert.equal(f.file_name, 'x.md');
  assert.equal(f.frontmatter.present, true);
  assert.ok(!f.body.startsWith('---'), 'the body starts after the frontmatter');
});

test('extractIndexedFields: invalid UTF-8 is read with U+FFFD and never throws; a missing title falls back to the file name', () => {
  const f = extractIndexedFields(new Uint8Array([0x61, 0xff, 0xfe, 0x0a]), 'bad.md', 'plain');
  assert.equal(f.title, 'bad');
  assert.match(f.body, /�/);
});

test('frontmatter keys such as constructor or __proto__ are ordinary keys', () => {
  const f = extractIndexedFields(enc('---\nconstructor: c\n__proto__: p\ntoString: t\n---\nbody\n'), 'x.md', 'plain');
  assert.equal(f.frontmatter.values.constructor, 'c');
  assert.equal(f.frontmatter.values.toString, 't');
  assert.equal(Object.getPrototypeOf(f.frontmatter.values), null);
  assert.equal(f.title, 'x', 'no title key: an inherited property is never read as one');
});

test('a fence closes only with the same character and at least the same length', () => {
  const f = extractIndexedFields(enc('````\n```\n# inside\n````\n# Outside\n~~~\n# tilde inside\n```\n~~~\n'), 'x.md', 'plain');
  assert.equal(f.headings, 'Outside');
});

test('lines end at CR alone too (classic Mac files)', () => {
  assert.deepEqual(extractIndexedFields(enc('# One\r## Two\rtext\r'), 'x.md', 'plain').headings.split('\n').filter(Boolean), ['One', 'Two']);
});

test('title: the front matter title, else the first level-1 heading (an empty one skipped), else the file name, as the editor names a draft', () => {
  const t = (text: string) => extractIndexedFields(enc(text), 'dir/name.md', 'plain').title;
  assert.equal(t('## Sub\n# Main\n'), 'Main');
  assert.equal(t('#   \n# Real\n'), 'Real');
  assert.equal(t('## Only a subheading\n'), 'name');
  assert.deepEqual(extractIndexedFields(enc('#   \n## Kept\n'), 'x.md', 'plain').headings, 'Kept');
});
