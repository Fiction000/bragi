import assert from 'node:assert/strict';
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';

const repoRoot = path.resolve(import.meta.dirname, '..');
const lpRoot = path.join(repoRoot, 'lp');
const lpPublic = path.join(lpRoot, 'public');
const SITE_ORIGIN = 'https://fiction000.github.io/bragi';

function stripJsoncComments(raw) {
  return raw
    .replace(/^\s*\/\/.*$/gm, '')
    .replace(/\/\*[\s\S]*?\*\//g, '');
}

test('lp/wrangler.jsonc provides neutral Cloudflare Workers Static Assets config without personal domains', async () => {
  const raw = await readFile(path.join(lpRoot, 'wrangler.jsonc'), 'utf8');
  const config = JSON.parse(stripJsoncComments(raw));
  assert.equal(config.name, 'bragi-lp');
  assert.equal(config.workers_dev, false);
  assert.equal(config.assets?.directory, './public');
  assert.equal(config.assets?.not_found_handling, '404-page');
  assert.equal(config.assets?.html_handling, 'auto-trailing-slash');
  assert.equal(config.routes, undefined, 'neutral repo config should not hardcode personal custom domains');
});

test('GitHub Pages LP deploy workflow is manual workflow_dispatch with SHA-pinned actions and publishes lp/public', async () => {
  const workflow = await readFile(path.join(repoRoot, '.github', 'workflows', 'lp-pages.yml'), 'utf8');
  assert.match(workflow, /workflow_dispatch:/);
  assert.match(workflow, /pages:\s*write/);
  assert.match(workflow, /id-token:\s*write/);
  assert.match(workflow, /path:\s*lp\/public/);
  const usesLines = [...workflow.matchAll(/uses:\s*([^\s#]+)/g)].map((m) => m[1]);
  assert.ok(usesLines.length >= 4, 'expected 4 actions in lp-pages.yml');
  for (const ref of usesLines) {
    assert.match(ref, /@[0-9a-f]{40}$/, `action must be pinned to a 40-char commit SHA: ${ref}`);
  }
});

test('lp/public/_headers sets security headers with zero overlapping Cache-Control rules', async () => {
  const headers = await readFile(path.join(lpPublic, '_headers'), 'utf8');
  assert.match(headers, /X-Content-Type-Options:\s*nosniff/);
  assert.match(headers, /X-Frame-Options:\s*DENY/);
  assert.match(headers, /Content-Security-Policy:/);
  assert.doesNotMatch(headers, /unsafe-inline|unsafe-eval/);

  const blocks = headers.trim().split(/\n\s*\n/);
  const globalBlock = blocks.find((b) => b.trim().startsWith('/*'));
  assert.ok(globalBlock, 'expected global /* header block');
  assert.doesNotMatch(
    globalBlock,
    /Cache-Control:/i,
    'global /* block must not define Cache-Control so path-specific rules never emit duplicate headers',
  );
});

test('lp/public/_redirects points /download to the current package version DMG', async () => {
  const pkg = JSON.parse(await readFile(path.join(repoRoot, 'package.json'), 'utf8'));
  const redirects = await readFile(path.join(lpPublic, '_redirects'), 'utf8');
  const expectedDmg = `https://github.com/Fiction000/bragi/releases/download/v${pkg.version}/Bragi-${pkg.version}-arm64.dmg`;
  assert.ok(redirects.includes(`/download ${expectedDmg} 302`), `expected /download redirect to ${expectedDmg}`);
  assert.ok(redirects.includes('/releases https://github.com/Fiction000/bragi/releases/latest 302'));
});

test('EN and JA LP pages have complete metadata, official copy, honest benchmarks, zero cookies, and valid relative assets', async () => {
  const pkg = JSON.parse(await readFile(path.join(repoRoot, 'package.json'), 'utf8'));
  const expectedDmg = `https://github.com/Fiction000/bragi/releases/download/v${pkg.version}/Bragi-${pkg.version}-arm64.dmg`;
  const expectedRepo = 'https://github.com/Fiction000/bragi';

  const pages = [
    {
      rel: 'index.html',
      dir: lpPublic,
      lang: 'en',
      canonical: `${SITE_ORIGIN}/`,
      ogImage: `${SITE_ORIGIN}/og-en.png`,
      h1Parts: ['Your edits,', 'remembered by AI.'],
      sub: 'Write with AI. Keep your voice.',
      altLangHref: './ja/',
    },
    {
      rel: 'ja/index.html',
      dir: path.join(lpPublic, 'ja'),
      lang: 'ja',
      canonical: `${SITE_ORIGIN}/ja/`,
      ogImage: `${SITE_ORIGIN}/og-ja.png`,
      h1Parts: ['その直し、', 'AIが覚えます。'],
      sub: 'AIと書く。文体は手放さない',
      altLangHref: '../',
    },
  ];

  for (const p of pages) {
    const html = await readFile(path.join(lpPublic, p.rel), 'utf8');

    assert.match(html, new RegExp(`<html lang="${p.lang}">`));
    assert.equal((html.match(/<h1\b/g) ?? []).length, 1, `${p.rel} must have exactly one <h1>`);
    assert.equal((html.match(/<main\b/g) ?? []).length, 1, `${p.rel} must have exactly one <main>`);
    assert.match(html, /<header\b/);
    assert.match(html, /<nav\b/);
    assert.match(html, /<footer\b/);

    for (const part of p.h1Parts) assert.ok(html.includes(part), `${p.rel} missing h1 part: ${part}`);
    assert.ok(html.includes(p.sub), `${p.rel} missing tagline: ${p.sub}`);

    // Canonical, hreflang, OGP, Twitter Card
    assert.ok(html.includes(`<link rel="canonical" href="${p.canonical}">`), `${p.rel} missing canonical`);
    assert.ok(html.includes(`<link rel="alternate" hreflang="en" href="${SITE_ORIGIN}/">`));
    assert.ok(html.includes(`<link rel="alternate" hreflang="ja" href="${SITE_ORIGIN}/ja/">`));
    assert.ok(html.includes(`<link rel="alternate" hreflang="x-default" href="${SITE_ORIGIN}/">`));
    assert.ok(html.includes(`<meta property="og:image" content="${p.ogImage}">`));
    assert.ok(html.includes(`<meta property="og:url" content="${p.canonical}">`));
    assert.ok(html.includes('<meta name="twitter:card" content="summary_large_image">'));
    assert.ok(html.includes(`href="${p.altLangHref}"`), `${p.rel} missing language link to ${p.altLangHref}`);

    // Real release & GitHub links
    assert.ok(html.includes(`href="${expectedDmg}"`), `${p.rel} missing v${pkg.version} DMG link`);
    assert.ok(html.includes(`href="${expectedRepo}"`), `${p.rel} missing GitHub repo link`);
    assert.ok(html.includes(`href="${expectedRepo}/releases/latest"`), `${p.rel} missing latest releases link`);

    // Honest benchmark disclosure (all 3 conditions + 120-rule compliance parity)
    assert.ok(html.includes('98.7%'), `${p.rel} missing Bragi compliance 98.7%`);
    assert.ok(html.includes('97.6%'), `${p.rel} missing flat 42-rule compliance 97.6%`);
    assert.ok(html.includes('70.1%'), `${p.rel} missing no-rules baseline 70.1%`);
    assert.ok(html.includes('97.7%') && html.includes('99.1%'), `${p.rel} missing 120-rule compliance numbers (97.7% vs 99.1%)`);
    assert.ok(html.includes('1 / 9') && html.includes('5 / 9') && html.includes('2 / 9'), `${p.rel} missing cross-medium leak rates`);

    // Cookieless, zero inline scripts/styles, zero trackers
    assert.doesNotMatch(html, /document\.cookie|googletagmanager|google-analytics|plausible\.io|segment\.com|posthog/i);
    assert.doesNotMatch(html, /<script(?![^>]*\bsrc=)[^>]*>/i, `${p.rel} must not contain inline <script>`);
    assert.doesNotMatch(html, /\sonclick=|\sstyle=/i, `${p.rel} must not contain inline onclick/style attributes`);

    // Every relative asset path resolves cleanly under lp/public/ (subpath-safe for GitHub Pages)
    const relRefs = [...html.matchAll(/\b(?:src|srcset|href)="(\.\.?\/[^"#?]*)"/g)].map((m) => m[1]);
    assert.ok(relRefs.length > 0, `${p.rel} expected relative asset references`);
    for (const ref of relRefs) {
      const target = ref.endsWith('/') ? path.resolve(p.dir, ref, 'index.html') : path.resolve(p.dir, ref);
      assert.ok(target.startsWith(lpPublic), `${p.rel} relative ref escapes lp/public: ${ref}`);
      const info = await stat(target);
      assert.ok(info.isFile() && info.size > 0, `${p.rel} references missing or empty file: ${ref}`);
    }
  }
});

test('LP CSS, JS, and static files enforce Direction A invariants (no radial blobs, reduced motion, cookieless)', async () => {
  const css = await readFile(path.join(lpPublic, 'styles.css'), 'utf8');
  const js = await readFile(path.join(lpPublic, 'lp.js'), 'utf8');

  assert.ok(css.includes('#110E0B'), 'expected #110E0B Direction A ground');
  assert.ok(css.includes('#EFE9DD'), 'expected #EFE9DD lead-white ink');
  assert.ok(css.includes('#DC7466') && css.includes('#9E2A2B'), 'expected vermilion tokens');
  assert.doesNotMatch(css, /radial-gradient/i, 'Direction A prohibits radial gradient blobs');
  assert.match(css, /prefers-reduced-motion:\s*no-preference/);
  const beforeMobileMedia = css.split('@media (max-width: 760px)')[0];
  assert.match(beforeMobileMedia, /\.pc p:has\(\.fx\)\s*\{\s*line-height:\s*2\.2;/, 'proofread card line-height must apply above 760px');
  assert.match(beforeMobileMedia, /\.pf \.ln1\s*\{\s*line-height:\s*2\.25;/, 'hero proofread line-height must apply above 760px');
  assert.match(beforeMobileMedia, /:lang\(ja\) \.pf \.ln1\s*\{\s*line-height:\s*2\.35;/, 'JA hero proofread line-height must apply above 760px');
  assert.match(js, /prefers-reduced-motion:\s*reduce/);
  assert.doesNotMatch(js, /document\.cookie|localStorage|sessionStorage|fetch\(|XMLHttpRequest/);

  await stat(path.join(lpPublic, '.nojekyll'));
  for (const rel of [
    '404.html',
    'robots.txt',
    'sitemap.xml',
    'favicon.svg',
    'og-en.png',
    'og-ja.png',
    'assets/screens/editor-en.webp',
    'assets/screens/editor-en.png',
    'assets/screens/completion-en.webp',
    'assets/screens/completion-en.png',
    'assets/screens/ledger-en.webp',
    'assets/screens/ledger-en.png',
    'assets/screens/editor-ja.webp',
    'assets/screens/editor-ja.png',
    'assets/screens/completion-ja.webp',
    'assets/screens/completion-ja.png',
    'assets/screens/ledger-ja.webp',
    'assets/screens/ledger-ja.png',
  ]) {
    const info = await stat(path.join(lpPublic, rel));
    assert.ok(info.isFile() && info.size > 0, `expected non-empty ${rel}`);
  }
});
