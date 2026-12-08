import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readdir, readFile, writeFile, rm, realpath, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { parseDocument } from 'yaml';
import { parseFrontmatter, patchFrontmatter, splitFrontmatter, inferWorkspaceSchema } from '../frontmatter.mjs';
import { createEditorServer, splitFront } from '../server.mjs';
import { slugFor } from '../plain.mjs';

const here = import.meta.dirname;
const read = file => readFile(file, 'utf8');
const corpusDir = path.join(here, 'fixtures', 'corpus');
const formatsDir = path.join(here, 'fixtures', 'frontmatter');
const crlf = text => text.replace(/\r?\n/g, '\r\n');

async function samples() {
  const out = [];
  for (const dir of [corpusDir, formatsDir]) for (const name of (await readdir(dir)).sort()) if (name.endsWith('.md')) out.push({ name, raw: await read(path.join(dir, name)) });
  for (const name of ['zenn.md', 'astro.md', 'obsidian.md', 'hugo.md']) out.push({ name: `${name} (CRLF)`, raw: crlf(await read(path.join(formatsDir, name))) });
  return out;
}

const toJS = front => parseDocument(front.replace(/^---\r?\n/, '').replace(/\r?\n---[ \t]*(?:\r?\n)+$/, '')).toJS() ?? {};
// The lines of a block outside one field's lines.
const linesWithout = (front, lines) => front.split('\n').filter((_, i) => i + 1 < lines[0] || i + 1 > lines[1]);
// A different value of the same kind, for each editable field.
const another = field => ({
  boolean: () => !field.value,
  date: () => field.value.replace(/^\d{4}/, '1999'),
  list: () => [...field.value, 'added: tag, with comma'],
  string: () => `${field.value} — "edited" # not a comment`,
  multiline: () => `${field.value}more\n  indented line\n`,
}[field.kind]());

test('splitFrontmatter is the server split, and front + body is every sample byte for byte', async () => {
  assert.equal(splitFront, splitFrontmatter);
  for (const { name, raw } of await samples()) {
    const { front, body } = splitFrontmatter(raw);
    assert.equal(front + body, raw, name);
  }
});

test('no edit: every sample comes back as the very same string, and setting each field to its own value changes nothing', async () => {
  let checked = 0;
  for (const { name, raw } of await samples()) {
    const { front } = splitFrontmatter(raw);
    assert.equal(patchFrontmatter(front, {}), front, name);
    const parsed = parseFrontmatter(front);
    const same = Object.fromEntries(parsed.fields.filter(f => f.editable && !f.empty).map(f => [f.key, f.value]));
    assert.equal(patchFrontmatter(front, { set: same }), front, name);
    if (front) checked++;
  }
  assert.ok(checked >= 10, `front matter samples checked: ${checked}`);
});

test('one key changed: every other line (comments, quotes, order, nested values, CRLF) is kept byte for byte', async () => {
  let edits = 0;
  for (const { name, raw } of await samples()) {
    const { front } = splitFrontmatter(raw);
    const parsed = parseFrontmatter(front);
    if (parsed.status !== 'ok') continue;
    for (const field of parsed.fields.filter(f => f.editable && !f.empty)) {
      const value = another(field);
      const next = patchFrontmatter(front, { set: { [field.key]: value } });
      const after = parseFrontmatter(next);
      const changed = after.fields.find(f => f.key === field.key);
      assert.deepEqual(changed.value, value, `${name} ${field.key}`);
      assert.deepEqual(linesWithout(next, changed.lines), linesWithout(front, field.lines), `${name} ${field.key}: other lines`);
      assert.deepEqual(after.fields.map(f => f.key), parsed.fields.map(f => f.key), `${name} ${field.key}: key order`);
      const before = toJS(front), now = toJS(next);
      for (const key of Object.keys(before)) if (key !== field.key) assert.deepEqual(now[key], before[key], `${name} ${field.key}: ${key} untouched`);
      if (front.includes('\r\n')) assert.doesNotMatch(next.replace(/\r\n/g, ''), /\n/, `${name} ${field.key}: CRLF kept`);
      edits++;
    }
  }
  assert.ok(edits >= 25, `edits checked: ${edits}`);
});

