// The agent-protocol subcommands of bragi (design §4.3): docs, patch, decision, review, webhook, index, mcp and import. Each one
// calls the same Core Service the MCP server does. With --json, stdout is exactly one JSON value (the MCP output shape on
// success, { error: { code, message, retryable } } on failure) and everything meant for a person goes to stderr. The exit
// code tells a script what happened without parsing anything; see EXIT_CODES.
import { randomUUID } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { parseArgs, type ParseArgsConfig } from 'node:util';
import {
  BragiToolError, computeBlockEditPairs, createJxaNotesFetcher, createLocalFsAdapter, DOC_STAGES, importAppleNotes, enqueueWebhookEvent, findDocument, listDocs, listWebhookEndpoints,
  loadDocVersion, PATCH_CATEGORIES, proposeDecisionV2, proposePatch, readDocAst, recordReviewResult, recordUserEdit, replayDeadOutboxEvents, sha256Hex,
  SourceError, StoreError, transaction, WEBHOOK_EVENTS, type AppleNotesFetcher, type DialectProfile, type DocBytesReader, type LegacyProposeDecision, type RecordReviewInput, type Store,
  type WebhookEvent,
} from '@wle/store';
import { ConfigError, loadSettings } from './config.ts';
import {
  getCopyChangesService,
  listCopyCatalogsService,
  readCopyCatalogService,
  reportCopyWritebackService,
  submitCopySnapshotService,
  type SnapshotScreenshotInput,
} from './copy-service.ts';
import { AUDIENCE_EVIDENCE_STATUSES, KINDS, LAYERS, loadLedger, resolveDecisionLayer, SCOPES, type AudienceEvidenceStatus, type Layer } from './ledger.ts';
import { loadProposals, proposalsDirFor } from './proposals.ts';
import { proposeDecisionFor, UnknownDraft } from './service.ts';
import { MAX_REVIEW_REPORT_BYTES, MAX_SUBMIT_CONTENT_BYTES, sanitizeSlugFromFilename, submitDraft } from './submit.ts';
import { CONNECT_CLIENT_IDS, connectClients, type ConnectClientId } from './mcp-connect.ts';
import { renderDoctorReport, runDoctor } from './doctor.ts';
import { formatLearnSummary, LearnUsageError, runLearn } from './learn.ts';
import { createCliReader, draftsRootOf, mcpTokenPath, openWorkspaceStore, rotateMcpToken, showMcpToken } from './cli-store.ts';

export interface CliIo {
  stdout: { write(chunk: string): unknown };
  stderr: { write(chunk: string): unknown };
  env: Record<string, string | undefined>;
  /** stdin and stdout are both a terminal: only then may `patch apply` change anything. */
  isTTY: boolean;
  /** One line typed by the person, or null at end of input. */
  readLine(): Promise<string | null>;
  /** Reads all bytes from stdin (used by `bragi submit -`). */
  readStdin?: () => Promise<Buffer>;
  /** How `import apple-notes` reads Notes (default: osascript). */
  appleNotes?: AppleNotesFetcher;
  /** Optional working directory override for `bragi learn` tests. */
  cwd?: string;
  /** Optional AI completion override for `bragi learn` offline tests. */
  learnComplete?: (prompt: string) => Promise<string>;
  /** Optional fetch override for `bragi learn` HTTP provider tests. */
  learnFetch?: typeof fetch;
}

/** Error code → exit code. Anything not listed is 1. */
export const EXIT_CODES: Readonly<Record<string, number>> = {
  USAGE: 2,
  UNKNOWN_DOC: 3, NOT_FOUND: 3,
  STALE_BASE_HASH: 4, QUOTE_NOT_UNIQUE: 4, IDEMPOTENCY_CONFLICT: 4, UNCOMMITTED_EDITS_EXIST: 4, EXISTS: 4, PUSH_REJECTED: 4,
  DIALECT_VIOLATION: 5, PROTECTED_NODE: 5, SCHEMA_INVALID: 5, RANGE_MISMATCH: 5, QUOTE_NOT_FOUND: 5, ENCODING_CHANGED: 5,
  PATH_TRAVERSAL: 5, SYMLINK_FORBIDDEN: 5, OUTSIDE_SCOPE: 5, TOO_LARGE: 5,
  AUTH_REQUIRED: 6, READ_ONLY_SOURCE: 6,
  NETWORK_OFFLINE: 7, WORKSPACE_MISSING: 7, STORE_BUSY: 7, RATE_LIMITED: 7,
};
export const EXIT_PARTIAL = 10;

/** Single-word top-level commands routed through runCli (positionals start at index 1). */
export const SINGLE_WORD_COMMANDS = new Set(['learn', 'submit', 'connect', 'doctor']);

/** Both `bragi docs` and the dispatch in bragi.ts read this: a first word here is a new-style command. */
export const CLI_GROUPS = new Set(['docs', 'patch', 'decision', 'review', 'webhook', 'index', 'mcp', 'import', 'copy', ...SINGLE_WORD_COMMANDS]);

class UsageError extends Error {}

type Flags = Record<string, string | string[] | boolean | undefined>;
interface Ctx {
  flags: Flags;
  args: string[];
  io: CliIo;
  /** The workspace store and reader, opened on first use and closed by runCli. */
  session(): { store: Store; reader: DocBytesReader };
}
/** `value` is the --json output; `text` what a person reads on stdout without --json; `exit` overrides 0. */
interface Outcome { value: unknown; text?: string; exit?: number }
interface Command {
  usage: string;
  options?: ParseArgsConfig['options'];
  /** How many positionals: [min, max]. */
  positionals?: [number, number];
  run(ctx: Ctx): Promise<Outcome> | Outcome;
}

const s = { type: 'string' } as const;
const STORE_OPTIONS = { 'store-dir': s, 'workspace-key': s, 'workspace-root': s, 'drafts-root': s, json: { type: 'boolean' }, help: { type: 'boolean', short: 'h' } } as const;
const LEDGER_OPTIONS = { ledger: s, proposals: s } as const;

const str = (flags: Flags, name: string): string | undefined => flags[name] as string | undefined;
const strList = (flags: Flags, name: string): string[] => {
  const v = flags[name];
  if (Array.isArray(v)) return v;
  return typeof v === 'string' ? [v] : [];
};
function need(flags: Flags, name: string): string {
  const v = str(flags, name);
  if (v === undefined || v === '') throw new UsageError(`--${name} is required`);
  return v;
}
function oneOf<T extends string>(flags: Flags, name: string, allowed: readonly T[]): T | undefined {
  const v = str(flags, name);
  if (v !== undefined && !allowed.includes(v as T)) throw new UsageError(`--${name} must be one of ${allowed.join(', ')}`);
  return v as T | undefined;
}
function intFlag(flags: Flags, name: string): number | undefined {
  const v = str(flags, name);
  if (v === undefined) return undefined;
  if (!/^\d{1,6}$/.test(v)) throw new UsageError(`--${name} must be a whole number`);
  return Number(v);
}
const json = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;

