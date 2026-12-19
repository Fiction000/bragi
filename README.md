<div align="center">

# Bragi

**Your edits, remembered by AI. Write with AI. Keep your voice.**

A local-first macOS desktop app for writing with AI without losing your voice — turn your edits into plain Markdown **Style rules** and **Examples** that AI agents follow on every next draft.

<p>
  <a href="https://github.com/Fiction000/bragi/releases/download/v0.1.0-beta.4/Bragi-0.1.0-beta.4-arm64.dmg">
    <img src="https://img.shields.io/badge/Download%20for%20macOS-Bragi--0.1.0--beta.4--arm64.dmg-1A1815?style=for-the-badge&logo=apple&logoColor=F7F4ED" alt="Download for macOS (Bragi-0.1.0-beta.4-arm64.dmg)">
  </a>
</p>

**Signed &amp; notarized for macOS 14+ (Apple Silicon)** — no terminal needed.  
On Linux, Windows, or CLI? Run `npx bragi-cms` (Node.js 22.18+).

<p>
  <a href="https://github.com/Fiction000/bragi/actions/workflows/ci.yml"><img src="https://github.com/Fiction000/bragi/actions/workflows/ci.yml/badge.svg" alt="CI (Linux, macOS, Windows)"></a>
  <a href="https://www.npmjs.com/package/bragi-cms"><img src="https://img.shields.io/npm/v/bragi-cms?label=npm&color=cb3837" alt="npm version"></a>
  <img src="https://img.shields.io/badge/macOS%2014%2B-Apple%20Silicon-1A1815?logo=apple&logoColor=white" alt="macOS 14+ Apple Silicon">
  <img src="https://img.shields.io/badge/node-%3E%3D22.18-339933?logo=nodedotjs&logoColor=white" alt="Node >=22.18">
  <img src="https://img.shields.io/badge/runtime%20deps-0-23201C" alt="0 runtime dependencies">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="MIT License"></a>
</p>