test('kinds are inferred from the values already there', async () => {
  const kinds = async file => Object.fromEntries(parseFrontmatter(splitFrontmatter(await read(path.join(formatsDir, file))).front).fields.map(f => [f.key, f.editable ? f.kind : `readonly:${f.reason}`]));
  assert.deepEqual(await kinds('zenn.md'), { title: 'string', emoji: 'string', type: 'string', topics: 'list', published: 'boolean' });
  assert.deepEqual(await kinds('astro.md'), { title: 'string', description: 'string', pubDate: 'date', updatedDate: 'date', heroImage: 'string', draft: 'boolean', tags: 'list', author: 'readonly:nested' });
  assert.deepEqual(await kinds('obsidian.md'), { aliases: 'list', tags: 'list', created: 'date', cssclasses: 'list', summary: 'multiline', folded: 'multiline', base: 'readonly:anchor', copy: 'readonly:anchor' });
  assert.deepEqual(await kinds('hugo.md'), { title: 'string', weight: 'string', categories: 'readonly:nested', series: 'list', menu: 'readonly:nested' });
});

test('array and quote styles stay as they were: flow stays flow, block stays block, unchanged items keep their quotes', () => {
  assert.equal(patchFrontmatter("---\nq: ['a', 'b']\n---\n", { set: { q: ['a', 'b', 'c'] } }), "---\nq: ['a', 'b', 'c']\n---\n");
  const front = "---\nflow: ['a', \"b\"]\nblock:\n- x\n- 'y'\ntitle: 'single'\nname: \"double\"\n---\n";
  const next = patchFrontmatter(front, { set: { flow: ['a', 'b', 'c'], block: ['x', 'y', 'z'], title: "it's", name: 'a "q"' } });
  assert.equal(next, "---\nflow: ['a', \"b\", c]\nblock:\n- x\n- 'y'\n- z\ntitle: 'it''s'\nname: \"a \\\"q\\\"\"\n---\n");
  assert.equal(patchFrontmatter(front, { set: { block: [] } }), "---\nflow: ['a', \"b\"]\nblock: []\ntitle: 'single'\nname: \"double\"\n---\n");
});

test('plain values are quoted only when YAML would read them as something else', () => {
  const front = '---\ntitle: plain\n---\n';
  const set = value => toJS(patchFrontmatter(front, { set: { title: value } })).title;
  for (const value of ['true', '123', 'null', '~', 'a: b', 'a #b', '- x', '[x]', '{x}', '*alias', '&anchor', '!tag', '@at', '`tick', '%pct', "'q'", '"dq"', '  lead', 'trail  ', '---', '...', '日本語 タイトル', '絵文字 📝', ''])
    assert.equal(set(value), value, JSON.stringify(value));
  assert.equal(patchFrontmatter(front, { set: { title: 'simple words' } }), '---\ntitle: simple words\n---\n');
});

test('numbers stay numbers when edited as numbers', () => {
  assert.equal(patchFrontmatter('---\nweight: 10\n---\n', { set: { weight: '20' } }), '---\nweight: 20\n---\n');
  assert.equal(toJS(patchFrontmatter('---\nweight: 10\n---\n', { set: { weight: 'heavy' } })).weight, 'heavy');
});

test('multiline values keep their block style and indentation; folded text reads back the same', () => {
  const front = '---\nsummary: |\n    one\n    two\nfold: >\n  a\n  b\nafter: x\n---\n';
  const next = patchFrontmatter(front, { set: { summary: 'uno\n\ndos\n', fold: 'p1\np2\n\np3\n' } });
  const js = toJS(next);
  assert.equal(js.summary, 'uno\n\ndos\n');
  assert.equal(js.fold, 'p1\np2\n\np3\n');
  assert.match(next, /^summary: \|\n {4}uno\n\n {4}dos\n/m);
  assert.match(next, /^fold: >\n/m);
  assert.match(next, /\nafter: x\n---\n$/);
});

test('a value that holds a delimiter line cannot end the block early', () => {
  const front = '---\nsummary: |\n  x\ntitle: t\n---\n';
  const next = patchFrontmatter(front, { set: { summary: 'a\n---\nb\n', title: '--- x' } });
  const { front: split, body } = splitFrontmatter(next + 'Body\n');
  assert.equal(split, next);
  assert.equal(body, 'Body\n');
  assert.equal(toJS(next).summary, 'a\n---\nb\n');
  assert.throws(() => patchFrontmatter(front, { set: { title: 'a\n---\nb' } }), { status: 400 });
});

