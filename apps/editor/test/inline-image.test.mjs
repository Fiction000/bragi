// ⌘K on an image: which image a selection names, how an answer is read and applied, which picture the agent may see,
// and the request round trip through each agent.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmod, cp, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getSchema } from '@tiptap/core';
import { EditorState, NodeSelection, TextSelection } from '@tiptap/pm/state';
import { Transform } from '@tiptap/pm/transform';
import { closeHistory, history, redo, undo } from '@tiptap/pm/history';
import { createMarkdownManager, markdownExtensions, serializeMarkdown } from '../src/markdown.mjs';
import { buildImageTransaction, imageRequestTarget, inlineTargetKey, inlineTargetPlugin, inlineTargetSpans, liveImageAt, requestTarget } from '../src/inline-request.mjs';
import { renderImageMarkdown as nodeRender } from '../src/image-node.mjs';
import { countOccurrences, renderImageMarkdown } from '../src/image-markdown.mjs';
import { parseImageEditResult, validImageEditRequest } from '../edits.mjs';
import { createEditorServer, readImageAsset } from '../server.mjs';
import { createActivityLog } from '../activity.mjs';
import { fakeModel } from './fixtures/fake-model.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const fixture = path.join(here, 'fixtures/run');
const json = value => JSON.stringify(value);
const extensions = markdownExtensions();
const manager = createMarkdownManager(extensions);
const schema = getSchema(extensions);
const serialize = content => serializeMarkdown(manager, { type: 'doc', content: [{ type: 'paragraph', content }] }).trim();
const save = doc => serializeMarkdown(manager, doc.toJSON());
// The document the editor holds: setContent puts the parsed blocks in with a replace, which wraps a lone image in a paragraph.
const docOf = md => { const empty = schema.node('doc', null, [schema.node('paragraph')]); return new Transform(empty).replaceWith(0, empty.content.size, schema.nodeFromJSON(manager.parse(md)).content).doc; };
const imagesIn = doc => { const found = []; doc.descendants((node, pos) => { if (node.type.name === 'image') found.push(pos); }); return found; };
const textPos = (doc, needle, offset = 0) => { let at = -1; doc.descendants((node, pos) => { if (at < 0 && node.isText && node.text.includes(needle)) at = pos + node.text.indexOf(needle) + offset; }); assert.ok(at >= 0, needle); return at; };
const stateOf = (doc, selection) => EditorState.create({ schema, doc, selection, plugins: [inlineTargetPlugin, history()] });
const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360000002000154a24f5d0000000049454e44ae426082', 'hex');

// ---- Which image a selection names -------------------------------------------------------------------------------

test('a node selection on an image, or a range around only that image, names the image with its occurrence and context', () => {
  const doc = docOf('# T\n\nIntro text.\n\n![図](images/a.png)\n\nOutro text.\n\n![図](images/a.png)\n');
  const [first, second] = imagesIn(doc);
  const node = imageRequestTarget(stateOf(doc, NodeSelection.create(doc, second)));
  assert.equal(node.kind, 'image');
  assert.deepEqual(node.image, { src: 'images/a.png', alt: '図', title: null });
  assert.equal(node.pos, second);
  assert.equal(node.occurrence, 2, 'the second of two identical images');
  assert.match(node.context_before, /Outro text\.$/);
  assert.equal(node.context_after, '');
  const around = imageRequestTarget(stateOf(doc, TextSelection.create(doc, first - 1, first + 2)));
  assert.equal(around.kind, 'image');
  assert.equal(around.occurrence, 1);
  assert.match(around.context_before, /Intro text\.$/);
  assert.match(around.context_after, /^Outro text\./);
  // A caret in a paragraph that holds only the image names it too.
  assert.equal(imageRequestTarget(stateOf(doc, TextSelection.create(doc, first))).pos, first);
});

test('occurrence counts only images with the same src, alt and title; context is capped at 300 characters', () => {
  const long = 'あ'.repeat(400);
  const doc = docOf(`![a](x.png)\n\n![b](x.png)\n\n![a](x.png "t")\n\n${long}\n\n![a](x.png)\n\n${long}\n`);
  const last = imagesIn(doc).at(-1);
  const target = imageRequestTarget(stateOf(doc, NodeSelection.create(doc, last)));
  assert.equal(target.occurrence, 2);
  assert.equal(target.context_before.length, 300);
  assert.equal(target.context_after.length, 300);
  assert.equal(countOccurrences(save(doc), renderImageMarkdown(target.image)), 2);
});

