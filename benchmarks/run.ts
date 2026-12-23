#!/usr/bin/env node
// Bragi deterministic regression benchmark suite ($0 LLM/network cost, runs in <5s).
// Exercises the real core context & rule-filtering engine (loadLedger, loadExamples,
// decisionsFor, examplesFor, renderContext, normalizeMediumKey, sameMedium) against
// anonymized synthetic fixtures plus the Layer A compliance scorer.
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import {
  MAX_CONTEXT_EXAMPLES,
  MAX_GLOBAL_FALLBACK_EXAMPLES,
  decisionsFor,
  examplesFor,
  loadExamples,
  loadLedger,
  normalizeMediumKey,
  renderContext,
  sameMedium,
} from '../packages/core/src/index.ts';
import {
  DEFAULT_BOOTSTRAP_ITERATIONS,
  DEFAULT_BOOTSTRAP_SEED,
  DEFAULT_COMPLIANCE_THRESHOLDS,
  formatComplianceReport,
  scoreComplianceDataset,
  type ComplianceDataset,
  type ComplianceReport,
  type ComplianceThresholds,
} from './score-compliance.ts';

export interface BenchmarkThresholds {
  expectedGlobalFallbackCap: number;
  minReductionVsFlat42: number;
  minReductionVsFlat120: number;
  compliance: Partial<ComplianceThresholds>;
}

export const DEFAULT_BENCHMARK_THRESHOLDS: BenchmarkThresholds = {
  expectedGlobalFallbackCap: 3,
  minReductionVsFlat42: 0.35,
  minReductionVsFlat120: 0.7,
  compliance: DEFAULT_COMPLIANCE_THRESHOLDS,
};

export interface CheckResult {
  id: string;
  name: string;
  passed: boolean;
  summary: string;
  failures: string[];
}

export interface MediumBudgetRow {
  key: string;
  medium: string;
  activeDecisions: number;
  renderedExamples: number;
  renderedGlobalExamples: number;
  chars: number;
  bytes: number;
  reductionCharsVsFlat42: number;
  reductionBytesVsFlat42: number;
  reductionCharsVsFlat42Stripped: number;
  reductionCharsVsFlat120: number;
  reductionBytesVsFlat120: number;
  reductionCharsVsFlat120Stripped: number;
}

export interface BenchmarkResult {
  passed: boolean;
  elapsedMs: number;
  fixtures: {
    activeDecisions: number;
    retiredDecisions: number;
    activeExamples: number;
    flat42Chars: number;
    flat42Bytes: number;
    flat42StrippedChars: number;
    flat42StrippedBytes: number;
    flat120Chars: number;
    flat120Bytes: number;
    flat120StrippedChars: number;
    flat120StrippedBytes: number;
  };
  budgets: MediumBudgetRow[];
  checks: CheckResult[];
  compliance: ComplianceReport;
}

const BENCH_MEDIA = [
  { key: 'techblog', medium: 'TechBlog', expectedMediumDecisions: 8, expectedMediumExamples: 2 },
  { key: 'x', medium: 'SNS（X @sample_writer）', expectedMediumDecisions: 8, expectedMediumExamples: 6 },
  { key: 'literary', medium: 'LiteraryNotes', expectedMediumDecisions: 8, expectedMediumExamples: 6 },
  { key: 'product', medium: 'ProductNotes', expectedMediumDecisions: 8, expectedMediumExamples: 2 },
] as const;

const X_ALIAS_VARIANTS = [
  'SNS（X @sample_writer）',
  'X（@sample_writer）',
  'SNS (X @sample_writer)',
  'X (@sample_writer)',
  'X @sample_writer',
] as const;

const utf8Bytes = (s: string) => Buffer.byteLength(s, 'utf8');
const round4 = (n: number) => Math.round(n * 10_000) / 10_000;
const stripYamlFrontmatter = (s: string) => s.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n*/gm, '');
const formatSignedPct = (reduction: number) => {
  const deltaPct = -reduction * 100;
  return `${deltaPct > 0 ? '+' : ''}${deltaPct.toFixed(1)}%`;
};
const displayWidth = (s: string) => [...s].reduce((w, ch) => w + (/[\u3000-\u9fff\uff00-\uffef]/.test(ch) ? 2 : 1), 0);
const padEndDisplay = (s: string, width: number) => s + ' '.repeat(Math.max(0, width - displayWidth(s)));

