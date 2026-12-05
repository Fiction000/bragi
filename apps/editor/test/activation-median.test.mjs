import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { parseLog, summarize } from '../scripts/activation-median.mjs';

const cli = path.resolve(import.meta.dirname, '../scripts/activation-median.mjs');
const T0 = Date.parse('2026-12-01T00:00:00.000Z');
const DAY = 86_400;
// A tester's log: [seconds after T0, event] pairs.
const log = (id, steps) => steps.map(([at, event], i) => JSON.stringify({ v: 1, install_id: id, seq: i + 1, ts: new Date(T0 + at * 1000).toISOString(), event })).join('\n') + '\n';
const full = (id, seconds, more = []) => log(id, [[0, 'app_start'], [10, 'setup_done'], [20, 'review_start'], [30, 'candidate_adopt'], [seconds, 'judgment_applied'], ...more]);
const sum = (...texts) => summarize(texts.flatMap(text => parseLog(text).records));

test('odd number of finishers: the middle time', () => {
  const out = sum(full('a', 300), full('b', 100), full('c', 200));
  assert.equal(out.testers, 3);
  assert.equal(out.activated, 3);
  assert.equal(out.rate, 1);
  assert.equal(out.medianSeconds, 200);
});

test('even number: the mean of the two middle times', () => {
  assert.equal(sum(full('a', 100), full('b', 401), full('c', 200), full('d', 900)).medianSeconds, 300.5);
});

test('testers who stop part way count in the steps they reached, not in the median', () => {
  const out = sum(
    full('a', 120),
    log('b', [[0, 'app_start']]),
    log('c', [[0, 'app_start'], [5, 'setup_done'], [9, 'inline_start']]),
    log('d', [[0, 'app_start'], [5, 'setup_done'], [9, 'review_start'], [50, 'candidate_adopt']]),
    log('e', [[0, 'app_start'], [5, 'setup_done'], [9, 'review_start'], [50, 'candidate_reject'], [60, 'judgment_applied']]),
  );
  assert.deepEqual(out.reached, { app_start: 5, setup_done: 4, agent_interaction: 4, candidate_adopt: 2, judgment_applied: 1 });
  assert.equal(out.activated, 1);
  assert.equal(out.rate, 0.2);
  assert.equal(out.medianSeconds, 120);
});

test('the steps count in order: a judgment applied before the first adoption is not activation', () => {
  const early = log('a', [[0, 'app_start'], [5, 'setup_done'], [9, 'review_start'], [10, 'judgment_applied'], [50, 'candidate_adopt']]);
  assert.equal(sum(early).activated, 0);
  const later = log('a', [[0, 'app_start'], [5, 'setup_done'], [9, 'review_start'], [10, 'judgment_applied'], [50, 'candidate_adopt'], [90, 'judgment_applied'], [95, 'judgment_applied']]);
  assert.equal(sum(later).medianSeconds, 90);
});

test('a second app start does not restart the clock', () => {
  assert.equal(sum(full('a', 100, [[200, 'app_start']]), log('b', [[0, 'app_start'], [3000, 'app_start'], [3001, 'setup_done'], [3002, 'review_start'], [3003, 'candidate_adopt'], [3004, 'judgment_applied']])).medianSeconds, 1552);
});

test('nobody finished, or nothing at all: the median is not a number', () => {
  const out = sum(log('a', [[0, 'app_start']]));
  assert.equal(out.medianSeconds, null);
  assert.equal(out.activated, 0);
  const empty = summarize([]);
  assert.deepEqual([empty.testers, empty.activated, empty.rate, empty.medianSeconds, empty.retained], [0, 0, null, null, 0]);
});

test('retention: a decision seven days or more after the first one', () => {
  const out = sum(
    full('exactly', 40, [[30 + 7 * DAY, 'candidate_reject']]),
    full('short', 40, [[30 + 7 * DAY - 1, 'candidate_adopt']]),
    full('later', 40, [[30 + 9 * DAY, 'candidate_adopt']]),
    full('onlyOther', 40, [[30 + 9 * DAY, 'review_start']]),
    log('rejectsOnly', [[0, 'candidate_reject'], [8 * DAY, 'candidate_reject']]),
    log('none', [[0, 'app_start']]),
  );
  assert.equal(out.retained, 3);
});

test('broken and foreign lines are skipped and counted; the same line twice counts once', () => {
  const good = full('a', 50);
  const parsed = parseLog(`${good}{"v":1,"install_id":"a\n[1]\nnull\n{"v":2,"install_id":"a","seq":1,"ts":"2026-12-01T00:00:00.000Z","event":"finish"}\n{"v":1,"install_id":"a","seq":1,"ts":"yesterday","event":"finish"}\n{"v":1,"seq":1,"ts":"2026-12-01T00:00:00.000Z","event":"finish"}\n\n`);
  assert.equal(parsed.records.length, 5);
  assert.equal(parsed.invalid, 6);
  const out = summarize([...parsed.records, ...parseLog(good).records]);
  assert.equal(out.testers, 1);
  assert.equal(out.events, 5);
});

test('the command reads several files, warns about broken lines and empty files, and has a JSON form', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'bragi-median-'));
  try {
    const files = [path.join(tmp, 'a.jsonl'), path.join(tmp, 'b.jsonl'), path.join(tmp, 'empty.jsonl')];
    await writeFile(files[0], full('a', 100));
    await writeFile(files[1], full('b', 250) + 'not json\n');
    await writeFile(files[2], '');
    const json = spawnSync(process.execPath, [cli, ...files, '--json'], { encoding: 'utf8' });
    assert.equal(json.status, 0, json.stderr);
    const out = JSON.parse(json.stdout);
    assert.deepEqual([out.files, out.testers, out.activated, out.medianSeconds, out.invalidLines, out.emptyFiles], [3, 2, 2, 175, 1, 1]);
    assert.match(json.stderr, /1 line.*skipped/);
    assert.match(json.stderr, /empty\.jsonl/);
    const text = execFileSync(process.execPath, [cli, files[0], files[1]], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    assert.match(text, /files: 2 {2}testers \(install_id\): 2/);
    assert.match(text, /activated: 2\/2 \(100%\)/);
    assert.match(text, /median time to activation: 175 s \(2 min 55 s\)/);
    const none = execFileSync(process.execPath, [cli, files[2]], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    assert.match(none, /median time to activation: N\/A/);
    for (const args of [[], [path.join(tmp, 'missing.jsonl')], ['--nope', files[0]]]) assert.notEqual(spawnSync(process.execPath, [cli, ...args]).status, 0, args.join(' '));
  } finally { await rm(tmp, { recursive: true, force: true }); }
});
