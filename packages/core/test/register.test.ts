import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  createDecision, createExample, examplesDirFor, getContext, loadSettings, loadExamples, loadLedger,
  type DecisionInput, type RegisterField, MAX_CONTEXT_EXAMPLES, parseExample, proposeDecision, serializeExample,
} from '../src/index.ts';

const run = promisify(execFile);
const common = { decided_by: '著者', decided_at: '2026-12-01', source: 'synthetic' };
const medium = 'SNS（X @sample_writer）';
const reflection = 'r1-reflection';
const discovery = 'r3-discovery';

async function configure(dir: string) {
  const file = path.join(dir, 'bragi.config.json');
  await writeFile(file, JSON.stringify({ mediumAliases: { 'x-personal': ['x', 'X（@sample_writer）'] } }));
  const env = { ...process.env, BRAGI_CONFIG: file };
  return { env, mediumAliases: loadSettings(env).mediumAliases };
}

test('getContext and CLI combine a bare x draft or pre-draft medium with register restrictions', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'bragi-context-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const ledgerDir = path.join(dir, 'ledger'), draftsRoot = path.join(dir, 'drafts');
  await mkdir(path.join(draftsRoot, 'post'), { recursive: true });
  await writeFile(path.join(draftsRoot, 'post', 'article.yaml'), 'medium: x\n');
  const global = { ...common, status: 'active', kind: 'phrasing', scope: 'global' } as const;
  const channel = { ...global, scope: 'medium', medium } as const;
  const own = { ...global, scope: 'draft', draft: 'post' } as const;
  const entries = [
    { ...global, body: 'legacy' }, { ...global, register: null, body: 'unrestricted' },
    { ...channel, register: [], body: 'empty-list' }, { ...channel, register: '', body: 'empty-string' },
    { ...global, register: reflection, body: 'global-match' }, { ...global, register: discovery, body: 'global-other' },
    { ...channel, register: [discovery, reflection], body: 'either' }, { ...channel, register: discovery, body: 'medium-other' },
    { ...own, register: reflection, body: 'own-match' }, { ...own, register: discovery, body: 'own-other' },
    { ...channel, medium: 'Team Journal', register: reflection, body: 'another-account' },
  ] satisfies Omit<DecisionInput, 'id'>[];
  for (const e of entries) {
    await createDecision(ledgerDir, { ...e, id: 'D-2026-12-01-' + e.body });
  }
  assert.deepEqual((await loadLedger(ledgerDir)).problems, []);
  const { env, mediumAliases } = await configure(dir);
  const options = { ledgerDir, draftsRoot, taskNotesDir: null, mediumAliases };
  const md = await getContext(options, 'post', { register: reflection });
  for (const body of ['legacy', 'unrestricted', 'empty-list', 'empty-string', 'global-match', 'either', 'own-match']) assert.ok(md.includes(body), body);
  assert.doesNotMatch(md, /global-other|medium-other|own-other|another-account|読み込めなかった/);
  assert.match(md, /共通 3・掲載先 3・この原稿 1/);
  const all = await getContext(options, 'post');
  assert.match(all, /global-other.*r3-discovery/);
  assert.match(all, /medium-other/);
  assert.doesNotMatch(all, /another-account/);
  const args = ['--ledger', ledgerDir, '--drafts-root', draftsRoot, '--tasknotes', path.join(dir, 'none'), '--register', reflection];
  assert.equal((await run('node', ['src/bragi.ts', 'context', 'post', ...args], { env })).stdout, md);
  const pre = await run('node', ['src/bragi.ts', 'context', '--medium', 'x-personal', ...args], { env });
  assert.match(pre.stdout, /either/);
  await assert.rejects(getContext(options, 'post', { register: 'r9-typo' }));
  await assert.rejects(run('node', ['src/bragi.ts', 'context', 'unknown', '--medium', 'x', ...args], { env }),
    (e: { code: number; stderr: string }) => e.code === 1 && /unknown draft/.test(e.stderr));
  assert.doesNotMatch(pre.stdout, /own-match|medium-other|global-other/);
});

test('matching Golden Examples rank before unscoped fallback across scopes and before caps', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'bragi-examples-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const ledgerDir = path.join(dir, 'ledger'), examples = examplesDirFor(ledgerDir);
  const channel = { ...common, scope: 'medium', medium, before: 'before' } as const;
  for (let i = 0; i < MAX_CONTEXT_EXAMPLES; i++) {
    await createExample(examples, { ...channel, decided_at: '2026-12-31', after: 'fallback-' + i });
  }
  await createExample(examples, { ...channel, register: [reflection, 'r2-builder'], after: 'matched-medium' });
  await createExample(examples, { ...common, scope: 'global', register: reflection, before: 'old', after: 'matched-global' });
  await createExample(examples, { ...channel, register: discovery, decided_at: '2026-12-31', after: 'wrong-register' });
  const { mediumAliases } = await configure(dir);
  const options = { ledgerDir, draftsRoot: dir, taskNotesDir: null, mediumAliases };
  const pre = { medium: 'x', allowUnknownDraft: true };
  const md = await getContext(options, null, { ...pre, register: reflection });
  assert.match(md, /matched-medium[^]*matched-global[^]*fallback-/);
  assert.doesNotMatch(md, /wrong-register|読み込めなかった/);
  assert.equal(md.match(/^Before:$/gm)?.length, MAX_CONTEXT_EXAMPLES);
  const legacy = await getContext(options, null, pre);
  assert.doesNotMatch(legacy, /matched-medium|matched-global/);
  const other = await getContext(options, null, { ...pre, register: discovery });
  assert.match(other, /wrong-register[^]*fallback-/);
  assert.doesNotMatch(other, /matched-medium|matched-global/);
});

test('register is part of example and proposal identity, independent of array order', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'bragi-register-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const ledger = path.join(dir, 'ledger'), examples = examplesDirFor(ledger);
  const example = { ...common, scope: 'global', before: 'before', after: 'after' } as const;
  const registers: RegisterField = [reflection, discovery];
  const id = 'E-2026-12-01-sample';
  const raw = serializeExample({ ...example, id, status: 'active', register: registers });
  assert.deepEqual(parseExample(raw.replace(/\n/g, '\r\n'), id + '.md').meta.register, registers);
  const cases: RegisterField[] = [undefined, reflection, [reflection], registers, [...registers].reverse()];
  for (const [i, register] of cases.entries()) {
    const expected = [true, true, false, true, false][i];
    assert.equal((await createExample(examples, { ...example, register })).created, expected);
    const result = await proposeDecision(path.join(dir, 'proposals'), ledger, {
      slug: 'sample-' + i, proposed_by: 'agent', scope: 'global', kind: 'phrasing', source: 'synthetic', body: 'rule', register,
    }, common.decided_at);
    assert.equal(result.created, expected);
  }
  assert.equal((await loadExamples(examples)).examples.length, 3);
});
