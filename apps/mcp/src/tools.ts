// The agent tools of the Bragi MCP server, for every transport (stdio now, Streamable HTTP next). Read-only: list_docs,
// read_doc_ast, get_user_edits_since. The writes only add things for a person to look at: propose_decision_v2 creates a
// file in the proposals folder (next to the ledger, never in it); propose_patch and record_review_result add rows to
// Bragi's own state. Nothing here writes the ledger or a manuscript, and there is no tool to adopt, accept or reject
// anything: that is for a person, in the editor's UI.
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { proposeDecisionFor, KINDS, SCOPES, type ServiceOptions } from '@wle/core';
import {
  BragiToolError, DOC_STAGES, getUserEditsSince, listDocs, PATCH_CATEGORIES, proposeDecisionV2, proposePatch, readDocAst, recordReviewResult, toBragiToolError,
  type LegacyProposeDecision,
} from '@wle/store';
import type { StoreAccess, StoreSession } from './store-access.ts';

export interface ToolDeps {
  options: ServiceOptions;
  /** The workspace store; the agent tools are offered only when it is enabled. */
  store: StoreAccess | null;
}

/**
 * Registers the agent tools on any transport's server. The six frozen tools stay in server.ts, word for word: the
 * editor's agent instructions are checked against the tools that file registers.
 */
export function registerTools(server: McpServer, deps: ToolDeps): void {
  if (deps.store?.enabled) registerAgentTools(server, deps.options, deps.store);
}

// The agent tools. Each returns structuredContent matching its outputSchema; a refusal is isError with the common error
// JSON ({ error: { code, message, retryable, ... } }) as its text, never as structuredContent, which clients check
// against the success schema.

const DOC_ID = z.string().regex(/^doc_[0-9A-HJKMNP-TV-Z]{26}$/);
const SECTION_ID = z.string().regex(/^s-[0-9a-f]{16}$/);
const NODE_ID = z.string().regex(/^n_[0-9a-f]{16}$/);
const HASH = z.string().regex(/^[0-9a-f]{64}$/);
const IDEMPOTENCY_KEY = z.string().min(8).max(128);
const DATE_TIME = z.string().datetime({ offset: true });
const DIALECT = z.enum(['obsidian', 'thymer', 'plain']);
const PROTECTED_REASON = z.enum(['callout', 'wikilink', 'embed', 'footnote', 'html', 'comment', 'details', 'dialect']);
const NODE_TYPE = z.enum(['heading', 'paragraph', 'list', 'listItem', 'blockquote', 'code', 'table', 'thematicBreak', 'html', 'protected']);
const PROPOSAL_STATUS = z.enum(['pending', 'accepted', 'rejected', 'stale', 'superseded']);
const EDIT_KINDS = ['save', 'finish', 'frontmatter', 'accept_patch', 'reject_patch', 'external_change', 'fork'] as const;
const write = { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const read = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };

