<div align="center">

<p>
  <img src="docs/images/readme-hero.png" alt="Bragi — Your edits, remembered by AI. Write with AI. Keep your voice." width="100%">
</p>

Bragi saves your edits as Markdown style rules and examples that connected AI agents can use in future drafts.

<p>
  <a href="https://github.com/Fiction000/bragi/releases/download/v0.2.4/Bragi-0.2.4-arm64.dmg">
    <img src="https://img.shields.io/badge/Download%20for%20macOS-Bragi--0.2.4--arm64.dmg-1A1815?style=for-the-badge&logo=apple&logoColor=F7F4ED" alt="Download for macOS (Bragi-0.2.4-arm64.dmg)">
  </a>
</p>

**macOS 14+ (Apple Silicon)**, signed &amp; notarized. No terminal needed.  
On Linux or Windows, use the [local web editor and CLI](#cli) (Node.js 22.18+).

<p>
  <a href="https://github.com/Fiction000/bragi/actions/workflows/ci.yml"><img src="https://github.com/Fiction000/bragi/actions/workflows/ci.yml/badge.svg" alt="CI (Linux, macOS, Windows)"></a>
  <a href="https://www.npmjs.com/package/bragi-cms"><img src="https://img.shields.io/npm/v/bragi-cms?label=npm&color=cb3837" alt="npm version"></a>
  <img src="https://img.shields.io/badge/macOS%2014%2B-Apple%20Silicon-1A1815?logo=apple&logoColor=white" alt="macOS 14+ Apple Silicon">
  <img src="https://img.shields.io/badge/node-%3E%3D22.18-339933?logo=nodedotjs&logoColor=white" alt="Node >=22.18">
  <img src="https://img.shields.io/badge/runtime%20deps-0-23201C" alt="0 runtime dependencies">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="MIT License"></a>
</p>

[All Releases](https://github.com/Fiction000/bragi/releases) · [Two Ways to Use Bragi](#two-ways-to-use-bragi) · [English Example](#example-from-one-edit-to-scoped-mcp-context) · [Inside the App](#inside-the-app) · [Measured Results](#measured-results) · [CLI &amp; MCP](#cli) · [Technical Reference](docs/reference.md)

<br>

<img src="docs/images/bragi-demo-loop.gif" alt="16-second Bragi demo: select a sentence and rewrite with Command+K, click Finish editing to inspect the word-level diff, and add the suggested style rule in one click" width="100%">

<sub><b>16-second walkthrough</b> — Select &amp; rewrite with <code>⌘K</code> → click <b>Finish editing</b> to inspect the diff → add the suggested rule to your style rules in one click.</sub>

</div>

---

## Two Ways to Use Bragi

### 1. Keep your own editor (Obsidian, VS Code, Neovim, etc.)

No desktop app required. Runs on macOS, Linux, and Windows (Node.js 22.18+, 0 runtime dependencies). Edit Markdown files in your existing repo or vault, extract rules from your `git diff` (or any two files), and serve only matching rules over MCP:

> *Availability note: `bragi learn` ships in the upcoming `v0.2.5` npm release (not in published `0.2.3`/`0.2.4`). To try it before `v0.2.5` is published, build from `main` (`npm ci --ignore-scripts && npm run build`) and run `node dist/bragi.mjs learn ...`.*

```sh
# Point Bragi at your repo/vault and a visible (non-hidden) rules folder
export BRAGI_VAULT="$PWD"
export BRAGI_LEDGER="bragi-rules"
export BRAGI_PROPOSALS="bragi-proposals"

# Preview diff hunks offline (deterministic JSON, no LLM call, nothing written)
npx bragi-cms learn posts/sqlite-wal-notes.md --dry-run --json

# Extract scoped rules from unstaged/staged git diff and review interactively ([a]dd / [s]kip / [p]ropose / [q]uit)
BRAGI_AGENT=claude npx bragi-cms learn posts/sqlite-wal-notes.md --medium blog

# Or learn from a commit range or outside git
BRAGI_AGENT=claude npx bragi-cms learn --from-git HEAD~1..HEAD --medium blog
BRAGI_AGENT=claude npx bragi-cms learn --before draft-v1.md --after draft-final.md --medium blog

# Connect the MCP server to Claude Code, Cursor, Codex, etc. (or run `npx --package=bragi-cms bragi-mcp` directly)
npx bragi-cms connect
```

`bragi learn` never silently writes to your rule ledger: in a TTY it prompts `[a]dd / [s]kip / [p]ropose / [q]uit` per candidate; in non-interactive shells (or with `--propose-only`) it writes pending proposals for later review instead of touching the ledger.

> **Obsidian vault visibility:** By default, plain-folder workspaces store rules under `.bragi/ledger/`, which Obsidian hides because the folder starts with a dot. Set `BRAGI_VAULT=/path/to/vault` and `BRAGI_LEDGER=bragi-rules` (or pass `--config /path/to/bragi.config.json` / `BRAGI_CONFIG` with `"vault": "/path/to/vault"`, `"ledgerDir": "bragi-rules"`, and `"proposals": "bragi-proposals"`) so every rule file (`D-YYYY-MM-DD-*.md`) stays visible in Obsidian's file explorer and search, and `bragi learn`, `bragi connect`, and `bragi-mcp` all read the same folder. Bragi never auto-loads a repo-local `bragi.config.json` unless `BRAGI_CONFIG` or `--config` is explicitly set.

### 2. Dedicated visual diff editor (macOS app or local web UI)

1. **Install Bragi** — Download [`Bragi-0.2.4-arm64.dmg`](https://github.com/Fiction000/bragi/releases/download/v0.2.4/Bragi-0.2.4-arm64.dmg) on macOS 14+ (Apple Silicon). On Linux or Windows, install Node.js 22.18 or later, then follow the [web editor setup instructions](#cli) for your shell.
2. **Open a sample or your Markdown folder** — Choose **Try a sample first** to walk through two sample drafts, or point Bragi at any folder of Markdown files, including a local Git repo or an Obsidian vault. Your Markdown files stay in place.
3. **Edit, finish, add a rule** — Revise with `⌘K` (or request a section review), then click **Finish editing** to save to your original file and see what changed. Bragi keeps a backup in `.bragi/backups/`. Add a suggested rule in one click, or save an edit as an example.

> AI features (`bragi learn` extraction, `⌘K` rewrites, section reviews, and finish-time suggested rules) use Codex CLI, Claude Code CLI, or an Anthropic API key (`BRAGI_AGENT=claude|codex|anthropic`). You can also **Start without an agent** in the editor to write and manage Markdown rules offline, or run `bragi learn --dry-run` to inspect diff hunks offline without an agent.

---

## Example: From One Edit to Scoped MCP Context

> *Illustrative English walkthrough showing the file format and scoping mechanics. For measured quantitative results from our 42-rule / 36-task Japanese evaluation, see [Measured Results](#measured-results) below.*

**1. Before (AI draft in `posts/sqlite-wal-notes.md`)**

```markdown
SQLite WAL mode is a game-changer that unlocks blazing-fast concurrent reads
and effortlessly eliminates database lock contention in production.
```

**2. After (your edit in Obsidian, VS Code, Neovim, or Bragi)**

```markdown
SQLite WAL mode lets readers run concurrently with a single writer, cutting
p95 read latency from 42 ms to 6 ms under 20 concurrent workers.
```

**3. Extract and approve in the terminal**

```sh
BRAGI_VAULT="$PWD" BRAGI_LEDGER=bragi-rules BRAGI_AUTHOR=Sam BRAGI_AGENT=claude \
  npx bragi-cms learn posts/sqlite-wal-notes.md --medium blog
```

Bragi pairs the changed blocks, proposes a scoped rule with its Before/After example, and asks `Action [a]dd / [s]kip / [p]ropose / [q]uit`. Choosing `a` writes one plain Markdown rule file (plus a linked Golden Example in `bragi-rules/examples/`):

**4. Saved rule (`bragi-rules/D-2026-12-28-replace-promotional-adjectives-game-changer-blazing.md`)**

```markdown
---
id: D-2026-12-28-replace-promotional-adjectives-game-changer-blazing
scope: medium
medium: blog
draft: null
kind: phrasing
layer: voice
status: active
decided_by: Sam
decided_at: 2026-12-28
source: learn:git:posts/sqlite-wal-notes.md#E00
check:
  type: none
---

Replace promotional adjectives ("game-changer", "blazing-fast", "effortlessly") with the specific mechanism and measured numbers.
```

**5. Scoped retrieval over MCP (`get_context`)**

Point your MCP client at the same `BRAGI_VAULT` and `BRAGI_LEDGER=bragi-rules` (via `npx bragi-cms connect` or manual MCP config):

- Next time an agent drafts a **blog** post and calls `get_context({ medium: "blog" })`, Bragi returns all `scope: global` rules plus `scope: medium (blog)` rules — including the rule above and its concrete Before → After Golden Example.
- When an agent drafts an **X** post and calls `get_context({ medium: "x" })`, `blog`-scoped rules are excluded automatically so long-form blog conventions do not leak into short posts (and vice versa).

> *Formatting note: `decided_by` defaults to `著者` unless `BRAGI_AUTHOR` is set (as above), and `get_context` section headings currently use Japanese labels while preserving your English rule bodies and Golden Examples verbatim.*

---

## Inside the App

Every screen is designed around one loop: revise your draft in plain Markdown, capture the judgment behind your edit, and pass only the rules you approved to your next draft.

### Editor &amp; `⌘K` rewrites

Edit your Markdown locally, select a passage of body text, and press `⌘K` to give a targeted rewrite instruction. Every suggested change stays visible inline until you accept or dismiss it.

<p align="center">
  <img src="docs/images/editor.png" alt="Bragi desktop editor with a highlighted passage and the Command+K rewrite prompt open" width="100%">
</p>

### Finish editing &amp; 1-click diff-to-rule

Click **Finish editing** to save your changes back to the original Markdown file, review word-level diffs, save an edit as an example, and add suggested style rules in one click.

<p align="center">
  <img src="docs/images/completion.png" alt="Bragi completion screen showing word-level diff with Save as example and a suggested rule ready to add in one click" width="100%">
</p>

### Drafts list

See your drafts and the Markdown files you haven't edited yet. Finished pieces move to **Done** in the sidebar; the files stay where they are.

<p align="center">
  <img src="docs/images/list.png" alt="Bragi drafts list showing five Markdown documents from a local folder alongside the sidebar navigation" width="100%">
</p>

### Suggested rules

Rules distilled from your edits — or suggested by an agent over MCP — wait in **Suggested rules** until you explicitly add (`A`) or dismiss (`S`) them. Bragi's MCP server gives agents no way to add, edit, or delete your rules.

<p align="center">
  <img src="docs/images/proposals.png" alt="Bragi suggested rules view showing pending rules with Add rule and Dismiss keyboard actions" width="100%">
</p>

### Style rules

Every rule you add is stored as one readable Markdown file (`D-YYYY-MM-DD-<slug>.md`) with its scope (`Everywhere`, a specific medium, or one document) and provenance. Turn any rule off without deleting history.

<p align="center">
  <img src="docs/images/ledger.png" alt="Bragi style rules ledger listing four active rules with provenance, scope, type, and added date" width="100%">
</p>

<sub>Bragi supports English and Japanese UI — switch anytime in <b>Settings</b>, via <code>?lang=en</code> / <code>?lang=ja</code>, or with <code>BRAGI_LANG</code>.</sub>

---

## Why Bragi?

| Plain Markdown style rules | Human-only write boundary | Local-first privacy |
| :--- | :--- | :--- |
| One rule per Markdown file (`D-YYYY-MM-DD-<slug>.md`), scoped to **Everywhere**, a medium, or one document. Diffable in Git, readable in Obsidian, and reversible without losing history. | Agents read active rules via MCP (`get_context`) and can only suggest candidates (`propose_decision`). The MCP server has **no tool to add, dismiss, or modify style rules**. | Plain files in folders you own. No database, no Bragi account, no telemetry. If you use the AI features, the text they need goes to your chosen AI provider. The local editor binds strictly to `127.0.0.1` (with optional Cloudflare Access for self-hosting). |

---

## Measured Results

In our tests across 36 editorial tasks in 4 media, drafts written with Bragi's scoped context met **98.7%** of checked rules, up from **70.1%** with no rules (**+28.6 pp**; **24–0** blind cross-family judge vs no rules). Pasting all 42 rules into a flat `CLAUDE.md` reached similar rule adherence (**97.6%**), but leaked X (Twitter)-style noun-phrase bullets into Zenn (a Japanese developer blog platform) tasks in **5/9** cases (vs **2/9** no-rules baseline and **1/9** with Bragi).

**Context size (with and without YAML frontmatter):** the raw 42-file flat dump (`22,504 chars`) included `16,731 chars` (74%) of YAML frontmatter. Stripping YAML leaves `5,773 chars` of rules (`3,588 chars` for rule bodies and reasons alone), so at 42 rules Bragi with concrete before/after Golden Examples (`7,506–13,656 chars`) is actually **larger (`+30%` to `+137%`)** than YAML-stripped flat rules. In a synthetic 120-rule stress test, the 78 added rules were for other media, drafts, or retired, so Bragi filtered them out: its context (`7,506–13,656 chars`) was **35–64% shorter** than the YAML-stripped flat file (`21,063 chars`). Rules that apply to the current medium, or to all media, still add to Bragi's context.

<details>
<summary>Full evaluation table and methodology</summary>

Evaluated on a 42-rule multi-medium decision ledger across **36 tasks** in 4 media (**24 unseen holdout**, `200–700 chars` requested / `219–670 chars` actual), **120 generations** (`gemini-4-neon-medium`), **144 blind cross-family judge comparisons** (Anthropic Claude 5.5, AB/BA position-swapped), and **10 blind human-author pairs**.

| Comparison | Context size (chars) | Deterministic compliance | Blind cross-family judge (AB/BA) |
| :--- | :--- | :--- | :--- |
| **Bragi vs No-Rules Baseline** | `7,506–13,656` vs `0` | **98.7% vs 70.1%** (**+28.6 pp**, 95% CI `[+21.3, +36.1 pp]`, `P(>0) = 1.0000`, `n=36`) | **24–0** (**100.0%** win rate, 100% position consistency, `+4.21/15 pts`, 24 unseen tasks) |
| **Bragi vs Flat 42-rule `CLAUDE.md`** | `7,506–13,656` vs `5,773` YAML-stripped (**+30% to +137%**, incl. Golden Examples; `22,504` raw incl. 74% YAML) | **98.7% vs 97.6%** (`+1.1 pp`, `n=36`; Zenn noun-phrase bullet leaks **1/9 vs 5/9**, control `2/9`) | **50.0%** win rate (`12W–12T–12L`, `+0.29/15 pts`, `n=36`) |
| **Bragi vs Flat 120-rule `CLAUDE.md`** *(synthetic scale stress: +78 out-of-scope rules, 12 unseen)* | **7,506–13,656 vs 21,063** YAML-stripped (**35–64% shorter**; `51,252` raw, `73–85%` shorter) | `97.7%` vs `99.1%` (`n=12`) | **62.5%** win rate (`6W–3T–3L`, `+0.67/15 pts`, `P(>0) = 0.885`; vs Flat 42 on the same 12 tasks: `4W–5T–3L`, `+0.46/15 pts`) |

- **Author blind calibration (Pilot v1, pre-PR #164, 10 stratified pairs):** **70.0%** win rate (**7–3** overall; **4–2** vs flat 42-rule `CLAUDE.md`, **3–1** vs no rules).
- **Rule distillation (Eval v3, 24 test cases):** In this test, Haiku 5.5 matched Sonnet 5.5 on recall (`18/18`) and had fewer noise false positives (`0/6` vs `1/6`).
- **Conditions &amp; calibration limits:** Flat `CLAUDE.md` arms concatenated raw rule files (including YAML frontmatter) without Golden Examples, while Bragi v2 included filtered Golden Examples (up to 3 global fallbacks); a YAML-stripped flat arm was not separately executed. The 120-rule arm is a synthetic stress file (42 real rules + 78 synthetic rules for other media, drafts, or retired from 13 cross-medium templates); rules applying to the current medium or all media still add to Bragi's context. On the 10 stratified calibration pairs (6 of which tied on explicit rules against flat 42), LLM judge agreement with author preference was low (`50%` on decided pairs in v1; `κ = −0.087` on v2 calibration), so judge scores are reported alongside deterministic compliance, cross-medium leaks, YAML-free context size, and author blind wins rather than standalone.

</details>

Run the **$0 local deterministic regression suite** (`< 1s`, zero network/LLM calls after `npm ci`) and read the full methodology in [`benchmarks/README.md`](benchmarks/README.md):

```sh
npm ci --ignore-scripts
npm run benchmark
```

It runs on anonymized synthetic fixtures (16-task compliance set) and does not reproduce the private Eval v2 numbers above.

---

<a id="cli"></a>

## Other OS, CLI &amp; AI Agent Integration

### Connect AI agents (MCP)

In the desktop app, open **Settings** to connect **Claude Code**, **Claude Desktop**, **Cursor**, **Codex**, or **Antigravity** over local MCP in one click — plus copy-paste JSON snippets for **Windsurf**, **Zed**, and **Gemini CLI**.

When an agent calls `get_context` (with an optional `slug` and `medium`), Bragi returns only the active style rules and examples matching that draft or medium — even before a draft file exists.

### Install the CLI &amp; local web editor (macOS, Linux, Windows)

Requires **Node.js 22.18+** (`gh` is optional for GitHub PR status). Zero runtime dependencies (`bragi`, `bragi-cms`, `bragi-mcp`, `bragi-editor`). The macOS app and the npm package share the same version number.

```sh
# Open the local web editor and sample picker (macOS / Linux shell), then visit http://127.0.0.1:4317
BRAGI_CONFIG="$HOME/bragi.config.json" npx --package=bragi-cms bragi-editor --desktop

# Run the CLI without installing globally
npx bragi-cms --help

# Or install globally via npm
npm install -g bragi-cms
bragi --help
```

On Windows (PowerShell), run `$env:BRAGI_CONFIG="$HOME\bragi.config.json"; npx --package=bragi-cms bragi-editor --desktop`, then visit `http://127.0.0.1:4317`.

Quick CLI setup on a local folder (or Obsidian vault):

```sh
mkdir -p ~/bragi/drafts ~/bragi/bragi-rules
export BRAGI_VAULT=~/bragi
export BRAGI_LEDGER=bragi-rules     # non-hidden folder so Obsidian shows rules in the sidebar
export BRAGI_PROPOSALS=bragi-proposals
export BRAGI_AUTHOR=Sam             # optional: sets decided_by (default: 著者)
export BRAGI_AGENT=claude           # optional: enables `bragi learn`, suggested rules & section review

bragi connect                       # register Bragi MCP server and workflow skill with detected clients
bragi learn --before ./draft-v1.md --after ./draft.md --medium blog  # outside git (or `bragi learn ./draft.md` in a git repo)
bragi submit ./draft.md             # optional: register a draft for the local visual editor
bragi-editor                        # optional: start the local visual editor at http://127.0.0.1:4317
```

To use Codex for rewrites, questions, section reviews, and rule suggestions, sign in with `codex login` and set `BRAGI_AGENT=codex`. Bragi uses the top-level `model` in your Codex settings when available. Set `BRAGI_AGENT_MODEL=gpt-6.3-astra` to choose Astra 6.3 explicitly. In desktop Settings, choose **Codex** under **Built-in AI agent**. **External agents (MCP)** controls which apps can access Bragi.

Verify your setup in another terminal with `BRAGI_VAULT=~/bragi bragi doctor`.

---

## Documentation

- **[Technical Reference](docs/reference.md)** — Full CLI subcommands, flags, environment variables, folder layout, stage rules, ledger schema, MCP tools (stdio &amp; Streamable HTTP), Cloudflare Access, and signed macOS builds.
- **[Generic `onFinish` Webhook](docs/webhooks.md)** — Asynchronous HTTP notifications when a draft is finished.
- **[Benchmarks &amp; Eval v2](benchmarks/README.md)** — `$0` local regression suite and evaluation methodology.

---

## License

MIT — see [LICENSE](LICENSE).
