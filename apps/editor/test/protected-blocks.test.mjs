import test from 'node:test';
import assert from 'node:assert/strict';
import { getSchema } from '@tiptap/core';
import { createMarkdownManager, fileStyle, isEditableMarkdown, markdownExtensions, serializeMarkdown, withFileStyle } from '../src/markdown.mjs';
import { protectedKind, rawParts } from '../src/protected-block.mjs';

const extensions = markdownExtensions();
const manager = createMarkdownManager(extensions);
const schema = getSchema(extensions);
const open = source => schema.nodeFromJSON(manager.parse(source)).toJSON();
const save = doc => serializeMarkdown(manager, schema.nodeFromJSON(doc).toJSON());
const roundTrip = source => save(open(source));
const blocks = doc => doc.content.filter(node => node.type === 'protectedBlock');
const walk = (node, found = []) => (found.push(node), (node.content ?? []).forEach(child => walk(child, found)), found);
const texts = doc => walk(doc).filter(node => node.type === 'text');
const type = (doc, from, to) => {
  const copy = structuredClone(doc);
  const node = texts(copy).find(item => item.text.includes(from));
  node.text = node.text.replace(from, to);
  return copy;
};

test('a raw HTML element, blank lines and all, is one protected block and comes back byte for byte', () => {
  const source = '前の段落。\n\n<details>\n<summary>見出し</summary>\n\n中身 `code`\n\n</details>\n\n後の段落。';
  const doc = open(source);
  assert.equal(blocks(doc).length, 1);
  assert.equal(blocks(doc)[0].attrs.raw, '<details>\n<summary>見出し</summary>\n\n中身 `code`\n\n</details>');
  assert.equal(save(doc), source);
});

test('nested elements of the same name close at the matching tag', () => {
  const source = '<div>\n<div>内側</div>\n\n外側\n</div>\n\n本文';
  assert.equal(blocks(open(source))[0].attrs.raw, '<div>\n<div>内側</div>\n\n外側\n</div>');
  assert.equal(roundTrip(source), source);
});

test('an unclosed element falls back to the HTML block and still keeps its text', () => {
  const source = '<div>\n開きっぱなし\n\n本文';
  assert.equal(isEditableMarkdown(manager, schema, source), true);
  assert.equal(roundTrip(source), source);
});

for (const source of ['<br>', '<hr>', '<br/>', '<p>x</p>', '<img src="a.png">', '<kbd>x</kbd>', '<!--x-->']) {
  test(`the HTML block ${source} is kept as written`, () => {
    const doc = open(source);
    assert.deepEqual(doc.content.map(node => node.type), ['protectedBlock']);
    assert.equal(save(doc), source);
  });
}

test('an HTML comment is protected and the prose around it stays rich', () => {
  const doc = open('<!-- メモ -->\n\n本文です。');
  assert.equal(doc.content[0].type, 'protectedBlock');
  assert.equal(doc.content[1].type, 'paragraph');
});

test('a paragraph with inline HTML is kept as written', () => {
  const source = 'これは<span style="color:red">赤</span>です。';
  assert.equal(blocks(open(source))[0].attrs.raw, source);
  assert.equal(roundTrip(source), source);
});

test('a footnote reference is an atom that writes [^id] back, and its definition is protected', () => {
  const source = '本文です[^1]。\n\n[^1]: 注の中身。\n    二行目。\n';
  const doc = open(source);
  assert.equal(doc.content[0].content[1].type, 'footnoteRef');
  assert.equal(doc.content[0].content[1].attrs.id, '1');
  assert.equal(blocks(doc)[0].attrs.raw, '[^1]: 注の中身。\n    二行目。');
  assert.equal(`${save(doc)}\n`, source);
});

test('consecutive footnote definitions are one protected block', () => {
  const source = '本文[^a][^b]。\n\n[^a]: 一つ目\n[^b]: 二つ目\n';
  const doc = open(source);
  assert.equal(blocks(doc).length, 1);
  assert.equal(`${save(doc)}\n`, source);
});

