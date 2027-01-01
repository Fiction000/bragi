import test from 'node:test';
import assert from 'node:assert/strict';
import * as fc from 'fast-check';
import { getSchema } from '@tiptap/core';
import { parseDocument } from 'yaml';
import { splitSections, threeWayBlockDiff } from '@wle/store';
import { reviewSections } from '../review.mjs';
import {
  createMarkdownManager,
  fileStyle,
  markdownExtensions,
  readSource,
  serializeMarkdown,
  withFileStyle,
} from '../src/markdown.mjs';
import { lenientText, strictText } from '../src/markdown-escape.mjs';
import {
  extractFrontmatterTitle,
  parseFrontmatter,
  patchFrontmatter,
  splitFrontmatter,
} from '../frontmatter.mjs';
import {
  createSourceSession,
  parseSourceEdit,
  validateRawFrontmatter,
} from '../src/source-mode.mjs';
import { mergeDraft } from '../src/conflict-resolve.mjs';
import { tokenDiff } from '../src/finish-summary.mjs';
import { readableDiff, replaceReviewQuote } from '../src/review-diff.mjs';
import { changedSpan } from '../src/changed-span.mjs';

const extensions = markdownExtensions();
const manager = createMarkdownManager(extensions);
const schema = getSchema(extensions);

const norm = s => s.replace(/\r\n?/g, '\n').replace(/[ \t]+\n/g, '\n').trim();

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
  '> ',
  '- ',
  '* ',
  '+ ',
  '1. ',
  '1) ',
  '- [ ] ',
  '- [x] ',
  '- [X] ',
  '| a | b |',
  '| --- | --- |',
  '**bold**',
  '__bold__',
  '*em*',
  '_em_',
  '~~strike~~',
  '`code`',
  '[[wikilink]]',
  '**機能（ベータ）**は',
  '[リンク](https://example.com)',
  '![図](images/a.png)',
  '[^1]',
  '[^1]: 注記',
  '> [!NOTE]\n> 注意',
  '<!-- comment -->',
  '<details><summary>開く</summary>本文</details>',
  '&amp;',
  '&lt;tag&gt;',
  '日本語の文章。',
  '絵文字😀🍣🚀',
  '\u0000',
  '\u0007',
  '\u001b',
  '\u007f',
  '\u0085',
  '\u200b',
  '\ufeff',
  '\\',
  '\\*',
  '[[[nested]]]',
  '***___~~~',
];

const arbAdversarialText = fc.oneof(
  { weight: 3, arbitrary: fc.array(fc.constantFrom(...SPECIAL_TOKENS), { minLength: 0, maxLength: 24 }).map(a => a.join('')) },
  { weight: 2, arbitrary: fc.string({ minLength: 0, maxLength: 160 }) },
  {
    weight: 1,
    arbitrary: fc
      .tuple(fc.constantFrom('#', 'a', 'あ', '😀', '*', '>', '-', '|', '`', '['), fc.integer({ min: 1000, max: 4000 }))
      .map(([ch, n]) => ch.repeat(n)),
  },
);

const arbSafeWord = fc
  .array(fc.constantFrom('alpha', 'beta', 'gamma', '記事', '見出し', '構成', '確認', 'テスト', '2026', '😀', '🍣'), {
    minLength: 1,
    maxLength: 3,
  })
  .map(parts => parts.join(''));

const arbEol = fc.constantFrom('\n', '\r\n');

const collectText = node => (node.type === 'text' ? node.text : (node.content ?? []).map(collectText).join(''));

// ---- 1. Editor Markdown Parse / Serialize / Shielded Round-Trip -----------------------------------------------------

