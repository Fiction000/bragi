import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { access, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { artifactHook, buildConfig, SIGNED_IDENTITY_MISSING } from '../build-config.mjs';
import { notarize, notaryAuth } from '../notarize.mjs';
import { signatureProblems } from '../signature.mjs';
import { extractDmgVersion, verifySigned, verifyVersionConsistency } from '../verify-signed.mjs';

const root = new URL('../', import.meta.url);
const pkg = JSON.parse(await readFile(new URL('package.json', root), 'utf8'));
const DEVELOPER_ID = '  1) AAAA "Developer ID Application: Example Author (TEAM000000)"\n     1 valid identities found\n';
const DEVELOPMENT_ONLY = '  1) BBBB "Apple Development: Example Author (TEAM000000)"\n     1 valid identities found\n';
const signed = (env = {}, over = {}) => buildConfig(pkg.build, { env: { BRAGI_MAC_SIGN: '1', ...env }, platform: 'darwin', listIdentities: async () => DEVELOPER_ID, ...over });

test('without BRAGI_MAC_SIGN the build is the ad hoc one from package.json, on every platform', async () => {
  for (const platform of ['darwin', 'linux', 'win32']) {
    for (const env of [{}, { BRAGI_MAC_SIGN: '' }, { BRAGI_MAC_SIGN: '0' }]) {
      const config = await buildConfig(pkg.build, { env, platform, listIdentities: () => assert.fail('the keychain is not read') });
      assert.deepEqual(config, {
        ...pkg.build,
        dmg: { ...pkg.build.dmg, artifactName: `Bragi-${pkg.version}-\${arch}.\${ext}` },
      });
      assert.equal(config.mac.identity, '-');
      assert.equal(config.mac.hardenedRuntime, false);
    }
  }
});

test('a BRAGI_MAC_SIGN value other than 1 is refused instead of building ad hoc', async () => {
  await assert.rejects(signed({ BRAGI_MAC_SIGN: 'true' }), /BRAGI_MAC_SIGN must be 1/);
});

test('dmg.artifactName always uses package.json version and rejects any mismatching BRAGI_DMG_VERSION', async () => {
  const expectedName = `Bragi-${pkg.version}-\${arch}.\${ext}`;

  const defaultAdHoc = await buildConfig(pkg.build, { env: {}, platform: 'darwin', listIdentities: () => assert.fail('the keychain is not read') });
  assert.equal(defaultAdHoc.dmg.artifactName, expectedName);

  const matchingAdHoc = await buildConfig(pkg.build, { env: { BRAGI_DMG_VERSION: pkg.version }, platform: 'darwin', listIdentities: () => assert.fail('the keychain is not read') });
  assert.equal(matchingAdHoc.dmg.artifactName, expectedName);

  const matchingSigned = await signed({ BRAGI_DMG_VERSION: pkg.version });
  assert.equal(matchingSigned.dmg.artifactName, expectedName);
  assert.equal(matchingSigned.dmg.sign, false);

  for (const bad of ['0.1.0-beta.7', 'v0.1.0-beta.7', `v${pkg.version}`, '0.2.0', '9.9.9', '../bad']) {
    await assert.rejects(
      buildConfig(pkg.build, { env: { BRAGI_DMG_VERSION: bad }, platform: 'darwin', listIdentities: () => assert.fail('the keychain is not read') }),
      /BRAGI_DMG_VERSION/,
      `expected mismatching BRAGI_DMG_VERSION="${bad}" to be rejected`,
    );
    await assert.rejects(
      signed({ BRAGI_DMG_VERSION: bad }),
      /BRAGI_DMG_VERSION/,
      `expected mismatching signed BRAGI_DMG_VERSION="${bad}" to be rejected`,
    );
  }
});

test('the signed build hardens the runtime, uses the entitlements and leaves the identity to the certificate', async () => {
  const config = await signed();
  assert.equal(config.forceCodeSigning, true);
  assert.equal('identity' in config.mac, false);
  assert.equal(config.mac.type, 'distribution');
  assert.equal(config.mac.hardenedRuntime, true);
  assert.equal(config.mac.gatekeeperAssess, false);
  assert.equal(config.mac.entitlements, 'build/entitlements.mac.plist');
  assert.equal(config.mac.entitlementsInherit, 'build/entitlements.mac.plist');
  assert.equal(config.mac.timestamp, 'http://timestamp.apple.com/ts01');
  assert.equal(config.mac.notarize, false);
  assert.equal(typeof config.artifactBuildCompleted, 'function');
  assert.deepEqual(config.files, pkg.build.files);
  assert.equal(pkg.build.mac.identity, '-', 'package.json is not changed by building the config');
  await access(new URL(config.mac.entitlements, root));
});

test('the signed build stops before building when no Developer ID Application certificate can be used', async () => {
  for (const identities of ['     0 valid identities found\n', DEVELOPMENT_ONLY]) {
    await assert.rejects(signed({}, { listIdentities: async () => identities }), { message: SIGNED_IDENTITY_MISSING });
  }
  await assert.rejects(signed({ CSC_NAME: 'Somebody Else' }), { message: SIGNED_IDENTITY_MISSING });
  await signed({ CSC_NAME: 'Example Author' });
  await assert.rejects(signed({ CSC_NAME: '-' }), /ad hoc/);
  await assert.rejects(signed({ CSC_NAME: ' - ', CSC_LINK: 'cert.p12' }), /ad hoc/);
  await assert.rejects(signed({}, { platform: 'linux' }), /only on macOS/);
});

test('CSC_LINK leaves the certificate to electron-builder, and CSC_KEYCHAIN is the keychain searched', async () => {
  await signed({ CSC_LINK: 'cert.p12' }, { listIdentities: () => assert.fail('the keychain is not read') });
  let asked;
  await signed({ CSC_KEYCHAIN: '/k/build.keychain' }, { listIdentities: async keychain => { asked = keychain; return DEVELOPER_ID; } });
  assert.equal(asked, '/k/build.keychain');
});

const display = ({ authority = 'Developer ID Application: Example Author (TEAM000000)', flags = '0x10000(runtime)', stamp = 'Timestamp=Dec 6, 2026 at 10:00:00' } = {}) => [
  'Executable=/Volumes/Bragi/Bragi.app/Contents/MacOS/Bragi', 'Identifier=dev.bragi.desktop',
  `CodeDirectory v=20500 size=434 flags=${flags} hashes=3+7 location=embedded`,
  ...(authority ? [`Authority=${authority}`, 'Authority=Developer ID Certification Authority', 'Authority=Apple Root CA'] : ['Signature=adhoc']),
  stamp, 'TeamIdentifier=TEAM000000',
].join('\n');

test('a Developer ID signature with hardened runtime and a secure timestamp is accepted', () => {
  assert.deepEqual(signatureProblems(display(), { runtime: true }), []);
  assert.deepEqual(signatureProblems(display({ flags: '0x0(none)' }), { runtime: false }), []);
});

test('ad hoc, development, unhardened and untimestamped signatures are each rejected', () => {
  const adHoc = display({ authority: null, flags: '0x10002(adhoc,runtime)', stamp: 'Signed Time=Dec 6, 2026' });
  assert.match(signatureProblems(adHoc, { runtime: true }).join('; '), /ad hoc/);
  assert.match(signatureProblems(display({ flags: '0x10002(adhoc,runtime)' }), { runtime: true }).join('; '), /ad hoc/);
  assert.deepEqual(signatureProblems(display({ authority: 'Apple Development: Example Author (TEAM000000)' }), { runtime: true }), ['not signed with a Developer ID Application certificate']);
  assert.deepEqual(signatureProblems(display({ flags: '0x0(none)' }), { runtime: true }), ['hardened runtime is off']);
  assert.deepEqual(signatureProblems(display({ stamp: 'Signed Time=Dec 6, 2026' }), { runtime: true }), ['no secure timestamp']);
  assert.notDeepEqual(signatureProblems('Bragi.app: code object is not signed at all', { runtime: false }), []);
});

// Records every command; `answer` may override the result of any of them.
function fakeRun(answer = () => undefined) {
  const calls = [];
  const run = async (command, args) => {
    const call = [command, ...args];
    calls.push(call);
    const defaultStdout = command === 'plutil' && args[0] === '-extract' ? `${pkg.version}\n` : '';
    const defaultStderr = command === 'codesign' && args[0] === '-dvv' ? display() : command === 'spctl' ? 'accepted\nsource=Notarized Developer ID' : '';
    return { code: 0, stdout: defaultStdout, stderr: defaultStderr, ...answer(call) };
  };
  return { calls, run };
}

test('the artifact hook signs the dmg with the identity of the verified app and a timestamp', async () => {
  const { calls, run } = fakeRun();
  const removed = [];
  const hook = artifactHook({ run, remove: async file => removed.push(file) });
  await hook({ file: path.join('out', 'Bragi.dmg'), packager: { appInfo: { productFilename: 'Bragi' }, codeSigningInfo: { value: Promise.resolve({ keychainFile: 'k.keychain' }) } } });
  const app = path.join('out', 'mac-arm64', 'Bragi.app');
  assert.deepEqual(calls[0], ['codesign', '--verify', '--deep', '--strict', '--verbose=2', app]);
  assert.deepEqual(calls[2], ['codesign', '--force', '--timestamp', '--sign', 'Developer ID Application: Example Author (TEAM000000)', '--keychain', 'k.keychain', path.join('out', 'Bragi.dmg')]);
  assert.deepEqual(removed, []);
});

test('the artifact hook deletes the dmg and fails when the app or the dmg is not properly signed', async () => {
  for (const bad of [
    call => call[1] === '-dvv' && call[2].endsWith('.app') ? { stderr: display({ authority: null, flags: '0x2(adhoc)' }) } : undefined,
    call => call[1] === '-dvv' && call[2].endsWith('.dmg') ? { stderr: display({ stamp: '' }) } : undefined,
    call => call[1] === '--verify' ? { code: 1, stderr: 'invalid signature' } : undefined,
  ]) {
    const removed = [];
    const hook = artifactHook({ run: fakeRun(bad).run, remove: async file => removed.push(file) });
    await assert.rejects(hook({ file: 'Bragi.dmg', packager: { appInfo: { productFilename: 'Bragi' }, codeSigningInfo: { value: Promise.resolve(null) } } }));
    assert.deepEqual(removed, ['Bragi.dmg']);
  }
});

const API_KEY = { APPLE_API_KEY_PATH: '/keys/AuthKey.p8', APPLE_API_KEY_ID: 'KEYID00000', APPLE_API_ISSUER: 'issuer-id' };

test('notary credentials come from a keychain profile first, else from a complete API key', () => {
  assert.deepEqual(notaryAuth({ BRAGI_NOTARY_PROFILE: 'bragi', ...API_KEY }), ['--keychain-profile', 'bragi']);
  assert.deepEqual(notaryAuth(API_KEY), ['--key', '/keys/AuthKey.p8', '--key-id', 'KEYID00000', '--issuer', 'issuer-id']);
  assert.throws(() => notaryAuth({}), /BRAGI_NOTARY_PROFILE/);
  for (const missing of Object.keys(API_KEY)) assert.throws(() => notaryAuth({ ...API_KEY, [missing]: '' }), new RegExp(`missing: ${missing}$`));
});

const accepted = JSON.stringify({ id: '0a1b2c3d-0000-4000-8000-000000000000', status: 'Accepted' });
const submitting = result => fakeRun(call => call[2] === 'submit' ? result : undefined);

test('an accepted dmg is submitted, stapled and validated, in that order', async () => {
  const { calls, run } = submitting({ stdout: accepted });
  await notarize('Bragi.dmg', { env: { BRAGI_NOTARY_PROFILE: 'bragi' }, run });
  assert.deepEqual(calls, [
    ['xcrun', 'notarytool', 'submit', 'Bragi.dmg', '--wait', '--output-format', 'json', '--keychain-profile', 'bragi'],
    ['xcrun', 'stapler', 'staple', 'Bragi.dmg'],
    ['xcrun', 'stapler', 'validate', 'Bragi.dmg'],
  ]);
});

test('anything but Accepted fails before stapling and points at the log without printing credentials', async () => {
  const id = '0a1b2c3d-0000-4000-8000-000000000000';
  for (const result of [
    { stdout: JSON.stringify({ id, status: 'Invalid' }) },
    { stdout: JSON.stringify({ id, status: 'In Progress' }) },
    { stdout: JSON.stringify({ id }) },
    { stdout: 'not json' },
    { stdout: '' },
    { code: 1, stdout: accepted },
  ]) {
    const { calls, run } = submitting(result);
    const error = await notarize('Bragi.dmg', { env: API_KEY, run }).then(() => assert.fail(`passed: ${JSON.stringify(result)}`), e => e);
    assert.equal(calls.length, 1, JSON.stringify(result));
    if (result.stdout.includes(id)) assert.match(error.message, new RegExp(`xcrun notarytool log ${id}`));
    for (const value of Object.values(API_KEY)) assert.ok(!error.message.includes(value), error.message);
  }
});

test('no credentials means nothing is run, and a failed staple or validate fails', async () => {
  const none = fakeRun();
  await assert.rejects(notarize('Bragi.dmg', { env: {}, run: none.run }));
  assert.equal(none.calls.length, 0);
  for (const step of ['staple', 'validate']) {
    const { run } = fakeRun(call => call[2] === 'submit' ? { stdout: accepted } : call[2] === step ? { code: 65, stderr: 'no ticket' } : undefined);
    await assert.rejects(notarize('Bragi.dmg', { env: API_KEY, run }), new RegExp(`stapler ${step}`));
  }
});

test('extractDmgVersion and verifyVersionConsistency enforce 3-point version match (Info.plist, package.json, DMG name)', () => {
  assert.equal(extractDmgVersion('/tmp/dist/Bragi-0.2.1-arm64.dmg'), '0.2.1');
  assert.equal(extractDmgVersion('Bragi-0.3.0-beta.1-universal.dmg'), '0.3.0-beta.1');
  assert.equal(extractDmgVersion('Bragi.dmg'), null);
  assert.equal(extractDmgVersion('Bragi-0.1.0-beta.dmg'), null);
  assert.equal(extractDmgVersion('Other-0.2.1-arm64.dmg'), null);

  const ok = verifyVersionConsistency({
    dmgPath: '/tmp/dist/Bragi-0.2.1-arm64.dmg',
    infoPlistVersion: '0.2.1',
    packageVersion: '0.2.1',
  });
  assert.deepEqual(ok, {
    ok: true,
    version: '0.2.1',
    infoPlistVersion: '0.2.1',
    packageVersion: '0.2.1',
    dmgVersion: '0.2.1',
  });

  // DMG filename alone drifted to 0.1.0-beta.7
  assert.throws(
    () => verifyVersionConsistency({ dmgPath: 'Bragi-0.1.0-beta.7-arm64.dmg', infoPlistVersion: '0.2.1', packageVersion: '0.2.1' }),
    /0\.1\.0-beta\.7[\s\S]*0\.2\.1|0\.2\.1[\s\S]*0\.1\.0-beta\.7/,
  );

  // Info.plist alone drifted to 0.2.0
  assert.throws(
    () => verifyVersionConsistency({ dmgPath: 'Bragi-0.2.1-arm64.dmg', infoPlistVersion: '0.2.0', packageVersion: '0.2.1' }),
    /0\.2\.0[\s\S]*0\.2\.1|0\.2\.1[\s\S]*0\.2\.0/,
  );

  // package.json mismatch
  assert.throws(
    () => verifyVersionConsistency({ dmgPath: 'Bragi-0.2.1-arm64.dmg', infoPlistVersion: '0.2.1', packageVersion: '0.2.2' }),
    /0\.2\.2[\s\S]*0\.2\.1|0\.2\.1[\s\S]*0\.2\.2/,
  );

  // Invalid DMG filename
  assert.throws(
    () => verifyVersionConsistency({ dmgPath: 'Bragi.dmg', infoPlistVersion: '0.2.1', packageVersion: '0.2.1' }),
    /DMG filename/i,
  );
});

test('the checker mounts read-only, verifies 3-point version match, assesses the app, asks it for get_context and detaches', async () => {
  const dmgName = `Bragi-${pkg.version}-arm64.dmg`;
  const { calls, run } = fakeRun();
  await verifySigned(dmgName, { run, mountPoint: '/mnt/x' });
  const names = calls.map(c => c.slice(0, 3).join(' '));
  const attach = calls.find(c => c[1] === 'attach');
  for (const flag of ['-readonly', '-nobrowse', '/mnt/x']) assert.ok(attach.includes(flag), flag);
  assert.deepEqual(calls.at(-1), ['hdiutil', 'detach', '/mnt/x']);
  assert.ok(names.includes('xcrun stapler validate'));
  assert.ok(names.includes('spctl --assess --type'));
  const app = path.join('/mnt/x', 'Bragi.app');
  assert.ok(calls.some(c => c[0] === 'codesign' && c.includes('--deep') && c.at(-1) === app));
  assert.ok(calls.some(c => c[0] === 'plutil' && c.includes('CFBundleShortVersionString') && c.at(-1) === path.join(app, 'Contents', 'Info.plist')));
  const smoke = calls.find(c => c[0] === process.execPath);
  assert.deepEqual(smoke.slice(1), [fileURLToPath(new URL('smoke-mcp.mjs', root)), '--app', path.join(app, 'Contents', 'MacOS', 'Bragi')]);
});

test('every failing check fails the checker, and a mounted dmg is still detached', async () => {
  const dmgName = `Bragi-${pkg.version}-arm64.dmg`;
  for (const [dmg, bad] of [
    [dmgName, c => c[1] === '--verify' && c.at(-1).endsWith('.dmg') ? { code: 1 } : undefined],
    [dmgName, c => c[1] === '-dvv' && c[2].endsWith('.dmg') ? { stderr: display({ authority: null, flags: '0x2(adhoc)' }) } : undefined],
    [dmgName, c => c[2] === 'validate' ? { code: 65 } : undefined],
    [dmgName, c => c[1] === '--verify' && c.at(-1).endsWith('.app') ? { code: 1 } : undefined],
    [dmgName, c => c[1] === '-dvv' && c[2].endsWith('.app') ? { stderr: display({ flags: '0x0(none)' }) } : undefined],
    [dmgName, c => c[0] === 'plutil' ? { stdout: '0.2.0\n' } : undefined],
    [dmgName, c => c[0] === 'plutil' ? { code: 1, stderr: 'missing key' } : undefined],
    ['Bragi-0.1.0-beta.7-arm64.dmg', () => undefined],
    ['Bragi.dmg', () => undefined],
    [dmgName, c => c[0] === 'spctl' ? { code: 3 } : undefined],
    [dmgName, c => c[0] === 'spctl' ? { stderr: 'accepted\nsource=Developer ID' } : undefined],
    [dmgName, c => c[0] === process.execPath ? { code: 1 } : undefined],
  ]) {
    const { calls, run } = fakeRun(bad);
    await assert.rejects(verifySigned(dmg, { run, mountPoint: '/mnt/x' }), `${dmg}: ${String(bad)}`);
    if (calls.some(c => c[1] === 'attach')) assert.deepEqual(calls.at(-1), ['hdiutil', 'detach', '/mnt/x'], `${dmg}: ${String(bad)}`);
  }
});

test('the entitlements grant JIT and nothing else', async () => {
  const file = new URL('build/entitlements.mac.plist', root);
  const xml = (await readFile(file, 'utf8')).replace(/<!--[\s\S]*?-->/g, '');
  assert.match(xml, /^<\?xml version="1\.0" encoding="UTF-8"\?>\s*<!DOCTYPE plist [^>]+>\s*<plist version="1\.0">\s*<dict>[\s\S]*<\/dict>\s*<\/plist>\s*$/);
  const body = /<dict>([\s\S]*)<\/dict>/.exec(xml)[1];
  assert.equal(body.replace(/\s+/g, ''), '<key>com.apple.security.cs.allow-jit</key><true/>');
  if (process.platform === 'darwin') await promisify(execFile)('plutil', ['-lint', fileURLToPath(file)]);
});

test('the scripts build both modes through the config file', async () => {
  assert.match(pkg.scripts.dist, /--config electron-builder\.config\.mjs/);
  assert.doesNotMatch(pkg.scripts.dist, /BRAGI_MAC_SIGN/);
  assert.match(pkg.scripts['dist:signed'], /^BRAGI_MAC_SIGN=1 npm run dist$/);
});
