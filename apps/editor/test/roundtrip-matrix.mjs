// Generates the round-trip matrix: every CommonMark and GFM element the editor meets (and the extensions Zenn and
// notes apps add), in every container it can sit in, next to other blocks with and without blank lines, with LF and
// CRLF line endings. Written for this repository; it does not copy the CommonMark spec's examples.

// `native`: read as editable nodes at the top level. `protected`: kept as the file wrote it. Unmarked elements may be
// either; the matrix still holds them to every property.
// `in`: the containers the element can sit in (`cell` is for inline syntax only).
const BLOCKS = ['top', 'quote', 'item', 'nested'];
const INLINE = [...BLOCKS, 'cell'];
const TOP = ['top'];

export const ELEMENTS = [
  // Headings
  { id: 'atx-1', md: '# 見出し', native: true, in: TOP },
  { id: 'atx-6', md: '###### 小見出し', native: true, in: TOP },
  { id: 'setext-1', md: 'Title\n=====', native: true, in: TOP },
  { id: 'setext-2', md: 'Sub\n---', native: true, in: TOP },
  { id: 'atx-closed', md: '## 閉じ記号 ##', in: TOP },
  // Paragraphs and line breaks
  { id: 'paragraph', md: '本文の段落です。', native: true, in: INLINE },
  { id: 'soft-break', md: '一行目\n二行目', native: true, in: BLOCKS },
  { id: 'break-spaces', md: '行末  \n次の行', native: true, in: BLOCKS },
  { id: 'break-backslash', md: '行末\\\n次の行', native: true, in: BLOCKS },
  { id: 'break-html', md: '一行目<br>二行目', native: true, in: INLINE },
  // Quotes
  { id: 'quote', md: '> 引用の文。', native: true, in: BLOCKS },
  { id: 'quote-paragraphs', md: '> 一つ目。\n>\n> 二つ目。', native: true, in: BLOCKS },
  { id: 'quote-nested', md: '> 外\n>\n> > 内', native: true, in: BLOCKS },
  { id: 'quote-list', md: '> - 項目\n> - 次', native: true, in: TOP },
  { id: 'quote-code', md: '> ```js\n> x\n> ```', native: true, in: TOP },
  { id: 'quote-table', md: '> | a | b |\n> | - | - |\n> | 1 | 2 |', native: true, in: TOP },
  { id: 'quote-list-code', md: '> - 項目\n>\n>   ```sh\n>   npm test\n>   ```', native: true, in: TOP },
  // Lists
  { id: 'bullet-dash', md: '- りんご\n- みかん', native: true, in: BLOCKS },
  { id: 'bullet-star', md: '* りんご\n* みかん', native: true, in: BLOCKS },
  { id: 'bullet-plus', md: '+ りんご\n+ みかん', native: true, in: BLOCKS },
  { id: 'bullet-nested', md: '- 外\n  - 内\n  - 内二', native: true, in: BLOCKS },
  { id: 'ordered', md: '1. 一\n2. 二', native: true, in: BLOCKS },
  { id: 'ordered-start', md: '3. 三\n4. 四', native: true, in: BLOCKS },
  { id: 'ordered-paren', md: '1) 一\n2) 二', native: true, in: BLOCKS },
  { id: 'ordered-zero', md: '0. 零\n1. 一', native: true, in: BLOCKS },
  { id: 'list-loose', md: '- 一\n\n- 二', native: true, in: BLOCKS },
  { id: 'list-paragraphs', md: '- 項目\n\n  二段落目', native: true, in: BLOCKS },
  { id: 'list-fence', md: '1. 開く\n\n   ```json\n   {}\n   ```\n\n2. 閉じる', native: true, in: TOP },
  { id: 'list-nested-paragraphs', md: '- 外\n  - 内\n\n    内の二段落目', native: true, in: TOP },
  { id: 'list-table', md: '- 項目\n\n  | a |\n  | - |\n  | 1 |', in: TOP },
  // Tasks
  { id: 'task', md: '- [ ] 未着手\n- [x] 完了', native: true, in: BLOCKS },
  { id: 'task-star', md: '* [ ] 未着手\n* [x] 完了', native: true, in: BLOCKS },
  { id: 'task-upper', md: '- [X] 完了\n- [ ] 未着手', native: true, in: BLOCKS },
  { id: 'task-nested', md: '- [ ] 外\n  - [x] 内', native: true, in: TOP },
  // Rules
  { id: 'hr-dash', md: '---', native: true, in: ['top', 'quote'] },
  { id: 'hr-star', md: '***', native: true, in: ['top', 'quote'] },
  { id: 'hr-underscore', md: '___', native: true, in: ['top', 'quote'] },
  { id: 'hr-spaced', md: '* * *', native: true, in: TOP },
  // Code
  { id: 'fence', md: '```js\nconst x = 1;\n```', native: true, in: BLOCKS },
  { id: 'fence-tilde', md: '~~~\nplain\n~~~', native: true, in: BLOCKS },
  { id: 'fence-long', md: '````md\n```\ninner\n```\n````', native: true, in: TOP },
  { id: 'fence-blank', md: '```\na\n\nb\n```', native: true, in: TOP },
  { id: 'fence-mermaid', md: '```mermaid\ngraph TD\n  A --> B\n```', native: true, in: TOP },
  { id: 'indented-code', md: '    indented code', in: TOP },
  // Tables
  { id: 'table', md: '| 項目 | 値 |\n| --- | --- |\n| A | 1 |', native: true, in: ['top', 'quote'] },
  { id: 'table-align', md: '| 左 | 中 | 右 |\n| :-- | :-: | --: |\n| a | b | c |', native: true, in: TOP },
  { id: 'table-no-outer', md: 'a | b\n--- | ---\n1 | 2', native: true, in: TOP },
  { id: 'table-compact', md: '|a|b|\n|-|-|\n|1|2|', native: true, in: TOP },
  { id: 'table-lazy', md: '| a | b |\n| - | - |\n| 1 | 2 |\n注: 税込', native: true, in: TOP },
  { id: 'table-pipe', md: '| x \\| y | `a\\|b` |\n| - | - |\n| 1 | 2 |', native: true, in: TOP },
  { id: 'table-inline', md: '| **太字** | [リンク](https://example.com) |\n| - | - |\n| ~~消~~ | ![図](a.png) |', native: true, in: TOP },
  { id: 'table-short', md: '| a | b | c |\n| - | - | - |\n| 1 |', native: true, in: TOP },
  // Footnotes
  { id: 'footnote-ref', md: '本文[^1]です。', native: true, in: INLINE },
  { id: 'footnote-def', md: '[^1]: 注の本文。', protected: true, in: TOP },
  // Links
  { id: 'link', md: '[リンク](https://example.com)', native: true, in: INLINE },
  { id: 'link-title', md: '[リンク](https://example.com "題")', native: true, in: INLINE },
  { id: 'link-relative', md: '[別の記事](./other.md)', native: true, in: INLINE },
  { id: 'autolink', md: '<https://example.com>', native: true, in: INLINE },
  { id: 'bare-url', md: 'https://example.com を見る', native: true, in: INLINE },
  { id: 'reference-link', md: '[参照][r]\n\n[r]: https://example.com', in: TOP },
  { id: 'angle-destination', md: '[空白](<a b.md>)', in: TOP },
  // Images
  { id: 'image', md: '![図](images/a.png)', native: true, in: INLINE },
  { id: 'image-title', md: '![図](images/a.png "題")', native: true, in: INLINE },
  { id: 'image-zenn', md: '![図](/images/a.png)', native: true, in: INLINE },
  { id: 'image-url', md: '![図](https://example.com/a.png)', native: true, in: INLINE },
  { id: 'image-zenn-size', md: '![図](./a.png =300x)', native: true, in: INLINE },
  { id: 'images-consecutive', md: '![一](a.png)\n\n![二](b.png)\n\n![三](c.png)', native: true, in: TOP },
  { id: 'images-same-line', md: '![一](a.png)\n![二](b.png)', native: true, in: TOP },
  { id: 'image-linked', md: '[![図](a.png)](https://example.com)', in: TOP },
  { id: 'image-single-quote', md: "![図](a.png 'single')", in: TOP },
  // Inline formatting
  { id: 'bold', md: '**太字** と __太字__', native: true, in: INLINE },
  { id: 'italic', md: '*斜体*と _italic_', native: true, in: INLINE },
  { id: 'strike', md: '~~取り消し~~', native: true, in: INLINE },
  { id: 'code-span', md: '`code` の例', native: true, in: INLINE },
  { id: 'single-tilde', md: '~一本~', in: TOP },
  { id: 'escaped', md: '\\*星ではない\\*', in: TOP },
  { id: 'entity', md: '&copy; 2026', in: TOP },
  // HTML
  { id: 'html-block', md: '<div>\n中身\n</div>', protected: true, in: TOP },
  { id: 'html-comment', md: '<!-- メモ -->', protected: true, in: TOP },
  { id: 'html-details', md: '<details>\n<summary>開く</summary>\n\n本文\n\n</details>', protected: true, in: TOP },
  { id: 'html-inline', md: '文の <span>一部</span> です。', in: TOP },
  // Notes apps and Zenn
  { id: 'callout', md: '> [!NOTE]\n> 注意書き', protected: true, in: TOP },
  { id: 'wikilink', md: '[[別のノート]] を参照', native: true, in: INLINE },
  { id: 'zenn-message', md: ':::message\n注意\n:::', native: true, in: TOP },
  { id: 'zenn-details', md: ':::details 題\n中身\n:::', native: true, in: TOP },
  { id: 'zenn-embed', md: '@[youtube](abc123)', native: true, in: TOP },
  { id: 'math', md: '$x^2$ と ==印==', in: TOP },
];