test('unreadable YAML and duplicate keys are read-only as a whole; patching them is refused', async () => {
  for (const file of ['broken.md', 'duplicate.md']) {
    const { front } = splitFrontmatter(await read(path.join(formatsDir, file)));
    const parsed = parseFrontmatter(front);
    assert.equal(parsed.status, 'invalid', file);
    assert.equal(parsed.fields.length, 0);
    assert.equal(patchFrontmatter(front, {}), front);
    assert.throws(() => patchFrontmatter(front, { set: { title: 'x' } }), { status: 409 }, file);
    assert.throws(() => patchFrontmatter(front, { add: [{ key: 'x', kind: 'string', value: 'y' }] }), { status: 409 }, file);
  }
  for (const front of ['---\n- a\n- b\n---\n', '---\n{a: 1}\n---\n', '---\njust text\n---\n', '---\n!!map\na: 1\n---\n']) assert.equal(parseFrontmatter(front).status, 'invalid', front);
});

test('nested values, anchors, aliases, tags and commented lists are read-only and refuse writes', async () => {
  const front = '---\nauthor:\n  name: T\nbase: &b x\nref: *b\ntagged: !!str 12\nlist:\n  - a # why\n  - b\npeople:\n  - name: a\ntitle: t\n---\n';
  const parsed = parseFrontmatter(front);
  for (const key of ['author', 'base', 'ref', 'tagged', 'list', 'people']) {
    const field = parsed.fields.find(f => f.key === key);
    assert.equal(field.editable, false, key);
    assert.equal(field.kind, 'complex', key);
    assert.throws(() => patchFrontmatter(front, { set: { [key]: 'x' } }), { status: 409 }, key);
    assert.throws(() => patchFrontmatter(front, { remove: [key] }), { status: 409 }, key);
  }
  const next = patchFrontmatter(front, { set: { title: 'u' } });
  assert.equal(next, front.replace('title: t', 'title: u'));
  assert.equal(parseFrontmatter('---\ndesc: | # note\n  x\n---\n').fields[0].editable, false);
});

test('only safe key names: injection, delimiters and prototype keys are refused before anything is written', () => {
  const front = '---\ntitle: t\n---\n';
  for (const key of ['a: b', 'x\ny', '---', 'a b', '', '__proto__', 'ü', 'k#', 'a'.repeat(65)]) {
    assert.throws(() => patchFrontmatter(front, { add: [{ key, kind: 'string', value: 'v' }] }), { status: 400 }, JSON.stringify(key));
    assert.throws(() => patchFrontmatter(front, { set: { [key]: 'v' } }), { status: 400 }, JSON.stringify(key));
  }
  assert.throws(() => patchFrontmatter(front, JSON.parse('{"set":{"__proto__":"x"}}')), { status: 400 });
  assert.equal(toJS(patchFrontmatter(front, { add: [{ key: 'constructor', kind: 'string', value: 'v' }] })).constructor, 'v');
  assert.throws(() => patchFrontmatter(front, { set: { title: 42 } }), { status: 400 });
  assert.throws(() => patchFrontmatter(front, { add: [{ key: 'tags', kind: 'list', value: ['a\nb'] }] }), { status: 400 });
  assert.throws(() => patchFrontmatter(front, { add: [{ key: 'title', kind: 'string', value: 'dup' }] }), { status: 409 });
});

test('adding and removing keys: appended at the end in the block\'s line ending; a new block is created at the top', () => {
  const front = '---\r\n# keep\r\ntitle: t\r\ntags: [a]\r\n---\r\n\r\n';
  const next = patchFrontmatter(front, { remove: ['tags'], add: [{ key: 'draft', kind: 'boolean', value: true }, { key: 'topics', kind: 'list', value: ['x', 'y'] }, { key: 'date', kind: 'date', value: '2026-12-08' }] });
  assert.equal(next, '---\r\n# keep\r\ntitle: t\r\ndraft: true\r\ntopics: [x, y]\r\ndate: 2026-12-08\r\n---\r\n\r\n');
  const created = patchFrontmatter('', { add: [{ key: 'title', kind: 'string', value: 'New: one' }] });
  assert.equal(created, '---\ntitle: "New: one"\n---\n\n');
  assert.equal(splitFrontmatter(created + '# Body\n').body, '# Body\n');
  assert.equal(patchFrontmatter('', {}), '');
  assert.equal(patchFrontmatter('', { remove: ['missing'] }), '', 'removing nothing creates nothing');
  assert.equal(patchFrontmatter(front, { remove: ['missing'] }), front);
  const emptied = patchFrontmatter('---\na: 1\n---\n', { remove: ['a'] });
  assert.equal(emptied, '---\n\n---\n');
  assert.equal(parseFrontmatter(emptied).status, 'ok');
});

