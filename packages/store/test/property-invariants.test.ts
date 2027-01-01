import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fc from 'fast-check';
import {
  countPipeTables,
  decodeStrict,
  extractIndexedFields,
  hasBom,
  htmlToMarkdown,
  normalizeMarkdown,
  parseDocumentAst,
  reanchorProposal,
  splitFrontmatterBytes,
  splitSections,
  threeWayBlockDiff,
  type DialectProfile,
} from '../src/index.ts';

const PROFILES: readonly DialectProfile[] = ['plain', 'obsidian', 'thymer'];
const arbProfile = fc.constantFrom<DialectProfile>(...PROFILES);

const SPECIAL_TOKENS = [
  '',
  ' ',
  '\t',
  '\n',
  '\r\n',
  '\r',
  '#',
  '# ',
  '##',
  '### 見出し',
  '---',
  '***',
  '___',
  '```',
  '~~~',
  '>',
  '- ',
  '1. ',
  '- [ ] ',
  '- [x] ',
  '| a | b |',
  '| --- | --- |',
  '**bold**',
  '_italic_',
  '`code`',
  '[[wikilink]]',
  '![[embed]]',
  '[link](https://example.com)',
  '[^1]',
  '[^1]: note',
  '> [!NOTE]',
  '<!-- comment -->',
  '<details><summary>s</summary>x</details>',
  '&amp;',
  '&lt;div&gt;',
  '&#x1F600;',
  '日本語の本文',
  '絵文字😀🍣🚀',
  'か\u3099', // NFD
  'が', // NFC
  '\u0000',
  '\u0007',
  '\u001b',
  '\u007f',
  '\u0085',
  '\u009b',
  '\u200b',
  '\ufeff',
  '\\',
  '[]()<>',
];

/** Arbitrary text mixing ASCII, Japanese, emoji, Markdown punctuation, control chars, and mixed EOLs. */
const arbAdversarialText = fc.oneof(
  { weight: 3, arbitrary: fc.array(fc.constantFrom(...SPECIAL_TOKENS), { minLength: 0, maxLength: 24 }).map(a => a.join('')) },
  { weight: 2, arbitrary: fc.string({ minLength: 0, maxLength: 160 }) },
  {
    weight: 1,
    arbitrary: fc
      .tuple(fc.constantFrom('#', 'a', 'あ', '😀', '*', '>', '-', '|', '`'), fc.integer({ min: 1000, max: 4000 }))
      .map(([ch, n]) => ch.repeat(n)),
  },
);

const arbSafeWord = fc
  .array(fc.constantFrom('alpha', 'beta', 'gamma', '記事', '見出し', '確認', 'テスト', '項目', 'メモ', '2026', '😀', '🍣'), {
    minLength: 1,
    maxLength: 4,
  })
  .map(parts => parts.join(''));

const arbEol = fc.constantFrom('\n', '\r\n');

const blocksOf = (text: string) => text.replace(/\r\n?/g, '\n').split(/\n{2,}/).map(b => b.trim()).filter(Boolean);

// ---- 1. Apple Notes HTML -> Markdown --------------------------------------------------------------------------------

