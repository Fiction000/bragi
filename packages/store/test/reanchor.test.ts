import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { reanchorProposal, splitSections, threeWayBlockDiff } from '../src/index.ts';

const u8 = (s: string) => new TextEncoder().encode(s);
const BOM = [0xef, 0xbb, 0xbf];
const withBom = (s: string) => new Uint8Array([...BOM, ...u8(s)]);
const sha = (s: string) => createHash('sha256').update(s).digest('hex');

test('reanchor: sections carry the review.mjs section_id and section_sha', () => {
  const md = '前置き\n\n# 一章\n本文A\n\n```\n# not a heading\n```\n## 二章\n本文B\n';
  const sections = splitSections(md);
  assert.deepEqual(sections.map(s => s.heading), ['本文', '# 一章', '## 二章']);
  assert.equal(sections[1].section_id, `s-${sha('1\0# 一章').slice(0, 16)}`);
  assert.equal(sections[1].content, '# 一章\n本文A\n\n```\n# not a heading\n```');
  assert.equal(sections[1].section_sha, sha(sections[1].content));
  assert.equal(md.slice(sections[2].start, sections[2].end), sections[2].content);
  assert.deepEqual(splitSections('').map(s => [s.heading, s.content]), [['本文', '']]);
});

test('reanchor: CRLF fences and headings split the same way as LF, with offsets into the original text', () => {
  const md = '# 一章\r\n本文A\r\n\r\n```\r\n# fence comment\r\n```\r\n\r\n## 二章\r\nここを直す😀\r\n';
  const sections = splitSections(md);
  assert.deepEqual(sections.map(s => s.heading), ['# 一章', '## 二章']);
  for (const s of sections) {
    assert.equal(md.slice(s.start, s.end), s.content);
    assert.equal(s.section_sha, sha(s.content));
  }
  assert.equal(sections[0].content, '# 一章\r\n本文A\r\n\r\n```\r\n# fence comment\r\n```');
  assert.equal(sections[1].section_id, `s-${sha('1\0## 二章').slice(0, 16)}`);
  const bytes = withBom(md);
  const r = reanchorProposal({ bytes, expectedBefore: 'ここを直す😀', sectionId: sections[1].section_id, dialectProfile: 'plain' });
  assert.equal(r.status, 'anchored');
  if (r.status !== 'anchored') return;
  assert.equal(r.section_id, sections[1].section_id);
  assert.equal(r.utf16_start, 1 + md.indexOf('ここを直す😀'));
  assert.equal(r.utf8_start, 3 + Buffer.byteLength(md.slice(0, md.indexOf('ここを直す😀'))));
  assert.equal(Buffer.from(bytes.subarray(r.utf8_start, r.utf8_end)).toString('utf8'), 'ここを直す😀');
});

test('reanchor: a unique quote under BOM, frontmatter, Japanese and emoji gets exact byte and UTF-16 offsets', () => {
  const front = '---\ntitle: "見出し😀"\n---\n';
  const body = '# 章\n\n絵文字😀の前置き。ここを直す🍣です。\n\n## 次\n終わり\n';
  const bytes = withBom(front + body);
  const quote = 'ここを直す🍣です';
  const r = reanchorProposal({ bytes, expectedBefore: quote, dialectProfile: 'plain' });
  assert.equal(r.status, 'anchored');
  if (r.status !== 'anchored') return;
  const decoded = new TextDecoder('utf-8', { ignoreBOM: true }).decode(bytes);
  assert.equal(decoded.slice(r.utf16_start, r.utf16_end), quote);
  assert.equal(r.utf16_start, decoded.indexOf(quote));
  assert.equal(decoded[0], '\ufeff');
  assert.equal(Buffer.from(bytes.subarray(r.utf8_start, r.utf8_end)).toString('utf8'), quote);
  assert.equal(r.utf8_end - r.utf8_start, Buffer.byteLength(quote));
  assert.equal(r.utf8_start, 3 + Buffer.byteLength(front + '# 章\n\n絵文字😀の前置き。'));
  assert.equal(r.section_id, splitSections(body)[0].section_id);
});

