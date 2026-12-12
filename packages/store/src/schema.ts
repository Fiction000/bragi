// Two files per workspace. index.sqlite is a derived cache: it is deleted and rebuilt from the sources whenever it is
// damaged or from another schema version. state.sqlite holds records only Bragi has (text patches, review results, edit
// events, outbox, aliases): it is never deleted automatically and is backed up with VACUUM INTO.
//
// Each DDL runs on a connection that has only its own file open, so table names are unqualified and triggers and
// indexes need no schema prefix. The connection used afterwards opens index.sqlite as main and attaches state.sqlite as
// "state". Foreign keys stay within one file; references across the two files are checked by the application.

// 2: a document's title is its first level-1 heading (as the editor names it); an index of version 1 is rebuilt once.
// 3: Copy Table derived index tables (copy_catalogs_index, copy_entries_index, copy_entries_fts, copy_entries_rowmap).
export const INDEX_SCHEMA_VERSION = 3;

const QUEUES = `('author','agents','rest','published','archived')`;
const DIALECTS = `('obsidian','thymer','plain')`;

export const INDEX_DDL = `
CREATE TABLE schema_meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
) STRICT;

-- One row. Bumped on every index write, so "did anything change" is one integer comparison.
CREATE TABLE index_meta (
  id      INTEGER PRIMARY KEY CHECK (id = 1),
  version INTEGER NOT NULL DEFAULT 0
) STRICT;
INSERT INTO index_meta (id, version) VALUES (1, 0);

CREATE TABLE sources (
  source_id         TEXT PRIMARY KEY CHECK (source_id GLOB 'src_*'),
  kind              TEXT NOT NULL CHECK (kind IN ('local_fs','github','apple_notes','sample')),
  source_uri        TEXT NOT NULL UNIQUE,
  root_realpath     TEXT,
  dialect_profile   TEXT NOT NULL CHECK (dialect_profile IN ${DIALECTS}),
  scope_json        TEXT NOT NULL DEFAULT 'null',
  capabilities_json TEXT NOT NULL,
  created_at        TEXT NOT NULL,
  updated_at        TEXT NOT NULL
) STRICT;

CREATE TABLE documents (
  doc_id            TEXT PRIMARY KEY CHECK (doc_id GLOB 'doc_*'),
  source_id         TEXT NOT NULL REFERENCES sources(source_id) ON DELETE CASCADE,
  relative_path     TEXT NOT NULL,                 -- NFC
  path_key          TEXT NOT NULL,                 -- pathKeyFor(relative_path)
  external_id       TEXT,                          -- thymer guid, Apple Notes id (read only)
  dialect_profile   TEXT NOT NULL CHECK (dialect_profile IN ${DIALECTS}),
  title             TEXT NOT NULL,
  content_hash      TEXT NOT NULL CHECK (length(content_hash) = 64),
  byte_size         INTEGER NOT NULL CHECK (byte_size >= 0),
  mtime_ns          INTEGER NOT NULL,
  inode_dev         INTEGER,
  inode_ino         INTEGER,
  enc_bom           INTEGER NOT NULL CHECK (enc_bom IN (0,1)),
  enc_eol           TEXT NOT NULL CHECK (enc_eol IN ('lf','crlf','mixed')),
  enc_trailing_nl   INTEGER NOT NULL DEFAULT 0,
  frontmatter_json  TEXT NOT NULL,                 -- FrontmatterMeta
  stage             TEXT,
  folder            TEXT NOT NULL DEFAULT '',
  updated_ms        INTEGER NOT NULL,
  indexed_at        TEXT NOT NULL,
  deleted_at        TEXT,
  -- Denormalized for the list, so opening it reads no files.
  file_name         TEXT NOT NULL DEFAULT '',
  slug              TEXT NOT NULL DEFAULT '',      -- slugFor(relative_path)
  run_key           TEXT,                          -- encodeRunKey() of the latest version; NULL without a copy
  latest_version    INTEGER NOT NULL DEFAULT 0,
  finished          INTEGER NOT NULL DEFAULT 0 CHECK (finished IN (0,1)),
  edited            INTEGER NOT NULL DEFAULT 0 CHECK (edited IN (0,1)),   -- has_draft_edits
  edited_ms         INTEGER,
  waiting_on        TEXT,
  open_decisions    INTEGER NOT NULL DEFAULT 0 CHECK (open_decisions >= 0),
  placeholders_json TEXT NOT NULL DEFAULT '[]',
  archived          INTEGER NOT NULL DEFAULT 0 CHECK (archived IN (0,1)),
  queue             TEXT NOT NULL DEFAULT 'author' CHECK (queue IN ${QUEUES}),
  word_count        INTEGER NOT NULL DEFAULT 0 CHECK (word_count >= 0),
  summary           TEXT NOT NULL DEFAULT '',
  search_text       TEXT NOT NULL DEFAULT '',      -- normalizeSearchText(title, folder, slug): LIKE for 1–2 characters
  name_rank         INTEGER NOT NULL DEFAULT 0,    -- position under Intl.Collator('ja', { numeric: true })
  UNIQUE (source_id, path_key)
) STRICT;
CREATE INDEX documents_by_updated       ON documents(source_id, deleted_at, updated_ms DESC);
CREATE INDEX documents_by_folder        ON documents(source_id, deleted_at, folder, updated_ms DESC);
CREATE INDEX documents_by_queue_updated ON documents(source_id, deleted_at, queue, updated_ms DESC);
CREATE INDEX documents_by_queue_name    ON documents(source_id, deleted_at, queue, name_rank);
CREATE INDEX documents_by_name_rank     ON documents(source_id, deleted_at, name_rank);
CREATE INDEX documents_by_hash          ON documents(content_hash);
CREATE INDEX documents_by_inode         ON documents(inode_dev, inode_ino);
CREATE INDEX documents_by_ext           ON documents(external_id) WHERE external_id IS NOT NULL;

-- Maintained by the SyncEngine on every write, so per-keystroke counts are a key lookup.
CREATE TABLE folder_counts (
  source_id TEXT NOT NULL REFERENCES sources(source_id) ON DELETE CASCADE,
  folder    TEXT NOT NULL,
  queue     TEXT NOT NULL CHECK (queue IN ${QUEUES}),
  n         INTEGER NOT NULL CHECK (n >= 0),
  PRIMARY KEY (source_id, folder, queue)
) STRICT, WITHOUT ROWID;

-- Body search. Contentless: columns read back as NULL, snippets are cut from the source file. Three characters and up;
-- shorter terms use documents.search_text.
CREATE VIRTUAL TABLE documents_fts USING fts5(
  title, headings, body,
  tokenize = 'trigram case_sensitive 0',
  content = '',
  contentless_delete = 1
);
CREATE TABLE documents_rowmap (
  fts_rowid INTEGER PRIMARY KEY,
  doc_id    TEXT NOT NULL UNIQUE REFERENCES documents(doc_id) ON DELETE CASCADE
) STRICT;

-- Kept for the latest version and for versions an open proposal still points at.
CREATE TABLE ast_nodes (
  doc_id           TEXT NOT NULL REFERENCES documents(doc_id) ON DELETE CASCADE,
  content_hash     TEXT NOT NULL,
  node_id          TEXT NOT NULL,
  parent_id        TEXT,
  ord              INTEGER NOT NULL,
  type             TEXT NOT NULL,
  section_id       TEXT NOT NULL,
  utf8_start       INTEGER NOT NULL, utf8_end  INTEGER NOT NULL,
  utf16_start      INTEGER NOT NULL, utf16_end INTEGER NOT NULL,
  line_start       INTEGER NOT NULL, line_end  INTEGER NOT NULL,
  text_hash        TEXT NOT NULL,
  editable         INTEGER NOT NULL CHECK (editable IN (0,1)),
  protected_reason TEXT,
  PRIMARY KEY (doc_id, content_hash, node_id)
) STRICT, WITHOUT ROWID;

-- Git, pull request and CI state only; file stat and hash live in documents.
CREATE TABLE sync_state (
  doc_id           TEXT PRIMARY KEY REFERENCES documents(doc_id) ON DELETE CASCADE,
  git_head_sha     TEXT,
  git_blob_sha     TEXT,
  remote_pr_number INTEGER,
  remote_pr_state  TEXT CHECK (remote_pr_state IN ('open','merged','closed','unknown')),
  ci_state         TEXT CHECK (ci_state IN ('success','failure','pending','none','unknown')),
  gate_verdict     TEXT,
  last_synced_at   TEXT NOT NULL,
  last_error       TEXT
) STRICT;

-- A read index of the ledger. D-*.md and P-*.md stay canonical; when they disagree, the file wins.
CREATE TABLE decisions_index (
  decision_id   TEXT PRIMARY KEY,
  kind_of_file  TEXT NOT NULL CHECK (kind_of_file IN ('decision','proposal','example')),
  file_path     TEXT NOT NULL UNIQUE,
  file_hash     TEXT NOT NULL,
  scope         TEXT NOT NULL CHECK (scope IN ('draft','medium','global')),
  medium        TEXT,
  draft_slug    TEXT,
  draft_doc_id  TEXT,
  kind          TEXT NOT NULL,
  status        TEXT NOT NULL,
  source_ref    TEXT NOT NULL,
  body          TEXT NOT NULL,
  decided_or_proposed_at TEXT NOT NULL,
  indexed_at    TEXT NOT NULL
) STRICT;
CREATE INDEX decisions_by_scope ON decisions_index(status, scope, medium, draft_slug);

CREATE TABLE copy_catalogs_index (
  catalog_id    TEXT PRIMARY KEY CHECK (catalog_id GLOB 'cat_*'),
  source_key    TEXT NOT NULL,
  adapter       TEXT NOT NULL CHECK (adapter IN ('xcstrings','json')),
  file_rel      TEXT NOT NULL,
  content_hash  TEXT NOT NULL CHECK (length(content_hash) = 64),
  git_sha       TEXT,
  entry_count   INTEGER NOT NULL,
  meta_json     TEXT NOT NULL,
  indexed_at    TEXT NOT NULL,
  UNIQUE (source_key, file_rel)
) STRICT;

CREATE TABLE copy_entries_index (
  entry_id      TEXT PRIMARY KEY CHECK (entry_id GLOB 'ce_*'),
  catalog_id    TEXT NOT NULL REFERENCES copy_catalogs_index(catalog_id) ON DELETE CASCADE,
  ord           INTEGER NOT NULL,
  path_json     TEXT NOT NULL,
  label         TEXT NOT NULL,
  group_id      TEXT NOT NULL DEFAULT 'ungrouped',
  entry_hash    TEXT NOT NULL CHECK (length(entry_hash) = 64),
  byte_start    INTEGER NOT NULL,
  byte_end      INTEGER NOT NULL,
  line_start    INTEGER NOT NULL,
  locales_json  TEXT NOT NULL,
  placeholders_json TEXT NOT NULL,
  meta_json     TEXT NOT NULL,
  flags         INTEGER NOT NULL DEFAULT 0,
  search_text   TEXT NOT NULL
) STRICT;
CREATE INDEX copy_entries_by_catalog ON copy_entries_index(catalog_id, group_id, ord);
CREATE VIRTUAL TABLE copy_entries_fts USING fts5(search_text, tokenize = 'trigram case_sensitive 0', content = '', contentless_delete = 1);
CREATE TABLE copy_entries_rowmap (fts_rowid INTEGER PRIMARY KEY, entry_id TEXT NOT NULL UNIQUE REFERENCES copy_entries_index(entry_id) ON DELETE CASCADE) STRICT;
`;