test('an image with text, or two images, is the dedicated mixed message; a caret beside text in an image paragraph is too', () => {
  const doc = docOf('Before ![a](a.png) after.\n\n![b](b.png)\n\n![c](c.png)\n');
  const [a, b, c] = imagesIn(doc);
  const mixed = requestTarget(stateOf(doc, TextSelection.create(doc, a - 3, a + 3)), serialize);
  assert.deepEqual(mixed, { kind: 'error', message: '画像と文はいっしょに頼めません。画像だけ、または文だけを選んでください。' });
  assert.equal(requestTarget(stateOf(doc, TextSelection.create(doc, b - 1, c + 1)), serialize).message, mixed.message);
  // A caret in "Before ![a] after." asks about the whole paragraph, which holds an image and text.
  const caret = requestTarget(stateOf(doc, TextSelection.create(doc, textPos(doc, 'after', 2))), serialize);
  assert.equal(caret.message, mixed.message);
  assert.doesNotMatch(caret.message, /保護された原文/);
});

test('an image in a table cell, a list item or a quote is asked about the same way; text targets keep their shapes', () => {
  const doc = docOf('| a | b |\n| - | - |\n| ![セル](images/c.png) | t |\n\n- item ![項目](i.png)\n\n> ![引用](q.png)\n');
  for (const pos of imagesIn(doc)) {
    const target = requestTarget(stateOf(doc, NodeSelection.create(doc, pos)), serialize);
    assert.equal(target.kind, 'image');
    assert.equal(target.pos, pos);
  }
  const textDoc = docOf('Plain words here.\n\nSecond **bold** words.\n');
  const text = requestTarget(stateOf(textDoc, TextSelection.create(textDoc, textPos(textDoc, 'words'), textPos(textDoc, 'words', 5))), serialize);
  assert.deepEqual({ kind: text.kind, quote: text.quote }, { kind: 'text', quote: 'words' });
  const multi = requestTarget(stateOf(textDoc, TextSelection.create(textDoc, textPos(textDoc, 'Plain'), textPos(textDoc, 'bold', 4))), serialize);
  assert.equal(multi.kind, 'multi');
  assert.equal(multi.paragraphs, 2);
});

test('a selection across table cells is a multi-paragraph request', () => {
  const doc = docOf('| a | b |\n| - | - |\n| one | two |\n');
  const target = requestTarget(stateOf(doc, TextSelection.create(doc, textPos(doc, 'one'), textPos(doc, 'two', 3))), serialize);
  assert.equal(target.kind, 'multi');
  assert.deepEqual(target.spans.map(span => span.text), ['one', 'two']);
});

// ---- Applying an answer ------------------------------------------------------------------------------------------

test('update changes alt and title in one step and never src; remove takes the image and its emptied paragraph', () => {
  const doc = docOf('Intro.\n\n![図](images/a.png)\n\nLast.\n');
  const [pos] = imagesIn(doc);
  const image = { src: 'images/a.png', alt: '図', title: null };
  const state = stateOf(doc, NodeSelection.create(doc, pos));
  const updated = buildImageTransaction(state, pos, image, { action: 'update', alt: '構成図', title: '全体の流れ', src: 'moved.png' });
  assert.equal(updated.steps.length, 1);
  assert.equal(save(updated.doc), 'Intro.\n\n![構成図](images/a.png "全体の流れ")\n\nLast.');
  const removed = buildImageTransaction(state, pos, image, { action: 'remove' });
  assert.equal(save(removed.doc), 'Intro.\n\nLast.');
  const inline = docOf('Before ![a](a.png) after.\n');
  const [at] = imagesIn(inline);
  assert.equal(save(buildImageTransaction(stateOf(inline), at, { src: 'a.png', alt: 'a', title: null }, { action: 'remove' }).doc), 'Before after.');
});

test('an image that changed, moved or went is stale and nothing is applied', () => {
  const doc = docOf('Intro.\n\n![図](images/a.png)\n\nLast.\n');
  const [pos] = imagesIn(doc);
  const image = { src: 'images/a.png', alt: '図', title: null };
  const state = stateOf(doc);
  assert.equal(buildImageTransaction(state, pos, { ...image, alt: '別' }, { action: 'update', alt: 'x', title: null }).error, 'stale');
  assert.equal(buildImageTransaction(state, pos, { ...image, src: 'images/b.png' }, { action: 'remove' }).error, 'stale');
  assert.equal(buildImageTransaction(state, pos + 1, image, { action: 'remove' }).error, 'stale');
  assert.equal(buildImageTransaction(state, pos, image, { action: 'keep' }).error, 'stale');
  assert.ok(!liveImageAt(doc, -1, image));
});