function ledgerDirs(flags: Flags, env: CliIo['env']) {
  const settings = loadSettings(env);
  const ledgerDir = str(flags, 'ledger') ?? settings.ledgerDir;
  if (!ledgerDir) throw new ConfigError('the ledger folder is not configured. Pass --ledger, or set BRAGI_LEDGER or BRAGI_VAULT.');
  // `||`: an empty --proposals is unset, like the BRAGI_* variables.
  return { ledgerDir, proposalsDir: str(flags, 'proposals') || settings.proposalsDir || proposalsDirFor(ledgerDir, settings.proposalsName) };
}

/** Text an agent or a note wrote, safe to print on the person's terminal: control characters other than tab and \n (escape sequences and \r included) are shown as \xNN. */
const visible = (text: string) => text.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, c => `\\x${c.charCodeAt(0).toString(16).padStart(2, '0')}`);

interface ProposalRow { proposal_id: string; doc_id: string; status: string; base_hash: string; utf8_start: number; utf8_end: number; expected_before: string; replacement: string }

// ---- commands -----------------------------------------------------------------------------------------------------------

const COMMANDS: Record<string, Command> = {
  'docs list': {
    usage: 'bragi docs list [--query q] [--source id] [--folder f] [--stage s] [--limit n] [--cursor c] [--order updated_desc|title_asc|relevance] [--json]',
    options: { query: s, source: s, folder: s, stage: s, limit: s, cursor: s, order: s },
    run({ flags, session }) {
      const r = listDocs(session().store, {
        query: str(flags, 'query'), source_id: str(flags, 'source'), folder: str(flags, 'folder'), stage: oneOf(flags, 'stage', DOC_STAGES),
        limit: intFlag(flags, 'limit'), cursor: str(flags, 'cursor'), order: oneOf(flags, 'order', ['updated_desc', 'title_asc', 'relevance'] as const),
      });
      const lines = r.items.map(i => `${i.doc_id}\t${i.title}\t${i.relative_path}\t${i.stage ?? '-'}\t${i.pending_proposals}`);
      return { value: r, text: [...lines, ...(r.next_cursor ? [`# more: --cursor ${r.next_cursor}`] : [])].join('\n') + (lines.length || r.next_cursor ? '\n' : '') };
    },
  },
  'docs read': {
    usage: 'bragi docs read <doc_id|slug> [--view original|author_draft] [--ast] [--section id] [--json]',
    options: { view: s, ast: { type: 'boolean' }, section: s },
    positionals: [1, 1],
    async run({ flags, args: [ref], session }) {
      const { store, reader } = session();
      const view = oneOf(flags, 'view', ['original', 'author_draft'] as const) ?? 'author_draft';
      const byId = /^doc_/.test(ref) ? { doc_id: ref } : { slug: ref };
      if (flags.json || flags.ast || flags.section !== undefined) {
        const ast = await readDocAst(store, reader, { ...byId, view, section_id: str(flags, 'section') });
        const text = ast.nodes.map(n => `${n.node_id}\t${n.section_id}\t${n.type}${n.editable ? '' : ' (protected)'}\t${(n.text ?? '').replace(/\s+/g, ' ').slice(0, 80)}`).join('\n');
        return { value: ast, text: `# ${ast.doc_id} base_hash ${ast.base_hash}\n${text}\n` };
      }
      const version = await loadDocVersion(reader, findDocument(store, byId), view);
      return { value: null, text: Buffer.from(version.bytes).toString('utf8') };
    },
  },
  'patch propose': {
    usage: 'bragi patch propose <doc_id> --base-hash h --before "…" --after "…" --rationale "…" --agent name --category auto|decision|style|fact|structure [--section id] [--key k] [--finding ref] [--json]',
    options: { 'base-hash': s, before: s, after: s, rationale: s, agent: s, category: s, section: s, key: s, finding: s },
    positionals: [1, 1],
    async run({ flags, args: [doc_id], session }) {
      const base_hash = need(flags, 'base-hash');
      if (!/^[0-9a-f]{64}$/.test(base_hash)) throw new UsageError('--base-hash must be 64 lowercase hex characters (base_hash from `bragi docs read --json`)');
      const after = str(flags, 'after');
      if (after === undefined) throw new UsageError('--after is required (it may be empty)');
      const input = {
        doc_id, base_hash, expected_before: need(flags, 'before'), replacement: after, rationale: need(flags, 'rationale'), author_agent: need(flags, 'agent'),
        category: oneOf(flags, 'category', PATCH_CATEGORIES) ?? (() => { throw new UsageError('--category is required'); })(),
        section_id: str(flags, 'section'), finding_ref: str(flags, 'finding'),
      };
      // Without --key the request itself is the key, so running the same command twice queues one proposal.
      const idempotency_key = str(flags, 'key') ?? `cli:${sha256Hex(JSON.stringify(input)).slice(0, 32)}`;
      const { store, reader } = session();
      const r = await proposePatch(store, reader, { ...input, idempotency_key });
      return { value: r, text: `${r.proposal_id}\t${r.status}${r.created ? '' : ' (already proposed)'}\n` };
    },
  },
  'patch list': {
    usage: 'bragi patch list [<doc_id>] [--status pending|accepted|rejected|stale|superseded] [--json]',
    options: { status: s },
    positionals: [0, 1],
    run({ flags, args: [docId], session }) {
      const { store } = session();
      const status = oneOf(flags, 'status', ['pending', 'accepted', 'rejected', 'stale', 'superseded'] as const);
      if (docId !== undefined) findDocument(store, { doc_id: docId });
      const where = ["kind = 'text_patch'"], params: string[] = [];
      if (docId !== undefined) { where.push('doc_id = ?'); params.push(docId); }
      if (status !== undefined) { where.push('status = ?'); params.push(status); }
      const proposals = store.db.prepare(`SELECT proposal_id, doc_id, status, author_agent, category, base_hash, section_id, expected_before, replacement, rationale,
          finding_ref, review_result_id, created_at, updated_at FROM state.proposals WHERE ${where.join(' AND ')} ORDER BY created_at, proposal_id LIMIT 500`)
        .all(...params).map(r => ({ ...r }));
      return { value: { proposals }, text: proposals.map(p => `${p.proposal_id}\t${p.status}\t${p.doc_id}\t${p.expected_before} → ${p.replacement}`).join('\n') + (proposals.length ? '\n' : '') };
    },
  },
  'patch apply': {
    usage: 'bragi patch apply <proposal_id>   (a person at a terminal only: shows the change and asks y/N)',
    positionals: [1, 1],
    async run({ args: [proposalId], io, session }) {
      if (!io.isTTY) throw new BragiToolError('READ_ONLY_SOURCE', 'patch apply is for a person at a terminal (stdin and stdout must be a TTY); nothing was changed');
      const { store, reader } = session();
      const pendingRow = () => {
        const row = store.db.prepare(`SELECT proposal_id, doc_id, status, base_hash, utf8_start, utf8_end, expected_before, replacement FROM state.proposals
          WHERE proposal_id = ? AND kind = 'text_patch'`).get(proposalId) as ProposalRow | undefined;
        if (!row) throw new BragiToolError('NOT_FOUND', `No text proposal ${proposalId}`);
        if (row.status !== 'pending') throw new BragiToolError('STALE_BASE_HASH', `Proposal ${proposalId} is ${row.status}, not pending; nothing was changed`);
        return row;
      };
      /** Everything the write depends on, read again from scratch: run before the prompt and again after "y". */
      const check = async () => {
        const p = pendingRow();
        const doc = findDocument(store, { doc_id: p.doc_id });
        const version = await loadDocVersion(reader, doc, 'author_draft');
        // The editor owns an article it holds unfinished edits for: applying under it would lose one side's change.
        if (version.base_revision !== null) throw new BragiToolError('STALE_BASE_HASH', 'The editor holds unfinished edits of this article; accept the proposal there. Nothing was changed', { current_hash: version.base_hash });
        const bytes = Buffer.from(version.bytes);
        if (version.base_hash !== p.base_hash || bytes.subarray(p.utf8_start, p.utf8_end).toString('utf8') !== p.expected_before) {
          throw new BragiToolError('STALE_BASE_HASH', 'The document changed since this proposal was made; nothing was changed', { current_hash: version.base_hash });
        }
        return { p, doc, bytes };
      };
      const shown = await check();
      io.stderr.write(`${visible(shown.doc.relative_path)} (${shown.doc.doc_id})\n- ${visible(shown.p.expected_before)}\n+ ${visible(shown.p.replacement)}\nApply this change? [y/N] `);
      if ((await io.readLine())?.trim().toLowerCase() !== 'y') {
        io.stderr.write('Not applied; nothing was changed.\n');
        return { value: { proposal_id: shown.p.proposal_id, status: 'pending', applied: false }, text: '', exit: 1 };
      }
      // The answer can take minutes: another process may have resolved the proposal or the editor opened the article.
      const { p, doc, bytes } = await check();
      if (p.base_hash !== shown.p.base_hash || p.replacement !== shown.p.replacement) throw new BragiToolError('STALE_BASE_HASH', 'The proposal changed while it was shown; nothing was changed');
      const after = Buffer.concat([bytes.subarray(0, p.utf8_start), Buffer.from(p.replacement, 'utf8'), bytes.subarray(p.utf8_end)]);
      if (!doc.root_realpath) throw new SourceError('NOT_FOUND', `The source of ${doc.doc_id} is not on this computer`);
      // The adapter checks the file's hash right before the rename; the proposal is checked there too (synchronously).
      const written = await createLocalFsAdapter({ rootPath: doc.root_realpath, dialectProfile: doc.dialect_profile, onBeforeRename: () => { pendingRow(); } })
        .write_atomic(doc.relative_path, after, p.base_hash, { actor: 'author' });
      const at = new Date().toISOString();
      transaction(store.db, () => {
        const { changes } = store.db.prepare(`UPDATE state.proposals SET status = 'accepted', resolved_by = 'author', resolved_at = ?, applied_hash = ?, updated_at = ?
          WHERE proposal_id = ? AND status = 'pending'`).run(at, written.content_hash, at, p.proposal_id);
        if (changes === 0) throw new BragiToolError('STALE_BASE_HASH', `Proposal ${p.proposal_id} was resolved elsewhere while the text was written; check ${doc.relative_path}`);
        recordUserEdit(store, {
          doc_id: doc.doc_id, run_ref: doc.run_key ?? '', kind: 'accept_patch', before_hash: p.base_hash, after_hash: written.content_hash, actor: 'author',
          pairs: computeBlockEditPairs(bytes.toString('utf8'), after.toString('utf8')), durable_ref: doc.relative_path, proposal_id: p.proposal_id, occurred_at: at,
        });
      });
      return { value: { proposal_id: p.proposal_id, status: 'accepted', applied: true, applied_hash: written.content_hash }, text: `Applied ${p.proposal_id} to ${doc.relative_path}\n` };
    },
  },
  'decision list': {
    usage: 'bragi decision list [--scope draft|medium|global] [--status active|retired|pending|adopted|rejected] [--layer voice|style|audience] [--ledger dir] [--proposals dir] [--json]',
    options: { scope: s, status: s, layer: s, ...LEDGER_OPTIONS },
    async run({ flags, io }) {
      const scope = oneOf(flags, 'scope', SCOPES);
      const status = oneOf(flags, 'status', ['active', 'retired', 'pending', 'adopted', 'rejected'] as const);
      const layer = oneOf(flags, 'layer', LAYERS);
      const { ledgerDir, proposalsDir } = ledgerDirs(flags, io.env);
      const ledger = await loadLedger(ledgerDir);
      const props = await loadProposals(proposalsDir);
      const pick = (m: {
        scope: string; medium: string | null; draft: string | null; kind: (typeof KINDS)[number];
        layer?: Layer; evidence_status?: AudienceEvidenceStatus; evidence_source?: string; evidence_date?: string;
        status: string; source: string;
      }) => ({
        scope: m.scope, medium: m.medium, draft: m.draft, kind: m.kind, layer: resolveDecisionLayer(m),
        ...(m.evidence_status !== undefined ? { evidence_status: m.evidence_status } : {}),
        ...(m.evidence_source !== undefined ? { evidence_source: m.evidence_source } : {}),
        ...(m.evidence_date !== undefined ? { evidence_date: m.evidence_date } : {}),
        status: m.status, source: m.source,
      });
      const all = [
        ...ledger.decisions.map(d => ({ id: d.meta.id, kind_of_file: 'decision' as const, ...pick(d.meta), body: d.body })),
        ...props.proposals.map(p => ({ id: p.meta.id, kind_of_file: 'proposal' as const, ...pick(p.meta), body: p.body })),
      ].filter(d => (scope === undefined || d.scope === scope) && (status === undefined || d.status === status) && (layer === undefined || d.layer === layer));
      const problems = [...ledger.problems, ...props.problems].map(p => ({ file: p.file.split(/[\\/]/).pop() ?? '', message: p.message }));
      for (const p of problems) io.stderr.write(`bragi: ${p.file}: ${p.message}\n`);
      return { value: { decisions: all, problems }, text: all.map(d => `${d.id}\t${d.status}\t${d.scope}\t${d.body.split('\n')[0]}`).join('\n') + (all.length ? '\n' : '') };
    },
  },
  'decision propose': {
    usage: 'bragi decision propose --slug s --by agent --kind k [--layer voice|style|audience] [--evidence-status observed|inferred] [--evidence-source src] [--evidence-date YYYY-MM-DD] --scope draft|medium|global [--draft d] [--doc-id id] [--medium m] --source src --body "…" [--json]',
    options: { slug: s, by: s, kind: s, layer: s, 'evidence-status': s, 'evidence-source': s, 'evidence-date': s, scope: s, draft: s, 'doc-id': s, medium: s, source: s, body: s, ...LEDGER_OPTIONS },
    async run({ flags, io, session }) {
      const layer = oneOf(flags, 'layer', LAYERS);
      const evidence_status = oneOf(flags, 'evidence-status', AUDIENCE_EVIDENCE_STATUSES);
      const evidence_source = str(flags, 'evidence-source');
      const evidence_date = str(flags, 'evidence-date');
      const input = {
        slug: need(flags, 'slug'), proposed_by: need(flags, 'by'), body: need(flags, 'body'), source: need(flags, 'source'),
        kind: oneOf(flags, 'kind', KINDS) ?? (() => { throw new UsageError('--kind is required'); })(),
        ...(layer !== undefined ? { layer } : {}),
        ...(evidence_status !== undefined ? { evidence_status } : {}),
        ...(evidence_source !== undefined ? { evidence_source } : {}),
        ...(evidence_date !== undefined ? { evidence_date } : {}),
        scope: oneOf(flags, 'scope', SCOPES) ?? (() => { throw new UsageError('--scope is required'); })(),
        draft: str(flags, 'draft'), doc_id: str(flags, 'doc-id'), medium: str(flags, 'medium'),
      };
      const { ledgerDir, proposalsDir } = ledgerDirs(flags, io.env);
      const draftsRoot = draftsRootOf(str(flags, 'drafts-root'), io.env) ?? undefined;
      const legacy: LegacyProposeDecision = i => proposeDecisionFor({ ledgerDir, proposalsDir, draftsRoot, taskNotesDir: null }, i as Parameters<typeof proposeDecisionFor>[1]);
      const r = await proposeDecisionV2(session().store, legacy, input);
      return { value: r, text: `${r.proposal_id}\t${r.status}${r.created ? '' : ' (already proposed)'}\n` };
    },
  },
  'review record': {
    usage: 'bragi review record --file result.json [--json]   (the input of the MCP tool record_review_result)',
    options: { file: s },
    async run({ flags, session, io }) {
      const file = need(flags, 'file');
      let raw: string;
      try { raw = await readFile(file, 'utf8'); } catch { throw new UsageError(`--file cannot be read: ${file}`); }
      let input: unknown;
      try { input = JSON.parse(raw); } catch { throw new BragiToolError('SCHEMA_INVALID', 'The review file is not JSON'); }
      checkReviewInput(input);
      const { store, reader } = session();
      const r = await recordReviewResult(store, reader, input);
      const rejected = r.proposals.filter(p => p.result === 'rejected');
      if (rejected.length) io.stderr.write(`bragi: ${rejected.length} of ${r.proposals.length} patches were rejected: ${rejected.map(p => `${p.finding_id} ${p.error_code}`).join(', ')}\n`);
      return { value: r, text: `${r.review_result_id}${r.created ? '' : ' (already recorded)'}\n`, exit: rejected.length ? EXIT_PARTIAL : 0 };
    },
  },
  'webhook test': {
    usage: 'bragi webhook test <endpoint_name> [--event review.requested] [--doc-id id] [--json]',
    options: { event: s, 'doc-id': s },
    positionals: [1, 1],
    run({ flags, args: [name], session }) {
      const { store } = session();
      const event: WebhookEvent = oneOf(flags, 'event', WEBHOOK_EVENTS) ?? 'review.requested';
      const endpoint = listWebhookEndpoints(store).find(e => e.name === name);
      if (!endpoint) throw new BragiToolError('NOT_FOUND', `No webhook endpoint named ${name}`);
      if (!endpoint.enabled || !endpoint.event_types.includes(event)) throw new BragiToolError('SCHEMA_INVALID', `${name} is disabled or does not subscribe to ${event}`);
      const r = enqueueWebhookEvent(store, {
        event, endpoint_id: endpoint.endpoint_id, doc_id: str(flags, 'doc-id') ?? 'test', workspace: { id: store.workspaceKey, name: 'Bragi' }, actor: 'bragi',
        data: { test: true }, idempotency_key: `test:${randomUUID()}`,
      });
      return { value: { endpoint_id: endpoint.endpoint_id, event, ...r }, text: r.enqueued.map(e => `${e.event_id}\tqueued for ${name}`).join('\n') + '\n' };
    },
  },
  'webhook replay': {
    usage: 'bragi webhook replay (<event_id> | --dead) [--json]',
    options: { dead: { type: 'boolean' } },
    positionals: [0, 1],
    run({ flags, args: [eventId], session }) {
      if ((eventId === undefined) === !flags.dead) throw new UsageError('give one event id, or --dead for every dead event');
      const replayed = replayDeadOutboxEvents(session().store, eventId === undefined ? { allDead: true } : { eventId });
      if (eventId !== undefined && replayed === 0) throw new BragiToolError('NOT_FOUND', `No dead event ${eventId}`);
      return { value: { replayed }, text: `${replayed} event(s) queued again\n` };
    },
  },
  'index rebuild': {
    usage: 'bragi index rebuild [--json]   (empties index.sqlite; the app fills it again from the sources)',
    run({ session }) {
      const { store } = session();
      store.rebuildIndex();
      return { value: { rebuilt: true, index_version: store.getIndexVersion() }, text: 'index.sqlite was rebuilt empty; open Bragi to index the sources again\n' };
    },
  },
  'index check': {
    usage: 'bragi index check [--json]',
    run({ session }) {
      const { store } = session();
      const check = (schema: string) => (store.db.prepare(`PRAGMA ${schema}.quick_check`).all() as Array<Record<string, string>>).map(r => Object.values(r)[0]).join('; ');
      const quick_check = { index: check('main'), state: check('state') };
      if (quick_check.index !== 'ok' || quick_check.state !== 'ok') throw new BragiToolError('INTERNAL', `The integrity check failed: index ${quick_check.index}, state ${quick_check.state}`);
      const documents = (store.db.prepare('SELECT count(*) AS n FROM documents WHERE deleted_at IS NULL').get() as { n: number }).n;
      const value = { ok: true, quick_check, documents, index_version: store.getIndexVersion(), index_rebuilt: store.indexRebuilt };
      return { value, text: `ok: ${documents} documents, index version ${value.index_version}\n` };
    },
  },
  'import apple-notes': {
    usage: 'bragi import apple-notes [--folder name] [--note id] --into <folder> [--source id] [--dialect plain|obsidian|thymer] [--dry-run] [--recreate] [--json]',
    options: { folder: s, note: s, into: s, source: s, dialect: s, 'dry-run': { type: 'boolean' }, recreate: { type: 'boolean' } },
    async run({ flags, io, session }) {
      const into = need(flags, 'into');
      const dialect = oneOf(flags, 'dialect', ['plain', 'obsidian', 'thymer'] as const);
      const { store, reader } = session();
      const sources = store.db.prepare(`SELECT source_id, root_realpath, dialect_profile FROM sources WHERE kind = 'local_fs' AND root_realpath IS NOT NULL ORDER BY source_id`)
        .all() as Array<{ source_id: string; root_realpath: string; dialect_profile: DialectProfile }>;
      const wanted = str(flags, 'source');
      const source = wanted === undefined && sources.length === 1 ? sources[0] : sources.find(x => x.source_id === wanted);
      if (!source && wanted !== undefined) throw new BragiToolError('NOT_FOUND', `No writing folder ${wanted}; this workspace has ${sources.map(x => x.source_id).join(', ') || 'none'}`);
      if (!source && sources.length > 1) throw new UsageError(`this workspace has ${sources.length} writing folders; pass --source (${sources.map(x => x.source_id).join(', ')})`);
      if (!source) throw new BragiToolError('WORKSPACE_MISSING', 'This workspace has no writing folder on this computer to import into');
      const adapter = createLocalFsAdapter({ rootPath: source.root_realpath, dialectProfile: dialect ?? source.dialect_profile });
      const r = await importAppleNotes(store, adapter, io.appleNotes ?? createJxaNotesFetcher(), {
        folder: str(flags, 'folder'), noteId: str(flags, 'note'), intoFolder: into, dialectProfile: dialect ?? source.dialect_profile, sourceId: source.source_id,
        dryRun: Boolean(flags['dry-run']), recreateIfDeleted: Boolean(flags.recreate), reader,
      });
      for (const item of r.items) {
        const name = visible(item.name);
        for (const warning of item.warnings ?? []) io.stderr.write(`bragi: ${name}: ${visible(warning)}\n`);
        if (item.error) io.stderr.write(`bragi: ${name}: ${item.error.code} ${visible(item.error.message)}\n`);
        if (item.status === 'target_deleted') io.stderr.write(`bragi: ${name}: the file of its earlier import is gone; pass --recreate to import it again\n`);
      }
      const lines = r.items.map(i => `${i.status}${i.needs_manual_import ? ' (import by hand)' : ''}\t${visible(i.relative_path ?? '-')}\t${i.proposal_id ?? ''}\t${visible(i.name)}`);
      const total = `${r.dry_run ? 'dry run: ' : ''}${r.imported} imported, ${r.update_proposed} proposed, ${r.skipped_duplicate} unchanged, ${r.target_deleted} deleted, ${r.failed} failed`;
      return { value: r, text: [...lines, total].join('\n') + '\n', exit: r.failed ? EXIT_PARTIAL : 0 };
    },
  },
  'mcp token': {
    usage: 'bragi mcp token (show | rotate) [--token-path p] [--json]',
    options: { 'token-path': s },
    positionals: [1, 1],
    async run({ flags, args: [action], io }) {
      if (action !== 'show' && action !== 'rotate') throw new UsageError('mcp token takes show or rotate');
      const token_path = mcpTokenPath(str(flags, 'token-path'), io.env);
      const r = action === 'show' ? await showMcpToken(token_path) : { token: await rotateMcpToken(token_path), created: true };
      if (action === 'rotate') io.stderr.write('bragi: the old token no longer works; restart MCP clients with the new one\n');
      return { value: { token_path, token: r.token, created: r.created, rotated: action === 'rotate' }, text: `${r.token}\n` };
    },
  },
  'copy list': {
    usage: 'bragi copy list [--source key] [--adapter xcstrings|json|snapshot] [--limit n] [--cursor c] [--json]',
    options: { source: s, adapter: s, limit: s, cursor: s },
    run({ flags, session }) {
      const r = listCopyCatalogsService(session().store, {
        source_key: str(flags, 'source'),
        adapter: oneOf(flags, 'adapter', ['xcstrings', 'json', 'snapshot'] as const),
        limit: intFlag(flags, 'limit'),
        cursor: str(flags, 'cursor'),
      });
      const lines = r.items.map(i => `${i.catalog_id}\t${i.adapter}\t${visible(i.label)}\t${i.entry_count}\t${i.locales.join(',')}`);
      return { value: r, text: [...lines, ...(r.next_cursor ? [`# more: --cursor ${r.next_cursor}`] : [])].join('\n') + (lines.length || r.next_cursor ? '\n' : '') };
    },
  },
  'copy read': {
    usage: 'bragi copy read <catalog_id> [--group g] [--query q] [--only changed|untranslated|stale] [--limit n] [--cursor c] [--json]',
    options: { group: s, query: s, only: s, limit: s, cursor: s },
    positionals: [1, 1],
    run({ flags, args: [catalogId], session }) {
      const r = readCopyCatalogService(session().store, {
        catalog_id: catalogId,
        group: str(flags, 'group'),
        query: str(flags, 'query'),
        only: oneOf(flags, 'only', ['changed', 'untranslated', 'stale'] as const),
        limit: intFlag(flags, 'limit'),
        cursor: str(flags, 'cursor'),
      });
      const lines = r.catalog.entries.map(e => `${e.id}\t${visible(e.group)}\t${visible(e.label)}`);
      const header = `# ${r.catalog.catalog_id} ${visible(r.catalog.label)} (${r.catalog.adapter}, ${r.catalog.entries.length} entries)`;
      return { value: r, text: [header, ...lines, ...(r.next_cursor ? [`# more: --cursor ${r.next_cursor}`] : [])].join('\n') + '\n' };
    },
  },
  'copy snapshot': {
    usage: 'bragi copy snapshot submit --file <path> --source <key> --repo-sha <sha> --agent <name> --idempotency-key <key> [--screenshots <path>] [--json]',
    options: { file: s, source: s, 'repo-sha': s, agent: s, 'idempotency-key': s, screenshots: s },
    positionals: [1, 1],
    async run({ flags, args: [action], session }) {
      if (action !== 'submit') throw new UsageError('copy snapshot takes submit');
      const file = need(flags, 'file');
      let raw: Uint8Array;
      try { raw = new Uint8Array(await readFile(file)); } catch { throw new UsageError(`--file cannot be read: ${file}`); }
      let screenshots: SnapshotScreenshotInput[] | undefined;
      const shotsFile = str(flags, 'screenshots');
      if (shotsFile !== undefined) {
        let rawShots: string;
        try { rawShots = await readFile(shotsFile, 'utf8'); } catch { throw new UsageError(`--screenshots cannot be read: ${shotsFile}`); }
        let parsedShots: unknown;
        try { parsedShots = JSON.parse(rawShots); } catch { throw new BragiToolError('SCHEMA_INVALID', 'The screenshots file is not JSON'); }
        if (!Array.isArray(parsedShots)) throw new BragiToolError('SCHEMA_INVALID', 'The screenshots file must contain a JSON array');
        screenshots = parsedShots as SnapshotScreenshotInput[];
      }
      const { store } = session();
      const r = submitCopySnapshotService(store, store.paths.stateDir, {
        source_key: need(flags, 'source'),
        repo_sha: need(flags, 'repo-sha'),
        catalog: raw,
        author_agent: need(flags, 'agent'),
        idempotency_key: need(flags, 'idempotency-key'),
        ...(screenshots !== undefined ? { screenshots } : {}),
      });
      return { value: r, text: `${r.snapshot_id}\t${r.catalog_id}${r.created ? '' : ' (already submitted)'}\n` };
    },
  },
  'copy changes': {
    usage: 'bragi copy changes [--catalog <id>] [--change-set <id>] [--status submitted|written_back|failed] [--limit n] [--cursor c] [--json]',
    options: { catalog: s, 'change-set': s, status: s, limit: s, cursor: s },
    run({ flags, session }) {
      const r = getCopyChangesService(session().store, {
        catalog_id: str(flags, 'catalog'),
        change_set_id: str(flags, 'change-set'),
        status: oneOf(flags, 'status', ['submitted', 'written_back', 'failed'] as const),
        limit: intFlag(flags, 'limit'),
        cursor: str(flags, 'cursor'),
      });
      const lines = r.change_sets.map(cs => `${cs.change_set_id}\t${cs.catalog_id}\t${cs.status}\t${cs.changes.length}`);
      return { value: r, text: [...lines, ...(r.next_cursor ? [`# more: --cursor ${r.next_cursor}`] : [])].join('\n') + (lines.length || r.next_cursor ? '\n' : '') };
    },
  },
  'copy writeback': {
    usage: 'bragi copy writeback --change-set <id> [--agent <name>] [--pr-url <url>] [--commit-sha <sha>] --applied <json> --skipped <json> [--idempotency-key <key>] [--json]',
    options: { 'change-set': s, agent: s, 'pr-url': s, 'commit-sha': s, applied: s, skipped: s, 'idempotency-key': s },
    run({ flags, session }) {
      const change_set_id = need(flags, 'change-set');
      const author_agent = str(flags, 'agent') ?? 'bragi-cli';
      const pr_url = str(flags, 'pr-url');
      const commit_sha = str(flags, 'commit-sha');
      let applied: unknown;
      try { applied = JSON.parse(need(flags, 'applied')); } catch { throw new UsageError('--applied must be a JSON array'); }
      if (!Array.isArray(applied)) throw new UsageError('--applied must be a JSON array');
      let skipped: unknown;
      try { skipped = JSON.parse(need(flags, 'skipped')); } catch { throw new UsageError('--skipped must be a JSON array'); }
      if (!Array.isArray(skipped)) throw new UsageError('--skipped must be a JSON array');
      const idempotency_key = str(flags, 'idempotency-key') ?? `cli:${sha256Hex(JSON.stringify({ change_set_id, author_agent, pr_url, commit_sha, applied, skipped })).slice(0, 32)}`;
      const r = reportCopyWritebackService(session().store, {
        change_set_id,
        author_agent,
        ...(pr_url !== undefined ? { pr_url } : {}),
        ...(commit_sha !== undefined ? { commit_sha } : {}),
        applied: applied as string[],
        skipped: skipped as Array<{ entry_id: string; reason: string }>,
        idempotency_key,
      });
      return { value: r, text: `${change_set_id}\t${r.status}${r.recorded ? '' : ' (already recorded)'}\n` };
    },
  },
  learn: {
    usage: 'bragi learn [<file.md> | --file <path> | --from-git <range> | --before <old.md> --after <new.md>] [--medium <name>] [--scope global|medium|draft] [--dry-run] [--propose-only] [--ledger <dir>] [--proposals <dir>] [--config <path>] [--json]',
    options: {
      file: s,
      'from-git': s,
      before: s,
      after: s,
      medium: s,
      scope: s,
      'dry-run': { type: 'boolean' },
      'propose-only': { type: 'boolean' },
      config: s,
      ...LEDGER_OPTIONS,
    },
    positionals: [0, 1],
    async run({ flags, args, io }) {
      const fileFlag = str(flags, 'file');
      if (args[0] !== undefined && fileFlag !== undefined) {
        throw new UsageError('pass either <file.md> or --file <path>, not both');
      }
      const scope = oneOf(flags, 'scope', SCOPES);
      const result = await runLearn(
        {
          file: args[0] ?? fileFlag,
          fromGit: str(flags, 'from-git'),
          before: str(flags, 'before'),
          after: str(flags, 'after'),
          medium: str(flags, 'medium'),
          scope,
          dryRun: Boolean(flags['dry-run']),
          proposeOnly: Boolean(flags['propose-only']),
          ledgerDir: str(flags, 'ledger'),
          proposalsDir: str(flags, 'proposals'),
          configPath: str(flags, 'config'),
          workspaceRoot: str(flags, 'workspace-root'),
        },
        {
          stderr: io.stderr,
          env: io.env,
          isTTY: io.isTTY,
          readLine: () => io.readLine(),
          cwd: io.cwd,
          complete: io.learnComplete,
          fetch: io.learnFetch,
        },
      );
      for (const w of result.warnings) io.stderr.write(`bragi: ${visible(w)}\n`);
      return { value: result, text: formatLearnSummary(result) };
    },
  },
  submit: {
    usage: 'bragi submit <file|-> [--slug s] [--channel c | --medium m] [--title t] [--target-id id] [--version v] [--review-report path] [--repo owner/repo] [--branch b] [--pr num|url]... [--author-agent name] [--idempotency-key key] [--new-version] [--editor-url url] [--drafts-root dir] [--json]',
    options: {
      slug: s,
      channel: s,
      medium: s,
      title: s,
      'target-id': s,
      version: s,
      'review-report': s,
      repo: s,
      branch: s,
      pr: { type: 'string', multiple: true },
      'author-agent': s,
      'idempotency-key': s,
      'new-version': { type: 'boolean' },
      'editor-url': s,
    },
    positionals: [1, 1],
    async run({ flags, args: [fileArg], io }) {
      const channel = str(flags, 'channel');
      const medium = str(flags, 'medium');
      if (channel !== undefined && medium !== undefined && channel.trim() !== medium.trim()) {
        throw new UsageError('--channel and --medium cannot specify different values');
      }
      let content: Buffer;
      let slug = str(flags, 'slug');
      if (fileArg === '-') {
        if (!slug) throw new UsageError('--slug is required when reading from stdin (-)');
        if (!io.readStdin) throw new UsageError('stdin reading is not available in this context');
        content = await io.readStdin();
      } else {
        let info;
        try {
          info = await stat(fileArg);
        } catch {
          throw new UsageError(`file cannot be read: ${fileArg}`);
        }
        if (!info.isFile()) throw new UsageError(`not a regular file: ${fileArg}`);
        if (info.size > MAX_SUBMIT_CONTENT_BYTES) {
          throw new BragiToolError('TOO_LARGE', `file exceeds ${MAX_SUBMIT_CONTENT_BYTES} bytes: ${fileArg}`);
        }
        try {
          content = await readFile(fileArg);
        } catch {
          throw new UsageError(`file cannot be read: ${fileArg}`);
        }
        slug ??= sanitizeSlugFromFilename(fileArg);
      }

      let review_report: { markdown: string; filename?: string } | undefined;
      const reportPath = str(flags, 'review-report');
      if (reportPath !== undefined) {
        let info;
        try {
          info = await stat(reportPath);
        } catch {
          throw new UsageError(`--review-report cannot be read: ${reportPath}`);
        }
        if (!info.isFile()) throw new UsageError(`--review-report is not a regular file: ${reportPath}`);
        if (info.size > MAX_REVIEW_REPORT_BYTES) {
          throw new BragiToolError('TOO_LARGE', `--review-report exceeds ${MAX_REVIEW_REPORT_BYTES} bytes`);
        }
        let reportText: string;
        try {
          reportText = await readFile(reportPath, 'utf8');
        } catch {
          throw new UsageError(`--review-report cannot be read: ${reportPath}`);
        }
        review_report = { markdown: reportText, filename: reportPath.split(/[\\/]/).pop() };
      }

      const repo = str(flags, 'repo');
      const branch = str(flags, 'branch');
      const rawPrs = strList(flags, 'pr');
      const prs: Array<number | string> = rawPrs.map((v) => (/^\d+$/.test(v) ? Number(v) : v));
      const article = repo !== undefined || branch !== undefined || prs.length > 0
        ? { ...(repo !== undefined ? { repo } : {}), ...(branch !== undefined ? { branch } : {}), ...(prs.length > 0 ? { pr: prs } : {}) }
        : undefined;

      const r = await submitDraft(
        {
          draftsRoot: str(flags, 'drafts-root'),
          editorUrl: str(flags, 'editor-url'),
          env: io.env,
        },
        {
          slug,
          content,
          ...(str(flags, 'title') !== undefined ? { title: str(flags, 'title') } : {}),
          ...(medium !== undefined ? { medium } : {}),
          ...(channel !== undefined ? { channel } : {}),
          ...(str(flags, 'target-id') !== undefined ? { target_id: str(flags, 'target-id') } : {}),
          ...(str(flags, 'version') !== undefined ? { version: str(flags, 'version') } : {}),
          ...(review_report !== undefined ? { review_report } : {}),
          ...(article !== undefined ? { article } : {}),
          ...(str(flags, 'author-agent') !== undefined ? { author_agent: str(flags, 'author-agent') } : {}),
          ...(str(flags, 'idempotency-key') !== undefined ? { idempotency_key: str(flags, 'idempotency-key') } : {}),
          ...(flags['new-version'] ? { allow_new_version: true } : {}),
        },
      );
      for (const w of r.warnings) io.stderr.write(`bragi: ${visible(w)}\n`);
      const summary = [
        r.editor_url,
        `${r.slug}\t${r.run_name}\t${r.medium}${r.created ? '' : '\t(already submitted)'}${r.review_report_file ? `\treview:${r.review_report_file}` : ''}`,
      ].join('\n') + '\n';
      return { value: r, text: summary };
    },
  },
  connect: {
    usage: 'bragi connect [--client claude-code|antigravity|codex|cursor|claude-desktop|orca]... [--all] [--skip-skills] [--skills-only] [--force-skills] [--unregister] [--dry-run] [--config path] [--editor-url url] [--json]',
    options: {
      client: { type: 'string', multiple: true },
      all: { type: 'boolean' },
      'skip-skills': { type: 'boolean' },
      'skills-only': { type: 'boolean' },
      'force-skills': { type: 'boolean' },
      unregister: { type: 'boolean' },
      'dry-run': { type: 'boolean' },
      config: s,
      'editor-url': s,
    },
    async run({ flags, io }) {
      if (flags['skip-skills'] && flags['skills-only']) {
        throw new UsageError('--skip-skills and --skills-only cannot be used together');
      }
      const rawClients = strList(flags, 'client').flatMap((c) => c.split(',')).map((c) => c.trim()).filter(Boolean);
      const clients: ConnectClientId[] = [];
      for (const c of rawClients) {
        if (!(CONNECT_CLIENT_IDS as readonly string[]).includes(c)) {
          throw new UsageError(`--client must be one of ${CONNECT_CLIENT_IDS.join(', ')} (got ${c})`);
        }
        clients.push(c as ConnectClientId);
      }
      const home = io.env.HOME || io.env.USERPROFILE || undefined;
      const r = await connectClients({
        ...(clients.length > 0 ? { clients } : {}),
        all: Boolean(flags.all),
        skipSkills: Boolean(flags['skip-skills']),
        skillsOnly: Boolean(flags['skills-only']),
        forceSkills: Boolean(flags['force-skills']),
        unregister: Boolean(flags.unregister),
        dryRun: Boolean(flags['dry-run']),
        configPath: str(flags, 'config'),
        editorUrl: str(flags, 'editor-url'),
        home,
        env: io.env,
      });
      const lines: string[] = [];
      if (r.dry_run) lines.push('# dry run (nothing written)');
      if (r.clients.length === 0) {
        lines.push('No supported MCP clients detected. Pass --all or --client <name>.');
      } else {
        for (const c of r.clients) {
          const mcpPart = c.mcp.action === 'error' ? `mcp:error(${c.mcp.code ?? 'cli'})` : `mcp:${c.mcp.action}(${c.mcp.state})`;
          const skillPart = c.skill.action === 'skipped' ? 'skill:skipped' : `skill:${c.skill.action}(${c.skill.state})`;
          lines.push(`${c.id}\t${mcpPart}\t${skillPart}`);
        }
      }
      return { value: r, text: `${lines.join('\n')}\n`, exit: r.ok ? 0 : 1 };
    },
  },
  doctor: {
    usage: 'bragi doctor [--config path] [--editor-url url] [--client name]... [--timeout-ms ms] [--no-mcp-ping] [--no-http] [--strict] [--json]',
    options: {
      config: s,
      'editor-url': s,
      client: { type: 'string', multiple: true },
      'timeout-ms': s,
      'no-mcp-ping': { type: 'boolean' },
      'no-http': { type: 'boolean' },
      strict: { type: 'boolean' },
    },
    async run({ flags, io }) {
      const rawClients = strList(flags, 'client').flatMap((c) => c.split(',')).map((c) => c.trim()).filter(Boolean);
      const clients: ConnectClientId[] = [];
      for (const c of rawClients) {
        if (!(CONNECT_CLIENT_IDS as readonly string[]).includes(c)) {
          throw new UsageError(`--client must be one of ${CONNECT_CLIENT_IDS.join(', ')} (got ${c})`);
        }
        clients.push(c as ConnectClientId);
      }
      const timeoutMs = intFlag(flags, 'timeout-ms');
      if (timeoutMs !== undefined && timeoutMs < 100) throw new UsageError('--timeout-ms must be at least 100');
      const home = io.env.HOME || io.env.USERPROFILE || undefined;
      const report = await runDoctor({
        configPath: str(flags, 'config'),
        editorUrl: str(flags, 'editor-url'),
        ...(clients.length > 0 ? { clients } : {}),
        timeoutMs,
        noMcpPing: Boolean(flags['no-mcp-ping']),
        noHttp: Boolean(flags['no-http']),
        strict: Boolean(flags.strict),
        home,
        env: io.env,
      });
      return { value: report, text: renderDoctorReport(report), exit: report.exit_code };
    },
  },
};

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** The parts of record_review_result's input the service relies on; the MCP server checks the same through its schema. */
function checkReviewInput(v: unknown): asserts v is RecordReviewInput {
  const o = v as Record<string, unknown> | null;
  const bad = (path: string, message: string) => { throw new BragiToolError('SCHEMA_INVALID', `${path}: ${message}`, { issues: [{ path, message }] }); };
  if (!o || typeof o !== 'object' || Array.isArray(o)) return bad('(root)', 'an object');
  for (const k of ['doc_id', 'author_agent', 'summary', 'idempotency_key'] as const) if (typeof o[k] !== 'string' || o[k] === '') bad(k, 'a non-empty string');
  if (typeof o.base_hash !== 'string' || !/^[0-9a-f]{64}$/.test(o.base_hash)) bad('base_hash', '64 lowercase hex characters');
  if (!['ok', 'needs_input', 'blocked'].includes(o.status as string)) bad('status', 'ok, needs_input or blocked');
  if (!Array.isArray(o.questions)) return bad('questions', 'an array');
  for (const [i, q] of (o.questions as unknown[]).entries()) {
    if (!isObject(q) || typeof q.id !== 'string' || q.id === '' || typeof q.question !== 'string' || q.question === '') bad(`questions.${i}`, 'an object with a non-empty id and question');
  }
  if (!Array.isArray(o.findings)) return bad('findings', 'an array');
  for (const [i, f] of (o.findings as unknown[]).entries()) {
    if (!isObject(f)) return bad(`findings.${i}`, 'an object');
    if (typeof f.id !== 'string' || !['auto', 'decision', 'needs_input'].includes(f.category as string) || typeof f.message !== 'string') bad(`findings.${i}`, 'id, category and message');
    const patch = f.patch as Record<string, unknown> | undefined;
    if (patch !== undefined && (typeof patch?.expected_before !== 'string' || typeof patch.replacement !== 'string')) bad(`findings.${i}.patch`, 'expected_before and replacement');
  }
}