test('an empty value takes the kind the workspace uses for that key and is written in place', () => {
  const front = '---\ntags:\ntitle: t # c\nnote: ~\n---\n';
  const parsed = parseFrontmatter(front, { hints: { tags: 'list' } });
  assert.deepEqual(parsed.fields.map(f => [f.key, f.kind, f.empty ?? false]), [['tags', 'list', true], ['title', 'string', false], ['note', 'string', true]]);
  assert.equal(patchFrontmatter(front, { set: { tags: ['a', 'b'], note: 'n' } }), '---\ntags: [a, b]\ntitle: t # c\nnote: n\n---\n');
  assert.equal(patchFrontmatter(front, { set: { tags: [], note: '' } }), front);
});

test('a key that is not a scalar stays read-only and never stands in for a key named "undefined"', () => {
  for (const front of ['---\nundefined: c\n[1, 2]: a\n---\n', '---\n[1, 2]: a\nundefined: c\n---\n', '---\n{a: 1}: b\nundefined: c\n? [x]\n: d\n---\n']) {
    const keys = parseFrontmatter(front).fields;
    assert.deepEqual(keys.filter(f => f.editable).map(f => f.key), ['undefined']);
    const edited = patchFrontmatter(front, { set: { undefined: 'y' } });
    assert.equal(edited, front.replace('undefined: c', 'undefined: y'));
    assert.equal(patchFrontmatter(front, { remove: ['undefined'] }), front.replace('undefined: c\n', ''));
  }
});

test('a boolean keeps the line around it, alone, indented, commented and before a blank line', () => {
  for (const [inner, out] of [
    ['draft: true\n', 'draft: false\n'],
    ['draft:\n  true\nx: 1\n', 'draft:\n  false\nx: 1\n'],
    ['draft: true # c\n', 'draft: false # c\n'],
    ['draft: True\n\n# c\n', 'draft: false\n\n# c\n'],
  ]) assert.equal(patchFrontmatter(`---\n${inner}---\n`, { set: { draft: false } }), `---\n${out}---\n`);
});

test('workspace inference counts keys, their usual kind, and the list values used most', async () => {
  const tmp = await realpath(await mkdtemp(path.join(os.tmpdir(), 'bragi-fm-infer-')));
  try {
    await writeFile(path.join(tmp, 'a.md'), '---\ntitle: A\ntags: [yaml, cms]\npublished: true\n---\nx');
    await writeFile(path.join(tmp, 'b.md'), '---\ntitle: B\ntags:\n  - yaml\npublished: false\ndate: 2026-01-01\nauthor:\n  name: x\n---\nx');
    await writeFile(path.join(tmp, 'c.md'), '---\ntitle: C\ntags: [editor]\n---\nx');
    await writeFile(path.join(tmp, 'broken.md'), '---\ntitle: [\n---\nx');
    await writeFile(path.join(tmp, 'none.md'), '# No front matter');
    await writeFile(path.join(tmp, 'skip.txt'), '---\nignored: true\n---\n');
    const schema = await inferWorkspaceSchema(tmp, ['a.md', 'b.md', 'c.md', 'broken.md', 'none.md', 'skip.txt', 'missing.md']);
    assert.equal(schema.sampled, 5);
    assert.deepEqual(schema.keys, [{ key: 'tags', count: 3, kind: 'list' }, { key: 'title', count: 3, kind: 'string' }, { key: 'published', count: 2, kind: 'boolean' }, { key: 'date', count: 1, kind: 'date' }]);
    assert.deepEqual(schema.values.tags, ['yaml', 'cms', 'editor']);
    const many = Array.from({ length: 100 }, (_, i) => `n${String(i).padStart(3, '0')}.md`);
    for (const name of many) await writeFile(path.join(tmp, name), i(name));
    const spread = await inferWorkspaceSchema(tmp, many, { limit: 10 });
    assert.equal(spread.sampled, 10);
    assert.deepEqual(spread.keys.map(k => k.key).sort(), ['early', 'late'].sort());
  } finally { await rm(tmp, { recursive: true, force: true }); }
  function i(name) { return Number(name.slice(1, 4)) < 50 ? '---\nearly: x\n---\n' : '---\nlate: y\n---\n'; }
});

// The server: a plain folder, so finishing writes the writer's own file.
const runKey = rel => Buffer.from(rel, 'utf8').toString('base64url');
const baseOf = (file, n = 1) => `/r/${runKey(`${slugFor(file)}/v${n}`)}`;

