import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import http from 'node:http';
import { cp, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  deriveCatalogId,
  openStore,
  sha256Hex,
  upsertCopyShot,
  upsertWebhookEndpoint,
  workspaceKeyFor,
} from '@wle/core';
import { createAccessVerifier } from '../access.mjs';
import { createEditorServer } from '../server.mjs';
import { testSecrets } from './fixtures/secret-store.mjs';

const execFileAsync = promisify(execFile);
const FIXTURES = path.resolve(import.meta.dirname, '../../../packages/store/test/fixtures/copy');

// Minimal valid 1x1 transparent PNG (67 bytes)
const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
  'base64',
);

const TEAM = 'team.cloudflareaccess.com';
const AUD = 'aud-copy-test';
const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'k1', alg: 'RS256' };
const b64 = (v) => Buffer.from(JSON.stringify(v)).toString('base64url');
function makeAccessJwt(claims = {}) {
  const now = Math.floor(Date.now() / 1000);
  const h = b64({ alg: 'RS256', kid: 'k1' });
  const p = b64({
    iss: `https://${TEAM}`,
    aud: [AUD],
    sub: 'user-owner',
    email: 'owner@example.com',
    type: 'app',
    iat: now,
    exp: now + 600,
    ...claims,
  });
  return `${h}.${p}.${sign('RSA-SHA256', Buffer.from(`${h}.${p}`), privateKey).toString('base64url')}`;
}
const makeVerifier = () => createAccessVerifier({
  teamDomain: TEAM,
  audience: AUD,
  emails: ['owner@example.com'],
  fetchKeys: async () => ({ keys: [jwk] }),
});

