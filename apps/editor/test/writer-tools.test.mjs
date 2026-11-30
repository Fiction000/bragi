import test from 'node:test';
import assert from 'node:assert/strict';
import { MarkdownManager } from '@tiptap/markdown';
import StarterKit from '@tiptap/starter-kit';
import Link from '@tiptap/extension-link';
import { validateLinkUrl } from '../src/link-url.mjs';

test('Markdown round-trip keeps fenced language, lists, quote, horizontal rule and links', () => {
  const fence = String.fromCharCode(96).repeat(3);
  const source = `${fence}ts\nlet answer = 42\n${fence}\n\n- one\n- two\n\n> quoted\n\n---\n\n[docs](https://example.com/docs)`;
  const extensions = [StarterKit, Link.configure({ openOnClick: false })];
  const markdown = new MarkdownManager({ extensions });
  assert.equal(markdown.serialize(markdown.parse(source)), source);
});

test('link URLs allow web and mail links but reject script and relative URLs', () => {
  assert.equal(validateLinkUrl('https://example.com/a'), true);
  assert.equal(validateLinkUrl('http://example.com'), true);
  assert.equal(validateLinkUrl('mailto:writer@example.com'), true);
  assert.equal(validateLinkUrl('javascript:alert(1)'), false);
  assert.equal(validateLinkUrl('//example.com'), false);
  assert.equal(validateLinkUrl('not a URL'), false);
});
