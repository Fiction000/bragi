#!/usr/bin/env node
// Reads testers' activation logs (activation.jsonl) and prints how far each got, the median time to activation and
// who still decides on candidates a week later. Node built-ins only; it reads the files and sends nothing.
//
//   node apps/editor/scripts/activation-median.mjs <file.jsonl> [more.jsonl ...] [--json]
import { readFileSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

// The path to activation, in order. Each step counts only when it happens after the one before it, so a judgment that
// reached the agent before the tester had adopted anything (a folder that came with a ledger) is not activation.
const STEPS = [
  ['app_start', ['app_start']],
  ['setup_done', ['setup_done']],
  ['agent_interaction', ['review_start', 'inline_start']],
  ['candidate_adopt', ['candidate_adopt']],
  ['judgment_applied', ['judgment_applied']],
];
const WEEK = 7 * 24 * 60 * 60 * 1000;

/** The records in one file. A line that is not one of ours is counted, not fatal. */
export function parseLog(text) {
  const records = [];
  let invalid = 0;
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let row = null;
    try { row = JSON.parse(line); } catch { /* counted below */ }
    if (row?.v === 1 && typeof row.install_id === 'string' && row.install_id && Number.isInteger(row.seq) && typeof row.event === 'string' && typeof row.ts === 'string' && !Number.isNaN(Date.parse(row.ts))) records.push({ ...row, at: Date.parse(row.ts) });
    else invalid++;
  }
  return { records, invalid };
}

function tester(id, rows) {
  rows.sort((a, b) => a.at - b.at || a.seq - b.seq);
  let from = 0, steps = 0, start = null, end = null;
  for (const [, events] of STEPS) {
    const found = rows.findIndex((row, i) => i >= from && events.includes(row.event));
    if (found < 0) break;
    if (steps === 0) start = rows[found].at;
    end = rows[found].at;
    from = found + 1; steps++;
  }
  const decisions = rows.filter(row => row.event === 'candidate_adopt' || row.event === 'candidate_reject');
  return {
    install_id: id,
    reached: steps ? STEPS[steps - 1][0] : null,
    steps,
    seconds: steps === STEPS.length ? (end - start) / 1000 : null,
    retained: decisions.some(row => row.at - decisions[0].at >= WEEK),
  };
}

const median = values => {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b), middle = sorted.length >> 1;
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
};

export function summarize(records) {
  const seen = new Set(), byInstall = new Map();
  for (const row of records) {
    const key = JSON.stringify([row.install_id, row.seq, row.ts, row.event]);
    if (seen.has(key)) continue;
    seen.add(key);
    if (!byInstall.has(row.install_id)) byInstall.set(row.install_id, []);
    byInstall.get(row.install_id).push(row);
  }
  const each = [...byInstall].map(([id, rows]) => tester(id, rows));
  const times = each.map(t => t.seconds).filter(s => s !== null);
  return {
    testers: each.length,
    events: seen.size,
    reached: Object.fromEntries(STEPS.map(([name], i) => [name, each.filter(t => t.steps > i).length])),
    activated: times.length,
    rate: each.length ? times.length / each.length : null,
    medianSeconds: median(times),
    retained: each.filter(t => t.retained).length,
    perTester: each.map(({ steps, ...t }) => t),
  };
}

const duration = seconds => {
  if (seconds === null) return 'N/A';
  const whole = Math.round(seconds);
  return `${seconds} s (${Math.floor(whole / 60)} min ${whole % 60} s)`;
};

function format(out) {
  const share = out.rate === null ? 'N/A' : `${Math.round(out.rate * 100)}%`;
  return [
    `files: ${out.files}  testers (install_id): ${out.testers}  events: ${out.events}`,
    'reached, in order:',
    ...Object.entries(out.reached).map(([name, n]) => `  ${name.padEnd(18)} ${n}/${out.testers}`),
    `activated: ${out.activated}/${out.testers} (${share})`,
    `median time to activation: ${duration(out.medianSeconds)}`,
    `still deciding on candidates 7 days or more after the first decision: ${out.retained}/${out.testers}`,
    ...out.perTester.map(t => `  ${t.install_id.slice(0, 8)}  last step: ${t.reached ?? 'none'}  time: ${t.seconds === null ? '-' : `${t.seconds} s`}  after a week: ${t.retained ? 'yes' : 'no'}`),
  ].join('\n');
}

function main(args) {
  const json = args.includes('--json');
  const files = args.filter(arg => arg !== '--json');
  if (!files.length || files.some(arg => arg.startsWith('--'))) throw new Error('usage: activation-median.mjs <file.jsonl> [more.jsonl ...] [--json]');
  const records = [];
  let invalidLines = 0, emptyFiles = 0;
  for (const file of files) {
    const parsed = parseLog(readFileSync(file, 'utf8'));
    records.push(...parsed.records);
    invalidLines += parsed.invalid;
    if (parsed.invalid) process.stderr.write(`warning: ${file}: ${parsed.invalid} line(s) not readable, skipped\n`);
    if (!parsed.records.length) { emptyFiles++; process.stderr.write(`warning: ${file}: no events\n`); }
  }
  const out = { files: files.length, invalidLines, emptyFiles, ...summarize(records) };
  process.stdout.write(`${json ? JSON.stringify(out, null, 2) : format(out)}\n`);
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { main(process.argv.slice(2)); }
  catch (error) { process.stderr.write(`${error.message}\n`); process.exitCode = 1; }
}