test('PBT: htmlToMarkdown never throws on adversarial HTML/titles and preserves safety & hash invariants (300 runs)', async () => {
  const htmlFragments = [
    ...SPECIAL_TOKENS,
    '<div>',
    '</div>',
    '<p>',
    '</p>',
    '<br>',
    '<br/>',
    '<b>',
    '</b>',
    '<b/>',
    '<i>',
    '</i>',
    '<u>',
    '</u>',
    '<s>',
    '</s>',
    '<code>',
    '</code>',
    '<pre>',
    '</pre>',
    '<h1>',
    '</h1>',
    '<h2>',
    '</h2>',
    '<ul>',
    '</ul>',
    '<ol>',
    '</ol>',
    '<li>',
    '</li>',
    '<ul class="com-apple-notes-checklist">',
    '<li class="checked">',
    '<table><tr><td>',
    '</td></tr></table>',
    '<blockquote>',
    '</blockquote>',
    '<hr>',
    '<script>alert(1)</script>',
    '<style>body{color:red}</style>',
    '<iframe src="https://evil.example"></iframe>',
    '<svg onload="alert(1)"></svg>',
    '<a href="javascript:alert(1)">click</a>',
    '<a href="https://example.com/a">link</a>',
    '<img src="data:image/png;base64,notbase64!!!" alt="bad">',
    '<img src="data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=" alt="svg">',
    '<img src="https://example.com/remote.png" alt="remote">',
    '<span style="color:red">styled</span>',
  ];

  const arbHtml = fc.oneof(
    { weight: 3, arbitrary: fc.array(fc.constantFrom(...htmlFragments), { minLength: 0, maxLength: 28 }).map(a => a.join('')) },
    { weight: 2, arbitrary: arbAdversarialText },
    {
      weight: 1,
      arbitrary: fc.integer({ min: 5, max: 30 }).map(d => '<div><ul><li>'.repeat(d) + 'deep' + '</li></ul></div>'.repeat(d)),
    },
  );

  await fc.assert(
    fc.property(arbAdversarialText, arbHtml, arbProfile, (name, htmlBody, dialectProfile) => {
      const res = htmlToMarkdown({ name, htmlBody }, { dialectProfile });

      // Valid framing: frontmatter, trailing single LF, no control characters in normalized title.
      assert.ok(res.markdown.startsWith('---\ntitle: '), 'must start with YAML frontmatter title');
      assert.ok(res.markdown.endsWith('\n'), 'must end with newline');
      assert.ok(!res.markdown.endsWith('\n\n'), 'must end with a single newline');
      assert.ok(res.title.length > 0, 'title must fall back to non-empty');
      assert.doesNotMatch(res.title, /[\u0000-\u001f\u007f-\u009f]/, 'title must not contain control characters');

      // Determinism & normalizedHash invariance across attachmentDir.
      const again = htmlToMarkdown({ name, htmlBody }, { dialectProfile, attachmentDir: 'custom/dir' });
      assert.equal(again.rawHash, res.rawHash);
      assert.equal(again.normalizedHash, res.normalizedHash);

      // Thymer dialect must never emit pipe tables.
      if (dialectProfile === 'thymer') {
        assert.equal(countPipeTables(res.markdown, { skipFences: false }), 0, 'thymer output must not contain pipe tables');
      }

      // Raw <script> tags must never leak unescaped into output.
      assert.doesNotMatch(res.markdown, /<script\b/i, 'raw script tag must never appear');
    }),
    { numRuns: 300 },
  );
});

test('PBT: htmlToMarkdown preserves headings, links, code blocks, and visible text without silent loss (250 runs)', async () => {
  const arbUrlPath = fc
    .array(fc.constantFrom('a', 'b', '1', '2', '-', '_', '/'), { minLength: 1, maxLength: 12 })
    .map(p => `https://example.com/${p.join('')}`);

  const arbElement = fc.oneof(
    fc.tuple(fc.integer({ min: 1, max: 6 }), arbSafeWord).map(([lvl, w]) => ({
      kind: 'heading' as const,
      html: `<h${lvl}>${w}</h${lvl}>`,
      marker: `${'#'.repeat(lvl)} ${w}`,
      token: w,
    })),
    fc.tuple(arbSafeWord, arbUrlPath).map(([label, href]) => ({
      kind: 'link' as const,
      html: `<p><a href="${href}">${label}</a></p>`,
      marker: `[${label}](${href})`,
      token: href,
    })),
    fc.tuple(arbSafeWord, arbSafeWord).map(([a, b]) => ({
      kind: 'code' as const,
      html: `<pre><code>${a}\n${b}</code></pre>`,
      marker: `${a}\n${b}`,
      token: a,
    })),
    arbSafeWord.map(word => ({
      kind: 'para' as const,
      html: `<div>${word}</div>`,
      marker: word,
      token: word,
    })),
  );

  await fc.assert(
    fc.property(
      arbSafeWord,
      fc.array(arbElement, { minLength: 1, maxLength: 6 }),
      arbProfile,
      (title, elements, dialectProfile) => {
        // Use a title distinct from the first block (without Markdown specials) so the duplicate-title stripper does not remove it.
        const distinctTitle = `TITLE-${title}`;
        const htmlBody = elements.map(e => e.html).join('\n');
        const res = htmlToMarkdown({ name: distinctTitle, htmlBody }, { dialectProfile });

        assert.ok(res.markdown.includes(`# ${distinctTitle}`), 'document heading preserved');
        for (const el of elements) {
          assert.ok(res.markdown.includes(el.marker), `expected ${el.kind} marker ${JSON.stringify(el.marker)} in:\n${res.markdown}`);
        }
        assert.equal(normalizeMarkdown(res.markdown), normalizeMarkdown(res.markdown.replace(/\n/g, '\r\n')));
      },
    ),
    { numRuns: 250 },
  );
});

