import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { loadCopyDemo, demoShots } from '../src/copy-demo.ts';
import { buildScreenBuckets } from '../src/copy-client.ts';
import { extractShotAnchor, isValidShotAnchor } from '../src/copy-anchor.ts';

test('reopening the bundled journal always yields one fresh screen and six distinct entries', () => {
  const first = loadCopyDemo();
  const second = loadCopyDemo();
  assert.deepEqual(second, first);
  first.catalog.entries[0].locales.ja.unit.value = '編集済み';
  assert.equal(second.catalog.entries[0].locales.ja.unit.value, '読書の記録を開始する');
  const { screens, unscreened } = buildScreenBuckets(second.catalog, second.meta, second.shots);
  assert.equal(screens.length, 1);
  assert.equal(unscreened.entries.length, 0);
  const [screen] = screens;
  assert.equal(screen.entries.length, 6);
  assert.equal(new Set(screen.entries.map(item => item.entry.id)).size, 6);
  assert.equal(screen.shotVariants.length, 4);
  assert.deepEqual(screen.entries.filter(item => !item.rect).map(item => item.entry.id), ['toast']);
});

test('every journal variant has a matching 2x PNG and five bounded proofing and background slots', async () => {
  const { shots, meta } = loadCopyDemo();
  assert.deepEqual(shots.map(s => s.name).sort(), ['journal@en-dark.png', 'journal@en-light.png', 'journal@ja-dark.png', 'journal@ja-light.png']);
  for (const shot of shots) {
    const png = await readFile(new URL('../public' + demoShots.get(shot.shot_id).url, import.meta.url));
    assert.equal(png.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
    assert.equal(png.readUInt32BE(16), 800);
    assert.equal(png.readUInt32BE(20), 1360);
    assert.equal(createHash('sha256').update(png).digest('hex'), shot.sha256);
    for (const row of meta) {
      const anchor = extractShotAnchor(row.shot_rect_json, shot.shot_id);
      if (row.entry_id === 'toast') {
        assert.equal(anchor, null);
        continue;
      }
      assert.ok(isValidShotAnchor(anchor));
      const { rect: [x, y, w, h], fill: [dx, dy] } = anchor;
      assert.ok(x >= 0 && y >= 0 && x + w <= 1 && y + h <= 1);
      assert.ok(x + dx >= 0 && y + dy >= 0 && x + dx + w <= 1 && y + dy + h <= 1);
    }
  }
});
