import test from 'node:test';
import assert from 'node:assert/strict';
import { getSchema } from '@tiptap/core';

import { createMarkdownManager, fileStyle, isEditableMarkdown, markdownExtensions, serializeMarkdown, withFileStyle } from '../src/markdown.mjs';

const extensions = markdownExtensions();
const manager = createMarkdownManager(extensions);
const schema = getSchema(extensions);
const text = (value, ...marks) => ({ type: 'text', text: value, ...(marks.length ? { marks } : {}) });
const paragraph = (...content) => ({ type: 'paragraph', content });
const doc = (...content) => ({ type: 'doc', content });
const parsed = source => schema.nodeFromJSON(manager.parse(source)).toJSON();
const write = value => serializeMarkdown(manager, value);

test('formatting added in the editor takes the usual spelling', () => {
  const value = doc(paragraph(text('a ', ), text('b', { type: 'bold' }), text(' '), text('c', { type: 'italic' })), { type: 'horizontalRule' });
  assert.equal(write(schema.nodeFromJSON(value).toJSON()), 'a **b** *c*\n\n---');
});

test('an underscore run that ends up inside a word is written with asterisks, so it stays emphasis', () => {
  const value = parsed('a _b_ and __c__ end');
  value.content[0].content.find(node => node.text === ' and ').text = 'x and ';
  assert.equal(write(value), 'a *b*x and __c__ end');
  assert.equal(write(parsed('「_a_」と __b__。')), '「_a_」と __b__。');
});

test('indenting under a * item writes the new nested list with *', () => {
  const value = parsed('* one\n* two');
  const [first, second] = value.content[0].content;
  first.content.push({ type: 'bulletList', content: [second] });
  value.content[0].content = [first];
  assert.equal(write(schema.nodeFromJSON(value).toJSON()), '* one\n  * two');
});

test('a line break or pipe that reaches a table cell cannot break the row', () => {
  const value = parsed('| a | b |\n| - | - |\n| 1 | 2 |');
  value.content[0].content[1].content[0].content[0].content = [text('x\ny|z')];
  const output = write(value);
  assert.equal(output, '| a | b |\n| - | - |\n| x<br>y\\|z | 2 |');
  assert.equal(parsed(output).content[0].content.length, 2);
});

test('a new column gets a delimiter that matches it, and the other columns keep theirs', () => {
  const value = parsed('| a |\n|:-:|\n| 1 |');
  for (const row of value.content[0].content) row.content.push({ type: row.content[0].type, content: [paragraph(text('n'))] });
  assert.equal(write(schema.nodeFromJSON(value).toJSON()), '| a | n |\n|:-:| --- |\n| 1 | n |');
  const removed = parsed('| 左 | 中 | 右 |\n| :-- | :-: | --: |\n| a | b | c |');
  for (const row of removed.content[0].content) row.content.splice(1, 1);
  assert.equal(write(schema.nodeFromJSON(removed).toJSON()), '| 左 | 右 |\n| :-- | --: |\n| a | c |');
});

test('a table row with more cells than the header keeps the extra cells', () => {
  const source = '| a | b |\n| - | - |\n| 1 | 2 | 3 |';
  assert.equal(isEditableMarkdown(manager, schema, source), true);
  assert.equal(write(parsed(source)), source);
});

test('<br> inside inline code stays code', () => {
  const source = 'Use `<br>` here.';
  assert.equal(write(parsed(source)), source);
});

test('a file keeps its own line endings and final newlines', () => {
  assert.equal(withFileStyle('a\nb', fileStyle('x\r\ny\r\n')), 'a\r\nb\r\n');
  assert.equal(withFileStyle('a\nb\n\n', fileStyle('x\ny')), 'a\nb');
  assert.equal(fileStyle('x\r\ny\nz').crlf, false);
});

test('Shift+Enter inside a cell is written as <br>', () => {
  const value = parsed('| a |\n| - |\n| 1 |');
  value.content[0].content[1].content[0].content[0].content = [text('x'), { type: 'hardBreak' }, text('y')];
  assert.equal(write(schema.nodeFromJSON(value).toJSON()), '| a |\n| - |\n| x<br>y |');
});

