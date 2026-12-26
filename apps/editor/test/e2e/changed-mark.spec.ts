import { test, expect } from '@playwright/test';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createEditorServer } from '../../server.mjs';

// A changed paragraph carries a brass rule in the left margin, visible in both themes.
const fixture = path.resolve('test/fixtures/run');
const evidence = process.env.BRAGI_EVIDENCE_DIR;

for (const [scheme, wash, markColor] of [
  ['light', 'rgb(247, 234, 231)', 'rgb(158, 42, 43)'],
  ['dark', 'rgb(43, 27, 25)', 'rgb(220, 116, 102)'],
] as const) {
  test(`a changed paragraph shows the vermilion wash and bottom underline without a left bar (${scheme})`, async ({ page }) => {
    const tmp = await mkdtemp(path.join(process.env.TMPDIR ?? os.tmpdir(), 'wle-changed-mark-'));
    const run = path.join(tmp, 'run'); await cp(fixture, run, { recursive: true });
    const listing = JSON.parse(await readFile(path.join(run, 'editor-targets.json'), 'utf8'));
    listing.targets = [{ id: 'mark-sample', title: 'Mark sample', medium: 'Synthetic', version: 'test', source: '05_final/mark-sample.md' }];
    await writeFile(path.join(run, 'editor-targets.json'), JSON.stringify(listing));
    await writeFile(path.join(run, '05_final/mark-sample.md'), '# 韻の話\n\n日本語の押韻は母音の響きで揃えるのが基本です。\n\n英語は子音で揃えます。\n');
    const server = await createEditorServer({ run, port: 0 });
    try {
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.emulateMedia({ colorScheme: scheme });
      await page.goto(`http://127.0.0.1:${(server.address() as import('node:net').AddressInfo).port}/`);
      const paragraph = page.locator('.ProseMirror p').first();
      await paragraph.click();
      await page.keyboard.press('End');
      await page.keyboard.insertText('響きが揃うと心地よく聞こえます。');
      const changed = page.locator('.ProseMirror [data-changed="true"]');
      await expect(changed).toHaveCount(1);
      const mark = await changed.evaluate(el => {
        const s = getComputedStyle(el);
        const before = getComputedStyle(el, '::before');
        return { bg: s.backgroundColor, shadow: s.boxShadow, borderLeft: s.borderLeftWidth, beforeContent: before.content };
      });
      expect(mark.bg).toBe(wash);
      expect(mark.shadow).toContain(markColor);
      expect(mark.borderLeft).toBe('0px');
      expect(mark.beforeContent).toBe('none');
      await expect(page.locator('.ProseMirror p').nth(1)).not.toHaveAttribute('data-changed', 'true');
      if (evidence) { await mkdir(evidence, { recursive: true }); await page.screenshot({ path: path.join(evidence, `editor-changed-${scheme}-1440.png`) }); }
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()));
      await rm(tmp, { recursive: true, force: true });
    }
  });
}

// Every kind of block carries the mark when its Markdown differs from the file, and only then. The code block holds a
// blank line, so splitting the file at blank lines would not find the blocks.
const BLOCKS = [
  '# 色々な塊',
  '',
  '最初の段落です。',
  '',
  '```js',
  'const a = 1;',
  '',
  'const b = 2;',
  '```',
  '',
  '- [ ] 未着手',
  '- [x] 完了',
  '',
  '---',
  '',
  '<details>',
  '<summary>開く</summary>',
  '中身',
  '</details>',
  '',
  '末尾の段落です。',
  '',
].join('\n');

