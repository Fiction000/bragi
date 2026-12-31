// The agent tools, for every transport (stdio now, Streamable HTTP next). The writes only add things for a person to look
// at: propose_decision_v2 writes a file in the proposals folder (never the ledger); propose_patch and record_review_result
// add rows to Bragi's own state. Nothing here writes a manuscript, and nothing adopts, accepts or rejects: that is the
// author's, in the editor. A result is structuredContent; a refusal is isError with the common error JSON as its text only,
// because clients check structuredContent against the success schema.
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import {
  AUDIENCE_EVIDENCE_STATUSES,
  getCopyChangesService,
  KINDS,
  LAYERS,
  listCopyCatalogsService,
  proposeDecisionFor,
  readCopyCatalogService,
  registerField,
  reportCopyWritebackService,
  SCOPES,
  submitCopySnapshotService,
  type ServiceOptions,
} from '@wle/core';
import {
  BragiToolError, DOC_STAGES, getUserEditsSince, listDocs, PATCH_CATEGORIES, proposeDecisionV2, proposePatch, readDocAst, recordReviewResult, toBragiToolError,
  type LegacyProposeDecision,
} from '@wle/store';
import type { StoreAccess, StoreSession } from './store-access.ts';

export interface ToolDeps { options: ServiceOptions; store: StoreAccess | null }