test('PBT: editor Markdown round-trip preserves structure, special symbols, and idempotence (250 runs)', async () => {
  const arbBlock = fc.oneof(
    // Headings including bare `#` and `# ` edge cases
    fc.constant('#'),
    fc.constant('# '),
    fc.constant('## '),
    fc.tuple(fc.integer({ min: 1, max: 6 }), arbSafeWord).map(([lvl, w]) => `${'#'.repeat(lvl)} ${w}`),
    // Plain paragraphs, inline formatting, links, wikilinks, CJK punctuation boundary stars
    arbSafeWord.map(w => `本文 ${w} の段落です。`),
    fc.tuple(arbSafeWord, arbSafeWord).map(([a, b]) => `**${a}** と *${b}* と \`code_${a}\``),
    fc.tuple(arbSafeWord, arbSafeWord).map(([label, path]) => `[${label}](https://example.com/${encodeURIComponent(path)})`),
    arbSafeWord.map(w => `[[${w}]] を参照する。`),
    arbSafeWord.map(w => `**${w}（注記）**は重要。`),
    // Code fences (backtick and tilde, with `#` inside)
    fc.tuple(fc.constantFrom('```js', '~~~txt', '````md'), arbSafeWord).map(([open, w]) => {
      const close = open.startsWith('~') ? '~~~' : open.startsWith('````') ? '````' : '```';
      return `${open}\n# code comment ${w}\nconst v = "${w}";\n${close}`;
    }),
    // Lists, quotes, tables, protected blocks
    fc.tuple(arbSafeWord, arbSafeWord).map(([a, b]) => `- ${a}\n- ${b}`),
    fc.tuple(arbSafeWord, arbSafeWord).map(([a, b]) => `- [ ] ${a}\n- [x] ${b}`),
    arbSafeWord.map(w => `> 引用 ${w}`),
    fc.tuple(arbSafeWord, arbSafeWord).map(([a, b]) => `| 項目 | 値 |\n| --- | --- |\n| ${a} | ${b} |`),
    arbSafeWord.map(w => `> [!NOTE]\n> ${w}`),
    arbSafeWord.map(w => `<!-- ${w} -->`),
  );

  await fc.assert(
    fc.property(
      fc.array(arbBlock, { minLength: 1, maxLength: 5 }),
      arbEol,
      fc.constantFrom('', '\n', '\n\n'),
      (blocks, eol, trailingLf) => {
        const trailing = eol === '\r\n' ? trailingLf.replace(/\n/g, '\r\n') : trailingLf;
        const source = blocks.map(b => (eol === '\r\n' ? b.replace(/\n/g, '\r\n') : b)).join(eol + eol) + trailing;

        const first = readSource(manager, schema, source);
        assert.ok(first.doc !== null, `structured markdown should parse into schema doc:\n${JSON.stringify(source)}`);
        assert.equal(first.editable, true, `structured markdown should be editable:\n${JSON.stringify(source)}`);

        const style = fileStyle(source);
        const saved = withFileStyle(serializeMarkdown(manager, first.doc), style);
        assert.equal(saved, source, `byte-for-byte round-trip drift:\nsource=${JSON.stringify(source)}\nsaved=${JSON.stringify(saved)}`);
        assert.equal(fileStyle(saved).crlf, style.crlf, 'line ending style must be preserved');
        assert.equal(fileStyle(saved).trailing, style.trailing, 'trailing newlines must be preserved');

        // Idempotence: second parse+serialize equals first saved output byte-for-byte.
        const second = readSource(manager, schema, saved);
        assert.equal(second.editable, true, 'round-tripped output must remain editable');
        const savedAgain = withFileStyle(serializeMarkdown(manager, second.doc), fileStyle(saved));
        assert.equal(savedAgain, saved, 'serialize(parse(saved)) must be idempotent');
      },
    ),
    { numRuns: 250 },
  );
});

test('PBT: editor Markdown parse/serialize/escape never throw on adversarial inputs (300 runs)', async () => {
  await fc.assert(
    fc.property(arbAdversarialText, source => {
      // readSource must never throw; if editable, round-trip norm must hold.
      const res = readSource(manager, schema, source);
      if (res.editable && res.doc) {
        const out = withFileStyle(serializeMarkdown(manager, res.doc), fileStyle(source));
        assert.equal(norm(out), norm(source), `editable adversarial input drifted: ${JSON.stringify(source)}`);
      }
      // Escape helpers must never throw.
      assert.equal(typeof lenientText(source), 'string');
      assert.equal(typeof strictText(source), 'string');
    }),
    { numRuns: 300 },
  );
});

