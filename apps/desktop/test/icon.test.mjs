import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { buildConfig } from '../build-config.mjs';
import { ICONSET_ENTRIES } from '../scripts/make-icon.mjs';

const root = new URL('../', import.meta.url);
const pkg = JSON.parse(await readFile(new URL('package.json', root), 'utf8'));
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const DEVELOPER_ID = '  1) AAAA "Developer ID Application: Example Author (TEAM000000)"\n     1 valid identities found\n';

function parseIcns(buffer) {
  assert.ok(buffer.length >= 8, 'icns file must be at least 8 bytes');
  assert.deepEqual(
    [...buffer.subarray(0, 4)],
    [0x69, 0x63, 0x6e, 0x73],
    'icns magic header must be 69 63 6e 73 ("icns")',
  );
  assert.equal(buffer.readUInt32BE(4), buffer.length, 'icns header length must match file size');

  const entries = new Map();
  let offset = 8;
  while (offset < buffer.length) {
    assert.ok(offset + 8 <= buffer.length, `truncated entry header at offset ${offset}`);
    const type = buffer.subarray(offset, offset + 4).toString('ascii');
    const length = buffer.readUInt32BE(offset + 4);
    assert.ok(length >= 8 && offset + length <= buffer.length, `invalid entry "${type}" length ${length}`);
    entries.set(type, buffer.subarray(offset + 8, offset + length));
    offset += length;
  }
  assert.equal(offset, buffer.length, 'icns entries must end cleanly at EOF');
  return entries;
}

function assertPngDimensions(payload, expectedSize, label) {
  assert.ok(payload, `missing icns entry ${label}`);
  assert.ok(payload.length >= 24, `${label} payload is too short for a PNG header`);
  assert.ok(payload.subarray(0, 8).equals(PNG_SIGNATURE), `${label} payload must be a PNG`);
  assert.equal(payload.subarray(12, 16).toString('ascii'), 'IHDR', `${label} PNG must start with IHDR`);
  assert.equal(payload.readUInt32BE(16), expectedSize, `${label} width must be ${expectedSize}`);
  assert.equal(payload.readUInt32BE(20), expectedSize, `${label} height must be ${expectedSize}`);
}

test('build/icon.icns is a valid multi-size macOS icns container from 16px to 1024px', async () => {
  const buffer = await readFile(new URL('build/icon.icns', root));
  const entries = parseIcns(buffer);

  const expectedPngSizes = {
    ic10: 1024,
    ic09: 512,
    ic14: 512,
    ic08: 256,
    ic13: 256,
    ic07: 128,
    ic12: 64,
    ic11: 32,
  };
  for (const [type, size] of Object.entries(expectedPngSizes)) {
    assertPngDimensions(entries.get(type), size, type);
  }

  const small16 = entries.get('ic04') ?? entries.get('icp4');
  const small32 = entries.get('ic05') ?? entries.get('icp5');
  assert.ok(small16 && small16.length > 8, '16px entry (ic04 or icp4) must be present');
  assert.ok(small32 && small32.length > 8, '32px entry (ic05 or icp5) must be present');
});

test('both ad-hoc and signed macOS build configs reference build/icon.icns', async () => {
  for (const platform of ['darwin', 'linux', 'win32']) {
    for (const env of [{}, { BRAGI_MAC_SIGN: '' }, { BRAGI_MAC_SIGN: '0' }]) {
      const config = await buildConfig(pkg.build, { env, platform, listIdentities: () => assert.fail('keychain unused') });
      assert.equal(config.mac.icon, 'build/icon.icns');
    }
  }

  const signedConfig = await buildConfig(pkg.build, {
    env: { BRAGI_MAC_SIGN: '1' },
    platform: 'darwin',
    listIdentities: async () => DEVELOPER_ID,
  });
  assert.equal(signedConfig.mac.icon, 'build/icon.icns');

  const iconBytes = await readFile(new URL(signedConfig.mac.icon, root));
  assert.equal(iconBytes.subarray(0, 4).toString('ascii'), 'icns');
});

test('source SVGs and iconset mapping separate slit-free small icons from main 4C art without red accents', async () => {
  const mainSvg = await readFile(new URL('build/icon.svg', root), 'utf8');
  const smallSvg = await readFile(new URL('build/icon-small.svg', root), 'utf8');

  for (const [name, svg] of [['icon.svg', mainSvg], ['icon-small.svg', smallSvg]]) {
    assert.match(svg, /viewBox="0 0 1024 1024"/, `${name} must use a 1024x1024 viewBox`);
    assert.match(svg, /#23201C/i, `${name} must use the deep ink top stop`);
    assert.match(svg, /#1A1815/i, `${name} must use the deep ink bottom stop`);
    assert.match(svg, /#F7F4ED/i, `${name} must use paper ivory for the letterform`);
    assert.doesNotMatch(svg, /#A34432/i, `${name} must not include red accent lines`);
  }

  assert.match(mainSvg, /id="lyre-slits"/, 'main icon.svg must carve the three lyre slits');
  assert.doesNotMatch(smallSvg, /lyre-slits/, 'small icon-small.svg must omit slits for 16/32px clarity');

  const byFile = new Map(ICONSET_ENTRIES.map(e => [e.file, e]));
  assert.equal(byFile.get('icon_16x16.png')?.source, 'small');
  assert.equal(byFile.get('icon_16x16@2x.png')?.source, 'small');
  assert.equal(byFile.get('icon_32x32.png')?.source, 'small');
  assert.equal(byFile.get('icon_32x32@2x.png')?.source, 'main');
  assert.equal(byFile.get('icon_512x512@2x.png')?.source, 'main');
});
