import { test, expect } from '@playwright/test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createEditorServer } from '../../server.mjs';

let server: any, tmp: string, drafts: string, origin: string;

async function writeRun(
  articleDir: string,
  runName: string,
  targets: Array<{ id: string; title: string; medium?: string; optional?: boolean; body?: string; finished?: boolean }>,
  opts: { selection?: 'any' | 'all' } = {},
) {
  const runDir = path.join(articleDir, runName);
  await mkdir(runDir, { recursive: true });
  const listing: Record<string, unknown> = {
    ...(opts.selection ? { selection: opts.selection } : {}),
    targets: targets.map(t => ({
      id: t.id,
      title: t.title,
      medium: t.medium ?? 'SNS',
      version: 'v1',
      source: `05_final/${t.id}.md`,
      ...(t.optional !== undefined ? { optional: t.optional } : {}),
    })),
  };
  await writeFile(path.join(runDir, 'editor-targets.json'), JSON.stringify(listing, null, 2));
  for (const t of targets) {
    const src = path.join(runDir, '05_final', `${t.id}.md`);
    await mkdir(path.dirname(src), { recursive: true });
    await writeFile(src, t.body ?? `# ${t.title}\n\n本文です。\n`);
    if (t.finished) {
      const ed = path.join(runDir, '05_final', 'editor', t.id);
      await mkdir(ed, { recursive: true });
      await writeFile(path.join(ed, 'nat-final.md'), t.body ?? `# ${t.title}\n\n本文です。\n`);
      await writeFile(path.join(ed, 'finished.json'), JSON.stringify({ id: t.id, finishedAt: '2026-12-12T06:43:43.000Z' }));
    }
  }
}

test.beforeEach(async () => {
  tmp = await mkdtemp(path.join(os.tmpdir(), 'wle-completed-e2e-'));
  drafts = path.join(tmp, 'drafts');
  await mkdir(drafts, { recursive: true });

  // 1. Multi-target partially finished (explicit selection="all"): 1/3 finished
  await writeRun(path.join(drafts, 'partial-multi'), 'editor-run', [
    { id: 'x-post-a', title: '本命ポスト A', finished: true, body: '# 本命ポスト A\n\n完了済み本文。\n' },
    { id: 'x-post-b', title: 'コンパクト版 B', finished: false, body: '# コンパクト版 B\n\n未確定本文。\n' },
    { id: 'linkedin-l', title: 'LinkedIn 版 L', finished: false, body: '# LinkedIn 版 L\n\n未確定本文。\n' },
  ], { selection: 'all' });

  // 2. Non-PR selection=any with 1 finished target -> confirmed (not in mine or agents)
  await writeRun(
    path.join(drafts, 'ab-confirmed'),
    'editor-run',
    [
      { id: 'x-thread-a', title: 'スレッド本命 A', finished: true },
      { id: 'x-single-b', title: '単発案 B', finished: false },
    ],
    { selection: 'any' },
  );

  // 3. Multi-versioned run: v1, v2, v10 (v10 is unfinished with 1 target, should open v10 and show v10 title)
  await writeRun(path.join(drafts, 'versioned-draft'), 'editor-run-v1', [
    { id: 'doc', title: '古い v1 タイトル', finished: false },
  ]);
  await writeRun(path.join(drafts, 'versioned-draft'), 'editor-run-v2', [
    { id: 'doc', title: '古い v2 タイトル', finished: false },
  ]);
  await writeRun(path.join(drafts, 'versioned-draft'), 'editor-run-v10', [
    { id: 'doc', title: '最新 v10 タイトル', finished: false },
  ]);

  server = await createEditorServer({ draftsRoot: drafts, port: 0, github: null, taskNotesDir: null });
  origin = `http://127.0.0.1:${server.address().port}`;
});

test.afterEach(async () => {
  await new Promise(r => server.close(r));
  await rm(tmp, { recursive: true, force: true });
});