// ---- 2. splitFrontmatterBytes & parseDocumentAst & extractIndexedFields ---------------------------------------------

test('PBT: splitFrontmatterBytes and parseDocumentAst preserve exact byte/UTF-16 offsets and never throw (350 runs)', async () => {
  const arbMaybeFront = fc.oneof(
    fc.constant(''),
    fc.tuple(arbSafeWord, arbEol).map(([title, eol]) => `---${eol}title: ${title}${eol}---${eol}`),
    fc.constant('---\n---\n'),
    fc.constant('---\nunclosed: true\n'),
  );

  const arbMdDoc = fc
    .tuple(
      fc.boolean(), // BOM
      arbMaybeFront,
      fc.oneof(
        arbAdversarialText,
        fc
          .array(
            fc.oneof(
              arbSafeWord.map(w => `# ${w}`),
              fc.constant('#'),
              fc.constant('# '),
              arbSafeWord.map(w => `## ${w}`),
              arbSafeWord.map(w => `Paragraph ${w} with [link](https://example.com)`),
              arbSafeWord.map(w => `\`\`\`ts\n# not heading ${w}\nconst x = 1;\n\`\`\``),
              arbSafeWord.map(w => `- item ${w}\n- next`),
              arbSafeWord.map(w => `> quote ${w}`),
              arbSafeWord.map(w => `| col1 | col2 |\n| --- | --- |\n| ${w} | 1 |`),
            ),
            { minLength: 0, maxLength: 8 },
          )
          .chain(parts => arbEol.map(eol => parts.join(eol + eol) + eol)),
      ),
      arbProfile,
    );

  await fc.assert(
    fc.property(arbMdDoc, ([bom, front, body, profile]) => {
      const content = front + body;
      const rawBytes = new TextEncoder().encode(content);
      const bytes = bom ? new Uint8Array([0xef, 0xbb, 0xbf, ...rawBytes]) : rawBytes;

      // Exact byte partition invariant for splitFrontmatterBytes.
      const split = splitFrontmatterBytes(bytes);
      assert.equal(split.bomLength, hasBom(bytes) ? 3 : 0);
      const rebuilt = new Uint8Array([
        ...bytes.subarray(0, split.bomLength),
        ...(split.frontmatter ?? []),
        ...split.body,
      ]);
      assert.ok(Buffer.from(rebuilt).equals(Buffer.from(bytes)), 'splitFrontmatterBytes must partition bytes losslessly');

      // AST offset invariants.
      const ast = parseDocumentAst(bytes, profile);
      assert.equal(ast.encoding.bom, hasBom(bytes));
      const decoded = decodeStrict(bytes);
      assert.equal(ast.text, decoded);

      for (const node of ast.nodes) {
        const { utf8_start, utf8_end, utf16_start, utf16_end } = node.range;
        assert.ok(utf16_start >= ast.body_offset.utf16, 'AST node must not overlap frontmatter');
        assert.ok(utf8_start >= ast.body_offset.utf8, 'AST node UTF-8 offset must not overlap frontmatter');
        assert.equal(decoded.slice(utf16_start, utf16_end), node.text, 'UTF-16 slice must match node.text');
        assert.equal(
          Buffer.from(bytes.subarray(utf8_start, utf8_end)).toString('utf8'),
          node.text,
          'UTF-8 slice must match node.text',
        );
      }

      // extractIndexedFields must never throw.
      const indexed = extractIndexedFields(bytes, 'folder/sample-note.md', profile);
      assert.equal(typeof indexed.title, 'string');
      assert.ok(indexed.word_count >= 0);
    }),
    { numRuns: 350 },
  );
});

