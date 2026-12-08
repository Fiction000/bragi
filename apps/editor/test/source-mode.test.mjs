import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createSourceSession, parseSourceEdit, validateRawFrontmatter } from '../src/source-mode.mjs';
import { createEditorServer } from '../server.mjs';
import { slugFor } from '../plain.mjs';

const RICH_FRONT = [
  '---',
  '# Keep this comment byte-for-byte',
  'title: "川沿いの帰り道"',
  'topics: ["walk", "river"]',
  'published: false # still drafting',
  '---',
  '',
  '',
].join('\n');

const RICH_BODY = [
  '# 川沿いの帰り道',
  '',
  '夕方の道を歩く[^1]。',
  '',
  '> [!NOTE]',
  '> コールアウトもそのまま保つ。',
  '',
  '<div class="embed"><span>raw html</span></div>',
  '',
  '| 項目 | 値 |',
  '| --- | --- |',
  '| 時間 | 18:00 |',
  '',
  '[^1]: 脚注の本文。',
  '',
].join('\n');

test('source-mode: unedited round-trip is byte-identical for LF and CRLF files', () => {
  const lf = createSourceSession(RICH_FRONT, RICH_BODY);
  const resLf = parseSourceEdit(lf.text, { originalFront: lf.entryFront, originalBody: lf.entryBody, hadCrlf: lf.hadCrlf });
  assert.equal(resLf.ok, true);
  assert.equal(resLf.changed, false);
  assert.equal(resLf.frontChanged, false);
  assert.equal(resLf.bodyChanged, false);
  assert.equal(resLf.front, RICH_FRONT);
  assert.equal(resLf.body, RICH_BODY);

  const crlfFront = RICH_FRONT.replace(/\n/g, '\r\n');
  const crlfBody = RICH_BODY.replace(/\n/g, '\r\n');
  const crlf = createSourceSession(crlfFront, crlfBody);
  assert.equal(crlf.hadCrlf, true);
  // Textarea normalizes CRLF to LF; unchanged display text must still report changed: false and exact CRLF bytes.
  assert.equal(crlf.text.includes('\r'), false);
  const resCrlf = parseSourceEdit(crlf.text, { originalFront: crlf.entryFront, originalBody: crlf.entryBody, hadCrlf: crlf.hadCrlf });
  assert.equal(resCrlf.ok, true);
  assert.equal(resCrlf.changed, false);
  assert.equal(resCrlf.front, crlfFront);
  assert.equal(resCrlf.body, crlfBody);
});

test('source-mode: editing body only preserves untouched front matter byte-for-byte (even invalid YAML)', () => {
  const weirdFront = '---\ntitle: [unclosed # pre-existing broken yaml\n---\n\n';
  const session = createSourceSession(weirdFront, RICH_BODY);
  const edited = session.text.replace('夕方の道を歩く', '川沿いの道を歩く');
  const res = parseSourceEdit(edited, { originalFront: session.entryFront, originalBody: session.entryBody, hadCrlf: session.hadCrlf });
  assert.equal(res.ok, true);
  assert.equal(res.frontChanged, false);
  assert.equal(res.bodyChanged, true);
  assert.equal(res.front, weirdFront);
  assert.match(res.body, /川沿いの道を歩く/);
});

