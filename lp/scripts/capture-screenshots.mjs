// Captures fresh vermilion-palette screenshots of the local Bragi editor (EN & JA)
// and generates Direction A OGP cards (1200x630) for https://fiction000.github.io/bragi/.
// Usage (after `npm run build`):
//   node lp/scripts/capture-screenshots.mjs
import { chromium } from '@playwright/test';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { createEditorServer } from '../../apps/editor/server.mjs';
import { createDecision, proposeDecision } from '@wle/core';

const execFileAsync = promisify(execFile);
const repoRoot = path.resolve(import.meta.dirname, '..', '..');
const lpPublic = path.join(repoRoot, 'lp', 'public');
const screensDir = path.join(lpPublic, 'assets', 'screens');

const VIEWPORT = { width: 1080, height: 600 };

const LOCALES = {
  en: {
    locale: 'en-US',
    langParam: 'en',
    folderName: 'Sample drafts',
    author: 'Sam',
    title: 'The last ferry',
    selected: 'The departure of the ferry was announced by three short blasts.',
    replacement: 'The captain sounded three short blasts.',
    instruction: 'Make the captain the subject. Keep the three blasts.',
    story: [
      'At six, the ticket clerk put a saucer over his tea and walked down to the landing. I followed him with my bicycle.',
      'The departure of the ferry was announced by three short blasts.',
      'Nobody moved. Across the water, a girl in a yellow coat came running down the hill, one hand on her hat.',
    ],
    otherDrafts: [
      ['A tide table in the kitchen', 'My father kept the tide table next to the stove.'],
      ['Bread for the night shift', 'The first loaves came out at midnight.'],
      ['Notes on a folded map', 'Each crease marks a place we stopped.'],
    ],
    rules: [
      ['open', 'Open with a scene before giving the history of a place.'],
      ['dialogue', 'Keep the speaker’s own words in dialogue.'],
      ['ending', 'End on a detail the reader can picture.'],
    ],
    existingProposal: 'Spell out the time of day in narrative prose.',
    distilledRule: 'Name the person doing the action.',
    distilledWhy: 'The captain now sounds the horn in the revised sentence.',
    rewriteDialogName: 'Rewrite request',
    finishConfirmLabel: 'Finish editing',
    addRuleLabel: 'Add rule',
    ledgerWaitText: 'Keep the speaker’s own words in dialogue.',
  },
  ja: {
    locale: 'ja-JP',
    langParam: 'ja',
    folderName: 'サンプル原稿',
    author: 'Sam',
    title: '最後の渡し船',
    selected: '渡し船の出発が、三度の短い汽笛によって告げられた。',
    replacement: '船長が、短い汽笛を三度鳴らした。',
    instruction: '船長を主語に。汽笛は三度のまま',
    story: [
      '六時になると、切符係は湯のみに小皿をかぶせ、桟橋へ下りていった。私は自転車を押してついていった。',
      '渡し船の出発が、三度の短い汽笛によって告げられた。',
      '誰も動かなかった。向こう岸の坂を、黄色いコートの女の子が帽子を押さえて駆けおりてくる。',
    ],
    otherDrafts: [
      ['台所の潮見表', '父はコンロの横に潮見表を貼っていた。'],
      ['夜勤のためのパン', '最初のパンは真夜中に焼き上がる。'],
      ['折り畳んだ地図のメモ', '折り目の一つひとつに、立ち止まった場所が残っている。'],
    ],
    rules: [
      ['open', '土地の歴史の前に、場面から始める。'],
      ['dialogue', '会話は、話した人の言葉のまま残す。'],
      ['ending', '読者が思い浮かべられる物で終える。'],
    ],
    existingProposal: '時刻は数字ではなく漢数字で書く。',
    distilledRule: '動作をした人を主語にする。',
    distilledWhy: '書き直した文では、船長が汽笛を鳴らしている。',
    rewriteDialogName: '書き直しの依頼',
    finishConfirmLabel: '編集を完了',
    addRuleLabel: 'ルールに追加',
    ledgerWaitText: '会話は、話した人の言葉のまま残す。',
  },
};

async function toWebp(pngPath) {
  const webpPath = pngPath.replace(/\.png$/, '.webp');
  try {
    await execFileAsync('cwebp', ['-q', '90', '-m', '6', pngPath, '-o', webpPath]);
  } catch (err) {
    process.stderr.write(`Warning: cwebp skipped for ${path.basename(pngPath)}: ${err.message}\n`);
  }
}

