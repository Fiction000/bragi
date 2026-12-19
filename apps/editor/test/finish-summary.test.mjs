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

test('charDiff diffs English prose by word/phrase rather than character-level fragments', () => {
  const cases = [
    [
      'In this update, we plan to align the drafts list, completion review, and settings under one calm design language.',
      'In this update, we will unify the drafts list, completion screen, and settings under one editorial design language.',
      [['plan to align', 'will unify'], ['review', 'screen'], ['calm', 'editorial']],
    ],
    [
      'Every decision a writer makes becomes concrete evidence for the next draft.',
      'Every decision a writer makes becomes reusable guidance for future drafts.',
      [['concrete evidence', 'reusable guidance'], ['the next draft', 'future drafts']],
    ],
  ];
  for (const [before, after, pairs] of cases) {
    const d = charDiff(before, after);
    assert.equal(side(d, 'del'), before);
    assert.equal(side(d, 'ins'), after);
    const changes = [];
    for (let i = 0; i < d.length; i++) {
      if (d[i].type === 'del' && d[i + 1]?.type === 'ins') {
        changes.push([d[i].text.trim(), d[i + 1].text.trim()]);
        i++;
      }
    }
    assert.deepEqual(changes, pairs);
  }
});

test('charDiff handles Japanese phrase edits and deletions cleanly', () => {
  const d1 = charDiff('こんにちは、下書き。今日は見直しをします。', 'こんにちは、！Draft。今日は見直しをします。');
  assert.deepEqual(d1, [
    { type: 'same', text: 'こんにちは、' },
    { type: 'del', text: '下書き' },
    { type: 'ins', text: '！Draft' },
    { type: 'same', text: '。今日は見直しをします。' },
  ]);
  const d2 = charDiff('一貫した手触りに整える予定です。', '一貫した手触りに整える予定。');
  assert.deepEqual(d2, [
    { type: 'same', text: '一貫した手触りに整える予定' },
    { type: 'del', text: 'です' },
    { type: 'same', text: '。' },
  ]);
});

test('charDiff falls back to word/punctuation tokenization when Intl.Segmenter is unavailable', () => {
  const orig = Intl.Segmenter;
  Object.defineProperty(Intl, 'Segmenter', { value: undefined, configurable: true, writable: true });
  try {
    const before = 'We plan to align under one calm language.';
    const after = 'We will unify under one editorial language.';
    const d = charDiff(before, after);
    assert.equal(side(d, 'del'), before);
    assert.equal(side(d, 'ins'), after);
    assert.ok(d.some(s => s.type === 'del' && s.text.trim() === 'plan to align'));
    assert.ok(d.some(s => s.type === 'ins' && s.text.trim() === 'will unify'));
    assert.ok(d.some(s => s.type === 'del' && s.text.trim() === 'calm'));
    assert.ok(d.some(s => s.type === 'ins' && s.text.trim() === 'editorial'));
  } finally {
    Object.defineProperty(Intl, 'Segmenter', { value: orig, configurable: true, writable: true });
  }
});

test('compactSegments aligns English ellipsis truncation to word boundaries', () => {
  const before = 'This very long introductory sentence appears before the calm paragraph and continues with many extra words afterward.';
  const after = 'This very long introductory sentence appears before the editorial paragraph and continues with many extra words afterward.';
  const compact = compactSegments(charDiff(before, after), 20);
  assert.match(compact[0].text, /^…[A-Za-z]/);
  // Should not slice "sentence" or "appears" in the middle of a word
  assert.ok(!compact[0].text.startsWith('…tence') && !compact[0].text.startsWith('…pears'), `unexpected mid-word start cut: ${compact[0].text}`);
  const tail = compact.at(-1).text;
  assert.match(tail, /…$/);
  assert.ok(!tail.endsWith('continu…') && !tail.endsWith('conti…'), `unexpected mid-word end cut: ${tail}`);
});
