// The six JSON contracts in packages/core/contracts (I8): each is a valid JSON Schema that OpenAI's strict mode would take
// as it is (every property required, no other property allowed), and a representative answer for each feature passes
// both its schema and the parser the editor really uses. The parsers stay the check: a schema only describes the shape.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import Ajv2020 from 'ajv/dist/2020.js';
import { KINDS, LAYERS, REGISTERS, parseDistillOutput, STRUCTURAL_OVERCOMPLETION_KINDS } from '@wle/core';
import editSingle from '@wle/core/contracts/edit-single.schema.json' with { type: 'json' };
import editMulti from '@wle/core/contracts/edit-multi.schema.json' with { type: 'json' };
import editImage from '@wle/core/contracts/edit-image.schema.json' with { type: 'json' };
import ask from '@wle/core/contracts/ask.schema.json' with { type: 'json' };
import review from '@wle/core/contracts/review.schema.json' with { type: 'json' };
import distill from '@wle/core/contracts/distill.schema.json' with { type: 'json' };
import { parseEditResult, parseImageEditResult, parseMultiEditResult } from '../edits.mjs';
import { parseAskAnswer } from '../ask.mjs';
import { reviewSections, validateReviewResult } from '../review.mjs';

const ajv = new Ajv2020({ strict: true, allErrors: true });
const QUOTE = '夕方、買い物の帰りに川沿いの道へ回りました。';
const SPANS = [QUOTE, '川の水は少し濁っていました。'];
const IMAGE = { src: 'images/a.png', alt: '図', title: null };
const section = reviewSections(`## 帰り道\n\n${QUOTE}\n`)[0];

// For each contract: an answer the feature accepts, one it refuses, and the editor's own check of an answer.
const CONTRACTS = {
  'edit-single': {
    schema: editSingle,
    good: { quote: QUOTE, replacement: '夕方、川沿いを歩きました。', rationale: '短くしました。' },
    bad: { quote: QUOTE, replacement: '夕方、川沿いを歩きました。' },
    parse: value => parseEditResult(JSON.stringify(value), QUOTE).valid,
  },
  'edit-multi': {
    schema: editMulti,
    good: { spans: ['夕方、川沿いを歩きました。', SPANS[1]], rationale: '最初の段落を短くしました。' },
    bad: { spans: ['夕方、川沿いを歩きました。', SPANS[1]], rationale: '短く', note: 'extra' },
    parse: value => parseMultiEditResult(JSON.stringify(value), SPANS).valid,
  },
  'edit-image': {
    schema: editImage,
    good: { action: 'update', alt: '夕方の川沿いの道', title: null, brief: null, rationale: '写っているものを書きました。' },
    bad: { action: 'update', alt: '夕方の川沿いの道', title: null, brief: null, src: 'moved.png', rationale: '' },
    parse: value => parseImageEditResult(JSON.stringify(value), IMAGE).action === 'update',
  },
  ask: {
    schema: ask,
    good: { answer: '## 答え\n\n本文の「夕方」が手がかりです。' },
    bad: { answer: 1 },
    parse: value => parseAskAnswer(JSON.stringify(value)).valid,
  },
  review: {
    schema: review,
    good: { findings: [{ finding_id: 'f1', section_id: section.section_id, base_revision: section.section_sha, anchor: { quote: QUOTE, occurrence: 1 }, category: 'auto', structural_kind: null, rationale: '文を簡潔にします。', proposal: '夕方、川沿いを歩きました。', decision_required: false, source_refs: [] }] },
    bad: { findings: [{ finding_id: 'f1', section_id: section.section_id, base_revision: section.section_sha, anchor: { quote: QUOTE, occurrence: 2 }, category: 'auto', structural_kind: null, rationale: 'r', proposal: 'p', decision_required: false, source_refs: [] }] },
    parse: value => validateReviewResult(value, section).valid,
  },
  distill: {
    schema: distill,
    good: { candidates: [{ scope: 'global', register: null, kind: 'phrasing', layer: 'voice', rule: '寄り道の説明は一文で済ませる。', why: '書き手が寄り道の説明を短くしていた。', evidence: ['E00'], evidence_status: null, evidence_source: null, evidence_date: null }], recurrence: [{ id: 'D-2026-12-01-x', evidence: ['E00'] }] },
    bad: { candidates: [{ scope: 'draft', register: null, kind: 'phrasing', layer: 'voice', rule: 'r', why: 'w', evidence: ['E00'], evidence_status: null, evidence_source: null, evidence_date: null }], recurrence: [] },
    parse: value => {
      const out = parseDistillOutput(JSON.stringify(value), { pairIds: ['E00'], knownIds: ['D-2026-12-01-x'] });
      return out.candidates.length === value.candidates.length && out.recurrence.length === value.recurrence.length;
    },
  },
};

