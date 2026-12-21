// The two macOS builds. Without BRAGI_MAC_SIGN it is the ad hoc build written in package.json. BRAGI_MAC_SIGN=1 makes the
// build for distribution: Developer ID, hardened runtime, secure timestamp, and a failure if any of those is not there.
// electron-builder alone is not enough for that: without a Developer ID certificate it can sign with another one (an
// "Apple Development" certificate) or skip signing in a pull request build, and still succeed.
import { readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { must, run as runProgram } from './run.mjs';
import { checkSignature } from './signature.mjs';

export const SIGNED_IDENTITY_MISSING = 'No "Developer ID Application" certificate to sign with. Add one to the keychain (CSC_NAME picks among several; CSC_KEYCHAIN names another keychain) or set CSC_LINK and CSC_KEY_PASSWORD.';
const ENTITLEMENTS = 'build/entitlements.mac.plist';

const keychainIdentities = async keychain => (await must(runProgram, 'security', ['find-identity', '-v', '-p', 'codesigning', ...(keychain ? [keychain] : [])])).stdout;

async function requireCertificate(env, platform, listIdentities) {
  if (platform !== 'darwin') throw new Error('BRAGI_MAC_SIGN=1 works only on macOS.');
  const name = env.CSC_NAME?.trim() ?? '';
  if (name === '-') throw new Error('CSC_NAME="-" asks for an ad hoc signature, which BRAGI_MAC_SIGN=1 never makes.');
  // A certificate file is imported by electron-builder itself; the check after signing still applies to it.
  if (env.CSC_LINK) return;
  const usable = (await listIdentities(env.CSC_KEYCHAIN)).split('\n').some(line => line.includes('"Developer ID Application: ') && line.includes(name));
  if (!usable) throw new Error(SIGNED_IDENTITY_MISSING);
}

// Runs for every artifact electron-builder finishes. electron-builder's own dmg signing does not ask for a timestamp, so
// the dmg is signed here, with the identity that signed the app. A dmg that fails any check is deleted.
export const artifactHook = ({ run = runProgram, remove = file => rm(file, { force: true }) } = {}) => async ({ file, packager }) => {
  if (!file.endsWith('.dmg')) return;
  try {
    const app = path.join(path.dirname(file), 'mac-arm64', `${packager.appInfo.productFilename}.app`);
    const identity = await checkSignature(run, app, { runtime: true });
    const keychain = (await packager.codeSigningInfo.value)?.keychainFile;
    await must(run, 'codesign', ['--force', '--timestamp', '--sign', identity, ...(keychain ? ['--keychain', keychain] : []), file]);
    await checkSignature(run, file, { runtime: false });
  } catch (error) {
    await remove(file);
    throw error;
  }
};

async function readDesktopPackageVersion() {
  const pkg = JSON.parse(await readFile(new URL('package.json', import.meta.url), 'utf8'));
  const version = typeof pkg?.version === 'string' ? pkg.version.trim() : '';
  if (!version) throw new Error('apps/desktop/package.json is missing a valid "version" field.');
  return version;
}

export async function buildConfig(base, { env = process.env, platform = process.platform, listIdentities = keychainIdentities, packageVersion } = {}) {
  const resolvedVersion = (packageVersion ?? (await readDesktopPackageVersion())).trim();
  if (!resolvedVersion || !/^[0-9A-Za-z.-]+$/.test(resolvedVersion)) {
    throw new Error(`apps/desktop/package.json version must contain only letters, digits, dots, and hyphens, not "${resolvedVersion}".`);
  }
  const dmgVersion = env.BRAGI_DMG_VERSION?.trim() ?? '';
  if (dmgVersion && dmgVersion !== resolvedVersion) {
    throw new Error(
      `BRAGI_DMG_VERSION ("${dmgVersion}") does not match apps/desktop/package.json version ("${resolvedVersion}"). ` +
      'Overriding the DMG filename independently of package.json is disabled; update package.json versions instead.',
    );
  }
  const withArtifact = {
    ...base,
    dmg: { ...base.dmg, artifactName: `${base.productName ?? 'Bragi'}-${resolvedVersion}-\${arch}.\${ext}` },
  };
  const mode = env.BRAGI_MAC_SIGN ?? '';
  if (mode === '' || mode === '0') return withArtifact;
  if (mode !== '1') throw new Error(`BRAGI_MAC_SIGN must be 1 (signed) or unset (ad hoc), not "${mode}".`);
  await requireCertificate(env, platform, listIdentities);
  const { identity: _adHoc, ...mac } = withArtifact.mac;
  return {
    ...withArtifact,
    forceCodeSigning: true,
    // The block map would describe the dmg as it was before the hook signs it, and there is no auto-update to use it.
    dmg: { ...withArtifact.dmg, sign: false, writeUpdateInfo: false },
    artifactBuildCompleted: artifactHook(),
    mac: {
      ...mac,
      type: 'distribution',
      hardenedRuntime: true,
      gatekeeperAssess: false,
      entitlements: ENTITLEMENTS,
      entitlementsInherit: ENTITLEMENTS,
      timestamp: 'http://timestamp.apple.com/ts01',
      // notarize.mjs submits the finished dmg; electron-builder would otherwise submit the app on its own when APPLE_* is set.
      notarize: false,
    },
  };
}
