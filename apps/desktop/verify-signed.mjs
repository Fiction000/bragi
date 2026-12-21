// Checks a finished dmg the way a downloader's Mac would, and changes nothing in it: both signatures, the stapled ticket,
// 3-point version consistency (Info.plist, package.json, DMG filename), Gatekeeper's verdict on the app, and get_context
// over MCP from the app as mounted.
//
//   node verify-signed.mjs <dmg>
import { mkdtemp, readFile, realpath, rmdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { must, run as runProgram } from './run.mjs';
import { checkSignature } from './signature.mjs';

const SMOKE = fileURLToPath(new URL('smoke-mcp.mjs', import.meta.url));

export const DMG_NAME_RE = /^Bragi-(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)-(arm64|x64|universal)\.dmg$/;

export function extractDmgVersion(dmgPath) {
  if (typeof dmgPath !== 'string' || !dmgPath.trim()) return null;
  const match = DMG_NAME_RE.exec(path.basename(dmgPath.trim()));
  return match ? match[1] : null;
}

function normalizeVersion(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

export function verifyVersionConsistency({ dmgPath, infoPlistVersion, packageVersion }) {
  const plistVer = normalizeVersion(infoPlistVersion);
  const pkgVer = normalizeVersion(packageVersion);
  const dmgVer = extractDmgVersion(dmgPath);
  const dmgBase = typeof dmgPath === 'string' ? path.basename(dmgPath) : String(dmgPath ?? '');
  const fmt = v => (v === null ? '<missing/invalid>' : `"${v}"`);
  const detail =
    `Info.plist CFBundleShortVersionString=${fmt(plistVer)}, ` +
    `apps/desktop/package.json version=${fmt(pkgVer)}, ` +
    `DMG filename version=${fmt(dmgVer)} (${dmgBase})`;

  if (!plistVer || !pkgVer || !dmgVer) {
    throw new Error(`Unable to verify 3-point DMG version consistency: ${detail}.`);
  }
  if (plistVer !== pkgVer || pkgVer !== dmgVer) {
    throw new Error(`3-point DMG version mismatch: ${detail}.`);
  }
  return {
    ok: true,
    version: pkgVer,
    infoPlistVersion: plistVer,
    packageVersion: pkgVer,
    dmgVersion: dmgVer,
  };
}

async function readDesktopPackageVersion() {
  const pkg = JSON.parse(await readFile(new URL('package.json', import.meta.url), 'utf8'));
  return normalizeVersion(pkg?.version);
}

export async function verifySigned(dmg, { run = runProgram, mountPoint, packageVersion } = {}) {
  const expectedPackageVersion = packageVersion ?? (await readDesktopPackageVersion());
  await checkSignature(run, dmg, { runtime: false });
  await must(run, 'xcrun', ['stapler', 'validate', dmg]);
  await must(run, 'hdiutil', ['attach', dmg, '-readonly', '-nobrowse', '-noautoopen', '-mountpoint', mountPoint]);
  try {
    const app = path.join(mountPoint, 'Bragi.app');
    await checkSignature(run, app, { runtime: true });
    const plistPath = path.join(app, 'Contents', 'Info.plist');
    const plistVersion = (await must(run, 'plutil', ['-extract', 'CFBundleShortVersionString', 'raw', '-o', '-', plistPath])).stdout.trim();
    verifyVersionConsistency({
      dmgPath: dmg,
      infoPlistVersion: plistVersion,
      packageVersion: expectedPackageVersion,
    });
    const assessed = await must(run, 'spctl', ['--assess', '--type', 'execute', '-vv', app]);
    if (!/^source=Notarized Developer ID$/m.test(assessed.stderr)) throw new Error(`Gatekeeper does not see a notarized app:\n${assessed.stderr}`);
    await must(run, process.execPath, [SMOKE, '--app', path.join(app, 'Contents', 'MacOS', 'Bragi')]);
  } finally {
    const detached = await run('hdiutil', ['detach', mountPoint]);
    if (detached.code !== 0) await must(run, 'hdiutil', ['detach', mountPoint, '-force']);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const dmg = process.argv[2];
  if (!dmg) throw new Error('usage: node verify-signed.mjs <dmg>');
  // The server resolves symlinks in its own path, so the mount point must be given resolved (/var is a link on macOS).
  const mountPoint = await realpath(await mkdtemp(path.join(os.tmpdir(), 'bragi-verify-')));
  try {
    await verifySigned(path.resolve(dmg), { mountPoint });
    console.log('OK: Developer ID signed, hardened, timestamped, notarized, 3-point version matched, and the mounted app answers get_context.');
  } finally { await rmdir(mountPoint).catch(() => {}); }
}
