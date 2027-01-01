import { test } from 'node:test';
import assert from 'node:assert/strict';
import { countPipeTables, htmlToMarkdown, sha256Hex, type DialectProfile } from '../src/index.ts';

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('fake png body')]);
const convert = (htmlBody: string, dialectProfile: DialectProfile = 'plain', extra: { name?: string; attachments?: Array<{ name: string; contentType?: string }>; attachmentDir?: string } = {}) =>
  htmlToMarkdown({ name: extra.name ?? 'メモ', htmlBody, attachments: extra.attachments }, { dialectProfile, attachmentDir: extra.attachmentDir });
/** The Markdown after the frontmatter and the `# name` heading. */
const bodyOf = (markdown: string) => markdown.split('\n\n').slice(2).join('\n\n');

test('checklists: a readable state becomes [x] or [ ], an unreadable one [ ] with a note at the item and in warnings', () => {
  const r = convert(`<ul class="com-apple-notes-checklist"><li class="checked">牛乳</li><li aria-checked="false">卵</li><li data-checked="true">パン</li><li>バター</li></ul>`);
  assert.equal(bodyOf(r.markdown), '- [x] 牛乳\n- [ ] 卵\n- [x] パン\n- [ ] バター（チェック状態は取込できませんでした）\n');
  assert.deepEqual(r.warnings, ['1 件の項目はチェック状態は取込できませんでした']);
  const boxes = convert('<ul><li><input type="checkbox" checked>done</li><li><input type="checkbox">open</li></ul>');
  assert.equal(bodyOf(boxes.markdown), '- [x] done\n- [ ] open\n');
  assert.deepEqual(boxes.warnings, []);
});

test('nested lists: a list beside its item is moved under it, two spaces per level, numbers kept for ordered lists', () => {
  const broken = convert('<ul><li>果物</li><ul><li>りんご</li><ol><li>ふじ</li><li>紅玉</li></ol></ul><li>野菜</li></ul>');
  assert.equal(bodyOf(broken.markdown), '- 果物\n  - りんご\n    1. ふじ\n    2. 紅玉\n- 野菜\n');
  const proper = convert('<ul><li>果物<ul><li>りんご<ol><li>ふじ</li><li>紅玉</li></ol></li></ul></li><li>野菜</li></ul>');
  assert.equal(proper.markdown, broken.markdown, 'the repaired tree renders like the well-formed one');
  assert.equal(bodyOf(convert('<ul><ul><li>orphan</li></ul></ul>').markdown), '-\n  - orphan\n', 'a list with no item before it gets an empty one');
});

const TABLE = '<table><tbody><tr><td>名前</td><td>色</td></tr><tr><td>りんご</td><td>赤 | 緑</td></tr><tr><td>バナナ</td><td>黄</td></tr></tbody></table>';

test('tables: a GFM pipe table for plain and obsidian; for thymer a list per row with a note, and no pipe table at all', () => {
  for (const profile of ['plain', 'obsidian'] as const) {
    const r = convert(TABLE, profile);
    assert.equal(bodyOf(r.markdown), '| 名前 | 色 |\n| --- | --- |\n| りんご | 赤 \\| 緑 |\n| バナナ | 黄 |\n');
    assert.equal(countPipeTables(r.markdown), 1);
    assert.deepEqual(r.warnings, []);
  }
  const thymer = convert(TABLE, 'thymer');
  assert.equal(bodyOf(thymer.markdown), '（表は Thymer で保てないため、行ごとの箇条書きに変換しました。）\n\n- りんご\n  - 色: 赤 ｜ 緑\n- バナナ\n  - 色: 黄\n');
  assert.equal(countPipeTables(thymer.markdown), 0);
  assert.equal(countPipeTables(thymer.markdown, { skipFences: false }), 0);
  assert.deepEqual(thymer.warnings, ['表は Thymer で保てないため、行ごとの箇条書きに変換しました。']);
  assert.equal(bodyOf(convert('<table><tr><td>a</td><td>b</td></tr></table>', 'thymer').markdown), '（表は Thymer で保てないため、行ごとの箇条書きに変換しました。）\n\n- a\n- b\n');
});

test('formatting: bold and italic become Markdown; underline, color, font and strike are dropped and counted', () => {
  const r = convert('<div><b>太字</b>と<strong> 強調 </strong>と<i>斜体</i>と<em>強調</em></div><div><u>下線</u><span style="color: #ff0000">赤</span><font face="Hiragino">書体</font><s>取消</s><span>素</span></div>');
  assert.equal(bodyOf(r.markdown), '**太字**と **強調** と*斜体*と*強調*\n\n下線赤書体取消素\n');
  assert.equal(r.droppedFormattingCount, 4);
  assert.equal(bodyOf(convert('<b><b>二重</b></b><b></b>').markdown), '**二重**\n', 'no nested or empty markers');
  assert.equal(bodyOf(convert('<div>前<b/>後</div><div>次の段落</div>').markdown), '前後\n\n次の段落\n', 'a self-closed <b/> leaves no bold open');
});

test('line breaks: each <div> is a paragraph, one <br> a line break, a run of <br> one blank line', () => {
  const r = convert('<div>一行目</div><div><br></div><div><br></div><div>二行目<br>続き<br><br><br><br>三行目</div>');
  assert.equal(bodyOf(r.markdown), '一行目\n\n二行目\n続き\n\n三行目\n');
});

