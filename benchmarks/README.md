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
4. **Context budget vs flat `CLAUDE.md` (raw & YAML-stripped)**: Measures exact character and UTF-8 byte counts of `renderContext()` across all 4 media against both a 42-rule flat fixture (`24,336 chars` raw incl. 52.2% YAML frontmatter; `11,622 chars` YAML-stripped / `9,537 chars` rule bodies only) and a 120-rule flat fixture (`70,576 chars` raw incl. 45.9% YAML frontmatter; `38,203 chars` YAML-stripped). Prints both raw and YAML-stripped deltas transparently: on these public fixtures, Bragi (`9,766–11,589 chars`) is `0.3–16.0%` shorter than YAML-stripped flat-42 and `69.7–74.4%` shorter than YAML-stripped flat-120 because the 78 added fixture rules are out of scope for the 4 benchmarked media (rules applying to the current medium or all media still add to Bragi's context). Regression thresholds guard the raw baseline (`>= 35%` vs raw flat-42, `>= 70%` vs raw flat-120).
5. **Layer A deterministic compliance & paired bootstrap 95% CI**: Scores frozen synthetic fixture outputs across `arm0_baseline`, `arm1_flat_42`, and `arm2_bragi`, computes seeded paired bootstrap 95% CIs (`seed = 20261215`, `B = 10,000`), and exits non-zero if any regression threshold fails.

The suite is also wired into `npm test` via [`test/benchmarks.test.mjs`](../test/benchmarks.test.mjs), so GitHub Actions CI checks it automatically on Linux, macOS, and Windows.

---

## Eval v2 Methodology (3-Layer Evaluation)

The numbers reported in the root README come from **Bragi Eval v2 (2026-12-15)**, an end-to-end evaluation on a private real 42-rule multi-medium decision ledger plus 36 Golden Examples (raw eval outputs are private; the synthetic fixtures in this directory mirror the same structure publicly):

- **Tasks & generations**: 36 editorial tasks across 4 media (12 pilot + **24 unseen holdout**, `200–700 chars` requested / `219–670 chars` actual), **120 generations** produced by `gemini-4-neon-medium` in isolated empty workspaces.
- **Arms compared**:
  - **No-Rules Baseline**: empty style context (`0` chars).
  - **Flat 42-rule `CLAUDE.md`**: all 42 active ledger rule files concatenated into one flat prompt file **without Golden Examples** (`22,504 chars` raw, of which **`16,731 chars` / 74% was YAML frontmatter**; stripping YAML leaves **`5,773 chars`** including `##` file headings, or `3,588 chars` for rule bodies and reasons only).
  - **Bragi v2 (`renderContext()`)**: scoped global + medium decisions plus filtered Golden Examples (up to 3 global fallback examples alongside matching medium examples; `7,506–13,656 chars`).
  - **Flat 120-rule `CLAUDE.md` (Synthetic Scale Stress)**: synthetic stress file concatenating the 42 real ledger rules plus 78 synthetic out-of-scope rules (for other media, drafts, or retired) generated from 13 cross-medium templates **without Golden Examples** (`51,252 chars` raw; **`21,063 chars` YAML-stripped**, evaluated on 12 unseen holdout tasks).
- **Three evaluation layers**:
  - **Layer A — Deterministic Mechanical Compliance**: Pure rule-based checks (forbidden patterns, required glosses, bullet cadence, cross-medium leaks) scored with paired bootstrap 95% CI (`10,000` resamples, `seed = 20261215`).
  - **Layer B — Blind Cross-Family LLM Judge**: Anthropic Claude 5.5 (different model family from the generator, isolated from local settings/tools) evaluated **144 blind pairwise comparisons** with **AB/BA position swapping** to measure win rate, position consistency, and 15-point rubric deltas (Rule Fit /5, Readability /5, No-Leak /5).
  - **Layer C — Author Blind Calibration**: The human author judged **10 blind anonymized pairs** stratified across 4 media from Pilot v1 outputs (pre-PR #164) without knowing which arm generated each draft.

### Eval v2 Primary Results

| Comparison | Context length (chars) | Layer A Compliance | Layer B Blind Judge (AB/BA) | Layer C Author Blind *(Pilot v1, pre-PR #164)* |
| :--- | :--- | :--- | :--- | :--- |
| **Bragi v2 vs No-Rules Baseline** | `7,506–13,656` vs `0` | **98.7% vs 70.1%** (`+28.6 pp`, 95% CI `[+21.3, +36.1 pp]`, `P(>0) = 1.0000`, `n=36`) | **24–0** (**100.0%** win rate, 100% position consistency, `+4.21/15 pts`, 24 unseen tasks) | 3–1 (75.0%) |
| **Bragi v2 vs Flat 42-rule `CLAUDE.md`** | `7,506–13,656` vs `5,773` YAML-stripped (**+30% to +137%**, incl. Golden Examples; `22,504` raw incl. 74% YAML) | **98.7% vs 97.6%** (`+1.1 pp`, `n=36`; Zenn noun-phrase bullet leaks **1/9 vs 5/9**, control `2/9`) | **50.0%** win rate (`12W–12T–12L`, `+0.29/15 pts`, `n=36`) | **4–2** (66.7%) |
| **Bragi v2 vs Flat 120-rule `CLAUDE.md`** *(Synthetic Scale Stress: +78 out-of-scope rules, 12 unseen tasks)* | **7,506–13,656 vs 21,063** YAML-stripped (**35–64% shorter**; `51,252` raw, `73–85%` shorter) | `97.7%` vs `99.1%` (`n=12`) | **62.5%** win rate (`6W–3T–3L`, `+0.67/15 pts`, `P(>0) = 0.885`; on the same 12 unseen tasks, Bragi vs Flat 42 was `4W–5T–3L`, `+0.46/15 pts`, Layer A `95.8%`) | — |
| **Author Blind Overall (10 pairs)** | — | — | — | **7–3 (70.0%)** |

- **Eval v3 Rule Distillation (24 hand-built cases, 48 calls):** In this test, Haiku 5.5 matched Sonnet 5.5 on recall (`18/18`) and had fewer noise false positives (`0/6` vs `1/6`; `90.0%` vs `83.7%` F1).

### Experimental Conditions & Disclosure

- **YAML frontmatter accounting**: In Eval v2, the raw 42-file flat dump (`22,504 chars`) contained `16,731 chars` (74%) of YAML frontmatter. Without YAML (`5,773 chars`; `3,588 chars` rule bodies & reasons alone), Bragi with Golden Examples (`7,506–13,656 chars`) is `+30%` to `+137%` longer at 42 rules, not shorter. In the synthetic 120-rule stress test, the 78 added rules were for other media, drafts, or retired, so Bragi filtered them out: its context (`7,506–13,656 chars`) was **35–64% shorter** than the YAML-stripped flat file (`21,063 chars`). Rules that apply to the current medium, or to all media, still add to Bragi's context. A YAML-stripped flat arm was not separately executed; the `97.6%` compliance and judge scores reflect the raw flat arm.
- **Condition asymmetry**: Both flat `CLAUDE.md` arms concatenated raw rule files without Golden Examples, whereas Bragi v2 also included filtered Golden Examples (global fallback capped at 3).
- **Synthetic scale stress**: The 120-rule flat file is a synthetic stress benchmark (42 real ledger rules + 78 synthetic out-of-scope rules for other media, drafts, or retired from 13 cross-medium templates) rather than a 120-rule organic vault.
- **Judge calibration limits**: The 10-pair human author blind calibration (7–3 / 70.0%) was run on Pilot v1 outputs (pre-PR #164), stratified across 4 media (the 6 pairs against flat 42 were tied on mechanical checks, while 3 of 4 no-rules pairs were not). On these pairs, LLM judge agreement with author preference was low (**50%** on decided pairs in v1; **κ = −0.087** on v2 calibration). Accordingly, we report LLM judge scores alongside deterministic compliance, cross-medium leaks, YAML-free context size, and author blind wins rather than standalone.
