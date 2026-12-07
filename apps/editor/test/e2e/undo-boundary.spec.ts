import { test, expect } from '@playwright/test';
import { access, cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createEditorServer } from '../../server.mjs';

const fixture = path.resolve('test/fixtures/run');

type FixtureDraft = {
  id: string;
  title: string;
  medium: string;
  version: string;
  source: string;
  markdown: string;
};

async function startFixture(drafts: FixtureDraft[]) {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'wle-undo-boundary-'));
  const run = path.join(tmp, 'run');
  await cp(fixture, run, { recursive: true });
  for (const draft of drafts) {
    await writeFile(path.join(run, '05_final', draft.source), draft.markdown);
  }
  await writeFile(
    path.join(run, 'editor-targets.json'),
    JSON.stringify({
      targets: drafts.map(({ id, title, medium, version, source }) => ({
        id,
        title,
        medium,
        version,
        source: `05_final/${source}`,
      })),
    }),
  );
  const server = await createEditorServer({ run, port: 0 });
  const origin = `http://127.0.0.1:${server.address().port}`;
  const close = async () => {
    await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(tmp, { recursive: true, force: true });
  };
  return { run, origin, close };
}

async function exists(filePath: string) {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}

test('P5: undo right after opening a draft keeps content intact and sends zero PUTs', async ({ page }) => {
  const { run, origin, close } = await startFixture([
    {
      id: 'alpha',
      title: 'Alpha',
      medium: 'Synthetic',
      version: 'v1',
      source: 'alpha.md',
      markdown: '# Alpha\n\nAlpha body text.\n',
    },
  ]);
  const puts: string[] = [];
  page.on('request', req => {
    if (req.method() === 'PUT' && req.url().includes('/api/drafts/')) puts.push(req.url());
  });
  try {
    await page.goto(origin);
    const editor = page.locator('.ProseMirror');
    await expect(editor).toContainText('Alpha body text.');
    const initialText = await editor.innerText();

    await editor.locator('p').first().click();
    await page.waitForTimeout(700);
    await page.keyboard.press('ControlOrMeta+z');
    await page.waitForTimeout(1200);

    expect(await editor.innerText()).toBe(initialText);
    await expect(page.locator('.save-state')).toHaveAttribute('data-save-state', 'clean');
    expect(puts).toEqual([]);
    expect(await exists(path.join(run, '05_final/editor/alpha/nat-final.md'))).toBe(false);
  } finally {
    await close();
  }
});

test('P6: switching from draft A to draft B and pressing undo twice never overwrites draft B', async ({ page }) => {
  const { run, origin, close } = await startFixture([
    {
      id: 'alpha',
      title: 'Alpha',
      medium: 'Synthetic',
      version: 'v1',
      source: 'alpha.md',
      markdown: '# Alpha\n\nAlpha body text.\n',
    },
    {
      id: 'beta',
      title: 'Beta',
      medium: 'Synthetic',
      version: 'v1',
      source: 'beta.md',
      markdown: '# Beta\n\nBeta body text.\n',
    },
  ]);
  try {
    await page.goto(origin);
    const editor = page.locator('.ProseMirror');
    await expect(editor).toContainText('Alpha body text.');
    // Wait past ProseMirror's 500ms history group window so A->B forms a separate history step from empty->A.
    await page.waitForTimeout(600);

    // Switch from A to B through the document switcher.
    await page.locator('.doc-title').click();
    await expect(page.getByRole('dialog', { name: /原稿を開く/ })).toBeVisible();
    await page.getByRole('dialog', { name: /原稿を開く/ }).getByRole('button', { name: /Beta/ }).click();
    await expect(editor).toContainText('Beta body text.');
    await expect(page.locator('.doc-title')).toHaveText('Beta');
    const betaInitial = await editor.innerText();

    const betaPuts: string[] = [];
    page.on('request', req => {
      if (req.method() === 'PUT' && req.url().includes('/api/drafts/beta')) betaPuts.push(req.url());
    });

    await editor.locator('p').first().click();
    await page.waitForTimeout(700);
    await page.keyboard.press('ControlOrMeta+z');
    await page.waitForTimeout(200);
    expect(await editor.innerText()).toBe(betaInitial);
    await expect(editor).not.toContainText('Alpha');

    await page.keyboard.press('ControlOrMeta+z');
    await page.waitForTimeout(1200);

    expect(await editor.innerText()).toBe(betaInitial);
    await expect(editor).not.toContainText('Alpha');
    expect(betaPuts).toEqual([]);
    expect(await exists(path.join(run, '05_final/editor/beta/nat-final.md'))).toBe(false);
    const serverBeta = await (await page.request.get(`${origin}/api/drafts/beta`)).json();
    expect(serverBeta.state.markdown).toBe('# Beta\n\nBeta body text.\n');
  } finally {
    await close();
  }
});