test('title: the name is the frontmatter title and the heading; a first line repeating it is dropped', () => {
  const r = convert('<div><h1>買い物 *メモ*</h1></div><div>本文</div>', 'plain', { name: '買い物 *メモ*' });
  assert.equal(r.markdown, '---\ntitle: "買い物 *メモ*"\n---\n\n# 買い物 \\*メモ\\*\n\n本文\n');
  assert.equal(convert('<div><b>メモ</b></div><div>本文</div>').markdown, '---\ntitle: "メモ"\n---\n\n# メモ\n\n本文\n');
  assert.equal(convert('<div>メモではない</div>').markdown, '---\ntitle: "メモ"\n---\n\n# メモ\n\nメモではない\n');
  assert.match(convert('x', 'plain', { name: 'a "quoted"\nname' }).markdown, /^---\ntitle: "a \\"quoted\\" name"\n---\n/);
  const c1 = convert('x', 'plain', { name: ' a\u0085b\u009b ' });
  assert.deepEqual([c1.title, c1.markdown.split('\n')[1]], ['a b', 'title: "a b"'], 'C1 controls become spaces in the title');
});

test('images: data: PNG is extracted and linked; SVG, remote images and attachments Notes keeps are named at the end', () => {
  const b64 = PNG.toString('base64');
  const r = convert(`<div>前<img src="data:image/png;base64,${b64}">後</div><div><img src="data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=" alt="図"></div><div><img src="https://example.com/x.png" alt="遠い画像"></div>`, 'plain', {
    attachmentDir: 'attachments/im_01', attachments: [{ name: 'photo.png', contentType: 'image/png' }, { name: 'scan.pdf', contentType: 'application/pdf' }],
  });
  assert.equal(r.extractedImages.length, 1);
  assert.deepEqual([r.extractedImages[0].filename, r.extractedImages[0].mimeType, Buffer.from(r.extractedImages[0].bytes).equals(PNG)], ['img-01.png', 'image/png', true]);
  assert.equal(bodyOf(r.markdown), '前![](attachments/im_01/img-01.png)後\n\n以下の添付ファイルは Apple Notes に残っています:\n- 図 (image/svg+xml)\n- 遠い画像\n- scan.pdf\n');
  assert.deepEqual(r.unextractedAttachments, ['図 (image/svg+xml)', '遠い画像', 'scan.pdf']);
  assert.ok(r.warnings.includes('image/svg+xml は取り込まない形式のため、本文に入れませんでした'));

  const html = `<img src="data:image/svg+xml;base64,${Buffer.from('<svg onload="alert(1)"/>').toString('base64')}"><img src="data:text/html;base64,PHNjcmlwdD4="><img src="data:image/png;base64,${Buffer.from('not a png').toString('base64')}">`;
  const unsafe = convert(html);
  assert.deepEqual([unsafe.extractedImages.length, /svg|script|onload/i.test(unsafe.markdown.replace(/image\/svg\+xml/, ''))], [0, false]);
  const big = convert(`<img src="data:image/png;base64,${Buffer.concat([PNG, Buffer.alloc(10 * 1024 * 1024)]).toString('base64')}">`);
  assert.equal(big.extractedImages.length, 0, 'larger than 10 MiB');
  assert.equal(convert(`<img src="data:image/jpg;base64,${Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2]).toString('base64')}">`).extractedImages[0].filename, 'img-01.jpg');
});

test('characters: NBSP becomes a space, zero-width characters go; the hashes cover the raw HTML, the Markdown and its normal form', () => {
  const r = convert('<div>a&nbsp;b c\u200bd\u200ce\u200df\ufeffg &amp; &lt;tag&gt; &#x1F600; &#39;</div>');
  assert.equal(bodyOf(r.markdown), "a b cdefg & \\<tag> 😀 '\n");
  assert.equal(r.rawHash, sha256Hex('<div>a&nbsp;b c\u200bd\u200ce\u200df\ufeffg &amp; &lt;tag&gt; &#x1F600; &#39;</div>'));
  assert.equal(r.markdownHash, sha256Hex(r.markdown));

  const nfd = convert('<div>が</div>'), nfc = convert('<div>が</div>');
  assert.notEqual(nfd.markdownHash, nfc.markdownHash);
  assert.equal(nfd.normalizedHash, nfc.normalizedHash, 'NFC before hashing');
  const png = `<img src="data:image/png;base64,${PNG.toString('base64')}">`;
  assert.equal(convert(png, 'plain', { attachmentDir: 'attachments/im_A' }).normalizedHash, convert(png, 'plain', { attachmentDir: 'attachments/im_B' }).normalizedHash,
    'the image folder does not change the normalized hash');
  const otherPng = Buffer.concat([PNG, Buffer.from('changed')]).toString('base64');
  assert.notEqual(convert(png).normalizedHash, convert(`<img src="data:image/png;base64,${otherPng}">`).normalizedHash, 'the image bytes do');
});

test('safety: scripts, styles and comments are dropped; text that would be Markdown structure or HTML is escaped', () => {
  const r = convert('<style>div{color:red}</style><script>alert(1)</script><!-- note --><div># 見出しではない</div><div>- 項目ではない</div><div>1. 番号ではない</div><div>&lt;div&gt;</div><div>---</div>');
  assert.equal(bodyOf(r.markdown), '\\# 見出しではない\n\n\\- 項目ではない\n\n\\1. 番号ではない\n\n\\<div>\n\n\\---\n');
  assert.equal(bodyOf(convert('<div><a href="https://example.com/a_b">リンク</a> <a href="javascript:alert(1)">危険</a></div>').markdown), '[リンク](https://example.com/a_b) 危険\n');
  assert.equal(bodyOf(convert('<div>[label](javascript:alert(1)) [x]</div>').markdown), '\\[label\\](javascript:alert(1)) \\[x\\]\n', 'plain brackets never make a link');
  assert.equal(bodyOf(convert('<pre>code ``` inside</pre><div><tt>mono</tt></div>').markdown), '````\ncode ``` inside\n````\n\n`mono`\n');
});