function extractRenderedIds(markdown: string, prefix: 'D' | 'E'): string[] {
  const re = new RegExp(`^### (${prefix}-\\d{4}-\\d{2}-\\d{2}-[a-z0-9-]+)`, 'gm');
  const ids: string[] = [];
  let match: RegExpExecArray | null;
  while ((match = re.exec(markdown)) !== null) {
    ids.push(match[1]);
  }
  return ids;
}

async function buildFlat42(ledgerDir: string, activeFileBasenames: Set<string>): Promise<string> {
  const names = (await readdir(ledgerDir))
    .filter((f) => f.endsWith('.md') && activeFileBasenames.has(f))
    .sort();
  const parts = ['# Writing Rules (Flat 42-rule CLAUDE.md)\n'];
  for (const name of names) {
    const raw = await readFile(path.join(ledgerDir, name), 'utf8');
    parts.push(`## ${name}\n\n${raw.trim()}\n`);
  }
  return parts.join('\n');
}

export async function runBenchmarks(options: {
  fixturesDir?: string;
  thresholds?: Partial<BenchmarkThresholds>;
  seed?: number;
  iterations?: number;
} = {}): Promise<BenchmarkResult> {
  const startedAt = performance.now();
  const fixturesDir = options.fixturesDir
    ?? path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'fixtures');
  const thresholds: BenchmarkThresholds = {
    ...DEFAULT_BENCHMARK_THRESHOLDS,
    ...options.thresholds,
    compliance: {
      ...DEFAULT_COMPLIANCE_THRESHOLDS,
      ...options.thresholds?.compliance,
    },
  };

  const ledgerDir = path.join(fixturesDir, 'ledger-42');
  const examplesDir = path.join(ledgerDir, 'examples');
  const flat120Path = path.join(fixturesDir, 'flat-120.md');
  const compliancePath = path.join(fixturesDir, 'compliance-dataset.json');

  const [{ decisions, problems }, { examples, warnings }, flat120Raw, complianceRaw] = await Promise.all([
    loadLedger(ledgerDir),
    loadExamples(examplesDir),
    readFile(flat120Path, 'utf8'),
    readFile(compliancePath, 'utf8'),
  ]);

  const activeDecisions = decisions.filter((d) => d.meta.status === 'active');
  const retiredDecisions = decisions.filter((d) => d.meta.status === 'retired');
  const activeExamples = examples.filter((e) => e.meta.status === 'active');
  const activeFileBasenames = new Set(activeDecisions.map((d) => path.basename(d.file)));
  const flat42Raw = await buildFlat42(ledgerDir, activeFileBasenames);
  const flat42Stripped = stripYamlFrontmatter(flat42Raw);
  const flat120Stripped = stripYamlFrontmatter(flat120Raw);

  const flat42Chars = flat42Raw.length;
  const flat42Bytes = utf8Bytes(flat42Raw);
  const flat42StrippedChars = flat42Stripped.length;
  const flat42StrippedBytes = utf8Bytes(flat42Stripped);
  const flat120Chars = flat120Raw.length;
  const flat120Bytes = utf8Bytes(flat120Raw);
  const flat120StrippedChars = flat120Stripped.length;
  const flat120StrippedBytes = utf8Bytes(flat120Stripped);

  const globalExampleIds = new Set(activeExamples.filter((e) => e.meta.scope === 'global').map((e) => e.meta.id));
  const newestGlobalIds = activeExamples
    .filter((e) => e.meta.scope === 'global')
    .slice(0, MAX_GLOBAL_FALLBACK_EXAMPLES)
    .map((e) => e.meta.id);

  const checks: CheckResult[] = [];

  // -------------------------------------------------------------------------
  // 1. Medium alias normalization regression (PR #164)
  // -------------------------------------------------------------------------
  {
    const failures: string[] = [];
    if (problems.length > 0) failures.push(`ledger parse problems: ${problems.map((p) => `${p.file}: ${p.message}`).join('; ')}`);
    if (warnings.length > 0) failures.push(`example parse warnings: ${warnings.map((w) => `${w.file}: ${w.message}`).join('; ')}`);

    if (!sameMedium('SNS (X)', 'X')) {
      failures.push("sameMedium('SNS (X)', 'X') returned false");
    }
    if (normalizeMediumKey('SNS (X)') !== normalizeMediumKey('X')) {
      failures.push(`normalizeMediumKey mismatch: 'SNS (X)' -> '${normalizeMediumKey('SNS (X)')}' vs 'X' -> '${normalizeMediumKey('X')}'`);
    }

    const expectedKey = normalizeMediumKey(X_ALIAS_VARIANTS[0]);
    const baselineDecisionIds = decisionsFor(decisions, { draft: 'bench-x', medium: X_ALIAS_VARIANTS[0] }).medium.map((d) => d.meta.id);
    const baselineExampleIds = examplesFor(examples, { draft: 'bench-x', medium: X_ALIAS_VARIANTS[0] }).medium.map((e) => e.meta.id);

    if (baselineDecisionIds.length !== 8) {
      failures.push(`expected 8 X medium decisions across aliases, got ${baselineDecisionIds.length}`);
    }
    if (baselineExampleIds.length !== 6) {
      failures.push(`expected 6 X medium examples across aliases, got ${baselineExampleIds.length}`);
    }

    for (const variant of X_ALIAS_VARIANTS) {
      const k = normalizeMediumKey(variant);
      if (k !== expectedKey) failures.push(`variant '${variant}' normalized to '${k}', expected '${expectedKey}'`);
      const dIds = decisionsFor(decisions, { draft: 'bench-x', medium: variant }).medium.map((d) => d.meta.id);
      const eIds = examplesFor(examples, { draft: 'bench-x', medium: variant }).medium.map((e) => e.meta.id);
      if (JSON.stringify(dIds) !== JSON.stringify(baselineDecisionIds)) {
        failures.push(`variant '${variant}' captured ${dIds.length} decisions instead of ${baselineDecisionIds.length}`);
      }
      if (JSON.stringify(eIds) !== JSON.stringify(baselineExampleIds)) {
        failures.push(`variant '${variant}' captured ${eIds.length} examples instead of ${baselineExampleIds.length}`);
      }
    }

    checks.push({
      id: 'medium-alias-normalization',
      name: 'Medium alias normalization (PR #164)',
      passed: failures.length === 0,
      summary: `${X_ALIAS_VARIANTS.length} X aliases + SNS(X)<->X resolve identically (${baselineDecisionIds.length}/8 rules, ${baselineExampleIds.length}/6 examples)`,
      failures,
    });
  }

  // Render all 4 media once for checks 2, 3, and 4
  const renderedByMedium = BENCH_MEDIA.map((m) => {
    const target = { draft: `bench-${m.key}`, medium: m.medium };
    const matched = decisionsFor(decisions, target);
    const matchedExamples = examplesFor(examples, target);
    const markdown = renderContext(decisions, target, examples);
    const renderedDecisionIds = extractRenderedIds(markdown, 'D');
    const renderedExampleIds = extractRenderedIds(markdown, 'E');
    const renderedGlobalIds = renderedExampleIds.filter((id) => globalExampleIds.has(id));
    return {
      spec: m,
      target,
      matched,
      matchedExamples,
      markdown,
      renderedDecisionIds,
      renderedExampleIds,
      renderedGlobalIds,
      chars: markdown.length,
      bytes: utf8Bytes(markdown),
    };
  });

  // -------------------------------------------------------------------------
  // 2. Global fallback example cap regression (PR #164)
  // -------------------------------------------------------------------------
  {
    const failures: string[] = [];
    if (MAX_GLOBAL_FALLBACK_EXAMPLES !== thresholds.expectedGlobalFallbackCap) {
      failures.push(
        `MAX_GLOBAL_FALLBACK_EXAMPLES is ${MAX_GLOBAL_FALLBACK_EXAMPLES}, expected ${thresholds.expectedGlobalFallbackCap}`,
      );
    }

    for (const r of renderedByMedium) {
      if (r.renderedExampleIds.length > MAX_CONTEXT_EXAMPLES) {
        failures.push(`${r.spec.medium}: rendered ${r.renderedExampleIds.length} examples > MAX_CONTEXT_EXAMPLES (${MAX_CONTEXT_EXAMPLES})`);
      }
      if (r.renderedGlobalIds.length > thresholds.expectedGlobalFallbackCap) {
        failures.push(
          `${r.spec.medium}: rendered ${r.renderedGlobalIds.length} global fallback examples > cap (${thresholds.expectedGlobalFallbackCap})`,
        );
      }
      // Every medium in the fixture has <= 6 medium examples and 20 global examples available,
      // so global fallback should be capped at exactly MAX_GLOBAL_FALLBACK_EXAMPLES (newest first).
      if (r.renderedGlobalIds.length !== thresholds.expectedGlobalFallbackCap) {
        failures.push(
          `${r.spec.medium}: expected exactly ${thresholds.expectedGlobalFallbackCap} global fallback examples, got ${r.renderedGlobalIds.length}`,
        );
      }
      if (JSON.stringify(r.renderedGlobalIds) !== JSON.stringify(newestGlobalIds)) {
        failures.push(`${r.spec.medium}: global fallback examples were not the newest ${MAX_GLOBAL_FALLBACK_EXAMPLES}`);
      }
      if (!r.markdown.includes(`共通は新しい順に ${MAX_GLOBAL_FALLBACK_EXAMPLES}件まで`)) {
        failures.push(`${r.spec.medium}: missing global cap disclosure notice in rendered context`);
      }
    }

    checks.push({
      id: 'global-fallback-example-cap',
      name: 'Global fallback example cap (PR #164)',
      passed: failures.length === 0,
      summary: `global fallbacks capped at ${MAX_GLOBAL_FALLBACK_EXAMPLES}/${globalExampleIds.size} across all 4 media (max total ${Math.max(...renderedByMedium.map((r) => r.renderedExampleIds.length))}/${MAX_CONTEXT_EXAMPLES})`,
      failures,
    });
  }

  // -------------------------------------------------------------------------
  // 3. Cross-medium isolation & retired-rule exclusion
  // -------------------------------------------------------------------------
  {
    const failures: string[] = [];
    const retiredIds = retiredDecisions.map((d) => d.meta.id);
    if (retiredIds.length === 0) failures.push('fixture should include at least one retired decision');

    for (const r of renderedByMedium) {
      const expectedDecisionCount = 10 + r.spec.expectedMediumDecisions;
      if (r.renderedDecisionIds.length !== expectedDecisionCount) {
        failures.push(`${r.spec.medium}: expected ${expectedDecisionCount} active decisions, rendered ${r.renderedDecisionIds.length}`);
      }
      if (r.matched.medium.length !== r.spec.expectedMediumDecisions) {
        failures.push(`${r.spec.medium}: expected ${r.spec.expectedMediumDecisions} medium decisions, got ${r.matched.medium.length}`);
      }
      // Ensure NO foreign medium decisions or examples appear
      for (const d of activeDecisions) {
        if (d.meta.scope === 'medium' && !sameMedium(d.meta.medium, r.spec.medium)) {
          if (r.markdown.includes(d.meta.id)) {
            failures.push(`${r.spec.medium}: leaked foreign medium decision ${d.meta.id} (${d.meta.medium})`);
          }
        }
      }
      for (const e of activeExamples) {
        if (e.meta.scope === 'medium' && !sameMedium(e.meta.medium, r.spec.medium)) {
          if (r.markdown.includes(e.meta.id)) {
            failures.push(`${r.spec.medium}: leaked foreign medium example ${e.meta.id} (${e.meta.medium})`);
          }
        }
      }
      // Ensure NO retired decisions appear
      for (const rid of retiredIds) {
        if (r.markdown.includes(rid)) {
          failures.push(`${r.spec.medium}: leaked retired decision ${rid}`);
        }
      }
    }

    checks.push({
      id: 'cross-medium-isolation',
      name: 'Cross-medium isolation & retired exclusion',
      passed: failures.length === 0,
      summary: `0 cross-medium leaks and 0 retired leaks (${retiredIds.length} retired guarded) across all 4 media`,
      failures,
    });
  }

  // -------------------------------------------------------------------------
  // 4. Context budget reduction vs flat 42-rule & flat 120-rule CLAUDE.md
  // -------------------------------------------------------------------------
  const budgets: MediumBudgetRow[] = [];
  {
    const failures: string[] = [];
    for (const r of renderedByMedium) {
      const redChars42 = round4(1 - r.chars / flat42Chars);
      const redBytes42 = round4(1 - r.bytes / flat42Bytes);
      const redChars42Stripped = round4(1 - r.chars / flat42StrippedChars);
      const redChars120 = round4(1 - r.chars / flat120Chars);
      const redBytes120 = round4(1 - r.bytes / flat120Bytes);
      const redChars120Stripped = round4(1 - r.chars / flat120StrippedChars);

      budgets.push({
        key: r.spec.key,
        medium: r.spec.medium,
        activeDecisions: r.renderedDecisionIds.length,
        renderedExamples: r.renderedExampleIds.length,
        renderedGlobalExamples: r.renderedGlobalIds.length,
        chars: r.chars,
        bytes: r.bytes,
        reductionCharsVsFlat42: redChars42,
        reductionBytesVsFlat42: redBytes42,
        reductionCharsVsFlat42Stripped: redChars42Stripped,
        reductionCharsVsFlat120: redChars120,
        reductionBytesVsFlat120: redBytes120,
        reductionCharsVsFlat120Stripped: redChars120Stripped,
      });

      if (redChars42 < thresholds.minReductionVsFlat42) {
        failures.push(`${r.spec.medium}: char reduction vs flat-42 ${(redChars42 * 100).toFixed(1)}% < ${(thresholds.minReductionVsFlat42 * 100).toFixed(1)}%`);
      }
      if (redBytes42 < thresholds.minReductionVsFlat42) {
        failures.push(`${r.spec.medium}: byte reduction vs flat-42 ${(redBytes42 * 100).toFixed(1)}% < ${(thresholds.minReductionVsFlat42 * 100).toFixed(1)}%`);
      }
      if (redChars120 < thresholds.minReductionVsFlat120) {
        failures.push(`${r.spec.medium}: char reduction vs flat-120 ${(redChars120 * 100).toFixed(1)}% < ${(thresholds.minReductionVsFlat120 * 100).toFixed(1)}%`);
      }
      if (redBytes120 < thresholds.minReductionVsFlat120) {
        failures.push(`${r.spec.medium}: byte reduction vs flat-120 ${(redBytes120 * 100).toFixed(1)}% < ${(thresholds.minReductionVsFlat120 * 100).toFixed(1)}%`);
      }
    }

    const min42 = Math.min(...budgets.map((b) => b.reductionCharsVsFlat42)) * 100;
    const max42 = Math.max(...budgets.map((b) => b.reductionCharsVsFlat42)) * 100;
    const min42Stripped = Math.min(...budgets.map((b) => b.reductionCharsVsFlat42Stripped)) * 100;
    const max42Stripped = Math.max(...budgets.map((b) => b.reductionCharsVsFlat42Stripped)) * 100;
    const min120 = Math.min(...budgets.map((b) => b.reductionCharsVsFlat120)) * 100;
    const max120 = Math.max(...budgets.map((b) => b.reductionCharsVsFlat120)) * 100;
    const min120Stripped = Math.min(...budgets.map((b) => b.reductionCharsVsFlat120Stripped)) * 100;
    const max120Stripped = Math.max(...budgets.map((b) => b.reductionCharsVsFlat120Stripped)) * 100;

    checks.push({
      id: 'context-budget-reduction',
      name: 'Context budget vs flat CLAUDE.md (raw & YAML-stripped)',
      passed: failures.length === 0,
      summary: `raw incl. YAML: ${min42.toFixed(1)}-${max42.toFixed(1)}% smaller vs flat-42 (>=${(thresholds.minReductionVsFlat42 * 100).toFixed(0)}%), ${min120.toFixed(1)}-${max120.toFixed(1)}% vs flat-120 (>=${(thresholds.minReductionVsFlat120 * 100).toFixed(0)}%); YAML-stripped: ${min42Stripped.toFixed(1)}-${max42Stripped.toFixed(1)}% shorter vs flat-42, ${min120Stripped.toFixed(1)}-${max120Stripped.toFixed(1)}% shorter vs flat-120 (added rules are out of scope for the benchmarked media)`,
      failures,
    });
  }

  // -------------------------------------------------------------------------
  // 5. Layer A deterministic compliance scorer + paired bootstrap 95% CI
  // -------------------------------------------------------------------------
  const complianceDataset = JSON.parse(complianceRaw) as ComplianceDataset;
  const compliance = scoreComplianceDataset(complianceDataset, {
    seed: options.seed ?? DEFAULT_BOOTSTRAP_SEED,
    iterations: options.iterations ?? DEFAULT_BOOTSTRAP_ITERATIONS,
    thresholds: thresholds.compliance,
  });

  const deltaBase = compliance.bootstrap.bragiMinusBaseline;
  checks.push({
    id: 'layer-a-compliance',
    name: 'Layer A deterministic compliance & bootstrap CI',
    passed: compliance.passed,
    summary: deltaBase
      ? `Bragi ${(compliance.armMeans.arm2_bragi * 100).toFixed(1)}% vs Baseline ${(compliance.armMeans.arm0_baseline * 100).toFixed(1)}% (+${(deltaBase.meanDiff * 100).toFixed(1)} pp, 95% CI [+${(deltaBase.ci95Low * 100).toFixed(1)}, +${(deltaBase.ci95High * 100).toFixed(1)} pp], P(>0)=${deltaBase.probGt0.toFixed(4)})`
      : 'scored dataset',
    failures: compliance.failures,
  });

  const elapsedMs = Math.round((performance.now() - startedAt) * 10) / 10;
  return {
    passed: checks.every((c) => c.passed),
    elapsedMs,
    fixtures: {
      activeDecisions: activeDecisions.length,
      retiredDecisions: retiredDecisions.length,
      activeExamples: activeExamples.length,
      flat42Chars,
      flat42Bytes,
      flat42StrippedChars,
      flat42StrippedBytes,
      flat120Chars,
      flat120Bytes,
      flat120StrippedChars,
      flat120StrippedBytes,
    },
    budgets,
    checks,
    compliance,
  };
}