test('PBT: paragraph text with special Markdown symbols survives serialize -> parse without silent loss (200 runs)', async () => {
  // Single-line paragraph text that a writer can type directly in the editor (no newlines, non-whitespace content).
  const arbInlineChars = fc.array(
    fc.constantFrom(
      'a',
      'b',
      '1',
      ' ',
      'あ',
      '😀',
      '#',
      '*',
      '_',
      '~',
      '`',
      '\\',
      '[',
      ']',
      '<',
      '>',
      '&',
      '-',
      '+',
      '.',
      ')',
      '(',
      ':',
      '|',
      '!',
    ),
    { minLength: 1, maxLength: 32 },
  ).map(arr => arr.join('')).filter(s => s.trim().length > 0);

  await fc.assert(
    fc.property(arbInlineChars, text => {
      const doc = { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] };
      const serialized = serializeMarkdown(manager, doc);
      const reparsed = readSource(manager, schema, serialized);
      assert.ok(reparsed.doc !== null, `reparse failed for text=${JSON.stringify(text)}, serialized=${JSON.stringify(serialized)}`);
      assert.equal(
        reparsed.doc.content.length,
        1,
        `paragraph split into ${reparsed.doc.content.length} blocks: input=${JSON.stringify(text)}, serialized=${JSON.stringify(serialized)}`,
      );
      const [node] = reparsed.doc.content;
      const headingIntent = /^ {0,3}(#{1,6})[ \t]+(\S[\s\S]*?)[ \t]*$/.exec(text);
      if (/^ {4}/.test(text)) {
        // CommonMark indented code block (4+ leading spaces) is preserved verbatim as protectedBlock or codeBlock.
        assert.ok(node.type === 'protectedBlock' || node.type === 'codeBlock', `unexpected node type ${node.type}`);
        const got = node.type === 'protectedBlock' ? node.attrs.raw : collectText(node);
        assert.equal(got.trim(), text.trim(), `indented text mismatch: input=${JSON.stringify(text)}, got=${JSON.stringify(got)}`);
      } else if (headingIntent) {
        // Bragi intentionally lets `# <text>` with heading text become an ATX heading (see protected-blocks.test.mjs),
        // or shields it as protectedBlock when exact escape spelling differs.
        assert.ok(node.type === 'heading' || node.type === 'protectedBlock', `unexpected node type ${node.type} for ${JSON.stringify(text)}`);
        if (node.type === 'heading') {
          assert.equal(node.attrs?.level, headingIntent[1].length);
          assert.equal(collectText(node).trim(), headingIntent[2].trim(), `heading body mismatch: input=${JSON.stringify(text)}, serialized=${JSON.stringify(serialized)}`);
        } else {
          assert.equal(node.attrs.raw, serialized);
        }
      } else {
        assert.equal(
          node.type,
          'paragraph',
          `mutated block type to ${node.type}: input=${JSON.stringify(text)}, serialized=${JSON.stringify(serialized)}`,
        );
        assert.equal(
          collectText(node).trim(),
          text.trim(),
          `paragraph text mismatch: input=${JSON.stringify(text)}, serialized=${JSON.stringify(serialized)}, got=${JSON.stringify(collectText(node))}`,
        );
      }
    }),
    { numRuns: 200 },
  );
});

// ---- 2. Frontmatter & Source Mode (split / patch / raw handoff) -----------------------------------------------------

test('PBT: splitFrontmatter, parseFrontmatter, extractFrontmatterTitle never throw and split is lossless (400 runs)', async () => {
  await fc.assert(
    fc.property(arbAdversarialText, raw => {
      const { front, body } = splitFrontmatter(raw);
      assert.equal(front + body, raw, 'front + body must equal raw byte-for-byte');

      const parsed = parseFrontmatter(front);
      assert.ok(['none', 'ok', 'invalid'].includes(parsed.status));

      const titleRes = extractFrontmatterTitle(raw);
      assert.ok(titleRes.title === null || typeof titleRes.title === 'string');
      assert.equal(typeof titleRes.body, 'string');

      const validated = validateRawFrontmatter(front);
      assert.equal(typeof validated.ok, 'boolean');
    }),
    { numRuns: 400 },
  );
});