async function plain(files, run) {
  const tmp = await realpath(await mkdtemp(path.join(os.tmpdir(), 'bragi-fm-')));
  const root = path.join(tmp, 'notes');
  await mkdir(root);
  for (const [name, text] of Object.entries(files)) await writeFile(path.join(root, name), text);
  const server = await createEditorServer({ port: 0, github: null, taskNotesDir: null, distill: null, draftsRoot: path.join(root, '.bragi', 'runs'), ledgerDir: path.join(root, '.bragi', 'ledger'), plainRoot: root });
  const origin = `http://127.0.0.1:${server.address().port}`;
  const api = (url, init = {}) => fetch(origin + url, { ...init, headers: { ...(init.body ? { 'content-type': 'application/json', origin } : {}), ...init.headers } });
  const get = async url => (await api(url)).json();
  const post = (url, body = {}) => api(url, { method: 'POST', body: JSON.stringify(body) });
  const put = (url, markdown, baseRevision, notes = []) => api(url, { method: 'PUT', body: JSON.stringify({ state: { markdown, notes }, baseRevision }) });
  const draftDir = file => path.join(root, '.bragi', 'runs', slugFor(file), 'v1', '05_final', 'editor', 'text');
  try { await run({ root, api, get, post, put, draftDir }); } finally { await new Promise(resolve => server.close(resolve)); await rm(tmp, { recursive: true, force: true }); }
}

const ARTICLE = '---\n# 公開設定\ntitle: "川沿い"\ntags: [walk, river]\npublished: false\nauthor:\n  name: T\n---\n\n# 川沿い\n\n夕方の道。\n';

test('front matter edit, then a body edit, then finish: both reach the writer\'s file; the old front matter never comes back', () => plain({ 'post.md': ARTICLE, 'other.md': '---\ntags: [river, city]\npublished: true\ndate: 2026-01-01\n---\nx\n' }, async ({ root, get, post, put, draftDir }) => {
  const base = baseOf('post.md');
  const opened = await get(`${base}/api/drafts/text`);
  assert.equal((await get(`${base}/api/drafts/text/frontmatter`)).workspace, null, 'closed: no workspace read');
  const fm = await get(`${base}/api/drafts/text/frontmatter?workspace=1`);
  assert.equal(fm.status, 'ok');
  assert.equal(fm.finished, false);
  assert.deepEqual(fm.fields.map(f => [f.key, f.kind, f.editable]), [['title', 'string', true], ['tags', 'list', true], ['published', 'boolean', true], ['author', 'complex', false]]);
  assert.ok(fm.workspace.keys.some(k => k.key === 'date' && k.kind === 'date'));
  assert.deepEqual(fm.workspace.values.tags.slice(0, 1), ['river']);

  const saved = await post(`${base}/api/drafts/text/frontmatter`, { baseRevision: fm.revision, set: { published: true, tags: ['walk', 'river', 'evening'] } });
  assert.equal(saved.status, 200);
  const after = await saved.json();
  assert.deepEqual(after.fields.find(f => f.key === 'tags').value, ['walk', 'river', 'evening']);
  assert.equal(await read(path.join(root, 'post.md')), ARTICLE, 'the writer\'s file is untouched until finish');

  // The text's revision names the text: a front matter edit does not turn the next body save into a conflict.
  const draft = await get(`${base}/api/drafts/text`);
  assert.equal(draft.revision, opened.revision);
  const body = draft.state.markdown.replace('夕方の道。', '夕方の川沿いの道。');
  const bodySaved = await put(`${base}/api/drafts/text`, body, draft.revision);
  assert.equal(bodySaved.status, 200);
  const stored = await read(path.join(draftDir('post.md'), 'nat-final.md'));
  assert.ok(stored.includes('published: true') && stored.includes('[walk, river, evening]'), stored);

  // A second front matter edit after the body was saved keeps the body.
  const again = await post(`${base}/api/drafts/text/frontmatter`, { baseRevision: after.revision, set: { title: '川沿いの帰り道' } });
  assert.equal(again.status, 200);
  assert.ok((await read(path.join(draftDir('post.md'), 'nat-final.md'))).endsWith('夕方の川沿いの道。\n'));

  const finished = await post(`${base}/api/drafts/text/finish`, { baseRevision: (await bodySaved.json()).revision });
  assert.equal(finished.status, 200);
  const written = await read(path.join(root, 'post.md'));
  assert.equal(written, ARTICLE.replace('"川沿い"', '"川沿いの帰り道"').replace('[walk, river]', '[walk, river, evening]').replace('published: false', 'published: true').replace('夕方の道。', '夕方の川沿いの道。'));

  const refused = await post(`${base}/api/drafts/text/frontmatter`, { baseRevision: (await get(`${base}/api/drafts/text/frontmatter`)).revision, set: { title: 'late' } });
  assert.equal(refused.status, 409);
  assert.equal(await read(path.join(root, 'post.md')), written);
  assert.equal((await get(`${base}/api/drafts/text/frontmatter`)).finished, true);
}));