test('the tracked image position follows edits before it, and an alt edit or a deletion makes it stale', () => {
  const doc = docOf('Intro.\n\n![図](images/a.png)\n\nLast.\n');
  const [pos] = imagesIn(doc);
  const image = { src: 'images/a.png', alt: '図', title: null };
  let state = stateOf(doc).apply(stateOf(doc).tr.setMeta(inlineTargetKey, { spans: [{ from: pos, to: pos + 1 }] }));
  const live = () => { const span = inlineTargetSpans(state)?.[0]; return span && span.to === span.from + 1 && liveImageAt(state.doc, span.from, image) ? span.from : null; };
  state = state.apply(state.tr.insert(0, schema.node('paragraph', null, schema.text('New first paragraph.'))));
  assert.equal(live(), pos + 22);
  assert.equal(save(buildImageTransaction(state, live(), image, { action: 'update', alt: '新', title: null }).doc), 'New first paragraph.\n\nIntro.\n\n![新](images/a.png)\n\nLast.');
  const edited = state.apply(state.tr.setNodeMarkup(live(), undefined, { ...image, alt: '手で直した' }));
  assert.equal(inlineTargetSpans(edited)[0].to - inlineTargetSpans(edited)[0].from, 1);
  assert.ok(!liveImageAt(edited.doc, inlineTargetSpans(edited)[0].from, image));
  const deleted = state.apply(state.tr.delete(live(), live() + 1));
  const span = inlineTargetSpans(deleted)[0];
  assert.ok(span.to !== span.from + 1 || !liveImageAt(deleted.doc, span.from, image));
});

test('accept, undo and redo round-trip, and the accept stays its own undo step after typing', () => {
  const doc = docOf('Intro.\n\n![図](images/a.png)\n\nLast.\n');
  const [pos] = imagesIn(doc);
  const image = { src: 'images/a.png', alt: '図', title: null };
  for (const answer of [{ action: 'update', alt: '構成図', title: null }, { action: 'remove' }]) {
    let state = stateOf(doc);
    const original = save(state.doc);
    // Typing just before accepting lands in the same history group unless the accept closes it.
    state = state.apply(state.tr.insertText('!', textPos(state.doc, 'Last.', 5)));
    const typed = save(state.doc);
    state = state.apply(closeHistory(buildImageTransaction(state, pos, image, answer)));
    const applied = save(state.doc);
    assert.notEqual(applied, typed);
    let next;
    assert.ok(undo(state, tr => { next = state.apply(tr); }));
    assert.equal(save(next.doc), typed, `${answer.action}: undo reverts only the accept`);
    state = next;
    assert.ok(redo(state, tr => { next = state.apply(tr); }));
    assert.equal(save(next.doc), applied, `${answer.action}: redo puts it back`);
    assert.ok(undo(next, tr => { next = next.apply(tr); }));
    assert.ok(undo(next, tr => { next = next.apply(tr); }));
    assert.equal(save(next.doc), original);
  }
});

// ---- Reading the answer ------------------------------------------------------------------------------------------

const IMAGE = { src: 'images/a.png', alt: '図', title: null };

test('the four actions are read, and src in an answer is never part of the result', () => {
  const update = parseImageEditResult(json({ action: 'update', alt: '構成図', title: '流れ', src: '../../etc/passwd', rationale: '具体的に。' }), IMAGE);
  assert.deepEqual(update, { valid: true, action: 'update', alt: '構成図', title: '流れ', rationale: '具体的に。' });
  assert.equal(Object.hasOwn(update, 'src'), false);
  assert.deepEqual(parseImageEditResult(json({ action: 'update', title: '題' }), IMAGE), { valid: true, action: 'update', alt: '図', title: '題', rationale: '' });
  assert.deepEqual(parseImageEditResult(json({ action: 'remove', rationale: '本文と重複' }), IMAGE), { valid: true, action: 'remove', rationale: '本文と重複' });
  assert.deepEqual(parseImageEditResult(json({ action: 'keep', rationale: '要点を示す' }), IMAGE), { valid: true, action: 'keep', rationale: '要点を示す' });
  assert.deepEqual(parseImageEditResult('```json\n' + json({ action: 'brief', brief: '- 矢印を足す\n- 凡例を右へ', rationale: '流れが追えない' }) + '\n```', IMAGE), { valid: true, action: 'brief', brief: '- 矢印を足す\n- 凡例を右へ', rationale: '流れが追えない' });
});

