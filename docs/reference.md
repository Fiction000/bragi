# Bragi Technical Reference

Everything in Bragi lives as inspectable plain files: a **style rules ledger**, the **`bragi`** CLI and **MCP server**, a **local editor** and drafts list, and **suggested rules** waiting for your decision.

## Table of Contents

- [Architecture & Security Boundary](#architecture--security-boundary)
- [Requirements & Setup from Source](#requirements--setup-from-source)
- [Configuration (Environment Variables, Config JSON & CLI Flags)](#configuration)
- [CLI Commands](#cli-commands)
- [Drafts Folder Layout, Stages & List Rules](#drafts-folder-layout-stages--list-rules)
- [Workflow Conventions (Optional)](#workflow-conventions-optional)
- [Style Rules Ledger, Candidates, Distillation, Recurrence & Edit Volume](#style-rules-ledger-candidates-distillation-recurrence--edit-volume)
- [MCP Server & Tools Reference](#mcp-server--tools-reference)
- [Editor Server, Desktop App & Cloudflare Access](#editor-server-desktop-app--cloudflare-access)
- [Development, Architecture & Signed macOS Distribution](#development-architecture--signed-macos-distribution)

---

## Architecture & Security Boundary

<p align="center">
  <img src="diagrams/overview.svg" alt="Bragi's parts: an agent reaches the MCP server, you use the editor and the command line, and everything lands in plain folders. The only path into the ledger runs through the editor.">
</p>

> Dashed lines read; thick lines write. An agent can read drafts and the ledger and can write one thing: a candidate in the `proposals/` folder. Only the editor writes to the ledger, and only when you press **Add rule**.

<p align="center">
  <img src="diagrams/decision-life.svg" width="420" alt="A review report raises a question and you answer it. An agent proposes the answer as a candidate. You adopt it in the editor, it becomes a ledger file, and get_context puts it into the next article's brief. If the same finding comes back, recurrence counts it; if the reason is gone, you retire it.">
</p>

Only a person turns a judgement into a rule.

An agent may read the ledger. An agent may propose a decision, and the proposal lands in a separate folder that the ledger reader never looks at. Only the person, in the editor's UI, adds a suggested rule: that creates one new ledger file and marks the proposal adopted. The MCP server has no tool to adopt, reject, or write the ledger, so no prompt can make the server do so. That is the limit of the guarantee: the MCP server and `bragi` cannot write the ledger. It does not stop an agent that has file permissions of its own from editing the ledger folder directly. Nor does it stop another local process from calling the editor's adopt endpoint: a request with `Origin: http://127.0.0.1:<port>` and `Content-Type: application/json` is accepted, and the tool does not check who sends it.

Because a rule that outlives its reason does harm, any rule can be turned off (retired). Turning a rule off edits two lines of one file on the Style rules screen (`#/ledger`), and a turned-off rule is never handed to an agent.

Everything is a file in your folders. There is no database and no hosted service; the editor listens on `127.0.0.1` only. The `bragi` command and the MCP server read GitHub (through your own `gh` login) only when you pass `--github`. The editor asks GitHub for PR state when it loads the list, if `--pr-repo` is given or an article names a repository or a PR (details under [Drafts Folder Layout, Stages & List Rules](#drafts-folder-layout-stages--list-rules)).

---

## Requirements & Setup from Source

Node.js **22.18 or newer** (source runs as TypeScript with the types stripped) and npm. `gh` is optional. With it, the editor's list shows PR state, CI, and review-gate verdicts; `bragi` and the MCP server show them too when you pass `--github`. Without it, the list still loads, with PR state marked unknown.

The editor's interface supports English and Japanese (`BRAGI_LANG` / `lang`, `?lang=`, or **Settings**). Stage names and the author name are configurable below; default CLI and generated report headings use Japanese conventions.

### Fastest way to try Bragi from source (interactive wizard + sample articles)

```sh
git clone https://github.com/Fiction000/bragi.git && cd bragi
npm ci --ignore-scripts
npm run build
BRAGI_CONFIG=/tmp/bragi-try.config.json node apps/editor/server.mjs --desktop
```

Open `http://127.0.0.1:4317` in a browser. Choose **Try a sample first** — or point Bragi at a **Folder / Local Git repo** or **Obsidian Vault** — then choose an agent or **Start without an agent** to explore the editor and style rules first and configure an agent later in **Settings** (`#/settings`).

### CLI & existing vault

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

When running from a source checkout without a global install, substitute `node packages/core/src/bragi.ts` (or `npx bragi` after `npm run build`) wherever `bragi` appears.

### Minimal setup on an existing vault

You keep notes in `~/notes`. Articles live in `~/notes/blog/drafts`, and you want decisions in `~/notes/blog/decisions`:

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

Add a first rule and check that it appears in context. Replace `my-post-20261101` with a registered draft slug from `bragi list`:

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

`scope: global` applies the rule to every article. The file name must be `<id>.md`.

Manual MCP client configuration for the same setup:

```json
{
  "command": "node",
  "args": ["/path/to/bragi/apps/mcp/src/server.ts"],
  "env": {
    "BRAGI_VAULT": "/path/to/notes",
    "BRAGI_DRAFTS": "blog/drafts",
    "BRAGI_LEDGER": "blog/decisions",
    "BRAGI_PROPOSALS": "blog/proposed",
    "BRAGI_AUTHOR": "Sam"
  }
}
```

It does not pass `--github`, so PRs show as unknown through MCP. To ask GitHub, add `"--github"` to `args`.

Bragi never creates your folders on a read. The proposals folder is created the first time an agent proposes a rule.

---

## Configuration

Nothing is found by a built-in path. Point Bragi at your folders with environment variables, or with one JSON file named by `BRAGI_CONFIG`. Precedence, highest first: command-line flag, environment variable, config file, default.

| Environment variable | Config file key | Meaning | Default |
| --- | --- | --- | --- |
| `BRAGI_CONFIG` | | Path of a JSON file with the keys in this table | none |
| `BRAGI_VAULT` | `vault` | Root folder everything else resolves against | none |
| `BRAGI_DRAFTS` | `drafts` | Folder with one sub-folder per article | `drafts` |
| `BRAGI_LEDGER` | `ledger` / `ledgerDir` | Style rules (decision ledger) folder (`ledgerDir` is a symlink-checked workspace-contained alias; set e.g. `"bragi-rules"` so Obsidian displays rules outside hidden dotfiles) | `ledger` (`.bragi/ledger` in `plain` layout) |
| `BRAGI_PROPOSALS` | `proposals` | Suggested rules folder, outside the ledger | `proposals` |
| `BRAGI_TASKNOTES` | `taskNotes` | Notes with `key`, `kanban`, `due`, and `status` frontmatter for due dates | none |
| `BRAGI_TASK_IDS` | `taskIds` | Regular expressions for task IDs mentioned in article files (env: separated by `\|\|\|`) | none |
| `BRAGI_AUTHOR` | `author` | Author name used in labels and `decided_by` | `著者` |
| `BRAGI_TIMEZONE` | | IANA time zone for dates written into files | machine local |
| `BRAGI_LANG` | `lang` | Editor UI language: `ja` or `en` (`?lang=` in browser overrides) | browser language, else English |
| `BRAGI_PORT` | | Default loopback port for `bragi-editor` (overridden by `--port`) | `4317` |
| `BRAGI_AGENT` | | Agent for rewrites, questions, reviews, and rule suggestions: `codex` (Codex CLI, `BRAGI_CODEX_BIN`), `claude` (Claude Code CLI, `BRAGI_CLAUDE_BIN`), `anthropic` (Anthropic API; key in `BRAGI_ANTHROPIC_API_KEY` or macOS Keychain item `security add-generic-password -s bragi -a anthropic-api-key -w`), or `hermes` (`BRAGI_HERMES_API_URL` and `BRAGI_HERMES_API_KEY`, loopback only) | `hermes` when its URL and key are set, otherwise off |
| `BRAGI_ANTHROPIC_BASE_URL` | | Custom Messages API endpoint for `BRAGI_AGENT=anthropic` | `https://api.anthropic.com` |
| `BRAGI_AGENT_MODEL` | | Model for `codex`, `claude`, or `anthropic` | CLI default; `claude-opus-5-5` for API |
| `BRAGI_DISTILL` | | Choose `claude` or `codex` for rule suggestions after Finish, independently of `BRAGI_AGENT` | follows `BRAGI_AGENT` |
| `BRAGI_DISTILL_MODEL` | | Model for finish-time distillation (Codex CLI, Claude Code CLI, or Anthropic API) | CLI default; for API, `BRAGI_AGENT_MODEL` |
| `BRAGI_ON_FINISH_WEBHOOK_URL` | `webhooks.onFinish.url` | Optional generic webhook notified asynchronously on finish; see [docs/webhooks.md](webhooks.md) | none |
| `BRAGI_STORE_DIR` | | Workspace SQLite store directory for `bragi-mcp` / workspace tools | auto-detected when present |
| `BRAGI_MCP_PORT` | | Default port for `bragi-mcp --http` | `4328` |
| `BRAGI_MCP_TOKEN_PATH` | | Path to bearer token file for `bragi-mcp --http` | store default |
| | `stageLabels` | Custom display names for stage keys (`{author}` expands to `author`) | see below |

A relative path resolves against `vault`; an absolute path stands alone. With nothing configured, `bragi` exits 1 and reports the missing setting.

### CLI flags by binary

- **`bragi`**: `--drafts-root`, `--ledger`, `--tasknotes`, `--drafts-index`, `--github`, `--json`, `-h/--help`, `-v/--version`.
- **`bragi-mcp`**: `--drafts-root`, `--ledger`, `--proposals`, `--tasknotes`, `--drafts-index`, `--github`, `--pr-repo <owner/name>`, `--store-dir <dir>`, `--workspace-root <dir>`, `--http`, `--port <port>`, `--token-path <file>`, `--rotate-token`.
- **`bragi-editor`**: `--port <port>`, `--desktop`, `--drafts-root <dir>`, `--ledger <dir>`, `--proposals <dir>`, `--run <dir>`, `--drafts-index <file>`, `--tasknotes <dir>`, `--pr-repo <owner/name>` (repeatable), `--public-host <host>`, `--access-team <domain>`, `--access-aud <aud>`, `--access-email <email>` (repeatable), `--activity-log <file>`, `-h/--help`, `-v/--version`. (No `--github` flag; the editor checks GitHub automatically when PR metadata is present.)

A starter config is committed in [`bragi.config.example.json`](../bragi.config.example.json). Keep your personal copy outside the repository or at `bragi.config.json` (excluded by `.gitignore`).

---

## CLI Commands

Run `bragi <command> --help` for per-command options.

### Agent & workspace commands

- `bragi learn [<file.md> | --file <path> | --from-git <range> | --before <old.md> --after <new.md>]` — extract scoped style rules from git diffs or file pairs (`--medium`, `--scope`, `--dry-run`, `--propose-only`, `--config`, `--json`; never auto-loads repo-local `bragi.config.json`; interactive TTY `[a]dd / [s]kip / [p]ropose / [q]uit`, never silently writes to the ledger)
- `bragi submit <file|->` — submit a draft and optional review report; prints the editor URL
- `bragi connect` — register Bragi MCP server and workflow skill with detected clients
- `bragi doctor` — diagnose config, folders, ledger, MCP server, clients, and editor HTTP
- `bragi docs <list|read>` — list or read workspace documents
- `bragi patch <propose|list|apply>` — manage text patch proposals
- `bragi decision <list|propose>` — inspect or propose ledger decisions
- `bragi review record` — record a structured review result
- `bragi webhook <test|replay>` — test or replay webhook outbox events
- `bragi index <check|rebuild>` — inspect or rebuild the workspace SQLite index
- `bragi mcp token <show|rotate>` — manage the local HTTP MCP bearer token
- `bragi import apple-notes` — import Apple Notes into a workspace folder
- `bragi copy <list|read|snapshot|changes|writeback>` — manage UI copy catalogs

### Read-only ledger & report commands

- `bragi context <draft> [--register <id>]` — print decisions and examples for a registered draft
- `bragi context --medium <name> [--register <id>]` — get global and medium rules before creating a draft
- `bragi list` — list drafts and stages (hides archived documents by default; pass `--archived` to include them, `--json` for JSON, `--github` to check PR state)
- `bragi candidates <draft>` — extract candidate decisions from review reports
- `bragi recurrence [draft]` — count recurring findings per active decision
- `bragi edit-volume <dir>` — report edit volume for finished drafts (`--json` supported)

---

## Drafts Folder Layout, Stages & List Rules

One folder directly under the drafts root is one article. The slug is the folder name.

```
drafts/
  my-post-20261101/
    copy-review-report-1.md        # optional review report; `status:` (e.g. needs_input) drives stage
    article.yaml                   # optional: repo, branch, pr, medium
    status.override.json           # optional: manual stage/due/pr/archived override
    editor-run/
      editor-targets.json          # manuscripts the editor may open
      05_final/<file>.md
      05_final/editor/<id>/finished.json   # written by the editor when you finish
  drafts.index.yaml                # optional: articles without a folder (see drafts.index.example.yaml)
```

![Document lifecycle: Drafts move to Done when you finish editing or a recorded PR merges, and either stage can be Archived or restored without changing its stage.](diagrams/stages.svg)

Documents have a 2-stage lifecycle — **Drafts** (`draft`) and **Done** (`done`) — plus an independent **Archive** flag (`archived`). Underlying `stage` keys are still derived from files for compatibility (`status.override.json` and `stageLabels`) and map onto the two stages:

| Stage key | Default name | Lifecycle | Rule |
| --- | --- | --- | --- |
| `writing` | 下書き (Draft) | `draft` | Default when none of the below applies |
| `awaiting-decision` | 回答が必要 (Needs your answer) | `draft` | Latest review report says `status: needs_input` |
| `awaiting-confirm` | 確認が必要 (Needs your review) | `draft` | An editor target lacks `finished.json`, whether or not a PR is open; an open PR with no editor run counts the same |
| `confirmed` | 完了 (Done) | `done` | Every target is finished with no repo/PR link |
| `awaiting-pr` | 完了 (Done) | `done` | Only set via `status.override.json` |
| `pr-unknown` | 完了 (Done) | `done` | Every target is finished and no PR is found |
| `gate-ci` | 完了・PR オープン (Done · PR open) | `done` | Finished, recorded PR open, and CI or review gate is pending/failing |
| `merge-ready` | 完了・マージ可 (Done · ready to merge) | `done` | Finished, recorded PR open, CI green, and review gate is `MERGE_OK` or `NEEDS_<WORD>` for current head |
| `published` | 完了 (Done) | `done` | A recorded PR is merged and none is open (legacy `status.override.json` `stage: "published"` also maps to Done) |

A PR whose state `gh` could not read is treated as open. The gate verdict is read from a PR comment (format under [Workflow Conventions](#workflow-conventions-optional)); any `NEEDS_<WORD>` is reported as `NEEDS_AUTHOR`. Rules live in `packages/core/src/stage.ts` and are pinned by `packages/core/test/scan.test.ts`.

Rename a stage in your config file:

```json
{ "stageLabels": { "writing": "Drafting", "awaiting-decision": "{author} to decide" } }
```

### List behavior details

- **PRs.**
  - *Lookup*: The editor queries PRs via `gh` when the list loads if `--pr-repo` is set, `article.yaml` (or `drafts.index.yaml`) specifies `repo` or `pr`, `status.override.json` specifies `pr`, or a report-like `.md` file (name containing `report`, `報告`, `ledger`, or `台帳`) contains a PR URL. `bragi` and `bragi-mcp` query GitHub only with `--github`. All PRs are fetched in one `gh api graphql` call and cached for 60 seconds.
  - *Matching*: `article.yaml` (`repo`, `branch`, `pr`) wins. Without it, PRs are guessed from report text or from a head branch containing the folder name without its date, and marked 推測 (guess). `--pr-repo owner/name` adds a repository to the branch search.
  - *Without `gh`*: If `gh` fails, the list still renders with PRs as 状態不明 (state unknown).
  - *`bragi list` output*: Without `--github`, PR-dependent rows print `GitHub未照合` in the stage column and `-` in the waits-on column. With `--github` when `gh` fails, those rows print `照合失敗` and log the reason to stderr.
- **Medium (媒体).** First non-empty source wins: `drafts.index.yaml` entry, `editor-targets.json` `medium`, `medium:` in `article.yaml`, or `媒体:` in a review report. When none sets one, `bragi context <slug>` prints `媒体: （不明）` with no medium decisions and writes a hint to stderr.
- **Open decisions (未決).** Questions in a `needs_input` report holding the article at `awaiting-decision`, plus `〔<author>の…〕` and `〔要確認…〕` placeholders remaining in the manuscript. Structural markers like `〔図1：キャプション〕` are excluded.
- **Due date (期限).** `status.override.json`, then `drafts.index.yaml`, then the active task note (from `BRAGI_TASKNOTES`) most frequently cited by the article, then a `due:` line in a brief. Finished task notes are ignored.
- **`status.override.json`.** `{ "stage": "...", "waiting_on": "...", "due": "YYYY-MM-DD", "pr": "https://...", "archived": true }` (all keys optional; `waiting_on` is `agent`, `author`, `ci`, or `none`).
- **Archive (`archived`).** Every row has an **Archive** action, and **Done** (`#/done`) offers **Archive all**. Archiving sets `"archived": true` in `status.override.json` (or `drafts.index.yaml`) without moving or deleting files. Optional **Keeping documents tidy** (`hygiene`) settings in `#/settings` can auto-archive Done documents after 7/14/30 days (off by default) and flag inactive drafts after 14 days (configurable). Restoring from **Archive** (`#/archived`) clears the flag (or sets `archived: false` when auto-archive is enabled).
- **Articles without a folder.** Add entries to `drafts.index.yaml` at the drafts root (marked 手で登録).

The list endpoint `/api/dashboard` is read-only (`GET`).

---

## Workflow Conventions (Optional)

Bragi recognizes several optional file formats by fixed rules; none is required.

- **Review reports.** A `.md` file directly in the article folder (or referenced in `drafts.index.yaml`) whose name contains `copy-review` and `report` (or `報告`), case-insensitively, excluding `brief` and `反映記録`. (`bragi candidates` and `bragi recurrence` also skip names containing `ledger` or `台帳`.) A `status:` line gives the status; `needs_input` moves the article to `awaiting-decision` (newest by mtime wins). Questions begin with `Q01`, `Q02`…. `媒体: <name>` supplies the medium if unset elsewhere.
- **Findings table.** `bragi recurrence` counts rows in a Markdown table whose header has `ID` (or `#`), `旧` (or `原文`), and `区分` columns, where ID matches `E01`-style codes and `区分` starts with `auto` or contains `decision`, `needs_input`, or `判断`.
- **Review-gate comment.** A PR comment carrying `pr_gate <VERDICT>` or `自動レビューゲート: <VERDICT>` where `<VERDICT>` is `MERGE_OK`, `NEEDS_<WORD>`, `MANUAL_CHECK`, or `BLOCKED`. If the comment names `head <sha>` (7–40 hex chars), it matches only when sharing a prefix with the PR's current head; stale comments count as missing.
- **Editor runs.** Discovered via `editor-targets.json` in the article folder or up to two levels below (skipping `node_modules`, `05_final`, `out`, `evidence`):

  ```json
  {
    "targets": [
      { "id": "main", "title": "My post", "medium": "explainer", "version": "draft 1", "source": "05_final/my-post.md" }
    ]
  }
  ```

  `id` is unique lowercase letters/digits/hyphens (max 64); `source` is a relative path inside the `editor-targets.json` directory (no `..`). The editor writes `05_final/editor/<id>/nat-final.md`, `nat-notes.json`, and `finished.json`.
- **Placeholders.** `〔label〕` counts as an open decision when `label` starts with `BRAGI_AUTHOR` or contains `要確認`, `要入力`, `未記入`, `TBD`, or `TODO`.

---

## Style Rules Ledger, Candidates, Distillation, Recurrence & Edit Volume

### Ledger file format

One rule per file, `D-<date>-<slug>.md`, in the ledger folder:

```markdown
---
id: D-2026-11-16-no-unsourced-feelings
scope: medium            # draft | medium | global
medium: explainer        # required for scope=medium, forbidden otherwise
draft: null              # article slug for scope=draft
kind: fact-policy        # fact | phrasing | structure | fact-policy | tag-policy
status: active           # active | retired (retired rules also have retired_at)
decided_by: Sam
decided_at: 2026-11-16
source: drafts/my-post-20261101/copy-review-report-1.md#Q01
check:
  type: none             # or: { type: regex, pattern: "...", message: "..." }
---

State only the feelings the source table gives. Leave out "surprised" and "cast a shadow" unless a source says so.
```

Unknown frontmatter keys raise an error, except common note-taking metadata (`tags`, `created`, `updated`, `agent_generated`, `aliases`, `owner`, `sources`, `project`), which is ignored. Unreadable files are reported without stopping other files. Adding a rule never overwrites an existing file; turning a rule off sets `status: retired` and adds `retired_at`. The filename must equal `<id>.md` (`D-YYYY-MM-DD-<slug>`).

### Suggested rules (candidates)

A candidate is not an active rule until you add it. Three sources produce candidates:

1. **From a review report.** `bragi candidates <slug>` and MCP `get_candidates` list `Q01`/`Q02`… questions as `in-ledger`, `answered`, or `open` (read-only).
2. **From an agent.** MCP `propose_decision` writes `P-<date>-<slug>.md` in the proposals folder (`status: pending | adopted | rejected`), validated against the ledger schema. Identical wording in the same scope returns the existing proposal. Review them at `#/proposals` (`GET /api/proposals`, `POST /api/proposals/adopt|reject`). Adopting may change scope (`{"id", "scope", "medium"?, "draft"?}`).
3. **From your own edits.** When an agent (`BRAGI_AGENT` or `BRAGI_DISTILL`) and ledger are configured, finishing a draft pairs changed passages against the original and makes one isolated call (for Claude Code CLI: no settings, MCP servers, skills, or tools) to suggest up to three reusable rules tied to the edits, plus any active rules or pending proposals your edits show were missed. Each suggestion is written with `proposed_by: Bragi` and cached in `05_final/editor/<target>/judgments.json` (`GET` and retry `POST /r/<run>/api/drafts/<target>/judgments`). Finishing never blocks on distillation, and an unedited finish makes no call.

### Recurrence

`bragi recurrence [slug]` counts how many articles have review-report findings matching each active rule (tried in order: rule ID cited, `check` regex, quoted `「」` phrase from rule body, or six built-in Japanese topic patterns in `packages/core/src/recurrence.ts`). No LLM is called. A rule's own origin article is excluded.

### Edit volume

`bragi edit-volume <dir>` compares the source file named in `editor-targets.json` with `nat-final.md` for every finished target under `<dir>`, reporting sentence and character counts, changed sentences, and characters added/removed (`--json` supported). Unfinished targets show as 未確定; missing or externally modified sources report the reason without numbers.

---

## MCP Server & Tools Reference

`bragi-mcp` (or `node apps/mcp/src/server.ts` from source) runs over **stdio** by default, or over local **Streamable HTTP** with `--http` (`--port 4328`, bearer token at `--token-path` / `BRAGI_MCP_TOKEN_PATH`, `--rotate-token`).

### Core editorial tools

Read-only (`readOnlyHint`):

| Tool | Returns |
| --- | --- |
| `list_drafts` | Every article: slug, title, medium, stage, lifecycle, archived, archivedBy, waiting-on, open decisions, due date, PRs, `prUnchecked` |
| `get_draft` | Full scanner record for one article, including why it is at its stage |
| `get_context` | Active style rules and examples that apply to an article, as Markdown to paste into a brief. `slug` is optional: before a draft exists, omit it or pass a planned slug, and add `medium` to include that medium's rules. Pass `register` to keep unrestricted and matching entries and put matching examples first |
| `get_candidates` | Questions from one article's review reports as candidate decisions |
| `get_recurrence` | How many articles each active decision recurs in |

Writes (neither writes the ledger or adopts/finishes a draft):

| Tool | Effect |
| --- | --- |
| `propose_decision` | Creates one file in the proposals folder. Never touches the ledger and never reaches `get_context` until a person adopts it |
| `submit_draft` | Submits an inline Markdown draft (and optional copy-review report) into Bragi and returns a clickable editor URL. Refuses by default when uncommitted human edits exist |

Decisions and examples can specify one `register` or a YAML list of IDs. The IDs are `r1-reflection`, `r2-builder`, `r3-discovery`, `r4-practitioner`, `r5-essay`, and `r6-official`. An omitted, null, or empty field leaves the scope unrestricted. Without a register filter, context includes all applicable entries and labels their restrictions. For example, `bragi context --medium x --register r1-reflection` excludes rules specific to other registers.

In the JSON file selected by `BRAGI_CONFIG`, `mediumAliases` maps each canonical channel ID to its list of alternative names.

```json
{
  "mediumAliases": {
    "x-personal": ["x", "X（@sample_writer）"],
    "x-team": ["Team Journal", "X（@sample_team）"]
  }
}
```

With this setting, `x` matches `SNS（X @sample_writer）` and `x-personal`. The original labels stay in the ledger. Without a mapping, bare platform names and individual accounts stay separate. Empty names or a name shared by different channels disable the mapping and produce a settings warning.

An unknown draft slug comes back as an error that lists the known ones. The exception is `get_context`, which returns the global rules (plus the `medium` rules, if you pass one). `stdout` carries only the protocol.

### Workspace store & UI copy tools

When a workspace SQLite store is configured (`--store-dir` / `BRAGI_STORE_DIR` or auto-detected from the writing folder), `bragi-mcp` also exposes:

- **Workspace documents & patches**: `list_docs`, `read_doc_ast`, `propose_patch`, `propose_decision_v2`, `get_user_edits_since`, `record_review_result`
- **UI copy catalogs**: `list_copy_catalogs`, `read_copy_catalog`, `submit_copy_snapshot`, `get_copy_changes`, `report_copy_writeback`

---

## Editor Server, Desktop App & Cloudflare Access

### Editor server

`bragi-editor` (or `npm start` from source) serves the workspace list at `/` and each manuscript at `/r/<key>/`. It binds strictly to `127.0.0.1` (default port `4317`, `BRAGI_PORT`, or `--port`). Original files stay untouched while editing: working edits and notes live under `05_final/editor/<id>/`, and finishing is an explicit action (autosave never marks a draft finished). Keys are opaque and never paths. `npm start -- --run <dir>` opens a single run directly at `/`.

### Desktop app & plain Markdown folder layout

`node apps/editor/server.mjs --desktop` reads settings from `BRAGI_CONFIG`. When no `vault` is configured, `/` shows the 3-step setup flow:

1. **Location**: choose **Folder / Local Git repo**, **Obsidian Vault**, or **Try a sample first**.
2. **Folders**: pick the folders to list (and optional frontmatter filter for Obsidian).
3. **Agent**: choose Codex CLI, Claude Code CLI, an Anthropic API key (stored in macOS Keychain / Electron `safeStorage`), or **Start without an agent**.

It writes `{"layout": "plain", "vault": <folder>, ...}` and switches straight to the drafts list without restarting; an empty folder receives sample articles.

In the plain layout, every `.md` file up to three levels deep (max 500; dot folders and `node_modules` skipped) appears as a document. Bragi stores its state in `<folder>/.bragi/` (`runs/`, `ledger/`, `proposals/`, `backups/`). Your original file is updated only when you click **Finish editing**, after saving a backup in `backups/`; if the file was modified externally since the run began, Bragi refuses to overwrite it and picks up the change as a new version. Clicking **Resume editing** starts a fresh version from your file.

#### Activation log

With `--desktop`, Bragi logs milestone timestamps locally to `activation.jsonl` next to `bragi.config.json` (in the app's `userData` folder). Nothing is sent over the network. Entries contain only a random install ID, sequence number, timestamp, event name, and fixed counts/enums (`apps/editor/activity.mjs`) — never file paths, folder names, titles, prose, agent output, or API keys.

Summarize exported logs locally:

```sh
node apps/editor/scripts/activation-median.mjs tester1.jsonl tester2.jsonl   # add --json for JSON
```

A server started without `--desktop` writes no log unless `--activity-log <file>` is passed.

### Using Codex inside Bragi

Run `codex login`, then choose Codex in **Built-in AI agent**. For a settings file, use `"agent": "codex"` or `"provider": { "id": "codex-cli", "model": "gpt-6.3-astra" }`. The environment overrides the file. Leave the model blank to follow the top-level Codex model. The editor sends text on stdin to an ephemeral, read-only `codex exec` session in a temporary folder. It ignores other user configuration, including MCP servers. Bragi disables command execution, web search, project instructions, hooks, plugins, and subagents. A Codex version that rejects these options cannot run the request. Codex handles sign-in.

### Connecting AI agents in Settings (`#/settings`)

In the desktop app, open **Settings** (`#/settings`; legacy `#/connect` redirects to `#/settings`) for 1-click MCP + skill setup with **Claude Code**, **Claude Desktop**, **Cursor**, **Codex**, and **Antigravity**, plus copy-paste JSON snippets for **Windsurf**, **Zed**, and **Gemini CLI**. For JSON-configured clients, Bragi adds or updates only `mcpServers.bragi`:

| Client | Config file |
| --- | --- |
| Codex | `~/.codex/config.toml` or `$CODEX_HOME/config.toml` (TOML table `mcp_servers.bragi`) |
| Antigravity | `~/.gemini/antigravity/mcp_config.json` (older CLI installations use `~/.gemini/config/`) |
| Claude Code | `~/.claude.json`, or `$CLAUDE_CONFIG_DIR/.claude.json` |
| Claude Desktop (macOS) | `~/Library/Application Support/Claude/claude_desktop_config.json` |
| Claude Desktop (Windows) | `%APPDATA%\Claude\claude_desktop_config.json` |
| Claude Desktop (Linux) | `$XDG_CONFIG_HOME/Claude/claude_desktop_config.json`, or under `~/.config` |

The registered command launches the bundled MCP server using the app binary with `ELECTRON_RUN_AS_NODE=1` (or `node apps/mcp/src/server.ts` from a source checkout). Its environment passes `BRAGI_CONFIG` only — never an API key. Bragi refuses to register while running from a mounted `.dmg` or macOS App Translocation copy.

### Self-hosting behind Cloudflare Access

Pass `--public-host <name>` together with `--access-team <team>.cloudflareaccess.com`, `--access-aud <application AUD>`, and one or more `--access-email <owner>` flags (for example behind a Cloudflare Tunnel to `127.0.0.1`). Every request to that host requires a valid, unexpired RS256 `Cf-Access-Jwt-Assertion` (keys fetched from `/cdn-cgi/access/certs`) matching the AUD and an allowed email; service tokens are rejected. Writes also require `Origin: https://<name>`. Requests to `127.0.0.1` continue working.

### Webhooks

Bragi supports a generic non-blocking `onFinish` webhook (`BRAGI_ON_FINISH_WEBHOOK_URL` or `webhooks.onFinish` in `bragi.config.json`) in addition to the workspace SQLite outbox. See [docs/webhooks.md](webhooks.md).

---

## Development, Architecture & Signed macOS Distribution

```sh
npm ci --ignore-scripts
npm run build       # builds apps/editor frontend and root dist/ CLI/MCP/server bundle
npm test            # packages/store, packages/core, apps/editor, apps/mcp, apps/desktop, root test/
npm run typecheck
npm run benchmark   # $0 deterministic compliance & context-size regression suite
npm run test:e2e    # Playwright E2E suite (requires Playwright browsers)
```

Run tests with `BRAGI_*` environment variables unset; suites that need settings configure their own isolated temp environments.

`docs/diagrams/*.mmd` are the Mermaid sources for `docs/diagrams/*.svg`. `node docs/make-screenshots.mjs` regenerates `docs/images/{list,editor,completion,proposals,ledger}.png` from a fictional temp vault (requires `npm run build` and Playwright Chromium).

### Repository layout

| Path | Role |
| --- | --- |
| `packages/core` | Scanner, style rules ledger, proposals, report parser, settings, and `bragi` CLI |
| `packages/store` | SQLite workspace index, AST/patch store, copy catalogs, and webhook outbox (`@wle/store`) |
| `apps/mcp` | Stdio and local Streamable HTTP MCP server (`bragi-mcp`) |
| `apps/editor` | Local HTTP server and React editor frontend (`bragi-editor`) |
| `apps/desktop` | macOS Electron desktop app shell (not part of root npm workspaces) |
| `benchmarks` | `$0` deterministic regression benchmark suite and Eval v2 methodology |

Internal packages use the `@wle/*` scope after the project's original name ("writing local editor"); the public npm package is `bragi-cms`.

### Building and signing the macOS desktop app

`apps/desktop` wraps `apps/editor` in an Electron shell for **macOS 14+ (Apple Silicon)**. The embedded server runs in an Electron `utilityProcess` on `127.0.0.1:43170` (or a free port if occupied), authenticated with a per-launch `BRAGI_DESKTOP_TOKEN` cookie.

Bragi remembers up to five recent workspaces (`recentWorkspaces` in `bragi.config.json`) for 1-click switching in the sidebar and Settings. Existing workspaces configured with the legacy `github` scope continue to commit finished edits locally to the checked-out branch and offer an explicit, confirmed **Send to GitHub** push dialog (never force-pushing).

```sh
npm run build                  # at repo root
cd apps/desktop && npm ci      # Electron & electron-builder live here only
npm start                      # bundle server + MCP server and launch unpackaged
npm run smoke:mcp              # verify bundled MCP server get_context in a temp home
npm run dist                   # ad-hoc signed arm64 DMG in apps/desktop/dist
```

#### Signed & notarized DMG (Developer ID)

Requires a **Developer ID Application** certificate (Keychain or `CSC_LINK` / `CSC_KEY_PASSWORD`) and Apple notarization credentials (`BRAGI_NOTARY_PROFILE` stored via `xcrun notarytool store-credentials`, or `APPLE_API_KEY_PATH` / `APPLE_API_KEY_ID` / `APPLE_API_ISSUER`).

All workspace manifests share one SemVer version (`node scripts/check-release-version.mjs --manifests-only`), and `dist:signed` always derives the DMG filename from `apps/desktop/package.json` (`Bragi-<version>-arm64.dmg`). During pre-1.0 development, `check-release-version.mjs` allows only monotonically increasing SemVer tags (excluding the target tag itself) because only the latest release line is supported; backports to older lines and re-issuing past tags are intentionally rejected. Publish the npm tarball (`.tgz`) and the signed, notarized `.dmg` together under the same matching `v<version>` tag:

```sh
VERSION="$(node -p "require('./package.json').version")"
node scripts/check-release-version.mjs --tag "v${VERSION}"
cd apps/desktop
npm run dist:signed
export BRAGI_NOTARY_PROFILE=<profile>
npm run notarize -- "dist/Bragi-${VERSION}-arm64.dmg"
npm run verify:signed -- "dist/Bragi-${VERSION}-arm64.dmg"
```

`build/entitlements.mac.plist` requests only `com.apple.security.cs.allow-jit`, required by V8 under the hardened runtime for both the Electron window and `ELECTRON_RUN_AS_NODE=1` MCP execution.