test('PBT: patchFrontmatter preserves untouched metadata/comments/CRLF and round-trips edits across all kinds (350 runs)', async () => {
  const arbYamlScalarPiece = fc.constantFrom(
    'a',
    'b',
    ' ',
    ':',
    '#',
    '-',
    '"',
    "'",
    '\\',
    '[',
    ']',
    '{',
    '}',
    ',',
    '&',
    '*',
    '!',
    '|',
    '>',
    '%',
    '@',
    '`',
    '?',
    '日本語',
    '📝',
    '---',
    '...',
    'true',
    'false',
    'null',
    '~',
    '0',
    '42',
  );
  const arbSingleLineVal = fc.array(arbYamlScalarPiece, { minLength: 0, maxLength: 10 }).map(a => a.join(''));
  const arbMultilineVal = fc
    .array(fc.oneof(arbSingleLineVal, fc.constant('---'), fc.constant('')), { minLength: 1, maxLength: 5 })
    .map(lines => lines.join('\n'));
  const arbListVal = fc.array(arbSingleLineVal.filter(s => s.length > 0), { minLength: 0, maxLength: 5 });
  const arbDateVal = fc
    .tuple(fc.integer({ min: 2000, max: 2099 }), fc.integer({ min: 1, max: 12 }), fc.integer({ min: 1, max: 28 }))
    .map(([y, m, d]) => `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`);

  const toJS = front => parseDocument(front.replace(/^---\r?\n/, '').replace(/\r?\n---[ \t]*(?:\r?\n)+$/, '')).toJS() ?? {};

  await fc.assert(
    fc.property(
      arbEol,
      arbSingleLineVal,
      fc.boolean(),
      arbListVal,
      arbMultilineVal,
      arbDateVal,
      fc.boolean(), // also add a new key
      (eol, newTitle, newPub, newTags, newSummary, newDate, doAdd) => {
        const front = [
          '---',
          '# keep this comment',
          'title: "orig"',
          'published: false',
          'tags:',
          '  - alpha',
          '  - beta',
          'summary: |',
          '  line one',
          'date: 2026-01-01',
          'nested:',
          '  owner: untouched',
          '---',
          '',
          '',
        ].join(eol);

        const changes = {
          set: {
            title: newTitle,
            published: newPub,
            tags: newTags,
            summary: newSummary,
            date: newDate,
          },
          ...(doAdd ? { add: [{ key: 'extra_key', kind: 'string', value: newTitle }] } : {}),
        };

        const patched = patchFrontmatter(front, changes);

        // Delimiters must never break when body is attached.
        assert.equal(splitFrontmatter(patched + '# Body' + eol).front, patched);

        // CRLF preservation.
        if (eol === '\r\n') {
          assert.doesNotMatch(patched.replace(/\r\n/g, ''), /\n/, 'CRLF must be preserved everywhere');
        }

        // Comment and read-only nested metadata must survive untouched.
        assert.ok(patched.includes('# keep this comment'), 'comment must not be lost');
        const js = toJS(patched);
        assert.deepEqual(js.nested, { owner: 'untouched' }, 'read-only nested object must survive untouched');

        // Edited values must round-trip faithfully.
        assert.equal(js.title, newTitle);
        assert.equal(js.published, newPub);
        assert.deepEqual((js.tags ?? []).map(String), newTags);
        assert.equal(js.summary, newSummary);
        assert.equal(js.date, newDate);
        if (doAdd) assert.equal(js.extra_key, newTitle);
      },
    ),
    { numRuns: 350 },
  );
});