/** Any thrown value as the error body and its exit code. Messages are the services' own: they never hold file contents. */
export function cliError(e: unknown): { body: { error: { code: string; message: string; retryable: boolean } & Record<string, unknown> }; exit: number } {
  let body: { error: { code: string; message: string; retryable: boolean } & Record<string, unknown> };
  if (e instanceof UsageError || e instanceof LearnUsageError) body = { error: { code: 'USAGE', message: e.message, retryable: false } };
  else if (e instanceof BragiToolError) body = e.toJSON();
  else if (e instanceof SourceError) body = { error: { code: e.code, message: e.message, retryable: e.code === 'STALE_BASE_HASH' || e.code === 'NETWORK_OFFLINE' } };
  else if (e instanceof StoreError) body = { error: { code: e.code, message: e.message, retryable: e.code === 'STORE_BUSY' } };
  else if (e instanceof UnknownDraft) body = { error: { code: 'UNKNOWN_DOC', message: e.message, retryable: false } };
  else if (e instanceof ConfigError) body = { error: { code: 'CONFIG_MISSING', message: e.message, retryable: false } };
  else body = { error: { code: 'INTERNAL', message: e instanceof Error ? e.message : String(e), retryable: false } };
  return { body, exit: EXIT_CODES[body.error.code] ?? 1 };
}

