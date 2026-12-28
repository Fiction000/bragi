import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolveFinishOutcome } from '../src/onboarding-finish.mjs';
import ja from '../src/locales/ja.ts';
import en from '../src/locales/en.ts';

test('resolveFinishOutcome returns rule_save_failed when initialRuleSaved is false (preserving sampleUrl when sample=true)', () => {
  assert.deepEqual(
    resolveFinishOutcome({ sample: false, done: { folder: '/tmp/notes', initialRuleSaved: false } }),
    { kind: 'rule_save_failed', nextUrl: undefined },
  );
  assert.deepEqual(
    resolveFinishOutcome({ sample: true, done: { folder: '/tmp/bragi', sampleUrl: '/r/sample%2Fv1/', initialRuleSaved: false } }),
    { kind: 'rule_save_failed', nextUrl: '/r/sample%2Fv1/' },
  );
});

test('resolveFinishOutcome returns complete when initialRuleSaved is true or omitted', () => {
  assert.deepEqual(
    resolveFinishOutcome({ sample: false, done: { folder: '/tmp/notes', initialRuleSaved: true } }),
    { kind: 'complete', nextUrl: undefined },
  );
  assert.deepEqual(
    resolveFinishOutcome({ sample: true, done: { folder: '/tmp/bragi', sampleUrl: '/r/sample%2Fv1/' } }),
    { kind: 'complete', nextUrl: '/r/sample%2Fv1/' },
  );
  assert.deepEqual(
    resolveFinishOutcome({ sample: false, done: { folder: '/tmp/notes', sampleUrl: '/r/ignored%2Fv1/' } }),
    { kind: 'complete', nextUrl: undefined },
  );
});

test('onboarding rule-save failure copy is non-empty and honest in both ja and en', () => {
  for (const key of ['ob.edit.saveFailedTitle', 'ob.edit.saveFailedSub', 'ob.edit.continueEditor']) {
    assert.equal(typeof ja[key], 'string', `missing ja.${key}`);
    assert.ok(ja[key].trim().length > 0, `empty ja.${key}`);
    assert.equal(typeof en[key], 'string', `missing en.${key}`);
    assert.ok(en[key].trim().length > 0, `empty en.${key}`);
  }
});