const str = z.string(), int = z.number().int(), bool = z.boolean();
const ulid = (prefix: string) => str.regex(new RegExp(`^${prefix}[0-9A-HJKMNP-TV-Z]{26}$`));
const DOC_ID = ulid('doc_'), HASH = str.regex(/^[0-9a-f]{64}$/), SECTION_ID = str.regex(/^s-[0-9a-f]{16}$/);
const CATALOG_ID = str.regex(/^cat_[0-9a-f]{16}$/), ENTRY_ID = str.regex(/^ce_[0-9a-f]{24}$/), CHANGE_SET_ID = ulid('cx_'), SNAPSHOT_ID = ulid('cs_');
const GIT_SHA = str.regex(/^[0-9a-f]{4,64}$/i);
const AGENT = str.min(1).max(80).regex(/^[A-Za-z0-9._:@/-]+$/), KEY = str.min(8).max(128), DATE_TIME = str.datetime({ offset: true });
const write = { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const read = { ...write, readOnlyHint: true };

const OUTPUT = {
  list_docs: {
    items: z.array(z.object({
      doc_id: str, title: str, source_id: str, relative_path: str, dialect_profile: z.enum(['obsidian', 'thymer', 'plain']), content_hash: HASH, byte_size: int,
      updated_at: str, stage: str.nullable(), slug_aliases: z.array(str), pending_proposals: int.min(0), snippet: str.max(300).optional(),
    }).strict()),
    next_cursor: str.nullable(), total_estimate: int,
  },
  read_doc_ast: {
    doc_id: str, base_hash: HASH, base_revision: str.nullable(), view: z.enum(['original', 'author_draft']),
    encoding: z.object({ bom: bool, eol: z.enum(['lf', 'crlf', 'mixed']), trailing_newlines: int }).strict(),
    frontmatter: z.object({ present: bool, status: z.enum(['ok', 'readonly', 'invalid']), raw: str, protected_keys: z.array(str), revision: str, values: z.record(str, z.unknown()).optional() }).strict(),
    body_offset: z.object({ utf8: int, utf16: int }).strict(),
    nodes: z.array(z.object({
      node_id: str, parent_id: str.nullable(), type: z.enum(['heading', 'paragraph', 'list', 'listItem', 'blockquote', 'code', 'table', 'thematicBreak', 'html', 'protected']),
      section_id: str, section_sha: str, range: z.object({ utf8_start: int, utf8_end: int, utf16_start: int, utf16_end: int, line_start: int, line_end: int }).strict(),
      text_hash: str, editable: bool, protected_reason: z.enum(['callout', 'wikilink', 'embed', 'footnote', 'html', 'comment', 'details', 'dialect']).optional(), text: str.optional(),
    }).strict()),
    pending_proposals: z.array(z.record(str, z.unknown())).optional(),
  },
  propose_patch: {
    proposal_id: ulid('pt_'),
    // A retry (created: false) reports the proposal as it stands now, which may no longer be pending.
    status: z.enum(['pending', 'accepted', 'rejected', 'stale', 'superseded']),
    created: bool,
    anchor: z.object({ section_id: str, section_sha: str, node_id: str, utf8_start: int, utf8_end: int, utf16_start: int, utf16_end: int }).strict(),
    superseded: z.array(str).optional(),
  },
  propose_decision_v2: { proposal_id: str.regex(/^P-\d{4}-\d{2}-\d{2}-[a-z0-9][a-z0-9-]{0,80}$/), created: bool, status: z.enum(['pending', 'adopted', 'rejected']), scope: str, file: str },
  get_user_edits_since: {
    events: z.array(z.object({
      event_id: str, cursor: str, doc_id: str, kind: str, actor: z.enum(['author', 'external']), before_hash: str, after_hash: str, occurred_at: str,
      proposal_id: str.nullable(), pairs: z.array(z.object({ id: str, before: str, after: str, section_id: str.optional() }).strict()),
    }).strict()),
    next_cursor: str.nullable(),
  },
  record_review_result: {
    review_result_id: ulid('rr_'), created: bool,
    proposals: z.array(z.object({ finding_id: str, result: z.enum(['queued', 'rejected']), proposal_id: str.optional(), error_code: str.optional() }).strict()),
  },
  list_copy_catalogs: {
    items: z.array(z.object({
      catalog_id: CATALOG_ID, label: str, adapter: z.enum(['xcstrings', 'json', 'snapshot']), entry_count: int.min(0),
      locales: z.array(str), base: z.record(str, z.unknown()),
    }).strict()),
    next_cursor: str.nullable(),
  },
  read_copy_catalog: {
    catalog: z.object({
      schema: z.literal('bragi.copy-catalog/1'), catalog_id: CATALOG_ID, label: str, adapter: z.enum(['xcstrings', 'json', 'snapshot']),
      source_language: str, locales: z.array(str), base: z.record(str, z.unknown()),
      groups: z.array(z.object({ id: str, label: str, order: int }).strict()),
      entries: z.array(z.record(str, z.unknown())), file_meta: z.record(str, z.unknown()).optional(),
    }).strict(),
    next_cursor: str.nullable(),
  },
  submit_copy_snapshot: {
    snapshot_id: SNAPSHOT_ID, catalog_id: CATALOG_ID, created: bool, superseded: z.array(str).optional(),
  },
  get_copy_changes: {
    change_sets: z.array(z.object({
      change_set_id: CHANGE_SET_ID, catalog_id: CATALOG_ID, adapter: z.enum(['xcstrings', 'json', 'snapshot']),
      base_kind: z.enum(['file', 'snapshot']), base_ref: str, base_git_sha: str.nullable(),
      mode: z.enum(['pr', 'webhook']).nullable(), status: z.enum(['draft', 'submitted', 'written_back', 'failed', 'discarded']),
      note: str.nullable(), branch: str.nullable(), pr_number: int.nullable(), pr_url: str.nullable(), result: z.unknown().nullable(),
      created_at: str, submitted_at: str.nullable(), closed_at: str.nullable(),
      changes: z.array(z.object({
        entry_id: ENTRY_ID, locale: str, form: str, before_value: str.nullable(), after_value: str,
        base_entry_hash: HASH, source_ref: z.unknown(), check: z.unknown(), updated_at: str,
      }).strict()),
    }).strict()),
    next_cursor: str.nullable(),
  },
  report_copy_writeback: {
    status: z.enum(['written_back', 'failed']), recorded: bool,
  },
};

function refusal(e: unknown) {
  const error = e instanceof RangeError ? new BragiToolError('SCHEMA_INVALID', e.message) : toBragiToolError(e);
  return { isError: true, content: [{ type: 'text' as const, text: JSON.stringify(error.toJSON()) }] };
}

/** Registers the agent tools when a store is configured. The six frozen tools stay in server.ts, which the editor's agent prompt is checked against. */
export function registerTools(server: McpServer, { options, store }: ToolDeps): void {
  if (!store?.enabled) return;
  const run = <A>(work: (session: StoreSession, args: A) => Promise<object> | object) => async (args: A) => {
    try {
      const value = await work(await store.open(), args);
      return { content: [{ type: 'text' as const, text: JSON.stringify(value) }], structuredContent: value as Record<string, unknown> };
    } catch (e) { return refusal(e); }
  };

  server.registerTool('list_docs', {
    description: 'Search the writing folder\'s documents in Bragi\'s index. query of 3+ characters searches the text, 1–2 only titles and folders. Page with next_cursor. Read-only.',
    inputSchema: {
      query: str.max(200).optional(), source_id: str.regex(/^src_[0-9a-f]{16}$/).optional(), folder: str.max(512).optional(), stage: z.enum(DOC_STAGES).optional(),
      has_pending_proposals: bool.optional(), updated_since: DATE_TIME.optional(), order: z.enum(['updated_desc', 'title_asc', 'relevance']).default('updated_desc'),
      limit: int.min(1).max(200).default(50), cursor: str.max(512).optional(),
    },
    outputSchema: OUTPUT.list_docs, annotations: read,
  }, run((s, args) => listDocs(s.store, args)));

  server.registerTool('read_doc_ast', {
    description: 'One document (doc_id or slug) as blocks with node_id, section_id and exact UTF-8/UTF-16 offsets from the start of the file. view=author_draft (default) is the version the author has open; pass its base_hash to propose_patch. Read-only.',
    inputSchema: {
      doc_id: DOC_ID.optional(), slug: str.max(200).optional(), include_text: bool.default(true), include_pending_proposals: bool.default(false),
      section_id: SECTION_ID.optional(), view: z.enum(['original', 'author_draft']).default('author_draft'),
    },
    outputSchema: OUTPUT.read_doc_ast, annotations: read,
  }, run((s, args) => readDocAst(s.store, s.reader, args)));

  server.registerTool('propose_patch', {
    description: 'Queue a rewording for the author to accept or reject in Bragi; the text itself is not changed. expected_before must occur exactly once (in section_id when given). Nothing is written when the document changed since read_doc_ast (STALE_BASE_HASH: read it again), the frontmatter or a protected block is touched, or prose would become markup.',
    inputSchema: {
      doc_id: DOC_ID, base_hash: HASH, node_id: str.regex(/^n_[0-9a-f]{16}$/).optional(), section_id: SECTION_ID.optional(),
      range: z.object({ utf8_start: int.min(0).optional(), utf8_end: int.min(0).optional(), utf16_start: int.min(0), utf16_end: int.min(0) }).strict().optional(),
      expected_before: str.min(1).max(2000), replacement: str.max(4000), rationale: str.min(1).max(1000), author_agent: AGENT, category: z.enum(PATCH_CATEGORIES),
      finding_ref: str.regex(/^([A-Z]{1,2}\d{1,3}[a-z]?|Q\d{2})$/).optional(), review_result_id: ulid('rr_').optional(), idempotency_key: KEY,
    },
    outputSchema: OUTPUT.propose_patch, annotations: write,
  }, run((s, args) => proposePatch(s.store, s.reader, args)));

  const legacy: LegacyProposeDecision = input => proposeDecisionFor(options, input as Parameters<typeof proposeDecisionFor>[1]);
  server.registerTool('propose_decision_v2', {
    description: 'Create one candidate decision (structured propose_decision) in the proposals folder, never the ledger; it becomes a decision only if the author adopts it in Bragi. doc_id names the article for scope=draft; evidence records where it came from.',
    inputSchema: {
      slug: str.regex(/^[a-z0-9][a-z0-9-]{0,80}$/), proposed_by: str.min(1).max(80), body: str.min(1).max(2000), kind: z.enum(KINDS), source: str.min(1).max(500),
      layer: z.enum(LAYERS).optional(), evidence_status: z.enum(AUDIENCE_EVIDENCE_STATUSES).optional(), evidence_source: str.min(1).max(500).optional(), evidence_date: str.regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
      scope: z.enum(SCOPES), register: registerField, doc_id: DOC_ID.optional(), draft: str.optional(), medium: str.optional(),
      check: z.object({ type: z.enum(['none', 'regex']), pattern: str.max(500).optional(), message: str.max(300).optional() }).strict().optional(),
      evidence: z.array(z.object({ kind: z.enum(['proposal', 'review_finding', 'user_edit', 'report_question']), ref: str.max(200) }).strict()).max(10).optional(),
    },
    outputSchema: OUTPUT.propose_decision_v2, annotations: write,
  }, run((s, args) => proposeDecisionV2(s.store, legacy, args)));

  server.registerTool('get_user_edits_since', {
    description: 'The author\'s edits, block by block, after a cursor, a version (since_hash, needs doc_id) or a time. Follow next_cursor to read the log exactly; since_time is a convenience. Read-only.',
    inputSchema: {
      doc_id: DOC_ID.optional(), cursor: str.regex(/^ue:[0-9]+$/).optional(), since_hash: HASH.optional(), since_time: DATE_TIME.optional(),
      kinds: z.array(z.enum(['save', 'finish', 'frontmatter', 'accept_patch', 'reject_patch', 'external_change', 'fork'])).optional(),
      include_external: bool.default(false), limit: int.min(1).max(200).default(50),
    },
    outputSchema: OUTPUT.get_user_edits_since, annotations: read,
  }, run((s, args) => {
    const { events, next_cursor } = getUserEditsSince(s.store, args);
    return { events: events.map(({ seq: _, run_ref: __, durable_ref: ___, ...event }) => event), next_cursor };
  }));

  server.registerTool('record_review_result', {
    description: 'Record a copy-review result (findings E01…, questions Q01…); the text is not changed. An auto finding with a patch is also queued through the propose_patch checks; decision and needs_input findings never are. One failing patch does not fail the review.',
    inputSchema: {
      doc_id: DOC_ID, base_hash: HASH, request_id: str.max(64).optional(), status: z.enum(['ok', 'needs_input', 'blocked']), author_agent: AGENT,
      summary: str.min(1).max(2000), report_ref: str.max(500).optional(),
      findings: z.array(z.object({
        id: str.regex(/^[A-Z]{1,2}\d{1,3}[a-z]?$/), category: z.enum(['auto', 'decision', 'needs_input']), message: str.max(1000),
        decision_ref: str.regex(/^D-\d{4}-\d{2}-\d{2}-[a-z0-9][a-z0-9-]{0,80}$/).optional(),
        patch: z.object({ section_id: SECTION_ID.optional(), expected_before: str.min(1).max(2000), replacement: str.max(4000) }).strict().optional(),
      }).strict()).max(200),
      questions: z.array(z.object({ id: str.regex(/^Q\d{2}$/), question: str.max(1000), options: z.array(str.max(300)).max(6).optional(), recommendation: str.max(500).optional() }).strict()).max(50),
      idempotency_key: KEY,
    },
    outputSchema: OUTPUT.record_review_result, annotations: write,
  }, run((s, args) => recordReviewResult(s.store, s.reader, args)));

  server.registerTool('list_copy_catalogs', {
    description: 'List indexed structured copy catalogs and active copy snapshots in Bragi\'s store. Page with next_cursor. Read-only.',
    inputSchema: {
      source_key: str.max(80).optional(), adapter: z.enum(['xcstrings', 'json', 'snapshot']).optional(),
      limit: int.min(1).max(200).default(50), cursor: str.max(512).optional(),
    },
    outputSchema: OUTPUT.list_copy_catalogs, annotations: read,
  }, run((s, args) => listCopyCatalogsService(s.store, args)));

  server.registerTool('read_copy_catalog', {
    description: 'Read one UI copy catalog\'s entries with optional group, query, status filter (changed/untranslated/stale), and cursor pagination. Read-only.',
    inputSchema: {
      catalog_id: CATALOG_ID, group: str.max(128).optional(), query: str.max(200).optional(),
      only: z.enum(['changed', 'untranslated', 'stale']).optional(),
      limit: int.min(1).max(1000).default(200), cursor: str.max(512).optional(),
    },
    outputSchema: OUTPUT.read_copy_catalog, annotations: read,
  }, run((s, args) => readCopyCatalogService(s.store, args)));

  server.registerTool('submit_copy_snapshot', {
    description: 'Submit a structured snapshot of hardcoded UI copy (and optional PNG/JPEG/WebP screenshots) into Bragi\'s state database. Idempotent per author_agent and idempotency_key; never writes repository files.',
    inputSchema: {
      source_key: str.min(1).max(80), repo_sha: GIT_SHA, catalog: z.record(str, z.unknown()),
      author_agent: AGENT, idempotency_key: KEY,
      screenshots: z.array(z.object({ shot_ref: str.min(1).max(128), mime: str.min(1).max(64), base64: str.min(1) }).strict()).optional(),
    },
    outputSchema: OUTPUT.submit_copy_snapshot, annotations: write,
  }, run((s, args) => submitCopySnapshotService(s.store, s.store.paths.stateDir, args)));

  server.registerTool('get_copy_changes', {
    description: 'Read submitted, written_back, or failed UI copy change sets and their before/after entry changes. Draft change sets are never exposed. Read-only.',
    inputSchema: {
      catalog_id: CATALOG_ID.optional(), change_set_id: CHANGE_SET_ID.optional(),
      status: z.enum(['submitted', 'written_back', 'failed']).optional(),
      cursor: str.max(512).optional(), limit: int.min(1).max(200).default(50),
    },
    outputSchema: OUTPUT.get_copy_changes, annotations: read,
  }, run((s, args) => getCopyChangesService(s.store, args)));

  server.registerTool('report_copy_writeback', {
    description: 'Report the result of writing back a submitted UI copy change set (applied/skipped entry IDs, optional PR URL and commit SHA). Transitions submitted to written_back (or failed if none applied) and is idempotent per author_agent and idempotency_key.',
    inputSchema: {
      change_set_id: CHANGE_SET_ID, author_agent: AGENT, pr_url: str.max(2048).optional(), commit_sha: GIT_SHA.optional(),
      applied: z.array(ENTRY_ID).max(5000),
      skipped: z.array(z.object({ entry_id: ENTRY_ID, reason: str.min(1).max(500) }).strict()).max(5000),
      idempotency_key: KEY,
    },
    outputSchema: OUTPUT.report_copy_writeback, annotations: write,
  }, run((s, args) => reportCopyWritebackService(s.store, args)));
}