/** Every option that takes a value, in any command (and the five older commands): what commandWords skips. */
const VALUE_OPTIONS = new Set(['tasknotes', 'drafts-index', ...[STORE_OPTIONS, LEDGER_OPTIONS, ...Object.values(COMMANDS).map(c => c.options ?? {})]
  .flatMap(o => Object.entries(o).filter(([, spec]) => spec.type === 'string').map(([name]) => name))]);

/** The words that are not an option or an option's value: the command family and its subcommand. */
export function commandWords(argv: readonly string[]): string[] {
  const words: string[] = [];
  for (let i = 0; i < argv.length && words.length < 2; i++) {
    if (argv[i].startsWith('--') && VALUE_OPTIONS.has(argv[i].slice(2))) i++;
    else if (!argv[i].startsWith('-')) words.push(argv[i]);
  }
  return words;
}

const groupUsage = (group: string) => Object.entries(COMMANDS).filter(([k]) => k === group || k.startsWith(`${group} `) || group === '').map(([, c]) => `  ${c.usage}`).join('\n');
const COMMON = '  common: [--store-dir dir] [--workspace-key key | --workspace-root dir] [--drafts-root dir] (or BRAGI_STORE_DIR, BRAGI_WORKSPACE_KEY, BRAGI_WORKSPACE_ROOT)';