test('PBT: parseSourceEdit preserves untouched frontmatter/body byte-for-byte and handles BOM & CRLF (300 runs)', async () => {
  await fc.assert(
    fc.property(
      fc.boolean(), // BOM
      arbEol,
      arbSafeWord,
      arbSafeWord,
      arbSafeWord,
      arbSafeWord,
      (bom, eol, title, newTitle, bodyA, bodyB) => {
        const prefix = bom ? '\uFEFF' : '';
        const originalFront = `${prefix}---${eol}# note${eol}title: ${title}${eol}---${eol}${eol}`;
        const originalBody = `# ${title}${eol}${eol}${bodyA}${eol}`;
        const session = createSourceSession(originalFront, originalBody);

        // 1. Unedited round-trip: byte-for-byte identical, changed === false.
        const unchanged = parseSourceEdit(session.text, {
          originalFront,
          originalBody,
          hadCrlf: session.hadCrlf,
        });
        assert.equal(unchanged.ok, true);
        assert.equal(unchanged.changed, false);
        assert.equal(unchanged.front, originalFront);
        assert.equal(unchanged.body, originalBody);

        // 2. Body-only edit: frontmatter preserved verbatim (including BOM, comments, and EOL).
        const editedBodyDisplay = `# ${title}\n\n${bodyB}\n`;
        const bodyEdited = parseSourceEdit(session.entryFront.replace(/\r\n/g, '\n') + editedBodyDisplay, {
          originalFront,
          originalBody,
          hadCrlf: session.hadCrlf,
        });
        assert.equal(bodyEdited.ok, true);
        assert.equal(bodyEdited.front, originalFront, 'untouched frontmatter must stay byte-identical');
        assert.equal(bodyEdited.frontChanged, false);

        // 3. Frontmatter-only edit (including BOM-prefixed files): stays in `front`, never leaks into `body`.
        const editedFrontDisplay = `${prefix}---\n# note\ntitle: ${newTitle}\n---\n\n`;
        const frontEdited = parseSourceEdit(editedFrontDisplay + originalBody.replace(/\r\n/g, '\n'), {
          originalFront,
          originalBody,
          hadCrlf: session.hadCrlf,
        });
        assert.equal(frontEdited.ok, true, `front edit failed: ${JSON.stringify(frontEdited)}`);
        assert.equal(frontEdited.body, originalBody, 'frontmatter-only edit must not corrupt body');
        assert.ok(frontEdited.front.includes(`title: ${newTitle}`), 'frontmatter edit must be kept in front');
        assert.equal(frontEdited.front.startsWith(prefix + '---'), true, 'BOM and delimiter must stay in front');
      },
    ),
    { numRuns: 150 },
  );

  // Adversarial fuzzing on parseSourceEdit: never throws.
  await fc.assert(
    fc.property(arbAdversarialText, arbAdversarialText, arbAdversarialText, fc.boolean(), (text, origFront, origBody, hadCrlf) => {
      const res = parseSourceEdit(text, { originalFront: origFront, originalBody: origBody, hadCrlf });
      assert.equal(typeof res.ok, 'boolean');
    }),
    { numRuns: 150 },
  );
});

// ---- 3. Diff / Handoff / 3-Way Merge Draft / Quote Replacement ------------------------------------------------------

test('PBT: mergeDraft + threeWayBlockDiff preserves every edited & conflicted block without silent loss (350 runs)', async () => {
  const arbBlock = fc.oneof(
    arbSafeWord.map(w => `段落_${w}`),
    arbSafeWord.map(w => `# 見出し_${w}`),
    arbSafeWord.map(w => `- 項目_${w}`),
  );
  const arbBlocks = fc.array(arbBlock, { minLength: 0, maxLength: 7 });

  await fc.assert(
    fc.property(arbBlocks, arbBlocks, arbBlocks, arbEol, (baseB, extB, authB, eol) => {
      const baseText = baseB.join(eol + eol);
      const externalText = extB.join(eol + eol);
      const authorText = authB.join(eol + eol);

      const { blocks } = threeWayBlockDiff({ baseText, externalText, authorText });
      const merged = mergeDraft(blocks);

      // Every non-empty edited or conflicting side must survive into the hand-merge draft.
      for (const b of blocks) {
        if (b.status === 'external_only' && b.external) {
          assert.ok(merged.includes(b.external), `external_only block lost: ${JSON.stringify(b.external)}`);
        } else if (b.status === 'author_only' && b.author) {
          assert.ok(merged.includes(b.author), `author_only block lost: ${JSON.stringify(b.author)}`);
        } else if (b.status === 'unchanged' && b.author) {
          assert.ok(merged.includes(b.author), `unchanged block lost: ${JSON.stringify(b.author)}`);
        } else if (b.status === 'conflict') {
          if (b.author) assert.ok(merged.includes(b.author), `conflict author block lost: ${JSON.stringify(b.author)}`);
          if (b.external) assert.ok(merged.includes(b.external), `conflict external block lost: ${JSON.stringify(b.external)}`);
        }
      }

      // One-sided edits: mergeDraft must exactly match the edited side.
      const onlyAuthor = threeWayBlockDiff({ baseText, externalText: baseText, authorText });
      const expectedAuthor = authB.filter(Boolean).join('\n\n');
      assert.equal(mergeDraft(onlyAuthor.blocks), expectedAuthor ? `${expectedAuthor}\n` : '');

      const onlyExternal = threeWayBlockDiff({ baseText, externalText, authorText: baseText });
      const expectedExternal = extB.filter(Boolean).join('\n\n');
      assert.equal(mergeDraft(onlyExternal.blocks), expectedExternal ? `${expectedExternal}\n` : '');
    }),
    { numRuns: 350 },
  );
});

