import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import YAML from 'yaml';
import {
  checkManifestVersions,
  checkMonotonicTag,
  checkReleaseVersion,
  compareSemver,
  parseSemver,
  VERSIONED_MANIFESTS,
} from '../scripts/check-release-version.mjs';
import { auditTarballManifest } from '../scripts/smoke-pack.mjs';
import { parseChecksumsFile, renderUpdatedCask, renderUpdatedFormula, updateHomebrewFiles } from '../packaging/homebrew/update-formula.mjs';

const execFileAsync = promisify(execFile);
const repoRoot = path.resolve(import.meta.dirname, '..');

test('checkReleaseVersion accepts matching repo version and rejects mismatches or bad tags', async () => {
  const pkg = JSON.parse(await readFile(path.join(repoRoot, 'package.json'), 'utf8'));
  const existingTags = ['v0.0.0'];
  const ok = await checkReleaseVersion({ tag: `v${pkg.version}`, repoRoot, existingTags });
  assert.equal(ok.ok, true);
  assert.equal(ok.version, pkg.version);
  assert.equal(ok.tarballName, `bragi-cms-${pkg.version}.tgz`);
  assert.equal(ok.dmgName, `Bragi-${pkg.version}-arm64.dmg`);
  assert.equal(ok.prerelease, pkg.version.includes('-'));
  assert.ok(VERSIONED_MANIFESTS.includes('apps/editor/package.json'));

  await assert.rejects(() => checkReleaseVersion({ tag: '0.1.0', repoRoot, existingTags }), /Invalid release tag/);
  await assert.rejects(() => checkReleaseVersion({ tag: 'v9.9.9', repoRoot, existingTags }), /Version mismatch/);
});

test('checkManifestVersions verifies all repo manifests match and rejects drift or whitespace-padded versions', async (t) => {
  const pkg = JSON.parse(await readFile(path.join(repoRoot, 'package.json'), 'utf8'));
  const repoCheck = await checkManifestVersions({ repoRoot });
  assert.equal(repoCheck.ok, true);
  assert.equal(repoCheck.manifests.length, VERSIONED_MANIFESTS.length);
  assert.equal(repoCheck.version, pkg.version);
  assert.ok(repoCheck.manifests.some((m) => m.path === 'apps/editor/package.json' && m.version === pkg.version));

  const cliOut = await execFileAsync(process.execPath, [path.join(repoRoot, 'scripts/check-release-version.mjs'), '--manifests-only', '--json'], { cwd: repoRoot });
  const parsed = JSON.parse(cliOut.stdout);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.version, pkg.version);

  const tmp = await mkdtemp(path.join(os.tmpdir(), 'bragi-drift-'));
  t.after(() => rm(tmp, { recursive: true, force: true }));
  const writeSet = async (dir, overrides = {}) => {
    const files = [
      ['package.json', { name: 'bragi-cms', version: pkg.version }],
      ['apps/desktop/package.json', { name: 'bragi-desktop', version: pkg.version }],
      ['apps/editor/package.json', { name: '@wle/editor', version: pkg.version }],
      ['apps/mcp/package.json', { name: '@wle/mcp', version: pkg.version }],
      ['packages/core/package.json', { name: '@wle/core', version: pkg.version }],
      ['packages/store/package.json', { name: '@wle/store', version: pkg.version }],
    ];
    for (const [rel, obj] of files) {
      const abs = path.join(dir, rel);
      await mkdir(path.dirname(abs), { recursive: true });
      await writeFile(abs, JSON.stringify({ ...obj, ...(overrides[rel] ?? {}) }, null, 2));
    }
  };

  await writeSet(tmp, { 'apps/editor/package.json': { version: '1.0.0' } });
  await assert.rejects(() => checkManifestVersions({ repoRoot: tmp }), /apps\/editor\/package\.json.*1\.0\.0/);

  // Leading/trailing whitespace in a manifest version must be explicitly rejected even when the trimmed SemVer matches.
  const wsDir = path.join(tmp, 'ws-case');
  await writeSet(wsDir, { 'apps/mcp/package.json': { version: ` ${pkg.version} ` } });
  await assert.rejects(() => checkManifestVersions({ repoRoot: wsDir }), /apps\/mcp\/package\.json.*whitespace/i);
});