test('a [^ that is not a reference stays text', () => {
  const doc = open('a [^ b');
  assert.equal(walk(doc).some(node => node.type === 'footnoteRef'), false);
  assert.equal(save(doc), 'a [^ b');
});

test('an Obsidian callout is protected as a whole', () => {
  const source = '> [!note] 注意\n> 内容です。\n> - 項目\n\n本文';
  const doc = open(source);
  assert.equal(blocks(doc)[0].attrs.raw, '> [!note] 注意\n> 内容です。\n> - 項目');
  assert.equal(save(doc), source);
});

test('the label shown for a protected block follows its syntax', () => {
  assert.equal(protectedKind('[^1]: x'), 'footnote');
  assert.equal(protectedKind('> [!note]\n> x'), 'callout');
  assert.equal(protectedKind('<details>x</details>'), 'details');
  assert.equal(protectedKind('<!-- x -->'), 'comment');
  assert.equal(protectedKind('<div>x</div>'), 'html');
  assert.equal(protectedKind('[ref]: https://example.com'), 'markdown');
});

test('editing the prose around a protected block changes only that character', () => {
  const source = '前の段落。\n\n<details>\n<summary>S</summary>\n</details>\n\n本文[^1]です。\n\n[^1]: 注。\n';
  const edited = save(type(open(source), '前の', '前のX'));
  assert.equal(`${edited}\n`, source.replace('前の', '前のX'));
});

test('the text of a protected block is never rewritten, whatever it holds', () => {
  const raw = '<div class="x">\n  *星* _下線_ &amp; \\ [[x]] | a\n\n</div>';
  assert.equal(roundTrip(raw), raw);
});

test('blocks that touch without a blank line stay editable and keep their separator', () => {
  for (const source of ['# 見出し\nすぐ下の本文', '段落\n- 項目', '段落\n# 見出し']) {
    assert.equal(isEditableMarkdown(manager, schema, source), true, source);
    assert.equal(save(open(source)), source);
  }
});

test('CRLF files keep their line endings around protected blocks', () => {
  const source = '本文\r\n\r\n<div>\r\n中央\r\n</div>\r\n';
  const doc = open(source.replace(/\r\n/g, '\n'));
  assert.equal(withFileStyle(save(doc), fileStyle(source)), source);
});

// Text the editor used to over-escape.
for (const [name, source] of [
  ['snake_case', '変数 user_name と __init__ を使う。'],
  ['an Obsidian link', '詳しくは [[別のノート]] と [[a|b]] を参照。'],
  ['an ampersand and a less-than sign', 'R&D と a < b と 1 > 0 の話。'],
  ['an underscore between kana', 'これは_斜体_です。'],
  ['a star between spaces', '2 * 3 = 6'],
  ['a bare URL', 'https://example.com/a_b/c?x=1&y=2'],
  ['an explicit - list nested under a * list', '* a\n  - b\n  * c'],
  ['a code span holding an escaped pipe in a table cell', '| a | b |\n| - | - |\n| `x\\|y` | 2 |'],
  ['a task list', '- [ ] 未完\n- [x] 完了'],
  ['a loose list', '- 一\n\n- 二\n\n- 三'],
  ['a 4-space nested list', '- 親\n    - 子\n        - 孫'],
  ['a setext heading', '題名\n===\n\nサブ\n---\n\n本文'],
  ['a tilde fence', '~~~js\ncode\n~~~'],
  ['a long backtick fence around a fence', '````md\n```\nx\n```\n````'],
  ['bold around a link', '**[資料](https://example.com/doc)** と *[別](https://example.com/b)* を読む。'],
  ['a table with extra cells', '| a | b |\n| - | - |\n| 1 | 2 | 3 |'],
  ['a table with a short row', '| a | b | c |\n| - | - | - |\n| 1 |\n| 4 | 5 | 6 |'],
]) {
  test(`${name} stays rich text and saves as written`, () => {
    const doc = open(source);
    assert.deepEqual(blocks(doc), []);
    assert.equal(save(doc), source);
  });
}

