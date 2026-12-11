import test from 'node:test';
import assert from 'node:assert/strict';
import { idleWriter } from '../src/idle-write.mjs';

// A clock the test moves by hand.
function clock() {
  let now = 0;
  let next = 1;
  const due = new Map();
  return {
    setTimeout(fn, ms) { const id = next++; due.set(id, { at: now + ms, fn }); return id; },
    clearTimeout(id) { due.delete(id); },
    advance(ms) {
      now += ms;
      for (const [id, { at, fn }] of [...due].sort((a, b) => a[1].at - b[1].at)) if (at <= now && due.has(id)) { due.delete(id); fn(); }
    },
  };
}

test('a burst of changes is written once, after the pause', () => {
  const timers = clock();
  let runs = 0;
  const writer = idleWriter({ run: () => runs++, pause: 300, timers });
  for (let i = 0; i < 20; i++) { writer.touch(); timers.advance(50); }
  assert.equal(runs, 0);
  assert.equal(writer.pending, true);
  timers.advance(299);
  assert.equal(runs, 1);
  assert.equal(writer.pending, false);
  timers.advance(1000);
  assert.equal(runs, 1);
});

test('a flush writes what waits at once, and only once', () => {
  const timers = clock();
  let runs = 0;
  const writer = idleWriter({ run: () => runs++, pause: 300, timers });
  assert.equal(writer.flush(), false);
  writer.touch();
  assert.equal(writer.flush(), true);
  assert.equal(writer.flush(), false);
  timers.advance(1000);
  assert.equal(runs, 1);
});

test('while not ready the pause writes nothing; the change still waits for the next flush', () => {
  const timers = clock();
  let runs = 0;
  let ready = false;
  const writer = idleWriter({ run: () => runs++, pause: 300, ready: () => ready, timers });
  writer.touch();
  timers.advance(400);
  assert.equal(runs, 0);
  assert.equal(writer.pending, true);
  ready = true;
  writer.flush();
  assert.equal(runs, 1);
});

test('a change forgotten (the text replaced as a whole) is never written', () => {
  const timers = clock();
  let runs = 0;
  const writer = idleWriter({ run: () => runs++, pause: 300, timers });
  writer.touch();
  writer.forget();
  timers.advance(1000);
  assert.equal(writer.flush(), false);
  assert.equal(runs, 0);
});