test('bundled dist/ binaries prefer __BRAGI_BUNDLED_VERSION__ over a stale parent package.json', async (t) => {
  const pkg = JSON.parse(await readFile(path.join(repoRoot, 'package.json'), 'utf8'));
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'bragi-bundled-ver-'));
  t.after(() => rm(tmp, { recursive: true, force: true }));
  const tmpOut = path.join(tmp, 'out');
  const tmpEditorDist = path.join(tmp, 'editor-dist');
  await mkdir(path.join(tmpEditorDist, 'assets'), { recursive: true });
  await writeFile(path.join(tmpEditorDist, 'index.html'), '<!doctype html><html><body>ok</body></html>\n');
  await writeFile(path.join(tmpEditorDist, 'assets', 'index-test.js'), 'console.log("ok");\n');
  // Place a stale Bragi package.json in the parent directory of tmpOut to verify bundled version takes precedence.
  await writeFile(path.join(tmp, 'package.json'), JSON.stringify({ name: 'bragi-cms', version: '0.0.1-stale' }));

  await execFileAsync(
    process.execPath,
    [path.join(repoRoot, 'scripts', 'build-dist.mjs'), '--out-dir', tmpOut, '--editor-dist', tmpEditorDist],
    { cwd: repoRoot },
  );

  const cliVer = await execFileAsync(process.execPath, [path.join(tmpOut, 'bragi.mjs'), '--version'], { cwd: tmp });
  assert.equal(cliVer.stdout.trim(), `bragi ${pkg.version}`);
  const serverVer = await execFileAsync(process.execPath, [path.join(tmpOut, 'server.mjs'), '--version'], { cwd: tmp });
  assert.equal(serverVer.stdout.trim(), pkg.version);
});

test('compareSemver and checkMonotonicTag enforce SemVer 2.0.0 monotonic tag progression', async (t) => {
  assert.equal(compareSemver('0.1.0-beta.7', '0.2.1') < 0, true);
  assert.equal(compareSemver('0.2.1-beta.1', '0.2.1') < 0, true);
  assert.equal(compareSemver('0.2.1-alpha.1', '0.2.1-alpha.beta') < 0, true);
  assert.equal(compareSemver('0.2.1-beta.2', '0.2.1-beta.11') < 0, true);
  assert.equal(compareSemver('0.2.1+build.1', '0.2.1+build.2'), 0);
  assert.equal(compareSemver('0.10.0', '0.2.1') > 0, true);
  assert.equal(parseSemver('0.2.1+abc').build, 'abc');

  const baseTags = ['v0.1.0-beta.1', 'v0.1.0-beta.6', 'v0.2.0', 'v0.2.1'];

  // Regressions below existing max stable v0.2.1 MUST fail.
  assert.throws(() => checkMonotonicTag({ tag: 'v0.1.0-beta.7', existingTags: baseTags }), /monotonic|lower|v0\.2\.1/i);
  assert.throws(() => checkMonotonicTag({ tag: 'v0.2.1-beta.1', existingTags: baseTags }), /monotonic|lower|v0\.2\.1/i);
  assert.throws(() => checkMonotonicTag({ tag: 'v0.2.0', existingTags: baseTags }), /monotonic|lower|v0\.2\.1/i);

  // Same-core prerelease regression (v0.3.0-beta.1 when v0.3.0-beta.2 exists) MUST fail.
  assert.throws(
    () => checkMonotonicTag({ tag: 'v0.3.0-beta.1', existingTags: [...baseTags, 'v0.3.0-beta.2'] }),
    /monotonic|lower|v0\.3\.0-beta\.2/i,
  );

  // Forward stable patch v0.2.2 passes even when v0.2.2 itself is already in git tags or v0.3.0-beta.2 exists.
  assert.equal(checkMonotonicTag({ tag: 'v0.2.2', existingTags: baseTags }).ok, true);
  assert.equal(checkMonotonicTag({ tag: 'v0.2.2', existingTags: [...baseTags, 'v0.2.2'] }).ok, true);
  assert.equal(checkMonotonicTag({ tag: 'v0.2.2', existingTags: [...baseTags, 'v0.3.0-beta.2'] }).ok, true);

  // Forward prerelease v0.3.0-beta.1 passes above v0.2.1.
  assert.equal(checkMonotonicTag({ tag: 'v0.3.0-beta.1', existingTags: baseTags }).ok, true);
  assert.equal(checkMonotonicTag({ tag: 'v0.3.0-beta.3', existingTags: [...baseTags, 'v0.3.0-beta.2'] }).ok, true);

  // End-to-end checkReleaseVersion with matching manifests still rejects a regressed tag.
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'bragi-mono-'));
  t.after(() => rm(tmp, { recursive: true, force: true }));
  const writeManifests = async (ver) => {
    const files = [
      ['package.json', { name: 'bragi-cms', version: ver }],
      ['apps/desktop/package.json', { name: 'bragi-desktop', version: ver }],
      ['apps/editor/package.json', { name: '@wle/editor', version: ver }],
      ['apps/mcp/package.json', { name: '@wle/mcp', version: ver }],
      ['packages/core/package.json', { name: '@wle/core', version: ver }],
      ['packages/store/package.json', { name: '@wle/store', version: ver }],
    ];
    for (const [rel, obj] of files) {
      const abs = path.join(tmp, rel);
      await mkdir(path.dirname(abs), { recursive: true });
      await writeFile(abs, JSON.stringify(obj, null, 2));
    }
  };

  await writeManifests('0.1.0-beta.7');
  await assert.rejects(() => checkReleaseVersion({ tag: 'v0.1.0-beta.7', repoRoot: tmp, existingTags: baseTags }), /v0\.2\.1/);

  await writeManifests('0.2.2');
  const okNext = await checkReleaseVersion({ tag: 'v0.2.2', repoRoot: tmp, existingTags: [...baseTags, 'v0.2.2'] });
  assert.equal(okNext.ok, true);
  assert.equal(okNext.version, '0.2.2');

  await writeManifests('0.3.0-beta.1');
  const okBeta = await checkReleaseVersion({ tag: 'v0.3.0-beta.1', repoRoot: tmp, existingTags: baseTags });
  assert.equal(okBeta.ok, true);
  assert.equal(okBeta.prerelease, true);
});

