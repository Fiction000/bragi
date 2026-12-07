import { Node, mergeAttributes } from '@tiptap/core';
import { renderImageMarkdown } from './image-markdown.mjs';

export { renderImageMarkdown };

// Markdown image: `![alt](src "title")`. `src` stays exactly as written in the article (a path relative to the
// article file, or an http(s) URL); only the editor's <img> points at a URL the browser can load.

const SCHEME = /^[a-z][a-z0-9+.-]*:/i;
// Zenn's `/images/<name>`: a site path, not a file path. The server looks for <name> in the article's own folders.
const SITE_IMAGE = /^\/images\/[^/\\?#]+$/;

// Article image sources the editor keeps: relative paths inside the draft, and http(s) URLs.
export function isAllowedImageSrc(src) {
  if (typeof src !== 'string' || !src.trim() || /[<>\n\r]/.test(src)) return false;
  const value = src.trim();
  if (SCHEME.test(value)) return /^https?:\/\//i.test(value);
  if (SITE_IMAGE.test(value)) return !value.split('/').pop().startsWith('.');
  if (value.startsWith('/') || value.startsWith('\\')) return false;
  return true;
}

// Relative sources are served by the run API; URLs load as they are.
export function imageUrlFor(src, { apiBase = '', targetId } = {}) {
  if (!isAllowedImageSrc(src)) return '';
  const value = src.trim();
  if (SCHEME.test(value)) return value;
  if (!targetId) return '';
  const clean = value.replace(/^(\.\/)+/, '').split(/[?#]/)[0];
  return `${apiBase}/api/drafts/${encodeURIComponent(targetId)}/assets?src=${encodeURIComponent(clean)}`;
}

// Zenn's width for an image, `![alt](src =300x)`, which CommonMark would read as plain text.
const ZENN_IMAGE = /^!\[((?:\\.|[^\\\]\n])*)\]\(\s*(<[^<>\n]*>|[^\s()<>]+)\s+=(\d+x\d*)(?:\s+"((?:\\.|[^"\\\n])*)")?\s*\)/;
const unescape = text => text.replace(/\\([!-/:-@[-`{-~])/g, '$1');
const zennImage = {
  name: 'zennImage',
  level: 'inline',
  start: src => src.search(/!\[(?:\\.|[^\\\]\n])*\]\([^)\n]*\s=\d+x/),
  tokenize: src => {
    const match = ZENN_IMAGE.exec(src);
    if (!match) return undefined;
    const [raw, alt, href, size, title] = match;
    return { type: 'image', raw, href: href.replace(/^<|>$/g, ''), text: unescape(alt), title: title === undefined ? null : unescape(title), size };
  },
};

export const ImageNode = Node.create({
  name: 'image',
  inline: true,
  group: 'inline',
  atom: true,
  draggable: true,
  addOptions() {
    return { resolveSrc: src => src };
  },
  addAttributes() {
    return {
      src: { default: null },
      alt: { default: '' },
      title: { default: null },
      size: { default: null, rendered: false },
    };
  },
  parseHTML() {
    return [{
      tag: 'img[src]',
      getAttrs: element => {
        const src = element.getAttribute('data-src') ?? element.getAttribute('src');
        if (!isAllowedImageSrc(src)) return false;
        const size = element.getAttribute('data-size');
        return { src: src.trim(), alt: element.getAttribute('alt') ?? '', title: element.getAttribute('title'), size: size && /^\d+x\d*$/.test(size) ? size : null };
      },
    }];
  },
  renderHTML({ node, HTMLAttributes }) {
    const width = /^(\d+)x/.exec(node.attrs.size ?? '')?.[1];
    return ['img', mergeAttributes(HTMLAttributes, { src: this.options.resolveSrc(node.attrs.src), 'data-src': node.attrs.src, alt: node.attrs.alt ?? '', loading: 'lazy', ...(node.attrs.size ? { 'data-size': node.attrs.size } : {}), ...(width ? { width } : {}) })];
  },
  markdownTokenName: 'image',
  markdownTokenizer: zennImage,
  // Keep every image the article has so it round-trips; a source outside the allowed set just never loads.
  parseMarkdown: (token, helpers) => {
    return helpers.createNode('image', { src: token.href, alt: token.text ?? '', title: token.title || null, ...(token.size ? { size: token.size } : {}) });
  },
  renderMarkdown: node => renderImageMarkdown(node.attrs ?? {}),
});
