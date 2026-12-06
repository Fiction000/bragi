import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const { getTheme, setTheme, applyTheme, THEME_STORAGE_KEY, isThemeMode } = await import('../src/theme.ts');

function fakeEnv({ stored, bridge } = {}) {
  const data = new Map(stored === undefined ? [] : [[THEME_STORAGE_KEY, stored]]);
  globalThis.localStorage = { getItem: k => data.get(k) ?? null, setItem: (k, v) => { data.set(k, v); } };
  const dataset = {};
  globalThis.document = { documentElement: { dataset } };
  const calls = [];
  globalThis.window = bridge ? { bragiDesktop: { setThemeSource: mode => { calls.push(mode); return Promise.resolve(true); } } } : {};
  return { data, dataset, calls };
}

test('the stored key is bragi.theme and only three modes exist', () => {
  assert.equal(THEME_STORAGE_KEY, 'bragi.theme');
  for (const m of ['system', 'light', 'dark']) assert.equal(isThemeMode(m), true);
  for (const m of ['Dark', '', null, undefined, 'auto']) assert.equal(isThemeMode(m), false);
});

test('the default is system, and an unknown stored value is ignored', () => {
  fakeEnv();
  assert.equal(getTheme(), 'system');
  fakeEnv({ stored: 'sepia' });
  assert.equal(getTheme(), 'system');
  fakeEnv({ stored: 'dark' });
  assert.equal(getTheme(), 'dark');
});

test('light and dark set data-theme; system removes it', () => {
  const env = fakeEnv();
  applyTheme('dark');
  assert.equal(env.dataset.theme, 'dark');
  applyTheme('light');
  assert.equal(env.dataset.theme, 'light');
  applyTheme('system');
  assert.equal('theme' in env.dataset, false);
});

test('setTheme saves, applies and tells the desktop app; no bridge is fine', () => {
  const env = fakeEnv({ bridge: true });
  setTheme('dark');
  assert.equal(env.data.get('bragi.theme'), 'dark');
  assert.equal(env.dataset.theme, 'dark');
  assert.deepEqual(env.calls, ['dark']);
  const plain = fakeEnv();
  setTheme('light');
  assert.equal(plain.data.get('bragi.theme'), 'light');
  assert.equal(plain.dataset.theme, 'light');
});

test('a throwing localStorage never breaks the page', () => {
  const env = fakeEnv();
  globalThis.localStorage = { getItem() { throw new Error('blocked'); }, setItem() { throw new Error('blocked'); } };
  assert.equal(getTheme(), 'system');
  setTheme('dark');
  assert.equal(env.dataset.theme, 'dark');
});

test('index.html decides the theme before the first paint, from the same key', () => {
  const html = readFileSync(path.join(here, '..', 'index.html'), 'utf8');
  const head = html.slice(html.indexOf('<head>'), html.indexOf('</head>'));
  const script = head.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(script, 'an inline, non-module script in <head>');
  assert.ok(head.indexOf('<script>') < head.indexOf('<link') || !head.includes('<link rel="stylesheet"'), 'runs before styles');
  assert.match(script[1], /bragi\.theme/);
  const run = stored => {
    const el = { dataset: {} };
    new Function('document', 'localStorage', script[1])({ documentElement: el }, { getItem: () => stored });
    return el.dataset.theme;
  };
  assert.equal(run('dark'), 'dark');
  assert.equal(run('light'), 'light');
  assert.equal(run('system'), undefined);
  assert.equal(run(null), undefined);
  assert.equal(run('weird'), undefined);
  assert.doesNotThrow(() => new Function('document', 'localStorage', script[1])({ documentElement: { dataset: {} } }, { getItem() { throw new Error('x'); } }));
});