// Bold and italic characters in order: what a save and a reload must not change.
const emphasis = value => {
  const found = [];
  const walk = node => {
    const types = (node.marks ?? []).map(mark => mark.type).filter(type => type === 'bold' || type === 'italic').sort();
    if (node.type === 'text' && types.length) for (const char of node.text.replace(/\s/g, '')) found.push(`${char}:${types}`);
    node.content?.forEach(walk);
  };
  walk(value);
  return found.join(' ');
};
const reloads = value => {
  const settled = schema.nodeFromJSON(value).toJSON();
  const output = write(settled);
  const again = parsed(output);
  assert.equal(emphasis(again), emphasis(settled), output);
  assert.equal(textOf(again), textOf(settled), output);
  return output;
};
const textOf = node => (node.type === 'text' ? node.text : (node.content ?? []).map(textOf).join(''));
const removeGap = source => {
  const value = parsed(source);
  value.content[0].content = value.content[0].content.filter(node => node.text !== ' ');
  return value;
};

for (const source of ['__bold__ _italic_', '_italic_ __bold__', '__one__ __two__ _three_', '_a_ __b__ _c_', '前 __太字__ _斜体_ 後']) {
  test(`removing the gap in ${source} keeps both marks across a reload`, () => { reloads(removeGap(source)); });
}

test('an underscore run joined to a word inside the same bold run keeps its emphasis', () => {
  const value = parsed('__abc _def_ g__');
  value.content[0].content[0].text = 'abc';
  reloads(value);
});

test('only the spelling that cannot be read changes when two underscore runs touch', () => {
  assert.equal(reloads(removeGap('__bold__ _italic_ and _kept_')), '__bold__*italic* and _kept_');
});

for (const [name, content] of [['plain', [text('a\\')]], ['code', [text('a\\', { type: 'code' })]], ['bold', [text('a\\', { type: 'bold' })]]]) {
  test(`a ${name} cell ending in a backslash does not swallow the next pipe of a compact table`, () => {
    const value = parsed('|a|b|\n|-|-|\n|1|2|');
    value.content[0].content[1].content[0].content[0].content = content;
    const output = write(schema.nodeFromJSON(value).toJSON());
    const [first, second] = parsed(output).content[0].content[1].content;
    assert.equal(textOf(first), 'a\\', output);
    assert.equal(textOf(second), '2', output);
  });
}

// Blocks written without a blank line between them keep their separator, unless it would join them.
import { editorDoc } from './editor-doc.mjs';
const opened = source => editorDoc(manager, schema, source).toJSON();
const textAt = (value, ...path) => path.reduce((node, index) => node.content[index], value);

for (const source of ['## H\nbody', 'intro\n| a | b |\n| - | - |\n| 1 | 2 |', '## H\n| a | b |\n| - | - |', '---\n| a |\n| - |', '| a |\n| - |\n## H', 'intro\n- a\n- b', 'intro\n```js\nx\n```', 'intro\n> q', 'text\n\n\n| a |\n| - |', 'a\n\n\n\nb']) {
  test(`${JSON.stringify(source)} opens editable and saves byte for byte`, () => {
    assert.equal(isEditableMarkdown(manager, schema, source), true);
    assert.equal(write(opened(source)), source);
  });
}

test('a separator that would join two blocks once one changes falls back to a blank line', () => {
  const value = opened('## H\nbody');
  value.content[0] = { type: 'paragraph', attrs: value.content[0].attrs, content: value.content[0].content };
  const output = write(schema.nodeFromJSON(value).toJSON());
  assert.equal(output, 'H\n\nbody');
  assert.equal(opened(output).content.length, 2);
});

test('an edit next to a tight separator keeps the separator', () => {
  const value = opened('## H\nbody\n| a |\n| - |');
  textAt(value, 1, 0).text = 'body!';
  assert.equal(write(value), '## H\nbody!\n| a |\n| - |');
});