test('backup restore resets undo history so undo does not revert to server text, previous draft, or empty', async ({ page }) => {
  const { run, origin, close } = await startFixture([
    {
      id: 'alpha',
      title: 'Alpha',
      medium: 'Synthetic',
      version: 'v1',
      source: 'alpha.md',
      markdown: '# Alpha\n\nAlpha body text.\n',
    },
    {
      id: 'beta',
      title: 'Beta',
      medium: 'Synthetic',
      version: 'v1',
      source: 'beta.md',
      markdown: '# Beta\n\nServer version of beta.\n',
    },
  ]);
  try {
    const betaResponse = await page.request.get(`${origin}/api/drafts/beta`);
    const runId = betaResponse.headers()['x-editor-run-id'];
    const betaDraft = await betaResponse.json();
    expect(runId).toBeTruthy();

    await page.goto(origin);
    const editor = page.locator('.ProseMirror');
    await expect(editor).toContainText('Alpha body text.');

    // Seed an unsaved local backup for draft B, then switch from A to B so load() runs both setContent calls.
    const backupMarkdown = '# Beta\n\nRestored backup text.\n';
    await page.evaluate(
      ({ key, markdown, baseRevision }) => {
        localStorage.setItem(
          key,
          JSON.stringify({
            state: { markdown, notes: [] },
            suggestions: [],
            baseRevision,
            savedAt: new Date().toISOString(),
          }),
        );
      },
      { key: `wle:${runId}:beta`, markdown: backupMarkdown, baseRevision: betaDraft.revision },
    );

    await page.locator('.doc-title').click();
    await page.getByRole('dialog', { name: /原稿を開く/ }).getByRole('button', { name: /Beta/ }).click();
    await expect(editor).toContainText('Restored backup text.');
    const restoredText = await editor.innerText();

    await editor.locator('p').first().click();
    await page.waitForTimeout(700);
    await page.keyboard.press('ControlOrMeta+z');
    await page.waitForTimeout(200);
    expect(await editor.innerText()).toBe(restoredText);
    await expect(editor).not.toContainText('Server version of beta.');
    await expect(editor).not.toContainText('Alpha');

    await page.keyboard.press('ControlOrMeta+z');
    await page.waitForTimeout(1200);

    expect(await editor.innerText()).toBe(restoredText);
    await expect(editor).not.toContainText('Server version of beta.');
    await expect(editor).not.toContainText('Alpha');

    // If autosave persisted the restored backup, it must still hold the restored backup text.
    const natFinal = path.join(run, '05_final/editor/beta/nat-final.md');
    if (await exists(natFinal)) {
      expect(await readFile(natFinal, 'utf8')).toBe(backupMarkdown);
    }
  } finally {
    await close();
  }
});

test('typing after switching drafts undoes only in-draft edits and stops at loaded boundary', async ({ page }) => {
  const { run, origin, close } = await startFixture([
    {
      id: 'alpha',
      title: 'Alpha',
      medium: 'Synthetic',
      version: 'v1',
      source: 'alpha.md',
      markdown: '# Alpha\n\nAlpha body.\n',
    },
    {
      id: 'beta',
      title: 'Beta',
      medium: 'Synthetic',
      version: 'v1',
      source: 'beta.md',
      markdown: '# Beta\n\nBeta body.\n',
    },
  ]);
  try {
    await page.goto(`${origin}/?__test=1`);
    const editor = page.locator('.ProseMirror');
    await expect(editor).toContainText('Alpha body.');

    // Edit draft A and wait for autosave so draft A has real history entries before switching.
    await editor.locator('p').first().click();
    await page.keyboard.press('End');
    await page.keyboard.insertText(' Edited A.');
    await expect(page.locator('.save-state')).toHaveAttribute('data-save-state', 'saved', { timeout: 5000 });

    // Switch to draft B.
    await page.locator('.doc-title').click();
    await page.getByRole('dialog', { name: /原稿を開く/ }).getByRole('button', { name: /Beta/ }).click();
    await expect(editor).toContainText('Beta body.');
    const betaLoadedText = await editor.innerText();

    // Type in draft B, then undo past the edit and confirm it stops at draft B's loaded state.
    await editor.locator('p').first().click();
    await page.keyboard.press('End');
    await page.waitForTimeout(600);
    await page.keyboard.insertText(' Added in B.');
    await expect(editor).toContainText('Beta body. Added in B.');

    await page.keyboard.press('ControlOrMeta+z');
    await expect.poll(() => editor.innerText()).toBe(betaLoadedText);

    // Extra undo presses must not cross into draft A or clear draft B.
    await page.waitForTimeout(200);
    await page.keyboard.press('ControlOrMeta+z');
    await page.waitForTimeout(200);
    await page.keyboard.press('ControlOrMeta+z');
    expect(await editor.innerText()).toBe(betaLoadedText);
    await expect(editor).not.toContainText('Alpha');

    // Redo still restores the in-draft edit in B.
    await page.keyboard.press('ControlOrMeta+Shift+z');
    await expect(editor).toContainText('Beta body. Added in B.');
    await expect(page.locator('.save-state')).toHaveAttribute('data-save-state', 'saved', { timeout: 5000 });

    const persistedBeta = await readFile(path.join(run, '05_final/editor/beta/nat-final.md'), 'utf8');
    expect(persistedBeta).toBe('# Beta\n\nBeta body. Added in B.\n');
  } finally {
    await close();
  }
});