/**
 * Runs one new-style subcommand and returns its exit code. Never throws and never calls process.exit, so a test can call
 * it in-process with its own io.
 */
export async function runCli(argv: readonly string[], io: CliIo): Promise<number> {
  const wantsJson = argv.includes('--json');
  const [group, sub] = commandWords(argv);
  const isSingle = SINGLE_WORD_COMMANDS.has(group ?? '');
  const name = isSingle ? group! : `${group} ${sub}`;
  const command = COMMANDS[name];
  let store: Store | null = null;
  try {
    if (!command) {
      if (argv.includes('--help') || argv.includes('-h')) { io.stderr.write(`usage:\n${groupUsage(CLI_GROUPS.has(group) ? group : '')}\n${COMMON}\n`); return 0; }
      throw new UsageError(`unknown command: ${[group, sub].filter(Boolean).join(' ') || '(none)'}`);
    }
    let parsed;
    try { parsed = parseArgs({ args: [...argv], allowPositionals: true, strict: true, options: { ...STORE_OPTIONS, ...command.options } }); }
    catch (e) { throw new UsageError((e as Error).message); }
    if (parsed.values.help) { io.stderr.write(`usage: ${command.usage}\n${COMMON}\n`); return 0; }
    const args = parsed.positionals.slice(isSingle ? 1 : 2);
    const [min, max] = command.positionals ?? [0, 0];
    if (args.length < min || args.length > max) throw new UsageError(`wrong number of arguments\nusage: ${command.usage}`);
    const flags = parsed.values as Flags;
    const ctx: Ctx = {
      flags, args, io,
      session() {
        store ??= openWorkspaceStore({ storeDir: str(flags, 'store-dir'), workspaceKey: str(flags, 'workspace-key'), workspaceRoot: str(flags, 'workspace-root') }, io.env);
        return { store, reader: createCliReader(draftsRootOf(str(flags, 'drafts-root'), io.env)) };
      },
    };
    const outcome = await command.run(ctx);
    io.stdout.write(flags.json ? json(outcome.value) : outcome.text ?? json(outcome.value));
    return outcome.exit ?? 0;
  } catch (e) {
    const { body, exit } = cliError(e);
    if (wantsJson) io.stdout.write(json(body));
    io.stderr.write(`bragi: ${body.error.message}\n`);
    if (e instanceof UsageError && command) io.stderr.write(`usage: ${command.usage}\n`);
    return exit;
  } finally {
    (store as Store | null)?.close();
  }
}