test('source-mode: editing front matter only preserves untouched body byte-for-byte', () => {
  const crlfFront = RICH_FRONT.replace(/\n/g, '\r\n');
  const crlfBody = RICH_BODY.replace(/\n/g, '\r\n');
  const session = createSourceSession(crlfFront, crlfBody);
  const edited = session.text.replace('published: false', 'published: true');
  const res = parseSourceEdit(edited, { originalFront: session.entryFront, originalBody: session.entryBody, hadCrlf: session.hadCrlf });
  assert.equal(res.ok, true);
  assert.equal(res.frontChanged, true);
  assert.equal(res.bodyChanged, false);
  assert.equal(res.body, crlfBody);
  assert.equal(res.front.includes('\r\n'), true);
  assert.match(res.front, /published: true # still drafting/);
});

test('source-mode: rejects broken YAML, duplicate keys, non-mapping, and unclosed front matter', () => {
  const session = createSourceSession(RICH_FRONT, RICH_BODY);

  const brokenYaml = parseSourceEdit(session.text.replace('topics: ["walk", "river"]', 'topics: ["walk",'), {
    originalFront: session.entryFront, originalBody: session.entryBody, hadCrlf: false,
  });
  assert.equal(brokenYaml.ok, false);
  assert.equal(brokenYaml.error.code, 'invalid_yaml');
  assert.ok(brokenYaml.error.line >= 2);

  const dupKey = parseSourceEdit('---\ntitle: "a"\ntitle: "b"\n---\n\n# Body\n', {
    originalFront: session.entryFront, originalBody: session.entryBody, hadCrlf: false,
  });
  assert.equal(dupKey.ok, false);
  assert.equal(dupKey.error.code, 'invalid_yaml');

  const notMap = parseSourceEdit('---\n- just\n- a list\n---\n\n# Body\n', {
    originalFront: session.entryFront, originalBody: session.entryBody, hadCrlf: false,
  });
  assert.equal(notMap.ok, false);
  assert.equal(notMap.error.code, 'not_mapping');

  const unclosed = parseSourceEdit('---\ntitle: "still open"\n\n# Body\n', {
    originalFront: session.entryFront, originalBody: session.entryBody, hadCrlf: false,
  });
  assert.equal(unclosed.ok, false);
  assert.equal(unclosed.error.code, 'unclosed_frontmatter');
});

test('source-mode: allows horizontal rule at top of frontmatter-less file and allows adding/removing valid front matter', () => {
  const hr = parseSourceEdit('---\n\n# Heading\n', { originalFront: '', originalBody: '# Heading\n', hadCrlf: false });
  assert.equal(hr.ok, true);
  assert.equal(hr.front, '');
  assert.equal(hr.body, '---\n\n# Heading\n');

  const added = parseSourceEdit('---\ntitle: New\n---\n\n# Heading\n', { originalFront: '', originalBody: '# Heading\n', hadCrlf: false });
  assert.equal(added.ok, true);
  assert.equal(added.frontChanged, true);
  assert.equal(added.front, '---\ntitle: New\n---\n\n');
  assert.equal(added.body, '# Heading\n');

  const removed = parseSourceEdit('# Just body\n', { originalFront: RICH_FRONT, originalBody: RICH_BODY, hadCrlf: false });
  assert.equal(removed.ok, true);
  assert.equal(removed.front, '');
  assert.equal(removed.frontChanged, true);
  assert.equal(removed.body, '# Just body\n');

  const eofOnly = parseSourceEdit('---\ntitle: Only\n---', { originalFront: '', originalBody: '', hadCrlf: false });
  assert.equal(eofOnly.ok, true);
  assert.equal(eofOnly.front, '---\ntitle: Only\n---\n');
  assert.equal(eofOnly.body, '');

  assert.equal(validateRawFrontmatter('').ok, true);
  assert.equal(validateRawFrontmatter('---\ntitle: ok\n---\n').ok, true);
  assert.equal(validateRawFrontmatter('---\ntitle: [bad\n---\n').ok, false);
});

test('server PUT /api/drafts/:id saves valid raw front matter, rejects invalid YAML (422) and stale frontRevision (409)', async () => {
  const tmp = await realpath(await mkdtemp(path.join(os.tmpdir(), 'bragi-source-srv-')));
  const root = path.join(tmp, 'notes');
  await mkdir(root);
  const file = path.join(root, 'post.md');
  await writeFile(file, RICH_FRONT + RICH_BODY);
  const server = await createEditorServer({
    port: 0, github: null, taskNotesDir: null, distill: null,
    draftsRoot: path.join(root, '.bragi', 'runs'),
    ledgerDir: path.join(root, '.bragi', 'ledger'),
    plainRoot: root,
  });
  const origin = `http://127.0.0.1:${server.address().port}`;
  const runKey = Buffer.from(`${slugFor('post.md')}/v1`, 'utf8').toString('base64url');
  const base = `${origin}/r/${runKey}`;
  const headers = { 'content-type': 'application/json', origin };
  const natFinal = path.join(root, '.bragi', 'runs', slugFor('post.md'), 'v1', '05_final', 'editor', 'text', 'nat-final.md');
  try {
    const opened = await (await fetch(`${base}/api/drafts/text`)).json();
    const fm = await (await fetch(`${base}/api/drafts/text/frontmatter`)).json();
    assert.equal(fm.raw, RICH_FRONT);
    assert.equal(typeof fm.revision, 'string');
    assert.equal(opened.state.markdown, RICH_BODY);

    // Invalid YAML front matter must be rejected with 422 without creating nat-final.md.
    const badRes = await fetch(`${base}/api/drafts/text`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({
        state: opened.state,
        baseRevision: opened.revision,
        front: '---\ntitle: [broken\n---\n\n',
        baseFrontRevision: fm.revision,
      }),
    });
    assert.equal(badRes.status, 422);
    const badBody = await badRes.json();
    assert.equal(badBody.code, 'invalid_frontmatter');
    await assert.rejects(readFile(natFinal, 'utf8'));

    // Stale frontRevision must return 409.
    const staleRes = await fetch(`${base}/api/drafts/text`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({
        state: opened.state,
        baseRevision: opened.revision,
        front: RICH_FRONT.replace('published: false', 'published: true'),
        baseFrontRevision: 'stale-revision',
      }),
    });
    assert.equal(staleRes.status, 409);

    // Valid front matter + body update succeeds and writes exact bytes.
    const nextFront = RICH_FRONT.replace('published: false', 'published: true');
    const nextBody = RICH_BODY.replace('夕方の道を歩く', '朝の道を歩く');
    const okRes = await fetch(`${base}/api/drafts/text`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({
        state: { ...opened.state, markdown: nextBody },
        baseRevision: opened.revision,
        front: nextFront,
        baseFrontRevision: fm.revision,
      }),
    });
    assert.equal(okRes.status, 200);
    const okJson = await okRes.json();
    assert.ok(okJson.frontRevision && okJson.frontRevision !== fm.revision);
    assert.equal(await readFile(natFinal, 'utf8'), nextFront + nextBody);
  } finally {
    await new Promise(resolve => server.close(resolve));
    await rm(tmp, { recursive: true, force: true });
  }
});