async function captureLocale(browser, langKey, spec) {
  const base = await mkdtemp(path.join(os.tmpdir(), `bragi-lp-${langKey}-`));
  const plainRoot = path.join(base, spec.folderName);
  const state = path.join(plainRoot, '.bragi');
  const ledgerDir = path.join(state, 'ledger');
  const proposalsDir = path.join(state, 'proposals');

  for (const key of Object.keys(process.env)) {
    if (key.startsWith('BRAGI_')) delete process.env[key];
  }
  Object.assign(process.env, {
    BRAGI_AUTHOR: spec.author,
    BRAGI_AGENT: 'claude',
    BRAGI_CLAUDE_BIN: path.join(base, 'unused'),
  });

  let server;
  let context;
  try {
    await mkdir(plainRoot, { recursive: true });
    await writeFile(path.join(plainRoot, `${spec.title}.md`), `# ${spec.title}\n\n${spec.story.join('\n\n')}\n`);
    for (const [name, body] of spec.otherDrafts) {
      await writeFile(path.join(plainRoot, `${name}.md`), `# ${name}\n\n${body}\n`);
    }
    for (const [slug, body] of spec.rules) {
      await createDecision(ledgerDir, {
        id: `D-2026-11-15-${slug}`,
        scope: 'global',
        kind: 'phrasing',
        status: 'active',
        decided_by: spec.author,
        decided_at: '2026-11-15',
        source: 'manual',
        body,
      });
    }
    await proposeDecision(proposalsDir, ledgerDir, {
      slug: 'time',
      proposed_by: 'Bragi',
      scope: 'global',
      kind: 'phrasing',
      source: 'editor',
      body: spec.existingProposal,
    }, '2026-11-21');

    server = await createEditorServer({
      port: 0,
      github: null,
      taskNotesDir: null,
      plainRoot,
      scope: { kind: 'folder', folders: [''] },
      draftsRoot: path.join(state, 'runs'),
      ledgerDir,
      proposalsDir,
      distill: async () => JSON.stringify({
        candidates: [{
          scope: 'global',
          kind: 'phrasing',
          rule: spec.distilledRule,
          why: spec.distilledWhy,
          evidence: ['E00'],
        }],
        recurrence: [],
      }),
    });

    const origin = `http://127.0.0.1:${server.address().port}`;
    context = await browser.newContext({
      viewport: VIEWPORT,
      deviceScaleFactor: 2,
      locale: spec.locale,
      colorScheme: 'light',
      reducedMotion: 'reduce',
    });
    const page = await context.newPage();
    page.setDefaultTimeout(8000);

    const shoot = async (name) => {
      await page.mouse.move(0, 0);
      await page.evaluate(() => document.fonts.ready);
      await page.waitForTimeout(150);
      const outPath = path.join(screensDir, `${name}-${langKey}.png`);
      await page.screenshot({ path: outPath, animations: 'disabled' });
      await toWebp(outPath);
      process.stdout.write(`Captured ${path.relative(repoRoot, outPath)}\n`);
    };

    await page.goto(`${origin}/?lang=${spec.langParam}`);
    const row = page.locator('.q-row').filter({ hasText: spec.title });
    const orientClose = page.locator('.dash-orient-close');
    if (await orientClose.isVisible().catch(() => false)) {
      await orientClose.click();
    }
    await row.getByRole('link').first().click();
    await page.locator('.ProseMirror').waitFor();

    // Scene 0: Editor with highlighted passage and ⌘K rewrite dialog
    const passage = page.locator('.ProseMirror p').filter({ hasText: spec.selected });
    await passage.click();
    await passage.evaluate((p) => {
      const sel = window.getSelection();
      sel?.selectAllChildren(p);
    });
    await page.keyboard.press('Meta+k');
    const prompt = page.getByRole('dialog', { name: spec.rewriteDialogName });
    await prompt.getByRole('textbox').fill(spec.instruction);
    await shoot('editor');
    await page.keyboard.press('Escape');

    // Scene 1: Finish editing -> vermilion diff + suggested rule
    await passage.evaluate((p) => {
      const sel = window.getSelection();
      sel?.selectAllChildren(p);
    });
    const saved = page.waitForResponse((r) => r.request().method() === 'PUT' && r.url().endsWith('/api/drafts/text'));
    await page.keyboard.insertText(spec.replacement);
    await saved;
    await page.locator('.finish-primary').click();
    await page.locator('dialog[open]').getByRole('button', { name: spec.finishConfirmLabel }).click();
    await page.locator('article.judgment').waitFor();
    await shoot('completion');

    // Scene 2: Add rule -> Style rules ledger
    await page.locator('article.judgment').getByRole('button', { name: spec.addRuleLabel }).click();
    await page.waitForTimeout(250);
    await page.goto(`${origin}/?lang=${spec.langParam}#/ledger`);
    await page.getByText(spec.ledgerWaitText).waitFor();
    await shoot('ledger');
  } finally {
    await context?.close();
    if (server) await new Promise((resolve) => server.close(resolve));
    await rm(base, { recursive: true, force: true });
  }
}

