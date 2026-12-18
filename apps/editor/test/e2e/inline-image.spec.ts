// ⌘K on an image: ask about it, read the four kinds of answer, apply the two that change the article, and stay safe when
// the image changes, the draft changes or the card closes while the answer is on its way.
import { test, expect, type Page, type Locator } from '@playwright/test';
import { cp, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { createEditorServer } from '../../server.mjs';
import { slugFor } from '../../plain.mjs';

const fixture = path.resolve('test/fixtures/run');
const evidence = process.env.BRAGI_EVIDENCE_DIR || path.join('test-results', 'evidence', 'inline-image');
// A 320×180 picture (sky over a river bank) — big enough to tap on a phone and to read in the screenshots.
const PNG = (() => {
  const [width, height] = [320, 180];
  const rows = Buffer.alloc((width * 3 + 1) * height);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const at = y * (width * 3 + 1) + 1 + x * 3, bank = y > 110 - x / 8;
    rows.set(bank ? [74 + y / 6, 92 + y / 8, 70] : [180 - y / 2, 196 - y / 3, 222], at);
  }
  const chunk = (type: string, data: Buffer) => { const body = Buffer.concat([Buffer.from(type), data]); const out = Buffer.alloc(body.length + 8); out.writeUInt32BE(data.length); body.copy(out, 4); out.writeUInt32BE(zlib.crc32(body), body.length + 4); return out; };
  const header = Buffer.alloc(13); header.writeUInt32BE(width); header.writeUInt32BE(height, 4); header.set([8, 2, 0, 0, 0], 8);
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', header), chunk('IDAT', zlib.deflateSync(rows)), chunk('IEND', Buffer.alloc(0))]);
})();
const json = (value: unknown) => JSON.stringify(value);
const listen = (server: http.Server) => new Promise<number>(resolve => server.listen(0, '127.0.0.1', () => resolve((server.address() as import('node:net').AddressInfo).port)));
const ENV_KEYS = ['BRAGI_AGENT', 'BRAGI_HERMES_API_URL', 'BRAGI_HERMES_API_KEY', 'BRAGI_ANTHROPIC_API_KEY', 'BRAGI_ANTHROPIC_BASE_URL', 'BRAGI_AGENT_MODEL'];

type Run = { status: string; output: string };
type Kind = 'zenn' | 'relative' | 'remote';
const MIXED = '画像と文は同時に依頼できません。どちらか一方を選んでください。';
const CHANGED = '画像が変わったため、この提案は使えません。';

const ANSWERS = {
  update: json({ action: 'update', alt: '川沿いの道の写真', title: '夕方', src: 'moved/elsewhere.png', rationale: '写っているものを書きました。' }),
  remove: json({ action: 'remove', rationale: '本文と同じことを言っています。' }),
  // Prose instead of JSON is read as advice to keep the image.
  keep: 'この図は残したほうが読みやすいです。',
  brief: json({ action: 'brief', brief: '- 矢印を左から右へ足す\n- 凡例を図の下に置く', rationale: '流れが追いにくいため。' }),
} as const;
type Action = keyof typeof ANSWERS;