// Plain text typed in the editor must still read back as the same text.
const typed = text => ({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] });
for (const text of ['_a_', '*a*', 'a_b_c', '__a__', 'a *b* c', '~a~', '~~a~~', '`a`', '[a](b)', '[[a]](b)', '[[a]][b]', '<b>a</b>', '&amp;', '&#35;', '&copy;', '\\*', 'a\\', '# a', 'a \\_ b', 'x_', '_x', '**', 'a**b', '1 < 2 <3']) {
  test(`typed text ${JSON.stringify(text)} reads back as the same text`, () => {
    const markdown = save(typed(text));
    const again = open(markdown);
    const flat = node => (node.type === 'text' ? node.text : (node.content ?? []).map(flat).join(''));
    assert.equal(again.content.length, 1, markdown);
    assert.equal(again.content[0].type, text.startsWith('#') ? 'heading' : 'paragraph');
    if (!text.startsWith('#')) assert.equal(flat(again), text, markdown);
    assert.deepEqual(texts(again).flatMap(node => node.marks ?? []).map(mark => mark.type), [], markdown);
  });
}

test('plain typing is not given needless backslashes', () => {
  assert.equal(save(typed('user_name & a < b [[x]]')), 'user_name & a < b [[x]]');
  assert.equal(save(typed('*star*')), '\\*star\\*');
  assert.equal(save(typed('_under_')), '\\_under\\_');
});

test('a bare link stops being bare once its text is no longer the address', () => {
  const doc = open('見る https://example.com/a です。');
  const link = texts(doc).find(node => node.marks?.some(mark => mark.type === 'link'));
  assert.equal(save(doc), '見る https://example.com/a です。');
  link.text = 'the page';
  assert.equal(save(doc), '見る [the page](https://example.com/a) です。');
});

test('a fenced block that holds its own fence is written with a longer fence of its own kind', () => {
  const doc = open('~~~\na\n~~~');
  doc.content[0].content = [{ type: 'text', text: '~~~\nb' }];
  assert.equal(save(doc), '~~~~\n~~~\nb\n~~~~');
});

test('a short table row gets its cells back once they are filled in', () => {
  const doc = open('| a | b |\n| - | - |\n| 1 |');
  doc.content[0].content[1].content[1].content[0].content = [{ type: 'text', text: 'x' }];
  assert.equal(save(doc), '| a | b |\n| - | - |\n| 1 | x |');
});

test('a task item toggled in the editor is written with the new box', () => {
  const doc = open('- [ ] 一\n- [x] 二');
  doc.content[0].content[0].attrs.checked = true;
  assert.equal(save(doc), '- [x] 一\n- [x] 二');
});

test('a code block holding its own fence is written with a longer fence of the same kind', () => {
  const doc = open('````md\n```\nx\n```\n````');
  assert.equal(save(doc), '````md\n```\nx\n```\n````');
  doc.content[0].content = [{ type: 'text', text: '````\ninner\n````' }];
  assert.equal(save(doc), '`````md\n````\ninner\n````\n`````');
  const tilde = open('~~~\na\n~~~');
  tilde.content[0].content = [{ type: 'text', text: '~~~~\nb' }];
  assert.equal(save(tilde), '~~~~~\n~~~~\nb\n~~~~~');
  const plain = open('```\na\n```');
  plain.content[0].content = [{ type: 'text', text: '```\nb' }];
  assert.equal(save(plain), '````\n```\nb\n````');
});

