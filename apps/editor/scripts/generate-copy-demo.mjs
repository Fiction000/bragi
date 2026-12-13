// From apps/editor: node scripts/generate-copy-demo.mjs
// The PNG, text and proofing slots come from the same render. No network or workspace data.
import { chromium } from '@playwright/test';
import { createHash } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const entries = {
  title: { ja: '読書の記録を開始する', en: 'Start recording your reading' },
  hint: { ja: '本を選んで、読書時間を記録します。', en: 'Choose a book to track your reading time.' },
  read: { ja: 'この本の続きを読み始める', en: 'Continue reading this book' },
  choose: { ja: '別の本を選ぶ', en: 'Choose another book' },
  week: { ja: '今週の読書時間', en: 'Reading time this week' },
  toast: { ja: '読書時間を記録しました。', en: 'Reading time recorded.' },
};
const width = 400, height = 680, deviceScaleFactor = 2;
const shots = [];
const browser = await chromium.launch();
try {
  const page = await browser.newPage({ viewport: { width, height }, deviceScaleFactor });
  // Resolve font subsets only from the lockfile-pinned packages.
  await page.route('**/*', route => {
    const name = new URL(route.request().url()).pathname.slice(1);
    if (name === '') return route.fulfill({ contentType: 'text/html', body: '<!doctype html>' });
    return route.fulfill({ path: fileURLToPath(import.meta.resolve('@fontsource/' + name)) });
  });
  await page.goto('https://demo.invalid/');
  for (const locale of ['ja', 'en']) {
    for (const theme of ['light', 'dark']) {
      const ja = locale === 'ja';
      const slot = id => `<div id="${id}" data-slot>${entries[id][locale]}</div>`;
      await page.setContent(`<!doctype html><html lang="${locale}">
        <link rel="stylesheet" href="/noto-sans-jp/400.css">
        <link rel="stylesheet" href="/noto-sans-jp/600.css">
        <link rel="stylesheet" href="/shippori-mincho/400.css">
        <style>
          body { --paper:#faf8f2; --ink:#222d2a; --muted:#615f53; --sage:#dce8dd; --rule:#dad9ce;
            margin:0; padding:0 26px; color:var(--ink); background:var(--paper); font:400 16px 'Noto Sans JP' }
          body.dark { --paper:#192320; --ink:#f2f1de; --muted:#bfbdaf; --sage:#324c44; --rule:#45524b }
          header,section,footer,button { display:flex; align-items:center; gap:14px }
          header { height:65px; border-bottom:1px solid var(--rule); font-size:15px }
          header svg:last-child, button svg, small { margin-left:auto }
          [data-slot] { white-space:nowrap; flex:1; letter-spacing:.01em; line-height:26px }
          #title { margin-top:46px; font:600 ${ja ? 26 : 23}px/40px 'Noto Sans JP' }
          #hint { margin-top:6px; font-size:15px; color:var(--muted) }
          section { margin:36px 0; gap:22px }
          article { flex:1; font-size:14px; color:var(--muted) }
          h2 { font:400 24px 'Shippori Mincho'; color:var(--ink); margin:0 0 6px }
          aside { margin-top:22px; font-size:13px }
          aside:before { content:''; display:block; width:22%; height:4px; background:var(--ink); margin-bottom:8px; box-shadow:52px 0 var(--rule),104px 0 var(--rule),156px 0 var(--rule) }
          button { width:100%; height:84px; border:0; border-radius:10px; color:inherit; background:var(--sage);
            font:600 17px 'Noto Sans JP'; text-align:left; padding:0 18px }
          button + button { height:58px; background:transparent; font-weight:400; font-size:16px; margin-top:6px }
          footer { border-top:1px solid var(--rule); padding-top:22px; margin-top:38px; font-size:15px }
          small { font-size:15px }
        </style>
        <body class="${theme}">
          <header><svg width="24" height="24" fill="none" stroke="currentColor" stroke-width="1.5"><path d="M2 4Q8 3 12 6Q16 3 22 4V20Q16 19 12 22Q8 19 2 20ZM12 6V22"/></svg>
            ${ja ? '読書ノート' : 'Reading journal'}
            <svg width="24" height="24" fill="currentColor"><circle cx="4" cy="12" r="2"/><circle cx="12" cy="12" r="2"/><circle cx="20" cy="12" r="2"/></svg>
          </header>
          ${slot('title')}${slot('hint')}
          <section>
            <svg width="112" height="158" viewBox="0 0 112 158">
              <rect width="112" height="158" fill="#386154" rx="3"/>
              <circle cx="73" cy="47" r="23" fill="#f1c890"/>
              <path fill="#aec2ac" d="M0 112Q65 83 112 55V158H0"/>
              <path fill="#e6e2cf" d="M0 90Q80 100 112 138V158H0"/>
              <path fill="none" stroke="#193c32" stroke-width="2" d="M46 136L40 38M43 82L19 55M44 99L85 75M41 58L54 36M31 69L30 49M62 89L72 62"/>
              <path stroke="#142d25" stroke-width="5" opacity=".4" d="M5 0V158"/>
            </svg>
            <article><h2>${ja ? '冬の庭' : 'A Winter Garden'}</h2>${ja ? '第3章　窓辺の種' : 'Chapter 3 · Seeds by the Window'}<aside>48 / 216 ${ja ? 'ページ' : 'pages'}</aside></article>
          </section>
          <button>${slot('read')}<svg width="20" height="20" fill="currentColor"><path d="M4 2L18 10L4 18Z"/></svg></button>
          <button>${slot('choose')}<svg width="20" height="20" fill="none" stroke="currentColor" stroke-width="2"><path d="M7 4L13 10L7 16"/></svg></button>
          <footer>${slot('week')}<small>${ja ? '1時間25分' : '1 hr 25 min'}</small></footer>
        </body></html>`);
      await page.evaluate(() => document.fonts.ready);
      const anchors = await page.evaluate(() => Object.fromEntries([...document.querySelectorAll('[data-slot]')].map(el => {
        if (el.scrollWidth > el.clientWidth) throw Error('Truncated slot ' + el.id);
        const { x, y, width, height } = el.getBoundingClientRect();
        const style = getComputedStyle(el);
        // The blank band above the title is paper. The primary button uses its own empty top padding.
        const fillY = el.id === 'read' ? y - 27 : 68;
        return [el.id, {
          rect: [x / innerWidth, y / innerHeight, width / innerWidth, height / innerHeight],
          fill: [0, (fillY - y) / innerHeight],
          em: parseFloat(style.fontSize) * devicePixelRatio, weight: Number(style.fontWeight),
        }];
      })));
      const name = `journal@${locale}-${theme}.png`;
      const png = await page.screenshot({ path: fileURLToPath(new URL('../public/copy-demo/' + name, import.meta.url)) });
      const sha256 = createHash('sha256').update(png).digest('hex');
      shots.push({ name, shot_id: 'shot_' + sha256.slice(0, 16), byte_size: png.length, sha256, ink: await page.evaluate(() => getComputedStyle(document.body).color), anchors });
    }
  }
  await writeFile(new URL('../src/copy-demo.json', import.meta.url), JSON.stringify({ entries, shots }, null, 2) + '\n');
} finally {
  await browser.close();
}