async function setup({ kind = 'relative' as Kind, plain = false, body = (src: string) => `Intro.\n\n![図](${src})\n\nLast.\n`, second = false, agent = 'runs' as 'runs' | 'anthropic' } = {}) {
  const saved = Object.fromEntries(ENV_KEYS.map(key => [key, process.env[key]]));
  for (const key of ENV_KEYS) delete process.env[key];
  const runs = new Map<string, Run>();
  const posts: { input: string; runId: string }[] = [];
  const agentServer = http.createServer(async (req, res) => {
    const chunks: Buffer[] = []; for await (const chunk of req) chunks.push(Buffer.from(chunk));
    if (req.method === 'POST' && req.url === '/v1/runs') {
      const runId = `fake-image-${posts.length + 1}`;
      posts.push({ input: JSON.parse(Buffer.concat(chunks).toString()).input, runId }); runs.set(runId, { status: 'queued', output: '' });
      res.writeHead(202, { 'content-type': 'application/json' }); res.end(json({ run_id: runId, status: 'queued' })); return;
    }
    if (req.method === 'POST' && req.url === '/v1/messages') {
      const { messages } = JSON.parse(Buffer.concat(chunks).toString());
      const content = messages.at(-1).content;
      posts.push({ input: Array.isArray(content) ? content.map((part: { type: string }) => part.type).join(',') : 'text', runId: 'anthropic' });
      res.writeHead(200, { 'content-type': 'application/json' }); res.end(json({ content: [{ type: 'text', text: ANSWERS.update }] })); return;
    }
    const match = req.url?.match(/^\/v1\/runs\/(fake-image-\d+)$/);
    if (req.method === 'GET' && match) { const run = runs.get(match[1])!; res.writeHead(200, { 'content-type': 'application/json' }); res.end(json({ run_id: match[1], status: run.status, output: run.output })); return; }
    res.writeHead(404); res.end();
  });
  const agentPort = await listen(agentServer);
  Object.assign(process.env, agent === 'runs' ? { BRAGI_AGENT: 'hermes', BRAGI_HERMES_API_URL: `http://127.0.0.1:${agentPort}`, BRAGI_HERMES_API_KEY: 'fake' } : { BRAGI_AGENT: 'anthropic', BRAGI_ANTHROPIC_API_KEY: 'fake', BRAGI_ANTHROPIC_BASE_URL: `http://127.0.0.1:${agentPort}`, BRAGI_AGENT_MODEL: 'fake-model' });
  // The remote picture: the browser loads it, the editor server never does.
  const serverFetches: string[] = [];
  const remote = http.createServer((req, res) => { if (!/Mozilla/.test(req.headers['user-agent'] ?? '')) serverFetches.push(req.url ?? ''); res.writeHead(200, { 'content-type': 'image/png' }); res.end(PNG); });
  const remotePort = await listen(remote);
  const src = kind === 'zenn' ? '/images/a.png' : kind === 'relative' ? 'images/a.png' : `http://127.0.0.1:${remotePort}/remote.png`;
  const markdown = body(src);
  const tmp = await realpath(await mkdtemp(path.join(process.env.TMPDIR ?? os.tmpdir(), 'wle-inline-image-')));
  let server: Awaited<ReturnType<typeof createEditorServer>>, url: string, apiBase = '', savedFile: string | null = null;
  if (plain) {
    const vault = path.join(tmp, 'vault');
    await mkdir(path.join(vault, 'articles', 'images'), { recursive: true }); await mkdir(path.join(vault, 'images'), { recursive: true });
    await writeFile(path.join(vault, 'images', 'a.png'), PNG); await writeFile(path.join(vault, 'articles', 'images', 'a.png'), PNG);
    await writeFile(path.join(vault, 'articles', 'post.md'), markdown);
    server = await createEditorServer({ draftsRoot: path.join(vault, '.bragi', 'runs'), ledgerDir: path.join(vault, '.bragi', 'ledger'), plainRoot: vault, port: 0, github: null, taskNotesDir: null, distill: null });
    apiBase = `/r/${Buffer.from(`${slugFor('articles/post.md')}/v1`, 'utf8').toString('base64url')}`;
    url = `${apiBase}/`;
  } else {
    const run = path.join(tmp, 'run'); await cp(fixture, run, { recursive: true });
    await mkdir(path.join(run, '05_final/images'), { recursive: true });
    await writeFile(path.join(run, '05_final/images/a.png'), PNG);
    const targets = [{ id: 'image-sample', title: 'Image sample', medium: 'Synthetic', version: 'test', source: '05_final/image-sample.md' }];
    if (second) { targets.push({ id: 'other-sample', title: 'Other sample', medium: 'Synthetic', version: 'test', source: '05_final/other-sample.md' }); await writeFile(path.join(run, '05_final/other-sample.md'), 'Other draft text.\n'); }
    await writeFile(path.join(run, 'editor-targets.json'), json({ targets }));
    await writeFile(path.join(run, '05_final/image-sample.md'), markdown);
    server = await createEditorServer({ run, port: 0 });
    url = '/';
    savedFile = path.join(run, '05_final/editor/image-sample/nat-final.md');
  }
  const origin = `http://127.0.0.1:${(server.address() as import('node:net').AddressInfo).port}`;
  const draft = async () => {
    const [first] = await (await fetch(`${origin}${apiBase}/api/targets`)).json();
    return (await (await fetch(`${origin}${apiBase}/api/drafts/${first.id}`)).json()).state as { markdown: string; notes: unknown[] };
  };
  return {
    origin, url: origin + url, src, markdown, posts, runs, serverFetches, savedFile, draft,
    // Answers the newest run that is still waiting.
    async complete(answer: string) {
      await expect.poll(() => [...runs.values()].some(run => run.status === 'queued')).toBe(true);
      const run = [...runs.values()].filter(item => item.status === 'queued').at(-1)!; run.status = 'completed'; run.output = answer;
    },
    async close() {
      await new Promise<void>(resolve => server.close(() => resolve()));
      await new Promise<void>(resolve => agentServer.close(() => resolve()));
      await new Promise<void>(resolve => remote.close(() => resolve()));
      await rm(tmp, { recursive: true, force: true });
      for (const key of ENV_KEYS) if (saved[key] === undefined) delete process.env[key]; else process.env[key] = saved[key];
    },
  };
}
type App = Awaited<ReturnType<typeof setup>>;