async function captureOgCards(browser) {
  const logoSvg = '<svg viewBox="288 264 458 496" width="32" height="35" aria-hidden="true"><path fill="#EFE9DD" fill-rule="evenodd" d="M288 264H365V752.5H336V271.5H288ZM288 752.5H365V760H288ZM377 264H404V760H377ZM416 264H443V760H416ZM455 264H548C656 264 722 302 722 380C722 448 670 486 588 496C684 506 746 548 746 628C746 716 672 760 550 760H455ZM484 271.5V492H510C560 492 588 450 588 381C588 312 562 271.5 512 271.5ZM484 500V752.5H512C568 752.5 600 706 600 626C600 546 570 500 514 500Z"/></svg>';

  const cards = [
    {
      file: 'og-en.png',
      lang: 'en',
      h1a: 'Your edits,',
      h1b: 'remembered by AI.',
      sub: 'Write with AI. Keep your voice.',
      before: 'Tomorrow’s reading group will ',
      del: 'commence',
      ins: 'start',
      after: ' at three.',
      rule: 'Use “start” instead of “commence”.',
      url: 'fiction000.github.io/bragi',
    },
    {
      file: 'og-ja.png',
      lang: 'ja',
      h1a: 'その直し、',
      h1b: 'AIが覚えます。',
      sub: 'AIと書く。文体は手放さない',
      before: '明日の読書会は、午後三時に',
      del: '開始いたします',
      ins: '始めます',
      after: '。',
      rule: '「開始いたします」は「始めます」にする',
      url: 'fiction000.github.io/bragi/ja/',
    },
  ];

  const context = await browser.newContext({ viewport: { width: 1200, height: 630 }, deviceScaleFactor: 1 });
  try {
    for (const c of cards) {
      const page = await context.newPage();
      const html = `<!DOCTYPE html>
<html lang="${c.lang}">
<head>
<meta charset="utf-8">
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Newsreader:opsz,wght@6..72,400;6..72,500&family=Shippori+Mincho:wght@400;500&display=swap">
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body {
    width: 1200px; height: 630px; background: #110E0B; color: #EFE9DD;
    padding: 56px 72px; display: flex; flex-direction: column; justify-content: space-between;
    font-family: -apple-system, BlinkMacSystemFont, "Hiragino Sans", sans-serif;
    -webkit-font-smoothing: antialiased;
  }
  .brand { display: flex; align-items: center; gap: 14px; font-family: "Newsreader", serif; font-size: 30px; color: #EFE9DD; }
  .sf { font-family: "Newsreader", "Shippori Mincho", "Hiragino Mincho ProN", serif; font-weight: ${c.lang === 'ja' ? 500 : 400}; }
  h1 { font-size: ${c.lang === 'ja' ? '72px' : '82px'}; line-height: ${c.lang === 'ja' ? '1.24' : '1.04'}; letter-spacing: ${c.lang === 'ja' ? '0' : '-0.025em'}; }
  .sub { font-size: 28px; color: #A79E90; margin-top: 16px; }
  .specimen { border-top: 1px solid rgba(239, 233, 221, 0.16); padding-top: 32px; }
  .line { font-size: ${c.lang === 'ja' ? '34px' : '38px'}; line-height: 1.5; }
  .fx { position: relative; display: inline-block; }
  .fx s { text-decoration: none; position: relative; display: inline-block; color: #A79E90; }
  .fx s::after { content: ""; position: absolute; left: -2px; right: -2px; top: ${c.lang === 'ja' ? '50%' : '55%'}; height: 2.5px; background: #DC7466; transform: rotate(-0.8deg); }
  .fx b { position: absolute; left: 50%; bottom: 86%; transform: translateX(-50%); font-weight: inherit; color: #DC7466; font-size: 0.78em; white-space: nowrap; }
  .meta { display: flex; align-items: center; justify-content: space-between; margin-top: 18px; color: #A79E90; font-size: 18px; }
  .rule { display: inline-flex; align-items: center; gap: 12px; }
  .str { display: inline-flex; gap: 3px; }
  .str i { width: 2px; height: 16px; background: #DC7466; display: block; }
</style>
</head>
<body>
  <div class="brand">${logoSvg}<span>Bragi</span></div>
  <div>
    <h1 class="sf">${c.h1a}<br>${c.h1b}</h1>
    <p class="sf sub">${c.sub}</p>
  </div>
  <div class="specimen">
    <p class="sf line">${c.before}<span class="fx"><s>${c.del}</s><b>${c.ins}</b></span>${c.after}</p>
    <div class="meta">
      <span class="rule"><span class="str"><i></i><i></i><i></i></span>${c.rule}</span>
      <span>${c.url}</span>
    </div>
  </div>
</body>
</html>`;
      await page.setContent(html, { waitUntil: 'networkidle' });
      await page.evaluate(() => document.fonts.ready);
      await page.waitForTimeout(200);
      const outPath = path.join(lpPublic, c.file);
      await page.screenshot({ path: outPath });
      process.stdout.write(`Captured ${path.relative(repoRoot, outPath)}\n`);
      await page.close();
    }
  } finally {
    await context.close();
  }
}

await mkdir(screensDir, { recursive: true });
const browser = await chromium.launch(
  process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH
    ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH }
    : undefined,
);
try {
  for (const [langKey, spec] of Object.entries(LOCALES)) {
    await captureLocale(browser, langKey, spec);
  }
  await captureOgCards(browser);
} finally {
  await browser.close();
}