test('answers are read leniently: prose is advice, an unknown action shows its brief or reason, only an empty answer fails', () => {
  assert.deepEqual(parseImageEditResult('この図は残したほうがよいです。', IMAGE), { valid: true, action: 'keep', rationale: 'この図は残したほうがよいです。' });
  assert.deepEqual(parseImageEditResult(json({ action: 'redraw', brief: '描き直す' }), IMAGE), { valid: true, action: 'brief', brief: '描き直す', rationale: '' });
  assert.deepEqual(parseImageEditResult(json({ action: 'rename', rationale: 'ファイル名は変えられません' }), IMAGE), { valid: true, action: 'keep', rationale: 'ファイル名は変えられません' });
  assert.deepEqual(parseImageEditResult(json({ action: 'update', alt: '図', title: null, rationale: '今のままで十分' }), IMAGE).action, 'keep');
  assert.deepEqual(parseImageEditResult(json({ action: 'update', alt: '一行目\n二行目' }), IMAGE).alt, '一行目 二行目');
  assert.equal(parseImageEditResult(json({ action: 'update', alt: 'x'.repeat(501), rationale: '長い' }), IMAGE).action, 'keep');
  assert.equal(parseImageEditResult(json({ action: 'update', alt: 42, rationale: '数' }), IMAGE).action, 'keep');
  for (const empty of ['', '   ', '```json\n\n```', json({}), json({ action: 'nothing' })]) assert.equal(parseImageEditResult(empty, IMAGE).valid, false, empty);
});

test('the image request is validated by exact keys', () => {
  const ok = { target: 't', revision: 'r', image: { src: 'images/a.png', alt: '図', title: null }, occurrence: 1, context_before: 'a\nb', context_after: '', request: '説明を具体的に' };
  assert.equal(validImageEditRequest(ok), true);
  assert.equal(validImageEditRequest({ ...ok, quote: 'x' }), false);
  const { request: _, ...missing } = ok;
  assert.equal(validImageEditRequest(missing), false);
  assert.equal(validImageEditRequest({ ...ok, image: { ...ok.image, width: 3 } }), false);
  assert.equal(validImageEditRequest({ ...ok, image: { src: 'a.png', alt: 'a' } }), false);
  assert.equal(validImageEditRequest({ ...ok, image: { ...ok.image, src: 'a\n.png' } }), false);
  assert.equal(validImageEditRequest({ ...ok, occurrence: 0 }), false);
  assert.equal(validImageEditRequest({ ...ok, context_before: 'x'.repeat(301) }), false);
  assert.equal(validImageEditRequest({ ...ok, request: ' ' }), false);
});

test('the pure Markdown module is the one the editor node writes with', () => {
  for (const attrs of [IMAGE, { src: 'a b.png', alt: 'x]y', title: 'say "hi"' }, { src: 'p(1).png', alt: 'a\\b', title: null }]) assert.equal(nodeRender(attrs), renderImageMarkdown(attrs));
  assert.equal(countOccurrences('![a](x)![a](x)', '![a](x)'), 2);
  assert.equal(countOccurrences('abc', ''), 0);
});

// ---- Which picture the agent may see ------------------------------------------------------------------------------

async function assetFixture() {
  const tmp = await realpath(await mkdtemp(path.join(process.env.TMPDIR ?? os.tmpdir(), 'wle-image-asset-')));
  const run = path.join(tmp, 'article', 'editor-run-v1');
  await mkdir(path.join(run, '05_final/images'), { recursive: true });
  await mkdir(path.join(tmp, 'article', 'figures'), { recursive: true });
  await writeFile(path.join(run, '05_final/images/a.png'), PNG);
  await writeFile(path.join(run, '05_final/images/fake.png'), 'not an image');
  await writeFile(path.join(run, '05_final/images/big.png'), Buffer.concat([PNG, Buffer.alloc(5 * 1024 * 1024)]));
  await writeFile(path.join(tmp, 'article', 'figures', 'zenn.png'), PNG);
  await writeFile(path.join(tmp, 'article', 'figures', 'icon.svg'), '<svg xmlns="http://www.w3.org/2000/svg"/>');
  await writeFile(path.join(tmp, 'outside.png'), PNG);
  await symlink(path.join(tmp, 'outside.png'), path.join(run, '05_final/images/link.png'));
  await writeFile(path.join(run, '05_final/post.md'), '');
  // A plain workspace: the article in a folder, Bragi's state in a hidden one.
  const vault = path.join(tmp, 'vault');
  await mkdir(path.join(vault, 'notes', 'images'), { recursive: true });
  await mkdir(path.join(vault, '.bragi', 'images'), { recursive: true });
  await mkdir(path.join(vault, 'images'), { recursive: true });
  await writeFile(path.join(vault, 'notes', 'images', 'p.png'), PNG);
  await writeFile(path.join(vault, '.bragi', 'images', 'secret.png'), PNG);
  await writeFile(path.join(vault, 'notes', '.hidden.png'), PNG);
  await writeFile(path.join(vault, 'images', 'root.png'), PNG);
  return { tmp, run, cms: { source: path.join(run, '05_final/post.md') }, plain: { source: path.join(run, '05_final/post.md'), assetRoot: vault, assetBase: path.join(vault, 'notes') } };
}

