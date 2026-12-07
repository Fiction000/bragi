// ⌘K on a selected image: the request opens for the image itself.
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
const MIXED = '画像と文はいっしょに頼めません。画像だけ、または文だけを選んでください。';
const CHANGED = '画像が変わったため、提案を当てられません。';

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

const dialogOf = (page: Page) => page.getByRole('dialog', { name: 'インライン依頼' });
const images = (page: Page) => page.locator('.ProseMirror .writer-image img');
const loaded = (page: Page) => expect.poll(() => images(page).first().evaluate(img => (img as HTMLImageElement).complete && (img as HTMLImageElement).naturalWidth > 0)).toBe(true);
const focusInEditor = (page: Page) => expect.poll(() => page.evaluate(() => Boolean(document.activeElement?.closest('.ProseMirror')))).toBe(true);

async function openImageRequest(page: Page, via: 'key' | 'toolbar' | 'mobile' = 'key') {
  await expect(images(page)).toHaveCount(1);
  if (via === 'mobile') await images(page).first().tap(); else await images(page).first().click();
  if (via === 'key') await page.keyboard.press('Meta+k');
  else await page.getByRole('toolbar', { name: via === 'mobile' ? '編集' : '書式' }).getByRole('button', { name: '頼む' }).click();
  const dialog = dialogOf(page);
  await expect(dialog.getByTestId('inline-image-target')).toBeVisible();
  await expect(dialog.getByRole('alert')).toHaveCount(0);
  return dialog;
}

test('⌘K on a selected image opens the image request instead of the protected-source error', async ({ page }) => {
  const app = await setup();
  try {
    await page.goto(app.url);
    await openImageRequest(page);
  } finally { await app.close(); }
});