test('PBT: tokenDiff, readableDiff, replaceReviewQuote, changedSpan preserve exact reconstruction & never throw (400 runs)', async () => {
  const reconstructBefore = segs => segs.filter(s => s.type !== 'ins').map(s => s.text).join('');
  const reconstructAfter = segs => segs.filter(s => s.type !== 'del').map(s => s.text).join('');

  await fc.assert(
    fc.property(arbAdversarialText, arbAdversarialText, (before, after) => {
      // tokenDiff exact bidirectional reconstruction
      const tSegs = tokenDiff(before, after);
      assert.equal(reconstructBefore(tSegs), before, 'tokenDiff must reconstruct `before` losslessly');
      assert.equal(reconstructAfter(tSegs), after, 'tokenDiff must reconstruct `after` losslessly');

      // readableDiff exact bidirectional reconstruction
      const rSegs = readableDiff(before, after);
      assert.equal(reconstructBefore(rSegs), before, 'readableDiff must reconstruct `before` losslessly');
      assert.equal(reconstructAfter(rSegs), after, 'readableDiff must reconstruct `after` losslessly');

      // changedSpan prefix/suffix agreement & no split surrogate pairs
      const span = changedSpan(before, after);
      if (span !== null) {
        assert.equal(before.slice(0, span.start), after.slice(0, span.start));
        assert.equal(before.slice(span.beforeEnd), after.slice(span.afterEnd));
        assert.ok(span.start <= span.beforeEnd && span.start <= span.afterEnd);
      }
    }),
    { numRuns: 250 },
  );

  await fc.assert(
    fc.property(arbAdversarialText, arbAdversarialText, arbAdversarialText, arbAdversarialText, (prefix, quote, suffix, replacement) => {
      const source = prefix + quote + suffix;
      const result = replaceReviewQuote(source, prefix.length, quote.length, replacement);
      assert.equal(typeof result, 'string');
      if (replacement !== '') {
        assert.equal(result, prefix + replacement + suffix, 'non-empty replacement must not alter surrounding text');
      }
    }),
    { numRuns: 150 },
  );
});

test('PBT: editor reviewSections matches store splitSections across LF and CRLF documents (250 runs)', async () => {
  const arbLine = fc.oneof(
    fc.constant('#'),
    fc.constant('# '),
    arbSafeWord.map(w => `# ${w}`),
    arbSafeWord.map(w => `## ${w}`),
    fc.constant('```js'),
    fc.constant('```'),
    fc.constant('~~~'),
    arbSafeWord.map(w => `本文 ${w}`),
    fc.constant(''),
  );
  const arbDoc = fc
    .tuple(fc.array(arbLine, { minLength: 0, maxLength: 10 }), arbEol)
    .map(([lines, eol]) => lines.join(eol));

  await fc.assert(
    fc.property(arbDoc, md => {
      const fromEditor = reviewSections(md);
      const fromStore = splitSections(md);
      assert.equal(fromEditor.length, fromStore.length, `section count mismatch on ${JSON.stringify(md)}`);
      for (let i = 0; i < fromStore.length; i++) {
        assert.equal(fromEditor[i].heading, fromStore[i].heading);
        assert.equal(fromEditor[i].section_id, fromStore[i].section_id);
        assert.equal(fromEditor[i].section_sha, fromStore[i].section_sha);
        assert.equal(fromEditor[i].content, fromStore[i].content);
        assert.equal(fromEditor[i].start, fromStore[i].start);
        assert.equal(fromEditor[i].end, fromStore[i].end);
      }
    }),
    { numRuns: 250 },
  );
});

