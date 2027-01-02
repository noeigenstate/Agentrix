const fs = require('node:fs');
const path = require('node:path');
const { isUtf8 } = require('node:buffer');
const { createHash, randomUUID } = require('node:crypto');
const { execFileSync } = require('node:child_process');

const SCHEMA_VERSION = 5;
const SELF_MEMORY_GUARD = 'memory_db_self_guard';
const FULL_COMMIT_ID = /^(?:[a-f\d]{40}|[a-f\d]{64})$/i;
const FINAL_STATES = {
  exit: 'handed_back', scope: 'changes_requested', permission: 'blocked', killed: 'cancelled',
  error: 'failed', capacity: 'failed', unconfirmed: 'failed', lost: 'failed', 'restart-interrupted': 'failed',
};
const END_EVIDENCE = {
  scope: 'scope_violation', permission: 'permission_refusal', killed: 'stop_signal',
  error: 'worker_error', capacity: 'worker_error', unconfirmed: 'worker_error', lost: 'worker_error', 'restart-interrupted': 'worker_error',
};
const PLACEHOLDER_BUG_TITLES = new Set(['unknown', 'incident', 'finding']);
const STALE_REPAIR_KEY = 'memory.stale_records_repaired_v1';
const TRIM_WS = "char(9)||char(10)||char(13)||' '";
const WAL_TRUNCATE_BYTES = 8 * 1024 ** 2;
const BUSY_TIMEOUT = 5000;
const LOCK_RETRY = new Set(['ENOENT', 'EEXIST', 'ENOTEMPTY', 'EPERM', 'EACCES', 'EBUSY']);
const waitCell = new Int32Array(new SharedArrayBuffer(4));
const wait = ms => Atomics.wait(waitCell, 0, 0, ms);
const sqliteCode = error => Number(error?.errcode) & 255;
const isCorruption = error => [11, 26].includes(sqliteCode(error));
const isBusy = error => [5, 6].includes(sqliteCode(error));
const FILE_ERRORS = new Set(['EACCES', 'EPERM', 'EBUSY', 'ENOENT', 'ENOSPC', 'EROFS', 'EMFILE', 'EIO', 'EEXIST', 'ENOTDIR', 'EISDIR', 'EXDEV']);
const isStorageError = error => [3, 5, 6, 8, 10, 11, 13, 14, 15, 26].includes(sqliteCode(error))
  || FILE_ERRORS.has(error?.code);

const sessionInputSources = ['transcript_backfill', 'native_event'];

function normalizeTimelineKind(kind, speaker, provenance) {
  return kind === 'system_notice' && speaker === 'unknown' && sessionInputSources.includes(provenance) ? 'session_input' : kind;
}

function timelineTable(name, sessionInput = false) {
  return `CREATE TABLE IF NOT EXISTS ${name} (
  seq                 INTEGER PRIMARY KEY AUTOINCREMENT,
  id                  TEXT NOT NULL UNIQUE,
  kind                TEXT NOT NULL CHECK (kind IN (
                        'owner_ask','orchestrator_reply','owner_intervention','owner_stop',
                        'owner_acceptance','role_finding','decision','system_notice',
                        'legacy_round','legacy_memory'${sessionInput ? ",'session_input'" : ''}
                      )),
  speaker_kind        TEXT NOT NULL CHECK (speaker_kind IN ('owner','orchestrator','role','system','unknown')),
  speaker_seat        TEXT,
  speaker_agent       TEXT,
  speaker_model       TEXT,
  provider_session_id TEXT,
  turn_id             TEXT,
  task_id             TEXT REFERENCES tasks(id),
  run_id              TEXT REFERENCES runs(id),
  title               TEXT,
  body                TEXT NOT NULL,
  files_json          TEXT NOT NULL DEFAULT '[]',
  metadata_json       TEXT NOT NULL DEFAULT '{}',
  provenance          TEXT NOT NULL CHECK (provenance IN (
                        'ipc_send','hook_user_prompt','native_event','finish_role',
                        'intervention_ipc','grade_ipc','transcript_backfill',
                        'system_recovery','legacy_import','legacy_session_join'
                      )),
  supersedes_id       TEXT REFERENCES ${name}(id),
  occurred_at         INTEGER,
  recorded_at         INTEGER NOT NULL,
  ${sessionInput ? "CHECK (kind <> 'session_input' OR speaker_kind = 'unknown')," : ''}
  CHECK (occurred_at IS NOT NULL OR provenance IN ('legacy_import','legacy_session_join'))
);`;
}

const TIMELINE_INDEXES = `
CREATE INDEX IF NOT EXISTS idx_timeline_time ON timeline(occurred_at DESC, seq DESC);
CREATE INDEX IF NOT EXISTS idx_timeline_task ON timeline(task_id, occurred_at DESC);
CREATE INDEX IF NOT EXISTS idx_timeline_kind ON timeline(kind, occurred_at DESC);
`;

const TIMELINE_ROUNDS = `
CREATE TABLE IF NOT EXISTS timeline_aliases (
  id TEXT PRIMARY KEY,
  timeline_id TEXT NOT NULL REFERENCES timeline(id) ON UPDATE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_timeline_alias_target ON timeline_aliases(timeline_id);
CREATE INDEX IF NOT EXISTS idx_timeline_session_turn ON timeline(provider_session_id, turn_id) WHERE provider_session_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_timeline_supersedes ON timeline(supersedes_id) WHERE supersedes_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_timeline_archive_key ON timeline(json_extract(metadata_json, '$.key'))
  WHERE kind='legacy_round' AND provenance='legacy_import' AND json_valid(metadata_json);
`;