export function formatBenchmarkResult(res: BenchmarkResult): string {
  const flat42YamlPct = ((1 - res.fixtures.flat42StrippedChars / res.fixtures.flat42Chars) * 100).toFixed(1);
  const flat120YamlPct = ((1 - res.fixtures.flat120StrippedChars / res.fixtures.flat120Chars) * 100).toFixed(1);
  const lines: string[] = [
    '=== Bragi Deterministic Regression Benchmark ($0 local) ===',
    `Fixtures: ${res.fixtures.activeDecisions} active decisions (+${res.fixtures.retiredDecisions} retired), ${res.fixtures.activeExamples} golden examples`,
    `Flat baselines (raw incl. YAML): flat-42 = ${res.fixtures.flat42Chars.toLocaleString()} chars (${(res.fixtures.flat42Bytes / 1024).toFixed(1)} KB, ${flat42YamlPct}% YAML) | flat-120 = ${res.fixtures.flat120Chars.toLocaleString()} chars (${(res.fixtures.flat120Bytes / 1024).toFixed(1)} KB, ${flat120YamlPct}% YAML)`,
    `Flat baselines (YAML-stripped):  flat-42 = ${res.fixtures.flat42StrippedChars.toLocaleString()} chars (${(res.fixtures.flat42StrippedBytes / 1024).toFixed(1)} KB) | flat-120 = ${res.fixtures.flat120StrippedChars.toLocaleString()} chars (${(res.fixtures.flat120StrippedBytes / 1024).toFixed(1)} KB)`,
    '',
    'Context Budget by Medium (Bragi includes Golden Examples; flat baselines do not):',
    '  Medium                    Rules  Ex(G)    Chars    Bytes   flat-42(raw)  flat-42(noYAML)  flat-120(raw)  flat-120(noYAML)',
    '  ------------------------  -----  -----  -------  -------   ------------  ---------------  -------------  ----------------',
  ];

  for (const b of res.budgets) {
    lines.push(
      `  ${padEndDisplay(b.medium, 24)}  ${String(b.activeDecisions).padStart(5)}  ${`${b.renderedExamples}(${b.renderedGlobalExamples})`.padStart(5)}  ${String(b.chars).padStart(7)}  ${String(b.bytes).padStart(7)}   ${formatSignedPct(b.reductionCharsVsFlat42).padStart(12)}  ${formatSignedPct(b.reductionCharsVsFlat42Stripped).padStart(15)}  ${formatSignedPct(b.reductionCharsVsFlat120).padStart(13)}  ${formatSignedPct(b.reductionCharsVsFlat120Stripped).padStart(16)}`,
    );
  }

  lines.push('', formatComplianceReport(res.compliance), '', 'Invariant Checks:');
  for (const c of res.checks) {
    lines.push(`  [${c.passed ? 'PASS' : 'FAIL'}] ${c.name}: ${c.summary}`);
    for (const f of c.failures) {
      lines.push(`         -> ${f}`);
    }
  }
  lines.push('', `Result: ${res.passed ? 'PASS' : 'FAIL'} (${res.elapsedMs.toFixed(1)} ms, $0 LLM/network cost)`);
  return lines.join('\n');
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const json = process.argv.includes('--json');
  try {
    const result = await runBenchmarks();
    if (json) {
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    } else {
      process.stdout.write(`${formatBenchmarkResult(result)}\n`);
    }
    if (!result.passed) process.exitCode = 1;
  } catch (err) {
    process.stderr.write(`benchmark error: ${(err as Error).message}\n`);
    process.exitCode = 2;
  }
}
