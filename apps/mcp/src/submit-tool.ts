// Unconditionally registered MCP tool for submitting Markdown drafts into Bragi without requiring a sidecar SQLite store.
// Accepts inline Markdown only (never host file paths) and delegates all staging, locking, and uncommitted-edit protection
// to `@wle/core` `submitDraft`. Never touches ledger/ or finished.json.
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { ConfigError, MAX_REVIEW_REPORT_BYTES, MAX_SUBMIT_CONTENT_BYTES, submitDraft, type ServiceOptions } from '@wle/core';
import { BragiToolError, toBragiToolError } from '@wle/store';

const str = z.string();
const bool = z.boolean();
const SLUG = str.regex(/^[a-z0-9][a-z0-9-]{0,80}$/);
const TARGET_ID = str.regex(/^[a-z0-9-]{1,64}$/);
const AGENT = str.min(1).max(80).regex(/^[A-Za-z0-9._:@/-]+$/);
const IDEMPOTENCY_KEY = str.min(8).max(128);
const HASH = str.regex(/^[0-9a-f]{64}$/);

const SUBMIT_DRAFT_OUTPUT = {
  created: bool,
  slug: str,
  title: str,
  medium: str,
  target_id: str,
  version: str,
  run_name: str,
  run_key: str,
  rel_path: str,
  editor_path: str,
  editor_url: str,
  source_sha256: HASH,
  review_report_file: str.nullable(),
  article_yaml_updated: bool,
  superseded_uncommitted_run: z.object({
    run_key: str,
    rel_path: str,
    edited_targets: z.array(str),
  }).strict().optional(),
  warnings: z.array(str),
};

function refusal(e: unknown) {
  let error: BragiToolError;
  if (e instanceof RangeError) error = new BragiToolError('SCHEMA_INVALID', e.message);
  else if (e instanceof ConfigError) error = new BragiToolError('WORKSPACE_MISSING', e.message, { cause: e });
  else error = toBragiToolError(e);
  return { isError: true, content: [{ type: 'text' as const, text: JSON.stringify(error.toJSON()) }] };
}

export function registerSubmitTool(server: McpServer, options: ServiceOptions): void {
  server.registerTool('submit_draft', {
    description: 'Submit an inline Markdown draft (and optional copy-review report) into Bragi and return a clickable editor URL. Refuses by default when the active run holds uncommitted human edits (UNCOMMITTED_EDITS_EXIST) so nothing is overwritten. Never writes the ledger or finishes a draft.',
    inputSchema: {
      slug: SLUG.describe('article slug, e.g. my-post-20261212'),
      content: str
        .min(1)
        .max(MAX_SUBMIT_CONTENT_BYTES)
        .refine((s) => Buffer.byteLength(s, 'utf8') <= MAX_SUBMIT_CONTENT_BYTES, `content exceeds ${MAX_SUBMIT_CONTENT_BYTES} UTF-8 bytes`)
        .describe('inline UTF-8 Markdown content (max 2 MiB; file paths are not accepted)'),
      title: str.min(1).max(200).optional().describe('article title; inferred from frontmatter/H1/slug when omitted'),
      medium: str.trim().min(1).max(80).optional().describe('channel / medium name, e.g. newsletter, blog, zenn, x'),
      channel: str.trim().min(1).max(80).optional().describe('alias of medium'),
      target_id: TARGET_ID.default('main').describe('editor target id (default: main)'),
      version: str.min(1).max(64).refine((v) => !/[\r\n]/.test(v), 'single line only').optional().describe('version label shown in the editor (default: v<N>)'),
      review_report: z.object({
        markdown: str
          .min(1)
          .max(MAX_REVIEW_REPORT_BYTES)
          .refine((s) => Buffer.byteLength(s, 'utf8') <= MAX_REVIEW_REPORT_BYTES, `review_report.markdown exceeds ${MAX_REVIEW_REPORT_BYTES} UTF-8 bytes`),
        filename: str.max(120).optional(),
      }).strict().optional().describe('optional inline copy-review report Markdown linked to this article'),
      article: z.object({
        repo: str.regex(/^[\w.-]+\/[\w.-]+$/).optional(),
        branch: str.min(1).max(200).optional(),
        pr: z.array(z.union([z.number().int().positive(), z.url()])).max(20).optional(),
      }).strict().optional().describe('optional GitHub metadata merged safely into article.yaml'),
      author_agent: AGENT.default('agent').describe('agent identifier for audit metadata'),
      idempotency_key: IDEMPOTENCY_KEY.optional().describe('optional idempotency key (8..128 chars)'),
      allow_new_version: bool.default(false).describe('when true, creates editor-run-v<N+1> even if the active run has uncommitted edits (existing run is never modified)'),
    },
    outputSchema: SUBMIT_DRAFT_OUTPUT,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, async (args) => {
    try {
      const value = await submitDraft({ draftsRoot: options.draftsRoot, env: process.env }, args);
      return {
        content: [{ type: 'text' as const, text: JSON.stringify(value) }],
        structuredContent: value as unknown as Record<string, unknown>,
      };
    } catch (e) {
      return refusal(e);
    }
  });
}