[All Releases](https://github.com/Fiction000/bragi/releases) · [Quick Start](#quick-start-in-3-steps) · [Inside the App](#inside-the-app) · [Measured Results](#measured-results) · [CLI &amp; MCP](#cli) · [Technical Reference](docs/reference.md)

<br>

<img src="docs/images/editor.png" alt="Bragi desktop editor with a highlighted passage and the Command+K rewrite prompt open" width="100%">

<sub><b>Editor &amp; <code>⌘K</code> rewrite</b> — Select any passage, press <code>⌘K</code> to give an instruction, and review changes locally before accepting.</sub>

</div>

---

## Quick Start in 3 Steps

1. **Install Bragi** — Download [`Bragi-0.1.0-beta.4-arm64.dmg`](https://github.com/Fiction000/bragi/releases/download/v0.1.0-beta.4/Bragi-0.1.0-beta.4-arm64.dmg) on macOS 14+ (Apple Silicon), or run `npx bragi-cms` on macOS, Linux, or Windows.
2. **Open a sample or your Markdown folder** — Choose **Try a sample first** to walk through two sample drafts, or point Bragi at any **Folder / Local Git repo** or **Obsidian Vault**. Your Markdown files stay in place.
3. **Edit with `⌘K`, click Finish, add a rule** — Revise with `⌘K` (or request a section review), then click **Finish editing** to inspect your diff and turn any edit into a reusable style rule or example in one click.

> AI features (`⌘K` rewrites, section reviews, and finish-time suggested rules) use Claude Code CLI or an Anthropic API key. You can also **Start without an agent** to write, inspect diffs, and manage style rules right away, then connect an agent later in **Settings**.

---

## Inside the App

Every screen is designed around one loop: revise your draft in plain Markdown, capture the judgment behind your edit, and pass only the rules you approved to your next draft.

### Finish editing &amp; 1-click diff-to-rule

When you click **Finish editing**, Bragi saves back to your original `.md` file (keeping a backup in `.bragi/backups/`), shows a word-level diff of what you changed, lets you save a passage as an **Example**, and suggests concise style rules you can add in one click.

<p align="center">
  <img src="docs/images/completion.png" alt="Bragi completion screen showing word-level diff with Save as example and a suggested rule ready to add in one click" width="100%">
</p>

### Drafts list

Drafts, finished pieces, and untouched Markdown files stay organized in one quiet view without moving or renaming anything in your folder or Obsidian vault.

<p align="center">
  <img src="docs/images/list.png" alt="Bragi drafts list showing five Markdown documents from a local folder alongside the sidebar navigation" width="100%">
</p>

### Suggested rules

Rules distilled from your edits — or suggested by an agent over MCP — wait in **Suggested rules** until you explicitly add (`A`) or dismiss (`S`) them. An AI agent can never add, edit, or delete your rules on its own.

<p align="center">
  <img src="docs/images/proposals.png" alt="Bragi suggested rules view showing pending rules with Add rule and Dismiss keyboard actions" width="100%">
</p>

### Style rules

Every rule you add is stored as one readable Markdown file (`D-YYYY-MM-DD-<slug>.md`) with its scope (`Everywhere`, a specific medium, or one document) and provenance. Turn any rule off without deleting history.

<p align="center">
  <img src="docs/images/ledger.png" alt="Bragi style rules ledger listing four active rules with provenance, scope, type, and added date" width="100%">
</p>

<sub>Bragi supports English and Japanese UI — switch anytime in <b>Settings</b> (<code>#/settings</code>), via <code>?lang=en</code> / <code>?lang=ja</code>, or with <code>BRAGI_LANG</code>.</sub>

---

## Why Bragi?

| Plain Markdown style rules | Human-only write boundary | Local-first privacy |
| :--- | :--- | :--- |
| One rule per Markdown file (`D-YYYY-MM-DD-<slug>.md`), scoped to **Everywhere**, a medium, or a single draft. Diffable in Git, readable in Obsidian, and reversible without losing history. | Agents read active rules via MCP (`get_context`) and can only suggest candidates (`propose_decision`). The MCP server has **no tool to add, dismiss, or modify style rules**. | Plain files in folders you own. No database, no cloud account, no telemetry. The local editor binds strictly to `127.0.0.1` (with optional Cloudflare Access for self-hosting). |

---

## Measured Results

Evaluated on a 42-rule multi-medium decision ledger across **36 tasks** in 4 media (**24 unseen holdout**), **120 generations** (`gemini-4-neon-medium`), **144 blind cross-family judge comparisons** (Anthropic Claude 5.5, AB/BA position-swapped), and **10 blind human-author pairs**.

| Comparison | Context size (chars) | Deterministic compliance | Blind cross-family judge (AB/BA) |
| :--- | :--- | :--- | :--- |
| **Bragi vs No-Rules Baseline** | `7,506–13,656` vs `0` | **98.7% vs 70.1%** (**+28.6 pp**, 95% CI `[+21.3, +36.1 pp]`, `P(>0) = 1.0000`, `n=36`) | **24–0** (**100.0%** win rate, 100% position consistency, `+4.21/15 pts`, 24 unseen tasks) |
| **Bragi vs Flat 42-rule `CLAUDE.md`** | **7,506–13,656 vs 22,504** (**39–67% fewer chars**) | **98.7% vs 97.6%** (`+1.1 pp`, `n=36`) | **50.0%** win rate (`12W–12T–12L`, `+0.29/15 pts`, `n=36`) |
| **Bragi vs Flat 120-rule `CLAUDE.md`** *(synthetic scale stress, 12 unseen)* | **7,506–13,656 vs 51,252** (**73–85% fewer chars**, up to **6.8× leaner**) | `97.7%` vs `99.1%` (`n=12`) | **62.5%** win rate (`6W–3T–3L`, `+0.67/15 pts`, `P(>0) = 0.885`; vs Flat 42 on the same 12 tasks: `4W–5T–3L`, `+0.46/15 pts`) |

- **Author blind calibration (Pilot v1, pre-PR #164, 10 pairs):** **70.0%** win rate (**7–3** overall; **4–2** vs flat 42-rule `CLAUDE.md`).
- **Conditions &amp; calibration limits:** Flat `CLAUDE.md` arms concatenated the 42 (or 120) rule files without Golden Examples, while Bragi v2 also included filtered Golden Examples (up to 3 global fallbacks); the 120-rule arm is a synthetic stress file (42 real rules + 78 synthetic rules from 13 cross-medium templates). On near-tied outputs where explicit rules were already satisfied, LLM judge agreement with subtle author preference was low (50% on decided pairs in v1; `κ = −0.087` on v2 calibration), so judge scores are reported alongside deterministic compliance, context size, and author blind wins rather than standalone.

Run the **$0 local deterministic regression suite** (`< 1s`, zero network/LLM calls) and read the full methodology in [`benchmarks/README.md`](benchmarks/README.md):

```sh
npm run benchmark
```

---

<a id="cli"></a>

## Other OS, CLI &amp; AI Agent Integration

### Connect AI agents (MCP)

In the desktop app, open **Settings** (`#/settings`; legacy `#/connect` redirects) to connect **Claude Code**, **Claude Desktop**, **Cursor**, or **Codex** over local MCP in one click — plus copy-paste JSON snippets for **Windsurf**, **Zed**, and **Gemini CLI**.

When an agent calls `get_context` (with an optional `slug` and `medium`), Bragi returns only the active style rules and examples matching that draft or medium — even before a draft file exists.

### Install the CLI &amp; local web editor (macOS, Linux, Windows)

Requires **Node.js 22.18+** (`gh` is optional for GitHub PR status). Zero runtime dependencies (`bragi`, `bragi-cms`, `bragi-mcp`, `bragi-editor`).

```sh
# Run without installing globally (latest v0.2.1 on npm)
npx bragi-cms --help

# Or install globally via npm
npm install -g bragi-cms
bragi --help

# Homebrew (macOS / Linux)
brew install fiction000/tap/bragi
```

Quick CLI setup on a local folder:

```sh
mkdir -p ~/bragi/drafts ~/bragi/ledger
export BRAGI_VAULT=~/bragi
export BRAGI_AGENT=claude      # optional: enables suggested rules & section review via Claude Code CLI

bragi connect                  # register Bragi MCP server and workflow skill with detected clients
bragi submit ./draft.md        # register a draft and print its editor URL
bragi-editor                   # start the local editor at http://127.0.0.1:4317
```

Verify your setup in another terminal with `BRAGI_VAULT=~/bragi bragi doctor`.

---

## Documentation

- **[Technical Reference](docs/reference.md)** — Full CLI subcommands, flags, environment variables, folder layout, stage rules, ledger schema, MCP tools (stdio &amp; Streamable HTTP), Cloudflare Access, and signed macOS builds.
- **[Generic `onFinish` Webhook](docs/webhooks.md)** — Asynchronous HTTP notifications when a draft is finished.
- **[Benchmarks &amp; Eval v2](benchmarks/README.md)** — `$0` local regression suite and evaluation methodology.

---

## License

MIT — see [LICENSE](LICENSE).