test('checkReleaseVersion detects prerelease tags when all manifests match', async (t) => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'bragi-ver-'));
  t.after(() => rm(tmp, { recursive: true, force: true }));
  const ver = '0.3.0-beta.1';
  const files = [
    ['package.json', { name: 'bragi-cms', version: ver }],
    ['apps/desktop/package.json', { name: 'bragi-desktop', version: ver }],
    ['apps/editor/package.json', { name: '@wle/editor', version: ver }],
    ['packages/core/package.json', { name: '@wle/core', version: ver }],
    ['packages/store/package.json', { name: '@wle/store', version: ver }],
    ['apps/mcp/package.json', { name: '@wle/mcp', version: ver }],
  ];
  for (const [rel, obj] of files) {
    const abs = path.join(tmp, rel);
    await mkdir(path.dirname(abs), { recursive: true });
    await writeFile(abs, JSON.stringify(obj, null, 2));
  }
  const r = await checkReleaseVersion({ tag: `v${ver}`, repoRoot: tmp, existingTags: ['v0.2.1'] });
  assert.equal(r.prerelease, true);
  assert.equal(r.version, ver);
});

test('checkMonotonicTag and checkReleaseVersion fail closed when no v* tags exist while --manifests-only still passes', async (t) => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'bragi-no-tags-'));
  t.after(() => rm(tmp, { recursive: true, force: true }));
  const ver = '0.2.2';
  const files = [
    ['package.json', { name: 'bragi-cms', version: ver }],
    ['apps/desktop/package.json', { name: 'bragi-desktop', version: ver }],
    ['apps/editor/package.json', { name: '@wle/editor', version: ver }],
    ['apps/mcp/package.json', { name: '@wle/mcp', version: ver }],
    ['packages/core/package.json', { name: '@wle/core', version: ver }],
    ['packages/store/package.json', { name: '@wle/store', version: ver }],
  ];
  for (const [rel, obj] of files) {
    const abs = path.join(tmp, rel);
    await mkdir(path.dirname(abs), { recursive: true });
    await writeFile(abs, JSON.stringify(obj, null, 2));
  }
  await execFileAsync('git', ['init'], { cwd: tmp });

  // Direct API calls with empty/missing tags must fail closed.
  assert.throws(
    () => checkMonotonicTag({ tag: `v${ver}`, existingTags: [] }),
    /No v\* git tags found.*(?:fetch-tags|git fetch --tags)/is,
  );
  assert.throws(() => checkMonotonicTag({ tag: `v${ver}`, existingTags: ['  '] }), /No v\* git tags found/i);
  await assert.rejects(
    () => checkReleaseVersion({ tag: `v${ver}`, repoRoot: tmp, existingTags: [] }),
    /No v\* git tags found/i,
  );

  // CLI release tag check against a real tagless repo must fail closed.
  const scriptPath = path.join(repoRoot, 'scripts/check-release-version.mjs');
  await assert.rejects(
    () => execFileAsync(process.execPath, [scriptPath, '--tag', `v${ver}`, '--repo-root', tmp], { cwd: repoRoot }),
    (err) => err.code === 1 && /No v\* git tags found/i.test(err.stderr) && /fetch-tags|git fetch --tags/i.test(err.stderr),
  );

  // --manifests-only must still succeed without any tags.
  const manifestsOut = await execFileAsync(
    process.execPath,
    [scriptPath, '--manifests-only', '--json', '--repo-root', tmp],
    { cwd: repoRoot },
  );
  const parsed = JSON.parse(manifestsOut.stdout);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.version, ver);

  // Non-empty existingTags monotonic check still works as expected.
  const ok = await checkReleaseVersion({ tag: `v${ver}`, repoRoot: tmp, existingTags: ['v0.2.1'] });
  assert.equal(ok.ok, true);
  assert.equal(ok.version, ver);
});

