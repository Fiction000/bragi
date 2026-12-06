import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const desktopDir = fileURLToPath(new URL('..', import.meta.url));
const buildDir = path.join(desktopDir, 'build');

export const ICONSET_ENTRIES = [
  { file: 'icon_16x16.png', size: 16, source: 'small' },
  { file: 'icon_16x16@2x.png', size: 32, source: 'small' },
  { file: 'icon_32x32.png', size: 32, source: 'small' },
  { file: 'icon_32x32@2x.png', size: 64, source: 'main' },
  { file: 'icon_128x128.png', size: 128, source: 'main' },
  { file: 'icon_128x128@2x.png', size: 256, source: 'main' },
  { file: 'icon_256x256.png', size: 256, source: 'main' },
  { file: 'icon_256x256@2x.png', size: 512, source: 'main' },
  { file: 'icon_512x512.png', size: 512, source: 'main' },
  { file: 'icon_512x512@2x.png', size: 1024, source: 'main' },
];

const SOURCES = {
  main: path.join(buildDir, 'icon.svg'),
  small: path.join(buildDir, 'icon-small.svg'),
};

function renderPageHtml(svgMarkup, size) {
  return `<!doctype html>
<html>
  <head>
    <meta charset="utf-8" />
    <style>
      html, body { margin: 0; padding: 0; width: ${size}px; height: ${size}px; background: transparent; overflow: hidden; }
      svg { display: block; width: ${size}px; height: ${size}px; }
    </style>
  </head>
  <body>${svgMarkup}</body>
</html>`;
}

export async function generateIcns({
  outputPath = path.join(buildDir, 'icon.icns'),
  contactSheetPath = null,
} = {}) {
  if (process.platform !== 'darwin') {
    throw new Error('Generating icon.icns requires macOS iconutil.');
  }

  const svgs = {
    main: await readFile(SOURCES.main, 'utf8'),
    small: await readFile(SOURCES.small, 'utf8'),
  };

  const tempDir = await mkdtemp(path.join(os.tmpdir(), 'bragi-icon-'));
  const iconsetDir = path.join(tempDir, 'Bragi.iconset');
  await mkdir(iconsetDir, { recursive: true });

  const { chromium } = await import('playwright');
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ deviceScaleFactor: 1 });
    for (const entry of ICONSET_ENTRIES) {
      await page.setViewportSize({ width: entry.size, height: entry.size });
      await page.setContent(renderPageHtml(svgs[entry.source], entry.size), { waitUntil: 'load' });
      await page.screenshot({
        path: path.join(iconsetDir, entry.file),
        type: 'png',
        omitBackground: true,
      });
    }

    await execFileAsync('iconutil', ['-c', 'icns', iconsetDir, '-o', outputPath]);

    if (contactSheetPath) {
      const extractedDir = path.join(tempDir, 'extracted.iconset');
      await execFileAsync('iconutil', ['-c', 'iconset', outputPath, '-o', extractedDir]);
      await renderContactSheet(page, extractedDir, contactSheetPath);
    }
  } finally {
    await browser.close();
    await rm(tempDir, { recursive: true, force: true });
  }
}

async function renderContactSheet(page, extractedDir, contactSheetPath) {
  const sizes = [
    { label: '256px', file: 'icon_256x256.png', px: 256 },
    { label: '128px', file: 'icon_128x128.png', px: 128 },
    { label: '64px', file: 'icon_32x32@2x.png', px: 64 },
    { label: '32px', file: 'icon_32x32.png', px: 32 },
    { label: '16px', file: 'icon_16x16.png', px: 16 },
  ];

  const dataUris = {};
  for (const item of sizes) {
    const buf = await readFile(path.join(extractedDir, item.file));
    dataUris[item.label] = `data:image/png;base64,${buf.toString('base64')}`;
  }

  const rowMarkup = (theme, bg, fg, muted) => `
    <section class="dock" style="background:${bg}; color:${fg};">
      <div class="dock-label" style="color:${muted};">${theme}</div>
      <div class="row">
        ${sizes.map(s => `
          <div class="cell">
            <img src="${dataUris[s.label]}" width="${s.px}" height="${s.px}" />
            <span style="color:${muted};">${s.label}</span>
          </div>
        `).join('')}
      </div>
      <div class="zoom-row">
        ${sizes.filter(s => s.px <= 64).map(s => `
          <div class="cell">
            <img class="pixelated" src="${dataUris[s.label]}" width="${s.px * 3}" height="${s.px * 3}" />
            <span style="color:${muted};">${s.label} (3x)</span>
          </div>
        `).join('')}
      </div>
    </section>
  `;

  const html = `<!doctype html>
<html>
  <head>
    <meta charset="utf-8" />
    <style>
      * { box-sizing: border-box; }
      body { margin: 0; padding: 36px; background: #F7F4ED; font-family: -apple-system, BlinkMacSystemFont, sans-serif; color: #302D28; width: 1120px; }
      h1 { margin: 0 0 6px; font-size: 20px; font-weight: 600; }
      p { margin: 0 0 24px; font-size: 13px; color: #746E64; }
      .dock { border-radius: 16px; padding: 24px 28px; margin-bottom: 20px; }
      .dock-label { font-size: 12px; font-weight: 600; letter-spacing: 0.04em; margin-bottom: 18px; }
      .row, .zoom-row { display: flex; align-items: flex-end; gap: 36px; }
      .zoom-row { margin-top: 24px; padding-top: 20px; border-top: 1px solid rgba(128,128,128,0.22); }
      .cell { display: flex; flex-direction: column; align-items: center; gap: 10px; }
      .cell span { font-size: 12px; font-variant-numeric: tabular-nums; }
      img { display: block; }
      img.pixelated { image-rendering: pixelated; }
    </style>
  </head>
  <body>
    <h1>Bragi macOS App Icon — 4C (Extracted from icon.icns)</h1>
    <p>Actual PNGs unpacked via iconutil -c iconset. Top row: 1x native pixels (256 / 128 / 64 / 32 / 16px). Bottom row: 3x nearest-neighbor inspection of 64 / 32 / 16px.</p>
    ${rowMarkup('Light Dock (#ECEAE6)', '#ECEAE6', '#302D28', '#6B655B')}
    ${rowMarkup('Dark Dock (#1F1E1C)', '#1F1E1C', '#F7F4ED', '#A9A297')}
  </body>
</html>`;

  await mkdir(path.dirname(contactSheetPath), { recursive: true });
  await page.setViewportSize({ width: 1120, height: 900 });
  await page.setContent(html, { waitUntil: 'load' });
  await page.screenshot({ path: contactSheetPath, type: 'png', fullPage: true });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const sheetIdx = args.indexOf('--contact-sheet');
  const contactSheetPath = sheetIdx !== -1 ? path.resolve(args[sheetIdx + 1]) : null;
  await generateIcns({ contactSheetPath });
}