test('a body edit first, then front matter, then more body, then finish: the save keeps the edited front matter', () => plain({ 'post.md': ARTICLE }, async ({ root, get, post, put }) => {
  const base = baseOf('post.md');
  let draft = await get(`${base}/api/drafts/text`);
  let saved = await (await put(`${base}/api/drafts/text`, draft.state.markdown + '\n一。\n', draft.revision)).json();
  const fm = await get(`${base}/api/drafts/text/frontmatter`);
  assert.equal((await post(`${base}/api/drafts/text/frontmatter`, { baseRevision: fm.revision, set: { title: '新題' }, add: [{ key: 'emoji', kind: 'string', value: '🌇' }] })).status, 200);
  draft = await get(`${base}/api/drafts/text`);
  assert.equal(draft.revision, saved.revision);
  saved = await (await put(`${base}/api/drafts/text`, draft.state.markdown + '\n二。\n', draft.revision)).json();
  assert.equal((await post(`${base}/api/drafts/text/finish`, { baseRevision: saved.revision })).status, 200);
  const written = await read(path.join(root, 'post.md'));
  assert.ok(written.startsWith('---\n# 公開設定\ntitle: "新題"\ntags: [walk, river]\npublished: false\nauthor:\n  name: T\nemoji: 🌇\n---\n\n# 川沿い'), written);
  assert.ok(written.endsWith('一。\n\n二。\n'), written);
}));

test('a front matter edit alone is finished with the text unchanged and written back', () => plain({ 'post.md': ARTICLE }, async ({ root, get, post }) => {
  const base = baseOf('post.md');
  const fm = await get(`${base}/api/drafts/text/frontmatter`);
  assert.equal((await post(`${base}/api/drafts/text/frontmatter`, { baseRevision: fm.revision, set: { published: true } })).status, 200);
  const draft = await get(`${base}/api/drafts/text`);
  const done = await post(`${base}/api/drafts/text/finish`, { baseRevision: draft.revision });
  assert.equal(done.status, 200);
  assert.equal((await done.json()).unchanged, false);
  assert.equal(await read(path.join(root, 'post.md')), ARTICLE.replace('published: false', 'published: true'));
}));

test('an article with no front matter gets one added at the top; its text is kept byte for byte', () => plain({ 'bare.md': '# Bare\r\n\r\nText.\r\n' }, async ({ root, get, post }) => {
  const base = baseOf('bare.md');
  const fm = await get(`${base}/api/drafts/text/frontmatter`);
  assert.equal(fm.status, 'none');
  assert.equal((await post(`${base}/api/drafts/text/frontmatter`, { baseRevision: fm.revision, add: [{ key: 'title', kind: 'string', value: 'Bare' }] })).status, 200);
  const draft = await get(`${base}/api/drafts/text`);
  assert.equal(draft.state.markdown, '# Bare\r\n\r\nText.\r\n');
  assert.equal((await post(`${base}/api/drafts/text/finish`, { baseRevision: draft.revision })).status, 200);
  assert.equal(await read(path.join(root, 'bare.md')), '---\r\ntitle: Bare\r\n---\r\n\r\n# Bare\r\n\r\nText.\r\n');
}));

