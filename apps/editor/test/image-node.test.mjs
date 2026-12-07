import test from 'node:test';
import assert from 'node:assert/strict';
import { MarkdownManager } from '@tiptap/markdown';
import StarterKit from '@tiptap/starter-kit';
import Link from '@tiptap/extension-link';
import { ImageNode, imageUrlFor, isAllowedImageSrc } from '../src/image-node.mjs';

const manager = () => new MarkdownManager({ extensions: [StarterKit, Link.configure({ openOnClick: false }), ImageNode] });

test('Markdown round-trip keeps block and inline images, alt text and titles', () => {
  const markdown = manager();
  for (const source of [
    'Text.\n\n![a figure](images/a.png)\n\nAfter.',
    'Inline ![x](../05_figures/b.png "A title") here.',
    '![](images/no-alt.jpg)',
    '![remote](https://example.com/c.webp)',
    '![構成図](/images/fig3-architecture-actual.png)',
    '![blocked](javascript:alert(1))',
  ]) assert.equal(markdown.serialize(markdown.parse(source)), source);
});

test('image markdown escapes brackets in alt text and wraps paths with parentheses', () => {
  const markdown = manager();
  const doc = { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'image', attrs: { src: 'images/a (1).png', alt: 'see [1]', title: 'say "hi"' } }] }] };
  const out = markdown.serialize(doc);
  assert.equal(out, '![see \\[1\\]](<images/a (1).png> "say \\"hi\\"")');
  const find = node => node.type === 'image' ? node : (node.content ?? []).map(find).find(Boolean);
  assert.deepEqual(find(markdown.parse(out)).attrs, { src: 'images/a (1).png', alt: 'see [1]', title: 'say "hi"' });
});

test('image sources allow relative paths and http(s) only', () => {
  for (const ok of ['images/a.png', './images/a.png', '../05_figures/b.png', 'https://example.com/a.png', 'http://example.com/a.png']) assert.equal(isAllowedImageSrc(ok), true, ok);
  for (const ok of ['/images/fig.png', '/images/a b.svg']) assert.equal(isAllowedImageSrc(ok), true, ok);
  for (const bad of ['/images/', '/images/../x.png', '/images/a/b.png', '/images/.hidden.png', '//images/a.png', '/image/a.png', 'javascript:alert(1)', 'data:image/png;base64,AAAA', '/etc/passwd', 'file:///etc/passwd', '', 'a<b.png']) assert.equal(isAllowedImageSrc(bad), false, bad);
});

test('relative image sources resolve through the run API', () => {
  assert.equal(imageUrlFor('images/a-b%.png', { apiBase: '/r/key', targetId: 'note-1' }), '/r/key/api/drafts/note-1/assets?src=images%2Fa-b%25.png');
  assert.equal(imageUrlFor('./images/x.png?v=1', { targetId: 'n' }), '/api/drafts/n/assets?src=images%2Fx.png');
  assert.equal(imageUrlFor('../05_figures/y.png', { targetId: 'n' }), '/api/drafts/n/assets?src=..%2F05_figures%2Fy.png');
  assert.equal(imageUrlFor('https://example.com/a.png', { targetId: 'n' }), 'https://example.com/a.png');
  assert.equal(imageUrlFor('javascript:alert(1)', { targetId: 'n' }), '');
});

test('URLs with stray whitespace stay URLs, and a missing src serialises without throwing', async () => {
  const { renderImageMarkdown } = await import('../src/image-node.mjs');
  assert.equal(imageUrlFor('  https://example.com/a.png ', { targetId: 'n' }), 'https://example.com/a.png');
  assert.equal(renderImageMarkdown({ src: null, alt: 'x' }), '![x]()');
});

test('a /images/ source resolves through the run API and the markdown line round-trips unchanged', async () => {
  assert.equal(imageUrlFor('/images/fig3.png', { apiBase: '/r/key', targetId: 'n' }), '/r/key/api/drafts/n/assets?src=%2Fimages%2Ffig3.png');
  assert.equal(imageUrlFor('/images/a/b.png', { targetId: 'n' }), '');
  const { renderImageMarkdown } = await import('../src/image-node.mjs');
  assert.equal(renderImageMarkdown({ src: '/images/fig3.png', alt: '構成図', title: null }), '![構成図](/images/fig3.png)');
});

test('a Zenn image width stays with the image', async () => {
  const { createMarkdownManager, markdownExtensions, serializeMarkdown } = await import('../src/markdown.mjs');
  const markdown = createMarkdownManager(markdownExtensions());
  const { renderImageMarkdown } = await import('../src/image-node.mjs');
  const find = node => node.type === 'image' ? node : (node.content ?? []).map(find).find(Boolean);
  for (const [source, size, title] of [['![a](./a.png =300x)', '300x', null], ['![a](/images/b.png =250x "題")', '250x', '題'], ['文中 ![a](x.png =24x) も', '24x', null]]) {
    const image = find(markdown.parse(source));
    assert.equal(image?.attrs?.size, size, source);
    assert.equal(image.attrs.title, title, source);
    assert.equal(serializeMarkdown(markdown, markdown.parse(source)), source);
  }
  assert.equal(renderImageMarkdown({ src: 'a b.png', alt: 'x', title: null, size: '300x' }), '![x](<a b.png> =300x)');
});

test('a Zenn image whose alt text holds an escaped bracket is found where it starts', async () => {
  const { createMarkdownManager, markdownExtensions, serializeMarkdown } = await import('../src/markdown.mjs');
  const markdown = createMarkdownManager(markdownExtensions());
  const source = '文中 ![a\\]b](x.png =300x) も';
  assert.equal(ImageNode.config.markdownTokenizer.start(source), 3);
  const find = value => value.type === 'image' ? value : (value.content ?? []).map(find).find(Boolean);
  assert.deepEqual(find(markdown.parse(source)).attrs, { src: 'x.png', alt: 'a]b', title: null, size: '300x' });
  assert.equal(serializeMarkdown(markdown, markdown.parse(source)), source);
});

test('a pasted image keeps a data-size only when it is a Zenn width', () => {
  const getAttrs = ImageNode.config.parseHTML()[0].getAttrs;
  const element = size => ({ getAttribute: name => ({ src: 'a.png', 'data-size': size })[name] ?? null });
  assert.equal(getAttrs(element('300x')).size, '300x');
  assert.equal(getAttrs(element('300x200')).size, '300x200');
  for (const size of ['big', '300', '300x) ![x](y', 'x300', ' 300x']) assert.equal(getAttrs(element(size)).size, null, size);
  assert.equal(getAttrs(element(null)).size, null);
});