const dialogOf = (page: Page) => page.getByRole('dialog', { name: '書き直しの依頼' });
const images = (page: Page) => page.locator('.ProseMirror .writer-image img');
const loaded = (page: Page) => expect.poll(() => images(page).first().evaluate(img => (img as HTMLImageElement).complete && (img as HTMLImageElement).naturalWidth > 0)).toBe(true);
const focusInEditor = (page: Page) => expect.poll(() => page.evaluate(() => Boolean(document.activeElement?.closest('.ProseMirror')))).toBe(true);

async function openImageRequest(page: Page, via: 'key' | 'toolbar' | 'mobile' = 'key') {
  await expect(images(page)).toHaveCount(1);
  if (via === 'mobile') await images(page).first().tap(); else await images(page).first().click();
  if (via === 'key') await page.keyboard.press('Meta+k');
  else await page.getByRole('toolbar', { name: via === 'mobile' ? '編集' : '書式' }).getByRole('button', { name: '書き直す' }).click();
  const dialog = dialogOf(page);
  await expect(dialog.getByTestId('inline-image-target')).toBeVisible();
  await expect(dialog.getByRole('alert')).toHaveCount(0);
  return dialog;
}

async function ask(dialog: Locator, request = '説明をもっと具体的に') {
  await dialog.getByRole('textbox', { name: '書き直しの指示' }).fill(request);
  await dialog.getByRole('button', { name: '送る' }).click();
  await expect(dialog.getByRole('status').filter({ hasText: '提案を作成中' })).toBeVisible();
}

async function check(page: Page, app: App, action: Action) {
  const dialog = dialogOf(page);
  await app.complete(ANSWERS[action]);
  const label = dialog.getByTestId('inline-answer-label');
  await expect(dialog.getByTestId('inline-image-unseen')).toHaveText('画像の中身は見ていません');
  if (action === 'update') {
    await expect(label).toHaveText('画像の説明を直す提案');
    await expect(dialog.getByTestId('inline-diff-row')).toHaveText(['説明図川沿いの道の写真', 'タイトル夕方']);
    await expect(dialog.locator('.inline-actions button')).toHaveText(['採用', '使わない', 'もう一度依頼']);
    await dialog.getByRole('button', { name: '採用' }).click();
    await expect(dialog).toHaveCount(0);
    await expect(images(page).first()).toHaveAttribute('alt', '川沿いの道の写真');
    await focusInEditor(page);
    await expect.poll(async () => (await app.draft()).markdown).toBe(`Intro.\n\n![川沿いの道の写真](${app.src} "夕方")\n\nLast.\n`);
  } else if (action === 'remove') {
    await expect(label).toHaveText('画像を削除する提案');
    await expect(dialog.getByTestId('inline-rationale')).toHaveText('本文と同じことを言っています。');
    await expect(dialog.locator('.inline-actions button')).toHaveText(['画像の削除を採用', '使わない', 'もう一度依頼']);
    await dialog.getByRole('button', { name: '画像の削除を採用' }).click();
    await expect(images(page)).toHaveCount(0);
    await focusInEditor(page);
    await expect.poll(async () => (await app.draft()).markdown).toBe('Intro.\n\nLast.\n');
  } else if (action === 'keep') {
    await expect(label).toHaveText('そのまま残す提案');
    await expect(dialog.getByTestId('inline-rationale')).toHaveText('この図は残したほうが読みやすいです。');
    await expect(dialog.locator('.inline-actions button')).toHaveText(['閉じる', 'もう一度依頼']);
    await dialog.locator('.inline-actions').getByRole('button', { name: '閉じる' }).click();
    await expect(dialog).toHaveCount(0);
    expect((await app.draft()).markdown).toBe(app.markdown);
  } else {
    await expect(label).toHaveText('画像の直し方（指示書）');
    await expect(dialog.getByTestId('inline-image-brief')).toHaveText('- 矢印を左から右へ足す\n- 凡例を図の下に置く');
    await expect(dialog.locator('.inline-actions button')).toHaveText(['指示をコピー', '閉じる', 'もう一度依頼']);
    await dialog.getByRole('button', { name: '指示をコピー' }).click();
    await expect(dialog.getByRole('status').filter({ hasText: 'コピーしました' })).toBeVisible();
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe('- 矢印を左から右へ足す\n- 凡例を図の下に置く');
    await dialog.locator('.inline-actions').getByRole('button', { name: '閉じる' }).click();
    await expect(dialog).toHaveCount(0);
    const state = await app.draft();
    expect(state.markdown).toBe(app.markdown);
    expect(state.notes).toEqual([]);
  }
  expect(app.posts.at(-1)!.input).toContain(`Image file: ${app.src}`);
  expect(app.serverFetches).toEqual([]);
}

