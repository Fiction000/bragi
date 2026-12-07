import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { getSchema } from '@tiptap/core';
import { MarkdownManager } from '@tiptap/markdown';
import { splitFront } from '../server.mjs';
import { createMarkdownManager, fileStyle, isEditableMarkdown, markdownExtensions, serializeMarkdown, withFileStyle } from '../src/markdown.mjs';
import { editorDoc } from './editor-doc.mjs';

const dir = new URL('./fixtures/corpus/', import.meta.url);
const manifest = JSON.parse(readFileSync(new URL('manifest.json', dir), 'utf8'));
const extensions = markdownExtensions();
const manager = createMarkdownManager(extensions);
const schema = getSchema(extensions);

// The editor's load and save path: front matter stays with the server, the body goes through the document model.
const open = body => editorDoc(manager, schema, body).toJSON();
const save = (doc, body) => withFileStyle(serializeMarkdown(manager, doc), fileStyle(body));

function textPaths(node, path = []) {
  if (node.type === 'text') return [path];
  return (node.content ?? []).flatMap((child, index) => textPaths(child, [...path, index]));
}

function typeInto(doc, path, char) {
  const copy = structuredClone(doc);
  const node = path.reduce((current, index) => current.content[index], copy);
  const points = [...node.text];
  points.splice(Math.ceil(points.length / 2), 0, char);
  node.text = points.join('');
  return schema.nodeFromJSON(copy).toJSON();
}

const withoutOne = (text, char, expected) => [...text.matchAll(new RegExp(char, 'g'))].some(match => text.slice(0, match.index) + text.slice(match.index + 1) === expected);

const protectedCount = node => (node.type === 'protectedBlock' ? 1 : (node.content ?? []).reduce((sum, child) => sum + protectedCount(child), 0));

function inspect({ id }) {
  const raw = readFileSync(new URL(`${id}.md`, dir), 'utf8');
  const { front, body } = splitFront(raw);
  if (!isEditableMarkdown(manager, schema, body)) return { editable: false, kind: '不可' };
  const doc = open(body);
  const protectedBlocks = protectedCount(doc);
  const identical = front + save(doc, body) === raw;
  const paths = textPaths(doc);
  const broken = paths.filter(path => !withoutOne(front + save(typeInto(doc, path, 'Q'), body), 'Q', raw));
  return { editable: true, kind: protectedBlocks ? '保護ブロック' : 'リッチ編集', protectedBlocks, identical, edits: paths.length, broken: broken.length, sample: broken.length ? save(typeInto(doc, broken[0], 'Q'), body) : '' };
}

const results = manifest.map(entry => ({ ...entry, ...inspect(entry) }));
const bodyOf = id => splitFront(readFileSync(new URL(`${id}.md`, dir), 'utf8')).body;

// The editability check must look at the document the editor really ends up holding.
test('the document the editability check reads is the one setContent gives the editor', () => {
  for (const { id } of manifest) {
    const body = bodyOf(id);
    const checked = schema.nodeFromJSON(manager.parse(body));
    assert.doesNotThrow(() => checked.check(), id);
    assert.deepEqual(checked.toJSON(), editorDoc(manager, schema, body).toJSON(), id);
  }
});

test('every corpus file is listed once in the manifest', () => {
  const files = readdirSync(dir).filter(name => name.endsWith('.md')).map(name => name.slice(0, -3)).sort();
  assert.deepEqual(manifest.map(entry => entry.id).sort(), files);
  assert.ok(files.length >= 50);
});

// Every file with these ids holds syntax the editor cannot rewrite; it is kept verbatim as a protected block.
const PROTECTED = ['footnote', 'html-details', 'html-comment', 'html-inline', 'html-div', 'obsidian-callout'];

test('corpus summary', t => {
  const mark = ok => (ok ? 'ok' : 'NG');
  t.diagnostic('| 区分 | 記法 | 扱い | 無編集一致 | 1文字編集 |');
  t.diagnostic('| --- | --- | --- | --- | --- |');
  for (const r of results) t.diagnostic(`| ${r.group} | ${r.label.replaceAll('|', '\\|')} | ${r.kind} | ${r.editable ? mark(r.identical) : '-'} | ${r.editable ? `${r.edits - r.broken}/${r.edits}` : '-'} |`);
  for (const kind of ['リッチ編集', '保護ブロック', '不可']) t.diagnostic(`${kind}: ${results.filter(r => r.kind === kind).length} 件`);
  t.diagnostic(`全体が読み取り専用: ${results.filter(r => !r.editable).length} 件 / ${results.length} 件`);
});

test('no corpus file is read-only as a whole', () => {
  assert.deepEqual(results.filter(r => !r.editable).map(r => r.id), []);
  assert.ok(results.length >= 73);
});

test('exactly the syntax that cannot be rewritten becomes a protected block', () => {
  assert.deepEqual(results.filter(r => r.protectedBlocks).map(r => r.id).sort(), [...PROTECTED].sort());
});

for (const result of results) {
  test(`${result.id} is editable, saves byte for byte, and a one-character edit changes only that character`, () => {
    assert.equal(result.editable, true, 'read-only');
    assert.equal(result.identical, true, 'unedited save differs from the file');
    assert.ok(result.edits > 0 || result.protectedBlocks > 0 || result.id.startsWith('hr'), 'no text to edit');
    assert.equal(result.broken, 0, `other text changed:\n${JSON.stringify(result.sample)}`);
  });
}