const listDocsOutput = {
  items: z.array(z.object({
    doc_id: z.string(), title: z.string(), source_id: z.string(), relative_path: z.string(), dialect_profile: DIALECT, content_hash: HASH,
    byte_size: z.number().int(), updated_at: z.string(), stage: z.string().nullable(), slug_aliases: z.array(z.string()),
    pending_proposals: z.number().int().min(0), snippet: z.string().max(300).optional(),
  }).strict()),
  next_cursor: z.string().nullable(),
  total_estimate: z.number().int(),
};
const range = z.object({ utf8_start: z.number().int(), utf8_end: z.number().int(), utf16_start: z.number().int(), utf16_end: z.number().int(), line_start: z.number().int(), line_end: z.number().int() }).strict();
const readDocAstOutput = {
  doc_id: z.string(),
  base_hash: HASH,
  base_revision: z.string().nullable(),
  view: z.enum(['original', 'author_draft']),
  encoding: z.object({ bom: z.boolean(), eol: z.enum(['lf', 'crlf', 'mixed']), trailing_newlines: z.number().int() }).strict(),
  frontmatter: z.object({ present: z.boolean(), status: z.enum(['ok', 'readonly', 'invalid']), raw: z.string(), protected_keys: z.array(z.string()), revision: z.string(), values: z.record(z.string(), z.unknown()).optional() }).strict(),
  body_offset: z.object({ utf8: z.number().int(), utf16: z.number().int() }),
  nodes: z.array(z.object({
    node_id: z.string(), parent_id: z.string().nullable(), type: NODE_TYPE, section_id: z.string(), section_sha: z.string(), range,
    text_hash: z.string(), editable: z.boolean(), protected_reason: PROTECTED_REASON.optional(), text: z.string().optional(),
  }).strict()),
  pending_proposals: z.array(z.record(z.string(), z.unknown())).optional(),
};
const anchor = z.object({ section_id: z.string(), section_sha: z.string(), node_id: z.string(), utf8_start: z.number().int(), utf8_end: z.number().int(), utf16_start: z.number().int(), utf16_end: z.number().int() }).strict();
const proposePatchOutput = {
  proposal_id: z.string().regex(/^pt_[0-9A-HJKMNP-TV-Z]{26}$/),
  // A retry (created: false) reports the proposal as it stands now, which may no longer be pending.
  status: PROPOSAL_STATUS,
  created: z.boolean().describe('false: the proposal made earlier with the same idempotency key'),
  anchor,
  superseded: z.array(z.string()).optional().describe('older pending proposals of the same author over the same text, now superseded'),
};
const proposeDecisionV2Output = {
  proposal_id: z.string().regex(/^P-\d{4}-\d{2}-\d{2}-[a-z0-9][a-z0-9-]{0,80}$/),
  created: z.boolean(),
  status: z.enum(['pending', 'adopted', 'rejected']),
  scope: z.string(),
  file: z.string().describe('the file name in the proposals folder only, never a full path'),
};
const userEditsOutput = {
  events: z.array(z.object({
    event_id: z.string(), cursor: z.string(), doc_id: z.string(), kind: z.string(), actor: z.enum(['author', 'external']), before_hash: z.string(),
    after_hash: z.string(), occurred_at: z.string(), proposal_id: z.string().nullable(),
    pairs: z.array(z.object({ id: z.string(), before: z.string(), after: z.string(), section_id: z.string().optional() }).strict()),
  }).strict()),
  next_cursor: z.string().nullable(),
};
const reviewOutput = {
  review_result_id: z.string().regex(/^rr_[0-9A-HJKMNP-TV-Z]{26}$/),
  created: z.boolean(),
  proposals: z.array(z.object({ finding_id: z.string(), result: z.enum(['queued', 'rejected']), proposal_id: z.string().optional(), error_code: z.string().optional() }).strict()),
};

const structured = <T extends object>(value: T) => ({ content: [{ type: 'text' as const, text: JSON.stringify(value) }], structuredContent: value as Record<string, unknown> });
function refusal(e: unknown) {
  const error = e instanceof RangeError ? new BragiToolError('SCHEMA_INVALID', e.message) : toBragiToolError(e);
  return { isError: true, content: [{ type: 'text' as const, text: JSON.stringify(error.toJSON()) }] };
}