test.beforeEach(async ({ context }) => { await context.grantPermissions(['clipboard-read', 'clipboard-write']); });

// CMS mode on the desktop in the light theme, plain mode on a phone in the dark theme: every image kind × every answer.
for (const plain of [false, true]) {
  for (const kind of ['zenn', 'relative', 'remote'] as Kind[]) {
    for (const action of Object.keys(ANSWERS) as Action[]) {
      test(`${plain ? 'plain · 390 · dark' : 'CMS · 1440 · light'}: ${kind} image → ${action}`, async ({ browser }) => {
        const app = await setup({ kind, plain });
        const context = await browser.newContext(plain ? { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, colorScheme: 'dark', locale: 'ja-JP' } : { viewport: { width: 1440, height: 960 }, colorScheme: 'light', locale: 'ja-JP' });
        await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: app.origin });
        const page = await context.newPage();
        try {
          await page.goto(app.url);
          await loaded(page);
          const dialog = await openImageRequest(page, plain ? 'mobile' : 'key');
          await expect(dialog.locator('.inline-image-target dd')).toHaveText(['図']);
          await expect.poll(() => dialog.locator('.inline-image-target img').evaluate(img => (img as HTMLImageElement).naturalWidth)).toBeGreaterThan(0);
          await ask(dialog);
          await check(page, app, action);
          if (action === 'update') await expect(page.getByRole('toolbar', { name: '書式' })).toHaveCount(0);
          expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
        } finally { await context.close(); await app.close(); }
      });
    }
  }
}

test('the toolbar 頼む opens the image request, and ⌘K opens it again after Escape (the selected image survives the key handler)', async ({ page }) => {
  const app = await setup();
  try {
    await page.goto(app.url);
    await openImageRequest(page, 'toolbar');
    await page.keyboard.press('Escape');
    await expect(dialogOf(page)).toHaveCount(0);
    for (let i = 0; i < 3; i++) {
      await openImageRequest(page, 'key');
      await page.keyboard.press('Escape');
      await expect(dialogOf(page)).toHaveCount(0);
    }
  } finally { await app.close(); }
});

test('an image selected together with text gets the dedicated message, not the protected-source one', async ({ page }) => {
  const app = await setup({ body: src => `Before text ![図](${src}) after text.\n` });
  try {
    await page.goto(app.url);
    await expect(images(page)).toHaveCount(1);
    await page.locator('.ProseMirror').evaluate(root => {
      const texts: Text[] = []; const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT); let node: Node | null;
      while ((node = walker.nextNode())) if (node.textContent?.includes('text')) texts.push(node as Text);
      const range = document.createRange(); range.setStart(texts[0], 7); range.setEnd(texts.at(-1)!, 6);
      const selection = window.getSelection()!; selection.removeAllRanges(); selection.addRange(range); (root as HTMLElement).focus();
    });
    await page.keyboard.press('Meta+k');
    await expect(dialogOf(page).getByRole('alert')).toHaveText(MIXED);
    await expect(dialogOf(page).getByRole('textbox')).toHaveCount(0);
    expect(app.posts).toHaveLength(0);
  } finally { await app.close(); }
});

