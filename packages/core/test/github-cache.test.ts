import assert from 'node:assert/strict';
import test from 'node:test';
import type { GithubClient, GithubResult, PrRequest } from '../src/github.ts';
import * as github from '../src/github.ts';

const staleClient = () => {
  const factory = (github as unknown as { createStaleWhileRevalidate?: unknown }).createStaleWhileRevalidate;
  assert.equal(typeof factory, 'function', 'stale-while-revalidate client is available');
  return factory as typeof import('../src/github.ts').createStaleWhileRevalidate;
};

const request: PrRequest = { 'Fiction000/bragi': [] };
const first: GithubResult = { 'Fiction000/bragi': [] };
const second: GithubResult = { 'Fiction000/bragi': [{ url: 'https://github.com/Fiction000/bragi/pull/1', number: 1, state: 'open', repo: 'Fiction000/bragi', title: 'one', isDraft: false, branch: 'one', headSha: 'abc', ci: { state: 'none', total: 0, failing: [], pending: 0 }, gate: null, unresolvedReviews: null }] };

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test('returns stale GitHub data immediately and coalesces refreshes', async () => {
  let calls = 0;
  let finishRefresh!: (value: GithubResult) => void;
  const fake: GithubClient = async () => {
    calls++;
    if (calls === 1) return first;
    return new Promise((resolve) => { finishRefresh = resolve; });
  };
  const client = staleClient()(fake, 10);
  assert.equal(await client(request), first);
  await delay(15);

  const stale = await client(request);
  const sameStale = await client(request);
  assert.equal(stale, first);
  assert.equal(sameStale, first);
  assert.equal(calls, 2);

  finishRefresh(second);
  await delay(0);
  assert.equal(await client(request), second);
});

test('backs off stale GitHub refresh after a background failure', async () => {
  let calls = 0;
  let now = 1_000;
  const originalNow = Date.now;
  Date.now = () => now;
  try {
    const fake: GithubClient = async () => {
      calls++;
      if (calls === 1) return first;
      throw new Error('offline');
    };
    const client = staleClient()(fake, 10);
    assert.equal(await client(request), first);
    now += 11;
    assert.equal(await client(request), first);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(calls, 2);
    assert.equal(await client(request), first);
    now += 29_999;
    assert.equal(await client(request), first);
    assert.equal(calls, 2);
    now += 1;
    assert.equal(await client(request), first);
    assert.equal(calls, 3);
  } finally { Date.now = originalNow; }
});

// The editor's list asks with cold: 'background': it never waits for GitHub, not even the first time.
test('background mode: a cold cache answers at once as pending, asks GitHub once, then serves the result', { timeout: 2000 }, async () => {
  let calls = 0;
  let finish!: (value: GithubResult) => void;
  const fake: GithubClient = () => { calls++; return new Promise((resolve) => { finish = resolve; }); };
  const client = staleClient()(fake, 60_000, { cold: 'background' });
  await assert.rejects(client(request), (e: Error & { code?: string }) => e.code === 'github-pending');
  await assert.rejects(client(request), (e: Error & { code?: string }) => e.code === 'github-pending');
  assert.equal(calls, 1, 'one request in flight, however many lists ask');
  finish(second);
  await delay(0);
  assert.equal(await client(request), second);
  assert.equal(calls, 1);
});

test('background mode: a cold failure is reported as that failure, retried only after the back-off, and never as data', { timeout: 2000 }, async () => {
  let calls = 0;
  let now = 1_000;
  const originalNow = Date.now;
  Date.now = () => now;
  try {
    const fake: GithubClient = async () => { calls++; if (calls < 3) throw new Error('offline'); return second; };
    const client = staleClient()(fake, 60_000, { cold: 'background' });
    await assert.rejects(client(request), (e: Error & { code?: string }) => e.code === 'github-pending');
    await delay(0);
    await assert.rejects(client(request), /offline/);
    assert.equal(calls, 1, 'no new request during the back-off');
    now += 30_000;
    await assert.rejects(client(request), /offline/);
    assert.equal(calls, 2);
    await delay(0);
    now += 30_000;
    await assert.rejects(client(request), /offline/);
    await delay(0);
    assert.equal(calls, 3);
    assert.equal(await client(request), second);
  } finally { Date.now = originalNow; }
});

test('background mode: a stale cache survives a failed refresh', { timeout: 2000 }, async () => {
  let calls = 0;
  let now = 1_000;
  const originalNow = Date.now;
  Date.now = () => now;
  try {
    const fake: GithubClient = async () => { calls++; if (calls === 1) return first; throw new Error('offline'); };
    const client = staleClient()(fake, 10, { cold: 'background' });
    await assert.rejects(client(request), (e: Error & { code?: string }) => e.code === 'github-pending');
    await delay(0);
    assert.equal(await client(request), first);
    now += 11;
    assert.equal(await client(request), first);
    await delay(0);
    assert.equal(calls, 2);
    assert.equal(await client(request), first);
  } finally { Date.now = originalNow; }
});
