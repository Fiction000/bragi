import test from 'node:test';
import assert from 'node:assert/strict';
import { getSchema } from '@tiptap/core';
import { MarkdownManager } from '@tiptap/markdown';
import { fileStyle, isEditableMarkdown, markdownExtensions, serializeMarkdown, withFileStyle } from '../src/markdown.mjs';

const extensions = markdownExtensions();
const manager = new MarkdownManager({ extensions });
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

test('a new column gets a delimiter that matches it', () => {
  const value = parsed('| a |\n|:-:|\n| 1 |');
  for (const row of value.content[0].content) row.content.push({ type: row.content[0].type, content: [paragraph(text('n'))] });
  assert.equal(write(schema.nodeFromJSON(value).toJSON()), '| a | n |\n| :---: | --- |\n| 1 | n |');
});

test('a table row with more cells than the header is read-only rather than silently cut', () => {
  assert.equal(isEditableMarkdown(manager, schema, '| a | b |\n| - | - |\n| 1 | 2 | 3 |'), false);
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