test('with the Anthropic API the picture is attached and the card has no unseen note', async ({ page }) => {
  const app = await setup({ agent: 'anthropic' });
  try {
    await page.goto(app.url);
    await ask(await openImageRequest(page));
    await expect(dialogOf(page).getByTestId('inline-answer-label')).toHaveText('画像の説明を直す提案');
    await expect(dialogOf(page).getByTestId('inline-image-unseen')).toHaveCount(0);
    expect(app.posts.map(post => post.input)).toEqual(['image,text']);
  } finally { await app.close(); }
});

for (const action of ['update', 'remove'] as const) {
  test(`${action}: accept is one undo step, and redo puts it back`, async ({ page }) => {
    const app = await setup();
    try {
      await page.goto(app.url);
      await ask(await openImageRequest(page));
      await app.complete(ANSWERS[action]);
      await dialogOf(page).getByRole('button', { name: action === 'update' ? '採用' : '画像の削除を採用' }).click();
      await focusInEditor(page);
      const applied = action === 'update' ? `Intro.\n\n![川沿いの道の写真](${app.src} "夕方")\n\nLast.\n` : 'Intro.\n\nLast.\n';
      await expect.poll(async () => (await app.draft()).markdown).toBe(applied);
      await page.keyboard.press('Meta+z');
      await expect(images(page)).toHaveCount(1);
      await expect(images(page).first()).toHaveAttribute('alt', '図');
      await expect.poll(async () => (await app.draft()).markdown).toBe(app.markdown);
      await page.keyboard.press('Meta+Shift+z');
      if (action === 'update') await expect(images(page).first()).toHaveAttribute('alt', '川沿いの道の写真'); else await expect(images(page)).toHaveCount(0);
      await expect.poll(async () => (await app.draft()).markdown).toBe(applied);
    } finally { await app.close(); }
  });
}

// ---- While the answer is on its way --------------------------------------------------------------------------------

test('race (a): the writer edits the alt text by hand while the answer is pending; the answer is refused and nothing else changes', async ({ page }) => {
  const app = await setup();
  try {
    await page.goto(app.url);
    await ask(await openImageRequest(page));
    await page.getByRole('button', { name: '画像の説明を編集: 図' }).click();
    await page.getByRole('textbox', { name: '画像の説明（代替テキスト）' }).fill('手で直した説明');
    await page.keyboard.press('Enter');
    // The writer goes back to the text; the late answer must not take the caret away.
    await page.getByText('Intro.').click();
    await focusInEditor(page);
    await app.complete(ANSWERS.update);
    await expect(dialogOf(page).getByRole('alert')).toHaveText(CHANGED);
    await expect(dialogOf(page).getByTestId('inline-diff-row')).toHaveCount(0);
    await expect(dialogOf(page).getByRole('status').filter({ hasText: '提案を作成中' })).toHaveCount(0);
    await expect(images(page).first()).toHaveAttribute('alt', '手で直した説明');
    await focusInEditor(page);
    await expect.poll(async () => (await app.draft()).markdown).toBe(`Intro.\n\n![手で直した説明](${app.src})\n\nLast.\n`);
  } finally { await app.close(); }
});

test('race (b): the writer deletes the image while the answer is pending; the answer is refused', async ({ page }) => {
  const app = await setup();
  try {
    await page.goto(app.url);
    await ask(await openImageRequest(page));
    await images(page).first().click();
    await page.keyboard.press('Backspace');
    await expect(images(page)).toHaveCount(0);
    await expect.poll(async () => (await app.draft()).markdown).not.toContain('![');
    const before = (await app.draft()).markdown;
    await app.complete(ANSWERS.remove);
    await expect(dialogOf(page).getByRole('alert')).toHaveText(CHANGED);
    await expect(dialogOf(page).getByRole('button', { name: '画像の削除を採用' })).toHaveCount(0);
    await focusInEditor(page);
    expect((await app.draft()).markdown).toBe(before);
  } finally { await app.close(); }
});

