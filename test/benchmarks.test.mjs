import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { runBenchmarks } from '../benchmarks/run.ts';
import {
  DEFAULT_BOOTSTRAP_SEED,
  pairedBootstrapCI,
  scoreComplianceDataset,
} from '../benchmarks/score-compliance.ts';

const execFileAsync = promisify(execFile);
const repoRoot = path.resolve(import.meta.dirname, '..');
const benchmarksDir = path.join(repoRoot, 'benchmarks');

test('benchmarks: deterministic regression suite passes all invariants quickly via API and CLI', async () => {
  const result = await runBenchmarks();
  assert.equal(result.passed, true, JSON.stringify(result.checks, null, 2));
  assert.equal(result.checks.length, 5);
  for (const check of result.checks) {
    assert.equal(check.passed, true, `${check.id} failed: ${check.failures.join('; ')}`);
  }
  assert.equal(result.fixtures.activeDecisions, 42);
  assert.equal(result.fixtures.retiredDecisions, 2);
  assert.equal(result.fixtures.activeExamples, 36);
  assert.ok(
    result.fixtures.flat42StrippedChars > 0 && result.fixtures.flat42StrippedChars < result.fixtures.flat42Chars,
    `expected YAML-stripped flat-42 (${result.fixtures.flat42StrippedChars}) < raw (${result.fixtures.flat42Chars})`,
  );
  assert.ok(
    result.fixtures.flat120StrippedChars > 0 && result.fixtures.flat120StrippedChars < result.fixtures.flat120Chars,
    `expected YAML-stripped flat-120 (${result.fixtures.flat120StrippedChars}) < raw (${result.fixtures.flat120Chars})`,
  );
  for (const row of result.budgets) {
    assert.ok(
      row.reductionCharsVsFlat120Stripped > 0.6,
      `expected YAML-stripped flat-120 reduction > 60% for ${row.medium}, got ${(row.reductionCharsVsFlat120Stripped * 100).toFixed(1)}%`,
    );
  }
  assert.ok(result.elapsedMs < 5_000, `benchmark took ${result.elapsedMs}ms (>= 5000ms budget)`);

  // CLI subprocess smoke check
  const { stdout } = await execFileAsync(process.execPath, [path.join(benchmarksDir, 'run.ts'), '--json'], {
    cwd: repoRoot,
  });
  const parsed = JSON.parse(stdout);
  assert.equal(parsed.passed, true);
  assert.equal(parsed.checks.length, 5);
});

test('benchmarks: pairedBootstrapCI is bit-for-bit deterministic with fixed seed 20261215', () => {
  const diffs = [0.25, 0.5, 0.0, 0.25, 0.5, 0.75, 0.25, 0.25];
  const a = pairedBootstrapCI(diffs, { seed: DEFAULT_BOOTSTRAP_SEED, iterations: 10_000 });
  const b = pairedBootstrapCI(diffs, { seed: DEFAULT_BOOTSTRAP_SEED, iterations: 10_000 });
  assert.deepEqual(a, b);
  assert.equal(a.seed, 20261215);
  assert.ok(a.ci95Low > 0);
  assert.equal(a.probGt0, 1);
});

test('benchmarks: threshold mutations and failing datasets reliably fail the regression checks', async (t) => {
  // 1. Impossible flat-42 reduction threshold must fail context-budget-reduction
  const strictBudget = await runBenchmarks({ thresholds: { minReductionVsFlat42: 0.99 } });
  assert.equal(strictBudget.passed, false);
  assert.equal(strictBudget.checks.find((c) => c.id === 'context-budget-reduction')?.passed, false);

  // 2. Wrong expected global fallback cap must fail global-fallback-example-cap
  const wrongCap = await runBenchmarks({ thresholds: { expectedGlobalFallbackCap: 2 } });
  assert.equal(wrongCap.passed, false);
  assert.equal(wrongCap.checks.find((c) => c.id === 'global-fallback-example-cap')?.passed, false);

  // 3. Degraded Bragi output in a custom dataset must fail scoreComplianceDataset and exit 1 from CLI
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'bragi-bench-fail-'));
  t.after(() => rm(tmp, { recursive: true, force: true }));
  const customDataset = {
    version: 1,
    arms: ['arm0_baseline', 'arm1_flat_42', 'arm2_bragi'],
    customChecks: {
      no_banned_word: { type: 'regex_absent', pattern: '\\bFORBIDDEN\\b' },
      must_cite_unit: { type: 'regex_present', pattern: '\\bbytes\\b' },
    },
    tasks: [
      {
        id: 'custom_1',
        medium: 'TechBlog',
        mediumKey: 'techblog',
        split: 'holdout',
        applicableChecks: ['no_banned_word', 'must_cite_unit'],
        outputs: {
          arm0_baseline: 'Measured 100 bytes cleanly.',
          arm1_flat_42: 'Measured 100 bytes cleanly.',
          arm2_bragi: 'FORBIDDEN phrase without units.',
        },
      },
    ],
  };

  const failedReport = scoreComplianceDataset(customDataset, { iterations: 500 });
  assert.equal(failedReport.passed, false);
  assert.equal(failedReport.armMeans.arm2_bragi, 0);

  const customPath = path.join(tmp, 'failing-dataset.json');
  await writeFile(customPath, JSON.stringify(customDataset), 'utf8');
  await assert.rejects(
    execFileAsync(process.execPath, [path.join(benchmarksDir, 'score-compliance.ts'), customPath, '--iterations', '500'], {
      cwd: repoRoot,
    }),
    (err) => err.code === 1 && /FAILURES:/.test(err.stdout),
  );
});

test('benchmarks: OSS-safety guard verifies zero hardcoded personal paths or private names under benchmarks/', async () => {
  async function walk(dir) {
    const entries = await readdir(dir, { withFileTypes: true });
    const files = [];
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) files.push(...(await walk(full)));
      else files.push(full);
    }
    return files;
  }

  const forbidden = [/\/Users\/[a-z0-9._-]+\//i, /\/home\/[a-z0-9._-]+\//i, /[A-Z]:\\Users\\[a-z0-9._-]+\\/i];
  const files = await walk(benchmarksDir);
  assert.ok(files.length >= 80, `expected benchmark fixtures and scripts, found ${files.length} files`);
  for (const file of files) {
    const text = await readFile(file, 'utf8');
    for (const re of forbidden) {
      assert.doesNotMatch(text, re, `forbidden personal/private reference in ${path.relative(repoRoot, file)}`);
    }
  }
});
