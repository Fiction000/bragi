import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createActivityLog, EVENTS } from '../activity.mjs';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const scratch = () => mkdtemp(path.join(os.tmpdir(), 'bragi-activity-'));
const lines = async file => (await readFile(file, 'utf8')).split('\n').filter(Boolean).map(line => JSON.parse(line));

// Everything the log must never hold, given under every plausible field name and under the allowed names too.
const SECRETS = {
  path: '/srv/someone/vault/secret.md', folder: 'SECRET-FOLDER', title: 'SECRET-TITLE', body: 'SECRET-BODY 本文',
  quote: 'SECRET-QUOTE', rationale: 'SECRET-REASON', rule: 'SECRET-RULE', prompt: 'SECRET-PROMPT', stderr: 'SECRET-STDERR',
  apiKey: 'SECRET', hostname: 'SECRET-HOST', email: 'secret@example.com', install_id: 'SECRET-ID', seq: 'SECRET-SEQ', ts: 'SECRET-TS', event: 'SECRET-EVENT', v: 'SECRET-V',
};

test('only allowed fields with allowed values reach the file, whatever a caller passes', async () => {
  const tmp = await scratch();
  try {
    const file = path.join(tmp, 'activation.jsonl');
    const log = createActivityLog(file);
    for (const [event, rules] of Object.entries(EVENTS)) {
      log.record(event, SECRETS);
      log.record(event, { ...SECRETS, ...Object.fromEntries(Object.keys(rules).map(name => [name, SECRETS.path])) });
    }
    const text = await readFile(file, 'utf8');
    assert.doesNotMatch(text, /SECRET|secret|本文|vault|\//i);
    const rows = await lines(file);
    assert.equal(rows.length, Object.keys(EVENTS).length * 2);
    for (const row of rows) {
      assert.deepEqual(Object.keys(row), ['v', 'install_id', 'seq', 'ts', 'event'], row.event);
      assert.equal(row.v, 1);
      assert.match(row.install_id, UUID);
      assert.equal(new Date(row.ts).toISOString(), row.ts);
    }
  } finally { await rm(tmp, { recursive: true, force: true }); }
});

test('allowed values are written; a wrong type, a negative or fractional count and a value outside the list are dropped', async () => {
  const tmp = await scratch();
  try {
    const file = path.join(tmp, 'activation.jsonl');
    const log = createActivityLog(file);
    const fields = row => { const { v, install_id, seq, ts, event, ...rest } = row; return rest; };
    log.record('app_start', { first_run: true });
    log.record('app_start', { first_run: 'true' });
    log.record('setup_done', { kind: 'obsidian', agent: 'claude', sample: false });
    log.record('setup_done', { kind: 'notes', agent: 'gpt', sample: 1 });
    log.record('review_ready', { findings: 0 });
    log.record('review_ready', { findings: -1 });
    log.record('judgments_ready', { candidates: 1.5, recurrence: '2', pairs: 3 });
    log.record('candidate_adopt', { scope: 'global', kind: 'phrasing', from: 'finish' });
    log.record('candidate_reject', { scope: 'world', kind: 'SECRET', from: 'mcp' });
    log.record('judgment_applied', { count: 2, via: 'inline' });
    log.record('judgment_applied', { count: 0, via: 'review' });
    assert.deepEqual((await lines(file)).map(fields), [
      { first_run: true }, {}, { kind: 'obsidian', agent: 'claude', sample: false }, {}, { findings: 0 }, {}, { pairs: 3 },
      { scope: 'global', kind: 'phrasing', from: 'finish' }, {}, { count: 2, via: 'inline' }, { via: 'review' },
    ]);
  } finally { await rm(tmp, { recursive: true, force: true }); }
});

test('an event that is not in the table is not written', async () => {
  const tmp = await scratch();
  try {
    const file = path.join(tmp, 'activation.jsonl');
    const log = createActivityLog(file);
    for (const name of ['SECRET-TITLE', 'toString', '__proto__', 'constructor']) assert.equal(log.record(name, {}), false);
    await assert.rejects(readFile(file), { code: 'ENOENT' });
  } finally { await rm(tmp, { recursive: true, force: true }); }
});

test('seq continues and install_id stays across restarts; the parent folder is created', async () => {
  const tmp = await scratch();
  try {
    const file = path.join(tmp, 'new', 'deeper', 'activation.jsonl');
    const first = createActivityLog(file);
    first.record('review_start'); first.record('finish');
    createActivityLog(file).record('inline_start');
    const rows = await lines(file);
    assert.deepEqual(rows.map(r => r.seq), [1, 2, 3]);
    assert.equal(new Set(rows.map(r => r.install_id)).size, 1);
    assert.equal((await readFile(path.join(tmp, 'new', 'deeper', 'activation.install-id'), 'utf8')).trim(), rows[0].install_id);
    assert.deepEqual(createActivityLog(file).info(), { path: file, eventCount: 3 });
    const other = path.join(tmp, 'other', 'activation.jsonl');
    createActivityLog(other).record('finish');
    assert.notEqual((await lines(other))[0].install_id, rows[0].install_id, 'each install gets its own random id');
  } finally { await rm(tmp, { recursive: true, force: true }); }
});

test('a line cut off by a crash stays on its own line, and an id file with something else in it is replaced', async () => {
  const tmp = await scratch();
  try {
    const file = path.join(tmp, 'activation.jsonl');
    createActivityLog(file).record('finish');
    await writeFile(file, (await readFile(file, 'utf8')) + '{"v":1,"seq":9');
    await writeFile(path.join(tmp, 'activation.install-id'), '/srv/someone\n');
    createActivityLog(file).record('review_start');
    const text = await readFile(file, 'utf8');
    const last = JSON.parse(text.trimEnd().split('\n').at(-1));
    assert.equal(last.event, 'review_start');
    assert.equal(last.seq, 2);
    assert.match(last.install_id, UUID);
    assert.doesNotMatch(text, /someone/);
  } finally { await rm(tmp, { recursive: true, force: true }); }
});

test('a log that cannot be written never throws, and says so on stderr without stopping the editor', async () => {
  const tmp = await scratch();
  const said = [];
  const original = console.error;
  console.error = (...args) => said.push(args.join(' '));
  try {
    const directory = path.join(tmp, 'is-a-folder');
    await mkdir(directory);
    await writeFile(path.join(tmp, 'is-a-file'), 'x');
    for (const file of [directory, path.join(tmp, 'is-a-file', 'activation.jsonl')]) {
      const log = createActivityLog(file);
      assert.equal(log.record('finish'), false);
      assert.equal(log.record('finish'), false);
      assert.equal(log.info().eventCount, 0);
    }
    assert.equal(createActivityLog(path.join(tmp, 'ok.jsonl')).record('app_start', null), false, 'even a broken call does not throw');
    assert.ok(said.length >= 2);
  } finally { console.error = original; await rm(tmp, { recursive: true, force: true }); }
});

test('without a path there is no log', () => {
  for (const file of [null, undefined, '']) assert.equal(createActivityLog(file), null);
});