function registerAgentTools(server: McpServer, options: ServiceOptions, access: StoreAccess) {
  const run = <A>(work: (session: StoreSession, args: A) => Promise<object> | object) => async (args: A) => {
    try { return structured(await work(await access.open(), args)); } catch (e) { return refusal(e); }
  };

  server.registerTool('list_docs', {
    description: 'Search the documents of the writing folder through Bragi\'s index. query: 3 characters or more searches the text; 1–2 characters only titles and folders. Pages with next_cursor. Read-only.',
    inputSchema: {
      query: z.string().max(200).optional(),
      source_id: z.string().regex(/^src_[0-9a-f]{16}$/).optional(),
      folder: z.string().max(512).optional(),
      stage: z.enum(DOC_STAGES).optional(),
      has_pending_proposals: z.boolean().optional(),
      updated_since: DATE_TIME.optional(),
      order: z.enum(['updated_desc', 'title_asc', 'relevance']).default('updated_desc'),
      limit: z.number().int().min(1).max(200).default(50),
      cursor: z.string().max(512).optional(),
    },
    outputSchema: listDocsOutput, annotations: read,
  }, run((s, args) => listDocs(s.store, args)));

  server.registerTool('read_doc_ast', {
    description: 'One document as blocks (headings, paragraphs, list items, quotes, code, tables) with node_id, section_id and exact UTF-8/UTF-16 offsets from the start of the file. view=author_draft (default) is the version the author has open, including unfinished edits; pass its base_hash to propose_patch. Give doc_id or slug. Read-only.',
    inputSchema: {
      doc_id: DOC_ID.optional(),
      slug: z.string().max(200).optional().describe('an existing article slug; give doc_id or slug'),
      include_text: z.boolean().default(true),
      include_pending_proposals: z.boolean().default(false),
      section_id: SECTION_ID.optional().describe('only this section'),
      view: z.enum(['original', 'author_draft']).default('author_draft'),
    },
    outputSchema: readDocAstOutput, annotations: read,
  }, run((s, args) => readDocAst(s.store, s.reader, args)));

  server.registerTool('propose_patch', {
    description: 'Queue a rewording of the text as a proposal waiting for the author. The text itself is not changed; only the author can accept it, in Bragi. expected_before must occur exactly once (in section_id when given). Refused without writing anything when the document changed since read_doc_ast (STALE_BASE_HASH: read it again), when it touches the frontmatter or a protected block, or when it turns prose into markup.',
    inputSchema: {
      doc_id: DOC_ID,
      base_hash: HASH.describe('base_hash from read_doc_ast'),
      node_id: NODE_ID.optional(),
      section_id: SECTION_ID.optional(),
      range: z.object({ utf8_start: z.number().int().min(0).optional(), utf8_end: z.number().int().min(0).optional(), utf16_start: z.number().int().min(0), utf16_end: z.number().int().min(0) }).strict().optional()
        .describe('optional check: must be exactly where expected_before is, or RANGE_MISMATCH'),
      expected_before: z.string().min(1).max(2000),
      replacement: z.string().max(4000).describe('empty proposes deleting the text'),
      rationale: z.string().min(1).max(1000),
      author_agent: z.string().min(1).max(80).regex(/^[A-Za-z0-9._:@/-]+$/),
      category: z.enum(PATCH_CATEGORIES),
      finding_ref: z.string().regex(/^([A-Z]{1,2}\d{1,3}[a-z]?|Q\d{2})$/).optional(),
      review_result_id: z.string().regex(/^rr_[0-9A-HJKMNP-TV-Z]{26}$/).optional(),
      idempotency_key: IDEMPOTENCY_KEY,
    },
    outputSchema: proposePatchOutput, annotations: write,
  }, run((s, args) => proposePatch(s.store, s.reader, args)));

  const legacy: LegacyProposeDecision = input => proposeDecisionFor(options, input as Parameters<typeof proposeDecisionFor>[1]);
  server.registerTool('propose_decision_v2', {
    description: 'Create one candidate decision (the structured form of propose_decision). It is written to the proposals folder only, never to the ledger, and becomes a decision only if the author adopts it in Bragi. doc_id names the article for scope=draft; evidence records which proposals, review findings or edits it came from.',
    inputSchema: {
      slug: z.string().regex(/^[a-z0-9][a-z0-9-]{0,80}$/).describe('part of the file name (P-<date>-<slug>.md)'),
      proposed_by: z.string().min(1).max(80),
      body: z.string().min(1).max(2000),
      kind: z.enum(KINDS),
      source: z.string().min(1).max(500),
      scope: z.enum(SCOPES),
      doc_id: DOC_ID.optional().describe('the article, for scope=draft'),
      draft: z.string().optional().describe('the article slug for scope=draft when there is no doc_id'),
      medium: z.string().optional().describe('required for scope=medium'),
      check: z.object({ type: z.enum(['none', 'regex']), pattern: z.string().max(500).optional(), message: z.string().max(300).optional() }).strict().optional(),
      evidence: z.array(z.object({ kind: z.enum(['proposal', 'review_finding', 'user_edit', 'report_question']), ref: z.string().max(200) }).strict()).max(10).optional(),
    },
    outputSchema: proposeDecisionV2Output, annotations: write,
  }, run((s, args) => proposeDecisionV2(s.store, legacy, args)));

  server.registerTool('get_user_edits_since', {
    description: 'The edits the author made, block by block, after a cursor, a version (since_hash) or a time: material for golden examples and decision candidates. Follow next_cursor to read the log exactly; since_time is a convenience. Read-only.',
    inputSchema: {
      doc_id: DOC_ID.optional(),
      cursor: z.string().regex(/^ue:[0-9]+$/).optional().describe('the previous next_cursor'),
      since_hash: HASH.optional().describe('edits after this version of the text (needs doc_id)'),
      since_time: DATE_TIME.optional(),
      kinds: z.array(z.enum(EDIT_KINDS)).optional(),
      include_external: z.boolean().default(false).describe('include edits made in other apps (Obsidian and others)'),
      limit: z.number().int().min(1).max(200).default(50),
    },
    outputSchema: userEditsOutput, annotations: read,
  }, run((s, args) => {
    const { events, next_cursor } = getUserEditsSince(s.store, args);
    return {
      events: events.map(e => ({ event_id: e.event_id, cursor: e.cursor, doc_id: e.doc_id, kind: e.kind, actor: e.actor, before_hash: e.before_hash, after_hash: e.after_hash, occurred_at: e.occurred_at, proposal_id: e.proposal_id, pairs: e.pairs })),
      next_cursor,
    };
  }));

  server.registerTool('record_review_result', {
    description: 'Record a copy-review result (findings E01…, questions Q01…) as data. The text is not changed. An auto finding with a patch is also queued as a proposal through the same checks as propose_patch; decision and needs_input findings never are. One failing patch does not fail the review.',
    inputSchema: {
      doc_id: DOC_ID,
      base_hash: HASH,
      request_id: z.string().max(64).optional(),
      status: z.enum(['ok', 'needs_input', 'blocked']),
      author_agent: z.string().min(1).max(80).regex(/^[A-Za-z0-9._:@/-]+$/),
      summary: z.string().min(1).max(2000),
      report_ref: z.string().max(500).optional(),
      findings: z.array(z.object({
        id: z.string().regex(/^[A-Z]{1,2}\d{1,3}[a-z]?$/),
        category: z.enum(['auto', 'decision', 'needs_input']),
        message: z.string().max(1000),
        decision_ref: z.string().regex(/^D-\d{4}-\d{2}-\d{2}-[a-z0-9][a-z0-9-]{0,80}$/).optional(),
        patch: z.object({ section_id: SECTION_ID.optional(), expected_before: z.string().min(1).max(2000), replacement: z.string().max(4000) }).strict().optional(),
      }).strict()).max(200),
      questions: z.array(z.object({
        id: z.string().regex(/^Q\d{2}$/), question: z.string().max(1000), options: z.array(z.string().max(300)).max(6).optional(), recommendation: z.string().max(500).optional(),
      }).strict()).max(50),
      idempotency_key: IDEMPOTENCY_KEY,
    },
    outputSchema: reviewOutput, annotations: write,
  }, run((s, args) => recordReviewResult(s.store, s.reader, args)));
}