test('images on their own lines stay in their own paragraphs through an edit and a save', () => {
  const source = '# T\n\n![a](images/a.png)\n\n![b](images/b.png)\n\nLast.';
  assert.doesNotThrow(() => schema.nodeFromJSON(manager.parse(source)).check());
  const value = opened(source);
  assert.deepEqual(value.content.map(node => node.type), ['heading', 'paragraph', 'paragraph', 'paragraph']);
  textAt(value, 3, 0).text = 'Last.X';
  assert.equal(write(value), '# T\n\n![a](images/a.png)\n\n![b](images/b.png)\n\nLast.X');
});

test('a document the schema rejects is not editable, even if it would write back the same text', () => {
  const invalid = Object.create(manager);
  invalid.parse = () => ({ type: 'doc', content: [{ type: 'image', attrs: { src: 'a.png', alt: 'a', title: null } }] });
  assert.equal(isEditableMarkdown(invalid, schema, '![a](a.png)'), false);
});

test('a table row written without pipes stays a row without pipes', () => {
  const source = '| 項目 | 値 |\n| --- | --- |\n| A | 1 |\n注: 税込';
  assert.equal(isEditableMarkdown(manager, schema, source), true);
  const value = opened(source);
  assert.equal(value.content[0].type, 'table');
  textAt(value, 0, 1, 1, 0, 0).text = '2';
  assert.equal(write(value), '| 項目 | 値 |\n| --- | --- |\n| A | 2 |\n注: 税込');
});

test('a pipe-less row whose text would start another block gets its pipes back', () => {
  const value = opened('| a | b |\n| - | - |\n| 1 | 2 |\nnote');
  textAt(value, 0, 2, 0, 0, 0).text = '# not a heading';
  const output = write(value);
  assert.equal(opened(output).content.length, 1, output);
  assert.equal(opened(output).content[0].content.length, 3, output);
});

test('a table without outer pipes or padding round-trips', () => {
  const source = 'a | b\n---|---\n1 | 2';
  assert.equal(isEditableMarkdown(manager, schema, source), true);
  assert.equal(opened(source).content[0].type, 'table');
});

test('task markers keep their bullet and the case of their check', () => {
  const source = '* [ ] a\n* [X] b';
  assert.equal(isEditableMarkdown(manager, schema, source), true);
  const value = opened(source);
  assert.equal(value.content[0].type, 'taskList');
  value.content[0].content[0].attrs.checked = true;
  assert.equal(write(schema.nodeFromJSON(value).toJSON()), '* [x] a\n* [X] b');
});

test('ordered lists keep a ) delimiter and a start of 0', () => {
  for (const source of ['1) a\n2) b', '0. a\n1. b', '0) a\n1) b']) {
    assert.equal(isEditableMarkdown(manager, schema, source), true, source);
    const value = opened(source);
    assert.equal(value.content[0].type, 'orderedList', source);
    value.content[0].content.push(structuredClone(value.content[0].content[1]));
    const lines = write(schema.nodeFromJSON(value).toJSON()).split('\n');
    assert.equal(lines.length, 3, source);
    assert.match(lines[2], source.startsWith('0') ? /^2[.)] b$/ : /^3\) b$/, source);
  }
});

test('list items with several paragraphs or a fence, and a fence in a list in a quote, stay editable', () => {
  for (const source of ['- a\n\n  para2\n\n- b', '1. a\n\n   ```json\n   {}\n   ```\n\n2. b', '- a\n\n  ```js\n  x\n  ```', '> - a\n>\n>   ```sh\n>   npm test\n>   ```']) {
    assert.equal(isEditableMarkdown(manager, schema, source), true, source);
    const value = opened(source);
    assert.notEqual(value.content[0].type, 'protectedBlock', source);
    assert.equal(write(value), source);
  }
});

test('a quote that ends in a lazy line keeps the file text, which marked misreports, and the rest stays editable', () => {
  const source = '前\n> - 項目\n> - 次\n後\n\n本文\n';
  assert.ok(isEditableMarkdown(manager, schema, source));
  const value = parsed(source);
  const kept = value.content.find(node => node.type === 'protectedBlock');
  assert.equal(kept?.attrs.raw, '> - 項目\n> - 次\n後');
  value.content.at(-1).content[0].text = '本文と追記';
  assert.equal(write(value), '前\n> - 項目\n> - 次\n後\n\n本文と追記');
});