test('dashboard shows multi-target progress, latest v10 title, excludes non-PR confirmed from author/agents queues, and opens first unfinished target', async ({ page }) => {
  await page.goto(origin);
  const rows = page.getByRole('main').locator('.q-row[data-slug]');
  // Only partial-multi and versioned-draft are in author queue; ab-confirmed is in rest (確定済み)
  await expect(rows).toHaveCount(2);
  await expect(page.locator('.q-row[data-slug="ab-confirmed"]')).toHaveCount(0);

  // Multi-target row visibly displays compact fraction 1/3 alongside its progress ring
  const partialRow = page.locator('.q-row[data-slug="partial-multi"]');
  await expect(partialRow.getByTestId('draft-progress')).toHaveText('1/3');

  // Single-target versioned row displays v10 title and no progress badge
  const versionedRow = page.locator('.q-row[data-slug="versioned-draft"]');
  await expect(versionedRow).toContainText('最新 v10 タイトル');
  await expect(versionedRow.getByTestId('draft-progress')).toHaveCount(0);

  // Non-PR confirmed draft is not in agents, and appears as 確定済み in all (rest section)
  await page.goto(`${origin}/#/agents`);
  await expect(page.locator('.q-row[data-slug="ab-confirmed"]')).toHaveCount(0);
  await page.goto(`${origin}/#/all`);
  const confirmedRow = page.locator('[data-section="rest"] .q-row[data-slug="ab-confirmed"]');
  await expect(confirmedRow).toBeVisible();
  await expect(confirmedRow).toContainText('確定済み');

  // Opening partial-multi lands on the first UNFINISHED target (x-post-b), NOT finished x-post-a
  await page.goto(origin);
  await partialRow.locator('a.open').click();
  await expect(page.locator('.ProseMirror')).toBeVisible();
  await expect(page.locator('.doc-title')).toContainText('コンパクト版 B');
});

test('completion-screen closeout button handles error cleanly and archives + returns to dashboard on success', async ({ page }) => {
  await page.goto(origin);
  await page.locator('.q-row[data-slug="partial-multi"] a.open').click();
  await expect(page.locator('.ProseMirror')).toBeVisible();
  await expect(page.locator('.doc-title')).toContainText('コンパクト版 B');

  // Finish target B (target L still remains unfinished -> completion screen shows closeout button)
  await page.locator('.finish-primary').click();
  await page.getByRole('dialog').getByRole('button', { name: /直し終え/ }).click();
  await expect(page.locator('.completion')).toBeVisible();

  const closeoutBtn = page.getByTestId('completion-closeout');
  await expect(closeoutBtn).toBeVisible();
  await expect(closeoutBtn).toHaveText('この記事を完了にする（残りは使わない）');

  // 1. Error path: server returns 500 -> error shown, stays on completion screen, button re-enabled
  await page.route('**/api/drafts/archive', async route => {
    await route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'disk full' }) });
  });
  await closeoutBtn.click();
  await expect(page.getByTestId('closeout-error')).toContainText('disk full');
  await expect(page.locator('.completion')).toBeVisible();
  await expect(closeoutBtn).toBeEnabled();

  // 2. Success path: delayed response verifies disabled/loading state while in flight, then navigates back
  await page.unroute('**/api/drafts/archive');
  let releaseArchive!: () => void;
  const archiveHold = new Promise<void>(resolve => { releaseArchive = resolve; });
  await page.route('**/api/drafts/archive', async route => {
    await archiveHold;
    await route.continue();
  });

  await closeoutBtn.click();
  await expect(closeoutBtn).toBeDisabled();
  await expect(closeoutBtn).toHaveAttribute('aria-busy', 'true');
  releaseArchive();

  // Returns to dashboard; partial-multi is gone from author queue and present in archived queue
  await expect(page.locator('main.dash')).toBeVisible();
  await expect(page.locator('.q-row[data-slug="partial-multi"]')).toHaveCount(0);
  await page.goto(`${origin}/#/archived`);
  await expect(page.locator('.q-row[data-slug="partial-multi"]')).toBeVisible();
});
