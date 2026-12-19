<div align="center">

<p>
  <img src="docs/images/readme-hero.png" alt="Bragi — Your edits, remembered by AI. Write with AI. Keep your voice. Local-first Agent-Human CMS with Style rules." width="100%">
</p>

**Your edits, remembered by AI.** Write with AI. Keep your voice. — Local-first Agent-Human CMS that turns your edits into **Style rules** and **Examples** and teaches AI agents how you write across every platform.

<p>
  <a href="https://github.com/Fiction000/bragi/actions/workflows/ci.yml"><img src="https://github.com/Fiction000/bragi/actions/workflows/ci.yml/badge.svg" alt="CI (Linux, macOS, Windows)"></a>
  <a href="https://www.npmjs.com/package/bragi-cms"><img src="https://img.shields.io/npm/v/bragi-cms?label=npm&color=cb3837" alt="npm version"></a>
  <img src="https://img.shields.io/badge/macOS%2014%2B-Apple%20Silicon-1A1815?logo=apple&logoColor=white" alt="macOS 14+ Apple Silicon">
  <img src="https://img.shields.io/badge/node-%3E%3D22.18-339933?logo=nodedotjs&logoColor=white" alt="Node >=22.18">
  <img src="https://img.shields.io/badge/runtime%20deps-0-23201C" alt="0 runtime dependencies">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="MIT License"></a>
</p>

<br>

<p>
  <a href="https://github.com/Fiction000/bragi/releases/download/v0.1.0-beta.4/Bragi-0.1.0-beta.4-arm64.dmg">
    <img src="https://img.shields.io/badge/Download%20for%20macOS-Bragi--0.1.0--beta.4--arm64.dmg-1A1815?style=for-the-badge&logo=apple&logoColor=F7F4ED" alt="Download for macOS (Bragi-0.1.0-beta.4-arm64.dmg)">
  </a>
</p>

**Signed &amp; notarized for macOS 14+ (Apple Silicon)** — zero terminal required. Generating suggested rules and running section reviews requires Claude Code CLI or an Anthropic API key.

