import sample from './copy-demo.json' with { type: 'json' };
import type { CopyCatalog, CopyEntryMetaRow, CopyShotRow } from './copy-client.ts';
import { getLang, t } from './i18n.ts';

// Same screen for all six strings. The toast has no rectangle, so the spread
// places it below the image with the other off-screen text.
export function loadCopyDemo() {
  const id = 'journal';
  const shots: CopyShotRow[] = sample.shots.map(({ shot_id, name, byte_size, sha256 }) => ({
    shot_id, name, byte_size, sha256, catalog_id: id, origin: 'snapshot', mime: 'image/png', created_at: '',
  }));
  const catalog: CopyCatalog = {
    schema: 'bragi.copy-catalog/1', catalog_id: id, label: t('copy.demo.title'), adapter: 'json',
    source_language: 'ja', locales: ['ja', 'en'],
    base: { kind: 'file', content_hash: '', git_sha: null, branch: null },
    groups: [{ id, label: t('copy.demo.screen'), order: 0 }],
    entries: Object.entries(sample.entries).map(([key, text]) => ({
      id: key, label: text[getLang()], group: id, placeholders: [], entry_hash: '',
      sourceRef: { kind: 'json', file: 'copy-demo.json', path: ['entries', key], pointer: '/entries/' + key, line: 1 },
      locales: Object.fromEntries(Object.entries(text).map(([lang, value]) => {
        const pointer = '/entries/' + key + '/' + lang;
        return [lang, { pointer, unit: { value, pointer, state: null } }];
      })),
    })),
  };
  const meta: CopyEntryMetaRow[] = catalog.entries.map(entry => {
    const anchors: Record<string, unknown> = {};
    for (const shot of sample.shots) {
      if (Object.hasOwn(shot.anchors, entry.id)) {
        anchors[shot.shot_id] = shot.anchors[entry.id as keyof typeof shot.anchors];
      }
    }
    return {
      catalog_id: id, entry_id: entry.id, group_id: id, shot_id: shots[0].shot_id,
      shot_rect_json: Object.keys(anchors).length ? JSON.stringify(anchors) : null,
      note: null, updated_at: '', max_chars_json: null,
    };
  });
  return { catalog, meta, shots };
}

export const demoShots = new Map(sample.shots.map(shot => [shot.shot_id, {
  url: '/copy-demo/' + shot.name, ink: shot.ink,
}]));