test('ci.yml checks manifest version alignment and release.yml fetches tags wherever check-release-version runs', async () => {
  const ciWf = YAML.parse(await readFile(path.join(repoRoot, '.github/workflows/ci.yml'), 'utf8'));
  const ciSteps = ciWf.jobs.test.steps ?? [];
  assert.ok(
    ciSteps.some((s) => typeof s.run === 'string' && s.run.includes('scripts/check-release-version.mjs') && s.run.includes('--manifests-only')),
    'ci.yml must verify manifest version alignment on every PR',
  );

  const relWf = YAML.parse(await readFile(path.join(repoRoot, '.github/workflows/release.yml'), 'utf8'));
  for (const [jobName, job] of Object.entries(relWf.jobs)) {
    const steps = job.steps ?? [];
    if (!steps.some((s) => typeof s.run === 'string' && s.run.includes('check-release-version.mjs'))) continue;
    const checkout = steps.find((s) => typeof s.uses === 'string' && s.uses.startsWith('actions/checkout@'));
    assert.ok(
      checkout?.with?.['fetch-tags'] === true || checkout?.with?.['fetch-depth'] === 0,
      `${jobName} must fetch git tags before running check-release-version.mjs`,
    );
  }
});

test('package.json publishConfig does not hardcode provenance (controlled by workflow flag)', async () => {
  const pkg = JSON.parse(await readFile(path.join(repoRoot, 'package.json'), 'utf8'));
  assert.equal(pkg.publishConfig?.access, 'public');
  assert.equal('provenance' in (pkg.publishConfig ?? {}), false, 'publishConfig.provenance breaks private-repo dry runs');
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
    'package/dist/dist/assets/shippori-mincho-0-400-normal-abc123.woff',
  ]);
  assert.equal(leaking.forbidden.length, 5);
  assert.ok(leaking.forbidden.some((f) => f.endsWith('.woff')), 'legacy .woff font files must be forbidden in tarball');
});

test('auditTarballLimits enforces compressed-size and file-count ceilings', async () => {
  const { auditTarballLimits, MAX_TARBALL_BYTES, MAX_TARBALL_FILES } = await import('../scripts/smoke-pack.mjs');
  assert.ok(MAX_TARBALL_BYTES <= 28 * 1024 * 1024, `expected MAX_TARBALL_BYTES <= 28 MB, got ${MAX_TARBALL_BYTES}`);
  assert.ok(MAX_TARBALL_FILES <= 900, `expected MAX_TARBALL_FILES <= 900, got ${MAX_TARBALL_FILES}`);
  assert.deepEqual(auditTarballLimits({ compressedBytes: 22 * 1024 * 1024, fileCount: 740 }).ok, true);
  // Old bloated baseline (44 MB / 1449 files) must fail!
  const bloated = auditTarballLimits({ compressedBytes: 44 * 1024 * 1024, fileCount: 1449 });
  assert.equal(bloated.ok, false);
  assert.equal(bloated.errors.length, 2);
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

test('build-dist deletes stale files in an isolated output directory without touching repo dist/', async (t) => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'bragi-build-dist-'));
  t.after(() => rm(tmp, { recursive: true, force: true }));
  const tmpOut = path.join(tmp, 'out');
  const tmpEditorDist = path.join(tmp, 'editor-dist');
  await mkdir(path.join(tmpEditorDist, 'assets'), { recursive: true });
  await writeFile(path.join(tmpEditorDist, 'index.html'), '<!doctype html><html><body>ok</body></html>\n');
  await writeFile(path.join(tmpEditorDist, 'assets', 'index-test.js'), 'console.log("ok");\n');

  const stalePath = path.join(tmpOut, 'stale-packaging-sentinel.mjs');
  await mkdir(tmpOut, { recursive: true });
  await writeFile(stalePath, '// should be deleted by build-dist\n');

  await execFileAsync(
    process.execPath,
    [path.join(repoRoot, 'scripts', 'build-dist.mjs'), '--out-dir', tmpOut, '--editor-dist', tmpEditorDist],
    { cwd: repoRoot },
  );

  await assert.rejects(() => readFile(stalePath), { code: 'ENOENT' });
  const bragiHead = (await readFile(path.join(tmpOut, 'bragi.mjs'), 'utf8')).slice(0, 40);
  assert.ok(bragiHead.startsWith('#!/usr/bin/env node\n'));
  const copiedHtml = await readFile(path.join(tmpOut, 'dist', 'index.html'), 'utf8');
  assert.match(copiedHtml, /<!doctype html>/);
});

