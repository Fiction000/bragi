// Offline eval for T0: distil judgment candidates from a writer's own edits at finish time.
// Replays real finishes in date order through the same prompt, agent call and parser the editor uses, so the eval
// cannot drift from production. Each finish sees the ledger snapshot plus the candidates earlier finishes produced,
// so recurrence (the same judgment in a second article) is exercised.
// Data lives outside the repo (it is the writer's unpublished text):
//   node eval/distill-eval.mjs <data-dir> [model]
// <data-dir> holds edit-pairs.json ([{ slug, medium, id, before, after }]) and ledger-snapshot.json (KnownJudgment[]).
// The agent is the one the editor would distil with (BRAGI_AGENT, BRAGI_DISTILL); with none chosen, Claude Code.
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { buildDistillPrompt, parseDistillOutput } from '@wle/core';
import { resolveDistill } from '../apps/editor/providers/registry.mjs';
import { runToEnd } from '../apps/editor/providers/runs.mjs';

const [data, model = ''] = process.argv.slice(2);
if (!data) { console.error('usage: node eval/distill-eval.mjs <data-dir> [model]'); process.exit(2); }
const out = path.join(data, `run-${(model || 'default').replace(/[^\w.-]/g, '_')}.json`);
const env = { ...process.env, ...(model ? { BRAGI_DISTILL_MODEL: model } : {}) };
if (!env.BRAGI_AGENT && !env.BRAGI_HERMES_API_URL) env.BRAGI_DISTILL ??= 'claude';
const agent = resolveDistill(env);
if (!agent) { console.error('no agent can run: set BRAGI_AGENT (and its key or URL), or BRAGI_DISTILL=claude'); process.exit(2); }

const pairs = JSON.parse(await readFile(path.join(data, 'edit-pairs.json'), 'utf8'));
const ledger = JSON.parse(await readFile(path.join(data, 'ledger-snapshot.json'), 'utf8'));
const bySlug = Map.groupBy(pairs, p => p.slug);
const dateOf = slug => slug.match(/\d{8}/)?.[0] ?? '0';
const order = [...bySlug.keys()].sort((a, b) => dateOf(a).localeCompare(dateOf(b)));

const produced = [], log = [];
for (const slug of order) {
  const ps = bySlug.get(slug), medium = ps[0].medium ?? null;
  const known = [...ledger, ...produced];
  const key = `bragi-eval-${slug}-${Date.now()}`;
  const text = await runToEnd(agent, { input: buildDistillPrompt({ pairs: ps, known, slug, medium }), idempotencyKey: key, conversationKey: key });
  const result = parseDistillOutput(text, { pairIds: ps.map(p => p.id), knownIds: known.map(k => k.id) });
  result.candidates.forEach((c, i) => produced.push({ ...c, id: `P-eval-${slug}-${i}`, status: 'pending', medium: c.scope === 'medium' ? medium : null, body: c.rule }));
  log.push({ slug, pairs: ps.length, raw: text, out: result });
  console.log(slug, result.candidates.length, 'new,', result.recurrence.length, 'recurrence');
}
await writeFile(out, `${JSON.stringify({ model, finishes: log, candidates: produced }, null, 1)}\n`);
console.log('wrote', out);