test('a task list right after a paragraph keeps the separator the file used', () => {
  for (const source of ['前\n- [ ] 未着手\n- [x] 完了\n\n後', '前\n\n\n- [ ] 未着手\n\n\n後']) {
    assert.ok(isEditableMarkdown(manager, schema, `${source}\n`), source);
    assert.equal(write(parsed(source)), source);
  }
});

test('deleting the first line of a lazy continuation does not leave a line break that ends the item', () => {
  const value = parsed('1. 一\n2. 二\n後');
  const item = value.content[0].content[1].content[0];
  item.content[0].text = item.content[0].text.replace('二', '');
  const output = write(value);
  assert.equal(output, '1. 一\n2. 後');
  assert.equal(write(parsed(output)), output);
});

test('a file that ends in a blank line opens with an empty last line, which writes nothing', () => {
  for (const [source, last] of [['本文\n\n', 'paragraph:'], ['```\nx\n```\n\n', 'paragraph:'], ['本文\n', 'paragraph:本文']]) {
    const value = parsed(source);
    const node = value.content.at(-1);
    assert.equal(`${node.type}:${node.content?.[0]?.text ?? ''}`, last, source);
    assert.equal(withFileStyle(write(value), fileStyle(source)), source);
    assert.ok(isEditableMarkdown(manager, schema, source));
  }
});

test('a table without outer pipes cut down to one column is still a table', () => {
  const value = parsed('a | b\n---|---\n1 | 2');
  for (const row of value.content[0].content) row.content.splice(1, 1);
  const output = write(value);
  assert.equal(output.split('\n')[1], '|---|');
  const reread = parsed(output);
  assert.equal(reread.content.length, 1, output);
  assert.equal(reread.content[0].type, 'table', output);
  assert.equal(reread.content[0].content.length, 2, output);
});

test('a row written without pipes that becomes the header row is written with them', () => {
  for (const source of ['| a |\n| - |\nx', '| a | b |\n| - | - |\nx']) {
    const value = parsed(source);
    assert.equal(value.content[0].content[1].attrs.lazy, true, source);
    value.content[0].content.shift();
    const output = write(value);
    const reread = parsed(output);
    assert.equal(reread.content[0].type, 'table', output);
    assert.equal(reread.content[0].content[0].content[0].content[0].content[0].text, 'x', output);
  }
});

test('a list that starts at 0 lines up item 9 under its own marker', () => {
  const source = Array.from({ length: 10 }, (_, index) => (index === 9 ? '9. j\n\n   k' : `${index}. x${index}`)).join('\n\n');
  assert.equal(isEditableMarkdown(manager, schema, source), true);
  const value = opened(source);
  assert.equal(value.content[0].type, 'orderedList');
  assert.equal(value.content[0].attrs.start, 0);
  assert.equal(write(value), source);
});

test('the source blocks of a file the schema cannot hold are null instead of an error', async () => {
  const { sourceBlocks } = await import('../src/markdown.mjs');
  assert.equal(typeof sourceBlocks, 'function');
  assert.deepEqual(sourceBlocks(manager, schema, '# a\n\nb'), ['# a', 'b']);
  const broken = Object.assign(Object.create(manager), { parse: () => ({ type: 'doc', content: [{ type: 'noSuchNode' }] }) });
  assert.equal(sourceBlocks(broken, schema, 'x'), null);
  const throwing = Object.assign(Object.create(manager), { parse: () => { throw new Error('parse'); } });
  assert.equal(sourceBlocks(throwing, schema, 'x'), null);
});

test('a quote that ends in a lazy line ends where the next block starts on a line of its own', () => {
  for (const [source, raw] of [
    ['> - a\n> - b\nc\n\nb', '> - a\n> - b\nc'],
    ['> - a\n> - b\nc\n\nc', '> - a\n> - b\nc'],
    ['> - a\n> - b\nc\n\n> - b', '> - a\n> - b\nc'],
    ['> - a\n> - b\nc\n\nb\n\nc', '> - a\n> - b\nc'],
    ['x\n\n> - a\n> - b\nc\n\n- b', '> - a\n> - b\nc'],
  ]) {
    const value = parsed(source);
    const kept = value.content.find(node => node.type === 'protectedBlock');
    assert.equal(kept?.attrs.raw, raw, source);
    assert.equal(write(value), source, source);
    assert.equal(isEditableMarkdown(manager, schema, source), true, source);
  }
});