// ---- Deterministic regression tests for counterexamples found by property tests -------------------------------------

test('regression: paragraph text with block-start markers (bare #, -, +, 1., ---) round-trips without silent loss', () => {
  for (const text of ['#', '# ', '#  ', '##', '##  ', '-', '- a', '+', '+ a', '1.', '1. a', '1) a', '---', 'a\n---', 'a\n===', ' > q', 'a\n> q']) {
    const doc = { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] };
    const serialized = serializeMarkdown(manager, doc);
    const reparsed = readSource(manager, schema, serialized);
    assert.ok(reparsed.doc !== null, `reparse failed for ${JSON.stringify(text)}`);
    assert.equal(reparsed.doc.content.length, 1, `block split on ${JSON.stringify(text)} -> ${JSON.stringify(serialized)}`);
    assert.equal(reparsed.doc.content[0].type, 'paragraph', `mutated block type on ${JSON.stringify(text)} -> ${JSON.stringify(serialized)}`);
    assert.equal(collectText(reparsed.doc), text, `text lost on ${JSON.stringify(text)} -> ${JSON.stringify(serialized)}`);
  }
});

test('regression: paragraph marker followed by formatted inline node stays a single paragraph', () => {
  const bold = value => ({ type: 'text', text: value, marks: [{ type: 'bold' }] });
  const cases = [
    [{ type: 'text', text: '本文\n+ ' }, bold('例')],
    [{ type: 'text', text: '本文\n- ' }, bold('例')],
    [{ type: 'text', text: '本文\n1. ' }, bold('例')],
    [{ type: 'text', text: '+ ' }, bold('例')],
    [{ type: 'text', text: '- ' }, bold('例')],
    [{ type: 'text', text: '1. ' }, bold('例')],
    [{ type: 'text', text: '2. ' }, bold('例')],
    [{ type: 'text', text: '本文\n2. ' }, bold('例')],
  ];
  for (const content of cases) {
    const doc = { type: 'doc', content: [{ type: 'paragraph', content }] };
    const serialized = serializeMarkdown(manager, doc);
    const reparsed = readSource(manager, schema, serialized);
    assert.ok(reparsed.doc !== null, `reparse failed for ${JSON.stringify(serialized)}`);
    assert.equal(reparsed.doc.content.length, 1, `paragraph split into ${reparsed.doc.content.length} blocks: ${JSON.stringify(serialized)}`);
    assert.equal(reparsed.doc.content[0].type, 'paragraph', `mutated block type to ${reparsed.doc.content[0].type}: ${JSON.stringify(serialized)}`);
    assert.equal(collectText(reparsed.doc.content[0]), content.map(n => n.text).join(''), `text mismatch: ${JSON.stringify(serialized)}`);
  }
});

test('regression: paragraph continuation lines with non-interrupting markers stay native paragraphs in readSource', () => {
  for (const source of ['本文\n2. 続き', '本文\n+', '本文\n2) 続き', '本文\n0. 続き', '本文\n1.', '本文\n2.  ', '- ', '+ ', '1. ', '1) ', '2. ', '* ']) {
    const parsed = readSource(manager, schema, source);
    assert.equal(parsed.editable, true, JSON.stringify(source));
    assert.equal(parsed.doc.content.length, 1, JSON.stringify(source));
    assert.equal(parsed.doc.content[0].type, 'paragraph', `regressed from paragraph for ${JSON.stringify(source)}`);
    assert.equal(collectText(parsed.doc.content[0]), source, `text mismatch for ${JSON.stringify(source)}`);
    const saved = withFileStyle(serializeMarkdown(manager, parsed.doc), fileStyle(source));
    assert.equal(saved, source, `round-trip drift for ${JSON.stringify(source)}: ${JSON.stringify(saved)}`);
  }
  for (const source of ['本文  \n2. 続き', '本文  \n+']) {
    const parsed = readSource(manager, schema, source);
    assert.equal(parsed.editable, true, JSON.stringify(source));
    assert.equal(parsed.doc.content.length, 1, JSON.stringify(source));
    assert.equal(parsed.doc.content[0].type, 'paragraph', `regressed from paragraph for ${JSON.stringify(source)}`);
    assert.equal(withFileStyle(serializeMarkdown(manager, parsed.doc), fileStyle(source)), source);
  }
});