test('race (c): a paragraph added before the image while the answer is pending; the answer lands on the moved image', async ({ page }) => {
  const app = await setup();
  try {
    await page.goto(app.url);
    await ask(await openImageRequest(page));
    await page.getByText('Intro.').click();
    await page.keyboard.press('End');
    await page.keyboard.press('Enter');
    await page.keyboard.type('追加の段落。');
    await app.complete(ANSWERS.update);
    await expect(dialogOf(page).getByTestId('inline-diff-row')).toHaveCount(2);
    await focusInEditor(page);
    await dialogOf(page).getByRole('button', { name: '採用' }).click();
    await focusInEditor(page);
    await expect.poll(async () => (await app.draft()).markdown).toBe(`Intro.\n\n追加の段落。\n\n![川沿いの道の写真](${app.src} "夕方")\n\nLast.\n`);
  } finally { await app.close(); }
});

test('race (d): switching drafts while the answer is pending closes the card and leaves both drafts untouched', async ({ page }) => {
  const app = await setup({ second: true });
  try {
    await page.goto(app.url);
    await ask(await openImageRequest(page));
    await page.keyboard.press('Meta+o');
    await page.getByRole('dialog', { name: /原稿を開く/ }).getByText('Other sample').first().click();
    await expect(page.locator('.ProseMirror')).toContainText('Other draft text.');
    await app.complete(ANSWERS.update);
    await page.waitForTimeout(1600);
    await expect(dialogOf(page)).toHaveCount(0);
    await expect(page.locator('.ProseMirror')).toHaveText('Other draft text.');
    expect(await readFile(app.savedFile!, 'utf8').catch(() => null)).toBeNull();
  } finally { await app.close(); }
});

test('race (e): closing the card while the answer is pending drops the answer', async ({ page }) => {
  const app = await setup();
  try {
    await page.goto(app.url);
    const dialog = await openImageRequest(page);
    await ask(dialog);
    await dialog.locator('.inline-close').click();
    await expect(dialog).toHaveCount(0);
    await app.complete(ANSWERS.update);
    await page.waitForTimeout(1600);
    await expect(dialogOf(page)).toHaveCount(0);
    await expect(images(page).first()).toHaveAttribute('alt', '図');
    expect(await page.evaluate(() => Boolean(document.activeElement?.closest('[role="dialog"]')))).toBe(false);
    expect((await app.draft()).markdown).toBe(app.markdown);
  } finally { await app.close(); }
});

test('the image is checked again at 採る: an alt edited after the answer arrived is not overwritten', async ({ page }) => {
  const app = await setup();
  try {
    await page.goto(app.url);
    await ask(await openImageRequest(page));
    await app.complete(ANSWERS.update);
    await expect(dialogOf(page).getByTestId('inline-diff-row')).toHaveCount(2);
    await page.getByRole('button', { name: '画像の説明を編集: 図' }).click();
    await page.getByRole('textbox', { name: '画像の説明（代替テキスト）' }).fill('後から直した');
    await page.keyboard.press('Enter');
    await dialogOf(page).getByRole('button', { name: '採用' }).click();
    await expect(dialogOf(page).getByRole('alert')).toHaveText(CHANGED);
    await expect(images(page).first()).toHaveAttribute('alt', '後から直した');
    await expect.poll(async () => (await app.draft()).markdown).toBe(`Intro.\n\n![後から直した](${app.src})\n\nLast.\n`);
  } finally { await app.close(); }
});

// ---- Evidence: the card in both themes at both widths --------------------------------------------------------------

