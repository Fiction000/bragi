// A GitHub range, from 「直し終えた」 to the pull request link, against a bare repository on this disk (test/fixtures/github-remote.mjs).
//   - finishing sends nothing, and neither does cancelling the dialog,
//   - confirming sends the checked-out branch, and offers a pull request for a branch that is not the default one,
//   - sending to main warns first,
//   - no screen runs off the side, shows a path on this computer, or logs an error, at three widths in light and dark.
// With BRAGI_EVIDENCE_DIR set it also saves those screens.
import { test, expect, type Page } from '@playwright/test';
import { rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
// @ts-expect-error a plain .mjs module without types
import { createEditorServer } from '../../server.mjs';
// @ts-expect-error a plain .mjs module without types
import { slugFor } from '../../plain.mjs';
// @ts-expect-error a plain .mjs module without types
import { GIT_ISOLATION, git, githubClone } from '../fixtures/github-remote.mjs';
import ja from '../../src/locales/ja.ts';
import { withSecondVersion } from './second-version.ts';

const d = ja as Record<string, any>;
const POST = 'content/posts/終電の設計.md';
const BRANCH = 'edit/last-train-timetable-and-a-rather-long-branch-name';
const EVIDENCE = process.env.BRAGI_EVIDENCE_DIR;
const say = (key: string, params: Record<string, string | number> = {}) => Object.entries(params).reduce((text, [k, v]) => text.replace(`{${k}}`, String(v)), d[key] as string);

let repo: any, server: any, origin: string, errors: string[];
const saved: Record<string, string | undefined> = {};

async function start(page: Page, branch: string, files?: Record<string, string>) {
  repo = await githubClone({ files });
  for (const [key, value] of Object.entries(GIT_ISOLATION(repo.tmp) as Record<string, string>)) { saved[key] = process.env[key]; process.env[key] = value; }
  if (branch !== 'main') git(repo.root, repo.env, 'switch', '-qc', branch);
  server = await createEditorServer({ draftsRoot: path.join(repo.root, '.bragi', 'runs'), ledgerDir: path.join(repo.root, '.bragi', 'ledger'), plainRoot: repo.root, scope: { kind: 'github', folders: ['content/posts'] }, git: { commit: true }, port: 0, desktopToken: null, webhookUrl: undefined, github: null, taskNotesDir: null, distill: null });
  origin = `http://127.0.0.1:${server.address().port}`;
  errors = [];
  page.on('console', message => { if (message.type() === 'error') errors.push(message.text()); });
  page.on('pageerror', error => errors.push(error.message));
  await fetch(`${origin}/api/dashboard`);
  await page.goto(`${origin}/r/${Buffer.from(`${slugFor(POST)}/v1`).toString('base64url')}/`);
  await expect(page.locator('.ProseMirror')).toContainText('初稿。');
}

test.afterEach(async () => {
  if (server) await new Promise(resolve => server.close(resolve)); server = null;
  for (const [key, value] of Object.entries(saved)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  if (repo) await rm(repo.tmp, { recursive: true, force: true }); repo = null;
});

async function edit(page: Page) {
  await page.locator('.ProseMirror p').last().click();
  await page.keyboard.press('End');
  await page.keyboard.type('一行足した。');
}
const finishButton = (page: Page) => page.locator('button.finish-primary');
const sendButton = (page: Page) => page.getByRole('button', { name: d['push.button'], exact: true });
const remoteHas = (branch: string) => repo.refs().includes(`refs/heads/${branch}`);
const confirmDialog = (page: Page) => page.getByRole('dialog', { name: d['push.dialog.title'] });

test('finishing and cancelling send nothing; confirming sends the branch and offers a pull request', async ({ page }) => {
  await start(page, BRANCH);
  const pushes: string[] = [];
  page.on('request', request => { if (request.url().includes('/api/git/push')) pushes.push(request.method()); });
  const mainBefore = repo.sent('main');
  await edit(page);
  await finishButton(page).click();
  await page.locator('dialog[open]').getByRole('button', { name: '編集を完了' }).click();
  await expect(page.getByText(say('push.unsent', { n: 1 }))).toBeVisible();
  expect(git(repo.root, repo.env, 'rev-list', '--count', `${mainBefore}..HEAD`)).toBe('1');
  expect(remoteHas(BRANCH), 'finishing did not push').toBe(false);

  await sendButton(page).click();
  const dialog = page.getByRole('dialog', { name: d['push.dialog.title'] });
  await expect(dialog).toContainText(BRANCH);
  await expect(dialog.locator('.finish-push-warning')).toHaveCount(0);
  await dialog.getByRole('button', { name: d['confirm.cancel'] }).click();
  await expect(dialog).toHaveCount(0);
  expect(pushes).toEqual([]);
  expect(remoteHas(BRANCH), 'cancelling did not push').toBe(false);

  await sendButton(page).click();
  await dialog.getByRole('button', { name: d['push.dialog.confirm'], exact: true }).click();
  await expect(page.getByText(say('push.sent', { branch: BRANCH }))).toBeVisible();
  expect(pushes).toEqual(['POST']);
  expect(repo.sent(BRANCH)).toBe(git(repo.root, repo.env, 'rev-parse', 'HEAD'));
  expect(repo.sent('main'), 'main did not move').toBe(mainBefore);
  const link = page.getByRole('link', { name: d['push.pr'] });
  await expect(link).toHaveAttribute('href', `https://github.com/someone/blog/compare/${encodeURIComponent(BRANCH)}?expand=1`);
  await expect(link).toHaveAttribute('target', '_blank');
  await expect(link).toHaveAttribute('rel', 'noopener noreferrer');
  await expect(page.locator('.git-result'), 'the “nothing was pushed” line is gone once it is not true').toHaveCount(0);
  expect(errors).toEqual([]);
});

test('sending to main warns first, and an optional commit message goes into the commit', async ({ page }) => {
  await start(page, 'main');
  const before = repo.sent();
  await edit(page);
  await page.getByText(d['commit.note.summary']).click();
  await page.getByRole('textbox', { name: d['commit.note.summary'] }).fill('終電の話に一行足す');
  await finishButton(page).click();
  await page.locator('dialog[open]').getByRole('button', { name: '編集を完了' }).click();
  await expect(sendButton(page)).toBeVisible();
  expect(git(repo.root, repo.env, 'log', '-1', '--format=%s')).toBe('終電の話に一行足す');
  await sendButton(page).click();
  const dialog = page.getByRole('dialog', { name: d['push.dialog.title'] });
  await expect(dialog.getByRole('alert')).toHaveText(say('push.dialog.warning', { branch: 'main' }));
  const confirm = dialog.getByRole('button', { name: say('push.dialog.confirmDefault', { branch: 'main' }) });
  await expect(confirm).toHaveClass(/btn-danger/);
  await expect(dialog.getByRole('button', { name: d['confirm.cancel'] })).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  expect(repo.sent(), 'Escape did not push').toBe(before);
  await sendButton(page).click();
  await confirm.click();
  await expect(page.getByText(say('push.sent', { branch: 'main' }))).toBeVisible();
  expect(repo.sent()).toBe(git(repo.root, repo.env, 'rev-parse', 'HEAD'));
  await expect(page.getByRole('link', { name: d['push.pr'] })).toHaveCount(0);
  expect(errors).toEqual([]);
});

test('a branch switched while the dialog is open is not sent, and a failed push keeps the finish', async ({ page }) => {
  await start(page, 'main');
  await edit(page);
  await finishButton(page).click();
  await page.locator('dialog[open]').getByRole('button', { name: '編集を完了' }).click();
  await sendButton(page).click();
  const before = repo.sent();
  git(repo.root, repo.env, 'switch', '-qc', 'switched-elsewhere');
  const dialog = page.getByRole('dialog', { name: d['push.dialog.title'] });
  await dialog.locator('.btn-danger').click();
  await expect(page.getByText(d['push.fail.branchChanged'])).toBeVisible();
  expect(repo.refs()).toEqual(['refs/heads/main']);
  expect(repo.sent()).toBe(before);
  // The row now names the branch that is checked out, and a failure to reach the remote says what is still safe.
  await expect(page.locator('.finish-push code').first()).toHaveText('switched-elsewhere');
  await repo.offline('git@github.com: Permission denied (publickey).');
  await sendButton(page).click();
  await dialog.getByRole('button', { name: d['push.dialog.confirm'], exact: true }).click();
  await expect(page.getByText(d['push.fail.auth'])).toBeVisible();
  await expect(page.getByText(d['push.fail.kept'])).toBeVisible();
  await expect(page.locator('.finish-push-failed code')).toHaveText('git push -u origin HEAD');
  // After a reload the finished screen still offers to send.
  await page.reload();
  await expect(sendButton(page)).toBeVisible();
});

test('edited article info and the writer’s commit message arrive at the remote in one commit', async ({ page }) => {
  const article = (title: string) => `---\ntitle: "${title}"\ndraft: true # まだ\n---\n\n# 終電の設計\n\n初稿。\n`;
  await start(page, BRANCH, { [POST]: article('終電の設計') });
  const before = git(repo.root, repo.env, 'rev-parse', 'HEAD');
  const drawer = page.locator('.editor-shell .fm');
  // The placeholder line shown while the fields load is a span; wait for the button.
  await drawer.locator('button.fm-toggle').click();
  await drawer.getByRole('textbox', { name: 'タイトル' }).fill('終電の設計（改）');
  await page.getByText(d['commit.note.summary']).click();
  await page.getByRole('textbox', { name: d['commit.note.summary'] }).fill('題を直す');
  await finishButton(page).click();
  await page.locator('dialog[open]').getByRole('button', { name: '編集を完了' }).click();
  await expect(sendButton(page)).toBeVisible();
  if (EVIDENCE) await page.screenshot({ path: path.join(EVIDENCE, 'finish-with-article-info.png'), animations: 'disabled' });
  expect(git(repo.root, repo.env, 'rev-list', '--count', `${before}..HEAD`)).toBe('1');
  expect(remoteHas(BRANCH), 'finishing did not push').toBe(false);

  await sendButton(page).click();
  await confirmDialog(page).getByRole('button', { name: d['push.dialog.confirm'], exact: true }).click();
  await expect(page.getByText(say('push.sent', { branch: BRANCH }))).toBeVisible();
  const remote = (...args: string[]) => git(repo.remote, repo.env, ...args);
  expect(remote('log', '-1', '--format=%s', BRANCH)).toBe('題を直す');
  expect(remote('show', `${BRANCH}:${POST}`)).toBe(article('終電の設計（改）').trimEnd());
  expect(errors).toEqual([]);
});

const switcherItem = (page: Page) => page.getByRole('dialog', { name: d['switcher.title'] }).locator(':scope > button[aria-current="true"]');

// Every article of a plain run has the id `text`, so opening “another” one can be a load of the same id.
test('opening the same id again drops the old outcome and the open dialog, and shows what is unsent now', async ({ page }) => {
  await withSecondVersion(page);
  await start(page, BRANCH);
  await edit(page);
  await finishButton(page).click();
  await page.locator('dialog[open]').getByRole('button', { name: '編集を完了' }).click();
  await repo.offline('git@github.com: Permission denied (publickey).');
  await sendButton(page).click();
  await confirmDialog(page).getByRole('button', { name: d['push.dialog.confirm'], exact: true }).click();
  await expect(page.getByText(d['push.fail.auth'])).toBeVisible();

  git(repo.root, repo.env, 'switch', '-qc', 'second-branch');
  await page.locator('button.doc-title').click();
  await switcherItem(page).click();
  await expect(page.locator('.finish-push code').first()).toHaveText('second-branch');
  await expect(page.locator('.finish-push-failed')).toHaveCount(0);

  // The dialog is modal, so a person cannot reach the switcher behind it; the clicks are dispatched to force that load.
  await sendButton(page).click();
  await expect(confirmDialog(page)).toContainText('second-branch');
  git(repo.root, repo.env, 'switch', '-qc', 'third-branch');
  await page.route('**/api/drafts/text', async route => {
    const response = await route.fetch();
    await route.fulfill({ response, headers: { ...response.headers(), 'x-editor-workspace': 'another-place' } });
  });
  await page.locator('button.doc-title').dispatchEvent('click');
  await page.locator('.switcher > button[aria-current="true"]').dispatchEvent('click');
  await expect(page.locator('.finish-push code').first()).toHaveText('third-branch');
  await expect(confirmDialog(page)).toHaveCount(0);
});

// A run of two articles, answered here: the editor keeps one screen across them, so a late answer can reach the second one.
test('a push that answers after another article was opened leaves that article’s commit line alone', async ({ page }) => {
  let release!: () => void, answered!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const done = new Promise<void>(resolve => { answered = resolve; });
  const item = (id: string) => ({ id, title: `記事 ${id}`, medium: 'blog', version: 1 });
  await page.route('**/r/*/api/targets', route => route.fulfill({ json: ['a', 'b'].map(item) }));
  await page.route('**/r/*/api/drafts/**', route => {
    const [, id, action] = /drafts\/([^/?]+)(?:\/([^/?]+))?/.exec(route.request().url())!;
    if (action === 'finish') return route.fulfill({ json: { changedBlocks: 1, writeBack: { written: true, git: { committed: true, sha: `sha-${id}`, branch: `branch-${id}`, ahead: 1, isDefaultBranch: false, canPush: true } } } });
    if (action === 'frontmatter') return route.fulfill({ json: { status: 'none', fields: [], revision: 'f1', finished: false } });
    if (action) return route.fulfill({ json: { status: 'off', decisions: [] } });
    if (route.request().method() === 'PUT') return route.fulfill({ json: { revision: 'r2' } });
    return route.fulfill({ json: { target: item(id), sourceMarkdown: '初稿。\n', state: { markdown: '初稿。\n', notes: [] }, revision: 'r1', finished: false, commitNote: true } });
  });
  await page.route('**/api/git/push', async route => {
    await held;
    await route.fulfill({ json: { pushed: true, branch: 'branch-a', compareUrl: null } });
    answered();
  });
  await start(page, BRANCH);
  await finishButton(page).click();
  await page.locator('dialog[open]').getByRole('button', { name: '編集を完了' }).click();
  await sendButton(page).click();
  await confirmDialog(page).getByRole('button', { name: d['push.dialog.confirm'], exact: true }).click();
  await expect(confirmDialog(page)).toHaveAttribute('aria-busy', 'true');
  await page.locator('button.doc-title').dispatchEvent('click');
  await page.locator('.switcher > button', { hasText: '記事 b' }).dispatchEvent('click');
  await finishButton(page).click();
  await page.locator('dialog[open]').getByRole('button', { name: '編集を完了' }).click();
  await expect(page.locator('.git-result')).toContainText('sha-b');
  const response = page.waitForResponse('**/api/git/push');
  release();
  await done;
  await (await response).finished();
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  await expect(page.locator('.git-result')).toContainText('sha-b');
  await expect(page.locator('.finish-push code').first()).toHaveText('branch-b');
});

// The branch already has an unsent commit, so the send is still offered when this article's own commit fails.
test('a commit that failed stays on screen after an earlier unsent commit is pushed', async ({ page }) => {
  await start(page, BRANCH);
  git(repo.root, repo.env, 'commit', '-q', '--allow-empty', '-m', 'earlier, not sent');
  const earlier = git(repo.root, repo.env, 'rev-parse', 'HEAD');
  await writeFile(path.join(repo.root, '.git', 'hooks', 'pre-commit'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  await edit(page);
  await finishButton(page).click();
  await page.locator('dialog[open]').getByRole('button', { name: '編集を完了' }).click();
  const failed = page.locator('.git-result[data-committed="false"]');
  await expect(failed).toBeVisible();
  expect(git(repo.root, repo.env, 'rev-parse', 'HEAD'), 'this article was not committed').toBe(earlier);
  await sendButton(page).click();
  await confirmDialog(page).getByRole('button', { name: d['push.dialog.confirm'], exact: true }).click();
  await expect(page.getByText(say('push.sent', { branch: BRANCH }))).toBeVisible();
  expect(repo.sent(BRANCH), 'only the earlier commit was sent').toBe(earlier);
  await expect(failed).toBeVisible();
});

test('loading an article again folds the commit message away', async ({ page }) => {
  await withSecondVersion(page);
  await start(page, BRANCH);
  const note = page.locator('.commit-note');
  await note.locator('summary').click();
  await expect(note).toHaveAttribute('open', '');
  await page.locator('button.doc-title').click();
  await switcherItem(page).click();
  await expect(note).not.toHaveAttribute('open');
});

async function inspect(page: Page, name: string) {
  const wide = await page.evaluate(() => [document.documentElement, ...document.querySelectorAll('.completion, .finish-push, .commit-note, .confirm-dialog, .confirm-box')]
    .filter(el => el.scrollWidth > el.clientWidth + 1 || el.getBoundingClientRect().right > window.innerWidth + 1).map(el => el.className || el.tagName));
  expect(wide, `${name}: runs off the side`).toEqual([]);
  const text = await page.evaluate(() => document.body.innerText);
  expect(text.includes(repo.tmp) || /\/Users\/|\/private\/|\/var\/folders\//.test(text), `${name}: shows a path`).toBe(false);
  expect(errors, `${name}: console errors`).toEqual([]);
  if (EVIDENCE) await page.screenshot({ path: path.join(EVIDENCE, `${name}.png`), animations: 'disabled' });
}

for (const [width, height] of [[1440, 900], [820, 1180], [390, 844]]) {
  for (const colorScheme of ['light', 'dark'] as const) {
    test(`the push screens hold at ${width}x${height} in ${colorScheme}`, async ({ page }) => {
      const tag = `${width}x${height}-${colorScheme}`;
      await page.setViewportSize({ width, height });
      await page.emulateMedia({ colorScheme });
      await start(page, BRANCH);
      await page.getByText(d['commit.note.summary']).click();
      await page.locator('.commit-note').scrollIntoViewIfNeeded();
      await inspect(page, `1-editor-note-${tag}`);
      await edit(page);
      await finishButton(page).click();
      await page.locator('dialog[open]').getByRole('button', { name: '編集を完了' }).click();
      await expect(sendButton(page)).toBeVisible();
      await inspect(page, `2-finish-${tag}`);
      await sendButton(page).click();
      await expect(page.getByRole('dialog')).toBeVisible();
      await inspect(page, `3-confirm-branch-${tag}`);
      await page.getByRole('dialog').getByRole('button', { name: d['push.dialog.confirm'], exact: true }).click();
      await expect(page.getByRole('link', { name: d['push.pr'] })).toBeVisible();
      await inspect(page, `4-sent-pr-${tag}`);
      git(repo.root, repo.env, 'switch', '-q', 'main');
      git(repo.root, repo.env, 'commit', '-q', '--allow-empty', '-m', 'on main');
      await page.reload();
      await sendButton(page).click();
      await expect(page.getByRole('dialog').getByRole('alert')).toBeVisible();
      await inspect(page, `5-confirm-main-${tag}`);
      await repo.offline('ssh: Could not resolve hostname github.com');
      await page.getByRole('dialog').locator('.btn-danger').click();
      await expect(page.getByText(d['push.fail.network'])).toBeVisible();
      await inspect(page, `6-failed-${tag}`);
    });
  }
}
