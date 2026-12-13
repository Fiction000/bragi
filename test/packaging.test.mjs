import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { checkReleaseVersion } from '../scripts/check-release-version.mjs';
import { auditTarballManifest } from '../scripts/smoke-pack.mjs';
import { parseChecksumsFile, renderUpdatedCask, renderUpdatedFormula, updateHomebrewFiles } from '../packaging/homebrew/update-formula.mjs';

const execFileAsync = promisify(execFile);
const repoRoot = path.resolve(import.meta.dirname, '..');

test('checkReleaseVersion accepts matching repo version and rejects mismatches or bad tags', async () => {
  const pkg = JSON.parse(await readFile(path.join(repoRoot, 'package.json'), 'utf8'));
  const ok = await checkReleaseVersion({ tag: `v${pkg.version}`, repoRoot });
  assert.equal(ok.ok, true);
  assert.equal(ok.version, pkg.version);
  assert.equal(ok.tarballName, `bragi-cms-${pkg.version}.tgz`);
  assert.equal(ok.dmgName, `Bragi-${pkg.version}-arm64.dmg`);
  assert.equal(ok.prerelease, pkg.version.includes('-'));

  await assert.rejects(() => checkReleaseVersion({ tag: '0.1.0', repoRoot }), /Invalid release tag/);
  await assert.rejects(() => checkReleaseVersion({ tag: 'v9.9.9', repoRoot }), /Version mismatch/);
});

test('checkReleaseVersion detects prerelease tags when all manifests match', async (t) => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'bragi-ver-'));
  t.after(() => rm(tmp, { recursive: true, force: true }));
  const ver = '0.2.0-beta.1';
  const files = [
    ['package.json', { name: 'bragi-cms', version: ver }],
    ['apps/desktop/package.json', { name: 'bragi-desktop', version: ver }],
    ['packages/core/package.json', { name: '@wle/core', version: ver }],
    ['packages/store/package.json', { name: '@wle/store', version: ver }],
    ['apps/mcp/package.json', { name: '@wle/mcp', version: ver }],
  ];
  for (const [rel, obj] of files) {
    const abs = path.join(tmp, rel);
    await mkdir(path.dirname(abs), { recursive: true });
    await writeFile(abs, JSON.stringify(obj, null, 2));
  }
  const r = await checkReleaseVersion({ tag: `v${ver}`, repoRoot: tmp });
  assert.equal(r.prerelease, true);
  assert.equal(r.version, ver);
});

test('auditTarballManifest enforces required runtime files and rejects forbidden artifacts', () => {
  const good = [
    'package/package.json',
    'package/LICENSE',
    'package/README.md',
    'package/bragi.config.example.json',
    'package/dist/bragi.mjs',
    'package/dist/mcp.mjs',
    'package/dist/server.mjs',
    'package/dist/index.mjs',
    'package/dist/dist/index.html',
    'package/dist/dist/assets/index-abc123.js',
    'package/dist/contracts/review.schema.json',
    'package/dist/contracts/ask.schema.json',
    'package/dist/contracts/distill.schema.json',
    'package/dist/contracts/edit-single.schema.json',
    'package/dist/contracts/edit-multi.schema.json',
    'package/dist/contracts/edit-image.schema.json',
  ];
  const clean = auditTarballManifest(good);
  assert.deepEqual(clean.missing, []);
  assert.deepEqual(clean.forbidden, []);

  const missingUi = auditTarballManifest(good.filter((f) => !f.endsWith('index.html')));
  assert.deepEqual(missingUi.missing, ['package/dist/dist/index.html']);

  const leaking = auditTarballManifest([
    ...good,
    'package/.env',
    'package/bragi.config.json',
    'package/packages/core/test/foo.test.ts',
    'package/secret.p12',
  ]);
  assert.equal(leaking.forbidden.length, 4);
});

test('updateHomebrewFiles updates Formula and Cask from SHA256SUMS.txt, respects --dry-run, and passes ruby -c', async (t) => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'bragi-brew-'));
  t.after(() => rm(tmp, { recursive: true, force: true }));
  const formulaPath = path.join(tmp, 'bragi.rb');
  const caskPath = path.join(tmp, 'bragi.cask.rb');
  const sumsPath = path.join(tmp, 'SHA256SUMS.txt');

  await cp(path.join(repoRoot, 'packaging/homebrew/bragi.rb'), formulaPath);
  await cp(path.join(repoRoot, 'packaging/homebrew/bragi.cask.rb'), caskPath);

  const tgzSha = 'a'.repeat(64);
  const dmgSha = 'b'.repeat(64);
  await writeFile(sumsPath, `${tgzSha}  bragi-cms-0.2.0.tgz\n${dmgSha}  Bragi-0.2.0-arm64.dmg\n`);

  assert.equal(parseChecksumsFile(await readFile(sumsPath, 'utf8')).get('bragi-cms-0.2.0.tgz'), tgzSha);

  const beforeFormula = await readFile(formulaPath, 'utf8');
  const dry = await updateHomebrewFiles({
    version: 'v0.2.0',
    formulaPath,
    caskPath,
    checksumsPath: sumsPath,
    dryRun: true,
  });
  assert.equal(dry.dryRun, true);
  assert.equal(await readFile(formulaPath, 'utf8'), beforeFormula);

  const real = await updateHomebrewFiles({
    version: '0.2.0',
    formulaPath,
    caskPath,
    checksumsPath: sumsPath,
  });
  assert.equal(real.ok, true);
  const afterFormula = await readFile(formulaPath, 'utf8');
  const afterCask = await readFile(caskPath, 'utf8');
  assert.match(afterFormula, new RegExp(`url "https://github\\.com/Fiction000/bragi/releases/download/v0\\.2\\.0/bragi-cms-0\\.2\\.0\\.tgz"`));
  assert.match(afterFormula, new RegExp(`sha256 "${tgzSha}"`));
  assert.match(afterCask, /version "0\.2\.0"/);
  assert.match(afterCask, new RegExp(`sha256 "${dmgSha}"`));

  if (process.platform === 'darwin' || process.platform === 'linux') {
    await execFileAsync('ruby', ['-c', formulaPath]);
    await execFileAsync('ruby', ['-c', caskPath]);
  }

  assert.throws(() => renderUpdatedFormula(afterFormula, { url: 'http://insecure.example/a.tgz', sha256: tgzSha }), /https:\/\//);
  assert.throws(() => renderUpdatedCask(afterCask, { version: '0.2.0', sha256: 'not-hex' }), /64 lowercase hex/);
});

test('build-dist deletes stale files in dist/ before compiling', async () => {
  const stalePath = path.join(repoRoot, 'dist', 'stale-packaging-sentinel.mjs');
  await mkdir(path.dirname(stalePath), { recursive: true });
  await writeFile(stalePath, '// should be deleted by build-dist\n');
  await execFileAsync(process.execPath, [path.join(repoRoot, 'scripts', 'build-dist.mjs')], { cwd: repoRoot });
  await assert.rejects(() => readFile(stalePath), { code: 'ENOENT' });
  const bragiHead = (await readFile(path.join(repoRoot, 'dist', 'bragi.mjs'), 'utf8')).slice(0, 40);
  assert.ok(bragiHead.startsWith('#!/usr/bin/env node\n'));
});