[All Releases](https://github.com/Fiction000/bragi/releases) · [How it works](#how-it-works-in-3-steps) · [Measured Results](#measured-results) · [CLI &amp; Other OS](#cli) · [Technical Reference](#technical-reference)

</div>

---

<p align="center">
  <img src="docs/images/list.png" alt="Bragi drafts list showing five articles with medium, stage, waiting-on status, open decisions, and due date">
</p>

<table>
  <tr>
    <td width="50%" valign="top">
      <img src="docs/images/proposals.png" alt="Bragi suggested rules screen showing rules proposed from edits or an agent with Add rule and Dismiss buttons">
      <p align="center"><sub><b>Suggested rules</b> — Agent &amp; edit-distilled rules wait here until you add or dismiss them.</sub></p>
    </td>
    <td width="50%" valign="top">
      <img src="docs/images/ledger.png" alt="Bragi style rules screen showing active rules and one turned-off rule">
      <p align="center"><sub><b>Style rules</b> — Added rules live as plain Markdown files; turn off any rule in two lines.</sub></p>
    </td>
  </tr>
</table>

<p align="center"><sub>Screenshots show the Japanese UI on a sample vault. Switch to English anytime via <code>BRAGI_LANG=en</code>, <code>?lang=en</code>, or Settings.</sub></p>

---

## How it works in 3 steps

<p align="center">
  <img src="docs/images/readme-loop.png" alt="The Bragi Feedback Loop: Edit in Bragi -> Distill Diff -> Add rule -> Style rules -> Next Draft via MCP" width="100%">
</p>

| 1. Download &amp; open a sample | 2. Connect your AI agent in 1 click | 3. Edit, Finish, Add rule → AI remembers |
| :--- | :--- | :--- |
| Install [`Bragi-0.1.0-beta.4-arm64.dmg`](https://github.com/Fiction000/bragi/releases/download/v0.1.0-beta.4/Bragi-0.1.0-beta.4-arm64.dmg) (macOS 14+, Apple Silicon) and launch **Bragi**. Choose **Try a sample first** — or point it at any plain Markdown folder, Obsidian vault, or GitHub repo. | Open **Settings** (`#/settings`, legacy `#/connect` redirects) to wire up **Claude Code**, **Claude Desktop**, **Cursor**, or **Codex** over local MCP in one click (plus copy-paste JSON for Windsurf, Zed, and Gemini CLI). | Edit your manuscript and click **Finish editing**. Bragi distills your edits into suggested rules (and agents can suggest rules too). Click **Add rule** to write one style rule file — calling `get_context` (with an optional `slug` or `medium`) applies the matching rules automatically, even before creating the next draft. |

<p align="center">
  <img src="docs/diagrams/overview.svg" alt="Bragi's parts: an agent reaches the MCP server, you use the editor and the command line, and everything lands in plain folders. The only path into the ledger runs through the editor.">
</p>

> Dashed lines read; thick lines write. An agent can read drafts and the ledger and can write one thing: a candidate in the `proposals/` folder. Only the editor writes to the ledger, and only when you press **Add rule**.

<p align="center">
  <img src="docs/diagrams/decision-life.svg" width="420" alt="A review report raises a question and you answer it. An agent proposes the answer as a candidate. You adopt it in the editor, it becomes a ledger file, and get_context puts it into the next article's brief. If the same finding comes back, recurrence counts it; if the reason is gone, you retire it.">
</p>

---

## Why Bragi?

| Style rules (1 file per rule) | Human-only write boundary via MCP | Local-first privacy |
| :--- | :--- | :--- |
| Every editorial rule ("never state a feeling the source table does not give") is stored as one plain Markdown file (`D-YYYY-MM-DD-<slug>.md`) scoped to `global`, `medium`, or `draft`. Diffable in Git, readable in Obsidian, and turned off without deleting history. | An agent may read your style rules and suggest a rule, which lands in a separate folder the style rules reader never touches. The MCP server has **no tool to add, dismiss, or write style rules** — no prompt can make it mutate your rules. | Everything is plain files in folders you own. No database, no hosted service, no telemetry. The editor binds strictly to `127.0.0.1` (with optional Cloudflare Access for self-hosted remote access). |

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

## CLI &amp; Other OS (Linux / Windows)

Prefer the terminal or running on Linux / Windows? Install the zero-dependency bundle (`bragi`, `bragi-cms`, `bragi-mcp`, `bragi-editor`) via **npm**, **Homebrew**, or from source. Requires **Node.js 22.18+** (`gh` is optional for GitHub PR state).

```sh
# npm (macOS, Linux, Windows)
npm install -g bragi-cms
bragi --help

# Or run without installing globally
npx bragi-cms --help

# Homebrew (macOS / Linux)
brew install fiction000/tap/bragi
```

**CLI quickstart** (configure a vault folder first so `connect`, `submit`, and `bragi-editor` share the same paths):

```sh
mkdir -p ~/bragi/drafts ~/bragi/ledger
export BRAGI_VAULT=~/bragi
export BRAGI_AGENT=claude      # optional: enables suggested rules & section review via Claude Code CLI (off by default)

bragi connect                  # register Bragi MCP server and workflow skill with detected clients
bragi submit ./draft.md        # register a draft and print its editor URL
bragi-editor                   # start the local editor server before opening the printed URL
```

To verify your setup (including the running editor HTTP endpoint), run `bragi doctor` in a second terminal with `BRAGI_VAULT` set while `bragi-editor` is running:

```sh
BRAGI_VAULT=~/bragi bragi doctor
```

**From source:**

```sh
git clone https://github.com/Fiction000/bragi.git && cd bragi
npm ci --ignore-scripts
npm run build          # builds the editor frontend and dist/ bundle
npm test && npm run typecheck
```

> **Distribution note:** The root CLI and editor bundle is distributed publicly as `bragi-cms` on npm and via Homebrew (`fiction000/tap`); internal workspace packages (`@wle/*`, `bragi-desktop`) remain `private`. When running from a source checkout without a global install, substitute `node packages/core/src/bragi.ts` (or `npx bragi` after `npm run build`) wherever `bragi` appears below.

---

## Technical Reference

Everything in Bragi is inspectable plain files: a **decision ledger**, the **`bragi`** CLI and **MCP server**, a read-only **list of drafts** and **local editor**, and **candidates** waiting for your decision.

### The idea &amp; security boundary

Only a person turns a judgement into a rule.

An agent may read the ledger. An agent may propose a decision, and the proposal lands in a separate folder that the ledger reader never looks at. Only the person, in the editor's UI, adopts a proposal: that creates exactly one new ledger file and marks the proposal adopted. The MCP server has no tool to adopt, reject or write the ledger, so no prompt can make the server do so. That is the limit of the guarantee: the MCP server and `bragi` cannot write the ledger. It does not stop an agent that has file permissions of its own from editing the ledger folder directly. Nor does it stop another local process from calling the editor's adopt endpoint: a request with `Origin: http://127.0.0.1:<port>` and `Content-Type: application/json` is accepted, and the tool does not check who sends it.

Because a rule that outlives its reason does harm, a decision can be retired. Retiring edits two lines of one file (on the editor's ledger screen, `#/ledger`), and a retired decision is never handed to an agent.

Everything is a file in your folders. There is no database and no hosted service; the editor listens on `127.0.0.1` only. The `bragi` command and the MCP server read GitHub (through your own `gh` login) only when you pass `--github`. The editor asks GitHub for PR state when it loads the list, if `--pr-repo` is given or an article names a repository or a PR (details under "Drafts folder layout, stages &amp; list rules").

<details>
<summary><strong>Quickstart: interactive wizard, CLI &amp; existing vault, manual MCP setup</strong></summary>

### Requirements

Node.js 22.18 or newer (source runs as TypeScript with the types stripped) and npm. `gh` is optional. With it, the editor's list shows PR state, CI and review-gate verdicts; `bragi` and the MCP server show them too when you pass `--github`. Without it, the list still shows, with PR state marked unknown.

The editor's interface supports Japanese and English (`BRAGI_LANG` / `lang`, `?lang=`, or Settings). Stage names and the author name are settings (below); default CLI and generated report headings use Japanese conventions.

### Fastest way to try Bragi from source (interactive wizard + sample articles)

```sh
BRAGI_CONFIG=/tmp/bragi-try.config.json node apps/editor/server.mjs --desktop
```

Open `http://127.0.0.1:4317` in a browser. Choose **Try a sample first** (or pick a plain Markdown folder, Obsidian vault, or GitHub repo), then choose an agent — or choose **Start without an agent** to explore the editor and decision ledger first and configure an agent later in Settings (`#/settings`).

### CLI &amp; existing vault

```sh
mkdir -p ~/notes/blog/drafts ~/notes/blog/decisions
export BRAGI_VAULT=~/notes
export BRAGI_DRAFTS=blog/drafts
export BRAGI_LEDGER=blog/decisions
export BRAGI_PROPOSALS=blog/proposed
export BRAGI_AUTHOR=Sam
export BRAGI_AGENT=claude         # optional: enables suggested rules & section review (off by default)

bragi connect                     # register Bragi MCP server and workflow skill with clients
bragi submit ./my-post.md         # register a draft and print its editor URL
bragi list                        # list drafts and stages (add --json for JSON)
bragi-editor                      # start the list and editor at http://127.0.0.1:4317 before opening the URL (or `npm start` from source)
# In another terminal (with the same BRAGI_* env vars set):
bragi doctor                      # check config, folders, ledger, MCP clients, and editor HTTP
```

Run `bragi --help` (or `node packages/core/src/bragi.ts --help` from source) for the full command list (including `submit`, `connect`, `doctor`, `docs`, `patch`, `decision`, `review`, `list`, `context`, `candidates`, `recurrence`, and `edit-volume`).

### The smallest setup on an existing vault

You keep notes in `~/notes`. Articles live in `~/notes/blog/drafts`, and you want the decisions in `~/notes/blog/decisions`:

```sh
mkdir -p ~/notes/blog/drafts
export BRAGI_VAULT=~/notes
export BRAGI_DRAFTS=blog/drafts
export BRAGI_LEDGER=blog/decisions
export BRAGI_PROPOSALS=blog/proposed
export BRAGI_AUTHOR=Sam

node packages/core/src/bragi.ts doctor                     # verify folders and setup
node packages/core/src/bragi.ts submit ./my-post.md        # optional: submit a first Markdown draft
node packages/core/src/bragi.ts list                       # one line per article; the first column is its slug
npm start                                                  # the list and the editor, http://127.0.0.1:4317
```

Put in a first decision and check that it comes out. `my-post-20261101` stands for the slug of one of your own articles (a folder name under the drafts root, as `list` prints it); replace it. The ledger folder does not exist yet, so create it:

```sh
mkdir -p ~/notes/blog/decisions
cat > ~/notes/blog/decisions/D-2026-11-16-no-unsourced-feelings.md <<'EOF'
---
id: D-2026-11-16-no-unsourced-feelings
scope: global
kind: fact-policy
status: active
decided_by: Sam
decided_at: 2026-11-16
source: written by hand
---

State only the feelings the source table gives.
EOF
node packages/core/src/bragi.ts context my-post-20261101   # requires a registered draft slug from `bragi list` (exits 1 for unknown slugs)
```

`scope: global` applies the decision to every article. The file name must be `<id>.md`. The other fields are described under "Decision ledger schema, candidates, distillation, recurrence &amp; edit volume".

An entry for the same setup, to put in the configuration of an MCP-capable client (where it goes depends on the client):

```json
{
  "command": "node",
  "args": ["/path/to/bragi/apps/mcp/src/server.ts"],
  "env": { "BRAGI_VAULT": "/path/to/notes", "BRAGI_DRAFTS": "blog/drafts", "BRAGI_LEDGER": "blog/decisions", "BRAGI_PROPOSALS": "blog/proposed", "BRAGI_AUTHOR": "Sam" }
}
```

It does not pass `--github`, so PRs show as unknown through MCP. To ask GitHub, add `"--github"` to `args`.

Bragi never creates your folders on a read. The proposals folder is created the first time an agent proposes something.

</details>

<details>
<summary><strong>Configuration: environment variables, config JSON &amp; CLI flags</strong></summary>

Nothing is found by a built-in path. Point Bragi at your folders with environment variables, or with one JSON file named by `BRAGI_CONFIG`. Precedence, highest first: a command-line flag, the environment, the file, the default.

| environment | file key | meaning | default |
|---|---|---|---|
| `BRAGI_CONFIG` | | path of a JSON file with the keys in this table | none |
| `BRAGI_VAULT` | `vault` | the folder everything else is under | none |
| `BRAGI_DRAFTS` | `drafts` | folder with one sub-folder per article | `drafts` |
| `BRAGI_LEDGER` | `ledger` | the decision ledger | `ledger` |
| `BRAGI_PROPOSALS` | `proposals` | proposed decisions, outside the ledger | `proposals` |
| `BRAGI_TASKNOTES` | `taskNotes` | notes with `key`, `kanban`, `due` and `status` in their front matter, for due dates | none |
| `BRAGI_TASK_IDS` | `taskIds` | regular expressions for the task ids an article's files may mention (environment: separated by `\|\|\|`) | none |
| `BRAGI_AUTHOR` | `author` | what the deciding person is called in labels and in `decided_by` | `著者` |
| `BRAGI_TIMEZONE` | | IANA time zone for the dates written into files | the machine's |
| `BRAGI_LANG` | `lang` | the editor's interface language, `ja` or `en`; a `?lang=` choice in the browser still wins | the browser's language, else English |
| `BRAGI_DISTILL` | | `claude` distils judgments from your edits after a finish with the Claude Code CLI, whatever `BRAGI_AGENT` is; environment only | the agent `BRAGI_AGENT` chooses |
| `BRAGI_DISTILL_MODEL` | | the model for that distillation (Claude Code CLI or Anthropic API) | the CLI's default; for the API, `BRAGI_AGENT_MODEL` |
| `BRAGI_AGENT` | | the agent behind ⌘K edits and section review: `claude` (Claude Code CLI, `BRAGI_CLAUDE_BIN`), `anthropic` (Anthropic API; key in `BRAGI_ANTHROPIC_API_KEY` or the macOS Keychain item `security add-generic-password -s bragi -a anthropic-api-key -w`) or `hermes` (`BRAGI_HERMES_API_URL` and `BRAGI_HERMES_API_KEY`, loopback only); environment only | `hermes` when its URL and key are set, otherwise off |
| `BRAGI_ANTHROPIC_BASE_URL` | | another endpoint for `BRAGI_AGENT=anthropic` that speaks the Messages API | `https://api.anthropic.com` |
| `BRAGI_AGENT_MODEL` | | the model for `BRAGI_AGENT=claude` or `anthropic` | the CLI's default; `claude-opus-5-5` for the API |
| `BRAGI_ON_FINISH_WEBHOOK_URL` | `webhooks.onFinish.url` | optional generic webhook notified asynchronously after a draft is finished; see [docs/webhooks.md](docs/webhooks.md) | none |
| | `stageLabels` | names of the stages; `{author}` is replaced by the author | see below |

A relative path is resolved against the vault; an absolute path stands alone. With nothing configured, `bragi` exits 1 and says which setting is missing.

Command-line flags differ by tool:

- `bragi`: `--drafts-root`, `--ledger`, `--tasknotes`, `--drafts-index`, `--github`, `--json`.
- MCP server: `--drafts-root`, `--ledger`, `--proposals`, `--tasknotes`, `--drafts-index`, `--github`, `--pr-repo owner/name`.
- Editor: `--drafts-root`, `--ledger`, `--proposals`, `--tasknotes`, `--drafts-index`, `--pr-repo owner/name`, `--port`, `--run <dir>`, `--public-host` (with the `--access-*` flags below). It has no `--github`.

A starting point is in `bragi.config.example.json`. Keep your own copy outside the repository or under the name `bragi.config.json`, which `.gitignore` excludes.

</details>

<details>
<summary><strong>Drafts folder layout, stages &amp; list rules</strong></summary>

One folder directly under the drafts root is one article. The slug is the folder name.

```
drafts/
  my-post-20261101/
    copy-review-report-1.md        # a review report (name rule below); its `status:` line (e.g. needs_input) drives the stage
    article.yaml                   # optional: repo, branch, pr (the record of which PRs belong to it), medium
    status.override.json           # optional: the only hand-set state
    editor-run/
      editor-targets.json          # the manuscripts the editor may open
      05_final/<file>.md
      05_final/editor/<id>/finished.json   # written by the editor when the author finishes
  drafts.index.yaml                # optional: articles that have no folder (see drafts.index.example.yaml)
```

![Document lifecycle: Drafts move to Done when you finish editing or a recorded PR merges, and either stage can be Archived or restored without changing its stage.](docs/diagrams/stages.svg)

Documents have a 2-stage lifecycle — **Drafts** (`draft`) and **Done** (`done`) — plus an independent **Archive** flag (`archived`). Underlying `stage` keys are still derived from files for compatibility (`status.override.json` and `stageLabels`) and map onto the two stages:

| stage key | default name | lifecycle | rule |
|---|---|---|---|
| `writing` | 下書き (Draft) | `draft` | none of the below |
| `awaiting-decision` | 回答が必要 (Needs your answer) | `draft` | the latest review report says `status: needs_input` |
| `awaiting-confirm` | 確認が必要 (Needs your review) | `draft` | an editor target lacks `finished.json`, whether or not a PR is open; an open PR with no editor run counts the same |
| `confirmed` | 完了 (Done) | `done` | every target is finished with no repo/PR link |
| `awaiting-pr` | 完了 (Done) | `done` | only set via `status.override.json` |
| `pr-unknown` | 完了 (Done) | `done` | every target is finished and no PR is found |
| `gate-ci` | 完了・PR オープン (Done · PR open) | `done` | finished, recorded PR open, and CI or review gate is still pending/failing |
| `merge-ready` | 完了・マージ可 (Done · ready to merge) | `done` | finished, recorded PR open, CI green, and review gate is `MERGE_OK` or `NEEDS_<WORD>` for the current head |
| `published` | 完了 (Done) | `done` | a recorded PR is merged and none is open (legacy `status.override.json` `stage: "published"` also maps to Done) |

A PR whose state `gh` could not read is treated as open. The stage keys are what `stageLabels` and `status.override.json` use. The gate verdict is read from a PR comment (format under "Workflow conventions"); any `NEEDS_<WORD>` is reported as `NEEDS_AUTHOR`. The rules are in `packages/core/src/stage.ts` and are pinned by `packages/core/test/scan.test.ts`.

Rename a stage in the config file:

```json
{ "stageLabels": { "writing": "Drafting", "awaiting-decision": "{author} to decide" } }
```

More about the list:

- **PRs.**
  - Lookup. The editor looks PRs up with `gh` by default when the list loads, if there is something to look up. `bragi` and the MCP server do so only with `--github`. Something to look up is any of these:
    - `--pr-repo`;
    - a `repo` or `pr` in `article.yaml` (or in the article's `drafts.index.yaml` entry);
    - a `pr` in `status.override.json`;
    - a PR URL in a report-like file of the article folder (a `.md` file whose name contains `report`, `報告`, `ledger` or `台帳`).

    All PRs of all articles are read with one `gh api graphql` call (state, head SHA, CI, the gate comment, unresolved review threads), cached for 60 seconds.
  - Matching. `article.yaml` (`repo`, `branch`, `pr`) is the record and wins. Without it, PRs are guessed from report text or from a head branch that contains the folder name without its date, and every guess is marked 推測 (a guess). `--pr-repo owner/name` adds a repository to the branch search.
  - Without `gh`. If `gh` fails the list still shows, with PRs as 状態不明 (state unknown).
  - `bragi list` output. Without `--github`, a row whose stage depends on a PR (a PR was named but not looked up, or none was found because nobody looked) prints `GitHub未照合` in the stage column and `-` in the waits-on column, instead of a guessed stage. If `--github` is given and `gh` fails, the same rows print `照合失敗` and the reason goes to stderr. Rows that do not depend on a PR (執筆中, 判断待ち, a stage set in `status.override.json`) print as before, and so does everything when `--github` works. The editor's list and the MCP `list_drafts` are unchanged.
- **Medium (媒体).** The first of these that names one: the article's entry in `drafts.index.yaml`; the `medium` of its `editor-targets.json`; a `medium:` line in `article.yaml` (for example `medium: newsletter`); a `媒体:` line in a review report. When none does, `bragi context <slug>` prints `媒体: （不明）` with no medium decisions and writes ``medium is unknown for <slug>: add `medium:` to article.yaml`` to stderr; stdout does not change.
- **Open decisions (未決).** The questions of a `needs_input` report that holds the article at the decision step, plus the `〔<author>の…〕` and `〔要確認…〕` placeholders still in the manuscript. Structural markers such as `〔図1：キャプション〕` are not counted.
- **Due date (期限).** `status.override.json`, then `drafts.index.yaml`, then the task note (see `BRAGI_TASKNOTES`) whose `key` or `kanban` id the article's files mention most, then a `due:` line in a brief. Finished task notes are ignored.
- **`status.override.json`.** `{ "stage": "...", "waiting_on": "...", "due": "YYYY-MM-DD", "pr": "https://...", "archived": true }`, all keys optional. `waiting_on` is `agent`, `author`, `ci` or `none`.
- **Archive (`archived`).** Every row has an **Archive** action, and **Done** (`#/done`) offers **Archive all** (`まとめてアーカイブ`). Archiving writes `"archived": true` into `status.override.json` (or `archived: true` into `drafts.index.yaml`) without moving or deleting files. Optional **Keeping documents tidy** (`hygiene`) settings in `#/settings` can auto-archive Done documents after 7/14/30 days (off by default) and flag inactive drafts after 14 days (configurable). Restoring from **Archive** (`#/archived`) clears the flag (or sets `archived: false` when auto-archive is on so the document stays out of Archive). `bragi list` hides archived documents by default (pass `--archived` to include them), and MCP `list_drafts` returns `lifecycle`, `archived`, `archivedBy`, and `prUnchecked`.
- **Articles without a folder** go in `drafts.index.yaml` at the drafts root; they are marked 手で登録 (registered by hand).

The list only reads: `/api/dashboard` accepts GET, the scan opens files for reading, and the UI sends no other request.

</details>

<details>
<summary><strong>Workflow conventions (optional): review reports, findings tables, review-gate comments, editor runs, placeholders</strong></summary>

The list reads some file names and formats by fixed rules. Bragi does not create these files, and none is required.

- **Review reports.** A file directly in the article folder (or listed in an article's `drafts.index.yaml` entry) counts as a review report when it is a `.md` file whose name contains `copy-review` and `report` (or `報告`), in any case, and does not contain `brief` or `反映記録`. `bragi candidates` and `bragi recurrence` also skip names that contain `ledger` or `台帳`. A line that starts with `status:` gives the report's status (lower-case letters and `_`, in front matter or in the body); `needs_input` puts the article at the decision step, and the newest report by modification time counts. Questions are headings or bullets that begin with `Q01`, `Q02`…. A line `媒体: <name>` (or `媒体：<name>`) gives the article's medium when nothing else does. Without a matching name the report is ignored: no stage, no candidates.
- **Findings table.** `bragi recurrence` counts the rows of a Markdown table whose header has an `ID` (or `#`) column, a `旧` (or `原文`) column and a `区分` column. A row counts when its ID looks like `E01` (one or two capital letters, then one to three digits, optionally a lower-case letter) and its `区分` value starts with `auto` or contains `decision`, `needs_input` or `判断`. Without such a table, `bragi recurrence` counts nothing.
- **Review-gate comment.** A PR comment carries the verdict as `pr_gate <VERDICT>` or `自動レビューゲート: <VERDICT>` anywhere in its text. The verdict is `MERGE_OK`, `NEEDS_<WORD>`, `MANUAL_CHECK` or `BLOCKED`. The newest comment with a verdict counts. If the comment names a head (`head <sha>`, with or without backticks, 7 to 40 hex characters), the verdict is for the current head when that SHA and the PR's head share a prefix, and stale otherwise (a stale verdict counts as missing). A comment that names no head counts as current. Two examples of comments it reads:

  ```
  pr_gate NEEDS_AUTHOR (content only), CI green, head b2dc046a47817bf60e450a7be599c8db78dca9d8.
  ```

  ```
  ### 自動レビューゲート: BLOCKED
  head `b2dc046a47` / CI: failing
  ```

  Nothing in this repository writes these comments. Without them a PR with a green CI stays at `gate-ci`.
- **Editor runs.** The editor opens a manuscript through `editor-targets.json`, found in the article folder or up to two folders below it (for example `editor-run/`), except under `node_modules`, `05_final`, `out` and `evidence`. Its smallest form:

  ```json
  {
    "targets": [
      { "id": "main", "title": "My post", "medium": "explainer", "version": "draft 1", "source": "05_final/my-post.md" }
    ]
  }
  ```

  `id` is lower-case letters, digits and hyphens (up to 64) and unique. `title`, `medium` and `version` are strings. `source` is a path relative to the folder of `editor-targets.json`, without `..`, to a file inside it. The editor needs all five; the list itself reads `id`, `title`, `medium` and `source`. The editor writes `05_final/editor/<id>/nat-final.md`, `nat-notes.json` and, when the author finishes, `finished.json`. These names are fixed. Without `editor-targets.json` the article has no editor run and cannot be opened for editing.
- **Placeholders.** A `〔label〕` in the manuscript is an open decision when the label starts with the author's name (`BRAGI_AUTHOR`) or contains `要確認`, `要入力`, `未記入`, `TBD` or `TODO`. Other labels, such as `〔図1：キャプション〕`, are not counted.

</details>

<details>
<summary><strong>Decision ledger schema, candidates, distillation, recurrence &amp; edit volume</strong></summary>

### The ledger

One decision, one file, `D-<date>-<slug>.md`, in the ledger folder:

```markdown
---
id: D-2026-11-16-no-unsourced-feelings
scope: medium            # draft | medium | global
medium: explainer        # required for scope=medium, forbidden otherwise
draft: null              # the article slug for scope=draft
kind: fact-policy        # fact | phrasing | structure | fact-policy | tag-policy
status: active           # active | retired (a retired one also has retired_at)
decided_by: Sam
decided_at: 2026-11-16
source: drafts/my-post-20261101/copy-review-report-1.md#Q01
check:
  type: none             # or: { type: regex, pattern: "...", message: "..." }
---

State only the feelings the source table gives. Leave out "surprised" and "cast a shadow" unless a source says so.
```

Unknown keys are an error, except common note-taking metadata (`tags`, `created`, `updated`, `agent_generated`, `aliases`, `owner`, `sources`, `project`), which is accepted and ignored. A file that cannot be read is reported with the reason and does not stop the others. Creating a decision never overwrites a file; retiring changes the status line and adds `retired_at`. The id is `D-YYYY-MM-DD-<slug>` (lower-case letters, digits and hyphens in the slug), and the file name must be `<id>.md`; a file whose name differs is reported as unreadable.

### Candidates

A candidate is not a decision. There are three sources:

- **From a review report.** `bragi candidates <slug>` (and the `get_candidates` tool) lists the questions (`Q01`, `Q02`…) in an article's review reports. Each is `in-ledger` (a decision's `source` already cites it), `answered` (the report carries an answer) or `open`. Nothing is written.
- **From an agent.** `propose_decision` writes `P-<date>-<slug>.md` in the proposals folder, with the same fields a decision has plus `proposed_by`, `proposed_at` and `status: pending | adopted | rejected`. It is validated with the ledger's own schema first. The same wording for the same scope returns the existing proposal. The editor shows the folder at `#/proposals`, where the person adopts or rejects (`GET /api/proposals`, `POST /api/proposals/adopt|reject`). Adopting may name another scope (`{"id", "scope", "medium"?, "draft"?}`); a scope the decision cannot hold is a 400.
- **From your own edits.** With an agent chosen (`BRAGI_AGENT`, the runs server included, or `BRAGI_DISTILL=claude`) and a ledger, finishing an article pairs the blocks you changed against the agent's draft and asks that agent, in one call through the same runs as ⌘K and the review (for the Claude Code CLI: no settings, MCP servers, skills or tools), for at most three judgments the next draft should keep, each tied to the edits it rests on, and for the active decisions or pending proposals your edits show the agent still missed. Each judgment becomes a proposal with `proposed_by: Bragi`; the finish screen lists them, and you adopt one (choosing この記事, the medium or 全体) or reject it there or at `#/proposals`. The result is kept in `05_final/editor/<target>/judgments.json` (`GET` and, after a failure, `POST /r/<run>/api/drafts/<target>/judgments`). The finish never waits for it, and a failure only shows an error with a retry. An unedited finish asks nobody. Your edited text leaves the machine only through this call.

`bragi recurrence [slug]` counts in how many articles the findings of the review reports fall under each active decision, by fixed rules, tried in this order: the decision's id named in the finding, the decision's check regex, a phrase in 「」 brackets from the decision's text, a tag. No model is involved. The tags are six built-in topics (`unsourced-feeling-evaluation`, `superlative`, `translator-intent`, `reread-invite`, `edition-claim`, `secondary-source`), matched against the decision's text and the finding with Japanese patterns, defined in `packages/core/src/recurrence.ts`. A decision's `tags:` key is not used, and no setting adds a topic. A decision's own article is not counted: it is the one named by the decision's `draft` key, or else by the `drafts/<slug>/` part of its `source`.

### Edit volume

`bragi edit-volume <dir>` shows how much the author changed each confirmed draft: it compares the source file named in a run's `editor-targets.json` with the editor's `nat-final.md` and prints the sentences and characters of both, the number of sentences changed, and the characters added and removed (`--json` prints the same as JSON). Give it one run folder, or a folder to search; every run found under it is listed, a target with no `finished.json` shows as 未確定 (not confirmed), and a target whose source file is missing or was edited after confirming shows the reason and no numbers. The output is a record of the amount and does not say what caused it.

</details>

<details>
<summary><strong>MCP tools reference (stdio)</strong></summary>

`bragi-mcp` (or `node apps/mcp/src/server.ts` from source), over stdio. Flags: `--drafts-root --ledger --proposals --tasknotes --drafts-index --pr-repo --github`.

Read-only (`readOnlyHint`):

| tool | returns |
|---|---|
| `list_drafts` | every article: slug, title, medium, stage, who it waits on, open decisions, due date, PRs |
| `get_draft` | everything the scanner knows about one article, including why it is at that stage |
| `get_context` | the active style rules and examples that apply to an article, as Markdown to paste into a brief. `slug` is optional: before a draft exists, omit it or pass a planned slug, and add `medium` to include that medium's rules. The CLI `bragi context <draft>` still requires a registered slug |
| `get_candidates` | the questions of one article's review reports as candidate decisions |
| `get_recurrence` | how many articles each active decision recurs in |

Writes (neither writes the ledger or adopts/finishes a draft):

| tool | effect |
|---|---|
| `propose_decision` | creates one file in the proposals folder. Never touches the ledger and never reaches `get_context` until a person adopts it |
| `submit_draft` | submits an inline Markdown draft (and optional copy-review report) into Bragi and returns a clickable editor URL. Refuses by default when uncommitted human edits exist |

An unknown draft slug comes back as an error that lists the known ones. The exception is `get_context`, which returns the global rules (plus the `medium` rules, if you pass one). `stdout` carries only the protocol.

</details>

<details>
<summary><strong>Editor, desktop app (plain folder layout, activation log, agent connect) &amp; Cloudflare Access</strong></summary>

### Editor server

`bragi-editor` (or `npm start` from source) serves the list at `/`; each article's manuscript opens at `/r/<key>/`. The server binds only to `127.0.0.1` (port 4317, or `--port`). Original files stay untouched: edits and reasons are stored under `05_final/editor/<id>/`, and finishing is an explicit action; autosave alone never marks a draft finished. A key is opaque and never a path; only runs the scanner found can be opened. `npm start -- --run <dir>` opens a single run.

### A plain folder of Markdown (the desktop app)

`node apps/editor/server.mjs --desktop` takes everything from the file named by `BRAGI_CONFIG`. When that file is missing or has no `vault`, `/` shows a first-launch screen: choose a folder (or try a sample first) and an agent (the Claude Code CLI if found, an Anthropic API key saved to Keychain on macOS, or start without an agent and configure one later in Settings). It writes `{"layout": "plain", "vault": <folder>, ...}` and switches to the list without a restart; an empty folder gets sample articles.

In the plain layout every `.md` in the folder (three levels deep, at most 500; dot folders and `node_modules` skipped) is an article. Bragi keeps its own state in `<folder>/.bragi/`: one run per version under `runs/`, the ledger, the candidates, and `backups/`. Your file is written only when you finish, after a copy of the old file goes to `backups/`; if the file changed elsewhere since the version started, it is left alone and the next list opens the change as a new version. A finished version takes no more saves, also after a restart; "Reopen for editing" on its screen starts the next version from your file. The list shows two groups, writing and finished, and picks up files added, changed or deleted in the folder within about a second while it is on screen. Decisions in the ledger that apply to an article are added to the in-editor agent's prompt, and the review panel says how many.

#### Activation log

The desktop app (`--desktop`) writes the time of each step to `activation.jsonl` next to `bragi.config.json` (the app's `userData` folder), so changing the writing folder keeps one log. Nothing is sent anywhere. A line holds a random install id, a sequence number, a time, the event name and, where the event has them, counts and fixed choices (`apps/editor/activity.mjs` lists every one). Paths, folder names, titles, article text, an agent's words and keys are not written. The list screen shows where the file is. A server started without `--desktop` writes no log unless `--activity-log <file>` is given, and never serves it.

Testers hand over the file, and the summary is computed from the files alone:

```sh
node apps/editor/scripts/activation-median.mjs tester1.jsonl tester2.jsonl   # add --json for machine reading
```

Activation is: app start, setup, a first request to the agent, a first adopted candidate, then a request that carries an adopted decision, in that order. The log does not name articles, so it cannot tell whether that last request was on a different article.

### Connect your agent (the desktop app)

Once a folder is chosen, the desktop app has a page at `#/connect` ("Connect agent") with 1-click setup for Claude Code, Claude Desktop, Cursor, and Codex (plus manual JSON snippets for Windsurf, Zed, Gemini CLI, and other MCP clients). For JSON-configured clients, it adds or updates `mcpServers.bragi` in that program's user settings and leaves every other key and server as it is:

| client | file |
|---|---|
| Claude Code | `~/.claude.json`, or `$CLAUDE_CONFIG_DIR/.claude.json` |
| Claude Desktop, macOS | `~/Library/Application Support/Claude/claude_desktop_config.json` |
| Claude Desktop, Windows | `%APPDATA%\Claude\claude_desktop_config.json` |
| Claude Desktop, Linux | `$XDG_CONFIG_HOME/Claude/claude_desktop_config.json`, or under `~/.config` |

The entry starts the MCP server shipped inside the app, with the app's own executable running as Node (`ELECTRON_RUN_AS_NODE=1`); from a checkout it is `node` and `apps/mcp/src/server.ts`. Its environment holds `BRAGI_CONFIG` (and that switch) only, never a key. A file that is not a JSON object is reported and not touched. After the app moves, the page says the entry needs an update. The app refuses to register while macOS runs it from a temporary copy or from the disk image. A server started without `--desktop` has neither the page nor its API.

### Behind Cloudflare Access

`--public-host <name>` makes the server also answer for that hostname (for example through a Cloudflare Tunnel to the loopback port). It must come with `--access-team <team>.cloudflareaccess.com`, `--access-aud <application AUD>` and one or more `--access-email <owner>`; without them the server does not start. Every request with that Host needs a `Cf-Access-Jwt-Assertion` signed by the team (RS256, keys from `/cdn-cgi/access/certs`), for that AUD, unexpired, from a listed email; service tokens are refused. Writes also need `Origin: https://<name>`. Requests to `127.0.0.1` keep working.

</details>

<details>
<summary><strong>Development, architecture &amp; signed macOS distribution</strong></summary>

```sh
npm test            # packages/core, apps/editor, apps/mcp, apps/desktop
npm run typecheck
npm run build
npm run test:e2e    # needs Playwright's browsers; screenshots go to apps/editor/test-results/evidence (or $WLE_EVIDENCE_DIR)
```

`docs/diagrams/*.mmd` are the sources of the SVG diagrams (Mermaid flowcharts, rendered with Pele). `node docs/make-screenshots.mjs` rebuilds `docs/images/*.png` from a made-up vault in a temp folder; it needs `npm run build` first and Playwright's browsers.

The tests use only invented articles and decisions. Run them with the `BRAGI_*` variables unset: the suites that need a setting set it themselves.

| path | what |
|---|---|
| `packages/core` | scanner, ledger, proposals, report parsing, settings; the `bragi` command |
| `apps/mcp` | the MCP server |
| `apps/editor` | the HTTP server and the React front end |
| `apps/desktop` | the Mac app: an Electron shell around the editor server (not an npm workspace) |

The packages are named `@wle/*` after the project's first name, "writing local editor".

### Mac app

`apps/desktop` wraps the editor server in an Electron window for **macOS 14+ (Apple Silicon)**, so it can be installed from a dmg and started without a terminal. The server runs in its own process (`utilityProcess`) on `127.0.0.1:43170`, or on a free port when that one is taken. The shell passes it `BRAGI_CONFIG=<userData>/bragi.config.json` and a random `BRAGI_DESKTOP_TOKEN`; the server then answers only requests that carry the matching cookie, which only the app's window has. If the server stops, the window says so and offers a restart.

The app remembers the last five places you wrote in (`recentWorkspaces` in `bragi.config.json`). With two or more, the drafts list and Settings switch between them in one press; taking one off the list leaves its folder untouched. In a GitHub clone both also show the branch and how many commits have not been pushed, as the clone last saw its upstream. Bragi never fetches.

In a GitHub clone, confirming an article commits that one file (an optional commit message can be typed under the text) and sends nothing. The finish screen then offers "Send to GitHub". It pushes only after you confirm it in a dialog, which warns when the branch is the default one. Only the checked-out branch goes, to the branch of the same name on `origin`, never with force. For any other branch the screen then links to GitHub's page for opening a pull request.

```sh
npm run build                  # at the repo root: the page the server serves
cd apps/desktop && npm ci      # Electron and electron-builder live here only, so the root `npm ci` stays light
npm start                      # bundle the server and the MCP server, run the app unpackaged
npm run smoke:mcp              # register the bundle in a temporary home and ask it for get_context over MCP
npm run dist                   # an arm64 dmg in apps/desktop/dist, signed ad hoc (no Developer ID, no notarization, no auto-update)
```

#### A dmg for distribution

This needs a "Developer ID Application" certificate (in the keychain, or `CSC_LINK` and `CSC_KEY_PASSWORD`) and credentials for Apple's notary service. In `apps/desktop`:

```sh
BRAGI_DMG_VERSION=0.1.0-beta.4 npm run dist:signed    # Developer ID, hardened runtime, secure timestamp; omit BRAGI_DMG_VERSION to use package.json version
export BRAGI_NOTARY_PROFILE=<profile>                 # saved once with: xcrun notarytool store-credentials <profile>
npm run notarize -- dist/Bragi-0.1.0-beta.4-arm64.dmg        # submit, wait for Accepted, staple, validate
npm run verify:signed -- dist/Bragi-0.1.0-beta.4-arm64.dmg   # signatures, ticket, Gatekeeper, and get_context from the mounted app
```

Instead of a profile, `APPLE_API_KEY_PATH`, `APPLE_API_KEY_ID` and `APPLE_API_ISSUER` name an App Store Connect API key. `CSC_NAME` picks among several certificates (the name without the "Developer ID Application:" prefix). The ticket is stapled to the dmg only: Gatekeeper looks up the ticket of an app copied out of it online the first time.

`build/entitlements.mac.plist` grants `com.apple.security.cs.allow-jit` and nothing else. V8 cannot start under the hardened runtime without it, in the window or in the MCP server that runs the app as Node (`ELECTRON_RUN_AS_NODE=1`).

</details>

---

## License

MIT, see [LICENSE](LICENSE).