test('front matter held unsaved stays a change against the server front matter', () => {
  const server = '---\ntitle: old\n---\n';
  const held = '---\ntitle: new\n---\n';
  const session = createSourceSession(server, 'body\n', held);
  assert.equal(session.committedFront, server);
  assert.equal(session.text, held + 'body\n');
  const options = { originalFront: server, originalBody: 'body\n', heldFront: held };
  for (const text of [session.text, held + 'edited\n']) {
    const parsed = parseSourceEdit(text, options);
    assert.equal(parsed.front, held);
    assert.equal(parsed.frontChanged, true);
  }
  assert.equal(parseSourceEdit(server + 'body\n', options).frontChanged, false);
});

test('source-mode: emptying the front matter block removes it instead of calling it unclosed', () => {
  for (const crlf of [false, true]) {
    const eol = text => (crlf ? text.replace(/\n/g, '\r\n') : text);
    const originalFront = eol('---\ntitle: A\n---\n\n');
    const originalBody = eol('Body\n\n---\n\nAfter a rule\n');
    for (const emptied of ['---\n---\n', '---\n---\n\n']) {
      const parsed = parseSourceEdit(`${emptied}Body\n\n---\n\nAfter a rule\n`, { originalFront, originalBody, hadCrlf: crlf });
      assert.deepEqual(parsed, { ok: true, front: '', body: originalBody, frontChanged: true, bodyChanged: false, changed: true });
    }
    assert.equal(parseSourceEdit('---\n---', { originalFront, originalBody: '', hadCrlf: crlf }).front, '');
  }
});

test('source-mode: two rules at the top of an article without front matter stay in the text', () => {
  const originalBody = '---\n---\n\nBody\n\n---\n';
  const parsed = parseSourceEdit('---\n---\n\nBody changed\n\n---\n', { originalFront: '', originalBody, hadCrlf: false });
  assert.deepEqual(parsed, { ok: true, front: '', body: '---\n---\n\nBody changed\n\n---\n', frontChanged: false, bodyChanged: true, changed: true });
});

test('source-mode: blank lines that open the text stay with the text when the front matter changes', () => {
  // The server keeps this split (front matter ending in one newline, text opening with a blank line).
  const session = { originalFront: '---\ntitle: A\n---\n', originalBody: '\nBody\n', hadCrlf: false };
  const retitled = parseSourceEdit('---\ntitle: B\n---\n\nBody\n', session);
  assert.deepEqual([retitled.front, retitled.body, retitled.bodyChanged], ['---\ntitle: B\n---\n', '\nBody\n', false]);
  const added = parseSourceEdit('---\ntitle: B\n---\n\n\nBody\n', { originalFront: '---\ntitle: A\n---\n\n', originalBody: 'Body\n', hadCrlf: false });
  assert.deepEqual([added.front, added.body], ['---\ntitle: B\n---\n\n', '\nBody\n']);
  const first = parseSourceEdit('---\ntitle: B\n---\n\nBody\n', { originalFront: '', originalBody: '\nBody\n', hadCrlf: false });
  assert.deepEqual([first.front, first.body], ['---\ntitle: B\n---\n', '\nBody\n']);
  const plain = parseSourceEdit('---\ntitle: B\n---\n\nBody\n', { originalFront: '', originalBody: 'Body\n', hadCrlf: false });
  assert.deepEqual([plain.front, plain.body], ['---\ntitle: B\n---\n\n', 'Body\n']);
});

test('source-mode: editing a CRLF article keeps every line ending CRLF, whichever part changed', () => {
  const originalFront = '---\r\ntitle: A\r\n---\r\n\r\n';
  const originalBody = 'One\r\nTwo\r\n';
  const session = { originalFront, originalBody, hadCrlf: true };
  for (const [text, front, body] of [
    ['---\ntitle: B\n---\n\nOne\nThree\n', '---\r\ntitle: B\r\n---\r\n\r\n', 'One\r\nThree\r\n'],
    ['---\ntitle: B\nx: 1\n---\n\nOne\nTwo\n', '---\r\ntitle: B\r\nx: 1\r\n---\r\n\r\n', originalBody],
    ['---\ntitle: A\n---\n\nOne\nTwo\nThree\n', originalFront, 'One\r\nTwo\r\nThree\r\n'],
  ]) {
    const parsed = parseSourceEdit(text, session);
    assert.deepEqual([parsed.front, parsed.body], [front, body]);
    assert.doesNotMatch(parsed.front + parsed.body, /(^|[^\r])\n/);
  }
});
