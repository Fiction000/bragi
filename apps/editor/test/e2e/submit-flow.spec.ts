// E2E: submit_draft (MCP) -> /api/dashboard list -> Playwright open editor_url -> edit & autosave ->
// re-submit refused with UNCOMMITTED_EDITS_EXIST (nat-final.md intact) -> finish in UI -> stage=confirmed ->
// re-submit succeeds as editor-run-v2.
import { test, expect } from '@playwright/test';
import { mkdir, mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createEditorServer } from '../../server.mjs';
// @ts-expect-error plain .mjs test fixture
import { callMcp } from '../fixtures/mcp-call.mjs';

const mcpServerEntry = path.resolve('../mcp/src/server.ts');

test('Phase 1 end-to-end: submit_draft -> dashboard -> edit -> uncommitted guard -> finish -> v2 submit', async ({ page }) => {
  const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'bragi-submit-e2e-')));
  const draftsRoot = path.join(dir, 'drafts');
  const ledgerDir = path.join(dir, 'ledger');
  await mkdir(draftsRoot, { recursive: true });
  await mkdir(ledgerDir, { recursive: true });

  const server = await createEditorServer({
    draftsRoot,
    ledgerDir,
    github: null,
    taskNotesDir: null,
    distill: null,
    desktopToken: null,
    webhookUrl: undefined,
    port: 0,
  });

  try {
    const port = (server.address() as { port: number }).port;
    const origin = `http://127.0.0.1:${port}`;
    const baseEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('BRAGI_')));
    const mcpEntry = {
      command: process.execPath,
      args: [mcpServerEntry, '--drafts-root', draftsRoot, '--ledger', ledgerDir],
      env: { BRAGI_EDITOR_URL: origin },
    };

    // 1. Submit initial draft via MCP submit_draft.
    const firstCall = await callMcp(
      mcpEntry,
      [[
        'tools/call',
        {
          name: 'submit_draft',
          arguments: {
            slug: 'e2e-submit-loop',
            content: '# E2E Submit Test\n\nこれは最初の段落です。\n',
            channel: 'blog',
            review_report: { markdown: 'status: ok\n\nレビュー済み。\n' },
          },
        },
      ]],
      { baseEnv },
    );
    const firstResult = firstCall.results[0];
    expect(firstResult.isError).not.toBe(true);
    const v1 = firstResult.structuredContent;
    expect(v1.created).toBe(true);
    expect(v1.run_name).toBe('editor-run-v1');
    expect(v1.editor_url).toBe(`${origin}/r/${v1.run_key}/`);

    // 2. Verify /api/dashboard lists the newly submitted draft as awaiting-confirm.
    const dashBefore = await (await page.request.get(`${origin}/api/dashboard`)).json();
    const rowBefore = dashBefore.drafts.find((d: { slug: string }) => d.slug === 'e2e-submit-loop');
    expect(rowBefore).toBeTruthy();
    expect(rowBefore.stage).toBe('awaiting-confirm');
    expect(rowBefore.medium).toBe('blog');

    // 3. Open the returned editor_url directly in Playwright, edit 1 sentence, and wait for save.
    await page.goto(v1.editor_url);
    const editor = page.locator('.ProseMirror');
    await expect(editor).toBeVisible();
    const p = editor.locator('p').first();
    await p.click();
    await page.keyboard.press('End');
    await page.keyboard.insertText('（追記）');
    const saveState = page.locator('.save-state');
    await expect(saveState).toHaveAttribute('data-save-state', 'saved', { timeout: 5000 });

    const natFinalPath = path.join(draftsRoot, 'e2e-submit-loop', 'editor-run-v1', '05_final', 'editor', 'main', 'nat-final.md');
    const savedBeforeConflict = await readFile(natFinalPath, 'utf8');
    expect(savedBeforeConflict).toContain('（追記）');

    // 4. Re-submitting while edits are uncommitted MUST be refused with UNCOMMITTED_EDITS_EXIST.
    const conflictCall = await callMcp(
      mcpEntry,
      [[
        'tools/call',
        {
          name: 'submit_draft',
          arguments: {
            slug: 'e2e-submit-loop',
            content: '# E2E Submit Test v2\n\n上書きしようとする本文。\n',
          },
        },
      ]],
      { baseEnv },
    );
    expect(conflictCall.results[0].isError).toBe(true);
    const conflictErr = JSON.parse(conflictCall.results[0].content[0].text).error;
    expect(conflictErr.code).toBe('UNCOMMITTED_EDITS_EXIST');
    expect(conflictErr.active_run_key).toBe(v1.run_key);
    expect(await readFile(natFinalPath, 'utf8')).toBe(savedBeforeConflict);

    // 5. Finish in UI -> finished.json created -> dashboard transitions to confirmed.
    await page.getByRole('button', { name: '編集を完了' }).click();
    await page.locator('dialog[open]').getByRole('button', { name: '編集を完了' }).click();
    await expect(page.locator('.top .finished-mark')).toHaveText('編集完了');

    const dashConfirmed = await (await page.request.get(`${origin}/api/dashboard`)).json();
    const rowConfirmed = dashConfirmed.drafts.find((d: { slug: string }) => d.slug === 'e2e-submit-loop');
    expect(rowConfirmed.stage).toBe('confirmed');

    // 6. After confirmation, submitting a new draft version succeeds as editor-run-v2 without modifying v1.
    const v2Call = await callMcp(
      mcpEntry,
      [[
        'tools/call',
        {
          name: 'submit_draft',
          arguments: {
            slug: 'e2e-submit-loop',
            content: '# E2E Submit Test v2\n\n改稿版の本文です。\n',
            channel: 'blog',
          },
        },
      ]],
      { baseEnv },
    );
    expect(v2Call.results[0].isError).not.toBe(true);
    const v2 = v2Call.results[0].structuredContent;
    expect(v2.created).toBe(true);
    expect(v2.run_name).toBe('editor-run-v2');
    expect(await readFile(natFinalPath, 'utf8')).toBe(savedBeforeConflict);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(dir, { recursive: true, force: true });
  }
});