const TIMELINE_TRIGGERS = `
CREATE TRIGGER IF NOT EXISTS unindex_timeline_delete AFTER DELETE ON timeline BEGIN
  DELETE FROM search_keys WHERE entity_type='timeline' AND entity_id=old.id;
END;
CREATE TRIGGER IF NOT EXISTS unindex_timeline_id AFTER UPDATE OF id ON timeline WHEN old.id<>new.id BEGIN
  DELETE FROM search_keys WHERE entity_type='timeline' AND entity_id=old.id;
END;
${['UPDATE', 'DELETE'].map(op => `
CREATE TRIGGER protect_timeline_${op} BEFORE ${op} ON timeline
  WHEN NOT EXISTS (SELECT 1 FROM meta WHERE key='memory.reconcile_timeline')
  BEGIN SELECT raise(ABORT, 'memory history is append-only'); END;`).join('')}
`;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (
  key        TEXT PRIMARY KEY,
  value      TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS tasks (
  id                TEXT PRIMARY KEY,
  parent_task_id    TEXT REFERENCES tasks(id),
  title             TEXT NOT NULL,
  description       TEXT NOT NULL,
  seat              TEXT,
  role_type         TEXT,
  allow_globs_json  TEXT NOT NULL DEFAULT '[]',
  read_only         INTEGER NOT NULL DEFAULT 0 CHECK (read_only IN (0, 1)),
  status            TEXT NOT NULL CHECK (status IN (
                      'planned','queued','running','waiting',
                      'handed_back','verified','accepted',
                      'changes_requested','blocked','failed','cancelled'
                    )),
  realized_state    TEXT NOT NULL DEFAULT 'unverified' CHECK (realized_state IN (
                      'unverified','partial','verified_local','verified_ci','accepted','regressed'
                    )),
  created_by        TEXT NOT NULL CHECK (created_by IN ('owner','orchestrator','legacy')),
  origin_source     TEXT NOT NULL DEFAULT 'live' CHECK (origin_source IN ('live','legacy_journal','legacy_detached')),
  archived          INTEGER NOT NULL DEFAULT 0 CHECK (archived IN (0, 1)),
  created_at        INTEGER,
  updated_at        INTEGER NOT NULL,
  CHECK (created_at IS NOT NULL OR origin_source <> 'live')
);

CREATE TABLE IF NOT EXISTS task_deps (
  task_id            TEXT NOT NULL REFERENCES tasks(id),
  depends_on_task_id TEXT NOT NULL REFERENCES tasks(id),
  kind               TEXT NOT NULL DEFAULT 'blocks' CHECK (kind IN ('blocks','follows','replaces')),
  created_at         INTEGER NOT NULL,
  PRIMARY KEY (task_id, depends_on_task_id),
  CHECK (task_id <> depends_on_task_id)
);

CREATE TABLE IF NOT EXISTS task_events (
  seq            INTEGER PRIMARY KEY AUTOINCREMENT,
  id             TEXT NOT NULL UNIQUE,
  task_id        TEXT NOT NULL REFERENCES tasks(id),
  run_id         TEXT REFERENCES runs(id),
  from_status    TEXT,
  to_status      TEXT NOT NULL,
  realized_state TEXT NOT NULL,
  actor_kind     TEXT NOT NULL CHECK (actor_kind IN ('owner','orchestrator','role','system','ci','legacy')),
  actor_seat     TEXT,
  actor_model    TEXT,
  evidence_kind  TEXT NOT NULL CHECK (evidence_kind IN (
                   'plan_task','start_role','dispatch_started','owner_wait',
                   'role_progress','finish_role','worker_exit','scope_violation',
                   'permission_refusal','worker_error','stop_signal',
                   'check_pass','check_fail','review_pass','review_reject',
                   'ci_github','owner_grade','owner_action','bug_linked','legacy_import'
                 )),
  evidence_ref   TEXT,
  note           TEXT,
  occurred_at    INTEGER,
  CHECK (occurred_at IS NOT NULL OR actor_kind = 'legacy')
);

CREATE TABLE IF NOT EXISTS runs (
  id                  TEXT PRIMARY KEY,
  task_id             TEXT NOT NULL REFERENCES tasks(id),
  seat                TEXT,
  role_type           TEXT NOT NULL,
  task_kind           TEXT,
  agent               TEXT NOT NULL,
  requested_model     TEXT,
  observed_model      TEXT NOT NULL DEFAULT 'unreported',
  effort              TEXT,
  fast                INTEGER CHECK (fast IN (0, 1)),
  routing_verdict     TEXT CHECK (routing_verdict IN ('ok','mismatch','unverified')),
  provider_session_id TEXT,
  cwd                 TEXT,
  worktree_branch     TEXT,
  base_commit         TEXT,
  allow_globs_json    TEXT NOT NULL DEFAULT '[]',
  read_only           INTEGER NOT NULL DEFAULT 0 CHECK (read_only IN (0, 1)),
  small               INTEGER NOT NULL DEFAULT 0 CHECK (small IN (0, 1)),
  brief_text          TEXT NOT NULL DEFAULT '',
  answer_text         TEXT,
  answer_source       TEXT CHECK (answer_source IN ('finish-role','final-text','legacy-heading','none')),
  findings_json       TEXT NOT NULL DEFAULT '[]',
  needs_decision_json TEXT,
  needs_approval_json TEXT NOT NULL DEFAULT '[]',
  refused_json        TEXT NOT NULL DEFAULT '[]',
  unverified_json     TEXT NOT NULL DEFAULT '[]',
  exit_code           INTEGER,
  end_reason          TEXT,
  started_at          INTEGER,
  confirmed_at        INTEGER,
  ended_at            INTEGER,
  active_ms           INTEGER,
  input_tokens        INTEGER,
  cached_tokens       INTEGER,
  output_tokens       INTEGER,
  total_output_tokens INTEGER,
  reported_cost_usd   REAL,
  origin_source       TEXT NOT NULL DEFAULT 'live' CHECK (origin_source IN ('live','legacy_journal','legacy_detached')),
  CHECK (started_at IS NOT NULL OR origin_source <> 'live')
);

CREATE TABLE IF NOT EXISTS changes (
  id                     TEXT PRIMARY KEY,
  task_id                TEXT REFERENCES tasks(id),
  run_id                 TEXT REFERENCES runs(id),
  change_kind            TEXT NOT NULL CHECK (change_kind IN (
                           'worker_diff','commit','lead_edit','legacy_round_files','legacy_commit'
                         )),
  seat                   TEXT NOT NULL DEFAULT 'unknown',
  agent                  TEXT NOT NULL DEFAULT 'unknown',
  model                  TEXT NOT NULL DEFAULT 'unreported',
  commit_sha             TEXT,
  parent_sha             TEXT,
  branch                 TEXT,
  commit_subject         TEXT,
  summary                TEXT NOT NULL DEFAULT '',
  out_of_scope_count     INTEGER,
  attribution_confidence TEXT NOT NULL CHECK (attribution_confidence IN ('proven','inferred','unknown')),
  supersedes_id          TEXT REFERENCES changes(id),
  committed_at           INTEGER,
  recorded_at            INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS change_files (
  change_id     TEXT NOT NULL REFERENCES changes(id),
  file_path     TEXT NOT NULL,
  old_path      TEXT,
  op            TEXT NOT NULL CHECK (op IN ('A','M','D','R','C','U')),
  lines_added   INTEGER,
  lines_deleted INTEGER,
  in_scope      INTEGER CHECK (in_scope IN (0, 1)),
  PRIMARY KEY (change_id, file_path)
);

CREATE TABLE IF NOT EXISTS change_links (
  commit_change_id TEXT NOT NULL REFERENCES changes(id),
  target_change_id TEXT NOT NULL REFERENCES changes(id),
  link_kind        TEXT NOT NULL CHECK (link_kind IN ('commits','reverts','amends','fixes')),
  confidence       TEXT NOT NULL CHECK (confidence IN ('proven','inferred')),
  evidence         TEXT NOT NULL,
  created_at       INTEGER NOT NULL,
  PRIMARY KEY (commit_change_id, target_change_id, link_kind)
);

CREATE TABLE IF NOT EXISTS checks (
  id              TEXT PRIMARY KEY,
  task_id         TEXT REFERENCES tasks(id),
  run_id          TEXT REFERENCES runs(id),
  change_id       TEXT REFERENCES changes(id),
  commit_sha      TEXT,
  source          TEXT NOT NULL CHECK (source IN ('finish_role','tool_observation','ci_github','owner','legacy')),
  command         TEXT NOT NULL,
  status          TEXT NOT NULL CHECK (status IN ('pass','fail','skipped','error','running')),
  exit_code       INTEGER,
  summary         TEXT,
  code_fingerprint TEXT,
  ci_run_id       TEXT,
  ci_job_name     TEXT,
  ci_url          TEXT,
  actor_seat      TEXT,
  actor_model     TEXT,
  started_at      INTEGER,
  finished_at     INTEGER,
  recorded_at     INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS bugs (
  id                      TEXT PRIMARY KEY,
  title                   TEXT NOT NULL,
  description             TEXT NOT NULL,
  severity                TEXT NOT NULL DEFAULT 'medium' CHECK (severity IN ('critical','high','medium','low','unknown')),
  status                  TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','investigating','fixed','verified','wontfix','duplicate')),
  found_by_kind           TEXT NOT NULL CHECK (found_by_kind IN ('owner','reviewer','qa','ci','orchestrator','legacy')),
  found_by_seat           TEXT,
  found_by_model          TEXT,
  found_in_run_id         TEXT REFERENCES runs(id),
  found_in_check_id       TEXT REFERENCES checks(id),
  introduced_by_change_id TEXT REFERENCES changes(id),
  introduced_by_commit    TEXT,
  introduced_by_task_id   TEXT REFERENCES tasks(id),
  introduced_by_run_id    TEXT REFERENCES runs(id),
  introduced_by_seat      TEXT NOT NULL DEFAULT 'unknown',
  introduced_by_model     TEXT NOT NULL DEFAULT 'unknown',
  attribution_evidence    TEXT,
  fixed_by_task_id        TEXT REFERENCES tasks(id),
  fixed_by_change_id      TEXT REFERENCES changes(id),
  fixed_by_commit         TEXT,
  verified_by_check_id    TEXT REFERENCES checks(id),
  supersedes_id           TEXT REFERENCES bugs(id),
  created_at              INTEGER NOT NULL,
  updated_at              INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS bug_files (
  bug_id     TEXT NOT NULL REFERENCES bugs(id),
  file_path  TEXT NOT NULL,
  line_start INTEGER,
  line_end   INTEGER,
  PRIMARY KEY (bug_id, file_path)
);

CREATE TABLE IF NOT EXISTS bug_events (
  seq          INTEGER PRIMARY KEY AUTOINCREMENT,
  id           TEXT NOT NULL UNIQUE,
  bug_id       TEXT NOT NULL REFERENCES bugs(id),
  event_kind   TEXT NOT NULL CHECK (event_kind IN ('created','status_changed','attributed','fixed','verified','reopened','corrected')),
  payload_json TEXT NOT NULL,
  actor_kind   TEXT NOT NULL CHECK (actor_kind IN ('owner','orchestrator','role','ci','system','legacy')),
  actor_seat   TEXT,
  occurred_at  INTEGER NOT NULL
);

${timelineTable('timeline')}

CREATE TABLE IF NOT EXISTS rules (
  id               TEXT PRIMARY KEY,
  rule_key         TEXT NOT NULL,
  version          INTEGER NOT NULL DEFAULT 1,
  status           TEXT NOT NULL CHECK (status IN ('proposed','active','superseded','revoked')),
  scope            TEXT NOT NULL DEFAULT 'project' CHECK (scope IN ('project','module','workflow')),
  scope_paths_json TEXT NOT NULL DEFAULT '[]',
  title            TEXT NOT NULL,
  body             TEXT NOT NULL,
  proposed_by_kind TEXT NOT NULL CHECK (proposed_by_kind IN ('owner','orchestrator','role')),
  proposed_by_seat TEXT,
  proposed_by_run  TEXT REFERENCES runs(id),
  confirmed_by     TEXT CHECK (confirmed_by IN ('owner')),
  confirmed_at     INTEGER,
  confirm_evidence TEXT,
  supersedes_id    TEXT REFERENCES rules(id),
  created_at       INTEGER NOT NULL,
  CHECK (
    (status = 'proposed' AND confirmed_by IS NULL AND confirmed_at IS NULL) OR
    (status IN ('active','superseded','revoked') AND confirmed_by = 'owner' AND confirmed_at IS NOT NULL)
  )
);

CREATE INDEX IF NOT EXISTS idx_tasks_status        ON tasks(archived, status, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_tasks_parent        ON tasks(parent_task_id);
CREATE INDEX IF NOT EXISTS idx_tasks_seat          ON tasks(seat, status);
CREATE INDEX IF NOT EXISTS idx_task_deps_on        ON task_deps(depends_on_task_id);
CREATE INDEX IF NOT EXISTS idx_task_events_task    ON task_events(task_id, seq DESC);
CREATE INDEX IF NOT EXISTS idx_runs_task           ON runs(task_id, started_at DESC);
CREATE INDEX IF NOT EXISTS idx_runs_session        ON runs(provider_session_id);
CREATE INDEX IF NOT EXISTS idx_changes_task        ON changes(task_id, recorded_at DESC);
CREATE INDEX IF NOT EXISTS idx_changes_run         ON changes(run_id);
CREATE INDEX IF NOT EXISTS idx_changes_commit      ON changes(commit_sha) WHERE commit_sha IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_change_files_path   ON change_files(file_path, change_id);
CREATE INDEX IF NOT EXISTS idx_checks_task         ON checks(task_id, recorded_at DESC);
CREATE INDEX IF NOT EXISTS idx_checks_run          ON checks(run_id);
CREATE INDEX IF NOT EXISTS idx_checks_commit       ON checks(commit_sha) WHERE commit_sha IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_checks_status       ON checks(status, recorded_at DESC);
CREATE INDEX IF NOT EXISTS idx_bugs_status         ON bugs(status, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_bugs_intro_change   ON bugs(introduced_by_change_id) WHERE introduced_by_change_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_bugs_intro_commit   ON bugs(introduced_by_commit) WHERE introduced_by_commit IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_bugs_intro_task     ON bugs(introduced_by_task_id) WHERE introduced_by_task_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_bug_files_path      ON bug_files(file_path, bug_id);
${TIMELINE_INDEXES}
CREATE INDEX IF NOT EXISTS idx_rules_active        ON rules(status, scope) WHERE status = 'active';
CREATE UNIQUE INDEX IF NOT EXISTS idx_rules_key_ver ON rules(rule_key, version);

CREATE VIRTUAL TABLE IF NOT EXISTS search_index USING fts5(
  entity_type UNINDEXED,
  entity_id   UNINDEXED,
  task_id     UNINDEXED,
  seat        UNINDEXED,
  occurred_at UNINDEXED,
  title,
  body,
  paths,
  content = 'search_keys',
  content_rowid = 'id',
  tokenize = 'trigram'
);

CREATE TABLE check_files (
  check_id TEXT NOT NULL REFERENCES checks(id),
  file_path TEXT NOT NULL,
  PRIMARY KEY (check_id, file_path)
);
CREATE INDEX idx_check_files_path ON check_files(file_path, check_id);
CREATE INDEX idx_checks_fingerprint ON checks(command, code_fingerprint, recorded_at DESC) WHERE code_fingerprint IS NOT NULL;
CREATE INDEX idx_checks_ci_run ON checks(ci_run_id) WHERE ci_run_id IS NOT NULL;
CREATE INDEX idx_change_files_old_path ON change_files(old_path, change_id) WHERE old_path IS NOT NULL;
CREATE INDEX idx_bugs_fixed_task ON bugs(fixed_by_task_id);
CREATE INDEX idx_bugs_fixed_change ON bugs(fixed_by_change_id);
CREATE INDEX idx_bugs_fixed_commit ON bugs(fixed_by_commit);
CREATE INDEX idx_bug_events_bug ON bug_events(bug_id, seq);
CREATE UNIQUE INDEX idx_rules_evidence ON rules(confirm_evidence) WHERE confirm_evidence IS NOT NULL;

CREATE TABLE change_tasks (
  change_id TEXT NOT NULL REFERENCES changes(id),
  task_id TEXT NOT NULL REFERENCES tasks(id),
  PRIMARY KEY (change_id, task_id)
);
CREATE INDEX idx_change_tasks_task ON change_tasks(task_id, change_id);

CREATE TABLE bug_protections (
  bug_id TEXT NOT NULL REFERENCES bugs(id),
  command TEXT NOT NULL,
  check_id TEXT REFERENCES checks(id),
  created_at INTEGER NOT NULL,
  PRIMARY KEY (bug_id, command)
);
CREATE INDEX idx_bug_protections_command ON bug_protections(command);

CREATE TABLE bug_regressions (
  id TEXT PRIMARY KEY,
  bug_id TEXT NOT NULL REFERENCES bugs(id),
  run_id TEXT NOT NULL REFERENCES runs(id),
  check_id TEXT NOT NULL REFERENCES checks(id),
  seat TEXT NOT NULL,
  model TEXT NOT NULL,
  recorded_at INTEGER NOT NULL,
  UNIQUE (bug_id, check_id)
);
CREATE INDEX idx_bug_regressions_run ON bug_regressions(run_id);

CREATE TABLE memory_writes (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE
);

CREATE TABLE search_keys (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  entity_type TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  task_id TEXT,
  seat TEXT,
  occurred_at INTEGER,
  title TEXT,
  body TEXT,
  paths TEXT,
  UNIQUE (entity_type, entity_id)
);
CREATE INDEX idx_search_keys_time ON search_keys(occurred_at DESC,id DESC);
`;

const documents = {
  task: ['tasks', 'e.id', 'e.seat', 'e.updated_at', searchText('e.title', 'e'), searchText('e.description', 'e'), 'e.allow_globs_json'],
  run: ['runs', 'e.task_id', 'e.seat', 'coalesce(e.ended_at, e.started_at)', searchText('t.title', 't'),
    `nullif(concat_ws(char(10), ${searchText('e.brief_text', 'e')}, ${searchText('e.answer_text', 'e')}, nullif(trim(e.findings_json), '[]')), '')`,
    'e.allow_globs_json', 'LEFT JOIN tasks t ON t.id=e.task_id'],
  change: ['changes', 'e.task_id', 'e.seat', 'e.recorded_at', 'e.commit_subject', 'e.summary',
    '(SELECT json_group_array(name) FROM (SELECT file_path AS name FROM change_files WHERE change_id=e.id'
    + ' UNION SELECT old_path FROM change_files WHERE change_id=e.id AND old_path IS NOT NULL))'],
  check: ['checks', 'coalesce(e.task_id, r.task_id)', 'coalesce(e.actor_seat, r.seat)', 'e.recorded_at', 'e.command', 'e.summary',
    '(SELECT json_group_array(p.file_path) FROM check_files p WHERE p.check_id=e.id)', 'LEFT JOIN runs r ON r.id=e.run_id'],
  bug: ['bugs', 'coalesce(e.fixed_by_task_id, e.introduced_by_task_id)', 'e.found_by_seat', 'e.updated_at', 'e.title', 'e.description',
    '(SELECT json_group_array(p.file_path) FROM bug_files p WHERE p.bug_id=e.id)'],
  timeline: ['timeline', 'e.task_id', 'e.speaker_seat', 'e.occurred_at', 'e.title', 'e.body', 'e.files_json'],
  rule: ['rules', 'NULL', 'e.proposed_by_seat', 'e.created_at', 'e.title', 'e.body', 'e.scope_paths_json'],
};

function searchText(value, source) {
  const trimmed = `trim(${value}, char(9)||char(10)||char(13)||' ')`;
  return `CASE WHEN ${trimmed}='' OR (${source}.origin_source<>'live' AND ${trimmed} IN ('unknown','unreported')) THEN NULL ELSE ${value} END`;
}

function indexSql(type, filter = '1', document = documents[type]) {
  const [table, task, seat, at, title, body, paths, join = ''] = document;
  return 'INSERT INTO search_keys(entity_type,entity_id,task_id,seat,occurred_at,title,body,paths)\n'
    + "SELECT '" + type + "', e.id, " + [task, seat, at, title, body, paths].join(', ') + ' FROM ' + table + ' e ' + join + ' WHERE ' + filter
    + ' ON CONFLICT(entity_type,entity_id) DO UPDATE SET task_id=excluded.task_id,seat=excluded.seat,occurred_at=excluded.occurred_at,'
    + 'title=excluded.title,body=excluded.body,paths=excluded.paths';
}

function indexDocumentTriggers(type, document = documents[type]) {
  return ['INSERT', 'UPDATE'].map(event => `CREATE TRIGGER index_${type}_${event} AFTER ${event} ON ${document[0]}
    BEGIN ${indexSql(type, 'e.id=new.id', document)}; END;`).join('\n');
}

function indexTriggers() {
  const add = 'INSERT INTO search_index(rowid,title,body,paths) VALUES(new.id,new.title,new.body,new.paths);';
  const remove = "INSERT INTO search_index(search_index,rowid,title,body,paths) VALUES('delete',old.id,old.title,old.body,old.paths);";
  const triggers = [
    'CREATE TRIGGER search_add AFTER INSERT ON search_keys BEGIN ' + add + ' END;',
    'CREATE TRIGGER search_update AFTER UPDATE ON search_keys WHEN old.title IS NOT new.title OR old.body IS NOT new.body OR old.paths IS NOT new.paths'
    + ' BEGIN ' + remove + add + ' END;',
  ];
  for (const type of Object.keys(documents)) triggers.push(indexDocumentTriggers(type));
  for (const [type, table] of [['bug', 'bug_files'], ['check', 'check_files'], ['change', 'change_files']]) {
    const parent = 'new.' + type + '_id';
    const defer = table === 'change_files' ? " WHEN NOT EXISTS (SELECT 1 FROM meta WHERE key='memory.defer_changed_paths')" : '';
    triggers.push('CREATE TRIGGER index_' + table + ' AFTER INSERT ON ' + table + defer + ' BEGIN\n' + indexSql(type, 'e.id=' + parent) + ';\nEND;');
  }
  return triggers.join('\n');
}

const appendOnly = [
  'task_deps', 'task_events', 'changes', 'change_files', 'change_links', 'change_tasks', 'checks', 'check_files', 'bug_files',
  'bug_events', 'bug_protections', 'bug_regressions', 'timeline', 'rules', 'memory_writes',
];
const snapshots = ['tasks', 'runs', 'bugs'];

function enforceSingleActiveRun(db) {
  const older = db.prepare(`
    WITH active AS (
      SELECT id, first_value(id) OVER (PARTITION BY task_id ORDER BY started_at DESC, rowid DESC) AS retained_id
      FROM runs WHERE ended_at IS NULL
    )
    SELECT old.id, old.task_id, old.end_reason, kept.id AS retained_id, t.status, t.realized_state,
      coalesce(kept.started_at, kept.confirmed_at, old.started_at, old.confirmed_at, t.updated_at) AS ended_at
    FROM active a JOIN runs old ON old.id=a.id JOIN runs kept ON kept.id=a.retained_id JOIN tasks t ON t.id=old.task_id
    WHERE old.id<>kept.id
  `).all();
  for (const run of older) {
    updateRow(db, 'runs', run.id, { ended_at: run.ended_at, end_reason: run.end_reason ?? 'superseded' });
    insertRow(db, 'task_events', {
      id: 'migration:duplicate-run:' + run.id, task_id: run.task_id, run_id: run.id, from_status: run.status, to_status: run.status,
      realized_state: run.realized_state, actor_kind: 'system', evidence_kind: 'worker_error', evidence_ref: run.retained_id,
      note: 'Closed an older active record during database migration.', occurred_at: run.ended_at,
    });
  }
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_runs_active_task ON runs(task_id) WHERE ended_at IS NULL');
}

function migrateSessionInputs(db) {
  const kind = `CASE WHEN kind='system_notice' AND speaker_kind='unknown' AND provenance IN ('${sessionInputSources.join("','")}')
    THEN 'session_input' ELSE kind END`;
  const columns = db.prepare('PRAGMA table_info(timeline)').all().map(({ name }) => name === 'kind' ? kind : name);
  // Keep alias and supersession references valid while replacing the table with the expanded CHECK constraint.
  db.exec(`
    ${timelineTable('timeline_v5', true)}
    CREATE TEMP TABLE saved_timeline_aliases AS SELECT id,timeline_id FROM timeline_aliases;
    DROP TABLE timeline_aliases;
    INSERT INTO timeline_v5 SELECT ${columns.join(',')} FROM timeline;
    DELETE FROM sqlite_sequence WHERE name='timeline_v5';
    INSERT INTO sqlite_sequence(name,seq) SELECT 'timeline_v5',seq FROM sqlite_sequence WHERE name='timeline';
    DROP TABLE timeline;
    ALTER TABLE timeline_v5 RENAME TO timeline;
    ${TIMELINE_INDEXES}
    ${TIMELINE_ROUNDS}
    INSERT INTO timeline_aliases SELECT id,timeline_id FROM saved_timeline_aliases;
    DROP TABLE saved_timeline_aliases;
    ${TIMELINE_TRIGGERS}
    ${indexDocumentTriggers('timeline')}
  `);
}

function migrateSearchProjections(db) {
  // CLI opens and backup rebuilds use the same persisted projections as the desktop importer.
  for (const type of ['task', 'run']) {
    db.exec(`DROP TRIGGER index_${type}_INSERT; DROP TRIGGER index_${type}_UPDATE; ${indexDocumentTriggers(type)}`);
    db.exec(indexSql(type));
  }
  db.exec(`CREATE TRIGGER IF NOT EXISTS index_run_task_title AFTER UPDATE OF title,origin_source ON tasks
    WHEN old.title IS NOT new.title OR old.origin_source IS NOT new.origin_source
    BEGIN ${indexSql('run', 'e.task_id=new.id')}; END;`);
}

const migrations = [db => {
  db.exec(SCHEMA);
  db.exec(indexTriggers());
  for (const table of [...appendOnly, ...snapshots]) {
    for (const op of appendOnly.includes(table) ? ['UPDATE', 'DELETE'] : ['DELETE']) {
      db.exec("CREATE TRIGGER protect_" + table + "_" + op + " BEFORE " + op + " ON " + table
        + " BEGIN SELECT raise(ABORT, 'memory history is append-only'); END");
    }
  }
}, db => db.exec(`
ALTER TABLE checks ADD COLUMN code_fingerprint_inferred INTEGER NOT NULL DEFAULT 0 CHECK (code_fingerprint_inferred IN (0, 1));
CREATE INDEX idx_checks_state_failed ON checks(code_fingerprint, recorded_at DESC) WHERE status IN ('fail','error');
`), db => {
  db.exec(`
    ${TIMELINE_ROUNDS}
    DROP TRIGGER protect_timeline_UPDATE;
    DROP TRIGGER protect_timeline_DELETE;
    ${TIMELINE_TRIGGERS}
    CREATE TRIGGER IF NOT EXISTS search_delete AFTER DELETE ON search_keys BEGIN
      INSERT INTO search_index(search_index,rowid,title,body,paths) VALUES('delete',old.id,old.title,old.body,old.paths);
    END;
  `);
  require('./write.cjs').repairTimelineRounds(db);
}, enforceSingleActiveRun, db => {
  migrateSessionInputs(db);
  migrateSearchProjections(db);
}];

// The last type listed marks the current shape: a table without it is rebuilt in place on the next writable open.
const RUN_FACT_TYPES = ['dispatch-input', 'control-receipt', 'intervention', 'stop', 'withdrawn', 'role-result-read', 'contracts-delivered', 'handback-state',
  'changed-files'];
const RUN_FACT_CHECK = 'type IN (' + RUN_FACT_TYPES.map(type => "'" + type + "'").join(',') + ')';
const runFactsTable = (name = 'run_facts') => `
CREATE TABLE IF NOT EXISTS ${name} (
  id TEXT PRIMARY KEY NOT NULL,
  run_id TEXT NOT NULL,
  provider_session_id TEXT,
  type TEXT NOT NULL CHECK(${RUN_FACT_CHECK}),
  message_id TEXT,
  occurred_at INTEGER,
  fact_json TEXT NOT NULL
);`;
const RUN_FACTS_INDEXES_AND_TRIGGERS = `
CREATE INDEX IF NOT EXISTS idx_run_facts_run ON run_facts(run_id, occurred_at);
CREATE INDEX IF NOT EXISTS idx_run_facts_session ON run_facts(provider_session_id, occurred_at);
CREATE INDEX IF NOT EXISTS idx_run_facts_message ON run_facts(message_id, occurred_at);
CREATE TRIGGER IF NOT EXISTS protect_run_facts_UPDATE BEFORE UPDATE ON run_facts
  BEGIN SELECT raise(ABORT, 'memory history is append-only'); END;
CREATE TRIGGER IF NOT EXISTS protect_run_facts_DELETE BEFORE DELETE ON run_facts
  BEGIN SELECT raise(ABORT, 'memory history is append-only'); END;
`;
const RUN_FACTS = runFactsTable('run_facts') + RUN_FACTS_INDEXES_AND_TRIGGERS;

// A role's steps are a rewritable view of its run, not evidence: rows are updated and merged in place and stay out of
// the text backups. run_steps_since marks when this database began keeping them, so older runs read as not kept.
const runStepsSql = at => `
CREATE TABLE IF NOT EXISTS run_steps (
  run_id TEXT NOT NULL, id TEXT NOT NULL, at INTEGER NOT NULL, ended_at INTEGER, act TEXT NOT NULL, phase TEXT, status TEXT NOT NULL,
  count INTEGER NOT NULL, area TEXT, phrase TEXT, check_json TEXT, items_json TEXT NOT NULL DEFAULT '[]', said TEXT, detail TEXT, memory_json TEXT,
  PRIMARY KEY (run_id, id)
);
CREATE INDEX IF NOT EXISTS idx_run_steps_time ON run_steps(run_id, at);
CREATE TABLE IF NOT EXISTS run_step_heads (
  run_id TEXT PRIMARY KEY NOT NULL, revision INTEGER NOT NULL, omitted INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS run_steps_since (id INTEGER PRIMARY KEY CHECK (id = 1), at INTEGER NOT NULL);
INSERT OR IGNORE INTO run_steps_since(id, at) VALUES (1, ${Math.trunc(at)});
`;

// Stage marks: the moments of a team task no other record keeps (who waited for what, when a handback was there and first read).
// Optional: a record without the table answers with gaps. Each kind is named here alone, with the codes it may carry. `first`: of
// several under one key the earliest counts; of any other kind the one stored first stays and a different one is flagged as `conflict`.
// at, until: UTC ms. parent: the letter task it belongs to ("<project id>#<number>"), or the owner's round. ref: the lead turn it came from.
const STAGE_KINDS = {
  'room-asked': {}, 'room-wait': { codes: ['queue', 'turn', 'memory', 'cpu'] }, 'room-granted': {}, 'room-cancelled': { codes: ['disconnected', 'asked-again', 'ended'] },
  'handback-ready': {}, 'handback-read': { codes: ['tool', 'notice', 'reply'], first: true },
  'letter-sent': { codes: ['task', 'change', 'word', 'report', 'question', 'objection'] }, 'letter-begun': { first: true },
  'start-asked': {}, 'start-refused': { codes: ['invalid', 'disabled', 'dependency', 'scope', 'task-busy', 'seat-full', 'launch'] },
  'lead-turn': { codes: ['completed', 'interrupted', 'failed'] },
};
const STAGE_MARKS = `
CREATE TABLE IF NOT EXISTS stage_marks (
  subject TEXT NOT NULL, kind TEXT NOT NULL, n INTEGER NOT NULL, parent TEXT, at INTEGER NOT NULL, until INTEGER, code TEXT, ref TEXT, stats TEXT,
  PRIMARY KEY (subject, kind, n)
);
CREATE INDEX IF NOT EXISTS idx_stage_marks_parent ON stage_marks(parent, at) WHERE parent IS NOT NULL;
`;

// Team memory: the drafts a role or the lead proposed and the entries the writer promoted on evidence. It is durable like
// evidence: an entry's content never changes after insert, its state changes only with the event that proves the change,
// and anchors and events are append-only. The events table is created last and marks the schema as present.
// A locked entry is the owner's: its state changes only with an owner event, and an owner event carries the proof of an IPC call.
// An anchor is the proposer's claim, fixed once the proposal is stored, or one the program appended and proved itself.
const ENTRY_CONTENT = 'id,entry_key,version,kind,task_id,title,fields_json,scope_paths_json,author_kind,author_seat,author_agent,author_model,'
  + 'author_run,provider_session_id,created_at';
const ENTRY_DOCUMENT = ['team_entries', 'e.task_id', 'e.author_seat', 'e.created_at', 'e.title', 'e.fields_json', 'e.scope_paths_json'];
const protectRows = table => ['UPDATE', 'DELETE'].map(op => `CREATE TRIGGER protect_${table}_${op} BEFORE ${op} ON ${table}
  BEGIN SELECT raise(ABORT, 'memory history is append-only'); END;`).join('\n');
const OWNER_ENTRY_EVENTS = "'owner_confirm','owner_lock','owner_unlock','owner_invalidate','owner_replace','owner_restore'";
const entryAnchorsTable = (name = 'team_entry_anchors') => `
CREATE TABLE ${name} (
  entry_id    TEXT NOT NULL REFERENCES team_entries(id),
  seq         INTEGER NOT NULL,
  anchor_type TEXT NOT NULL CHECK (anchor_type IN ('commit','check','file','run')),
  ref         TEXT NOT NULL,
  detail      TEXT,
  proven      INTEGER NOT NULL DEFAULT 0 CHECK (proven IN (0, 1)),
  origin      TEXT NOT NULL DEFAULT 'proposal' CHECK (origin IN ('proposal','program')),
  PRIMARY KEY (entry_id, seq),
  CHECK (origin = 'proposal' OR proven = 1)
);`;
const entryEventsTable = (name = 'team_entry_events') => `
CREATE TABLE ${name} (
  seq           INTEGER PRIMARY KEY AUTOINCREMENT,
  id            TEXT NOT NULL UNIQUE,
  entry_id      TEXT NOT NULL REFERENCES team_entries(id),
  from_state    TEXT,
  to_state      TEXT NOT NULL,
  actor_kind    TEXT NOT NULL CHECK (actor_kind IN ('owner','orchestrator','role','system','ci')),
  evidence_kind TEXT NOT NULL CHECK (evidence_kind IN (
                  'proposed','check_pass','review_pass','owner_confirm','superseded',
                  'owner_lock','owner_unlock','reverted','contract_changed','owner_invalidate','owner_replace',
                  'lead_keep','lead_drop','lead_same','owner_restore'
                )),
  evidence_ref  TEXT,
  occurred_at   INTEGER NOT NULL,
  note          TEXT,
  CHECK (evidence_kind NOT IN (${OWNER_ENTRY_EVENTS}) OR (actor_kind = 'owner' AND ifnull(evidence_ref, '') LIKE 'ipc:memory:entry-%')),
  CHECK (evidence_kind <> 'reverted' OR actor_kind = 'system'),
  CHECK (evidence_kind NOT IN ('lead_keep','lead_drop','lead_same') OR (actor_kind = 'orchestrator' AND evidence_ref IS NOT NULL)),
  CHECK (evidence_kind <> 'lead_drop' OR note IS NOT NULL)
);`;
// What guards the three tables beside their own checks. The upgrade of an earlier shape drops and recreates these.
const TEAM_MEMORY_GUARDS = `
CREATE TRIGGER gate_team_entries_state BEFORE UPDATE OF state, layer ON team_entries
  WHEN NOT EXISTS (SELECT 1 FROM team_entry_events e WHERE e.entry_id = old.id AND e.from_state IS old.state AND e.to_state = new.state
      AND e.seq = (SELECT max(seq) FROM team_entry_events WHERE entry_id = old.id)
      AND ('locked' NOT IN (old.state, new.state) OR e.evidence_kind IN ('owner_lock','owner_unlock','owner_replace')))
    OR (new.layer <> old.layer AND NOT (old.layer = 'task' AND new.layer = 'team' AND new.state = 'verified'))
  BEGIN SELECT raise(ABORT, 'a team memory state changes only with its evidence event'); END;
CREATE TRIGGER refuse_team_entry_anchor BEFORE INSERT ON team_entry_anchors
  WHEN EXISTS (SELECT 1 FROM team_entries WHERE id = new.ref)
  BEGIN SELECT raise(ABORT, 'an anchor cannot cite a team memory entry'); END;
CREATE TRIGGER fix_team_entry_anchors BEFORE INSERT ON team_entry_anchors
  WHEN new.origin = 'proposal' AND EXISTS (SELECT 1 FROM team_entry_events WHERE entry_id = new.entry_id)
  BEGIN SELECT raise(ABORT, 'the anchors of a stored proposal are fixed'); END;
${protectRows('team_entry_anchors')}
CREATE INDEX idx_team_entry_anchors_ref ON team_entry_anchors(anchor_type, ref);
CREATE INDEX idx_team_entry_events_entry ON team_entry_events(entry_id, seq);
CREATE UNIQUE INDEX idx_team_entry_events_owner ON team_entry_events(evidence_ref) WHERE evidence_kind = 'owner_confirm';
${protectRows('team_entry_events')}
`;
const TEAM_MEMORY = `
CREATE TABLE team_entries (
  id                  TEXT PRIMARY KEY NOT NULL,
  entry_key           TEXT NOT NULL,
  version             INTEGER NOT NULL CHECK (version >= 1),
  kind                TEXT NOT NULL CHECK (kind IN ('decision','contract','constraint','pitfall','dead_end')),
  layer               TEXT NOT NULL CHECK (layer IN ('task','team')),
  task_id             TEXT REFERENCES tasks(id),
  state               TEXT NOT NULL CHECK (state IN ('draft','verified','locked','superseded','invalidated')),
  title               TEXT NOT NULL,
  fields_json         TEXT NOT NULL,
  scope_paths_json    TEXT NOT NULL DEFAULT '[]',
  author_kind         TEXT NOT NULL CHECK (author_kind IN ('owner','orchestrator','role')),
  author_seat         TEXT,
  author_agent        TEXT,
  author_model        TEXT,
  author_run          TEXT REFERENCES runs(id),
  provider_session_id TEXT,
  created_at          INTEGER NOT NULL,
  UNIQUE (entry_key, version),
  CHECK (layer = 'team' OR task_id IS NOT NULL),
  CHECK (author_kind <> 'role' OR (task_id IS NOT NULL AND author_run IS NOT NULL)),
  CHECK (state NOT IN ('verified','locked') OR layer = 'team'),
  CHECK (state <> 'draft' OR task_id IS NULL OR layer = 'task'),
  CHECK (kind = 'decision' OR scope_paths_json <> '[]')
);
CREATE INDEX idx_team_entries_task ON team_entries(task_id, state);
CREATE INDEX idx_team_entries_state ON team_entries(state, kind);
CREATE TRIGGER protect_team_entries_DELETE BEFORE DELETE ON team_entries
  BEGIN SELECT raise(ABORT, 'memory history is append-only'); END;
CREATE TRIGGER protect_team_entries_UPDATE BEFORE UPDATE OF ${ENTRY_CONTENT} ON team_entries
  BEGIN SELECT raise(ABORT, 'memory history is append-only'); END;
${indexDocumentTriggers('entry', ENTRY_DOCUMENT)}
${entryAnchorsTable()}
${entryEventsTable()}
${TEAM_MEMORY_GUARDS}`;
// An earlier shape rebuilt in place. The release that introduced team memory had no anchor origin and no event note (first);
// the next one lacked only the event kinds of the lead's settling and the owner's restore.
const teamMemoryUpgrade = first => `
DROP TRIGGER gate_team_entries_state;
${entryAnchorsTable('team_entry_anchors_next')}
INSERT INTO team_entry_anchors_next(entry_id, seq, anchor_type, ref, detail, proven${first ? '' : ', origin'})
  SELECT entry_id, seq, anchor_type, ref, detail, proven${first ? '' : ', origin'} FROM team_entry_anchors ORDER BY rowid;
DROP TABLE team_entry_anchors;
ALTER TABLE team_entry_anchors_next RENAME TO team_entry_anchors;
${entryEventsTable('team_entry_events_next')}
INSERT INTO team_entry_events_next(seq, id, entry_id, from_state, to_state, actor_kind, evidence_kind, evidence_ref, occurred_at${first ? '' : ', note'})
  SELECT seq, id, entry_id, from_state, to_state, actor_kind, evidence_kind, evidence_ref, occurred_at${first ? '' : ', note'} FROM team_entry_events ORDER BY seq;
DROP TABLE team_entry_events;
ALTER TABLE team_entry_events_next RENAME TO team_entry_events;
${TEAM_MEMORY_GUARDS}`;

// The knowledge layer (digests, annotations, model extractions and keyed memories) is retired and its data is not kept.
// A database an older release wrote still holds these objects; their indexes and triggers go with the tables.
const KNOWLEDGE_TABLES = [
  'memory_extraction_sources', 'memory_extractions', 'consolidation_runs', 'memory_digest_sources', 'memory_digests',
  'memory_annotations', 'digest_search_index', 'extraction_search_index', 'consolidation_state', 'memory_key_edits', 'memory_key_revisions',
];
const KNOWLEDGE_OBJECTS = "'memory_key_current'," + KNOWLEDGE_TABLES.map(name => "'" + name + "'").join(',');
const hasKnowledgeLayer = db => Boolean(db.prepare('SELECT 1 FROM sqlite_schema WHERE name IN (' + KNOWLEDGE_OBJECTS + ') LIMIT 1').get());

// IF EXISTS keeps a second concurrent open harmless. Evidence tables and rules are never named here.
function dropKnowledgeLayer(db) {
  if (!hasKnowledgeLayer(db)) return;
  runInTx(db, () => {
    db.exec('DROP VIEW IF EXISTS memory_key_current');
    for (const table of KNOWLEDGE_TABLES) db.exec('DROP TABLE IF EXISTS ' + table);
  });
}

function loadSqlite(env = process.env) {
  if (env.AGENTRIX_REMOTE_ROLE_TOOLS === '1') return null;
  try { return require('node:sqlite'); } catch { return null; }
}

function isSqliteAvailable(env) {
  return Boolean(loadSqlite(env)?.DatabaseSync);
}

function memoryError(code, message) {
  return Object.assign(new Error(message), { code });
}

// The folder a repository's worktrees share, read from the files Git keeps at `.git`; null when they are not there.
function sharedGitDir(dotGit) {
  const marker = fs.statSync(dotGit, { throwIfNoEntry: false });
  if (!marker) return null;
  let gitDir = dotGit;
  if (marker.isFile()) {
    const reference = /^gitdir: ([^\r\n]+)/.exec(fs.readFileSync(dotGit, 'utf8'));
    if (!reference) return null;
    gitDir = path.resolve(path.dirname(dotGit), reference[1]);
  } else if (!marker.isDirectory()) return null;
  try {
    const common = fs.readFileSync(path.join(gitDir, 'commondir'), 'utf8').replace(/[\r\n]+$/, '');
    gitDir = path.resolve(gitDir, common);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  return fs.realpathSync.native(gitDir);
}

function sourceMemoryDirectory() {
  const checkout = path.resolve(__dirname, '../../..');
  if (/^app\.asar(?:\.unpacked)?$/i.test(path.basename(checkout))) return null;
  // Packaged helpers live under resources/integration. Only the module's own checkout can supply its .git.
  const common = sharedGitDir(path.join(checkout, '.git'));
  return common && path.join(common, 'agentrix');
}

// What `git rev-parse` says of a folder, without starting Git: the shared Git folder and the work tree, neither outside a
// repository. null when only Git can tell: a repository of its own shape or settings, a `.git` that is not one, a folder
// that cannot be read.
function gitFoldersFromFiles(cwd) {
  if (process.env.GIT_CEILING_DIRECTORIES) return null;
  const kind = (...parts) => {
    const info = fs.statSync(path.join(...parts), { throwIfNoEntry: false });
    return info && (info.isDirectory() ? 'folder' : info.size ? 'file' : 'empty');
  };
  try {
    for (let root = fs.realpathSync.native(cwd), parent; ; root = parent) {
      if (kind(root, '.git')) {
        const common = sharedGitDir(path.join(root, '.git'));
        const whole = common && kind(common, 'HEAD') === 'file' && kind(common, 'objects') === 'folder' && kind(common, 'refs') === 'folder';
        const own = whole && /^\s*(?:bare\b(?!\s*=\s*false\s*$)|worktree\s*=|worktreeConfig\b|\[include)/im.test(fs.readFileSync(path.join(common, 'config'), 'utf8'));
        return whole && !own ? { common, root } : null;
      }
      if (kind(root, 'HEAD') && kind(root, 'objects')) return null;
      parent = path.dirname(root);
      if (parent === root) return {};
    }
  } catch { return null; }
}

function isSelfMemoryPath(filename, directory) {
  const relative = path.relative(directory, filename);
  return relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
}

function physicalPath(filename, linksLeft = 40) {
  try { return fs.realpathSync.native(filename); }
  catch (error) {
    // A new database may be missing while an ancestor, or the file itself, is a symlink.
    if (error.code !== 'ENOENT' || !linksLeft) throw error;
    const parent = path.dirname(filename);
    if (parent === filename) return filename;
    if (fs.lstatSync(filename, { throwIfNoEntry: false })?.isSymbolicLink()) {
      const target = fs.readlinkSync(filename);
      return physicalPath(path.isAbsolute(target) ? target : path.join(physicalPath(parent), target), linksLeft - 1);
    }
    return path.join(physicalPath(parent), path.basename(filename));
  }
}

let selfMemoryDirectory;
function guardSelfMemoryPath(filename) {
  if (filename === ':memory:' || process.env.AGENTRIX_ALLOW_SELF_MEMORY === '1') return false;
  if (selfMemoryDirectory === undefined) selfMemoryDirectory = sourceMemoryDirectory();
  return Boolean(selfMemoryDirectory && (isSelfMemoryPath(filename, selfMemoryDirectory)
    || isSelfMemoryPath(physicalPath(filename), selfMemoryDirectory)));
}

// Write folders proven outside the source checkout, by the identity of the folder itself, so a write resolves the physical
// path once per folder. A path not yet created, a link, or a folder replaced since (by a link or another folder) is checked again.
const verifiedWriteDirs = new Map();
function checkSelfMemoryWrite(dir) {
  const info = fs.lstatSync(dir, { bigint: true, throwIfNoEntry: false });
  const identity = info?.isDirectory() ? info.dev + ':' + info.ino : null;
  if (identity && verifiedWriteDirs.get(dir) === identity) return;
  if (guardSelfMemoryPath(dir)) throw memoryError(SELF_MEMORY_GUARD, 'Source checkout memory requires AGENTRIX_ALLOW_SELF_MEMORY=1');
  if (!identity || process.env.AGENTRIX_ALLOW_SELF_MEMORY === '1') return;
  if (verifiedWriteDirs.size >= 64) verifiedWriteDirs.clear();
  verifiedWriteDirs.set(dir, identity);
}

function keepStandalonePrivate(common) {
  const exclude = path.join(common, 'info', 'exclude');
  let text = '';
  try { text = fs.readFileSync(exclude, 'utf8'); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  const rules = ['memory.db', 'memory.db-wal', 'memory.db-shm', 'memory.db.recovering', 'db-init.lock*', 'pending-writes/', 'recovery-writes/', 'backups/'];
  const existing = text.split(/\r?\n/);
  const missing = rules.map(item => '/.agentrix/' + item).filter(rule => !existing.includes(rule));
  if (!missing.length) return;
  fs.mkdirSync(path.dirname(exclude), { recursive: true });
  fs.appendFileSync(exclude, '\n' + missing.join('\n') + '\n', { mode: 0o600 });
}

// `fromFiles`: a reader on the window's main process, which starting Git would hold for some 30 ms, reads the place from Git's files.
function resolveDbPath(cwd, { userData, sshFolder, create = false, canWrite, fromFiles = false } = {}) {
  const remote = sshFolder || (/^ssh:\/\//.test(cwd) ? cwd : null);
  if (remote) {
    if (!userData) return null;
    const key = createHash('sha1').update(remote).digest('hex').slice(0, 20);
    const dir = path.join(userData, 'memory-db');
    const dbPath = path.join(dir, key + '.db');
    if (create && !guardSelfMemoryPath(dbPath)) {
      if (canWrite && !canWrite(dir)) return null;
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    }
    return { dbPath, dir, isGit: false };
  }
  const read = fromFiles ? gitFoldersFromFiles(cwd) : null;
  let { common, root } = read ?? {};
  if (!read) try {
    [common, root] = execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir', '--show-toplevel'], {
      ...gitExecOptions({ LC_ALL: 'C' }), cwd, stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 5_000, // A write that comes while the place is unknown is lost, so a slow Git gets longer here than for the checks below.
    }).replace(/\r?\n$/, '').split(/\r?\n/);
    if (!common || !root) return null;
  } catch (error) {
    if (error.code || error.signal || error.killed || !/not a git repository|gitfile does not point to a valid/.test(String(error.stderr || ''))) return null;
  }
  const teamDir = common && path.join(common, 'agentrix');
  const teamDb = teamDir && path.join(teamDir, 'memory.db');
  // Resolve a source checkout to the guarded path without probing files in its record directory.
  if (teamDb && guardSelfMemoryPath(teamDb)) return { dbPath: teamDb, dir: teamDir, isGit: true, teamDir, gitRoot: root };
  const primary = path.resolve(path.basename(common ?? '') === '.git' ? path.dirname(common) : root ?? cwd, '.agentrix');
  const wasStandalone = common && (fs.existsSync(path.join(primary, 'memory.db')) || hasPending(primary));
  const dir = wasStandalone && !fs.existsSync(teamDb) ? primary : teamDir ?? primary;
  const dbPath = path.join(dir, 'memory.db');
  if (create && !guardSelfMemoryPath(dbPath)) {
    if (canWrite && (!canWrite(dir) || wasStandalone && !canWrite(common))) return null;
    if (wasStandalone) keepStandalonePrivate(common);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  return { dbPath, dir, isGit: Boolean(common), teamDir, gitRoot: root };
}

const STRIPPED_GIT_ENV = /^GIT_(DIR|WORK_TREE|INDEX_FILE|COMMON_DIR|NAMESPACE|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES)$/i;

function gitExecEnv(extra = {}) {
  const env = { ...process.env, GIT_NO_LAZY_FETCH: '1', GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0', ...extra };
  for (const key of Object.keys(env)) if (STRIPPED_GIT_ENV.test(key)) delete env[key];
  return env;
}

function gitExecOptions(extraEnv) {
  return { env: gitExecEnv(extraEnv), encoding: 'utf8', windowsHide: true, timeout: 2_000, stdio: ['ignore', 'pipe', 'ignore'] };
}

function resolveGitDir(db) {
  if (!db?.dbPath || db.dbPath === ':memory:') return null;
  const dir = path.dirname(db.dbPath);
  const gitLocation = path.basename(dir) === 'agentrix' ? path.dirname(dir)
    : path.basename(dir) === '.agentrix' ? path.join(path.dirname(dir), '.git') : null;
  if (!gitLocation || !fs.existsSync(gitLocation)) return null;
  try {
    return fs.statSync(gitLocation).isDirectory() ? gitLocation
      : execFileSync('git', ['rev-parse', '--resolve-git-dir', gitLocation], gitExecOptions()).trim();
  } catch { return null; }
}

function currentRepoHead(db) {
  const gitDir = resolveGitDir(db);
  if (!gitDir) return null;
  try {
    const sha = execFileSync('git', ['--git-dir', gitDir, 'rev-parse', '--verify', '--quiet', 'HEAD^{commit}'], gitExecOptions()).trim().toLowerCase();
    return FULL_COMMIT_ID.test(sha) ? sha : null;
  } catch { return null; }
}

function isCommitAncestor(db, ancestor, descendant) {
  if (!FULL_COMMIT_ID.test(ancestor || '') || !FULL_COMMIT_ID.test(descendant || '')) return false;
  const gitDir = resolveGitDir(db);
  if (!gitDir) return false;
  try {
    execFileSync('git', ['--git-dir', gitDir, 'merge-base', '--is-ancestor', ancestor, descendant], gitExecOptions());
    return true;
  } catch { return false; }
}

function commitExists(db, sha) {
  const gitDir = FULL_COMMIT_ID.test(sha || '') && resolveGitDir(db);
  if (!gitDir) return false;
  try {
    execFileSync('git', ['--git-dir', gitDir, 'cat-file', '-e', sha + '^{commit}'], gitExecOptions());
    return true;
  } catch { return false; }
}

function resolveCommitId(db, value) {
  if (typeof value !== 'string') return value;
  if (FULL_COMMIT_ID.test(value)) return value.toLowerCase();
  if (!/^[a-f\d]{4,63}$/i.test(value)) return value;
  const gitDir = resolveGitDir(db);
  if (!gitDir) return value;
  const options = gitExecOptions();
  try {
    const [match, ...others] = execFileSync('git', ['--git-dir', gitDir, 'rev-parse', '--disambiguate=' + value.toLowerCase()], options).trim().split(/\s+/);
    if (!FULL_COMMIT_ID.test(match) || others.length) return value;
    // Tags can peel to a commit too. Require Git to resolve the original object itself as a commit.
    const commit = execFileSync('git', ['--git-dir', gitDir, 'rev-parse', '--verify', match + '^{commit}'], options).trim();
    return commit === match ? match : value;
  } catch { return value; }
}

function clearDeadLock(lock) {
  try {
    const owners = fs.readdirSync(lock);
    if (!owners.length) { fs.rmdirSync(lock); return; }
    if (owners.length !== 1) return;
    const match = /^(\d+)-[a-f0-9-]{36}$/.exec(owners[0]);
    if (!match) return;
    try { process.kill(Number(match[1]), 0); return; } catch (error) {
      if (error.code !== 'ESRCH') return;
    }
    fs.unlinkSync(path.join(lock, owners[0]));
    fs.rmdirSync(lock);
  } catch (error) {
    if (!LOCK_RETRY.has(error.code)) throw error;
  }
}

function acquireInitLock(dir, { waitForLock = true } = {}) {
  checkSelfMemoryWrite(dir);
  const lock = path.join(dir, 'db-init.lock');
  const owner = process.pid + '-' + randomUUID();
  const temporary = lock + '.' + owner;
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(temporary, { mode: 0o700 });
  try {
    fs.closeSync(fs.openSync(path.join(temporary, owner), 'wx', 0o600));
    const deadline = Date.now() + 15_000;
    for (;;) {
      try { fs.renameSync(temporary, lock); break; } catch (error) {
        if (!LOCK_RETRY.has(error.code)) throw error;
        clearDeadLock(lock);
        if (!waitForLock || Date.now() >= deadline) throw memoryError('EBUSY', 'Memory database initialization is busy');
        wait(25);
      }
    }
  } finally {
    if (fs.existsSync(temporary)) {
      fs.rmSync(path.join(temporary, owner), { force: true });
      fs.rmdirSync(temporary);
    }
  }
  return () => {
    try { fs.unlinkSync(path.join(lock, owner)); } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    try { fs.rmdirSync(lock); } catch (error) {
      if (!LOCK_RETRY.has(error.code)) throw error;
    }
  };
}

function runInTx(db, fn) {
  if (db.isTransaction) return fn();
  for (let attempt = 0; ; attempt++) {
    try {
      db.exec('BEGIN IMMEDIATE');
      let result;
      try {
        if (db.fileIdentity) verifyLocation(db);
        result = fn();
        if (typeof result?.then === 'function') throw new TypeError('Memory transactions must be synchronous');
        db.exec('COMMIT');
      } catch (error) {
        if (db.isTransaction) db.exec('ROLLBACK');
        throw error;
      }
      return result;
    } catch (error) {
      if (!isBusy(error) || db.waitForLock === false || attempt >= 6) throw error;
      const delay = 25 * 2 ** attempt;
      wait(delay + Math.floor(Math.random() * delay / 4));
    }
  }
}

function schemaVersion(db) {
  const version = db.prepare('PRAGMA user_version').get().user_version;
  if (version > SCHEMA_VERSION) {
    throw memoryError('memory.unsupported_schema_version', 'Unsupported memory database schema version: ' + version);
  }
  return version;
}

function migrationBackup(sqlite, dbPath, backupDir, version, waitForLock) {
  fs.mkdirSync(backupDir, { recursive: true, mode: 0o700 });
  const target = path.join(backupDir, 'memory.v' + version + '.pre-migrate.db');
  if (fs.existsSync(target)) return;
  const temporary = target + '.' + randomUUID() + '.tmp';
  const source = connectDb(sqlite, dbPath, true, waitForLock);
  try {
    // The migration holds the write lock. A separate reader can still snapshot the last committed WAL state.
    source.exec('PRAGMA synchronous = FULL');
    source.prepare('VACUUM INTO ?').run(temporary);
    fs.renameSync(temporary, target);
  } finally {
    source.close();
    fs.rmSync(temporary, { force: true });
  }
}

function setLockWait(db, waitForLock) {
  db.exec('PRAGMA busy_timeout = ' + (waitForLock ? BUSY_TIMEOUT : 0));
  db.waitForLock = waitForLock;
}

function waitForMemoryWrite(db, action, limit = BUSY_TIMEOUT) {
  if (db.waitForLock !== false) return action();
  // Give these synchronous operations SQLite's bounded wait without changing the shared connection's retry policy.
  db.exec('PRAGMA busy_timeout = ' + limit);
  try { return action(); }
  finally { db.exec('PRAGMA busy_timeout = 0'); }
}

function connectDb(sqlite, dbPath, readOnly, waitForLock) {
  const db = new sqlite.DatabaseSync(dbPath, { readOnly, timeout: waitForLock ? BUSY_TIMEOUT : 0 });
  try { setLockWait(db, waitForLock); }
  catch (error) { db.close(); throw error; }
  return db;
}

function configureWritableDb(db) {
  if (db.prepare('PRAGMA journal_mode').get().journal_mode !== 'wal' && db.prepare('PRAGMA journal_mode = WAL').get().journal_mode !== 'wal') {
    throw memoryError('EBUSY', 'Memory database could not switch to WAL');
  }
  db.exec('PRAGMA synchronous = FULL');
}

function migrate(db, version) {
  for (let index = version; index < SCHEMA_VERSION; index++) migrations[index](db);
  db.exec('PRAGMA user_version = ' + SCHEMA_VERSION);
}

function initialize(sqlite, dbPath, dir, backupDir, waitForLock) {
  const unlock = acquireInitLock(dir, { waitForLock });
  try {
    const db = connectDb(sqlite, dbPath, false, waitForLock);
    try {
      const version = schemaVersion(db);
      if (version >= SCHEMA_VERSION) return;
      configureWritableDb(db);
      runInTx(db, () => {
        if (version > 0) migrationBackup(sqlite, dbPath, backupDir ?? path.join(dir, 'backups'), version, waitForLock);
        migrate(db, version);
      });
    } finally { db.close(); }
  } finally { unlock(); }
}

function quickCheck(db) {
  const check = db.prepare('PRAGMA quick_check(1)').get()?.quick_check;
  if (check !== 'ok') throw Object.assign(memoryError('memory.db_corrupt', 'Memory database quick check failed'), { errcode: 11 });
}

function unavailable(dbPath, reason, error) {
  return { available: false, dbPath, dir: path.dirname(dbPath), reason, error, close() {} };
}

const defaultSpoolDir = dbPath => dbPath === ':memory:' ? null : path.basename(dbPath) === 'memory.db'
  ? path.dirname(dbPath) : path.join(path.dirname(dbPath), path.parse(dbPath).name);
const recoveryMarkerOf = dbPath => dbPath + '.recovering';

function verifyLocation(db) {
  const previous = db.fileIdentity;
  const current = fs.statSync(db.dbPath, { bigint: true, throwIfNoEntry: false });
  if (!current || current.dev !== previous.dev || current.ino !== previous.ino || fs.existsSync(recoveryMarkerOf(db.dbPath))) {
    throw Object.assign(memoryError('memory.db_replaced', 'Memory database changed on disk; reopen it'), { errcode: 8 });
  }
}

function openMemoryDb(dbPath, {
  readOnly = false, env = process.env, quickCheck: verify = false, spoolDir = defaultSpoolDir(dbPath),
  backupDir = spoolDir && path.join(spoolDir, 'backups'), drain = true, inspectRecovery = false, waitForLock = true,
} = {}) {
  const unavailableAt = (reason, error) => ({ ...unavailable(dbPath, reason, error), spoolDir, backupDir });
  let db;
  try {
    if (guardSelfMemoryPath(dbPath)) return unavailableAt(SELF_MEMORY_GUARD);
    const sqlite = loadSqlite(env);
    if (!sqlite) return unavailableAt(env.AGENTRIX_REMOTE_ROLE_TOOLS === '1' ? 'ssh_memory_on_desktop' : 'node_sqlite_unavailable');
    if (dbPath === ':memory:') {
      db = new sqlite.DatabaseSync(dbPath);
      runInTx(db, () => {
        migrate(db, 0);
        installRunDelivery(db);
        db.exec(RUN_FACTS + runStepsSql(Date.now()) + STAGE_MARKS + TEAM_MEMORY);
      });
      return Object.assign(db, { available: true, dbPath, dir: spoolDir, readOnly, spoolDir, backupDir, db });
    }
    if (!inspectRecovery && fs.existsSync(recoveryMarkerOf(dbPath))) return unavailableAt('memory_db_corrupt');
    const existing = fs.existsSync(dbPath);
    if (!existing) {
      if (readOnly) return unavailableAt('memory_db_missing');
      initialize(sqlite, dbPath, path.dirname(dbPath), backupDir, waitForLock);
    }
    db = connectDb(sqlite, dbPath, readOnly, waitForLock);
    if (schemaVersion(db) < SCHEMA_VERSION) {
      db.close(); db = null;
      if (readOnly) return unavailableAt('memory_schema_initializing');
      initialize(sqlite, dbPath, path.dirname(dbPath), backupDir, waitForLock);
      db = connectDb(sqlite, dbPath, false, waitForLock);
    }
    db.exec('PRAGMA foreign_keys = ON; PRAGMA temp_store = MEMORY; PRAGMA wal_autocheckpoint = 1000');
    if (!readOnly) configureWritableDb(db);
    const fileIdentity = fs.statSync(dbPath, { bigint: true });
    if (verify === true) quickCheck(db);
    else if (typeof verify === 'function') verify(db, fileIdentity);
    Object.assign(db, { available: true, dbPath, dir: path.dirname(dbPath), readOnly, backupDir, spoolDir, fileIdentity, db });
    if (!readOnly) ensureRunFactsSchema(db);
    if (!readOnly && !hasRunDelivery(db)) runInTx(db, () => { if (!hasRunDelivery(db)) installRunDelivery(db); });
    if (!readOnly) ensureRunStepSchema(db);
    if (!readOnly) ensureTeamMemorySchema(db);
    if (!readOnly) ensureStageMarksSchema(db, waitForLock);
    if (!readOnly) dropKnowledgeLayer(db);
    if (!readOnly && existing) {
      const writer = require('./write.cjs');
      db.repairedInputs = writer.repairClaudeBackfills(db);
      db.repairedReplies = writer.repairTranscriptReplies(db);
      db.repairedStale = repairStaleRecords(db);
    }
    if (!readOnly && drain && spoolDir && hasQueuedWrites(spoolDir)) {
      const { applySpoolOperation } = require('./write.cjs');
      db.spoolResult = drainSpool(db, spoolDir, (op, payload) => applySpoolOperation(db, op, payload));
    }
    return db;
  } catch (error) {
    db?.close();
    if (error.code === 'memory.unsupported_schema_version') return unavailableAt('memory_unsupported_schema_version', error);
    if (!isStorageError(error)) throw error;
    return unavailableAt(isCorruption(error) ? 'memory_db_corrupt' : 'memory_db_unavailable', error);
  }
}

function isUnavailable(db) {
  return !db || db.available === false;
}

const hasTable = (db, name) => Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(name));
const hasRunFacts = db => hasTable(db, 'run_facts');
const tableSql = (db, name) => db.prepare("SELECT sql FROM sqlite_schema WHERE type='table' AND name=?").get(name)?.sql ?? '';
const hasCurrentRunFacts = db => tableSql(db, 'run_facts').includes("'" + RUN_FACT_TYPES.at(-1) + "'");
function ensureRunFactsSchema(db) {
  if (hasRunFacts(db) && hasCurrentRunFacts(db)) return;
  runInTx(db, () => {
    if (!hasRunFacts(db)) { db.exec(RUN_FACTS); return; }
    if (hasCurrentRunFacts(db)) return;
    db.exec(`
      ${runFactsTable('run_facts_next')}
      INSERT INTO run_facts_next(id, run_id, provider_session_id, type, message_id, occurred_at, fact_json)
        SELECT id, run_id, provider_session_id, type, message_id, occurred_at, fact_json FROM run_facts ORDER BY rowid;
      DROP TABLE run_facts;
      ALTER TABLE run_facts_next RENAME TO run_facts;
      ${RUN_FACTS_INDEXES_AND_TRIGGERS}
    `);
  });
}
const hasRunDelivery = db => !!db.prepare("SELECT 1 FROM pragma_table_info('runs') WHERE name='helper_pid'").get();
function installRunDelivery(db) {
  if (!db.prepare("SELECT 1 FROM pragma_table_info('runs') WHERE name='lead_id'").get()) db.exec(`ALTER TABLE runs ADD COLUMN lead_id TEXT CHECK (lead_id IS NULL OR length(lead_id)=64);
    ALTER TABLE runs ADD COLUMN end_detail TEXT;
    ALTER TABLE runs ADD COLUMN pending_handback_json TEXT;
    ALTER TABLE runs ADD COLUMN stopped_by TEXT CHECK (stopped_by IN ('lead','owner'));`);
  db.exec('ALTER TABLE runs ADD COLUMN helper_pid INTEGER CHECK (helper_pid > 0)');
}
// The marker is created last in the same transaction as the step tables.
const hasRunSteps = db => hasTable(db, 'run_steps_since');
const hasRunStepMemory = db => Boolean(db.prepare("SELECT 1 FROM pragma_table_info('run_steps') WHERE name='memory_json'").get());
function ensureRunStepSchema(db) {
  if (hasRunSteps(db) && hasRunStepMemory(db)) return;
  runInTx(db, () => {
    if (!hasRunSteps(db)) db.exec(runStepsSql(Date.now()));
    // The check under the write lock lets concurrent opens upgrade the same database once.
    if (!hasRunStepMemory(db)) db.exec('ALTER TABLE run_steps ADD COLUMN memory_json TEXT');
  });
}
const hasStageMarks = db => hasTable(db, 'stage_marks');
// The marks are optional: a record that is busy or whose disk is full gets the table at a later open, and this one neither waits nor fails for it.
function ensureStageMarksSchema(db, waitForLock) {
  if (hasStageMarks(db)) return;
  setLockWait(db, false);
  try { runInTx(db, () => db.exec(STAGE_MARKS)); }
  catch (error) { if (!isStorageError(error) || isCorruption(error)) throw error; }
  finally { setLockWait(db, waitForLock); }
}
const hasTeamEntries = db => hasTable(db, 'team_entry_events');
const teamEventsHold = (db, kind) => tableSql(db, 'team_entry_events').includes("'" + kind + "'");
const hasCurrentTeamMemory = db => teamEventsHold(db, 'owner_restore');
function ensureTeamMemorySchema(db) {
  if (hasTeamEntries(db) && hasCurrentTeamMemory(db)) return;
  // The checks under the write lock let concurrent opens add or upgrade the tables once.
  runInTx(db, () => {
    if (!hasTeamEntries(db)) db.exec(TEAM_MEMORY);
    else if (!hasCurrentTeamMemory(db)) db.exec(teamMemoryUpgrade(!teamEventsHold(db, 'owner_replace')));
  });
}

function syncDirectory(dir) {
  if (process.platform === 'win32') return;
  const fd = fs.openSync(dir, 'r');
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

let lastSpoolTime = 0, spoolSequence = 0;
function inWriteDirectory(folder, write) {
  try { return write(); }
  catch (error) {
    if (error.code !== 'ENOENT') throw error;
    fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
    return write();
  }
}

function spoolName(id) {
  // Keep dependent writes in order even when one process queues several in the same millisecond.
  const at = Math.max(Date.now(), lastSpoolTime);
  spoolSequence = at === lastSpoolTime ? spoolSequence + 1 : 0;
  lastSpoolTime = at;
  return String(at).padStart(13, '0') + '-' + process.pid + '-' + String(spoolSequence).padStart(8, '0') + '-' + id + '.json';
}

// Writes a whole queue entry under a temporary name and flushes it.
function writeFlushed(folder, temporary, op, payload, id) {
  try {
    const fd = inWriteDirectory(folder, () => fs.openSync(temporary, 'wx', 0o600));
    try {
      fs.writeFileSync(fd, JSON.stringify({ version: 1, id, op, payload }) + '\n');
      fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
  } catch (error) {
    fs.rmSync(temporary, { force: true });
    throw error;
  }
}

// A write that could not commit waits in pending-writes/ for a replay.
function spoolWrite(dir, op, payload, id = randomUUID()) {
  checkSelfMemoryWrite(dir);
  const folder = path.join(dir, 'pending-writes'), file = path.join(folder, spoolName(id)), temporary = file + '.' + randomUUID() + '.tmp';
  writeFlushed(folder, temporary, op, payload, id);
  try { fs.renameSync(temporary, file); }
  catch (error) {
    fs.rmSync(temporary, { force: true });
    throw error;
  }
  syncDirectory(folder);
  return file;
}

// The recovery receipt of a write that commits goes straight to recovery-writes/, where a rebuild replays it and the backup
// prunes it. It is written and flushed before the write lock is taken; inside the transaction it is only renamed to the
// sequence the write commits with, so no commit stands without its receipt.
function prepareReceipt(dir, op, payload) {
  checkSelfMemoryWrite(dir);
  const folder = path.join(dir, 'recovery-writes'), name = spoolName(payload.id);
  const receipt = { folder, name, temporary: path.join(folder, name + '.' + randomUUID() + '.tmp'), file: null };
  writeFlushed(folder, receipt.temporary, op, payload, payload.id);
  return receipt;
}

function publishReceipt(receipt, seq) {
  const file = path.join(receipt.folder, String(seq).padStart(16, '0') + '-' + receipt.name);
  fs.renameSync(receipt.temporary, file);
  receipt.file = file;
}

// After the transaction: a committed receipt is made durable in its folder; one whose write rolled back is removed, and the
// caller queues the write in pending-writes/ as any write that could not commit.
function settleReceipt(receipt, committed) {
  if (!receipt) return;
  try {
    if (committed) syncDirectory(receipt.folder);
    else for (const file of [receipt.temporary, receipt.file]) if (file) fs.rmSync(file, { force: true });
  } catch { /* A leftover temporary is never replayed; a leftover receipt replays once by its write ID. */ }
}

function filesIn(dir) {
  try { return fs.readdirSync(dir, { withFileTypes: true }).filter(item => item.isFile() && item.name.endsWith('.json')).map(item => item.name).sort(); }
  catch (error) { if (error.code === 'ENOENT') return []; throw error; }
}

function hasPending(dir) {
  try { return filesIn(path.join(dir, 'pending-writes')).length > 0; } catch { return false; }
}

const quarantinedWrites = dir => path.join(dir, 'quarantined-writes');
const recoveryOrphans = dir => path.join(dir, 'recovery-writes', 'orphaned');
function hasQueuedWrites(dir) {
  if (hasPending(dir)) return true;
  try { return filesIn(recoveryOrphans(dir)).length > 0; } catch { return true; }
}
const allowMissingTimelineRun = Symbol('allowMissingTimelineRun');
const replayingTimeline = Symbol('replayingTimeline');
const replayingHandback = Symbol('replayingHandback');
const replayingProgress = Symbol('replayingProgress');

function rememberWrite(db, id) {
  const inserted = rowStatement(db, 'INSERT INTO memory_writes(id) VALUES (?) ON CONFLICT(id) DO NOTHING RETURNING seq').get(id);
  return inserted?.seq ?? rowStatement(db, 'SELECT seq FROM memory_writes WHERE id=?').get(id).seq;
}

function archiveWrite(dir, file, seq) {
  try {
    const folder = path.join(dir, 'recovery-writes');
    const original = path.dirname(file) === recoveryOrphans(dir) ? path.basename(file).replace(/^\d{16}-/, '') : path.basename(file);
    const name = String(seq).padStart(16, '0') + '-' + original;
    inWriteDirectory(folder, () => fs.renameSync(file, path.join(folder, name)));
    syncDirectory(folder);
    syncDirectory(path.dirname(file));
  } catch {
    // A committed write may stay in pending-writes. Its receipt makes a retry harmless.
  }
}

function readSpoolItem(file) {
  const contents = fs.readFileSync(file);
  if (!isUtf8(contents)) throw memoryError('memory.invalid_spool', 'Invalid encoding in memory spool entry');
  let item;
  try { item = JSON.parse(contents.toString('utf8')); } catch { throw memoryError('memory.invalid_spool', 'Malformed memory spool entry'); }
  if (item?.version !== 1 || typeof item.id !== 'string' || !item.id || typeof item.op !== 'string') {
    throw memoryError('memory.invalid_spool', 'Invalid memory spool entry');
  }
  return item;
}

function quarantineSpoolFile(dir, file, code) {
  const folder = quarantinedWrites(dir);
  fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
  fs.renameSync(file, path.join(folder, path.basename(file, '.json') + '-' + code + '-' + randomUUID() + '.json'));
  syncDirectory(folder);
  syncDirectory(path.dirname(file));
}

function quarantineReason(error, settling, archive) {
  const { code } = error;
  return ['memory.invalid_spool', 'memory.invalid_input', 'memory.invalid_path', 'memory.test_fixture'].includes(code)
    || archive && ['memory.conflicting_record', 'memory.run_already_finalized'].includes(code) || settling && code === 'task_missing';
}

function rejectRecoveryFixture({ op, payload }, orphaned) {
  if (op !== 'appendTimeline') return;
  const row = payload?.args?.[0], fields = row?.metadata ?? {};
  let metadata = fields;
  try { if (typeof row?.metadata_json === 'string') metadata = JSON.parse(row.metadata_json); }
  catch { throw memoryError('memory.invalid_spool', 'Invalid timeline metadata'); }
  if (metadata?.testFixture === true || orphaned && metadata?.terminalId === 'pane') {
    throw memoryError('memory.test_fixture', 'Test evidence cannot be recovered into project memory');
  }
}

function replayFiles(db, dir, folders, apply, { archive = false, quarantine = false, settleMissing = false } = {}) {
  let files = [], inaccessible = 0;
  const result = { applied: 0, failed: 0 }, orphaned = recoveryOrphans(dir);
  for (const folder of folders) {
    try { files = files.concat(filesIn(folder).map(name => ({ folder, name }))); }
    catch (error) {
      // POSIX reports ENOTDIR for an absent orphan folder when the archive path is blocked by a file.
      if (folder === orphaned && error.code === 'ENOTDIR' && !fs.existsSync(folder)) continue;
      inaccessible++;
      result.unreadable = true;
      if (folder === orphaned) result.orphanedFailed = true;
    }
  }
  files.sort((left, right) => left.name < right.name ? -1 : Number(left.name > right.name));
  let settling = false;
  do {
    const failed = [];
    for (const [index, { folder, name }] of files.entries()) {
      const file = path.join(folder, name);
      let item;
      try {
        item = readSpoolItem(file);
        const { seq, applied } = runInTx(db, () => {
          const known = db.prepare('SELECT seq FROM memory_writes WHERE id=?').get(item.id);
          if (known) return { seq: known.seq, applied: false };
          rejectRecoveryFixture(item, folder === orphaned);
          const payload = item.op === 'appendTimeline' ? { ...item.payload, [replayingTimeline]: true, [allowMissingTimelineRun]: settling }
            : item.op === 'finalizeRun' ? { ...item.payload, [replayingHandback]: true }
            : item.op === 'updateMyTask' ? { ...item.payload, [replayingProgress]: true } : item.payload;
          apply(item.op, payload);
          return { seq: rememberWrite(db, item.id), applied: true };
        });
        if (archive) archiveWrite(dir, file, seq);
        if (applied) result.applied++;
      } catch (error) {
        if (isBusy(error) || error.code === 'EBUSY') {
          result.failed = inaccessible + failed.length + files.length - index;
          return result;
        }
        if (quarantine && quarantineReason(error, settling, archive)) {
          try {
            quarantineSpoolFile(dir, file, error.code);
            result.quarantined = (result.quarantined ?? 0) + 1;
            (result.quarantineReasons ??= new Set()).add(error.code);
            continue;
          } catch (moveError) { if (moveError.code === 'ENOENT' && !fs.existsSync(file)) continue; }
        }
        if (error.code !== 'ENOENT') failed.push({ folder, name, error, op: item?.op });
      }
    }
    result.failed = inaccessible + failed.length;
    if (failed.length >= files.length) {
      const missing = failed.some(({ error }) => ['memory.run_link_pending', 'task_missing'].includes(error.code));
      const unresolvedDependencies = failed.some(({ error, op }) => !op || op === 'createRun' || isStorageError(error));
      if (!settling && settleMissing && missing && !inaccessible && !unresolvedDependencies) {
        settling = true;
        files = failed;
        continue;
      }
      if (failed.some(({ error }) => isCorruption(error))) result.corrupt = true;
      if (failed.some(({ error }) => error.code === 'memory.db_replaced')) result.replaced = true;
      if (failed.some(({ error }) => !isStorageError(error))) result.unreadable = true;
      if (failed.some(({ folder }) => folder === orphaned)) result.orphanedFailed = true;
      break;
    }
    files = failed;
  } while (files.length > 0);
  return result;
}

function drainSpool(db, dir, apply, { archive = true } = {}) {
  if (isUnavailable(db)) return { applied: 0, failed: 0 };
  // A rebuild can still import dependencies before the live database acknowledges pending files.
  const pending = path.join(dir, 'pending-writes');
  const folders = archive ? [pending, recoveryOrphans(dir)] : [pending];
  const result = replayFiles(db, dir, folders, apply, { archive, quarantine: true, settleMissing: archive });
  if (result.applied >= 100) checkpointMemoryWal(db);
  return result;
}

function replayRecoveryWrites(db, dir, apply) {
  return replayFiles(db, dir, [path.join(dir, 'recovery-writes'), recoveryOrphans(dir)], apply, { settleMissing: true });
}

function checkpointMemoryWal(db) {
  if (isUnavailable(db) || db.readOnly || !db.isOpen || db.isTransaction || db.dbPath === ':memory:') return;
  try {
    const wal = fs.statSync(db.dbPath + '-wal', { throwIfNoEntry: false });
    if (!wal || wal.size < WAL_TRUNCATE_BYTES) return;
    const { timeout } = db.prepare('PRAGMA busy_timeout').get();
    db.exec('PRAGMA busy_timeout=0');
    try { db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get(); }
    finally { db.exec('PRAGMA busy_timeout=' + timeout); }
  } catch (error) {
    if (!isStorageError(error)) throw error;
  }
}

const bytes = text => Buffer.byteLength(text, 'utf8');

function prefixBytes(text, max) {
  const buf = Buffer.from(text);
  if (buf.length <= max) return text;
  let end = Math.max(0, max);
  while (end > 0 && (buf[end] & 0xc0) === 0x80) end--;
  return buf.subarray(0, end).toString('utf8');
}

const rowStatements = new WeakMap();

function rowStatement(db, sql) {
  let statements = rowStatements.get(db);
  if (!statements) { statements = new Map(); rowStatements.set(db, statements); }
  if (!statements.has(sql)) {
    if (statements.size >= 100) statements.delete(statements.keys().next().value);
    statements.set(sql, db.prepare(sql));
  }
  return statements.get(sql);
}

function batchChangedPaths(db, fn) {
  db.exec("INSERT INTO meta(key,value,updated_at) VALUES('memory.defer_changed_paths','1',0)");
  const changed = new Set();
  fn(changed);
  const update = db.prepare(indexSql('change', 'e.id=?'));
  for (const id of changed) update.run(id);
  db.exec("DELETE FROM meta WHERE key='memory.defer_changed_paths'");
}

function insertRow(db, table, row, { duplicate = false } = {}) {
  const columns = Object.keys(row);
  const sql = 'INSERT INTO ' + table + ' (' + columns.join(',') + ') VALUES (' + columns.map(() => '?').join(',') + ')';
  return rowStatement(db, sql + (duplicate ? ' ON CONFLICT DO NOTHING' : '')).run(...Object.values(row)).changes;
}

function updateRow(db, table, id, row) {
  const columns = Object.keys(row);
  if (!columns.length) return;
  rowStatement(db, 'UPDATE ' + table + ' SET ' + columns.map(key => key + '=?').join(',') + ' WHERE id=?').run(...Object.values(row), id);
}

const getRow = (db, table, id) => id == null ? undefined : rowStatement(db, 'SELECT * FROM ' + table + ' WHERE id=?').get(id);
const timelineId = (db, id) => id == null ? id : getRow(db, 'timeline_aliases', id)?.timeline_id ?? id;
const posixPath = file => typeof file === 'string' ? file.replaceAll('\\', '/').replace(/^\.\//, '') : null;

function projectPath(file) {
  const normalized = posixPath(file);
  if (!normalized || /^\/|^[a-z]:/i.test(normalized) || normalized.split('/').some(part => !part || part === '..' || part === '.')) return null;
  return normalized;
}

function validBugTitle(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if ([...trimmed].length < 2 || PLACEHOLDER_BUG_TITLES.has(trimmed.toLowerCase())) return null;
  return trimmed;
}

function clipBugTitle(value, max = 200) {
  const flat = value.trim().replace(/\s+/g, ' ');
  const prefix = prefixBytes(flat, max);
  return prefix === flat ? flat : prefixBytes(prefix, max - 3) + '…';
}

function legacyIncidentInfo(row) {
  if (!row || typeof row !== 'object' || Array.isArray(row)) return { title: null, fixed: false };
  const rawTitle = [row.title, row.cause, row.summary, row.category, row.fix].map(validBugTitle).find(Boolean) ?? null;
  const fixed = row.fixed === true || typeof row.fix === 'string' && row.fix.trim().length > 0;
  return { title: rawTitle ? clipBugTitle(rawTitle) : null, fixed };
}

function repairStaleWaitingTasks(db, now) {
  const stale = db.prepare(`SELECT id, realized_state, updated_at FROM tasks
    WHERE status='waiting' AND NOT EXISTS (SELECT 1 FROM runs r WHERE r.task_id=tasks.id AND r.ended_at IS NULL)`).all();
  if (!stale.length) return 0;
  const latest = db.prepare('SELECT id, end_reason, ended_at, answer_source, seat, observed_model FROM runs WHERE task_id=? ORDER BY ended_at DESC, rowid DESC LIMIT 1');
  let repaired = 0;
  for (const task of stale) {
    const run = latest.get(task.id), reason = run?.end_reason ?? null;
    const nextStatus = FINAL_STATES[reason] ?? 'handed_back';
    const evidence = reason === 'exit' ? (run.answer_source === 'finish-role' ? 'finish_role' : 'worker_exit') : (END_EVIDENCE[reason] ?? 'worker_exit');
    const at = run?.ended_at ?? task.updated_at ?? now;
    updateRow(db, 'tasks', task.id, { status: nextStatus, updated_at: Math.max(task.updated_at, at) });
    insertRow(db, 'task_events', {
      id: 'repair:stale-waiting:' + task.id, task_id: task.id, run_id: run?.id ?? null, from_status: 'waiting', to_status: nextStatus,
      realized_state: task.realized_state, actor_kind: 'system', actor_seat: run?.seat ?? null, actor_model: run?.observed_model ?? null,
      evidence_kind: evidence, evidence_ref: run?.id ?? null, note: 'Closed stale waiting task with no active run.', occurred_at: at,
    }, { duplicate: true });
    repaired++;
  }
  return repaired;
}

function repairLegacyPlaceholderBugs(db, now) {
  const candidates = db.prepare(`SELECT id, title, description, status, updated_at FROM bugs
    WHERE (id LIKE 'legacy:bug:%' OR found_by_kind='legacy') AND status IN ('open','investigating')
      AND (length(trim(title, ${TRIM_WS})) < 2 OR lower(trim(title, ${TRIM_WS})) IN ('unknown','incident','finding'))`).all();
  let repaired = 0;
  for (const bug of candidates) {
    let parsed = null;
    try { parsed = JSON.parse(bug.description); } catch {}
    const info = legacyIncidentInfo(parsed);
    const nextTitle = info.title ?? bug.title;
    const nextStatus = info.title ? (info.fixed ? 'fixed' : bug.status) : 'wontfix';
    const at = bug.updated_at ?? now;
    updateRow(db, 'bugs', bug.id, { title: nextTitle, status: nextStatus, updated_at: Math.max(bug.updated_at, at) });
    insertRow(db, 'bug_events', {
      id: 'repair:legacy-bug:' + bug.id, bug_id: bug.id, event_kind: nextStatus === 'fixed' ? 'fixed' : 'status_changed',
      payload_json: JSON.stringify({ from_title: bug.title, to_title: nextTitle, from_status: bug.status, to_status: nextStatus }),
      actor_kind: 'system', occurred_at: at,
    }, { duplicate: true });
    repaired++;
  }
  return repaired;
}

function repairStaleRecords(db) {
  if (db.prepare('SELECT 1 FROM meta WHERE key=?').get(STALE_REPAIR_KEY)) return { tasks: 0, bugs: 0 };
  return runInTx(db, () => {
    if (db.prepare('SELECT 1 FROM meta WHERE key=?').get(STALE_REPAIR_KEY)) return { tasks: 0, bugs: 0 };
    const now = Date.now();
    const tasks = repairStaleWaitingTasks(db, now);
    const bugs = repairLegacyPlaceholderBugs(db, now);
    insertRow(db, 'meta', { key: STALE_REPAIR_KEY, value: '1', updated_at: now });
    return { tasks, bugs };
  });
}

module.exports = {
  allowMissingTimelineRun, replayingTimeline, replayingHandback, replayingProgress,
  SCHEMA_VERSION, FULL_COMMIT_ID, FINAL_STATES, RUN_FACT_TYPES, STAGE_KINDS, TRIM_WS,
  isSqliteAvailable, gitExecEnv, resolveDbPath, resolveCommitId, commitExists, currentRepoHead, isCommitAncestor, openMemoryDb,
  runInTx, spoolWrite, prepareReceipt, publishReceipt, settleReceipt, drainSpool, enforceSingleActiveRun, acquireInitLock, archiveWrite, batchChangedPaths,
  bytes, checkpointMemoryWal, clipBugTitle, getRow, insertRow, isCorruption, isSelfMemoryPath, isStorageError,
  isUnavailable, legacyIncidentInfo, memoryError, checkSelfMemoryWrite, hasPending, hasQueuedWrites,
  hasRunFacts, hasRunSteps, hasStageMarks, hasTeamEntries, isBusy, normalizeTimelineKind, posixPath, prefixBytes, projectPath, quickCheck,
  recoveryMarkerOf, rememberWrite, quarantinedWrites, recoveryOrphans, repairStaleRecords, replayRecoveryWrites,
  rowStatement, setLockWait, syncDirectory, timelineId, updateRow, validBugTitle, waitForMemoryWrite,
};