test('regression: list markers followed by 2+ spaces stay paragraphs instead of becoming lists or protectedBlocks', () => {
  for (const text of ['-  ', '-   ', '+  ', '+   ', '1.  ', '1)  ', '2.  ', '*  ', '本文\n+  ', '本文\n1.  ', '本文\n*  ']) {
    const doc = { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] };
    const serialized = serializeMarkdown(manager, doc);
    const reparsed = readSource(manager, schema, serialized);
    assert.ok(reparsed.doc !== null, `reparse failed for ${JSON.stringify(text)}`);
    assert.equal(reparsed.doc.content.length, 1, `block split on ${JSON.stringify(text)} -> ${JSON.stringify(serialized)}`);
    assert.equal(reparsed.doc.content[0].type, 'paragraph', `mutated block type to ${reparsed.doc.content[0].type} on ${JSON.stringify(text)} -> ${JSON.stringify(serialized)}`);
    assert.equal(collectText(reparsed.doc.content[0]).trim(), text.trim(), `text mismatch on ${JSON.stringify(text)} -> ${JSON.stringify(serialized)}`);
  }
});

test('regression: bare # heading round-trips byte-for-byte without injecting trailing space', () => {
  for (const source of ['#', '#\n', '#\r\n', '##\n', 'a\n\n#\n']) {
    const parsed = readSource(manager, schema, source);
    assert.equal(parsed.editable, true, JSON.stringify(source));
    const saved = withFileStyle(serializeMarkdown(manager, parsed.doc), fileStyle(source));
    assert.equal(saved, source, `bare heading drifted: ${JSON.stringify(source)} -> ${JSON.stringify(saved)}`);
  }
});

test('regression: reviewSections handles CRLF headings and code fences identically to store splitSections', () => {
  const md = '# A\r\nbody\r\n\r\n```\r\n# inside\r\n```\r\n\r\n## B\r\ntext\r\n';
  const fromEditor = reviewSections(md);
  const fromStore = splitSections(md);
  assert.deepEqual(fromEditor.map(s => s.heading), ['# A', '## B']);
  assert.deepEqual(
    fromEditor.map(s => [s.section_id, s.section_sha, s.start, s.end, s.content]),
    fromStore.map(s => [s.section_id, s.section_sha, s.start, s.end, s.content]),
  );
});

test('regression: parseSourceEdit and validateRawFrontmatter preserve BOM-prefixed frontmatter edits and BOM on empty removal', () => {
  const origFront = '\uFEFF---\ntitle: a\n---\n\n';
  const origBody = '# Hi\n';
  const edited = '\uFEFF---\ntitle: b\n---\n\n# Hi\n';
  assert.equal(validateRawFrontmatter('\uFEFF---\ntitle: b\n---\n\n').ok, true);
  const res = parseSourceEdit(edited, { originalFront: origFront, originalBody: origBody, hadCrlf: false });
  assert.equal(res.ok, true);
  assert.equal(res.front, '\uFEFF---\ntitle: b\n---\n\n');
  assert.equal(res.body, origBody);
  assert.equal(res.frontChanged, true);
  assert.equal(res.bodyChanged, false);

  // Emptying a BOM-prefixed frontmatter block removes the block while preserving the file's UTF-8 BOM.
  const emptied = parseSourceEdit('\uFEFF---\n---\n\n# Hi\n', { originalFront: origFront, originalBody: origBody, hadCrlf: false });
  assert.equal(emptied.ok, true);
  assert.equal(emptied.front, '');
  assert.equal(emptied.body, '\uFEFF# Hi\n');
  assert.equal(emptied.frontChanged, true);
});
