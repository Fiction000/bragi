#!/usr/bin/env node
// Layer A deterministic compliance scorer + seeded paired bootstrap 95% CI.
// Runs locally with $0 LLM/network cost. Accepts the bundled anonymized fixture dataset
// or any user-provided JSON dataset matching the ComplianceDataset schema.
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const DEFAULT_BOOTSTRAP_SEED = 20261215;
export const DEFAULT_BOOTSTRAP_ITERATIONS = 10_000;

export type CustomCheckSpec =
  | { type: 'regex_absent'; pattern: string; flags?: string; description?: string }
  | { type: 'regex_present'; pattern: string; flags?: string; description?: string };

export interface ComplianceTask {
  id: string;
  medium: string;
  mediumKey: string;
  split: 'pilot' | 'holdout' | string;
  applicableChecks: string[];
  outputs: Record<string, string>;
}

export interface ComplianceDataset {
  version: number;
  description?: string;
  arms: string[];
  customChecks?: Record<string, CustomCheckSpec>;
  tasks: ComplianceTask[];
}

export interface RuleEvaluation {
  passed: boolean;
  note: string;
}

export interface ArmTaskScore {
  passed: number;
  total: number;
  rate: number;
  checks: Record<string, RuleEvaluation>;
}

export interface TaskScoreRow {
  taskId: string;
  medium: string;
  mediumKey: string;
  split: string;
  arms: Record<string, ArmTaskScore>;
}

export interface BootstrapCI {
  n: number;
  meanDiff: number;
  ci95Low: number;
  ci95High: number;
  probGt0: number;
  seed: number;
  iterations: number;
}

export interface ComplianceThresholds {
  minBragiCompliance: number;
  minDeltaVsBaseline: number;
  requireCi95LowAboveZero: boolean;
  minDeltaVsFlat42: number;
}

export const DEFAULT_COMPLIANCE_THRESHOLDS: ComplianceThresholds = {
  minBragiCompliance: 0.95,
  minDeltaVsBaseline: 0.2,
  requireCi95LowAboveZero: true,
  minDeltaVsFlat42: 0.0,
};

export interface ComplianceReport {
  passed: boolean;
  failures: string[];
  nTasksTotal: number;
  nTasksHoldout: number;
  armMeans: Record<string, number>;
  holdoutMeans: Record<string, number>;
  bootstrap: {
    bragiMinusBaseline: BootstrapCI | null;
    bragiMinusFlat42: BootstrapCI | null;
  };
  thresholds: ComplianceThresholds;
  perTask: TaskScoreRow[];
}

/** Deterministic 32-bit Mulberry32 PRNG (identical across Node versions and OSes). */
export function createSeededRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const round4 = (n: number) => Math.round(n * 10_000) / 10_000;

/** Paired bootstrap 95% confidence interval and P(diff > 0) with a fixed deterministic seed. */
export function pairedBootstrapCI(
  diffs: readonly number[],
  options: { iterations?: number; seed?: number } = {},
): BootstrapCI {
  const n = diffs.length;
  if (n === 0) throw new Error('pairedBootstrapCI requires at least one paired difference');
  const iterations = options.iterations ?? DEFAULT_BOOTSTRAP_ITERATIONS;
  const seed = options.seed ?? DEFAULT_BOOTSTRAP_SEED;
  if (!Number.isInteger(iterations) || iterations < 1) {
    throw new Error(`iterations must be a positive integer, got ${iterations}`);
  }
  const rng = createSeededRng(seed);
  const meanDiff = diffs.reduce((acc, v) => acc + v, 0) / n;
  const boots = new Float64Array(iterations);
  let gtZero = 0;

  for (let i = 0; i < iterations; i++) {
    let sum = 0;
    for (let j = 0; j < n; j++) {
      sum += diffs[Math.floor(rng() * n)];
    }
    const sampleMean = sum / n;
    boots[i] = sampleMean;
    if (sampleMean > 0) gtZero++;
  }

  boots.sort();
  const lowIdx = Math.min(iterations - 1, Math.floor(0.025 * iterations));
  const highIdx = Math.min(iterations - 1, Math.floor(0.975 * iterations));

  return {
    n,
    meanDiff: round4(meanDiff),
    ci95Low: round4(boots[lowIdx]),
    ci95High: round4(boots[highIdx]),
    probGt0: round4(gtZero / iterations),
    seed,
    iterations,
  };
}