const indent = (text, first, rest) => text.split('\n').map((line, index) => (index ? (line ? rest + line : '') : first + line)).join('\n');

export const CONTAINERS = {
  top: md => md,
  quote: md => md.split('\n').map(line => (line ? `> ${line}` : '>')).join('\n'),
  item: md => indent(md, '- ', '  '),
  nested: md => `- 外の項目\n${indent(md, '  - ', '    ')}`,
  cell: md => `| 見出し |\n| --- |\n| ${md} |`,
};

const BEFORE = '前の段落。';
const AFTER = '後の段落。';

export const ADJACENCY = {
  blank: block => `${BEFORE}\n\n${block}\n\n${AFTER}`,
  tight: block => `${BEFORE}\n${block}\n${AFTER}`,
  'two-blank': block => `${BEFORE}\n\n\n${block}\n\n\n${AFTER}`,
  start: block => `${block}\n\n${AFTER}`,
  end: block => `${BEFORE}\n\n${block}`,
};

// Every case: an element in a container, next to other blocks, as a file (LF or CRLF, with a final newline).
export function* cases() {
  for (const element of ELEMENTS) {
    for (const container of element.in) {
      const block = CONTAINERS[container](element.md);
      for (const [adjacency, place] of Object.entries(ADJACENCY)) {
        const lf = `${place(block)}\n`;
        for (const eol of ['lf', 'crlf']) yield { element, container, adjacency, eol, source: eol === 'lf' ? lf : lf.replace(/\n/g, '\r\n') };
      }
    }
  }
}
