import { Node, mergeAttributes } from '@tiptap/core';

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

const escapeAlt = text => String(text ?? '').replace(/\\/g, '\\\\').replace(/([[\]])/g, '\\$1');
const escapeTitle = text => String(text).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
const balanced = src => { let depth = 0; for (const char of src) { if (char === '(') depth++; else if (char === ')' && --depth < 0) return false; } return depth === 0; };
const destination = src => (src && (/\s/.test(src) || !balanced(src)) ? `<${src}>` : src);

export function renderImageMarkdown(attrs) {
  const alt = escapeAlt(attrs.alt);
  const title = attrs.title ? ` "${escapeTitle(attrs.title)}"` : '';
  return `![${alt}](${destination(String(attrs.src ?? ''))}${title})`;
}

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
    };
  },
  parseHTML() {
    return [{
      tag: 'img[src]',
      getAttrs: element => {
        const src = element.getAttribute('data-src') ?? element.getAttribute('src');
        if (!isAllowedImageSrc(src)) return false;
        return { src: src.trim(), alt: element.getAttribute('alt') ?? '', title: element.getAttribute('title') };
      },
    }];
  },
  renderHTML({ node, HTMLAttributes }) {
    return ['img', mergeAttributes(HTMLAttributes, { src: this.options.resolveSrc(node.attrs.src), 'data-src': node.attrs.src, alt: node.attrs.alt ?? '', loading: 'lazy' })];
  },
  markdownTokenName: 'image',
  // Keep every image the article has so it round-trips; a source outside the allowed set just never loads.
  parseMarkdown: (token, helpers) => {
    return helpers.createNode('image', { src: token.href, alt: token.text ?? '', title: token.title || null });
  },
  renderMarkdown: node => renderImageMarkdown(node.attrs ?? {}),
});