for (const [width, mobile] of [[1440, false], [390, true]] as const) {
  for (const scheme of ['light', 'dark'] as const) {
    test(`evidence ${width} ${scheme}: image ⌘K input, update diff, brief card, image+text message`, async ({ browser }) => {
      await mkdir(evidence, { recursive: true });
      const shot = async (page: Page, name: string) => {
        await page.waitForFunction(() => document.getAnimations().every(animation => animation.playState !== 'running'));
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
        const box = await dialogOf(page).boundingBox();
        expect(box && box.x >= 0 && box.x + box.width <= width + 0.5).toBe(true);
        await page.screenshot({ path: path.join(evidence, `${name}-${width}-${scheme}.png`) });
      };
      for (const step of ['input', 'update', 'brief'] as const) {
        const app = await setup({ body: src => `# 川沿いの散歩\n\n夕方、買い物の帰りに川沿いの道へ回りました。\n\n![図](${src})\n\n風が少し冷たくなっていました。\n` });
        const context = await browser.newContext({ viewport: { width, height: mobile ? 844 : 960 }, hasTouch: mobile, isMobile: mobile, colorScheme: scheme, locale: 'ja-JP' });
        const page = await context.newPage();
        try {
          await page.goto(app.url);
          await loaded(page);
          const dialog = await openImageRequest(page, mobile ? 'mobile' : 'key');
          if (step === 'input') { await dialog.getByRole('textbox', { name: '書き直しの指示' }).fill('説明をもっと具体的に'); await shot(page, 'image-request-input'); continue; }
          await ask(dialog, step === 'update' ? '説明をもっと具体的に' : '矢印を足して描き直したい');
          await app.complete(ANSWERS[step]);
          await expect(dialog.getByTestId('inline-answer-label')).toBeVisible();
          const [picture, card] = await Promise.all([images(page).first().boundingBox(), dialog.boundingBox()]);
          expect(card!.y).toBeGreaterThanOrEqual(picture!.y + picture!.height);
          await shot(page, step === 'update' ? 'image-update-diff' : 'image-brief-card');
        } finally { await context.close(); await app.close(); }
      }
      const app = await setup({ body: src => `夕方の帰り道 ![図](${src}) 川沿いを歩きました。\n` });
      const context = await browser.newContext({ viewport: { width, height: mobile ? 844 : 960 }, hasTouch: mobile, isMobile: mobile, colorScheme: scheme, locale: 'ja-JP' });
      const page = await context.newPage();
      try {
        await page.goto(app.url);
        await loaded(page);
        await page.locator('.ProseMirror').evaluate(root => {
          const texts: Text[] = []; const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT); let node: Node | null;
          while ((node = walker.nextNode())) if (node.textContent?.trim()) texts.push(node as Text);
          const range = document.createRange(); range.setStart(texts[0], 2); range.setEnd(texts.at(-1)!, 4);
          const selection = window.getSelection()!; selection.removeAllRanges(); selection.addRange(range); (root as HTMLElement).focus();
        });
        await page.keyboard.press('Meta+k');
        await expect(dialogOf(page).getByRole('alert')).toHaveText(MIXED);
        const [picture, card] = await Promise.all([images(page).first().boundingBox(), dialogOf(page).boundingBox()]);
        expect(card!.y).toBeGreaterThanOrEqual(picture!.y + picture!.height);
        await shot(page, 'image-text-mixed');
      } finally { await context.close(); await app.close(); }
    });
  }
}

for (const [width, height] of [[1440, 900], [390, 844]]) for (const scheme of ['light', 'dark'] as const) {
  test(`⌘K on an image puts the image's popover away and frames the picture with square corners, ${width} ${scheme}`, async ({ page }) => {
    const app = await setup();
    try {
      await page.emulateMedia({ colorScheme: scheme });
      await page.setViewportSize({ width, height });
      await page.goto(app.url);
      await loaded(page);
      await images(page).first().click();
      await expect(page.getByRole('toolbar', { name: '書式' })).toBeVisible();
      await expect(images(page).first()).toHaveCSS('border-top-left-radius', '0px');
      await page.keyboard.press('Meta+k');
      await expect(dialogOf(page).getByTestId('inline-image-target')).toBeVisible();
      await expect(page.getByRole('toolbar', { name: '書式' })).toHaveCount(0);
      await expect(images(page).first()).toHaveCSS('border-top-left-radius', '0px');
      // The popover stays away even if focus returns to the picture while the request is still open.
      await images(page).first().click();
      await expect(dialogOf(page)).toBeVisible();
      await expect(page.getByRole('toolbar', { name: '書式' })).toHaveCount(0);
      if (process.env.BRAGI_EVIDENCE_DIR) await page.screenshot({ animations: 'disabled', path: path.join(process.env.BRAGI_EVIDENCE_DIR, `cmdk-image-${width}-${scheme}.png`) });
    } finally { await app.close(); }
  });
}