// ---- 3. splitSections & reanchorProposal ----------------------------------------------------------------------------

test('PBT: splitSections slices exact substrings and never splits inside code fences (300 runs)', async () => {
  const arbHeadingLine = fc.oneof(
    fc.constant('#'),
    fc.constant('# '),
    fc.tuple(fc.integer({ min: 1, max: 6 }), arbSafeWord).map(([lvl, w]) => `${'#'.repeat(lvl)} ${w}`),
  );
  const arbFenceBlock = fc
    .tuple(fc.constantFrom('```', '````', '~~~'), arbSafeWord)
    .map(([f, w]) => `${f}\n# inside fence ${w}\n## also inside\n${f}`);

  const arbDoc = fc.oneof(
    arbAdversarialText,
    fc
      .tuple(
        fc.array(fc.oneof(arbHeadingLine, arbFenceBlock, arbSafeWord), { minLength: 0, maxLength: 10 }),
        arbEol,
      )
      .map(([parts, eol]) => parts.join(eol + eol) + eol),
  );

  await fc.assert(
    fc.property(arbDoc, md => {
      const sections = splitSections(md);
      assert.ok(sections.length >= 1, 'splitSections always returns at least one section');

      let prevEnd = 0;
      for (let i = 0; i < sections.length; i++) {
        const s = sections[i];
        assert.equal(s.index, i);
        assert.ok(s.start >= prevEnd, `section ${i} start (${s.start}) overlaps previous end (${prevEnd})`);
        assert.ok(s.end >= s.start && s.end <= md.length);
        assert.equal(md.slice(s.start, s.end), s.content, `section ${i} slice must equal content`);
        // A line inside a fence must never become a section heading.
        assert.ok(!s.heading.includes('# inside fence'), `fenced heading leaked as section: ${s.heading}`);
        prevEnd = s.end;
      }
    }),
    { numRuns: 300 },
  );
});