for (const [name, eol] of [['LF', '\n'], ['CRLF', '\r\n']]) {
  test(`a text that starts with a blank line (${name}): adding front matter, editing it, saving and finishing never turn into a conflict`, () => {
    const text = `${eol}# Title${eol}${eol}body${eol}`;
    return plain({ 'lead.md': text }, async ({ root, get, post, put }) => {
      const base = baseOf('lead.md');
      const opened = await get(`${base}/api/drafts/text`);
      const fm = await get(`${base}/api/drafts/text/frontmatter`);
      const added = await post(`${base}/api/drafts/text/frontmatter`, { baseRevision: fm.revision, add: [{ key: 'title', kind: 'string', value: 'A' }] });
      assert.equal(added.status, 200);
      const first = await added.json();
      const edited = await post(`${base}/api/drafts/text/frontmatter`, { baseRevision: first.revision, set: { title: 'B' } });
      assert.equal(edited.status, 200, 'the second edit, on the revision the first answered, is not a conflict');
      const second = await edited.json();
      assert.equal((await get(`${base}/api/drafts/text/frontmatter`)).revision, second.revision);
      const draft = await get(`${base}/api/drafts/text`);
      assert.equal(draft.state.markdown, text, 'the text keeps its leading blank line');
      assert.equal(draft.revision, opened.revision);
      const saved = await put(`${base}/api/drafts/text`, draft.state.markdown.replace('body', 'body two'), draft.revision);
      assert.equal(saved.status, 200);
      const savedRevision = (await saved.json()).revision;
      assert.equal((await get(`${base}/api/drafts/text`)).revision, savedRevision);
      assert.equal((await get(`${base}/api/drafts/text/frontmatter`)).revision, second.revision, 'a save keeps the front matter as the drawer knows it');
      assert.equal((await post(`${base}/api/drafts/text/frontmatter`, { baseRevision: second.revision, set: { title: 'C' } })).status, 200);
      assert.equal((await post(`${base}/api/drafts/text/finish`, { baseRevision: savedRevision })).status, 200);
      assert.equal(await read(path.join(root, 'lead.md')), `---${eol}title: C${eol}---${eol}${eol}` + text.replace('body', 'body two'));
    });
  });
}

test('saving a text that starts with a blank line under front matter leaves the drawer\'s revision good', () => plain({ 'post.md': ARTICLE }, async ({ root, get, post, put }) => {
  const base = baseOf('post.md');
  const fm = await get(`${base}/api/drafts/text/frontmatter`);
  const draft = await get(`${base}/api/drafts/text`);
  const saved = await put(`${base}/api/drafts/text`, '\n' + draft.state.markdown, draft.revision);
  assert.equal(saved.status, 200);
  const savedRevision = (await saved.json()).revision;
  assert.equal((await get(`${base}/api/drafts/text`)).state.markdown, '\n' + draft.state.markdown);
  assert.equal((await post(`${base}/api/drafts/text/frontmatter`, { baseRevision: fm.revision, set: { published: true } })).status, 200);
  assert.equal((await get(`${base}/api/drafts/text`)).revision, savedRevision);
  assert.equal((await post(`${base}/api/drafts/text/finish`, { baseRevision: savedRevision })).status, 200);
  assert.equal(await read(path.join(root, 'post.md')), ARTICLE.replace('published: false', 'published: true').replace('---\n\n#', '---\n\n\n#'));
}));

test('opening and reading front matter writes nothing; stale, read-only and invalid changes write nothing', () => plain({ 'post.md': ARTICLE, 'broken.md': '---\ntitle: [\n---\n\nBody.\n' }, async ({ root, get, post, draftDir }) => {
  const base = baseOf('post.md');
  const fm = await get(`${base}/api/drafts/text/frontmatter`);
  await get(`${base}/api/drafts/text`);
  await assert.rejects(stat(path.join(draftDir('post.md'), 'nat-final.md')), { code: 'ENOENT' });
  assert.equal((await post(`${base}/api/drafts/text/frontmatter`, { baseRevision: fm.revision, set: { title: '川沿い' } })).status, 200);
  await assert.rejects(stat(path.join(draftDir('post.md'), 'nat-final.md')), { code: 'ENOENT' }, 'an unchanged value is not a write');
  const stale = await post(`${base}/api/drafts/text/frontmatter`, { baseRevision: 'nope', set: { title: 'x' } });
  assert.equal(stale.status, 409);
  assert.equal((await stale.json()).frontmatter.revision, fm.revision);
  assert.equal((await post(`${base}/api/drafts/text/frontmatter`, { baseRevision: fm.revision, set: { author: 'x' } })).status, 409);
  assert.equal((await post(`${base}/api/drafts/text/frontmatter`, { baseRevision: fm.revision, add: [{ key: 'a: b', kind: 'string', value: 'x' }] })).status, 400);
  await assert.rejects(stat(path.join(draftDir('post.md'), 'nat-final.md')), { code: 'ENOENT' });

  const broken = baseOf('broken.md');
  const bad = await get(`${broken}/api/drafts/text/frontmatter`);
  assert.equal(bad.status, 'invalid');
  assert.equal((await post(`${broken}/api/drafts/text/frontmatter`, { baseRevision: bad.revision, set: { title: 'x' } })).status, 409);
  await assert.rejects(stat(path.join(draftDir('broken.md'), 'nat-final.md')), { code: 'ENOENT' });
  assert.equal(await read(path.join(root, 'post.md')), ARTICLE);
}));