test('code, tasks, rules and kept-as-written blocks are marked when they change, and nothing else is', async ({ page }) => {
  const tmp = await mkdtemp(path.join(process.env.TMPDIR ?? os.tmpdir(), 'wle-changed-kinds-'));
  const run = path.join(tmp, 'run'); await cp(fixture, run, { recursive: true });
  const listing = JSON.parse(await readFile(path.join(run, 'editor-targets.json'), 'utf8'));
  listing.targets = [{ id: 'kinds', title: 'Kinds', medium: 'Synthetic', version: 'test', source: '05_final/kinds.md' }];
  await writeFile(path.join(run, 'editor-targets.json'), JSON.stringify(listing));
  await writeFile(path.join(run, '05_final/kinds.md'), BLOCKS);
  const server = await createEditorServer({ run, port: 0 });
  try {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`http://127.0.0.1:${(server.address() as import('node:net').AddressInfo).port}/`);
    const editor = page.locator('.ProseMirror');
    await expect(editor).toHaveAttribute('contenteditable', 'true');
    const kind = (el: Element) => (el.querySelector('.protected-block') || el.matches('.protected-block') ? 'kept' : el.querySelector('pre') || el.matches('pre') ? 'code' : el.matches('[data-type="taskList"]') ? 'tasks' : el.matches('hr') ? 'rule' : el.tagName.toLowerCase());
    const marked = () => editor.evaluate((root, source) => { const kind = new Function(`return ${source}`)() as (el: Element) => string; return [...root.children].filter(el => el.getAttribute('data-changed') === 'true').map(kind); }, kind.toString());
    await expect.poll(marked).toEqual([]);

    // A keystroke inside an already changed block re-renders nothing else: no block is redrawn just to set its mark again.
    // The caret goes after the first line, so the blank line in the code stays.
    await editor.locator('pre code').evaluate(code => {
      const walker = document.createTreeWalker(code, NodeFilter.SHOW_TEXT);
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        const at = node.textContent!.indexOf('const a = 1;');
        if (at < 0) continue;
        const range = document.createRange(); range.setStart(node, at + 'const a = 1;'.length); range.collapse(true);
        const selection = window.getSelection()!; selection.removeAllRanges(); selection.addRange(range); (code.closest('.ProseMirror') as HTMLElement).focus(); return;
      }
    });
    await page.waitForTimeout(100);
    await page.keyboard.insertText(' // 追記');
    await expect.poll(marked).toEqual(['code']);
    const redrawn = await editor.evaluate(async root => {
      const seen: string[] = [];
      const observer = new MutationObserver(records => { for (const record of records) for (const node of [...record.addedNodes, ...record.removedNodes]) seen.push((node as Element).tagName ?? '#text'); });
      observer.observe(root, { childList: true });
      (window as unknown as { __observer: MutationObserver }).__observer = observer;
      return seen;
    });
    expect(redrawn).toEqual([]);
    await page.keyboard.insertText('!');
    const after = await editor.evaluate(root => { const observer = (window as unknown as { __observer: MutationObserver }).__observer; const records = observer.takeRecords(); observer.disconnect(); return records.flatMap(record => [...record.addedNodes, ...record.removedNodes]).length; });
    expect(after).toBe(0);

    await editor.locator('li', { hasText: '未着手' }).locator('p').click();
    await page.keyboard.press('End');
    await page.keyboard.insertText('のまま');
    await expect.poll(marked).toEqual(['code', 'tasks']);

    // A rule typed on a new line is a new block; the rule the file already had stays unmarked, and so does the empty
    // line the editor keeps after it, which writes nothing.
    await editor.evaluate(root => {
      const paragraph = [...root.querySelectorAll(':scope > p')].find(el => el.textContent === '末尾の段落です。')!;
      const range = document.createRange(); range.selectNodeContents(paragraph); range.collapse(false);
      const selection = window.getSelection()!; selection.removeAllRanges(); selection.addRange(range); (root as HTMLElement).focus();
    });
    await page.waitForTimeout(100);
    await page.keyboard.press('Enter');
    await page.keyboard.type('---');
    await expect(editor.locator('hr')).toHaveCount(2);
    await expect.poll(marked).toEqual(['code', 'tasks', 'rule']);
    expect(await editor.evaluate(root => [...root.querySelectorAll(':scope > hr')].map(el => el.getAttribute('data-changed')))).toEqual([null, 'true']);

    const kept = page.locator('.protected-block');
    await kept.hover();
    await kept.getByRole('button', { name: /元のテキストで直す/ }).click();
    await kept.getByRole('textbox').fill('<details>\n<summary>開く</summary>\n中身を直した\n</details>');
    await kept.getByRole('button', { name: '反映する' }).click();
    await expect.poll(marked).toEqual(['code', 'tasks', 'kept', 'rule']);
    // The header counts the same blocks the margin marks show; the blank line inside the code block does not split it.
    await expect(page.locator('.diff-legend-trigger')).toHaveText(/(^|\D)4(\D|$)/);
    // The paragraphs and the heading were never touched.
    await expect(editor.locator('h1')).not.toHaveAttribute('data-changed', 'true');
    await expect(editor.locator('p', { hasText: '最初の段落です。' })).not.toHaveAttribute('data-changed', 'true');
    if (evidence) { await mkdir(evidence, { recursive: true }); await page.screenshot({ path: path.join(evidence, 'editor-changed-kinds-1440.png'), fullPage: true }); }
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(tmp, { recursive: true, force: true });
  }
});