test('an emptied setext heading is written as an ATX heading, never a rule', () => {
  for (const [source, level, expected] of [['題名\n===', 1, '# '], ['サブ\n---', 2, '## ']]) {
    const doc = open(source);
    delete doc.content[0].content;
    assert.equal(doc.content[0].attrs.level, level);
    assert.equal(save(doc), expected);
    assert.equal(open(save(doc)).content.some(node => node.type === 'horizontalRule'), false);
  }
});

test('a setext underline with leading spaces stays a setext heading', () => {
  const source = '題名\n  ===\n\n本文';
  assert.deepEqual(blocks(open(source)), []);
  assert.equal(save(open(source)), source);
});

test('reading a block leaves the parse lexer the caller had', () => {
  const marker = {};
  manager.activeParseLexer = marker;
  const holds = manager.parseTokens;
  manager.parseTokens = function (...args) { assert.notEqual(manager.activeParseLexer, undefined); return holds.apply(this, args); };
  try { manager.parse('a\n\n<div>x</div>'); } finally { manager.parseTokens = holds; }
  assert.equal(manager.activeParseLexer, marker);
  manager.activeParseLexer = undefined;
});

// Emphasis written around a link must not collide with same-emphasis text beside it (`****` reads back as literal asterisks).
const emphasisCases = [
  ['bold **', '**[資料](https://example.com/doc)** を読む。', 'bold'],
  ['bold __', '__[資料](https://example.com/doc)__ を読む。', 'bold'],
  ['italic *', '*[資料](https://example.com/doc)* を読む。', 'italic'],
  ['italic _', '_[資料](https://example.com/doc)_ を読む。', 'italic'],
];
const shape = doc => walk(doc).filter(node => node.type === 'text').map(node => [node.text, (node.marks ?? []).map(mark => mark.type).sort().join('+')]);
for (const [name, source, mark] of emphasisCases) {
  for (const side of ['after', 'before']) {
    test(`${name} around a link: ${mark} text typed ${side} it reads back with the same structure`, () => {
      const doc = open(source);
      const paragraph = doc.content[0];
      const link = paragraph.content[0];
      const plain = { type: 'text', text: '追記', marks: link.marks.filter(item => item.type === mark).map(item => ({ ...item, attrs: { ...item.attrs, outer: null } })) };
      paragraph.content.splice(side === 'after' ? 1 : 0, 0, plain);
      const written = save(doc);
      assert.doesNotMatch(written, /\*{4}|_{4}/);
      const again = open(written);
      assert.deepEqual(shape(again).filter(([text]) => !text.includes('*') && !text.includes('_')).length, shape(again).length, written);
      assert.deepEqual(shape(again).map(([text, kinds]) => [text, kinds]), shape(doc).map(([text, kinds]) => [text, kinds]), written);
      assert.equal(save(again), written);
    });
  }
}

test('bold around a link stays byte for byte, and a one-character edit changes one character', () => {
  const source = '**[資料](https://example.com/doc)** を読む。';
  assert.equal(roundTrip(source), source);
  assert.equal(save(type(open(source), '資料', '資科')), source.replace('資料', '資科'));
});

// A long kept text is drawn a few hundred lines at a time as it scrolls into view; the parts are the text itself.
test('a long kept text splits into parts of whole lines that join back to it exactly', () => {
  assert.equal(rawParts('<div>\n短い\n</div>'), null);
  const lines = Array.from({ length: 4677 }, (_, i) => (i % 7 ? `- 項目 ${i} の説明が続く行` : ''));
  for (const raw of [lines.join('\n'), lines.join('\n') + '\n', '\n' + lines.join('\n')]) {
    const parts = rawParts(raw);
    assert.ok(parts && parts.length > 1);
    assert.equal(parts.map(part => part.text).join(''), raw);
    assert.equal(parts.reduce((sum, part) => sum + part.lines, 0), raw.split('\n').length);
    for (const part of parts) assert.ok(part.lines <= 200 && part.lines > 0);
    for (const part of parts.slice(0, -1)) assert.ok(part.text.endsWith('\n'));
  }
});