test('deleting the first block does not move the next block\'s separator to the top of the file', () => {
  for (const [source, rest] of [['a\n\n\nb', 'b'], ['# a\nb', 'b'], ['a\n\n\n\n# b', '# b'], ['\n\na\n\n\nb', 'b']]) {
    const value = parsed(source);
    value.content.shift();
    assert.equal(write(value), rest, source);
  }
  for (const source of ['\n\na', '\na\nb', '\n\n# a\n\nb']) assert.equal(write(parsed(source)), source, source);
});

test('a list item whose first paragraph has a line break indents the line after it', () => {
  for (const source of ['1. a\\\n   b\n\n   c', '- a  \n  b\n\n  c', '10. a\\\n    b\n\n    c']) {
    assert.equal(isEditableMarkdown(manager, schema, source), true, source);
    const value = opened(source);
    assert.match(value.content[0].type, /^(bullet|ordered)List$/, source);
    assert.equal(write(value), source, source);
  }
});

test('the source blocks of a document the schema builds but does not accept are null', async () => {
  const { sourceBlocks } = await import('../src/markdown.mjs');
  // A list item must start with a paragraph; this one starts with code, which still writes as Markdown.
  const invalid = { type: 'doc', content: [{ type: 'bulletList', content: [{ type: 'listItem', content: [{ type: 'codeBlock', content: [text('x')] }] }] }] };
  assert.throws(() => schema.nodeFromJSON(invalid).check());
  const reading = parse => Object.assign(Object.create(manager), { parse });
  assert.deepEqual(sourceBlocks(reading(source => manager.parse(source)), schema, '# a\n\nb'), ['# a', 'b']);
  assert.equal(sourceBlocks(reading(() => invalid), schema, 'x'), null);
});

for (const source of [
  '**機能（ベータ）**は', '**「見出し」**の', '**注記】**が', '本文の**『題名』**。', '前**【注記】**後',
  ...[...'はのがをにともで'].map(particle => `**foo)**${particle}`),
  '**機能（ベータ）**は、**「見出し」**の下です。',
]) {
  test(`punctuation boundary stays editable and literal: ${source}`, () => {
    const value = parsed(source);
    assert.equal(value.content[0].type, 'paragraph');
    assert.equal(textOf(value), source);
    assert.equal(emphasis(value), '');
    assert.equal(write(value), source);
  });
}

test('editing nearby prose leaves ambiguous stars, real bold, links and code intact', () => {
  const source = '前文。**機能（ベータ）**は **正常** と `**例）**は` と [資料](https://example.org) を参照。';
  const value = parsed(source);
  assert.equal(value.content[0].type, 'paragraph');
  assert.equal(emphasis(value), '正:bold 常:bold');
  value.content[0].content[0].text = value.content[0].content[0].text.replace('前文', '序文');
  assert.equal(write(value), source.replace('前文', '序文'));
});

test('a code span between ambiguous pairs stays code without extra escapes', () => {
  const source = '**「見出し」**の `**通常）**は` も**（機能）**は';
  const value = parsed(source);
  assert.equal(value.content[0].type, 'paragraph');
  assert.equal(value.content[0].content[1].marks[0].type, 'code');
  assert.equal(write(value), source);
});

test('bold boundaries do not unlock HTML, footnote definitions or fenced code', () => {
  const source = '**注記】**が残る。\n\n<details>**例）**は</details>\n\n[^1]: **注記】**が残る。\n\n```md\n**foo)**は\n```';
  const value = parsed(source);
  assert.deepEqual(value.content.map(node => node.type), ['paragraph', 'protectedBlock', 'protectedBlock', 'codeBlock']);
  assert.equal(write(value), source);
});

test('explicitly escaped stars remain editable with their escapes', () => {
  const source = String.raw`\*\*例）\*\*は文字どおり。`;
  const value = parsed(source);
  assert.equal(value.content[0].type, 'paragraph');
  assert.equal(write(value), source);
});
