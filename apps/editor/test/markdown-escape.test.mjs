import test from 'node:test';
import assert from 'node:assert/strict';
import { lenientText, settleEscapes, signatureOf, strictText } from '../src/markdown-escape.mjs';

test('plain text is written without backslashes where nothing could read it as syntax', () => {
  assert.equal(lenientText('user_name and a__init__b'), 'user_name and a__init__b');
  assert.equal(lenientText('R&D a < b 1 > 0'), 'R&D a < b 1 > 0');
  assert.equal(lenientText('2 * 3 = 6'), '2 * 3 = 6');
  assert.equal(lenientText('[[note]] and [[a|b]]'), '[[note]] and [[a|b]]');
  assert.equal(lenientText('これは_斜体_です'), 'これは_斜体_です');
  assert.equal(lenientText('C:\\Users\\me'), 'C:\\Users\\me');
});

test('text that could open or close syntax keeps its backslash', () => {
  assert.equal(lenientText('_a_'), '\\_a\\_');
  assert.equal(lenientText('say *this* now'), 'say \\*this\\* now');
  assert.equal(lenientText('~~x~~'), '\\~\\~x\\~\\~');
  assert.equal(lenientText('`x`'), '\\`x\\`');
  assert.equal(lenientText('[a](b)'), '\\[a\\](b)');
  assert.equal(lenientText('[[a]](b)'), '\\[\\[a\\]\\](b)');
  assert.equal(lenientText('&amp; &#35; &copy;'), '&amp;amp; &amp;#35; &amp;copy;');
  assert.equal(lenientText('<b>x</b> <https://a.b>'), '&lt;b>x&lt;/b> &lt;https://a.b>');
  assert.equal(lenientText('a\\*'), 'a\\\\\\*');
  assert.equal(lenientText('>q', ''), '&gt;q');
  assert.equal(lenientText('a>q', ''), 'a>q');
});

test('a run of delimiters is judged as a whole', () => {
  assert.equal(lenientText('a__b'), 'a__b');
  assert.equal(lenientText('a **b'), 'a \\*\\*b');
});

test('next to other formatting, a delimiter is not trusted', () => {
  assert.equal(lenientText('a_', '', null), 'a\\_');
  assert.equal(lenientText('_a', null, ''), '\\_a');
});

test('strict text escapes every character that could mean something', () => {
  assert.equal(strictText('a_b & <c> [d] `e` ~f~ \\'), 'a\\_b &amp; &lt;c&gt; \\[d\\] \\`e\\` \\~f\\~ \\\\');
});

const text = value => ({ type: 'text', text: value });

test('a paragraph written plainly that reads back differently is marked strict', () => {
  const content = [text('a_b')];
  const wrong = () => ({ type: 'doc', content: [{ type: 'paragraph', content: [text('ab')] }] });
  const right = () => ({ type: 'doc', content: [{ type: 'paragraph', content: [text('a_b')] }] });
  assert.equal(settleEscapes(content, wrong)[0].strict, true);
  assert.equal(settleEscapes(content, right)[0].strict, undefined);
});

test('a paragraph with nothing to decide is not read back at all', () => {
  const content = [text('plain words')];
  assert.equal(settleEscapes(content, () => { throw new Error('read back'); }), content);
});

test('what a block says is its characters and their formatting, not its spacing', () => {
  const bold = { type: 'text', text: 'a b', marks: [{ type: 'bold' }] };
  assert.equal(signatureOf({ content: [bold] }), 'a:bold b:bold ');
  assert.notEqual(signatureOf({ content: [text('ab')] }), signatureOf({ content: [bold] }));
});
