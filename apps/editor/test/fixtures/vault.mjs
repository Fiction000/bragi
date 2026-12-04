// A small Obsidian vault shaped like the onboarding spec: Drafts 2, Notes/Books 3, Daily 5, Templates 2, one note at the top.
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

const note = (title, extra = '') => `# ${title}\n\n${extra}本文です。\n`;

export const VAULT_FILES = {
  'Drafts/時刻表を読む楽しみ.md': note('時刻表を読む楽しみ'),
  'Drafts/終電の設計.md': note('終電の設計'),
  'Notes/Books/読書メモA.md': note('読書メモA'),
  'Notes/Books/読書メモB.md': note('読書メモB'),
  'Notes/Books/読書メモC.md': note('読書メモC'),
  ...Object.fromEntries([1, 2, 3, 4, 5].map(n => [`Daily/2026-12-0${n}.md`, note(`2026-12-0${n}`)])),
  'Templates/日記.md': note('日記'),
  'Templates/読書メモ.md': note('読書メモのひな形'),
  '受信箱.md': note('受信箱'),
};

export async function makeVault(root, { obsidian = true, files = VAULT_FILES } = {}) {
  for (const [name, text] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(root, name)), { recursive: true });
    await writeFile(path.join(root, name), text);
  }
  if (obsidian) {
    await mkdir(path.join(root, '.obsidian'), { recursive: true });
    await writeFile(path.join(root, '.obsidian', 'templates.json'), JSON.stringify({ folder: 'Templates' }));
    await writeFile(path.join(root, '.obsidian', 'daily-notes.json'), JSON.stringify({ folder: 'Daily/', format: 'YYYY-MM-DD' }));
  }
  return root;
}