test('reanchor: the section named by sectionId is searched first', () => {
  const body = '# A\n同じ文\n\n# B\n同じ文\n';
  const [, b] = splitSections(body);
  const r = reanchorProposal({ bytes: u8(body), expectedBefore: '同じ文', sectionId: b.section_id, dialectProfile: 'plain' });
  assert.equal(r.status, 'anchored');
  if (r.status === 'anchored') assert.equal(r.utf16_start, body.lastIndexOf('同じ文'));
  assert.deepEqual(reanchorProposal({ bytes: u8(body), expectedBefore: '同じ文', dialectProfile: 'plain' }), { status: 'stale', reason: 'quote_not_unique' });
  assert.equal(reanchorProposal({ bytes: u8(body), expectedBefore: '同じ文', sectionId: 's-0000000000000000', dialectProfile: 'plain' }).status, 'stale');
});

test('reanchor: missing, repeated, protected and frontmatter quotes are stale', () => {
  const md = '---\ntitle: 秘密の題\n---\n本文の一文。\n\n本文の一文。\n\n> [!note] 注意書き\n\n[[リンク先]] を含む段落\n';
  const stale = (q: string, profile: 'plain' | 'obsidian' = 'plain') => reanchorProposal({ bytes: u8(md), expectedBefore: q, dialectProfile: profile });
  assert.deepEqual(stale('どこにもない'), { status: 'stale', reason: 'quote_missing' });
  assert.deepEqual(stale(''), { status: 'stale', reason: 'quote_missing' });
  assert.deepEqual(stale('本文の一文'), { status: 'stale', reason: 'quote_not_unique' });
  assert.deepEqual(stale('注意書き'), { status: 'stale', reason: 'node_gone' });
  assert.deepEqual(stale('秘密の題'), { status: 'stale', reason: 'node_gone' });
  assert.deepEqual(stale('を含む段落', 'obsidian'), { status: 'stale', reason: 'node_gone' });
  assert.equal(stale('を含む段落', 'plain').status, 'anchored');
});

test('reanchor: 3-way block diff marks one-sided changes, conflicts and identical changes', () => {
  const baseText = '冒頭\n\n二段落目\n\n三段落目\n\n末尾';
  const r = threeWayBlockDiff({
    baseText,
    externalText: '冒頭(外)\n\n二段落目\n\n三段落目(外)\n\n末尾(同)',
    authorText: '冒頭\n\n二段落目(私)\n\n三段落目(私)\n\n末尾(同)',
  });
  assert.equal(r.hasConflicts, true);
  assert.deepEqual(r.blocks.map(b => b.status), ['external_only', 'author_only', 'conflict', 'unchanged']);
  assert.deepEqual(r.blocks[2], { status: 'conflict', base: '三段落目', external: '三段落目(外)', author: '三段落目(私)' });
  assert.deepEqual(r.blocks[3], { status: 'unchanged', base: '末尾', external: '末尾(同)', author: '末尾(同)' });

  const clean = threeWayBlockDiff({ baseText, externalText: `${baseText}\n\n外の追記`, authorText: baseText.replace('冒頭', '冒頭(私)') });
  assert.equal(clean.hasConflicts, false);
  assert.deepEqual(clean.blocks.map(b => b.status), ['author_only', 'unchanged', 'unchanged', 'unchanged', 'external_only']);
  assert.deepEqual(clean.blocks[4], { status: 'external_only', base: '', external: '外の追記', author: '' });
  assert.deepEqual(threeWayBlockDiff({ baseText, externalText: baseText, authorText: baseText }).blocks.map(b => b.status), ['unchanged', 'unchanged', 'unchanged', 'unchanged']);
});
