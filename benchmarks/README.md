# Bragi Benchmarks

This directory holds Bragi's **$0-cost, 100% deterministic regression benchmark suite** and documents the **Eval v2** methodology behind the measured numbers in the root [README](../README.md#measured-results).

## Quickstart ($0 local regression suite)

Requires **Node.js 22.18+** and `npm ci --ignore-scripts`. Makes **zero network or LLM calls** and finishes in under 1 second (budget: `< 5s`).

```sh
npm run benchmark
```

Machine-readable JSON output:

```sh
node benchmarks/run.ts --json
```

Score the bundled Layer A compliance fixture — or your own JSON dataset — with deterministic paired bootstrap 95% confidence intervals (default seed `20261215`, 10,000 resamples):

```sh
node benchmarks/score-compliance.ts
node benchmarks/score-compliance.ts path/to/your-outputs.json --json --seed 20261215
```

## What the local regression suite verifies

All fixtures under [`benchmarks/fixtures/`](fixtures/) are anonymized synthetic files (42 active decisions + 2 retired decisions, 36 golden examples, a 120-rule scale-stress flat file, and a 16-task Layer A compliance fixture across 4 media) that mirror the structure of Eval v2 while exercising the real `@wle/core` engine (`loadLedger`, `loadExamples`, `decisionsFor`, `examplesFor`, `renderContext`, `normalizeMediumKey`, `sameMedium`):

1. **Medium alias normalization (PR #164)**: Verifies `SNS (X)` ↔ `X` and equivalent handle wrappers (`SNS（X @sample_writer）`, `X（@sample_writer）`, `SNS (X @sample_writer)`, `X (@sample_writer)`, `X @sample_writer`) normalize to the same canonical key and capture 100% of applicable medium rules and examples without silent drops.
2. **Global fallback example cap (PR #164)**: Verifies `MAX_GLOBAL_FALLBACK_EXAMPLES` stays at `3` and `renderContext()` never emits more than 3 global fallback examples (newest first) even when 20 global examples exist.
3. **Cross-medium isolation & retired-rule exclusion**: Verifies that for every medium, zero rules or examples from any other medium — and zero `retired` decisions — appear in `decisionsFor()`, `examplesFor()`, or `renderContext()`.
4. **Context budget reduction vs flat `CLAUDE.md`**: Measures exact character and UTF-8 byte counts of `renderContext()` across all 4 media against both a 42-rule flat file (threshold: `>= 35%` smaller) and a 120-rule flat file (threshold: `>= 70%` smaller).
5. **Layer A deterministic compliance & paired bootstrap 95% CI**: Scores frozen outputs across `arm0_baseline`, `arm1_flat_42`, and `arm2_bragi`, computes seeded paired bootstrap 95% CIs (`seed = 20261215`, `B = 10,000`), and exits non-zero if any regression threshold fails.

The suite is also wired into `npm test` via [`test/benchmarks.test.mjs`](../test/benchmarks.test.mjs), so GitHub Actions CI checks it automatically on Linux, macOS, and Windows.

---

## Eval v2 Methodology (3-Layer Evaluation)

The numbers reported in the root README come from **Bragi Eval v2 (2026-12-15)**, an end-to-end evaluation on a real 42-rule multi-medium decision ledger plus 36 Golden Examples:

- **Tasks & generations**: 36 editorial tasks across 4 media (12 pilot + **24 unseen holdout**), **120 generations** produced by `gemini-4-neon-medium` in isolated empty workspaces.
- **Arms compared**:
  - **No-Rules Baseline**: empty style context (`0` chars).
  - **Flat 42-rule `CLAUDE.md`**: all 42 active ledger rule files concatenated into one flat prompt file **without Golden Examples** (`22,504 chars`).
  - **Bragi v2 (`renderContext()`)**: scoped global + medium decisions plus filtered Golden Examples (up to 3 global fallback examples alongside matching medium examples; `7,506–13,656 chars`).
  - **Flat 120-rule `CLAUDE.md` (Synthetic Scale Stress)**: synthetic stress file concatenating the 42 real ledger rules plus 78 synthetic rules generated from 13 cross-medium templates **without Golden Examples** (`51,252 chars`, evaluated on 12 unseen holdout tasks).
- **Three evaluation layers**:
  - **Layer A — Deterministic Mechanical Compliance**: Pure rule-based checks (forbidden patterns, required glosses, bullet cadence, cross-medium leaks) scored with paired bootstrap 95% CI (`10,000` resamples, `seed = 20261215`).
  - **Layer B — Blind Cross-Family LLM Judge**: Anthropic Claude 5.5 (different model family from the generator, isolated from local settings/tools) evaluated **144 blind pairwise comparisons** with **AB/BA position swapping** to measure win rate, position consistency, and 15-point rubric deltas (Rule Fit /5, Readability /5, No-Leak /5).
  - **Layer C — Author Blind Calibration**: The human author judged **10 blind anonymized pairs** from Pilot v1 outputs (pre-PR #164) without knowing which arm generated each draft.

### Eval v2 Primary Results

| Comparison | Context length (chars) | Layer A Compliance | Layer B Blind Judge (AB/BA) | Layer C Author Blind *(Pilot v1, pre-PR #164)* |
| :--- | :--- | :--- | :--- | :--- |
| **Bragi v2 vs No-Rules Baseline** | `7,506–13,656` vs `0` | **98.7% vs 70.1%** (`+28.6 pp`, 95% CI `[+21.3, +36.1 pp]`, `P(>0) = 1.0000`, `n=36`) | **24–0** (**100.0%** win rate, 100% position consistency, `+4.21/15 pts`, 24 unseen tasks) | 3–1 (75.0%) |
| **Bragi v2 vs Flat 42-rule `CLAUDE.md`** | **7,506–13,656 vs 22,504** (**39–67% fewer chars**) | **98.7% vs 97.6%** (`+1.1 pp`, `n=36`) | **50.0%** win rate (`12W–12T–12L`, `+0.29/15 pts`, `n=36`) | **4–2** (66.7%) |
| **Bragi v2 vs Flat 120-rule `CLAUDE.md`** *(Synthetic Scale Stress, 12 unseen tasks)* | **7,506–13,656 vs 51,252** (**73–85% fewer chars**, up to **6.8× leaner**) | `97.7%` vs `99.1%` (`n=12`) | **62.5%** win rate (`6W–3T–3L`, `+0.67/15 pts`, `P(>0) = 0.885`; on the same 12 unseen tasks, Bragi vs Flat 42 was `4W–5T–3L`, `+0.46/15 pts`) | — |
| **Author Blind Overall (10 pairs)** | — | — | — | **7–3 (70.0%)** |

### Experimental Conditions & Honest Judge Calibration Disclosure

- **Condition asymmetry**: Both flat `CLAUDE.md` arms concatenated rule files without Golden Examples, whereas Bragi v2 also included filtered Golden Examples (global fallback capped at 3).
- **Synthetic scale stress**: The 120-rule flat file is a synthetic stress benchmark (42 real ledger rules + 78 synthetic rules from 13 cross-medium templates) rather than a 120-rule organic vault.
- **Judge calibration limits**: The 10-pair human author blind calibration (7–3 / 70.0%) was run on Pilot v1 outputs (pre-PR #164). On near-tied pairs where explicit mechanical rules were already satisfied, LLM judge agreement with subtle author voice preference was low (**50%** on decided pairs in v1; **κ = −0.087** on v2 calibration). Accordingly, we report LLM judge scores alongside deterministic compliance, context size, and author blind wins rather than standalone.
