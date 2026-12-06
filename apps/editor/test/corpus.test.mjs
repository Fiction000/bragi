import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { getSchema } from '@tiptap/core';
import { MarkdownManager } from '@tiptap/markdown';
import { splitFront } from '../server.mjs';
import { createMarkdownManager, fileStyle, isEditableMarkdown, markdownExtensions, serializeMarkdown, withFileStyle } from '../src/markdown.mjs';

const dir = new URL('./fixtures/corpus/', import.meta.url);
const manifest = JSON.parse(readFileSync(new URL('manifest.json', dir), 'utf8'));
const extensions = markdownExtensions();
const manager = createMarkdownManager(extensions);
const schema = getSchema(extensions);

// The editor's load and save path: front matter stays with the server, the body goes through the document model.
const open = body => schema.nodeFromJSON(manager.parse(body)).toJSON();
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

function inspect({ id }) {
  const raw = readFileSync(new URL(`${id}.md`, dir), 'utf8');
  const { front, body } = splitFront(raw);
  if (!isEditableMarkdown(manager, schema, body)) return { editable: false };
  const doc = open(body);
  const identical = front + save(doc, body) === raw;
  const paths = textPaths(doc);
  const broken = paths.filter(path => !withoutOne(front + save(typeInto(doc, path, 'Q'), body), 'Q', raw));
  return { editable: true, identical, edits: paths.length, broken: broken.length, sample: broken.length ? save(typeInto(doc, broken[0], 'Q'), body) : '' };
}

const results = manifest.map(entry => ({ ...entry, ...inspect(entry) }));

test('every corpus file is listed once in the manifest', () => {
  const files = readdirSync(dir).filter(name => name.endsWith('.md')).map(name => name.slice(0, -3)).sort();
  assert.deepEqual(manifest.map(entry => entry.id).sort(), files);
  assert.ok(files.length >= 50);
});

test('corpus summary', t => {
  const mark = ok => (ok ? 'ok' : 'NG');
  t.diagnostic('| 区分 | 記法 | 編集 | 無編集一致 | 1文字編集 |');
  t.diagnostic('| --- | --- | --- | --- | --- |');
  for (const r of results) t.diagnostic(`| ${r.group} | ${r.label.replaceAll('|', '\\|')} | ${r.editable ? '可' : '読み取り専用'} | ${r.editable ? mark(r.identical) : '-'} | ${r.editable ? `${r.edits - r.broken}/${r.edits}` : '-'} |`);
  for (const group of ['target', 'supported', '1b', 'readonly']) {
    const rows = results.filter(r => r.group === group);
    t.diagnostic(`${group}: ${rows.filter(r => r.editable).length}/${rows.length} editable`);
  }
});

for (const result of results.filter(r => r.group === 'target' || r.group === 'supported')) {
  test(`${result.id} is editable, saves byte for byte, and a one-character edit changes only that character`, () => {
    assert.equal(result.editable, true, 'read-only');
    assert.equal(result.identical, true, 'unedited save differs from the file');
    assert.ok(result.edits > 0 || result.id.startsWith('hr'), 'no text to edit');
    assert.equal(result.broken, 0, `other text changed:\n${JSON.stringify(result.sample)}`);
  });
}

// Pinned baseline: Track 1B turns these into protected blocks; the others are not covered yet.
for (const result of results.filter(r => r.group === '1b' || r.group === 'readonly')) {
  test(`${result.id} stays read-only until it is supported`, () => assert.equal(result.editable, false));
}