test('PBT: reanchorProposal produces exact UTF-8/UTF-16 offsets, protects frontmatter, and never throws (350 runs)', async () => {
  const arbUniqueQuote = fc
    .tuple(arbSafeWord, fc.integer({ min: 1000, max: 9999 }))
    .map(([w, n]) => `UNIQUE_${w}_${n}`);

  await fc.assert(
    fc.property(
      fc.boolean(), // BOM
      fc.boolean(), // has frontmatter
      arbEol,
      arbSafeWord, // frontmatter title
      arbSafeWord, // prefix prose
      arbUniqueQuote, // target quote
      arbSafeWord, // suffix prose
      arbProfile,
      (bom, hasFm, eol, fmTitle, prefix, quote, suffix, profile) => {
        const front = hasFm ? `---${eol}title: FM_ONLY_${fmTitle}${eol}---${eol}` : '';
        const body = `# 章${eol}${eol}${prefix} ${quote} ${suffix}${eol}${eol}## 次${eol}終わり${eol}`;
        const full = front + body;
        const rawBytes = new TextEncoder().encode(full);
        const bytes = bom ? new Uint8Array([0xef, 0xbb, 0xbf, ...rawBytes]) : rawBytes;
        const decoded = decodeStrict(bytes);
        const bodyStart = (bom ? 1 : 0) + front.length;

        // 1. Unique body quote must anchor at exact UTF-8 and UTF-16 coordinates.
        const anchored = reanchorProposal({ bytes, expectedBefore: quote, dialectProfile: profile });
        assert.equal(anchored.status, 'anchored', `expected anchored for ${JSON.stringify(quote)}`);
        if (anchored.status === 'anchored') {
          assert.ok(anchored.utf16_start >= bodyStart, 'anchored offset must be inside body');
          assert.equal(decoded.slice(anchored.utf16_start, anchored.utf16_end), quote);
          assert.equal(Buffer.from(bytes.subarray(anchored.utf8_start, anchored.utf8_end)).toString('utf8'), quote);
        }

        // 2. Frontmatter-only text must NEVER anchor.
        if (hasFm) {
          const fmRes = reanchorProposal({ bytes, expectedBefore: `FM_ONLY_${fmTitle}`, dialectProfile: profile });
          assert.equal(fmRes.status, 'stale', 'frontmatter quote must never anchor');
        }
      },
    ),
    { numRuns: 200 },
  );

  // Adversarial reanchorProposal fuzzing: never throws, and any anchored result has exact slices.
  await fc.assert(
    fc.property(fc.boolean(), arbAdversarialText, arbAdversarialText, arbProfile, (bom, text, quote, profile) => {
      const raw = new TextEncoder().encode(text);
      const bytes = bom ? new Uint8Array([0xef, 0xbb, 0xbf, ...raw]) : raw;
      const decoded = decodeStrict(bytes);
      const { frontmatter } = splitFrontmatterBytes(bytes);
      const bodyStart = (bom ? 1 : 0) + (frontmatter ? decodeStrict(frontmatter).length : 0);

      const res = reanchorProposal({ bytes, expectedBefore: quote, dialectProfile: profile });
      if (res.status === 'anchored') {
        assert.ok(res.utf16_start >= bodyStart, 'anchored quote must never be inside frontmatter');
        assert.equal(decoded.slice(res.utf16_start, res.utf16_end), quote);
        assert.equal(Buffer.from(bytes.subarray(res.utf8_start, res.utf8_end)).toString('utf8'), quote);
      }
    }),
    { numRuns: 150 },
  );
});

// ---- 4. 3-way Block Diff (Handoff / Conflict Detection) -------------------------------------------------------------