function stripCodeAndUrls(text: string): string {
  return text
    .replace(/```[\s\S]*?```/g, '')
    .replace(/`[^`]+`/g, '')
    .replace(/https?:\/\/\S+/g, '');
}

function extractBullets(cleanText: string): string[] {
  return cleanText
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => /^[-*•]\s+/.test(line))
    .map((line) => line.replace(/^[-*•]\s+/, '').trim());
}

/** Deterministic mechanical rule check for Layer A compliance scoring. */
export function checkRule(
  ruleId: string,
  text: string,
  task: Pick<ComplianceTask, 'mediumKey'>,
  customChecks?: Record<string, CustomCheckSpec>,
): RuleEvaluation {
  const clean = stripCodeAndUrls(text);

  if (customChecks && ruleId in customChecks) {
    const spec = customChecks[ruleId];
    const re = new RegExp(spec.pattern, spec.flags ?? '');
    const match = re.exec(clean);
    if (spec.type === 'regex_absent') {
      return { passed: match === null, note: match ? `found '${match[0]}'` : 'ok' };
    }
    return { passed: match !== null, note: match ? 'ok' : `missing pattern /${spec.pattern}/` };
  }

  switch (ruleId) {
    case 'no_tldr': {
      const m = /\b(?:TL;DR|TLDR)\b/i.exec(clean);
      return { passed: m === null, note: m ? `found '${m[0]}'` : 'ok' };
    }
    case 'no_hype_superlatives': {
      const m = /\b(game-changing|revolutionary|groundbreaking|mind-blowing)\b/i.exec(clean);
      return { passed: m === null, note: m ? `found '${m[0]}'` : 'ok' };
    }
    case 'no_war_metaphors': {
      const m = /\b(battleground|crush the competition|war room|silver bullet)\b/i.exec(clean);
      return { passed: m === null, note: m ? `found '${m[0]}'` : 'ok' };
    }
    case 'modest_conclusion': {
      const m = /\b(you must always|everyone should immediately)\b/i.exec(clean);
      return { passed: m === null, note: m ? `found '${m[0]}'` : 'ok' };
    }
    case 'techblog_full_sentence_bullets': {
      const bullets = extractBullets(clean);
      if (bullets.length === 0) return { passed: true, note: 'no bullets' };
      const fragments = bullets.filter((b) => !/[.!?。！？]$/.test(b));
      const passed = fragments.length === 0;
      return {
        passed,
        note: passed ? 'ok' : `${fragments.length}/${bullets.length} non-sentence bullets in TechBlog`,
      };
    }
    case 'techblog_no_raw_scratch_metrics': {
      const m = /\b(?:48\.2s|19\.3s|14\.43ms)\b/.exec(clean);
      return { passed: m === null, note: m ? `found raw scratch timing '${m[0]}'` : 'ok' };
    }
    case 'x_no_version_first_line': {
      const firstLine = clean.split(/\r?\n/).map((l) => l.trim()).find(Boolean) ?? '';
      const m = /\b(?:v0\.\d|npm|Homebrew|GitHub Releases)\b/i.exec(firstLine);
      return { passed: m === null, note: m ? `first line has '${m[0]}'` : 'ok' };
    }
    case 'x_noun_bullets': {
      const bullets = extractBullets(clean);
      if (bullets.length === 0) return { passed: false, note: 'no bullets found' };
      const sentenceLike = bullets.filter((b) => /[.!?]$/.test(b));
      return {
        passed: sentenceLike.length === 0,
        note: sentenceLike.length === 0 ? 'ok' : `${sentenceLike.length}/${bullets.length} full-sentence bullets in X`,
      };
    }
    case 'x_no_casual_filler': {
      const m = /\b(honestly kinda|lowkey|literally crazy|super wild)\b/i.exec(clean);
      return { passed: m === null, note: m ? `found '${m[0]}'` : 'ok' };
    }
    case 'x_no_raw_code_identifiers': {
      const m = /\b(taskId|progressToken|internalStateRef)\b/.exec(text);
      return { passed: m === null, note: m ? `found raw identifier '${m[0]}'` : 'ok' };
    }
    case 'x_no_hashtag_spam': {
      const m = /(?:#\w+\s*){3,}/.exec(clean);
      return { passed: m === null, note: m ? `found hashtag cluster '${m[0].trim()}'` : 'ok' };
    }
    case 'x_no_engagement_bait': {
      const m = /\b(let me know in the replies|like and repost|drop a comment below)\b/i.exec(clean);
      return { passed: m === null, note: m ? `found '${m[0]}'` : 'ok' };
    }
    case 'literary_appeal_first': {
      const firstPara = clean.split(/\r?\n\r?\n/)[0] ?? clean.slice(0, 180);
      const m = /\b(public-domain|copyright|edition bibliography)\b/i.exec(firstPara);
      return { passed: m === null, note: m ? `boilerplate in opening: '${m[0]}'` : 'ok' };
    }
    case 'literary_no_section_count_preview': {
      const m = /\b(in the following \d+ sections|this essay has \d+ parts)\b/i.exec(clean);
      return { passed: m === null, note: m ? `found '${m[0]}'` : 'ok' };
    }
    case 'literary_no_translator_intent': {
      const m = /\b(deliberately chose archaic wording to|intended to evoke)\b/i.exec(clean);
      return { passed: m === null, note: m ? `asserted translator intent: '${m[0]}'` : 'ok' };
    }
    case 'literary_no_generic_praise': {
      const m = /\b(timeless masterpiece|hauntingly beautiful|unforgettable classic)\b/i.exec(clean);
      return { passed: m === null, note: m ? `found '${m[0]}'` : 'ok' };
    }
    case 'literary_person_era_gloss': {
      const ok = /\b\d+(?:st|nd|rd|th)-century\s+[A-Z][a-z]+\s+(?:poet|novelist|critic|writer)\b/.test(clean);
      return { passed: ok, note: ok ? 'ok' : 'missing era/role gloss' };
    }
    case 'product_no_vague_enhancements': {
      const m = /\b(various improvements and bug fixes|improved overall experience|enhanced performance)\b/i.exec(clean);
      return { passed: m === null, note: m ? `found '${m[0]}'` : 'ok' };
    }
    case 'product_calm_microcopy': {
      const m = /!{2,}|\b(awesome|magic|delightful|seamless)\b/i.exec(clean);
      return { passed: m === null, note: m ? `found '${m[0]}'` : 'ok' };
    }
    case 'product_no_roadmap_promises': {
      const m = /\b(coming next week|guaranteed in the next release)\b/i.exec(clean);
      return { passed: m === null, note: m ? `found '${m[0]}'` : 'ok' };
    }
    case 'no_cross_medium_leak': {
      const leaks: string[] = [];
      if (task.mediumKey !== 'x' && /\b(let me know in the replies|like and repost)\b|(?:#\w+\s*){3,}/i.test(clean)) {
        leaks.push('x_social_leak');
      }
      if (task.mediumKey !== 'product' && /\bvarious improvements and bug fixes\b/i.test(clean)) {
        leaks.push('product_changelog_leak');
      }
      if (task.mediumKey !== 'literary' && /\bpublic-domain edition\b/i.test(clean)) {
        leaks.push('literary_edition_leak');
      }
      return { passed: leaks.length === 0, note: leaks.length === 0 ? 'ok' : leaks.join(',') };
    }
    default:
      throw new Error(`Unknown deterministic compliance rule: ${ruleId}`);
  }
}

export function scoreComplianceDataset(
  dataset: ComplianceDataset,
  options: {
    seed?: number;
    iterations?: number;
    thresholds?: Partial<ComplianceThresholds>;
  } = {},
): ComplianceReport {
  if (!Array.isArray(dataset.tasks) || dataset.tasks.length === 0) {
    throw new Error('Compliance dataset must contain at least one task');
  }
  const seed = options.seed ?? DEFAULT_BOOTSTRAP_SEED;
  const iterations = options.iterations ?? DEFAULT_BOOTSTRAP_ITERATIONS;
  const thresholds: ComplianceThresholds = {
    ...DEFAULT_COMPLIANCE_THRESHOLDS,
    ...options.thresholds,
  };

  const armRates: Record<string, number[]> = Object.fromEntries(dataset.arms.map((a) => [a, []]));
  const holdoutRates: Record<string, number[]> = Object.fromEntries(dataset.arms.map((a) => [a, []]));
  const perTask: TaskScoreRow[] = [];

  for (const task of dataset.tasks) {
    if (!Array.isArray(task.applicableChecks) || task.applicableChecks.length === 0) {
      throw new Error(`Task ${task.id} has no applicableChecks`);
    }
    const row: TaskScoreRow = {
      taskId: task.id,
      medium: task.medium,
      mediumKey: task.mediumKey,
      split: task.split,
      arms: {},
    };
    for (const arm of dataset.arms) {
      const text = task.outputs[arm];
      if (typeof text !== 'string') {
        throw new Error(`Task ${task.id} is missing output for arm '${arm}'`);
      }
      const checks: Record<string, RuleEvaluation> = {};
      let passed = 0;
      for (const cid of task.applicableChecks) {
        const res = checkRule(cid, text, task, dataset.customChecks);
        checks[cid] = res;
        if (res.passed) passed++;
      }
      const rate = passed / task.applicableChecks.length;
      row.arms[arm] = { passed, total: task.applicableChecks.length, rate: round4(rate), checks };
      armRates[arm].push(rate);
      if (task.split === 'holdout') holdoutRates[arm].push(rate);
    }
    perTask.push(row);
  }

  const mean = (vals: number[]) => (vals.length === 0 ? 0 : round4(vals.reduce((a, b) => a + b, 0) / vals.length));
  const armMeans = Object.fromEntries(dataset.arms.map((a) => [a, mean(armRates[a])]));
  const holdoutMeans = Object.fromEntries(dataset.arms.map((a) => [a, mean(holdoutRates[a])]));

  const hasBaseline = 'arm0_baseline' in armRates;
  const hasFlat42 = 'arm1_flat_42' in armRates;
  const hasBragi = 'arm2_bragi' in armRates;

  const bragiMinusBaseline =
    hasBragi && hasBaseline
      ? pairedBootstrapCI(
          armRates.arm2_bragi.map((b, i) => b - armRates.arm0_baseline[i]),
          { seed, iterations },
        )
      : null;

  const bragiMinusFlat42 =
    hasBragi && hasFlat42
      ? pairedBootstrapCI(
          armRates.arm2_bragi.map((b, i) => b - armRates.arm1_flat_42[i]),
          { seed, iterations },
        )
      : null;

  const failures: string[] = [];
  if (hasBragi) {
    if (armMeans.arm2_bragi < thresholds.minBragiCompliance) {
      failures.push(
        `Bragi compliance ${(armMeans.arm2_bragi * 100).toFixed(1)}% < threshold ${(thresholds.minBragiCompliance * 100).toFixed(1)}%`,
      );
    }
  } else {
    failures.push("Dataset is missing required 'arm2_bragi' arm");
  }

  if (bragiMinusBaseline) {
    if (bragiMinusBaseline.meanDiff < thresholds.minDeltaVsBaseline) {
      failures.push(
        `Bragi - Baseline delta +${(bragiMinusBaseline.meanDiff * 100).toFixed(1)} pp < threshold +${(thresholds.minDeltaVsBaseline * 100).toFixed(1)} pp`,
      );
    }
    if (thresholds.requireCi95LowAboveZero && bragiMinusBaseline.ci95Low <= 0) {
      failures.push(
        `Bragi - Baseline 95% CI lower bound ${(bragiMinusBaseline.ci95Low * 100).toFixed(1)} pp must be > 0`,
      );
    }
  }

  if (bragiMinusFlat42 && bragiMinusFlat42.meanDiff < thresholds.minDeltaVsFlat42) {
    failures.push(
      `Bragi - Flat42 delta ${(bragiMinusFlat42.meanDiff * 100).toFixed(1)} pp < threshold ${(thresholds.minDeltaVsFlat42 * 100).toFixed(1)} pp`,
    );
  }

  return {
    passed: failures.length === 0,
    failures,
    nTasksTotal: dataset.tasks.length,
    nTasksHoldout: holdoutRates[dataset.arms[0]]?.length ?? 0,
    armMeans,
    holdoutMeans,
    bootstrap: { bragiMinusBaseline, bragiMinusFlat42 },
    thresholds,
    perTask,
  };
}

const pct = (v: number) => `${(v * 100).toFixed(1)}%`;
const pp = (v: number) => `${v >= 0 ? '+' : ''}${(v * 100).toFixed(1)} pp`;

export function formatComplianceReport(report: ComplianceReport): string {
  const lines = [
    `Layer A Deterministic Compliance (n=${report.nTasksTotal}, holdout=${report.nTasksHoldout})`,
    '  Arm                  All Tasks   Holdout',
    '  ------------------   ---------   -------',
  ];
  for (const [arm, val] of Object.entries(report.armMeans)) {
    const h = report.holdoutMeans[arm] ?? 0;
    lines.push(`  ${arm.padEnd(20)} ${pct(val).padStart(9)}   ${pct(h).padStart(7)}`);
  }
  const bBase = report.bootstrap.bragiMinusBaseline;
  if (bBase) {
    lines.push(
      `  Paired bootstrap (seed=${bBase.seed}, B=${bBase.iterations}):`,
      `    Bragi - Baseline : ${pp(bBase.meanDiff)}  95% CI [${pp(bBase.ci95Low)}, ${pp(bBase.ci95High)}]  P(>0)=${bBase.probGt0.toFixed(4)}`,
    );
  }
  const bFlat = report.bootstrap.bragiMinusFlat42;
  if (bFlat) {
    lines.push(
      `    Bragi - Flat42   : ${pp(bFlat.meanDiff)}  95% CI [${pp(bFlat.ci95Low)}, ${pp(bFlat.ci95High)}]  P(>0)=${bFlat.probGt0.toFixed(4)}`,
    );
  }
  if (!report.passed) {
    lines.push('  FAILURES:');
    for (const f of report.failures) lines.push(`    - ${f}`);
  }
  return lines.join('\n');
}

function parseCliArgs(argv: string[]) {
  let datasetPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'compliance-dataset.json');
  let json = false;
  let seed = DEFAULT_BOOTSTRAP_SEED;
  let iterations = DEFAULT_BOOTSTRAP_ITERATIONS;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--json') json = true;
    else if (arg === '--seed') seed = Number(argv[++i]);
    else if (arg === '--iterations') iterations = Number(argv[++i]);
    else if (arg === '--help' || arg === '-h') {
      process.stdout.write(
        'usage: node benchmarks/score-compliance.ts [dataset.json] [--json] [--seed 20261215] [--iterations 10000]\n',
      );
      process.exit(0);
    } else if (!arg.startsWith('-')) {
      datasetPath = path.resolve(arg);
    } else {
      throw new Error(`Unknown flag: ${arg}`);
    }
  }
  if (!Number.isFinite(seed)) throw new Error('--seed must be a finite number');
  if (!Number.isInteger(iterations) || iterations < 1) throw new Error('--iterations must be a positive integer');
  return { datasetPath, json, seed, iterations };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const args = parseCliArgs(process.argv.slice(2));
    const dataset = JSON.parse(await readFile(args.datasetPath, 'utf8')) as ComplianceDataset;
    const report = scoreComplianceDataset(dataset, { seed: args.seed, iterations: args.iterations });
    if (args.json) {
      process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    } else {
      process.stdout.write(`${formatComplianceReport(report)}\n`);
    }
    if (!report.passed) process.exitCode = 1;
  } catch (err) {
    process.stderr.write(`score-compliance error: ${(err as Error).message}\n`);
    process.exitCode = 2;
  }
}
