import { test } from 'node:test';
import assert from 'node:assert/strict';
import { charDiff, compactSegments, pickNextDraft, summarizeEdits } from '../src/finish-summary.mjs';

const text = segments => segments.map(s => s.text).join('');
const side = (segments, keep) => segments.filter(s => s.type === 'same' || s.type === keep).map(s => s.text).join('');

test('charDiff marks exactly the characters that changed and both sides rebuild from it', () => {
  const before = '節の見出しの横にある「この節をレビュー」を押すと、提案が出ます。';
  const after = '「この節をレビュー」を押すと、提案が出ます。';
  const d = charDiff(before, after);
  assert.deepEqual(d, [{ type: 'del', text: '節の見出しの横にある' }, { type: 'same', text: after }]);
  assert.equal(side(d, 'del'), before);
  assert.equal(side(d, 'ins'), after);
  assert.deepEqual(charDiff('同じ', '同じ'), [{ type: 'same', text: '同じ' }]);
  assert.deepEqual(charDiff('', 'あ'), [{ type: 'ins', text: 'あ' }]);
  assert.deepEqual(charDiff('あ', ''), [{ type: 'del', text: 'あ' }]);
});

test('charDiff keeps an inner replacement as deleted text then inserted text, and treats an emoji as one character', () => {
  assert.deepEqual(charDiff('朝は五時に起きる。', '朝は六時に起きる。'), [{ type: 'same', text: '朝は' }, { type: 'del', text: '五' }, { type: 'ins', text: '六' }, { type: 'same', text: '時に起きる。' }]);
  const d = charDiff('a😀b', 'a😎b');
  assert.deepEqual(d, [{ type: 'same', text: 'a' }, { type: 'del', text: '😀' }, { type: 'ins', text: '😎' }, { type: 'same', text: 'b' }]);
  const long = charDiff('あ'.repeat(600), 'い'.repeat(600));
  assert.equal(side(long, 'del'), 'あ'.repeat(600));
  assert.equal(side(long, 'ins'), 'い'.repeat(600));
});

test('compactSegments shortens long unchanged stretches around a change and leaves short ones', () => {
  const pad = 'あ'.repeat(100);
  const compact = compactSegments(charDiff(`${pad}X${pad}`, `${pad}Y${pad}`), 5);
  assert.deepEqual(compact.map(s => s.type), ['same', 'del', 'ins', 'same']);
  assert.equal(compact[0].text, '…あああああ');
  assert.equal(compact[3].text, 'あああああ…');
  assert.deepEqual(compactSegments(charDiff('短い文X。', '短い文Y。'), 28).map(s => s.text), ['短い文', 'X', 'Y', '。']);
});

test('summarizeEdits finds each changed paragraph, in order, and skips untouched ones', () => {
  const before = '# 題\n\n一つ目の段落です。\n\n二つ目の段落です。\n\n三つ目の段落です。\n';
  const after = '# 題\n\n一つ目の段落でした。\n\n二つ目の段落です。\n\n三つ目の段落です。\n\n四つ目を足しました。\n';
  const { total, passages } = summarizeEdits(before, after);
  assert.equal(total, 2);
  assert.deepEqual(passages.map(p => [p.before, p.after]), [['一つ目の段落です。', '一つ目の段落でした。'], ['', '四つ目を足しました。']]);
  assert.equal(text(passages[0].segments).length > 0, true);
  assert.deepEqual(passages[1].segments, [{ type: 'ins', text: '四つ目を足しました。' }]);
});

test('summarizeEdits reports nothing when the text did not change, whatever the line endings and spacing between blocks', () => {
  assert.deepEqual(summarizeEdits('# 題\n\n本文。\n', '# 題\n\n\n本文。\n\n'), { total: 0, passages: [] });
  assert.deepEqual(summarizeEdits('', ''), { total: 0, passages: [] });
});

test('summarizeEdits shows a deleted paragraph as a deletion and pairs several edits one to one', () => {
  const { passages } = summarizeEdits('A段落。\n\nB段落。\n\nC段落。', 'A段落。\n\nC段落。');
  assert.deepEqual(passages.map(p => p.segments), [[{ type: 'del', text: 'B段落。' }]]);
  const pairs = summarizeEdits('a1。\n\nb1。', 'a2。\n\nb2。');
  assert.equal(pairs.total, 2);
  assert.deepEqual(pairs.passages.map(p => p.before), ['a1。', 'b1。']);
});

const draft = (title, key, over = {}) => ({ title, waitingOn: 'author', stage: 'writing', editorRuns: [{ key, targets: [{ finished: false }] }], ...over });

test('pickNextDraft takes the first unfinished draft other than this one, by title', () => {
  const drafts = [draft('二本目', 'bbb'), draft('Bragi へようこそ', 'aaa', { waitingOn: 'none', stage: 'finished', editorRuns: [{ key: 'aaa', targets: [{ finished: true }] }] })];
  assert.deepEqual(pickNextDraft(drafts, '/r/aaa/'), { title: '二本目', href: '/r/bbb/' });
  assert.equal(pickNextDraft([drafts[1]], '/r/aaa'), null, 'only finished drafts: nothing to try next');
});

test('pickNextDraft never offers the draft being finished, a published or archived one, or one whose latest version is finished', () => {
  const here = draft('ここ', 'here');
  assert.equal(pickNextDraft([here], '/r/here/'), null);
  assert.equal(pickNextDraft([here, draft('公開済み', 'p', { stage: 'published' }), draft('しまった', 'q', { archived: true }), draft('agent待ち', 'r', { waitingOn: 'agent' })], '/r/here/'), null);
  assert.equal(pickNextDraft([draft('済み', 's', { editorRuns: [{ key: 's', targets: [{ finished: true }] }] })], '/r/here/'), null);
  assert.equal(pickNextDraft([draft('鍵あり', 'a b')], '/r/here/').href, '/r/a%20b/');
});

test('charDiff stays exact on a long passage with one small change in the middle', () => {
  const head = 'あ'.repeat(800), tail = 'い'.repeat(800);
  const d = charDiff(`${head}X${tail}`, `${head}Y${tail}`);
  assert.deepEqual(d.map(s => [s.type, s.text.length]), [['same', 800], ['del', 1], ['ins', 1], ['same', 800]]);
});

test('charDiff never puts inserted text before deleted text, and both sides rebuild, over many small strings', () => {
  let seed = 7;
  const rand = n => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed % n; };
  const word = () => Array.from({ length: rand(8) }, () => 'abc'[rand(3)]).join('');
  for (let i = 0; i < 3000; i++) {
    const a = word(), b = word(), d = charDiff(a, b);
    assert.equal(side(d, 'del'), a, `${a} -> ${b}`);
    assert.equal(side(d, 'ins'), b, `${a} -> ${b}`);
    d.forEach((s, k) => assert.ok(!(s.type === 'ins' && d[k + 1]?.type === 'del'), `${a} -> ${b}`));
  }
});

test('pickNextDraft orders candidates by title, not by the order the list came in', () => {
  const drafts = [draft('う', 'u'), draft('あ', 'a'), draft('い', 'i')];
  assert.equal(pickNextDraft(drafts, '/r/none/').href, '/r/a/');
  assert.equal(pickNextDraft(drafts, '/r/a/').href, '/r/i/');
  assert.equal(pickNextDraft([...drafts].reverse(), '/r/a/').href, '/r/i/');
});