test('PBT: threeWayBlockDiff never silently drops blocks on any side and respects 3-way algebra (400 runs)', async () => {
  const arbBlock = fc.oneof(
    arbSafeWord.map(w => `段落 ${w}`),
    arbSafeWord.map(w => `# 見出し ${w}`),
    arbSafeWord.map(w => `- 項目 ${w}`),
    fc.constant('#'),
  );
  const arbDocBlocks = fc.array(arbBlock, { minLength: 0, maxLength: 8 });

  const joinBlocks = (blocks: string[], eol: string) => blocks.join(eol + eol);

  await fc.assert(
    fc.property(arbDocBlocks, arbDocBlocks, arbDocBlocks, arbEol, arbEol, (baseB, extB, authB, eol1, eol2) => {
      const baseText = joinBlocks(baseB, eol1);
      const externalText = joinBlocks(extB, eol2);
      const authorText = joinBlocks(authB, eol1);

      const res = threeWayBlockDiff({ baseText, externalText, authorText });

      // Lossless sequence invariant: concatenating each side across all blocks reconstructs that side's blocks exactly.
      const reconstruct = (side: 'base' | 'external' | 'author') =>
        res.blocks.map(b => b[side]).filter(Boolean).join('\n\n');

      assert.equal(reconstruct('base'), blocksOf(baseText).join('\n\n'), 'base blocks silently lost or reordered');
      assert.equal(reconstruct('external'), blocksOf(externalText).join('\n\n'), 'external blocks silently lost or reordered');
      assert.equal(reconstruct('author'), blocksOf(authorText).join('\n\n'), 'author blocks silently lost or reordered');

      // Conflict flag consistency.
      assert.equal(res.hasConflicts, res.blocks.some(b => b.status === 'conflict'));

      // Status semantics on every block.
      for (const b of res.blocks) {
        if (b.status === 'unchanged') assert.equal(b.external, b.author);
        if (b.status === 'author_only') {
          assert.equal(b.external, b.base);
          assert.notEqual(b.author, b.base);
        }
        if (b.status === 'external_only') {
          assert.equal(b.author, b.base);
          assert.notEqual(b.external, b.base);
        }
        if (b.status === 'conflict') {
          assert.notEqual(b.external, b.author);
          assert.notEqual(b.external, b.base);
          assert.notEqual(b.author, b.base);
        }
      }

      // One-sided edit invariance: external unchanged -> zero conflicts & zero external_only.
      const authorOnly = threeWayBlockDiff({ baseText, externalText: baseText, authorText });
      assert.equal(authorOnly.hasConflicts, false);
      assert.ok(authorOnly.blocks.every(b => b.status === 'unchanged' || b.status === 'author_only'));

      // Symmetric: author unchanged -> zero conflicts & zero author_only.
      const externalOnly = threeWayBlockDiff({ baseText, externalText, authorText: baseText });
      assert.equal(externalOnly.hasConflicts, false);
      assert.ok(externalOnly.blocks.every(b => b.status === 'unchanged' || b.status === 'external_only'));

      // Identical edits on both sides -> zero conflicts, all unchanged.
      const sameEdits = threeWayBlockDiff({ baseText, externalText: authorText, authorText });
      assert.equal(sameEdits.hasConflicts, false);
      assert.ok(sameEdits.blocks.every(b => b.status === 'unchanged'));
    }),
    { numRuns: 300 },
  );

  // Adversarial fuzzing for threeWayBlockDiff: never throws.
  await fc.assert(
    fc.property(arbAdversarialText, arbAdversarialText, arbAdversarialText, (baseText, externalText, authorText) => {
      const res = threeWayBlockDiff({ baseText, externalText, authorText });
      assert.equal(res.hasConflicts, res.blocks.some(b => b.status === 'conflict'));
    }),
    { numRuns: 100 },
  );
});

// ---- Deterministic regression tests for counterexamples found by property tests -------------------------------------

test('regression: htmlToMarkdown preserves newlines (including 3+ consecutive newlines) inside <pre><code> and <pre><br>', () => {
  const fromCode = htmlToMarkdown(
    { name: 'CodeNote', htmlBody: '<div><pre><code>const a = 1;\n  const b = 2;</code></pre></div>' },
    { dialectProfile: 'plain' },
  );
  assert.ok(
    fromCode.markdown.includes('```\nconst a = 1;\n  const b = 2;\n```'),
    `expected preserved multiline code block, got:\n${fromCode.markdown}`,
  );

  const fromBr = htmlToMarkdown(
    { name: 'BrCodeNote', htmlBody: '<div><pre>line1<br>line2</pre></div>' },
    { dialectProfile: 'plain' },
  );
  assert.ok(
    fromBr.markdown.includes('```\nline1\nline2\n```'),
    `expected <br> inside <pre> to stay a newline, got:\n${fromBr.markdown}`,
  );

  const fromBlankLines = htmlToMarkdown(
    { name: 'BlankCodeNote', htmlBody: '<div><pre><code>a\n\n\nb</code></pre></div>' },
    { dialectProfile: 'plain' },
  );
  assert.ok(
    fromBlankLines.markdown.includes('```\na\n\n\nb\n```'),
    `expected 3 consecutive newlines inside <pre> to survive verbatim, got:\n${fromBlankLines.markdown}`,
  );
});