/** Ordered: entry i takes state.sqlite from version i to i + 1. */
export const STATE_MIGRATIONS: readonly string[] = [`
CREATE TABLE schema_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;

-- "slug:<slug>", "runkey:<key>", "path:<source_id>:<path_key>"
CREATE TABLE doc_aliases (
  alias      TEXT PRIMARY KEY,
  doc_id     TEXT NOT NULL,
  origin     TEXT NOT NULL CHECK (origin IN ('auto','rename','human')),
  created_at TEXT NOT NULL
) STRICT;
CREATE INDEX aliases_by_doc ON doc_aliases(doc_id);

CREATE TABLE doc_links (
  a_doc_id   TEXT NOT NULL,
  b_doc_id   TEXT NOT NULL,
  kind       TEXT NOT NULL CHECK (kind IN ('moved','same_work','not_same')),
  decided_by TEXT NOT NULL,
  decided_at TEXT NOT NULL,
  PRIMARY KEY (a_doc_id, b_doc_id, kind)
) STRICT;

-- text_patch rows are canonical here. decision rows mirror P-*.md files written through propose_decision_v2; only
-- their evidence_json is canonical here.
CREATE TABLE proposals (
  proposal_id      TEXT PRIMARY KEY,
  kind             TEXT NOT NULL CHECK (kind IN ('text_patch','decision')),
  canonical        TEXT NOT NULL CHECK (canonical IN ('sqlite','file')),
  doc_id           TEXT,
  base_hash        TEXT,
  base_revision    TEXT,
  section_id       TEXT,
  section_sha      TEXT,
  node_id          TEXT,
  utf8_start INTEGER, utf8_end INTEGER, utf16_start INTEGER, utf16_end INTEGER,
  expected_before  TEXT,
  occurrence       INTEGER NOT NULL DEFAULT 1 CHECK (occurrence = 1),
  replacement      TEXT,
  rationale        TEXT NOT NULL,
  category         TEXT NOT NULL CHECK (category IN ('auto','decision','style','fact','structure')),
  author_agent     TEXT NOT NULL,
  review_result_id TEXT,
  evidence_json    TEXT NOT NULL DEFAULT '[]',
  finding_ref      TEXT,
  idempotency_key  TEXT NOT NULL,
  request_hash     TEXT NOT NULL,
  status           TEXT NOT NULL CHECK (status IN ('pending','accepted','rejected','stale','superseded')),
  superseded_by    TEXT REFERENCES proposals(proposal_id),
  resolved_by      TEXT,
  resolved_at      TEXT,
  applied_hash     TEXT,
  stale_reason     TEXT CHECK (stale_reason IN ('base_changed','quote_missing','quote_not_unique','node_gone','doc_deleted')),
  created_at       TEXT NOT NULL,
  updated_at       TEXT NOT NULL,
  UNIQUE (author_agent, idempotency_key),
  CHECK (kind <> 'text_patch' OR (doc_id IS NOT NULL AND base_hash IS NOT NULL AND expected_before IS NOT NULL AND replacement IS NOT NULL)),
  CHECK (status IN ('pending','stale','superseded') OR resolved_at IS NOT NULL)
) STRICT;
CREATE INDEX proposals_pending ON proposals(doc_id, status, created_at);

-- A bug in the application cannot move a proposal backwards.
CREATE TRIGGER proposals_transition
BEFORE UPDATE OF status ON proposals
WHEN NOT (
  (OLD.status = 'pending' AND NEW.status IN ('accepted','rejected','stale','superseded')) OR
  (OLD.status = 'stale'   AND NEW.status IN ('pending','rejected','superseded')) OR
  (OLD.status = NEW.status)
)
BEGIN SELECT RAISE(ABORT, 'illegal proposal transition'); END;

CREATE TABLE review_results (
  review_result_id TEXT PRIMARY KEY,
  doc_id           TEXT NOT NULL,
  base_hash        TEXT NOT NULL,
  report_ref       TEXT,
  status           TEXT NOT NULL CHECK (status IN ('ok','needs_input','blocked')),
  author_agent     TEXT NOT NULL,
  request_id       TEXT,
  summary          TEXT NOT NULL,
  findings_json    TEXT NOT NULL,
  questions_json   TEXT NOT NULL,
  idempotency_key  TEXT NOT NULL,
  request_hash     TEXT NOT NULL,
  created_at       TEXT NOT NULL,
  UNIQUE (author_agent, idempotency_key)
) STRICT;

-- seq is the cursor for get_user_edits_since: increasing, gaps allowed. Agents never appear as the actor.
CREATE TABLE user_edit_events (
  seq          INTEGER PRIMARY KEY AUTOINCREMENT,
  event_id     TEXT NOT NULL UNIQUE,
  doc_id       TEXT NOT NULL,
  run_ref      TEXT NOT NULL,
  kind         TEXT NOT NULL CHECK (kind IN ('save','finish','frontmatter','accept_patch','reject_patch','external_change','fork')),
  before_hash  TEXT NOT NULL,
  after_hash   TEXT NOT NULL,
  pairs_json   TEXT NOT NULL,
  pairs_count  INTEGER NOT NULL,
  proposal_id  TEXT,
  actor        TEXT NOT NULL CHECK (actor IN ('author','external')),
  occurred_at  TEXT NOT NULL,
  durable_ref  TEXT NOT NULL
) STRICT;
CREATE INDEX edits_by_doc ON user_edit_events(doc_id, seq);

-- URLs and signing keys stay in the Keychain; only their item names are stored.
CREATE TABLE webhook_endpoints (
  endpoint_id        TEXT PRIMARY KEY,
  name               TEXT NOT NULL UNIQUE,
  url_secret_ref     TEXT NOT NULL,
  signing_secret_ref TEXT,
  event_types_json   TEXT NOT NULL,
  legacy_v1          INTEGER NOT NULL DEFAULT 0 CHECK (legacy_v1 IN (0,1)),
  enabled            INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0,1)),
  created_at         TEXT NOT NULL
) STRICT;

CREATE TABLE webhook_outbox (
  event_id        TEXT PRIMARY KEY,
  endpoint_id     TEXT NOT NULL REFERENCES webhook_endpoints(endpoint_id),
  event_type      TEXT NOT NULL CHECK (event_type IN ('review.requested','doc.finalized','proposal.rejected','proposal.accepted','comment.added')),
  doc_id          TEXT,
  payload_json    TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  status          TEXT NOT NULL CHECK (status IN ('pending','sending','sent','retry','dead')),
  attempts        INTEGER NOT NULL DEFAULT 0,
  next_retry_at   TEXT NOT NULL,
  last_status     INTEGER,
  last_error      TEXT,
  created_at      TEXT NOT NULL,
  sent_at         TEXT,
  UNIQUE (endpoint_id, idempotency_key)
) STRICT;
CREATE INDEX outbox_due ON webhook_outbox(status, next_retry_at);

CREATE TABLE import_records (
  import_id          TEXT PRIMARY KEY,
  origin             TEXT NOT NULL CHECK (origin IN ('apple_notes')),
  origin_id          TEXT NOT NULL,
  import_fingerprint TEXT NOT NULL,
  normalized_hash    TEXT NOT NULL,
  origin_modified_at TEXT NOT NULL,
  doc_id             TEXT NOT NULL,
  imported_hash      TEXT NOT NULL,
  status             TEXT NOT NULL CHECK (status IN ('imported','update_proposed','skipped_duplicate','failed')),
  created_at         TEXT NOT NULL,
  UNIQUE (origin, origin_id, import_fingerprint)
) STRICT;
CREATE INDEX imports_by_origin ON import_records(origin, origin_id, created_at DESC);
`, `
-- v1 -> v2: Copy Table

CREATE TABLE copy_snapshots (
  snapshot_id     TEXT PRIMARY KEY CHECK (snapshot_id GLOB 'cs_*'),
  catalog_id      TEXT NOT NULL CHECK (catalog_id GLOB 'cat_*'),
  source_key      TEXT NOT NULL,
  repo_sha        TEXT NOT NULL,
  catalog_json    TEXT NOT NULL,
  catalog_hash    TEXT NOT NULL CHECK (length(catalog_hash) = 64),
  submitted_by    TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  request_hash    TEXT NOT NULL,
  status          TEXT NOT NULL CHECK (status IN ('active','superseded')),
  superseded_by   TEXT REFERENCES copy_snapshots(snapshot_id),
  created_at      TEXT NOT NULL,
  UNIQUE (submitted_by, idempotency_key)
) STRICT;
CREATE INDEX copy_snapshots_by_catalog ON copy_snapshots(catalog_id, status, created_at DESC);

CREATE TABLE copy_shots (
  shot_id     TEXT PRIMARY KEY CHECK (shot_id GLOB 'shot_*'),
  catalog_id  TEXT NOT NULL,
  origin      TEXT NOT NULL CHECK (origin IN ('repo','snapshot')),
  rel_path    TEXT,
  blob_ref    TEXT,
  mime        TEXT NOT NULL CHECK (mime IN ('image/png','image/jpeg','image/webp')),
  byte_size   INTEGER NOT NULL CHECK (byte_size BETWEEN 1 AND 8388608),
  sha256      TEXT NOT NULL CHECK (length(sha256) = 64),
  created_at  TEXT NOT NULL
) STRICT;

CREATE TABLE copy_entry_meta (
  catalog_id     TEXT NOT NULL,
  entry_id       TEXT NOT NULL CHECK (entry_id GLOB 'ce_*'),
  group_id       TEXT,
  max_chars_json TEXT,
  shot_id        TEXT REFERENCES copy_shots(shot_id),
  shot_rect_json TEXT,
  note           TEXT,
  updated_at     TEXT NOT NULL,
  PRIMARY KEY (catalog_id, entry_id)
) STRICT;

CREATE TABLE copy_change_sets (
  change_set_id  TEXT PRIMARY KEY CHECK (change_set_id GLOB 'cx_*'),
  catalog_id     TEXT NOT NULL,
  adapter        TEXT NOT NULL CHECK (adapter IN ('xcstrings','json','snapshot')),
  base_kind      TEXT NOT NULL CHECK (base_kind IN ('file','snapshot')),
  base_ref       TEXT NOT NULL,
  base_git_sha   TEXT,
  mode           TEXT CHECK (mode IN ('pr','webhook')),
  status         TEXT NOT NULL CHECK (status IN ('draft','submitted','written_back','failed','discarded')),
  note           TEXT,
  branch         TEXT,
  pr_number      INTEGER,
  pr_url         TEXT,
  result_json    TEXT,
  created_at     TEXT NOT NULL,
  submitted_at   TEXT,
  closed_at      TEXT
) STRICT;
CREATE UNIQUE INDEX copy_one_draft ON copy_change_sets(catalog_id) WHERE status = 'draft';

CREATE TRIGGER copy_change_sets_transition
BEFORE UPDATE OF status ON copy_change_sets
WHEN NOT (
  (OLD.status = 'draft'     AND NEW.status IN ('submitted','discarded')) OR
  (OLD.status = 'submitted' AND NEW.status IN ('written_back','failed')) OR
  (OLD.status = 'failed'    AND NEW.status IN ('submitted','discarded')) OR
  (OLD.status = NEW.status)
)
BEGIN SELECT RAISE(ABORT, 'COPY_CHANGE_SET_TRANSITION'); END;

CREATE TABLE copy_changes (
  change_set_id TEXT NOT NULL REFERENCES copy_change_sets(change_set_id),
  entry_id      TEXT NOT NULL CHECK (entry_id GLOB 'ce_*'),
  locale        TEXT NOT NULL,
  form          TEXT NOT NULL DEFAULT '',
  before_value  TEXT,
  after_value   TEXT NOT NULL,
  base_entry_hash TEXT NOT NULL CHECK (length(base_entry_hash) = 64),
  source_ref_json TEXT NOT NULL,
  check_json    TEXT NOT NULL,
  updated_at    TEXT NOT NULL,
  PRIMARY KEY (change_set_id, entry_id, locale, form)
) STRICT;

CREATE TABLE copy_edit_events (
  seq           INTEGER PRIMARY KEY AUTOINCREMENT,
  event_id      TEXT NOT NULL UNIQUE,
  catalog_id    TEXT NOT NULL,
  change_set_id TEXT NOT NULL,
  kind          TEXT NOT NULL CHECK (kind IN ('edit','undo','submit','written_back','conflict_resolved')),
  entry_id      TEXT,
  locale        TEXT,
  before_value  TEXT,
  after_value   TEXT,
  pairs_json    TEXT NOT NULL,
  actor         TEXT NOT NULL CHECK (actor IN ('author','external')),
  occurred_at   TEXT NOT NULL
) STRICT;
CREATE INDEX copy_edits_by_catalog ON copy_edit_events(catalog_id, seq);

CREATE TABLE webhook_outbox_v2 (
  event_id        TEXT PRIMARY KEY,
  endpoint_id     TEXT NOT NULL REFERENCES webhook_endpoints(endpoint_id),
  event_type      TEXT NOT NULL CHECK (event_type IN ('review.requested','doc.finalized','proposal.rejected','proposal.accepted','comment.added','copy.submitted','copy.review_requested')),
  doc_id          TEXT,
  payload_json    TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  status          TEXT NOT NULL CHECK (status IN ('pending','sending','sent','retry','dead')),
  attempts        INTEGER NOT NULL DEFAULT 0,
  next_retry_at   TEXT NOT NULL,
  last_status     INTEGER,
  last_error      TEXT,
  created_at      TEXT NOT NULL,
  sent_at         TEXT,
  UNIQUE (endpoint_id, idempotency_key)
) STRICT;
INSERT INTO webhook_outbox_v2 (event_id, endpoint_id, event_type, doc_id, payload_json, idempotency_key, status, attempts, next_retry_at, last_status, last_error, created_at, sent_at)
  SELECT event_id, endpoint_id, event_type, doc_id, payload_json, idempotency_key, status, attempts, next_retry_at, last_status, last_error, created_at, sent_at FROM webhook_outbox;
DROP TABLE webhook_outbox;
ALTER TABLE webhook_outbox_v2 RENAME TO webhook_outbox;
CREATE INDEX outbox_due ON webhook_outbox(status, next_retry_at);
`];

export const STATE_SCHEMA_VERSION = STATE_MIGRATIONS.length;