async function git(cwd, args) {
  const { stdout } = await execFileAsync('git', args, {
    cwd,
    env: {
      ...process.env,
      GIT_TERMINAL_PROMPT: '0',
      GIT_AUTHOR_NAME: 'Test Author',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test Author',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
  });
  return stdout.trim();
}

function rawHttp(port, method, reqPath, headers = {}, body = undefined) {
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: '127.0.0.1', port, path: reqPath, method, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const buf = Buffer.concat(chunks);
        let json = null;
        try { json = JSON.parse(buf.toString('utf8')); } catch {}
        resolve({ status: res.statusCode, headers: res.headers, body: buf, text: buf.toString('utf8'), json });
      });
    });
    req.on('error', reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

async function setupCopyEnv(t, { mode = 'cms', publicHost = null, desktopToken = null, withGitRemote = true } = {}) {
  const tmp = await realpath(await mkdtemp(path.join(os.tmpdir(), 'bragi-copy-api-')));
  const draftsRoot = path.join(tmp, 'drafts');
  const plainRoot = mode === 'desktop' ? path.join(tmp, 'vault') : null;
  const storeDir = path.join(tmp, 'state');
  const worktreeBaseDir = path.join(tmp, 'worktrees');
  const repoDir = path.join(tmp, 'sample-repo');
  const remoteDir = path.join(tmp, 'remote.git');
  const shotsDir = path.join(repoDir, 'docs', 'copy-shots');

  await mkdir(draftsRoot, { recursive: true });
  if (plainRoot) {
    await mkdir(plainRoot, { recursive: true });
    await writeFile(path.join(plainRoot, 'hello.md'), '# Hello\n\nBody.\n');
  }
  await mkdir(shotsDir, { recursive: true });
  await mkdir(path.join(repoDir, 'App'), { recursive: true });
  await cp(path.join(FIXTURES, 'sample-app.xcstrings'), path.join(repoDir, 'App', 'Localizable.xcstrings'));
  await writeFile(path.join(shotsDir, 'settings@ja-light.png'), TINY_PNG);
  await writeFile(path.join(shotsDir, 'fake.png'), 'not a png file at all\n');
  await writeFile(path.join(shotsDir, 'vector.svg'), '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
  const outsideFile = path.join(tmp, 'secret-outside.png');
  await writeFile(outsideFile, TINY_PNG);
  await symlink(outsideFile, path.join(shotsDir, 'linked.png'));

  if (withGitRemote) {
    await mkdir(remoteDir, { recursive: true });
    await git(remoteDir, ['init', '--bare', '--initial-branch=main']);
    await git(repoDir, ['init', '--initial-branch=main']);
    await git(repoDir, ['config', 'user.name', 'Test Author']);
    await git(repoDir, ['config', 'user.email', 'test@example.com']);
    await git(repoDir, ['config', 'commit.gpgsign', 'false']);
    await git(repoDir, ['config', 'core.autocrlf', 'false']);
    await git(repoDir, ['add', 'App/Localizable.xcstrings', 'docs/copy-shots/settings@ja-light.png']);
    await git(repoDir, ['commit', '-m', 'Initial copy catalog']);
    await git(repoDir, ['remote', 'add', 'origin', remoteDir]);
    await git(repoDir, ['push', '-u', 'origin', 'main']);
  }

  const ghCalls = [];
  const execGh = async (args, opts) => {
    ghCalls.push({ args, input: opts?.input });
    return { code: 0, stdout: 'https://github.com/example-org/sample-app/pull/101\n', stderr: '' };
  };

  const sentWebhooks = [];
  const webhookFetch = async (url, init) => {
    sentWebhooks.push({ url: String(url), headers: init.headers, body: JSON.parse(init.body) });
    return new Response(null, { status: 200 });
  };

  const mcpToken = randomBytes(24).toString('base64url');
  const copySources = [
    {
      id: 'sample-app',
      label: 'サンプル アプリ',
      adapter: 'xcstrings',
      repo: repoDir,
      files: ['App/Localizable.xcstrings'],
      screenshots: 'docs/copy-shots',
      locales: ['ja', 'en'],
      github: { owner: 'example-org', repo: 'sample-app', base: 'main' },
    },
  ];

  const server = await createEditorServer({
    draftsRoot,
    plainRoot,
    storeDir,
    port: 0,
    github: null,
    taskNotesDir: null,
    distill: null,
    desktopToken,
    publicHost,
    verifyAccess: publicHost ? makeVerifier() : null,
    webhookUrl: undefined,
    webhookFetch,
    secretStore: testSecrets(),
    outboxIntervalMs: 60_000,
    copySources,
    copyWorktreeBaseDir: worktreeBaseDir,
    copyExecGh: execGh,
    mcpToken,
  });

  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    await rm(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  const port = server.address().port;
  const host = `127.0.0.1:${port}`;
  const origin = `http://${host}`;
  const cookieHeader = desktopToken ? { cookie: `bragi_desktop=${desktopToken}` } : {};
  const catalogId = deriveCatalogId('sample-app', 'App/Localizable.xcstrings');

  const req = (method, urlPath, body, extraHeaders = {}) => {
    const isJson = body !== undefined;
    const headers = {
      host,
      ...cookieHeader,
      ...(method !== 'GET' ? { origin, 'content-type': 'application/json' } : {}),
      ...extraHeaders,
    };
    return rawHttp(port, method, urlPath, headers, isJson ? JSON.stringify(body) : undefined);
  };

  return {
    tmp, draftsRoot, plainRoot, storeDir, repoDir, remoteDir, worktreeBaseDir,
    server, port, host, origin, catalogId, mcpToken, ghCalls, sentWebhooks, req,
  };
}

function makeSnapshotPayload(sourceKey = 'site-web') {
  const litHash = sha256Hex('プロフィールと連絡先へ');
  return {
    source_key: sourceKey,
    repo_sha: '8d14070abcdef1234',
    author_agent: 'hermes-test',
    idempotency_key: 'snap-001',
    catalog: {
      schema: 'bragi.copy-catalog/1',
      label: 'example.dev',
      adapter: 'snapshot',
      source_language: 'ja',
      locales: ['ja'],
      base: {
        kind: 'snapshot',
        snapshot_id: '',
        repo_sha: '8d14070abcdef1234',
        submitted_by: 'hermes-test',
        submitted_at: '2026-12-12T00:00:00Z',
      },
      groups: [{ id: 'home', label: 'トップ', order: 0 }],
      entries: [
        {
          label: 'トップ・プロフィールへのリンク',
          group: 'home',
          locales: { ja: { unit: { value: 'プロフィールと連絡先へ', state: null, pointer: '' }, pointer: '' } },
          placeholders: [],
          sourceRef: {
            kind: 'code',
            file: 'src/pages/index.astro',
            line: 82,
            column: 10,
            end_line: 82,
            end_column: 21,
            literal_hash: litHash,
            context_before: '<span>',
            context_after: '</span>',
            quote: 'jsx_text',
          },
        },
      ],
    },
  };
}

test('copy-api: ID validation (400), unregistered catalog (404), Origin mismatch (403), and path non-exposure', async (t) => {
  const env = await setupCopyEnv(t, { mode: 'cms' });

  // Invalid catalogId -> 400
  assert.equal((await env.req('GET', '/api/copy/catalogs/not-a-valid-id')).status, 400);
  // Valid format but unregistered catalogId -> 404
  assert.equal((await env.req('GET', `/api/copy/catalogs/cat_${'0'.repeat(16)}`)).status, 404);
  // Invalid entryId -> 400
  assert.equal((await env.req('DELETE', `/api/copy/catalogs/${env.catalogId}/changes/bad-entry?locale=ja`)).status, 400);
  // Invalid shotId -> 400
  assert.equal((await env.req('GET', '/api/copy/shots/bad-shot')).status, 400);

  // Origin mismatch on write -> 403
  const badOrigin = await env.req('POST', `/api/copy/catalogs/${env.catalogId}/plan`, {}, { origin: 'http://evil.example' });
  assert.equal(badOrigin.status, 403);

  // Catalog listing never leaks absolute repo path
  const listRes = await env.req('GET', '/api/copy/catalogs');
  assert.equal(listRes.status, 200);
  assert.equal(listRes.json.catalogs.length, 1);
  assert.equal(listRes.json.catalogs[0].catalog_id, env.catalogId);
  assert.ok(!listRes.text.includes(env.repoDir), 'API must never expose absolute repo path');
});

test('copy-api: works in both CMS (plainRoot: null) and Desktop (plainRoot + desktopToken) modes', async (t) => {
  for (const mode of ['cms', 'desktop']) {
    const desktopToken = mode === 'desktop' ? randomBytes(18).toString('base64url') : null;
    const env = await setupCopyEnv(t, { mode, desktopToken, withGitRemote: false });

    if (desktopToken) {
      // Missing desktop cookie -> 403
      const noCookie = await rawHttp(env.port, 'GET', '/api/copy/catalogs', { host: env.host });
      assert.equal(noCookie.status, 403);
    }

    const list = await env.req('GET', '/api/copy/catalogs');
    assert.equal(list.status, 200, `mode=${mode}`);
    const cat = await env.req('GET', `/api/copy/catalogs/${env.catalogId}?query=Session&limit=5`);
    assert.equal(cat.status, 200, `mode=${mode}`);
    assert.ok(cat.json.catalog.entries.some((e) => e.label === 'Start Session'));
  }
});

test('copy-api: edit autosave, CAS 409, undo DELETE, meta PUT, blocking 422, confirmed guard, and PR submit E2E', async (t) => {
  const env = await setupCopyEnv(t, { mode: 'cms', publicHost: 'cms.example.dev' });

  const catRes = await env.req('GET', `/api/copy/catalogs/${env.catalogId}`);
  assert.equal(catRes.status, 200);
  const startEntry = catRes.json.catalog.entries.find((e) => e.label === 'Start Session');
  const stepEntry = catRes.json.catalog.entries.find((e) => e.label === 'Step %lld of 4');
  assert.ok(startEntry && stepEntry);

  // Meta update (sets maxChars -> triggers MAX_CHARS warning)
  const metaRes = await env.req('PUT', `/api/copy/catalogs/${env.catalogId}/meta/${startEntry.id}`, {
    group_id: 'onboarding',
    max_chars_json: JSON.stringify({ ja: 6 }),
    note: 'Short button label',
  });
  assert.equal(metaRes.status, 200);
  assert.equal(metaRes.json.meta.group_id, 'onboarding');

  // CAS mismatch -> 409
  const stalePut = await env.req('PUT', `/api/copy/catalogs/${env.catalogId}/changes`, {
    entry_id: startEntry.id,
    locale: 'ja',
    before: 'セッションを始める',
    after: '開始する',
    base_entry_hash: 'f'.repeat(64),
  });
  assert.equal(stalePut.status, 409);

  // Valid edit with MAX_CHARS warning (non-blocking)
  const editOk = await env.req('PUT', `/api/copy/catalogs/${env.catalogId}/changes`, {
    entry_id: startEntry.id,
    locale: 'ja',
    before: 'セッションを始める',
    after: 'セッションを開始する',
    base_entry_hash: startEntry.entry_hash,
  });
  assert.equal(editOk.status, 200);
  assert.equal(editOk.json.check.ok, true);
  assert.ok(editOk.json.check.warnings.some((w) => w.code === 'MAX_CHARS'));
  const changeSetId = editOk.json.change_set_id;

  // Edit with missing placeholder -> blocking diagnostic
  const editBlock = await env.req('PUT', `/api/copy/catalogs/${env.catalogId}/changes`, {
    entry_id: stepEntry.id,
    locale: 'ja',
    before: 'ステップ %lld / 4',
    after: 'ステップ / 4',
    base_entry_hash: stepEntry.entry_hash,
  });
  assert.equal(editBlock.status, 200);
  assert.equal(editBlock.json.check.ok, false);
  assert.ok(editBlock.json.check.blocking.some((b) => b.code === 'PH_MISSING'));

  // Submit with blocking diagnostic -> 422
  const blockedSubmit = await env.req('POST', `/api/copy/catalogs/${env.catalogId}/submit`, {
    change_set_id: changeSetId,
    mode: 'pr',
    branch: 'bragi/copy-blocked',
    title: 'Should be blocked',
    confirmed: true,
  });
  assert.equal(blockedSubmit.status, 422);
  assert.ok(blockedSubmit.json.blocking.length > 0);
  assert.equal(env.ghCalls.length, 0);

  // Undo the blocking change via DELETE
  const delRes = await env.req('DELETE', `/api/copy/catalogs/${env.catalogId}/changes/${stepEntry.id}?locale=ja`);
  assert.equal(delRes.status, 200);
  assert.equal(delRes.json.deleted, true);

  // Plan preview works without touching disk
  const diskBefore = await readFile(path.join(env.repoDir, 'App', 'Localizable.xcstrings'));
  const planRes = await env.req('POST', `/api/copy/catalogs/${env.catalogId}/plan`, {});
  assert.equal(planRes.status, 200);
  assert.equal(planRes.json.changed_count, 1);
  assert.equal(planRes.json.blocking_count, 0);
  assert.equal(planRes.json.can_submit, true);
  assert.deepEqual(await readFile(path.join(env.repoDir, 'App', 'Localizable.xcstrings')), diskBefore);

  // Submit without confirmed: true -> 403
  const unconfirmed = await env.req('POST', `/api/copy/catalogs/${env.catalogId}/submit`, {
    change_set_id: changeSetId,
    mode: 'pr',
    branch: 'bragi/copy-unconfirmed',
    title: 'No confirm',
    confirmed: false,
  });
  assert.equal(unconfirmed.status, 403);
  assert.equal(env.ghCalls.length, 0);

  // Submit via CMS publicHost with verified Cloudflare Access JWT -> 200 & PR created!
  const prSubmit = await rawHttp(
    env.port,
    'POST',
    `/api/copy/catalogs/${env.catalogId}/submit`,
    {
      host: 'cms.example.dev',
      origin: 'https://cms.example.dev',
      'content-type': 'application/json',
      'cf-access-jwt-assertion': makeAccessJwt(),
    },
    JSON.stringify({
      change_set_id: changeSetId,
      mode: 'pr',
      branch: 'bragi/copy-cms-pr1',
      title: 'copy: refine Start Session',
      confirmed: true,
    }),
  );
  assert.equal(prSubmit.status, 200, prSubmit.text);
  assert.equal(prSubmit.json.change_set.status, 'written_back');
  assert.equal(prSubmit.json.pr.url, 'https://github.com/example-org/sample-app/pull/101');
  assert.equal(env.ghCalls.length, 1);
  // Checkout file untouched
  assert.deepEqual(await readFile(path.join(env.repoDir, 'App', 'Localizable.xcstrings')), diskBefore);
});

test('copy-api: 3-way conflict blocks PR submit (409) and resolves via /conflicts and /conflicts/resolve', async (t) => {
  const env = await setupCopyEnv(t, { mode: 'cms' });
  const catRes = await env.req('GET', `/api/copy/catalogs/${env.catalogId}`);
  const startEntry = catRes.json.catalog.entries.find((e) => e.label === 'Start Session');

  // Author edits Start Session
  const editRes = await env.req('PUT', `/api/copy/catalogs/${env.catalogId}/changes`, {
    entry_id: startEntry.id,
    locale: 'ja',
    before: 'セッションを始める',
    after: '著者の文言',
    base_entry_hash: startEntry.entry_hash,
  });
  assert.equal(editRes.status, 200);
  const changeSetId = editRes.json.change_set_id;

  // Simulate upstream change pushed to origin/main from another clone
  const otherClone = path.join(env.tmp, 'other-clone');
  await git(env.tmp, ['clone', '-c', 'core.autocrlf=false', env.remoteDir, otherClone]);
  await git(otherClone, ['config', 'user.name', 'Other']);
  await git(otherClone, ['config', 'user.email', 'other@example.com']);
  await git(otherClone, ['config', 'commit.gpgsign', 'false']);
  await git(otherClone, ['config', 'core.autocrlf', 'false']);
  const otherFile = path.join(otherClone, 'App', 'Localizable.xcstrings');
  const raw = await readFile(otherFile, 'utf8');
  await writeFile(otherFile, raw.replace('セッションを始める', '外部の文言'));
  await git(otherClone, ['add', 'App/Localizable.xcstrings']);
  await git(otherClone, ['commit', '-m', 'Upstream edit']);
  await git(otherClone, ['push', 'origin', 'main']);

  // PR submit detects 3-way conflict -> 409
  const conflictSubmit = await env.req('POST', `/api/copy/catalogs/${env.catalogId}/submit`, {
    change_set_id: changeSetId,
    mode: 'pr',
    branch: 'bragi/copy-conflict',
    title: 'Conflict test',
    confirmed: true,
  });
  assert.equal(conflictSubmit.status, 409, conflictSubmit.text);
  assert.equal(conflictSubmit.json.conflicts.length, 1);
  assert.equal(conflictSubmit.json.conflicts[0].theirs, '外部の文言');
  assert.equal(conflictSubmit.json.conflicts[0].ours, '著者の文言');

  // GET /conflicts?ref=upstream lists the conflict
  const listConflicts = await env.req('GET', `/api/copy/catalogs/${env.catalogId}/conflicts?ref=upstream`);
  assert.equal(listConflicts.status, 200);
  assert.equal(listConflicts.json.conflicted, true);
  assert.equal(listConflicts.json.conflicts.length, 1);

  // Resolve manually -> updates draft change and allows submit
  const resolved = await env.req('POST', `/api/copy/catalogs/${env.catalogId}/conflicts/resolve`, {
    entry_id: startEntry.id,
    locale: 'ja',
    resolution: 'manual',
    merged_value: '統合した文言',
    ref: 'upstream',
  });
  assert.equal(resolved.status, 200, resolved.text);
  assert.equal(resolved.json.resolved, true);

  // Now PR submit succeeds!
  const okSubmit = await env.req('POST', `/api/copy/catalogs/${env.catalogId}/submit`, {
    change_set_id: changeSetId,
    mode: 'pr',
    branch: 'bragi/copy-resolved',
    title: 'Resolved copy',
    confirmed: true,
  });
  assert.equal(okSubmit.status, 200, okSubmit.text);
  assert.equal(okSubmit.json.change_set.status, 'written_back');
});

test('copy-api: POST /api/copy/snapshots enforces publicHost 403, Bearer 401, snapshot shots, and webhook copy.submitted enqueue', async (t) => {
  const env = await setupCopyEnv(t, { mode: 'cms', publicHost: 'cms.example.dev', withGitRemote: false });
  const payload = makeSnapshotPayload('site-web');

  // Public host MUST return 403 EVEN WITH valid Access JWT, valid Origin, AND valid Bearer token
  const pubSnap = await rawHttp(
    env.port,
    'POST',
    '/api/copy/snapshots',
    {
      host: 'cms.example.dev',
      origin: 'https://cms.example.dev',
      'content-type': 'application/json',
      'cf-access-jwt-assertion': makeAccessJwt(),
      authorization: `Bearer ${env.mcpToken}`,
    },
    JSON.stringify(payload),
  );
  assert.equal(pubSnap.status, 403, 'public host must reject POST /api/copy/snapshots with 403');

  // Loopback without Bearer token -> 401
  const noAuth = await rawHttp(
    env.port,
    'POST',
    '/api/copy/snapshots',
    { host: env.host, 'content-type': 'application/json' },
    JSON.stringify(payload),
  );
  assert.equal(noAuth.status, 401);

  // Loopback with SVG screenshot -> 415
  const svgSnap = await rawHttp(
    env.port,
    'POST',
    '/api/copy/snapshots',
    { host: env.host, 'content-type': 'application/json', authorization: `Bearer ${env.mcpToken}` },
    JSON.stringify({
      ...payload,
      idempotency_key: 'snap-svg',
      screenshots: [{ mime: 'image/svg+xml', base64: Buffer.from('<svg></svg>').toString('base64') }],
    }),
  );
  assert.equal(svgSnap.status, 415);

  // Loopback with spoofed PNG screenshot -> 415
  const fakeSnap = await rawHttp(
    env.port,
    'POST',
    '/api/copy/snapshots',
    { host: env.host, 'content-type': 'application/json', authorization: `Bearer ${env.mcpToken}` },
    JSON.stringify({
      ...payload,
      idempotency_key: 'snap-fake',
      screenshots: [{ mime: 'image/png', base64: Buffer.from('plain text masquerading as png').toString('base64') }],
    }),
  );
  assert.equal(fakeSnap.status, 415);

  // Loopback with valid Bearer token + valid PNG screenshot -> 200
  const okSnap = await rawHttp(
    env.port,
    'POST',
    '/api/copy/snapshots',
    { host: env.host, 'content-type': 'application/json', authorization: `Bearer ${env.mcpToken}` },
    JSON.stringify({
      ...payload,
      screenshots: [{ shot_ref: 'home', mime: 'image/png', base64: TINY_PNG.toString('base64') }],
    }),
  );
  assert.equal(okSnap.status, 200, okSnap.text);
  assert.equal(okSnap.json.created, true);
  const snapCatalogId = okSnap.json.catalog_id;
  assert.equal(snapCatalogId, deriveCatalogId('site-web', 'snapshot'));
  assert.equal(okSnap.json.shots.length, 1);
  const snapShotId = okSnap.json.shots[0].shot_id;

  // Idempotent retry returns created: false; different payload with same key returns 409
  const retrySnap = await rawHttp(
    env.port,
    'POST',
    '/api/copy/snapshots',
    { host: env.host, 'content-type': 'application/json', authorization: `Bearer ${env.mcpToken}` },
    JSON.stringify(payload),
  );
  assert.equal(retrySnap.status, 200);
  assert.equal(retrySnap.json.created, false);
  const conflictSnap = await rawHttp(
    env.port,
    'POST',
    '/api/copy/snapshots',
    { host: env.host, 'content-type': 'application/json', authorization: `Bearer ${env.mcpToken}` },
    JSON.stringify({ ...payload, repo_sha: 'deadbeef12345678' }),
  );
  assert.equal(conflictSnap.status, 409);

  // Serve snapshot screenshot with security headers
  const shotRes = await env.req('GET', `/api/copy/shots/${snapShotId}`);
  assert.equal(shotRes.status, 200);
  assert.equal(shotRes.headers['content-type'], 'image/png');
  assert.equal(shotRes.headers['x-content-type-options'], 'nosniff');
  assert.equal(shotRes.headers['content-security-policy'], "default-src 'none'; img-src 'self'");
  assert.equal(shotRes.headers['cache-control'], 'private, max-age=300');
  assert.deepEqual(shotRes.body, TINY_PNG);

  // Register a webhook endpoint subscribing to copy.submitted
  const wh = await env.req('POST', '/api/webhooks', {
    name: 'hermes-copy',
    url: 'http://127.0.0.1:9999/hooks/copy',
    signingSecret: randomBytes(16).toString('hex'),
    eventTypes: ['copy.submitted'],
  });
  assert.equal(wh.status, 200, wh.text);

  // Edit snapshot entry & submit via webhook mode
  const snapCat = await env.req('GET', `/api/copy/catalogs/${snapCatalogId}`);
  assert.equal(snapCat.status, 200);
  const entry = snapCat.json.catalog.entries[0];
  const edited = await env.req('PUT', `/api/copy/catalogs/${snapCatalogId}/changes`, {
    entry_id: entry.id,
    locale: 'ja',
    before: 'プロフィールと連絡先へ',
    after: 'プロフィールと連絡先',
    base_entry_hash: entry.entry_hash,
  });
  assert.equal(edited.status, 200);

  const sub = await env.req('POST', `/api/copy/catalogs/${snapCatalogId}/submit`, {
    change_set_id: edited.json.change_set_id,
    mode: 'webhook',
    note: 'Tidy link wording',
    confirmed: true,
  });
  assert.equal(sub.status, 200, sub.text);
  assert.equal(sub.json.change_set.status, 'submitted');
  assert.equal(sub.json.webhook.enqueued.length, 1);

  // Wait briefly for outbox delivery and verify envelope
  const deadline = Date.now() + 3000;
  while (env.sentWebhooks.length === 0 && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.equal(env.sentWebhooks.length, 1);
  assert.equal(env.sentWebhooks[0].body.event, 'copy.submitted');
  assert.equal(env.sentWebhooks[0].body.doc_id, snapCatalogId);
  assert.equal(env.sentWebhooks[0].body.data.changes.length, 1);
  assert.equal(env.sentWebhooks[0].body.data.changes[0].after, 'プロフィールと連絡先');
  assert.equal(env.sentWebhooks[0].body.data.truncated, false);
});

test('copy-api: GET /api/copy/shots/:shotId enforces symlink rejection, SVG rejection (415), and magic-number mismatch (415)', async (t) => {
  const env = await setupCopyEnv(t, { mode: 'cms', withGitRemote: false });

  // Open the server's store to register repo shots (valid, symlink, svg, fake png)
  await env.req('GET', '/api/copy/catalogs'); // ensures store is open
  const wsKey = workspaceKeyFor(await realpath(env.draftsRoot));
  const validShotId = `shot_${sha256Hex(TINY_PNG).slice(0, 16)}`;
  const symlinkShotId = `shot_${'a'.repeat(16)}`;
  const fakePngShotId = `shot_${'b'.repeat(16)}`;
  const svgShotId = `shot_${'c'.repeat(16)}`;

  const store = openStore({ stateDir: env.storeDir, workspaceKey: wsKey });
  try {
    upsertCopyShot(store, {
      shot_id: validShotId,
      catalog_id: env.catalogId,
      origin: 'repo',
      rel_path: 'settings@ja-light.png',
      mime: 'image/png',
      byte_size: TINY_PNG.byteLength,
      sha256: sha256Hex(TINY_PNG),
    });
    upsertCopyShot(store, {
      shot_id: symlinkShotId,
      catalog_id: env.catalogId,
      origin: 'repo',
      rel_path: 'linked.png',
      mime: 'image/png',
      byte_size: TINY_PNG.byteLength,
      sha256: sha256Hex(TINY_PNG),
    });
    upsertCopyShot(store, {
      shot_id: fakePngShotId,
      catalog_id: env.catalogId,
      origin: 'repo',
      rel_path: 'fake.png',
      mime: 'image/png',
      byte_size: 22,
      sha256: sha256Hex('not a png file at all\n'),
    });
    // Insert SVG shot directly into DB (bypassing upsertCopyShot mime check to prove HTTP layer rejects SVG extension/bytes)
    upsertCopyShot(store, {
      shot_id: svgShotId,
      catalog_id: env.catalogId,
      origin: 'repo',
      rel_path: 'vector.svg',
      mime: 'image/png',
      byte_size: 64,
      sha256: sha256Hex('<svg/>'),
    });
  } finally {
    store.close();
  }

  // Valid PNG -> 200 with full §5.3 headers
  const ok = await env.req('GET', `/api/copy/shots/${validShotId}`);
  assert.equal(ok.status, 200, ok.text);
  assert.equal(ok.headers['content-type'], 'image/png');
  assert.equal(ok.headers['x-content-type-options'], 'nosniff');
  assert.equal(ok.headers['content-security-policy'], "default-src 'none'; img-src 'self'");
  assert.equal(ok.headers['cache-control'], 'private, max-age=300');
  assert.equal(ok.headers['content-disposition'], 'inline');
  assert.deepEqual(ok.body, TINY_PNG);

  // Symlink shot -> rejected (400/403)
  const sym = await env.req('GET', `/api/copy/shots/${symlinkShotId}`);
  assert.ok(sym.status === 400 || sym.status === 403, `expected symlink rejection, got ${sym.status}`);

  // Spoofed PNG (text bytes with .png extension) -> 415
  const fake = await env.req('GET', `/api/copy/shots/${fakePngShotId}`);
  assert.equal(fake.status, 415, `expected 415 for spoofed PNG, got ${fake.status}`);

  // SVG file -> 415
  const svg = await env.req('GET', `/api/copy/shots/${svgShotId}`);
  assert.equal(svg.status, 415, `expected 415 for SVG, got ${svg.status}`);

  // Missing shot -> 404 without creating copy-shots dir on GET
  const missingShot = await env.req('GET', `/api/copy/shots/shot_${'9'.repeat(16)}`);
  assert.equal(missingShot.status, 404);
});

test('copy-api: GET /api/copy/catalogs/:id exposes safe basename name on shots without leaking rel_path or slashes', async (t) => {
  const env = await setupCopyEnv(t, { mode: 'cms', withGitRemote: false });
  await env.req('GET', '/api/copy/catalogs');
  const wsKey = workspaceKeyFor(await realpath(env.draftsRoot));
  const nestedShotId = `shot_${'d'.repeat(16)}`;
  const flatShotId = `shot_${'e'.repeat(16)}`;
  const snapShotId = `shot_${'f'.repeat(16)}`;

  const store = openStore({ stateDir: env.storeDir, workspaceKey: wsKey });
  try {
    upsertCopyShot(store, {
      shot_id: nestedShotId,
      catalog_id: env.catalogId,
      origin: 'repo',
      rel_path: 'iphone/v2/settings@en-dark.png',
      mime: 'image/png',
      byte_size: TINY_PNG.byteLength,
      sha256: sha256Hex(TINY_PNG),
    });
    upsertCopyShot(store, {
      shot_id: flatShotId,
      catalog_id: env.catalogId,
      origin: 'repo',
      rel_path: 'settings@ja-light.png',
      mime: 'image/png',
      byte_size: TINY_PNG.byteLength,
      sha256: sha256Hex(TINY_PNG),
    });
    upsertCopyShot(store, {
      shot_id: snapShotId,
      catalog_id: env.catalogId,
      origin: 'snapshot',
      blob_ref: sha256Hex(TINY_PNG),
      mime: 'image/png',
      byte_size: TINY_PNG.byteLength,
      sha256: sha256Hex(TINY_PNG),
    });
  } finally {
    store.close();
  }

  const res = await env.req('GET', `/api/copy/catalogs/${env.catalogId}`);
  assert.equal(res.status, 200);
  const byId = new Map(res.json.shots.map((s) => [s.shot_id, s]));
  assert.equal(byId.get(nestedShotId)?.name, 'settings@en-dark.png');
  assert.equal(byId.get(flatShotId)?.name, 'settings@ja-light.png');
  assert.equal(byId.get(snapShotId)?.name, null);
  for (const s of res.json.shots) {
    assert.equal('rel_path' in s, false, 'rel_path must not be exposed');
    if (s.name !== null) {
      assert.equal(/[\\/]/.test(s.name), false, `shot name must never contain path separators: ${s.name}`);
    }
  }
});

test('copy-api: conflicts/resolve supports adopt_external and keep_author, and webhook truncates payloads > 256 KiB', async (t) => {
  const env = await setupCopyEnv(t, { mode: 'cms', withGitRemote: false });
  const catRes = await env.req('GET', `/api/copy/catalogs/${env.catalogId}`);
  const startEntry = catRes.json.catalog.entries.find((e) => e.label === 'Start Session');
  const openEntry = catRes.json.catalog.entries.find((e) => e.label === 'Open in App/Library');
  assert.ok(startEntry && openEntry);

  // Edit two entries
  const e1 = await env.req('PUT', `/api/copy/catalogs/${env.catalogId}/changes`, {
    entry_id: startEntry.id, locale: 'ja', before: 'セッションを始める', after: '著者案1', base_entry_hash: startEntry.entry_hash,
  });
  assert.equal(e1.status, 200);
  const e2 = await env.req('PUT', `/api/copy/catalogs/${env.catalogId}/changes`, {
    entry_id: openEntry.id, locale: 'ja', before: 'アプリ/ライブラリで開く', after: '著者案2', base_entry_hash: openEntry.entry_hash,
  });
  assert.equal(e2.status, 200);

  // Modify both on disk to trigger local 3-way conflicts
  const filePath = path.join(env.repoDir, 'App', 'Localizable.xcstrings');
  const raw = await readFile(filePath, 'utf8');
  await writeFile(
    filePath,
    raw.replace('セッションを始める', '外部案1').replace('アプリ/ライブラリで開く', '外部案2'),
  );

  const c1 = await env.req('GET', `/api/copy/catalogs/${env.catalogId}/conflicts`);
  assert.equal(c1.status, 200);
  assert.equal(c1.json.conflicts.length, 2);

  // Resolve one with adopt_external and one with keep_author
  const r = await env.req('POST', `/api/copy/catalogs/${env.catalogId}/conflicts/resolve`, {
    resolutions: [
      { entry_id: startEntry.id, locale: 'ja', resolution: 'adopt_external' },
      { entry_id: openEntry.id, locale: 'ja', resolution: 'keep_author' },
    ],
  });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.remaining_conflicts.length, 0);

  // Verify snapshot webhook truncation (>256 KiB -> truncated: true, <=200 changes)
  const bigEntries = [];
  for (let i = 0; i < 210; i++) {
    const val = `初期文言-${i}`;
    bigEntries.push({
      label: `Entry ${i}`,
      group: 'bulk',
      locales: { ja: { unit: { value: val, state: null, pointer: '' }, pointer: '' } },
      placeholders: [],
      sourceRef: {
        kind: 'code',
        file: `src/page-${i}.astro`,
        line: i + 1,
        column: 1,
        end_line: i + 1,
        end_column: 20,
        literal_hash: sha256Hex(val),
        context_before: 'x'.repeat(200),
        context_after: 'y'.repeat(200),
        quote: 'jsx_text',
      },
    });
  }
  const bigSnap = await rawHttp(
    env.port,
    'POST',
    '/api/copy/snapshots',
    { host: env.host, 'content-type': 'application/json', authorization: `Bearer ${env.mcpToken}` },
    JSON.stringify({
      source_key: 'bulk-site',
      repo_sha: '1234567890abcdef',
      author_agent: 'hermes-test',
      idempotency_key: 'bulk-snap-1',
      catalog: {
        schema: 'bragi.copy-catalog/1',
        label: 'bulk.dev',
        adapter: 'snapshot',
        source_language: 'ja',
        locales: ['ja'],
        base: { kind: 'snapshot', snapshot_id: '', repo_sha: '1234567890abcdef', submitted_by: 'hermes-test', submitted_at: '2026-12-12T00:00:00Z' },
        groups: [{ id: 'bulk', label: '一括', order: 0 }],
        entries: bigEntries,
      },
    }),
  );
  assert.equal(bigSnap.status, 200, bigSnap.text);
  const bulkCatalogId = bigSnap.json.catalog_id;

  const wh = await env.req('POST', '/api/webhooks', {
    name: 'bulk-hook',
    url: 'http://127.0.0.1:9999/hooks/bulk',
    signingSecret: randomBytes(16).toString('hex'),
    eventTypes: ['copy.submitted'],
  });
  assert.equal(wh.status, 200);

  const bulkCat = await env.req('GET', `/api/copy/catalogs/${bulkCatalogId}?limit=250`);
  assert.equal(bulkCat.status, 200);
  const longAfter = 'あ'.repeat(500);
  let bulkCsId = null;
  for (const entry of bulkCat.json.catalog.entries) {
    const put = await env.req('PUT', `/api/copy/catalogs/${bulkCatalogId}/changes`, {
      entry_id: entry.id,
      locale: 'ja',
      before: entry.locales.ja.unit.value,
      after: longAfter,
      base_entry_hash: entry.entry_hash,
    });
    assert.equal(put.status, 200);
    bulkCsId = put.json.change_set_id;
  }

  const bulkSub = await env.req('POST', `/api/copy/catalogs/${bulkCatalogId}/submit`, {
    change_set_id: bulkCsId,
    mode: 'webhook',
    confirmed: true,
  });
  assert.equal(bulkSub.status, 200, bulkSub.text);
  assert.equal(bulkSub.json.truncated, true);
  assert.equal(bulkSub.json.webhook.enqueued.length, 1);
  const deadline = Date.now() + 3000;
  while (env.sentWebhooks.length === 0 && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.equal(env.sentWebhooks.length, 1);
  assert.equal(env.sentWebhooks[0].body.data.truncated, true);
  assert.ok(env.sentWebhooks[0].body.data.changes.length <= 200);
  assert.equal(env.sentWebhooks[0].body.data.fetch_full_changes.tool, 'get_copy_changes');
});

test('copy-api: PR #144 gate regressions (PUT /changes before validation, keep_author without draft, branch/shot_rect validation, direct change_set lookup)', async (t) => {
  const env = await setupCopyEnv(t, { mode: 'cms', withGitRemote: false });
  const catRes = await env.req('GET', `/api/copy/catalogs/${env.catalogId}`);
  const startEntry = catRes.json.catalog.entries.find((e) => e.label === 'Start Session');
  const openEntry = catRes.json.catalog.entries.find((e) => e.label === 'Open in App/Library');
  assert.ok(startEntry && openEntry);

  // Blocker 1: tampered or mismatched `before` (including explicit null when value exists) -> 409 STALE_BASE_HASH
  const tamperedBefore = await env.req('PUT', `/api/copy/catalogs/${env.catalogId}/changes`, {
    entry_id: startEntry.id,
    locale: 'ja',
    before: '改ざんされた元値',
    after: '新しい値',
    base_entry_hash: startEntry.entry_hash,
  });
  assert.equal(tamperedBefore.status, 409);
  assert.equal(tamperedBefore.json.code, 'STALE_BASE_HASH');

  const nullBefore = await env.req('PUT', `/api/copy/catalogs/${env.catalogId}/changes`, {
    entry_id: startEntry.id,
    locale: 'ja',
    before: null,
    after: '新しい値',
    base_entry_hash: startEntry.entry_hash,
  });
  assert.equal(nullBefore.status, 409);
  assert.equal(nullBefore.json.code, 'STALE_BASE_HASH');

  // Omitting `before` derives the true server-side value (never stores null)
  const omittedBefore = await env.req('PUT', `/api/copy/catalogs/${env.catalogId}/changes`, {
    entry_id: startEntry.id,
    locale: 'ja',
    after: '初回編集',
    base_entry_hash: startEntry.entry_hash,
  });
  assert.equal(omittedBefore.status, 200, omittedBefore.text);
  assert.equal(omittedBefore.json.change.before_value, 'セッションを始める');

  // Re-editing the same cell preserves original `before_value`
  const reEdited = await env.req('PUT', `/api/copy/catalogs/${env.catalogId}/changes`, {
    entry_id: startEntry.id,
    locale: 'ja',
    before: 'セッションを始める',
    after: '二回目編集',
    base_entry_hash: startEntry.entry_hash,
  });
  assert.equal(reEdited.status, 200, reEdited.text);
  assert.equal(reEdited.json.change.before_value, 'セッションを始める');
  assert.equal(reEdited.json.change.after_value, '二回目編集');

  // Blocker 2: keep_author on an entry with NO existing draft change -> 409 (never writes empty string)
  const keepMissing = await env.req('POST', `/api/copy/catalogs/${env.catalogId}/conflicts/resolve`, {
    entry_id: openEntry.id,
    locale: 'ja',
    resolution: 'keep_author',
  });
  assert.equal(keepMissing.status, 409, `expected 409 when keep_author has no draft, got ${keepMissing.status}: ${keepMissing.text}`);
  const afterKeepMissing = await env.req('GET', `/api/copy/catalogs/${env.catalogId}`);
  assert.equal(afterKeepMissing.json.changes.some((c) => c.entry_id === openEntry.id), false, 'keep_author refusal must not create empty change');

  // Improvement 1: /submit validates body.branch at entry (main/master, leading -, bad chars, >200 chars -> 400)
  for (const badBranch of ['main', 'master', '-leading-dash', 'bad branch', 'a'.repeat(201)]) {
    const res = await env.req('POST', `/api/copy/catalogs/${env.catalogId}/submit`, {
      change_set_id: omittedBefore.json.change_set_id,
      mode: 'pr',
      branch: badBranch,
      confirmed: true,
    });
    assert.equal(res.status, 400, `branch "${badBranch}" must be rejected with 400, got ${res.status}`);
  }

  // Improvement 4: PUT /meta/:entryId validates shot_rect shape and coordinate ranges -> 400
  for (const badRect of [
    { x: -0.1, y: 0, w: 0.5, h: 0.5 },
    { x: 0.8, y: 0, w: 0.5, h: 0.5 },
    { x: 0, y: 0, w: 0, h: 0.5 },
    { foo: 'bar' },
    { [`shot_${'a'.repeat(16)}`]: { rect: [0, 0, 2, 0.5] } },
    { [`shot_${'a'.repeat(16)}`]: { rect: [0, 0, 0.2, 0.2], weight: 9999 } },
  ]) {
    const res = await env.req('PUT', `/api/copy/catalogs/${env.catalogId}/meta/${startEntry.id}`, {
      shotRect: badRect,
    });
    assert.equal(res.status, 400, `bad shotRect ${JSON.stringify(badRect)} must return 400, got ${res.status}`);
  }
  // Valid shot_rect forms succeed
  const okDirectRect = await env.req('PUT', `/api/copy/catalogs/${env.catalogId}/meta/${startEntry.id}`, {
    shotRect: { x: 0.1, y: 0.2, w: 0.4, h: 0.1 },
  });
  assert.equal(okDirectRect.status, 200, okDirectRect.text);
  const okMapRect = await env.req('PUT', `/api/copy/catalogs/${env.catalogId}/meta/${startEntry.id}`, {
    shotRect: { [`shot_${'a'.repeat(16)}`]: { rect: [0.1, 0.2, 0.4, 0.1], fill: [0.05, 0], em: 16, weight: 500 } },
  });
  assert.equal(okMapRect.status, 200, okMapRect.text);

  // Improvement 3: /submit resolves change_set_id directly by PK even when >50 newer change_sets exist
  const wsKey = workspaceKeyFor(await realpath(env.draftsRoot));
  const store = openStore({ stateDir: env.storeDir, workspaceKey: wsKey });
  try {
    const insertCs = store.db.prepare(`INSERT INTO state.copy_change_sets
      (change_set_id, catalog_id, adapter, base_kind, base_ref, status, created_at)
      VALUES (?, ?, 'xcstrings', 'file', ?, 'discarded', ?)`);
    for (let i = 0; i < 55; i++) {
      const id = `cx_01ZZZZZZZZZZZZZZZZZZZZ${String(i).padStart(2, '0')}`;
      insertCs.run(id, env.catalogId, '0'.repeat(64), `2099-01-01T00:00:${String(i).padStart(2, '0')}Z`);
    }
  } finally {
    store.close();
  }
  const directSubmit = await env.req('POST', `/api/copy/catalogs/${env.catalogId}/submit`, {
    change_set_id: omittedBefore.json.change_set_id,
    mode: 'webhook',
    confirmed: true,
  });
  assert.equal(directSubmit.status, 200, directSubmit.text);
  assert.equal(directSubmit.json.change_set.change_set_id, omittedBefore.json.change_set_id);
});

test('copy-api: PR #144 Round 2 blockers (concurrent submit lock 409, branch === baseBranch / non-bragi/ rejection, pre-store snapshot auth, Access email verification)', async (t) => {
  // 1. Concurrent submit lock: hold readFromRef via delayed copyExecGit, fire concurrent PUT /changes & 2nd POST /submit -> both 409 SUBMIT_IN_PROGRESS
  const tmp = await realpath(await mkdtemp(path.join(os.tmpdir(), 'bragi-copy-r2-')));
  const draftsRoot = path.join(tmp, 'drafts');
  const storeDir = path.join(tmp, 'state');
  const worktreeBaseDir = path.join(tmp, 'worktrees');
  const repoDir = path.join(tmp, 'repo');
  const remoteDir = path.join(tmp, 'remote.git');
  await mkdir(draftsRoot, { recursive: true });
  await mkdir(path.join(repoDir, 'App'), { recursive: true });
  await cp(path.join(FIXTURES, 'sample-app.xcstrings'), path.join(repoDir, 'App', 'Localizable.xcstrings'));
  await mkdir(remoteDir, { recursive: true });
  await git(remoteDir, ['init', '--bare', '--initial-branch=develop']);
  await git(repoDir, ['init', '--initial-branch=develop']);
  await git(repoDir, ['config', 'user.name', 'Test Author']);
  await git(repoDir, ['config', 'user.email', 'test@example.com']);
  await git(repoDir, ['config', 'commit.gpgsign', 'false']);
  await git(repoDir, ['config', 'core.autocrlf', 'false']);
  await git(repoDir, ['add', 'App/Localizable.xcstrings']);
  await git(repoDir, ['commit', '-m', 'Initial on develop']);
  await git(repoDir, ['remote', 'add', 'origin', remoteDir]);
  await git(repoDir, ['push', '-u', 'origin', 'develop']);

  let fetchEntered;
  const fetchEnteredPromise = new Promise((r) => { fetchEntered = r; });
  let releaseFetch;
  const holdFetchPromise = new Promise((r) => { releaseFetch = r; });
  let holdNextFetch = false;

  const { defaultExecGit } = await import('@wle/core');
  const copyExecGit = async (args, opts) => {
    if (holdNextFetch && args[0] === 'fetch') {
      holdNextFetch = false;
      fetchEntered();
      await holdFetchPromise;
    }
    return defaultExecGit(args, opts);
  };

  let bridgeFactoryCalls = 0;
  const { createStoreBridge } = await import('../store-bridge.mjs');
  const mcpToken = randomBytes(24).toString('base64url');
  const server = await createEditorServer({
    draftsRoot,
    plainRoot: null,
    storeDir,
    port: 0,
    github: null,
    taskNotesDir: null,
    distill: null,
    desktopToken: null,
    publicHost: 'cms.example.dev',
    verifyAccess: makeVerifier(),
    webhookUrl: undefined,
    secretStore: testSecrets(),
    outboxIntervalMs: 60_000,
    storeBridgeFactory: (opts) => {
      bridgeFactoryCalls++;
      return createStoreBridge(opts);
    },
    copySources: [
      {
        id: 'sample-app',
        label: 'サンプル アプリ',
        adapter: 'xcstrings',
        repo: repoDir,
        files: ['App/Localizable.xcstrings'],
        locales: ['ja', 'en'],
        github: { owner: 'example-org', repo: 'sample-app', base: 'develop' },
      },
    ],
    copyWorktreeBaseDir: worktreeBaseDir,
    copyExecGit,
    copyExecGh: async () => ({ code: 0, stdout: 'https://github.com/example-org/sample-app/pull/202\n', stderr: '' }),
    mcpToken,
  });
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    await rm(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  const port = server.address().port;
  const host = `127.0.0.1:${port}`;
  const origin = `http://${host}`;
  const catalogId = deriveCatalogId('sample-app', 'App/Localizable.xcstrings');
  const req = (method, urlPath, body, extraHeaders = {}) =>
    rawHttp(
      port,
      method,
      urlPath,
      { host, ...(method !== 'GET' ? { origin, 'content-type': 'application/json' } : {}), ...extraHeaders },
      body !== undefined ? JSON.stringify(body) : undefined,
    );

  // Hardening 1: unauthenticated POST /api/copy/snapshots returns 401 BEFORE opening store bridge
  const beforeCalls = bridgeFactoryCalls;
  const unauthSnap = await rawHttp(
    port,
    'POST',
    '/api/copy/snapshots',
    { host, 'content-type': 'application/json' },
    JSON.stringify(makeSnapshotPayload('unauth-site')),
  );
  assert.equal(unauthSnap.status, 401);
  assert.equal(bridgeFactoryCalls, beforeCalls, 'unauthenticated snapshot POST must not open store bridge');

  // Seed one draft edit
  const cat = await req('GET', `/api/copy/catalogs/${catalogId}`);
  assert.equal(cat.status, 200);
  const startEntry = cat.json.catalog.entries.find((e) => e.label === 'Start Session');
  const openEntry = cat.json.catalog.entries.find((e) => e.label === 'Open in App/Library');
  const saved = await req('PUT', `/api/copy/catalogs/${catalogId}/changes`, {
    entry_id: startEntry.id,
    locale: 'ja',
    before: 'セッションを始める',
    after: '確定文言',
    base_entry_hash: startEntry.entry_hash,
  });
  assert.equal(saved.status, 200);
  const csId = saved.json.change_set_id;

  // Blocker 2 & 3 at /submit entry: branch === baseBranch (`develop`), non-bragi/ branch, and invalid git ref patterns -> 400
  for (const badBranch of ['develop', 'feature/user-branch', 'bragi/.dot', 'bragi/a@{1}', 'bragi/end.', '@']) {
    const res = await req('POST', `/api/copy/catalogs/${catalogId}/submit`, {
      change_set_id: csId,
      mode: 'pr',
      branch: badBranch,
      confirmed: true,
    });
    assert.equal(res.status, 400, `branch "${badBranch}" must be rejected with 400, got ${res.status}: ${res.text}`);
  }

  // Hardening 2: on publicHost, non-allowlisted Access email is refused with 403
  const wrongEmail = await rawHttp(
    port,
    'POST',
    `/api/copy/catalogs/${catalogId}/submit`,
    {
      host: 'cms.example.dev',
      origin: 'https://cms.example.dev',
      'content-type': 'application/json',
      'cf-access-jwt-assertion': makeAccessJwt({ email: 'intruder@example.com' }),
    },
    JSON.stringify({ change_set_id: csId, mode: 'pr', branch: 'bragi/copy-intruder', confirmed: true }),
  );
  assert.equal(wrongEmail.status, 403);

  // Blocker 1: hold readFromRef during PR submit; concurrent PUT /changes, DELETE, and 2nd POST /submit must all return 409 SUBMIT_IN_PROGRESS
  holdNextFetch = true;
  const firstSubmitPromise = req('POST', `/api/copy/catalogs/${catalogId}/submit`, {
    change_set_id: csId,
    mode: 'pr',
    branch: 'bragi/copy-concurrent-ok',
    title: 'copy: concurrent lock test',
    confirmed: true,
  });
  await fetchEnteredPromise;

  const [concurrentPut, concurrentDel, concurrentSubmit] = await Promise.all([
    req('PUT', `/api/copy/catalogs/${catalogId}/changes`, {
      entry_id: openEntry.id,
      locale: 'ja',
      before: 'アプリ/ライブラリで開く',
      after: '並行編集は拒否',
      base_entry_hash: openEntry.entry_hash,
    }),
    req('DELETE', `/api/copy/catalogs/${catalogId}/changes/${startEntry.id}?locale=ja`),
    req('POST', `/api/copy/catalogs/${catalogId}/submit`, {
      change_set_id: csId,
      mode: 'pr',
      branch: 'bragi/copy-concurrent-second',
      confirmed: true,
    }),
  ]);

  assert.equal(concurrentPut.status, 409, `concurrent PUT must be 409, got ${concurrentPut.status}: ${concurrentPut.text}`);
  assert.equal(concurrentPut.json.code, 'SUBMIT_IN_PROGRESS');
  assert.equal(concurrentDel.status, 409, `concurrent DELETE must be 409, got ${concurrentDel.status}: ${concurrentDel.text}`);
  assert.equal(concurrentDel.json.code, 'SUBMIT_IN_PROGRESS');
  assert.equal(concurrentSubmit.status, 409, `concurrent 2nd submit must be 409, got ${concurrentSubmit.status}: ${concurrentSubmit.text}`);
  assert.equal(concurrentSubmit.json.code, 'SUBMIT_IN_PROGRESS');

  // Release first submit -> completes cleanly with exact 1-entry diff and no lost updates
  releaseFetch();
  const firstSubmit = await firstSubmitPromise;
  assert.equal(firstSubmit.status, 200, firstSubmit.text);
  assert.equal(firstSubmit.json.change_set.status, 'written_back');
  assert.equal(firstSubmit.json.pr.number, 202);
  const numstat = await git(remoteDir, ['diff', '--numstat', 'develop..bragi/copy-concurrent-ok']);
  assert.equal(numstat, '1\t1\tApp/Localizable.xcstrings');
});

test('copy-api: PR #144 Round 3 lock-boundary regressions (in-flight PUT body during submit -> 409 SUBMIT_IN_PROGRESS; out-of-band draft change -> 409 STALE_DRAFT)', async (t) => {
  const tmp = await realpath(await mkdtemp(path.join(os.tmpdir(), 'bragi-copy-r3-')));
  const draftsRoot = path.join(tmp, 'drafts');
  const storeDir = path.join(tmp, 'state');
  const worktreeBaseDir = path.join(tmp, 'worktrees');
  const repoDir = path.join(tmp, 'repo');
  const remoteDir = path.join(tmp, 'remote.git');
  await mkdir(draftsRoot, { recursive: true });
  await mkdir(path.join(repoDir, 'App'), { recursive: true });
  await cp(path.join(FIXTURES, 'sample-app.xcstrings'), path.join(repoDir, 'App', 'Localizable.xcstrings'));
  await mkdir(remoteDir, { recursive: true });
  await git(remoteDir, ['init', '--bare', '--initial-branch=main']);
  await git(repoDir, ['init', '--initial-branch=main']);
  await git(repoDir, ['config', 'user.name', 'Test Author']);
  await git(repoDir, ['config', 'user.email', 'test@example.com']);
  await git(repoDir, ['config', 'commit.gpgsign', 'false']);
  await git(repoDir, ['config', 'core.autocrlf', 'false']);
  await git(repoDir, ['add', 'App/Localizable.xcstrings']);
  await git(repoDir, ['commit', '-m', 'Initial']);
  await git(repoDir, ['remote', 'add', 'origin', remoteDir]);
  await git(repoDir, ['push', '-u', 'origin', 'main']);

  let fetchEntered = null;
  let releaseFetch = null;
  let holdNextFetch = false;
  let revParseEntered = null;
  let releaseRevParse = null;
  let holdNextRevParse = false;
  let onRevParseDone = null;
  let ghCallCount = 0;

  const { defaultExecGit } = await import('@wle/core');
  const copyExecGit = async (args, opts) => {
    if (holdNextRevParse && args[0] === 'rev-parse') {
      holdNextRevParse = false;
      revParseEntered?.();
      await new Promise((r) => { releaseRevParse = r; });
    }
    if (holdNextFetch && args[0] === 'fetch') {
      holdNextFetch = false;
      fetchEntered?.();
      await new Promise((r) => { releaseFetch = r; });
    }
    const res = await defaultExecGit(args, opts);
    if (args[0] === 'rev-parse') onRevParseDone?.();
    return res;
  };

  const server = await createEditorServer({
    draftsRoot,
    plainRoot: null,
    storeDir,
    port: 0,
    github: null,
    taskNotesDir: null,
    distill: null,
    desktopToken: null,
    webhookUrl: undefined,
    secretStore: testSecrets(),
    outboxIntervalMs: 60_000,
    copySources: [
      {
        id: 'sample-app',
        label: 'サンプル アプリ',
        adapter: 'xcstrings',
        repo: repoDir,
        files: ['App/Localizable.xcstrings'],
        locales: ['ja', 'en'],
        github: { owner: 'example-org', repo: 'sample-app', base: 'main' },
      },
    ],
    copyWorktreeBaseDir: worktreeBaseDir,
    copyExecGit,
    copyExecGh: async () => {
      ghCallCount++;
      return { code: 0, stdout: 'https://github.com/example-org/sample-app/pull/303\n', stderr: '' };
    },
  });
  t.after(async () => {
    releaseRevParse?.();
    releaseFetch?.();
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
    await rm(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  const port = server.address().port;
  const host = `127.0.0.1:${port}`;
  const origin = `http://${host}`;
  const catalogId = deriveCatalogId('sample-app', 'App/Localizable.xcstrings');
  const req = (method, urlPath, body) =>
    rawHttp(
      port,
      method,
      urlPath,
      { host, ...(method !== 'GET' ? { origin, 'content-type': 'application/json' } : {}) },
      body !== undefined ? JSON.stringify(body) : undefined,
    );

  const cat = await req('GET', `/api/copy/catalogs/${catalogId}`);
  const startEntry = cat.json.catalog.entries.find((e) => e.label === 'Start Session');
  const openEntry = cat.json.catalog.entries.find((e) => e.label === 'Open in App/Library');
  assert.ok(startEntry && openEntry);

  const initial = await req('PUT', `/api/copy/catalogs/${catalogId}/changes`, {
    entry_id: startEntry.id,
    locale: 'ja',
    before: 'セッションを始める',
    after: '確定予定',
    base_entry_hash: startEntry.entry_hash,
  });
  assert.equal(initial.status, 200);
  const csId = initial.json.change_set_id;

  // Case 1: PUT /changes, POST /conflicts/resolve (both stalled in readBody), and DELETE /changes/:entryId
  // (stalled in resolveCatalog) pass the entry lock check BEFORE submit starts;
  // while stalled, POST /submit acquires activeSubmits and enters readFromRef();
  // then the three in-flight mutations resume -> ALL MUST be rejected with 409 SUBMIT_IN_PROGRESS inside their DB tx.
  const startSlowJsonReq = (method, urlPath, payload) => {
    const bodyStr = JSON.stringify(payload);
    let clientReq;
    const responsePromise = new Promise((resolve, reject) => {
      clientReq = http.request(
        {
          hostname: '127.0.0.1',
          port,
          path: urlPath,
          method,
          headers: { host, origin, 'content-type': 'application/json', 'content-length': Buffer.byteLength(bodyStr) },
        },
        (res) => {
          const chunks = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => {
            const text = Buffer.concat(chunks).toString('utf8');
            let json = null;
            try { json = JSON.parse(text); } catch {}
            resolve({ status: res.statusCode, text, json });
          });
        },
      );
      clientReq.on('error', reject);
      clientReq.write(bodyStr.slice(0, 10));
    });
    return { finish: () => clientReq.end(bodyStr.slice(10)), responsePromise };
  };

  let revParseDoneCount = 0;
  let waitTwoRevParsesResolve;
  const waitTwoRevParses = new Promise((r) => { waitTwoRevParsesResolve = r; });
  onRevParseDone = () => {
    revParseDoneCount++;
    if (revParseDoneCount === 2) waitTwoRevParsesResolve();
  };

  const slowPut = startSlowJsonReq('PUT', `/api/copy/catalogs/${catalogId}/changes`, {
    entry_id: openEntry.id,
    locale: 'ja',
    before: 'アプリ/ライブラリで開く',
    after: '遅延ボディ経由の書込',
    base_entry_hash: openEntry.entry_hash,
  });
  const slowResolve = startSlowJsonReq('POST', `/api/copy/catalogs/${catalogId}/conflicts/resolve`, {
    entry_id: startEntry.id,
    locale: 'ja',
    resolution: 'adopt_external',
  });
  // Deterministically wait until both slowPut and slowResolve have passed entry lock + resolveCatalog and entered readBody()
  await waitTwoRevParses;
  onRevParseDone = null;
  await new Promise((r) => setTimeout(r, 20));

  // Now stall DELETE specifically inside resolveCatalog() -> adapter.read() -> git rev-parse
  holdNextRevParse = true;
  const revParseHit = new Promise((r) => { revParseEntered = r; });
  const slowDelPromise = req('DELETE', `/api/copy/catalogs/${catalogId}/changes/${startEntry.id}?locale=ja`);
  await revParseHit;

  holdNextFetch = true;
  const fetch1Entered = new Promise((r) => { fetchEntered = r; });
  const submit1Promise = req('POST', `/api/copy/catalogs/${catalogId}/submit`, {
    change_set_id: csId,
    mode: 'pr',
    branch: 'bragi/copy-r3-case1',
    confirmed: true,
  });
  await fetch1Entered;

  // Release all three stalled mutations while submit1 holds activeSubmits
  slowPut.finish();
  slowResolve.finish();
  releaseRevParse();
  const [slowPutRes, slowResolveRes, slowDelRes] = await Promise.all([
    slowPut.responsePromise,
    slowResolve.responsePromise,
    slowDelPromise,
  ]);
  assert.equal(slowPutRes.status, 409, `in-flight PUT must be rejected with 409, got ${slowPutRes.status}: ${slowPutRes.text}`);
  assert.equal(slowPutRes.json?.code, 'SUBMIT_IN_PROGRESS');
  assert.equal(slowResolveRes.status, 409, `in-flight conflicts/resolve must be rejected with 409, got ${slowResolveRes.status}: ${slowResolveRes.text}`);
  assert.equal(slowResolveRes.json?.code, 'SUBMIT_IN_PROGRESS');
  assert.equal(slowDelRes.status, 409, `in-flight DELETE must be rejected with 409, got ${slowDelRes.status}: ${slowDelRes.text}`);
  assert.equal(slowDelRes.json?.code, 'SUBMIT_IN_PROGRESS');

  // Case 2: Simulate an out-of-band DB modification to copy_changes while submit1 is awaiting readFromRef ->
  // CAS transaction must reject with 409 STALE_DRAFT without calling gh or transitioning to submitted.
  const wsKey = workspaceKeyFor(await realpath(draftsRoot));
  const externalStore = openStore({ stateDir: storeDir, workspaceKey: wsKey });
  try {
    externalStore.db
      .prepare('UPDATE state.copy_changes SET after_value = ? WHERE change_set_id = ? AND entry_id = ?')
      .run('外部DB改変', csId, startEntry.id);
  } finally {
    externalStore.close();
  }

  releaseFetch();
  const submit1 = await submit1Promise;
  assert.equal(submit1.status, 409, `out-of-band draft mutation must fail with 409 STALE_DRAFT, got ${submit1.status}: ${submit1.text}`);
  assert.equal(submit1.json?.code, 'STALE_DRAFT');
  assert.equal(ghCallCount, 0, 'gh must not be called when CAS detects STALE_DRAFT');

  // Draft remains open (not submitted), startEntry still present, and openEntry was never written by the rejected slow PUT
  const afterCat = await req('GET', `/api/copy/catalogs/${catalogId}`);
  assert.equal(afterCat.json.draft_change_set.status, 'draft');
  assert.equal(afterCat.json.changes.some((c) => c.entry_id === startEntry.id), true);
  assert.equal(afterCat.json.changes.some((c) => c.entry_id === openEntry.id), false);
});

test('copy-api: PR submit catch preserves original error even if failed transition throws', async (t) => {
  const tmp = await realpath(await mkdtemp(path.join(os.tmpdir(), 'bragi-copy-r3-catch-')));
  const draftsRoot = path.join(tmp, 'drafts');
  const storeDir = path.join(tmp, 'state');
  const worktreeBaseDir = path.join(tmp, 'worktrees');
  const repoDir = path.join(tmp, 'repo');
  const remoteDir = path.join(tmp, 'remote.git');
  await mkdir(draftsRoot, { recursive: true });
  await mkdir(path.join(repoDir, 'App'), { recursive: true });
  await cp(path.join(FIXTURES, 'sample-app.xcstrings'), path.join(repoDir, 'App', 'Localizable.xcstrings'));
  await mkdir(remoteDir, { recursive: true });
  await git(remoteDir, ['init', '--bare', '--initial-branch=main']);
  await git(repoDir, ['init', '--initial-branch=main']);
  await git(repoDir, ['config', 'user.name', 'Test Author']);
  await git(repoDir, ['config', 'user.email', 'test@example.com']);
  await git(repoDir, ['config', 'commit.gpgsign', 'false']);
  await git(repoDir, ['config', 'core.autocrlf', 'false']);
  await git(repoDir, ['add', 'App/Localizable.xcstrings']);
  await git(repoDir, ['commit', '-m', 'Initial']);
  await git(repoDir, ['remote', 'add', 'origin', remoteDir]);
  await git(repoDir, ['push', '-u', 'origin', 'main']);

  let csIdToCorrupt = null;
  const wsKey = workspaceKeyFor(await realpath(draftsRoot));
  const server = await createEditorServer({
    draftsRoot,
    plainRoot: null,
    storeDir,
    port: 0,
    github: null,
    taskNotesDir: null,
    distill: null,
    desktopToken: null,
    webhookUrl: undefined,
    secretStore: testSecrets(),
    outboxIntervalMs: 60_000,
    copySources: [
      {
        id: 'sample-app',
        label: 'サンプル アプリ',
        adapter: 'xcstrings',
        repo: repoDir,
        files: ['App/Localizable.xcstrings'],
        locales: ['ja', 'en'],
        github: { owner: 'example-org', repo: 'sample-app', base: 'main' },
      },
    ],
    copyWorktreeBaseDir: worktreeBaseDir,
    copyExecGh: async () => {
      // Simulate change_set already moved to terminal state so fallback transitionCopyChangeSet(..., 'failed') throws.
      if (csIdToCorrupt) {
        const s = openStore({ stateDir: storeDir, workspaceKey: wsKey });
        try {
          s.db.prepare("UPDATE state.copy_change_sets SET status = 'written_back' WHERE change_set_id = ?").run(csIdToCorrupt);
        } finally {
          s.close();
        }
      }
      return { code: 1, stdout: '', stderr: 'HTTP 401: requires authentication' };
    },
  });
  t.after(async () => {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
    await rm(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  const port = server.address().port;
  const host = `127.0.0.1:${port}`;
  const origin = `http://${host}`;
  const catalogId = deriveCatalogId('sample-app', 'App/Localizable.xcstrings');
  const req = (method, urlPath, body) =>
    rawHttp(
      port,
      method,
      urlPath,
      { host, ...(method !== 'GET' ? { origin, 'content-type': 'application/json' } : {}) },
      body !== undefined ? JSON.stringify(body) : undefined,
    );

  const cat = await req('GET', `/api/copy/catalogs/${catalogId}`);
  const startEntry = cat.json.catalog.entries.find((e) => e.label === 'Start Session');
  const saved = await req('PUT', `/api/copy/catalogs/${catalogId}/changes`, {
    entry_id: startEntry.id,
    locale: 'ja',
    before: 'セッションを始める',
    after: '認証失敗テスト',
    base_entry_hash: startEntry.entry_hash,
  });
  assert.equal(saved.status, 200);
  csIdToCorrupt = saved.json.change_set_id;

  const failedSubmit = await req('POST', `/api/copy/catalogs/${catalogId}/submit`, {
    change_set_id: csIdToCorrupt,
    mode: 'pr',
    branch: 'bragi/copy-r3-catch',
    confirmed: true,
  });
  // Original AUTH_REQUIRED (401) must be preserved, not masked by transitionCopyChangeSet error (500/400)
  assert.equal(failedSubmit.status, 401, `expected 401 AUTH_REQUIRED, got ${failedSubmit.status}: ${failedSubmit.text}`);
  assert.equal(failedSubmit.json?.code, 'AUTH_REQUIRED');
});
