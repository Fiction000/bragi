import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';

const { isThemeSource, applyThemeSource, THEME_SOURCES } = createRequire(import.meta.url)('../theme-source.cjs');
const root = new URL('../', import.meta.url);

test('only system, light and dark are theme sources', () => {
  assert.deepEqual([...THEME_SOURCES], ['system', 'light', 'dark']);
  for (const mode of ['system', 'light', 'dark']) assert.equal(isThemeSource(mode), true, mode);
  for (const bad of ['', 'Dark', 'auto', 'sepia', undefined, null, 1, {}, ['dark']]) assert.equal(isThemeSource(bad), false, String(bad));
});

test('a valid mode reaches nativeTheme.themeSource and an invalid one leaves it alone', () => {
  const nativeTheme = { themeSource: 'system' };
  assert.equal(applyThemeSource(nativeTheme, 'dark'), true);
  assert.equal(nativeTheme.themeSource, 'dark');
  assert.equal(applyThemeSource(nativeTheme, 'light'), true);
  assert.equal(nativeTheme.themeSource, 'light');
  assert.equal(applyThemeSource(nativeTheme, 'neon'), false);
  assert.equal(applyThemeSource(nativeTheme, undefined), false);
  assert.equal(nativeTheme.themeSource, 'light');
});

test('main handles bragi:set-theme-source only from our page, the preload exposes it and the package ships the module', async () => {
  const main = await readFile(new URL('main.cjs', root), 'utf8');
  assert.match(main, /ipcMain\.handle\('bragi:set-theme-source',\s*(?:async\s*)?\(event,\s*mode\)\s*=>\s*\{\s*if \(!fromOurPage\(event\)\) return false;\s*return applyThemeSource\(nativeTheme,\s*mode\);/);
  const preload = await readFile(new URL('preload.cjs', root), 'utf8');
  assert.match(preload, /setThemeSource:\s*mode\s*=>\s*ipcRenderer\.invoke\('bragi:set-theme-source',\s*mode\)/);
  const pkg = JSON.parse(await readFile(new URL('package.json', root), 'utf8'));
  assert.ok(pkg.build.files.includes('theme-source.cjs'));
});