test('release.yml enforces human approval gate, OIDC npm >= 11.15.0 staged publish, tag ref checkout, and safe Homebrew tap updates', async () => {
  const raw = await readFile(path.join(repoRoot, '.github/workflows/release.yml'), 'utf8');
  const wf = YAML.parse(raw);

  // 1. publish-npm must NOT run on tag push; only on release:published or explicit workflow_dispatch publish_npm
  const publishJob = wf.jobs['publish-npm'];
  assert.ok(publishJob, 'publish-npm job exists');
  assert.doesNotMatch(String(publishJob.if), /startsWith\(github\.ref,\s*'refs\/tags\/v'\)/, 'tag push must never auto-publish to npm');
  assert.match(String(publishJob.if), /github\.event_name == 'release'/, 'publish-npm should run on published release');
  assert.match(String(publishJob.if), /inputs\.publish_npm == true/, 'publish-npm should allow explicit workflow_dispatch');

  // 2. OIDC path must install npm >= 11.15.0, use `npm stage publish`, and avoid setup-node writing an empty NODE_AUTH_TOKEN .npmrc
  const setupNodeStep = publishJob.steps.find((s) => typeof s.uses === 'string' && s.uses.startsWith('actions/setup-node@'));
  assert.ok(setupNodeStep, 'publish-npm sets up Node');
  assert.equal(setupNodeStep.with?.['registry-url'], undefined, 'setup-node must not write empty NODE_AUTH_TOKEN into .npmrc');
  const publishScript = publishJob.steps.map((s) => s.run ?? '').join('\n');
  assert.match(publishScript, /npm@\^?11\.15\.0/, 'OIDC path must upgrade npm to >= 11.15.0 for staged publishing');
  assert.match(publishScript, /npm\s+stage\s+publish\s+"\.\/release-assets\//, 'OIDC path must run npm stage publish with leading ./ path');
  assert.match(publishScript, /Staged Packages[\s\S]*2FA[\s\S]*GITHUB_STEP_SUMMARY|GITHUB_STEP_SUMMARY[\s\S]*Staged Packages/, 'OIDC path must remind maintainers in GITHUB_STEP_SUMMARY to approve via Staged Packages (2FA)');
  assert.match(publishScript, /sha256sum/, 'release:published path must verify tarball SHA256 against SHA256SUMS.txt');

  // 3. workflow_dispatch checkout must pin ref to inputs.tag when building a release (non-dry-run)
  for (const jobName of ['verify-version', 'npm-package', 'desktop-macos']) {
    const job = wf.jobs[jobName];
    const checkout = job.steps.find((s) => typeof s.uses === 'string' && s.uses.startsWith('actions/checkout@'));
    assert.ok(checkout?.with?.ref, `${jobName} checkout must set ref for workflow_dispatch tag consistency`);
    assert.match(String(checkout.with.ref), /inputs\.tag/, `${jobName} checkout ref must honor inputs.tag`);
  }
  const verifyScript = wf.jobs['verify-version'].steps.map((s) => s.run ?? '').join('\n');
  assert.match(verifyScript, /refs\/tags\//, 'verify-version must assert checked-out HEAD matches target tag commit');

  // 4. update-homebrew-tap skips prereleases, rejects drafts, guards dry-run, and passes auth via GIT_CONFIG_* env
  const brewJob = wf.jobs['update-homebrew-tap'];
  assert.match(String(brewJob.if), /prerelease != true/, 'update-homebrew-tap must skip prerelease GitHub Releases');
  assert.match(String(brewJob.if), /inputs\.allow_unsigned_dry_run != true/, 'update-homebrew-tap must not run on unsigned dry-run');
  const brewScript = brewJob.steps.map((s) => s.run ?? '').join('\n');
  assert.doesNotMatch(brewScript, /x-access-token:\$\{?HOMEBREW_TAP_TOKEN\}?@github\.com/, 'never embed token in git clone URL');
  assert.doesNotMatch(brewScript, /git\s+-c\s+["']?http\.https:\/\/github\.com\/\.extraheader/, 'never expose git auth header in process argv');
  assert.match(brewScript, /GIT_CONFIG_COUNT=1/, 'authenticate git via GIT_CONFIG_COUNT env var');
  assert.match(brewScript, /GIT_CONFIG_KEY_0=["']?http\.https:\/\/github\.com\/\.extraheader["']?/, 'set GIT_CONFIG_KEY_0 to GitHub extraheader');
  assert.match(brewScript, /GIT_CONFIG_VALUE_0=/, 'set GIT_CONFIG_VALUE_0 for git auth header');
  assert.match(brewScript, /gh release view[\s\S]*--json\s+isDraft,isPrerelease/, 'update-homebrew-tap must inspect isDraft and isPrerelease via gh release view');
  assert.match(brewScript, /IS_DRAFT.*true/, 'update-homebrew-tap must reject draft releases');

  // 5. allow_unsigned_dry_run=true must force signed=false and never create/update Draft GitHub Release
  const secretsStep = wf.jobs['desktop-macos'].steps.find((s) => s.id === 'secrets_check');
  assert.ok(secretsStep?.run, 'desktop-macos secrets_check step exists');
  const allowIdx = secretsStep.run.indexOf('ALLOW_UNSIGNED');
  const signedTrueIdx = secretsStep.run.indexOf('signed=true');
  assert.ok(allowIdx !== -1 && signedTrueIdx !== -1 && allowIdx < signedTrueIdx, 'desktop-macos must force signed=false on allow_unsigned_dry_run before checking secrets');
  const draftReleaseStep = wf.jobs['draft-release'].steps.find((s) => String(s.name).includes('Create or update Draft GitHub Release'));
  assert.ok(draftReleaseStep, 'draft-release creation step exists');
  assert.match(String(draftReleaseStep.if), /inputs\.allow_unsigned_dry_run != true/, 'draft-release must explicitly guard against allow_unsigned_dry_run=true');

  // 6. workflow_dispatch update_homebrew-only skips build/sign/draft jobs
  for (const jobName of ['verify-version', 'npm-package', 'desktop-macos', 'draft-release']) {
    assert.match(String(wf.jobs[jobName].if), /inputs\.update_homebrew/, `${jobName} should gate out update_homebrew-only dispatch`);
  }

  // 7. draft-release verifies basename-only SHA256SUMS.txt and executes `shasum -a 256 -c SHA256SUMS.txt` before uploading
  const draftJob = wf.jobs['draft-release'];
  const checksumStep = draftJob.steps.find((s) => String(s.name).includes('SHA256SUMS.txt'));
  assert.ok(checksumStep?.run, 'draft-release checksum step exists');
  assert.match(checksumStep.run, /verify-release-checksums\.mjs/, 'draft-release must validate SHA256SUMS.txt via verify-release-checksums.mjs');
  assert.match(checksumStep.run, /shasum\s+-a\s+256\s+-c\s+SHA256SUMS\.txt/, 'draft-release must run shasum -a 256 -c SHA256SUMS.txt against staging dir');
  const checksumIdx = draftJob.steps.indexOf(checksumStep);
  const uploadIdx = draftJob.steps.indexOf(draftReleaseStep);
  assert.ok(checksumIdx >= 0 && uploadIdx > checksumIdx, 'checksum verification must run before uploading release assets');

  // 8. Every needs.verify-version.outputs.<key> referenced in release.yml is declared on verify-version,
  //    and every job invoking verify-release-checksums.mjs checks out the repository first.
  const declaredOutputs = new Set(Object.keys(wf.jobs['verify-version'].outputs ?? {}));
  for (const [, outputKey] of raw.matchAll(/needs\.verify-version\.outputs\.([A-Za-z0-9_]+)/g)) {
    assert.ok(declaredOutputs.has(outputKey), `verify-version must declare output "${outputKey}"`);
  }
  for (const [jobName, job] of Object.entries(wf.jobs)) {
    const steps = job.steps ?? [];
    const verifyStepIdx = steps.findIndex((s) => typeof s.run === 'string' && s.run.includes('verify-release-checksums.mjs'));
    if (verifyStepIdx === -1) continue;
    const checkoutIdx = steps.findIndex((s) => typeof s.uses === 'string' && s.uses.startsWith('actions/checkout@'));
    assert.ok(checkoutIdx !== -1 && checkoutIdx < verifyStepIdx, `${jobName} must checkout repo before running verify-release-checksums.mjs`);
  }

  // 9. Every `npm publish` / `npm stage publish` call passes a leading `./` local tarball path so npm 11
  //    does not parse `release-assets/<pkg>.tgz` as a GitHub `owner/repo` shorthand.
  const publishMatches = [...publishScript.matchAll(/npm\s+(?:stage\s+)?publish\s+("[^"]+"|'[^']+'|\S+)/g)];
  assert.equal(publishMatches.length, 2, 'expected exactly 2 publish calls (NPM_TOKEN npm publish and OIDC npm stage publish)');
  for (const [full, target] of publishMatches) {
    assert.match(target, /^"\.\/release-assets\//, `npm publish/stage publish must use leading ./ path, got: ${full}`);
    assert.doesNotMatch(target, /^"release-assets\//, `bare release-assets/ breaks npm 11 shorthand parsing: ${full}`);
  }
  const directPublishCalls = [...publishScript.matchAll(/(?<!stage\s)npm\s+publish\s+("[^"]+"|'[^']+'|\S+)/g)];
  assert.equal(directPublishCalls.length, 1, 'expected exactly 1 direct npm publish call (NPM_TOKEN path)');
  const stagePublishCalls = [...publishScript.matchAll(/npm\s+stage\s+publish\s+("[^"]+"|'[^']+'|\S+)/g)];
  assert.equal(stagePublishCalls.length, 1, 'expected exactly 1 npm stage publish call (OIDC path)');
  assert.doesNotMatch(raw, /npm\s+(?:stage\s+)?publish\s+["']?release-assets\//, 'workflow must never pass bare release-assets/ to npm publish or npm stage publish');

  // 10. workflow_dispatch publish_npm_from_release skips build/sign/draft jobs and fails closed on missing tag or draft release.
  const fromReleaseInput = wf.on?.workflow_dispatch?.inputs?.publish_npm_from_release;
  assert.equal(fromReleaseInput?.type, 'boolean', 'publish_npm_from_release must be a boolean workflow_dispatch input');
  assert.equal(fromReleaseInput?.default, false, 'publish_npm_from_release must default to false');
  for (const jobName of ['verify-version', 'npm-package', 'desktop-macos', 'draft-release']) {
    assert.match(String(wf.jobs[jobName].if), /inputs\.publish_npm_from_release/, `${jobName} should gate out publish_npm_from_release dispatch`);
  }
  assert.match(String(publishJob.if), /inputs\.publish_npm_from_release == true/, 'publish-npm should run on publish_npm_from_release=true');
  assert.match(String(publishJob.if), /inputs\.allow_unsigned_dry_run != true/, 'publish-npm must guard against allow_unsigned_dry_run=true');
  const publishCheckout = publishJob.steps.find((s) => typeof s.uses === 'string' && s.uses.startsWith('actions/checkout@'));
  assert.match(String(publishCheckout?.with?.ref), /inputs\.publish_npm_from_release/, 'publish-npm checkout ref must honor publish_npm_from_release');
  assert.match(String(publishCheckout?.with?.ref), /inputs\.tag/, 'publish-npm checkout ref must honor inputs.tag');
  const downloadArtifactStep = publishJob.steps.find((s) => String(s.name).includes('Download verified npm tarball artifact'));
  assert.match(String(downloadArtifactStep?.if), /inputs\.publish_npm_from_release != true/, 'artifact download must be skipped on publish_npm_from_release');
  const releaseAssetStep = publishJob.steps.find((s) => s.id === 'release_asset');
  assert.ok(releaseAssetStep, 'release_asset step exists');
  assert.match(String(releaseAssetStep.if), /inputs\.publish_npm_from_release == true/, 'release_asset step must run on publish_npm_from_release');
  assert.match(releaseAssetStep.run, /INPUT_TAG/, 'release_asset step must read inputs.tag and fail closed when empty');
  assert.match(releaseAssetStep.run, /gh release view[\s\S]*--json\s+isDraft/, 'release_asset step must reject draft releases');
  assert.match(releaseAssetStep.run, /smoke-pack\.mjs/, 'release_asset step must run smoke-pack.mjs');
  const publishStep = publishJob.steps.find((s) => String(s.name).includes('tarball to npmjs.org'));
  assert.match(publishStep.run, /\$EVENT_NAME" = "release" \] \|\| \[ "\$PUBLISH_FROM_RELEASE" = "true"/, 'publish step must read release_asset outputs for both release and publish_npm_from_release');
  const oidcBlock = publishStep.run.slice(publishStep.run.indexOf('NPM_OIDC_ENABLED'));
  assert.match(oidcBlock, /npm\s+install\s+-g\s+'npm@\^11\.15\.0'/, 'OIDC branch must install npm@^11.15.0');
  assert.match(oidcBlock, /npm\s+stage\s+publish\s+"\.\/release-assets\/\$\{TARBALL_NAME\}"/, 'OIDC branch must run npm stage publish with ./release-assets/');
  assert.doesNotMatch(oidcBlock, /(?<!stage\s)npm\s+publish\s+/, 'OIDC branch must not call direct npm publish');
  assert.match(oidcBlock, /Staged Packages.*2FA.*GITHUB_STEP_SUMMARY|2FA.*GITHUB_STEP_SUMMARY/, 'OIDC branch must note Staged Packages (2FA) approval in GITHUB_STEP_SUMMARY');
});

test('SHA256SUMS.txt integrity guard rejects dist/-prefixed paths and mismatches, accepts basename-only entries', async (t) => {
  const { validateChecksumsFormat, verifyChecksumsDir } = await import('../scripts/verify-release-checksums.mjs');
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'bragi-sha-guard-'));
  t.after(() => rm(tmp, { recursive: true, force: true }));

  const tgzName = 'bragi-cms-0.1.0.tgz';
  const dmgName = 'Bragi-0.1.0-arm64.dmg';
  await writeFile(path.join(tmp, tgzName), 'synthetic tarball payload\n');
  await writeFile(path.join(tmp, dmgName), 'synthetic dmg payload\n');

  const { createHash } = await import('node:crypto');
  const tgzHash = createHash('sha256').update('synthetic tarball payload\n').digest('hex');
  const dmgHash = createHash('sha256').update('synthetic dmg payload\n').digest('hex');

  // 1. dist/-prefixed SHA256SUMS.txt MUST be rejected everywhere.
  const prefixed = `${dmgHash}  dist/${dmgName}\n${tgzHash}  ${tgzName}\n`;
  assert.throws(() => validateChecksumsFormat(prefixed), /basename|path separator|\//i);
  assert.throws(() => parseChecksumsFile(prefixed), /basename|path separator|\//i);
  await writeFile(path.join(tmp, 'SHA256SUMS.txt'), prefixed);
  await assert.rejects(() => verifyChecksumsDir({ dir: tmp, expectedFiles: [tgzName, dmgName] }), /basename|path separator|\//i);

  // 2. Digest mismatch MUST be rejected.
  const wrongHash = `${'0'.repeat(64)}  ${dmgName}\n${tgzHash}  ${tgzName}\n`;
  await writeFile(path.join(tmp, 'SHA256SUMS.txt'), wrongHash);
  await assert.rejects(() => verifyChecksumsDir({ dir: tmp, expectedFiles: [tgzName, dmgName] }), /mismatch/i);

  // 3. Valid basename-only SHA256SUMS.txt passes both verifyChecksumsDir and real `shasum -a 256 -c`.
  const valid = `${dmgHash}  ${dmgName}\n${tgzHash}  ${tgzName}\n`;
  await writeFile(path.join(tmp, 'SHA256SUMS.txt'), valid);
  const res = await verifyChecksumsDir({ dir: tmp, expectedFiles: [tgzName, dmgName] });
  assert.equal(res.ok, true);
  assert.equal(res.entries.length, 2);
  if (process.platform === 'darwin' || process.platform === 'linux') {
    await execFileAsync('shasum', ['-a', '256', '-c', 'SHA256SUMS.txt'], { cwd: tmp });
  }
});
