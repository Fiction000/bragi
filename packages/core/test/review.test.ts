import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildReviewInstruction,
  isStructuralOvercompletionKind,
  STRUCTURAL_OVERCOMPLETION_CHECKS,
  STRUCTURAL_OVERCOMPLETION_KINDS,
} from '../src/index.ts';

test('review structural overcompletion: defines all 5 aspects in order', () => {
  assert.deepEqual([...STRUCTURAL_OVERCOMPLETION_KINDS], [
    'unsupported_connective_tissue',
    'epistemic_inflation',
    'argument_self_commentary',
    'performed_voice',
    'over_resolved_endings',
  ]);
  assert.equal(STRUCTURAL_OVERCOMPLETION_CHECKS.length, 5);
  assert.deepEqual(STRUCTURAL_OVERCOMPLETION_CHECKS.map(c => c.kind), [...STRUCTURAL_OVERCOMPLETION_KINDS]);
  for (const kind of STRUCTURAL_OVERCOMPLETION_KINDS) assert.equal(isStructuralOvercompletionKind(kind), true);
  for (const bad of ['', null, undefined, 42, 'surface', 'lexical', 'unsupported_connective_tissue ']) {
    assert.equal(isStructuralOvercompletionKind(bad), false);
  }
});

test('buildReviewInstruction: inspects all 5 structural overcompletion aspects BEFORE lexical/surface checks', () => {
  const prompt = buildReviewInstruction();
  for (const check of STRUCTURAL_OVERCOMPLETION_CHECKS) {
    assert.ok(prompt.includes(check.kind), `missing kind ${check.kind}`);
    assert.ok(prompt.includes(check.jaLabel), `missing label ${check.jaLabel}`);
  }
  const structuralPos = prompt.indexOf('Step 1');
  const surfacePos = prompt.indexOf('Step 2');
  assert.ok(structuralPos >= 0 && surfacePos > structuralPos, 'Step 1 (structural) must precede Step 2 (surface/lexical)');
  for (const kind of STRUCTURAL_OVERCOMPLETION_KINDS) {
    const pos = prompt.indexOf(kind);
    assert.ok(pos > structuralPos && pos < surfacePos, `${kind} must appear in Step 1 before Step 2`);
  }
  assert.ok(prompt.includes('"structural_kind"'));
});