test('readImageAsset reads local raster pictures the asset route would serve, and nothing else', async () => {
  const { tmp, run, cms, plain } = await assetFixture();
  try {
    const seen = async (target, src) => (await readImageAsset(run, target, src))?.mediaType ?? null;
    assert.deepEqual(await readImageAsset(run, cms, 'images/a.png'), { mediaType: 'image/png', data: PNG.toString('base64') });
    assert.equal(await seen(cms, './images/a.png'), 'image/png');
    assert.equal(await seen(cms, 'images/a.png?v=2#top'), 'image/png');
    assert.equal(await seen(cms, '/images/zenn.png'), 'image/png', 'Zenn site path from the article folder');
    assert.equal(await seen(plain, 'images/p.png'), 'image/png');
    assert.equal(await seen(plain, '/images/root.png'), 'image/png');
    for (const [target, src, why] of [
      [cms, '../../../outside.png', 'path traversal out of the run'],
      [cms, 'images/link.png', 'symlink out of the run'],
      [cms, '/etc/hosts', 'absolute path'],
      [cms, 'images/fake.png', 'bytes that are not an image'],
      [cms, 'images/big.png', 'over 5MB'],
      [cms, '/images/icon.svg', 'SVG is not sent'],
      [cms, '/images/../a.png', 'site path with a folder'],
      [cms, 'images//a.png', 'empty segment'],
      [plain, '../.bragi/images/secret.png', 'hidden folder in a plain workspace'],
      [plain, '.hidden.png', 'dotfile in a plain workspace'],
      [cms, 'images/missing.png', 'missing file'],
    ]) assert.equal(await seen(target, src), null, why);
  } finally { await rm(tmp, { recursive: true, force: true }); }
});

test('readImageAsset never fetches a URL', async () => {
  const { tmp, run, cms } = await assetFixture();
  const original = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => { calls++; throw new Error('no fetch'); };
  try {
    for (const src of ['https://example.com/a.png', 'http://127.0.0.1:1/a.png', '//example.com/a.png', 'data:image/png;base64,AAAA', 'file:///etc/hosts']) assert.equal(await readImageAsset(run, cms, src), null, src);
    assert.equal(calls, 0);
    // A source with a scheme is a URL even when a file of that name happens to sit next to the article.
    if (process.platform !== 'win32') {
      await writeFile(path.join(run, '05_final', 'x:a.png'), PNG);
      assert.equal(await readImageAsset(run, cms, 'x:a.png'), null);
    }
  } finally { globalThis.fetch = original; await rm(tmp, { recursive: true, force: true }); }
});

// ---- The request round trip ---------------------------------------------------------------------------------------

const ENV_KEYS = ['BRAGI_AGENT', 'BRAGI_HERMES_API_URL', 'BRAGI_HERMES_API_KEY', 'BRAGI_CLAUDE_BIN', 'BRAGI_AGENT_MODEL', 'BRAGI_ANTHROPIC_API_KEY', 'BRAGI_ANTHROPIC_BASE_URL', 'FAKE_MODEL_LOG'];
const listen = server => new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
const readAll = async req => { const chunks = []; for await (const chunk of req) chunks.push(chunk); return Buffer.concat(chunks).toString(); };
const promptText = content => (typeof content === 'string' ? content : content.filter(part => part.type === 'text').map(part => part.text).join(''));