/** Every object schema in `schema`, with the path to it. */
function objects(schema, at = '#') {
  if (!schema || typeof schema !== 'object') return [];
  const here = schema.type === 'object' ? [[at, schema]] : [];
  return [
    ...here,
    ...Object.entries(schema.properties ?? {}).flatMap(([key, value]) => objects(value, `${at}/properties/${key}`)),
    ...(schema.items ? objects(schema.items, `${at}/items`) : []),
  ];
}

test('there are exactly the six contracts, one per feature', () => {
  assert.deepEqual(Object.keys(CONTRACTS).sort(), ['ask', 'distill', 'edit-image', 'edit-multi', 'edit-single', 'review']);
  for (const [name, { schema }] of Object.entries(CONTRACTS)) assert.equal(schema.title, name);
});

for (const [name, contract] of Object.entries(CONTRACTS)) {
  test(`contract ${name}: a valid JSON Schema, strict-mode shaped, agreeing with the editor's parser`, () => {
    assert.ok(ajv.validateSchema(contract.schema), ajv.errorsText(ajv.errors));
    const validate = ajv.compile(contract.schema);
    // OpenAI strict mode: every object lists all its properties as required and allows no other.
    for (const [at, object] of objects(contract.schema)) {
      assert.equal(object.additionalProperties, false, `${name} ${at} allows other properties`);
      assert.deepEqual([...object.required].sort(), Object.keys(object.properties).sort(), `${name} ${at} leaves a property optional`);
    }
    assert.ok(validate(contract.good), `${name}: ${ajv.errorsText(validate.errors)}`);
    assert.equal(contract.parse(contract.good), true, `${name}: the parser refuses the schema's own example`);
    assert.equal(validate(contract.bad), false, `${name}: the schema takes an answer it should not`);
  });
}

test('the parsers stay stricter than the schema where the schema cannot say it: the anchor must be in the section', () => {
  const validate = ajv.compile(review);
  const elsewhere = structuredClone(CONTRACTS.review.good);
  elsewhere.findings[0].anchor.quote = 'この節にない文。';
  assert.equal(validate(elsewhere), true);
  assert.equal(validateReviewResult(elsewhere, section).valid, false);
});

test('the distillation contract names the same kinds and layers as the ledger', () => {
  const validate = ajv.compile(distill);
  for (const register of [...REGISTERS, [...REGISTERS], null, 'unknown', ['unknown']]) {
    const sample = structuredClone(CONTRACTS.distill.good);
    sample.candidates[0].register = register;
    const valid = !register?.includes('unknown');
    assert.equal(validate(sample), valid);
    assert.equal(CONTRACTS.distill.parse(sample), valid);
  }
  assert.deepEqual(distill.properties.candidates.items.properties.kind.enum, [...KINDS]);
  assert.deepEqual(distill.properties.candidates.items.properties.layer.enum, [...LAYERS]);
});

test('the review contract accepts all 5 structural overcompletion kinds and refuses unknown ones', () => {
  assert.deepEqual(review.properties.findings.items.properties.structural_kind.enum, [...STRUCTURAL_OVERCOMPLETION_KINDS, null]);
  const validate = ajv.compile(review);
  for (const kind of STRUCTURAL_OVERCOMPLETION_KINDS) {
    const sample = structuredClone(CONTRACTS.review.good);
    sample.findings[0].structural_kind = kind;
    assert.equal(validate(sample), true, `schema must accept ${kind}`);
    assert.equal(validateReviewResult(sample, section).valid, true, `parser must accept ${kind}`);
  }
  const invalid = structuredClone(CONTRACTS.review.good);
  invalid.findings[0].structural_kind = 'not_a_structural_kind';
  assert.equal(validate(invalid), false);
  assert.equal(validateReviewResult(invalid, section).valid, false);
});
