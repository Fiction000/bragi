import { test } from 'node:test';
import assert from 'node:assert/strict';
import { containsForbiddenMarkupChange, parseDocumentAst, splitSections, type DocAstNode } from '../src/index.ts';

const enc = (s: string) => new TextEncoder().encode(s);
const dec = (b: Uint8Array) => new TextDecoder('utf-8', { ignoreBOM: true }).decode(b);

function assertOffsetsAgree(bytes: Uint8Array) {
  const ast = parseDocumentAst(bytes, 'obsidian');
  for (const n of ast.nodes) {
    const byBytes = dec(bytes.subarray(n.range.utf8_start, n.range.utf8_end));
    assert.equal(byBytes, ast.text.slice(n.range.utf16_start, n.range.utf16_end), `${n.type} ${JSON.stringify(n.text)}`);
    assert.equal(byBytes, n.text);
  }
  return ast;
}

const MIXED = '\uFEFF---\r\ntitle: 日本語の記事\r\n---\r\n# 見出し 😀\r\n\r\n段落です😀。\r\n二行目🎌。\r\n\r\n- 項目一\r\n- 項目二 😀\r\n  続き\r\n\r\n> 引用です\r\n\r\n```js\r\nconst a = "😀";\r\n```\r\n\r\n| a | b |\r\n|---|---|\r\n| 1 | 2 |\r\n\r\n***\r\n\r\n<div>x</div>\r\n';

test('ast: UTF-8 and UTF-16 offsets select the same text with Japanese, astral emoji, BOM, CRLF and frontmatter', () => {
  const bytes = enc(MIXED);
  const ast = assertOffsetsAgree(bytes);
  assert.deepEqual(ast.nodes.map(n => n.type), ['heading', 'paragraph', 'list', 'listItem', 'listItem', 'blockquote', 'code', 'table', 'thematicBreak', 'html']);
  const front = '\uFEFF---\r\ntitle: 日本語の記事\r\n---\r\n';
  assert.deepEqual(ast.body_offset, { utf8: enc(front).length, utf16: front.length });
  assert.equal(ast.frontmatter.present, true);
  assert.equal(ast.encoding.eol, 'crlf');
  assert.equal(ast.nodes[0].range.utf16_start, ast.body_offset.utf16);
  assert.deepEqual([ast.nodes[1].range.line_start, ast.nodes[1].range.line_end], [6, 7]);
  const items = ast.nodes.filter(n => n.type === 'listItem');
  assert.ok(items.every(n => n.parent_id === ast.nodes[2].node_id));
  assert.equal(items[1].text, '- 項目二 😀\r\n  続き');
});

test('ast: a UTF-8 BOM is 3 bytes and 1 code unit before the body, with or without frontmatter', () => {
  for (const [src, front] of [['\uFEFF# 題\n\n本文😀。\n', ''], ['\uFEFF---\nt: x\n---\n本文😀。\n', '---\nt: x\n---\n']]) {
    const bytes = enc(src);
    assert.deepEqual([...bytes.subarray(0, 3)], [0xef, 0xbb, 0xbf]);
    const ast = assertOffsetsAgree(bytes);
    assert.deepEqual([ast.encoding.bom, ast.frontmatter.raw, ast.body_offset], [true, front, { utf8: 3 + enc(front).length, utf16: 1 + front.length }]);
    assert.equal(ast.nodes.at(-1)!.text, '本文😀。');
  }
});

test('ast: offsets hold for plain LF text, no frontmatter, no BOM, and for an empty body', () => {
  assertOffsetsAgree(enc('一行目😀\n\n## 二\n\nテキスト🎌と English.\n'));
  assertOffsetsAgree(enc('a'));
  const empty = parseDocumentAst(enc('---\ntitle: x\n---\n'), 'plain');
  assert.deepEqual(empty.nodes, []);
  assert.deepEqual(empty.body_offset, { utf8: 17, utf16: 17 });
});

test('ast: section ids match splitSections, node ids are stable across runs and change with the text', () => {
  const src = '前文。\n\n# 一\n\n本文A。\n\n# 二\n\n本文B。\n';
  const a = parseDocumentAst(enc(src), 'plain');
  const sections = splitSections(src);
  assert.deepEqual(a.sections.map(s => s.section_id), sections.map(s => s.section_id));
  assert.equal(a.nodes.find(n => n.text === '本文B。')!.section_id, sections[2].section_id);
  assert.deepEqual(parseDocumentAst(enc(src), 'plain').nodes.map(n => n.node_id), a.nodes.map(n => n.node_id));
  const b = parseDocumentAst(enc(src.replace('本文A。', '本文A2。')), 'plain');
  assert.notEqual(b.nodes.find(n => n.text === '本文A2。')!.node_id, a.nodes.find(n => n.text === '本文A。')!.node_id);
  assert.equal(b.nodes.find(n => n.text === '本文B。')!.node_id, a.nodes.find(n => n.text === '本文B。')!.node_id, 'other sections keep their ids');
  assert.ok(a.nodes.every(n => /^n_[0-9a-f]{16}$/.test(n.node_id)));
});

test('ast: protected blocks (callout, wikilink, embed, footnote, comment, html) are not editable; their list items inherit it', () => {
  const src = '> [!note] 注意\n\n[[リンク]] を含む段落。\n\n![[画像.png]]\n\n[^1]: 脚注\n\n<!-- メモ -->\n\n<details>x</details>\n\n- 普通\n- [[項目]]\n\n普通の段落。\n';
  const nodes = parseDocumentAst(enc(src), 'obsidian').nodes;
  const reason = (n: DocAstNode) => [n.type, n.editable, n.protected_reason ?? null];
  assert.deepEqual(nodes.map(reason), [
    ['protected', false, 'callout'], ['protected', false, 'wikilink'], ['protected', false, 'embed'], ['protected', false, 'footnote'],
    ['html', false, 'comment'], ['html', false, 'details'], ['protected', false, 'wikilink'], ['listItem', false, 'wikilink'], ['listItem', false, 'wikilink'],
    ['paragraph', true, null],
  ]);
  const plain = parseDocumentAst(enc('[[リンク]] を含む段落。\n'), 'plain').nodes;
  assert.equal(plain[0].editable, true, 'wikilinks are only protected in the obsidian profile');
});

test('ast: setext headings, indented code and fences that hold heading marks', () => {
  const nodes = parseDocumentAst(enc('題\n===\n\n    code\n    more\n\n```\n# 見出しではない\n```\n'), 'plain').nodes;
  assert.deepEqual(nodes.map(n => n.type), ['heading', 'code', 'code']);
});

test('ast: plain text turned into markup is detected; rewording and existing markup are not', () => {
  assert.equal(containsForbiddenMarkupChange('今日は晴れ', '# 今日は晴れ'), 'heading');
  assert.equal(containsForbiddenMarkupChange('公式サイト', '[公式サイト](https://example.com)'), 'link');
  assert.equal(containsForbiddenMarkupChange('図', '![図](a.png)'), 'image');
  assert.equal(containsForbiddenMarkupChange('コード', '```\nコード'), 'code fence');
  assert.equal(containsForbiddenMarkupChange('大事', '**大事**'), 'emphasis');
  assert.equal(containsForbiddenMarkupChange('大事', '__大事__'), 'emphasis');
  assert.equal(containsForbiddenMarkupChange('今日は晴れ', '今日は快晴'), null);
  assert.equal(containsForbiddenMarkupChange('**大事**な話', '**大事**なこと'), null);
  assert.equal(containsForbiddenMarkupChange('C# の話', 'C# と F# の話'), null);
});