async function fakeRunsServer(calls) {
  const runs = new Map();
  const server = http.createServer(async (req, res) => {
    const text = await readAll(req);
    if (req.method === 'POST' && req.url === '/v1/runs') {
      const body = JSON.parse(text); calls.push({ text: body.input, images: [] });
      const runId = `run-${runs.size + 1}`; runs.set(runId, fakeModel(body.input));
      res.writeHead(202, { 'content-type': 'application/json' }); res.end(json({ run_id: runId, status: 'queued' })); return;
    }
    const match = req.url?.match(/^\/v1\/runs\/([\w-]+)$/);
    if (match && runs.has(match[1])) { res.writeHead(200, { 'content-type': 'application/json' }); res.end(json({ run_id: match[1], status: 'completed', output: runs.get(match[1]) })); return; }
    res.writeHead(404); res.end();
  });
  const port = await listen(server);
  return { env: { BRAGI_AGENT: 'hermes', BRAGI_HERMES_API_URL: `http://127.0.0.1:${port}`, BRAGI_HERMES_API_KEY: 'fake' }, close: () => new Promise(r => server.close(r)) };
}

async function fakeAnthropic(calls) {
  const server = http.createServer(async (req, res) => {
    const { messages } = JSON.parse(await readAll(req));
    const content = messages.at(-1).content;
    calls.push({ text: promptText(content), images: Array.isArray(content) ? content.filter(part => part.type === 'image') : [], order: Array.isArray(content) ? content.map(part => part.type) : ['text'] });
    res.writeHead(200, { 'content-type': 'application/json' }); res.end(json({ content: [{ type: 'text', text: fakeModel(promptText(content)) }] }));
  });
  const port = await listen(server);
  return { env: { BRAGI_AGENT: 'anthropic', BRAGI_ANTHROPIC_API_KEY: 'fake', BRAGI_ANTHROPIC_BASE_URL: `http://127.0.0.1:${port}`, BRAGI_AGENT_MODEL: 'fake-model' }, close: () => new Promise(r => server.close(r)) };
}

// A stand-in for `claude -p`: plain text on stdin answers one JSON object; stream-json input answers result events.
async function fakeClaude(calls, tmp) {
  const log = path.join(tmp, 'claude.jsonl');
  const script = path.join(tmp, 'fake-claude.mjs');
  await writeFile(script, `import { appendFileSync } from 'node:fs';
import { fakeModel } from ${json(new URL('./fixtures/fake-model.mjs', import.meta.url).href)};
const args = process.argv.slice(2);
const stream = args[args.indexOf('--input-format') + 1] === 'stream-json';
let input = '';
process.stdin.on('data', d => { input += d; });
process.stdin.on('end', () => {
  if (!stream) { appendFileSync(process.env.FAKE_MODEL_LOG, JSON.stringify({ args, text: input, images: [] }) + '\\n'); process.stdout.write(JSON.stringify({ result: fakeModel(input) })); return; }
  const content = JSON.parse(input.trim()).message.content;
  const text = content.filter(part => part.type === 'text').map(part => part.text).join('');
  appendFileSync(process.env.FAKE_MODEL_LOG, JSON.stringify({ args, text, images: content.filter(part => part.type === 'image') }) + '\\n');
  process.stdout.write(JSON.stringify({ type: 'system', subtype: 'init' }) + '\\n' + JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: fakeModel(text) }) + '\\n');
});
`);
  const bin = path.join(tmp, process.platform === 'win32' ? 'fake-claude.cmd' : 'fake-claude');
  await writeFile(bin, process.platform === 'win32' ? `@"${process.execPath}" "${script}" %*\r\n` : `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`);
  await chmod(bin, 0o755);
  return { env: { BRAGI_AGENT: 'claude', BRAGI_CLAUDE_BIN: bin, FAKE_MODEL_LOG: log }, async sync() { calls.splice(0, calls.length, ...(await readFile(log, 'utf8').catch(() => '')).split('\n').filter(Boolean).map(line => JSON.parse(line))); }, close: async () => {} };
}

