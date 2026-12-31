#!/usr/bin/env node
// MCP server over stdio, or over local Streamable HTTP with --http. Read-only tools: list_drafts, get_draft, get_context, get_candidates, get_recurrence.
// One write tool: propose_decision, which creates a file in the proposals folder (next to the ledger, never in it). Nothing here
// writes the ledger, and there is no tool to adopt or reject a proposal: that is for a person, in the editor's UI.
// With Bragi's workspace store (--store-dir or BRAGI_STORE_DIR, or a store the app already made for this writing folder)
// the agent tools of tools.ts are added next to these six. Both transports get their servers from createBragiMcpServer.
// stdout belongs to the protocol; anything else goes to stderr.
//   node apps/mcp/src/server.ts [--drafts-root dir] [--ledger dir] [--proposals dir] [--tasknotes dir] [--drafts-index file] [--github]
//                               [--store-dir dir] [--workspace-root dir]
//                               [--http [--port 4328] [--token-path file] [--rotate-token]]   (BRAGI_MCP_PORT, BRAGI_MCP_TOKEN_PATH)
import { realpathSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { registerField, registerSchema, AUDIENCE_EVIDENCE_STATUSES, createGhGraphql, getCandidates, getContext, getDraft, getRecurrence, listDrafts, proposeDecisionFor, KINDS, LAYERS, SCOPES, summarizeError, loadSettings, readPackageVersion, type ServiceOptions } from '@wle/core';
import { createMcpHttpServer, DEFAULT_MCP_PORT } from './http.ts';
import { createStoreAccess, unopenedFromIndex } from './store-access.ts';
import { defaultTokenPath, ensureMcpToken, readMcpToken, rotateMcpToken } from './token.ts';
import { registerSubmitTool } from './submit-tool.ts';
import { registerTools, type ToolDeps } from './tools.ts';

/** The six tools every Bragi MCP server has had since the first release. */
export function registerLegacyTools(server: McpServer, options: ServiceOptions): void {
  const text = (value: string) => ({ content: [{ type: 'text' as const, text: value }] });
  // A settings file can outlive its writing folder (moved, deleted, unmounted). The agent then hears that, not a file system code.
  async function explain(e: unknown): Promise<string> {
    if (options.draftsRoot) return (e as Error).message;
    let vault: string | null;
    try { vault = loadSettings().vault; } catch { return (e as Error).message; }
    if (!vault) return (e as Error).message;
    const gone = await stat(vault).then(info => !info.isDirectory(), () => true);
    return gone ? `Bragi's writing folder "${path.basename(vault)}" was not found. Open the Bragi app and choose the folder again.` : (e as Error).message;
  }
  const failure = async (e: unknown) => ({ isError: true, content: [{ type: 'text' as const, text: await explain(e) }] });
  const readOnly = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };

  server.registerTool('list_drafts', {
    description: 'List every article under the drafts folder: slug, title, medium, stage, lifecycle (draft/done), who is waiting, open decisions, due date, lastActivityAt, prUnchecked, PRs, and archived/archivedBy (author/auto). archived: true means it is archived; treat it as not needing work. Read-only.',
    inputSchema: {}, annotations: readOnly,
  }, async () => { try { return text(JSON.stringify(await listDrafts(options), null, 2)); } catch (e) { return failure(e); } });

  server.registerTool('get_draft', {
    description: 'Everything the scanner knows about one article (stage and why, warnings, PRs with CI and gate, editor runs). Read-only.',
    inputSchema: { slug: z.string().describe('article slug, e.g. my-article-20261113') }, annotations: readOnly,
  }, async ({ slug }) => { try { return text(JSON.stringify(await getDraft(options, slug), null, 2)); } catch (e) { return failure(e); } });

  server.registerTool('get_context', {
    description: 'The active decisions that apply to an article (global + its medium + this article), organized into Voice, Style, and Audience layers (with explicit observed vs inferred provenance for Audience rules) as Markdown to paste into a brief, followed by the writer\'s golden examples (concrete Before → After edits they kept) when any apply. Omit `slug` (or pass a planned slug before `submit_draft`) to fetch global and optional `medium` rules before creating a draft. Retired decisions and examples are never included. Read-only.',
    inputSchema: {
      slug: z.string().optional().describe('article slug, e.g. my-article-20261113; optional before submit_draft'),
      register: registerSchema.optional().describe('Include unrestricted and matching rules and examples. Matching examples come first.'),
      medium: z.string().optional().describe('optional medium / channel name (e.g. Zenn, blog, newsletter) used when slug is omitted or not yet submitted'),
    }, annotations: readOnly,
  }, async ({ slug, medium, register }) => { try { return text(await getContext(options, slug, { medium, register, allowUnknownDraft: true })); } catch (e) { return failure(e); } });

  server.registerTool('get_candidates', {
    description: 'The questions (Q01…) in one article\'s copy-review reports as candidate decisions: each is in-ledger (a decision already cites it), answered (the report carries an answer) or open, with its basis, options, recommendation and what a ledger entry would start from. Nothing is written to the ledger. Read-only.',
    inputSchema: { slug: z.string().describe('article slug, e.g. my-article-20261113') }, annotations: readOnly,
  }, async ({ slug }) => { try { return text((await getCandidates(options, slug)).text); } catch (e) { return failure(e); } });

  server.registerTool('get_recurrence', {
    description: 'How many articles each active ledger decision recurs in: findings (auto/decision rows) of the copy-review reports that fall under a decision by fixed rules (decision id, check regex, quoted phrase, topic tag), not counting the article the decision came from. With a slug: only the decisions that article\'s findings fall under. Read-only.',
    inputSchema: { slug: z.string().optional().describe('article slug; omit to count across every report') }, annotations: readOnly,
  }, async ({ slug }) => { try { return text((await getRecurrence(options, slug)).text); } catch (e) { return failure(e); } });

  server.registerTool('propose_decision', {
    description: 'Propose a decision for the ledger. This only writes a candidate file in the proposals folder; it is NOT a decision and never reaches get_context until the person adopts it in the editor UI. scope defaults to draft (that article only); use medium or global only when the rule really holds beyond it. The same wording for the same scope/target/kind returns the existing proposal instead of a new one. The text is checked against the ledger schema and refused if it does not fit.',
    inputSchema: {
      slug: z.string().describe('lower-case words and hyphens, e.g. my-article-q02-no-feelings; names the file'),
      proposed_by: z.string().min(1).describe('your agent name'),
      body: z.string().min(1).describe('the decision, in the words that should go in a brief'),
      kind: z.enum(KINDS),
      layer: z.enum(LAYERS).optional().describe('optional 3-layer classification: voice, style, or audience'),
      evidence_status: z.enum(AUDIENCE_EVIDENCE_STATUSES).optional().describe('required for layer=audience: observed (verified reader evidence) or inferred (hypothesis)'),
      evidence_source: z.string().min(1).optional().describe('concrete reader observation source (required when layer=audience and evidence_status=observed)'),
      evidence_date: z.string().optional().describe('observation date YYYY-MM-DD (required when layer=audience and evidence_status=observed)'),
      source: z.string().min(1).describe('where it came from, e.g. drafts/<slug>/copy-review-report-x.md#Q02'),
      scope: z.enum(SCOPES).default('draft'),
      draft: z.string().optional().describe('article slug; required for scope=draft'),
      register: registerField,
      medium: z.string().optional().describe('medium name; required for scope=medium'),
      check: z.object({ type: z.enum(['none', 'regex']), pattern: z.string().optional(), message: z.string().optional() }).optional().describe('machine check, only when a regex can really test it'),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, async ({ check, ...input }) => {
    try {
      const checkInput = check === undefined ? undefined : check.type === 'regex' ? { type: 'regex' as const, pattern: check.pattern ?? '', message: check.message } : { type: 'none' as const };
      const { created, proposal } = await proposeDecisionFor(options, { ...input, check: checkInput });
      const m = proposal.meta;
      return text(`${created ? 'ルール案を作りました' : '同じ内容のルール案が既にあります（新しいファイルは作っていません）'}：${m.id}（${m.status}、${m.scope}${m.draft ? ` ${m.draft}` : ''}${m.medium ? ` ${m.medium}` : ''}、提案 ${m.proposed_by} ${m.proposed_at}）\nスタイルルールには入っていません。追加できるのは${loadSettings().author}だけ（エディターの「ルールの提案」画面）。\n`);
    } catch (e) { return failure(Array.isArray((e as { issues?: unknown }).issues) ? new Error(`refused, nothing written: ${summarizeError(e)}`) : e); }
  });
}

export const MCP_SERVER_VERSION = readPackageVersion(import.meta.url);

/** One server with every tool: the six above, and the agent tools when there is a store. */
export function createBragiMcpServer(deps: ToolDeps): McpServer {
  const server = new McpServer({ name: 'writing-local-editor', version: MCP_SERVER_VERSION });
  registerLegacyTools(server, deps.options);
  registerSubmitTool(server, deps.options);
  registerTools(server, deps);
  return server;
}

async function main() {
  const { values } = parseArgs({
    options: {
      'drafts-root': { type: 'string' }, ledger: { type: 'string' }, proposals: { type: 'string' }, tasknotes: { type: 'string' }, 'drafts-index': { type: 'string' }, 'pr-repo': { type: 'string', multiple: true },
      github: { type: 'boolean', default: false }, 'store-dir': { type: 'string' }, 'workspace-root': { type: 'string' },
      http: { type: 'boolean', default: false }, port: { type: 'string' }, 'token-path': { type: 'string' }, 'rotate-token': { type: 'boolean', default: false },
    },
  });
  const options: ServiceOptions = {
    draftsRoot: values['drafts-root'], ledgerDir: values.ledger, proposalsDir: values.proposals, taskNotesDir: values.tasknotes, draftsIndex: values['drafts-index'],
    prRepos: values['pr-repo'], github: values.github ? createGhGraphql() : null,
  };
  const store = createStoreAccess({ env: process.env, storeDir: values['store-dir'], workspaceRoot: values['workspace-root'], draftsRoot: values['drafts-root'] });
  // A plain folder set in the settings (not an explicit --drafts-root) also lists the files nobody has opened, from the index.
  if (!values['drafts-root']) options.unopened = unopenedFromIndex(store, process.env);
  if (!values.http) {
    await createBragiMcpServer({ options, store }).connect(new StdioServerTransport());
    return;
  }
  const portText = values.port ?? process.env.BRAGI_MCP_PORT ?? String(DEFAULT_MCP_PORT);
  const port = Number(portText);
  if (!/^\d{1,5}$/.test(portText) || port > 65535) throw new Error(`--port must be 0–65535, not ${JSON.stringify(portText)}`);
  const tokenPath = values['token-path'] ? path.resolve(values['token-path']) : defaultTokenPath();
  await (values['rotate-token'] ? rotateMcpToken(tokenPath) : ensureMcpToken(tokenPath));
  const http = await createMcpHttpServer({ createServer: () => createBragiMcpServer({ options, store }), getToken: () => readMcpToken(tokenPath), port });
  process.stderr.write(`Bragi MCP listening at ${http.url}; send Authorization: Bearer <the token in ${tokenPath}>\n`);
  const stop = () => { void http.close().finally(() => { store.close(); process.exit(0); }); };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
}

/** True when this file was started (node server.ts, or the bundled mcp.mjs), false when another module imports it. */
function isEntryPoint(): boolean {
  if (!process.argv[1]) return false;
  try { return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)); } catch { return false; }
}

if (isEntryPoint()) await main();