test('random edits (seeded): every result splits the same way, reads back the intended value, and leaves every other key alone', () => {
  const pieces = ['a', 'b', ' ', ':', '#', '-', '"', "'", '\\', '[', ']', '{', '}', ',', '&', '*', '!', '|', '>', '%', '@', '`', '?', '\t', '日', '📝', '---', '...', '0', '1.5', 'true', 'null', '~', ' ', '\n'];
  let seed = 20261208;
  const rnd = n => (seed = (seed * 1103515245 + 12345) % 2147483648) % n;
  const text = lines => Array.from({ length: rnd(8) }, () => pieces[rnd(pieces.length)]).join('').replace(lines ? /$^/ : /[\r\n]/g, '');
  const fronts = ['---\ntitle: x # c\ntags: [a, "b"]\nblock:\n  - a\nlit: |\n  x\nfold: >\n  y\nq: \'s\'\nn: 3\nempty:\nnested:\n  k: v\n---\n', crlf('---\ntitle: x\nlit: |-\n    x\nblock:\n- a\n---\n')];
  for (let i = 0; i < 3000; i++) {
    const front = fronts[rnd(fronts.length)];
    const editable = parseFrontmatter(front).fields.filter(f => f.editable);
    const field = editable[rnd(editable.length)];
    const value = field.kind === 'list' ? Array.from({ length: rnd(4) }, () => text(false)) : text(field.kind === 'multiline');
    if (field.kind === 'list' && value.some(item => item === '')) continue;
    const next = patchFrontmatter(front, { set: { [field.key]: value } });
    assert.equal(splitFrontmatter(next + 'Body').front, next, JSON.stringify(value));
    const before = toJS(front), now = toJS(next);
    const got = now[field.key];
    if (field.empty && (value === '' || (Array.isArray(value) && value.length === 0))) assert.equal(next, front);
    else assert.deepEqual(Array.isArray(got) ? got.map(String) : typeof got === 'number' ? String(got) : got, value, `${field.key} ${JSON.stringify(value)}`);
    for (const key of Object.keys(before)) if (key !== field.key) assert.deepEqual(now[key], before[key], key);
  }
});

// Round 5: what the merge gate found on 4e9250c. Each test fails on 4e9250c.
test('a multiline field added empty is written as a block scalar, reads back as multiline, and takes lines', () => {
  for (const [front, eol] of [['---\ntitle: t\n---\n\n', '\n'], [crlf('---\ntitle: t\n---\n\n'), '\r\n'], ['', '\n']]) {
    const added = patchFrontmatter(front, { add: [{ key: 'summary', kind: 'multiline', value: '' }] });
    const field = parseFrontmatter(added).fields.find(f => f.key === 'summary');
    assert.deepEqual([field.kind, field.value, field.editable], ['multiline', '', true], added);
    const edited = patchFrontmatter(added, { set: { summary: 'line1\nline2' } });
    assert.ok(edited.includes(`summary: |-${eol}  line1${eol}  line2${eol}`), JSON.stringify(edited));
    const again = parseFrontmatter(edited).fields.find(f => f.key === 'summary');
    assert.deepEqual([again.kind, again.value, again.editable], ['multiline', 'line1\nline2', true]);
    assert.equal(patchFrontmatter(edited, { set: { summary: 'line1\nline2' } }), edited, 'the same text again changes nothing');
    assert.equal(toJS(edited).title, front ? 't' : undefined);
  }
  const lines = patchFrontmatter('---\na: 1\n---\n', { add: [{ key: 'note', kind: 'multiline', value: 'x\ny' }] });
  assert.equal(lines, '---\na: 1\nnote: |-\n  x\n  y\n---\n');
  assert.equal(parseFrontmatter(lines).fields.find(f => f.key === 'note').kind, 'multiline');
});

test('an empty value with a comment after it is read-only, so the comment is never lost', () => {
  const front = '---\nnote: # keep this\ntitle: t\n---\n';
  const note = parseFrontmatter(front).fields.find(f => f.key === 'note');
  assert.equal(note.editable, false);
  assert.throws(() => patchFrontmatter(front, { set: { note: 'x' } }), { status: 409 });
  assert.equal(parseFrontmatter('---\nnote:\n---\n').fields[0].editable, true);
});