async function imageServer(makeAgent, markdown) {
  const saved = Object.fromEntries(ENV_KEYS.map(key => [key, process.env[key]]));
  for (const key of ENV_KEYS) delete process.env[key];
  const tmp = await mkdtemp(path.join(process.env.TMPDIR ?? os.tmpdir(), 'wle-image-api-'));
  const calls = [];
  const agent = await makeAgent(calls, tmp);
  Object.assign(process.env, agent.env);
  const run = path.join(tmp, 'run'); await cp(fixture, run, { recursive: true });
  await mkdir(path.join(run, '05_final/images'), { recursive: true });
  await writeFile(path.join(run, '05_final/images/a.png'), PNG);
  await writeFile(path.join(run, 'editor-targets.json'), json({ targets: [{ id: 'image-sample', title: 'Image sample', medium: 'Synthetic', version: 'test', source: '05_final/image-sample.md' }] }));
  await writeFile(path.join(run, '05_final/image-sample.md'), markdown);
  const logFile = path.join(tmp, 'activity.jsonl');
  const server = await createEditorServer({ run, port: 0, activityLog: createActivityLog(logFile) });
  const origin = `http://127.0.0.1:${server.address().port}`;
  const api = (url, init = {}) => fetch(origin + url, { ...init, headers: { ...(init.body ? { 'content-type': 'application/json', origin } : {}), ...init.headers } });
  const draft = await (await api('/api/drafts/image-sample')).json();
  const ask = (fields = {}) => api('/api/edits', { method: 'POST', body: json({ target: 'image-sample', revision: draft.revision, image: { src: 'images/a.png', alt: '図', title: null }, occurrence: 1, context_before: 'Intro.', context_after: 'Last.', request: '説明を具体的に', ...fields }) });
  const result = async id => { for (let i = 0; i < 200; i++) { const value = await (await api(`/api/edits/${id}?target=image-sample`)).json(); if (!['queued', 'running'].includes(value.status)) return value; await new Promise(r => setTimeout(r, 20)); } assert.fail('timed out'); };
  const activity = async () => (await readFile(logFile, 'utf8').catch(() => '')).split('\n').filter(Boolean).map(line => JSON.parse(line));
  return { api, ask, result, draft, calls, agent, activity, async close() {
    await new Promise(r => server.close(r)); await agent.close();
    for (const key of ENV_KEYS) if (saved[key] === undefined) delete process.env[key]; else process.env[key] = saved[key];
    await rm(tmp, { recursive: true, force: true });
  } };
}

const MD = 'Intro.\n\n![図](images/a.png)\n\nLast.\n';

for (const [name, make, attached] of [['runs server', fakeRunsServer, false], ['anthropic', fakeAnthropic, true], ['claude', fakeClaude, true]]) {
  test(`image request round trip (${name}): ${attached ? 'the picture is attached' : 'text only'}, src never changes`, async () => {
    const app = await imageServer(make, MD);
    try {
      const started = await app.ask();
      assert.equal(started.status, 202);
      const session = await started.json();
      assert.equal(session.imageAttached, attached);
      const done = await app.result(session.id);
      assert.deepEqual(done, { status: 'completed', kind: 'image', action: 'update', alt: '夕方の川沿いの道', title: null, rationale: '写っているものを書きました。', imageAttached: attached, base_revision: app.draft.revision });
      await app.agent.sync?.();
      assert.equal(app.calls.length, 1);
      const [call] = app.calls;
      assert.match(call.text, /^Answer the request about one image/);
      assert.match(call.text, /Image file: images\/a\.png\nCurrent description: 図/);
      assert.match(call.text, attached ? /The image itself is attached\./ : /You cannot see the image/);
      assert.deepEqual(call.images.map(part => part.source), attached ? [{ type: 'base64', media_type: 'image/png', data: PNG.toString('base64') }] : []);
      if (name === 'anthropic') assert.deepEqual(call.order, ['image', 'text']);
      if (name === 'claude') { assert.ok(call.args.includes('--tools') && call.args[call.args.indexOf('--tools') + 1] === ''); assert.equal(call.args[call.args.indexOf('--output-format') + 1], 'stream-json'); }
      assert.deepEqual((await app.activity()).filter(row => row.event.startsWith('inline') || row.event === 'image_brief').map(row => [row.event, row.kind]), [['inline_start', 'image']]);
    } finally { await app.close(); }
  });
}

test('an image request is refused when it is not in the saved draft as often as asked, or its shape is wrong', async () => {
  const app = await imageServer(fakeRunsServer, MD);
  try {
    assert.equal((await app.ask({ image: { src: 'images/b.png', alt: '図', title: null } })).status, 409, 'another src');
    assert.equal((await app.ask({ image: { src: 'images/a.png', alt: '別の図', title: null } })).status, 409, 'another alt');
    assert.equal((await app.ask({ image: { src: 'images/a.png', alt: '図', title: 'T' } })).status, 409, 'another title');
    assert.equal((await app.ask({ occurrence: 2 })).status, 409, 'only one such image');
    assert.equal((await app.ask({ revision: 'old' })).status, 409);
    assert.equal((await app.ask({ quote: '図' })).status, 400, 'extra key');
    assert.equal((await app.ask({ image: { src: 'images/a.png', alt: '図' } })).status, 400, 'missing title');
    assert.equal(app.calls.length, 0, 'nothing reached the agent');
  } finally { await app.close(); }
});

test('two identical images: the second is found, a third is stale', async () => {
  const app = await imageServer(fakeRunsServer, 'A.\n\n![図](images/a.png)\n\nB.\n\n![図](images/a.png)\n');
  try {
    assert.equal((await app.ask({ occurrence: 2 })).status, 202);
    assert.equal((await app.ask({ occurrence: 3 })).status, 409);
  } finally { await app.close(); }
});

test('a remote image is asked about as text only and is never fetched', async () => {
  let hits = 0;
  const remote = http.createServer((req, res) => { hits++; res.writeHead(200, { 'content-type': 'image/png' }); res.end(PNG); });
  const port = await listen(remote);
  const src = `http://127.0.0.1:${port}/a.png`;
  const app = await imageServer(fakeAnthropic, `Intro.\n\n![図](${src})\n\nLast.\n`);
  try {
    const started = await app.ask({ image: { src, alt: '図', title: null } });
    assert.equal(started.status, 202);
    const session = await started.json();
    assert.equal(session.imageAttached, false);
    assert.equal((await app.result(session.id)).imageAttached, false);
    assert.deepEqual(app.calls[0].images, []);
    assert.equal(hits, 0);
  } finally { await app.close(); await new Promise(r => remote.close(r)); }
});

test('a brief answer is logged as image_brief without its words', async () => {
  const briefModel = async calls => {
    const server = http.createServer(async (req, res) => {
      const { messages } = JSON.parse(await readAll(req)); calls.push({ text: promptText(messages.at(-1).content), images: [] });
      res.writeHead(200, { 'content-type': 'application/json' }); res.end(json({ content: [{ type: 'text', text: json({ action: 'brief', brief: 'SECRET-BRIEF 矢印を足す', rationale: 'SECRET-WHY' }) }] }));
    });
    const port = await listen(server);
    return { env: { BRAGI_AGENT: 'anthropic', BRAGI_ANTHROPIC_API_KEY: 'fake', BRAGI_ANTHROPIC_BASE_URL: `http://127.0.0.1:${port}`, BRAGI_AGENT_MODEL: 'brief-model' }, close: () => new Promise(r => server.close(r)) };
  };
  const app = await imageServer(briefModel, MD);
  try {
    const done = await app.result((await (await app.ask({ request: '矢印を足して描き直したい' })).json()).id);
    assert.deepEqual({ action: done.action, brief: done.brief }, { action: 'brief', brief: 'SECRET-BRIEF 矢印を足す' });
    // Reading the same result again does not log it again.
    const again = (await (await app.ask()).json()).id;
    await app.result(again); await app.result(again);
    const rows = await app.activity();
    assert.deepEqual(rows.filter(row => ['inline_start', 'image_brief'].includes(row.event)).map(row => row.event), ['inline_start', 'image_brief', 'inline_start', 'image_brief']);
    assert.doesNotMatch(JSON.stringify(rows), /SECRET/);
    const draft = await (await app.api('/api/drafts/image-sample')).json();
    assert.deepEqual(draft.state.notes, [], 'a brief is never written into the notes');
    assert.equal(draft.state.markdown, MD);
  } finally { await app.close(); }
});

// ---- Bundles stay free of the editor --------------------------------------------------------------------------------

test('the server import graph (edits.mjs and everything server.mjs reaches) has no @tiptap import', async () => {
  const seen = new Set(), tiptap = [];
  const walk = async file => {
    if (seen.has(file)) return;
    seen.add(file);
    const source = await readFile(file, 'utf8');
    for (const [, spec] of source.matchAll(/(?:^|\n)\s*(?:import|export)\s[^'"]*?from\s+['"]([^'"]+)['"]/g)) {
      if (spec.startsWith('@tiptap/')) tiptap.push(`${path.relative(path.join(here, '..'), file)} -> ${spec}`);
      if (spec.startsWith('.')) await walk(path.resolve(path.dirname(file), spec));
    }
  };
  await walk(path.join(here, '../server.mjs'));
  assert.ok(seen.has(path.join(here, '../edits.mjs')) && seen.has(path.join(here, '../src/image-markdown.mjs')), 'the walk reached the image request code');
  assert.deepEqual(tiptap, []);
});
