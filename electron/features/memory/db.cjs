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

function indexSql(type, filter = '1') {
  const [table, task, seat, at, title, body, paths, join = ''] = documents[type];
  return 'INSERT INTO search_keys(entity_type,entity_id,task_id,seat,occurred_at,title,body,paths)\n'
    + "SELECT '" + type + "', e.id, " + [task, seat, at, title, body, paths].join(', ') + ' FROM ' + table + ' e ' + join + ' WHERE ' + filter
    + ' ON CONFLICT(entity_type,entity_id) DO UPDATE SET task_id=excluded.task_id,seat=excluded.seat,occurred_at=excluded.occurred_at,'
    + 'title=excluded.title,body=excluded.body,paths=excluded.paths';
}

function indexDocumentTriggers(type) {
  const [table] = documents[type];
  return ['INSERT', 'UPDATE'].map(event => `CREATE TRIGGER index_${type}_${event} AFTER ${event} ON ${table}
    BEGIN ${indexSql(type, 'e.id=new.id')}; END;`).join('\n');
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

const RUN_FACT_CHECK = "type IN ('dispatch-input','control-receipt','intervention','stop','withdrawn','role-result-read')";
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

// Rewritable consolidation layer: derived digests, annotations and FTS index added in place on v5.
// Never mutates evidence tables, stays outside the durable spool and text backups, and can be wiped and rebuilt.
const CONSOLIDATION_SCHEMA = `
CREATE TABLE IF NOT EXISTS memory_digests (
  id               TEXT PRIMARY KEY,
  kind             TEXT NOT NULL CHECK (kind IN (
                     'topic_summary','issue_cluster','period_summary',
                     'module_hotspot','rule_candidate','skill_candidate'
                   )),
  tier             INTEGER NOT NULL CHECK (tier IN (1, 2)),
  scope_key        TEXT NOT NULL,
  status           TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','stale','superseded','dismissed','promoted')),
  title            TEXT NOT NULL,
  body             TEXT NOT NULL,
  paths_json       TEXT NOT NULL DEFAULT '[]',
  meta_json        TEXT NOT NULL DEFAULT '{}',
  confidence       REAL,
  source_watermark INTEGER,
  superseded_by    TEXT REFERENCES memory_digests(id) ON DELETE SET NULL,
  promoted_rule_id TEXT REFERENCES rules(id),
  model_id         TEXT,
  created_at       INTEGER NOT NULL,
  updated_at       INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_memory_digests_kind_status ON memory_digests(kind, status, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_memory_digests_scope_kind ON memory_digests(scope_key, kind);

CREATE TABLE IF NOT EXISTS memory_digest_sources (
  digest_id   TEXT NOT NULL REFERENCES memory_digests(id) ON DELETE CASCADE,
  source_type TEXT NOT NULL CHECK (source_type IN ('task','run','change','check','bug','timeline','rule')),
  source_id   TEXT NOT NULL,
  role        TEXT NOT NULL CHECK (role IN ('evidence','supersedes','invalidated_by','member')),
  source_at   INTEGER,
  PRIMARY KEY (digest_id, source_type, source_id, role)
);
CREATE INDEX IF NOT EXISTS idx_memory_digest_sources_source ON memory_digest_sources(source_type, source_id);

CREATE TABLE IF NOT EXISTS memory_annotations (
  entity_type     TEXT NOT NULL CHECK (entity_type IN ('task','run','change','check','bug','timeline','rule')),
  entity_id       TEXT NOT NULL,
  annotation_kind TEXT NOT NULL CHECK (annotation_kind IN (
                    'stale_path','stale_symbol','stale_waiting','placeholder_bug',
                    'superseded','resolved_decision','duplicate_of','settled_task'
                  )),
  status          TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','cleared')),
  detail_json     TEXT NOT NULL DEFAULT '{}',
  evidence_type   TEXT,
  evidence_id     TEXT,
  repo_head       TEXT,
  updated_at      INTEGER NOT NULL,
  PRIMARY KEY (entity_type, entity_id, annotation_kind)
);
CREATE INDEX IF NOT EXISTS idx_memory_annotations_kind_status ON memory_annotations(entity_type, annotation_kind, status);
CREATE INDEX IF NOT EXISTS idx_memory_annotations_entity ON memory_annotations(entity_type, entity_id);

CREATE VIRTUAL TABLE IF NOT EXISTS digest_search_index USING fts5(
  digest_id UNINDEXED,
  kind      UNINDEXED,
  title,
  body,
  paths,
  tokenize = 'trigram'
);
CREATE TRIGGER IF NOT EXISTS digest_search_insert AFTER INSERT ON memory_digests WHEN new.status='active' BEGIN
  INSERT INTO digest_search_index(rowid,digest_id,kind,title,body,paths)
  VALUES(new.rowid,new.id,new.kind,new.title,new.body,new.paths_json);
END;
CREATE TRIGGER IF NOT EXISTS digest_search_delete AFTER DELETE ON memory_digests WHEN old.status='active' BEGIN
  DELETE FROM digest_search_index WHERE rowid=old.rowid;
END;
CREATE TRIGGER IF NOT EXISTS digest_search_update_off AFTER UPDATE ON memory_digests
  WHEN old.status='active' AND new.status<>'active' BEGIN
  DELETE FROM digest_search_index WHERE rowid=old.rowid;
END;
CREATE TRIGGER IF NOT EXISTS digest_search_update_on AFTER UPDATE ON memory_digests
  WHEN old.status<>'active' AND new.status='active' BEGIN
  INSERT INTO digest_search_index(rowid,digest_id,kind,title,body,paths)
  VALUES(new.rowid,new.id,new.kind,new.title,new.body,new.paths_json);
END;
CREATE TRIGGER IF NOT EXISTS digest_search_update_active AFTER UPDATE ON memory_digests
  WHEN old.status='active' AND new.status='active'
    AND (old.id IS NOT new.id OR old.kind IS NOT new.kind OR old.title IS NOT new.title
      OR old.body IS NOT new.body OR old.paths_json IS NOT new.paths_json) BEGIN
  DELETE FROM digest_search_index WHERE rowid=old.rowid;
  INSERT INTO digest_search_index(rowid,digest_id,kind,title,body,paths)
  VALUES(new.rowid,new.id,new.kind,new.title,new.body,new.paths_json);
END;

CREATE TABLE IF NOT EXISTS consolidation_state (
  key        TEXT PRIMARY KEY,
  value      TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
`;

// Rewritable extraction layer: structured extractions, sources, FTS index and LLM run audit added in place on v5.
// Never mutates evidence tables or rules, stays outside the durable spool and text backups, and can be wiped and rebuilt.
const EXTRACTION_SCHEMA = `
CREATE TABLE IF NOT EXISTS consolidation_runs (
  id                      TEXT PRIMARY KEY,
  job_kind                TEXT NOT NULL CHECK (job_kind IN ('extract_owner','extract_role','consolidate_tier2')),
  configured_primary_json TEXT,
  actual_agent            TEXT,
  actual_model            TEXT,
  observed_model          TEXT NOT NULL DEFAULT 'unreported',
  effort                  TEXT,
  fast                    INTEGER CHECK (fast IN (0, 1)),
  billing_path            TEXT,
  fallback_index          INTEGER,
  attempts_json           TEXT,
  status                  TEXT NOT NULL CHECK (status IN ('succeeded','skipped','failed')),
  skip_reason             TEXT,
  input_items             INTEGER,
  output_items            INTEGER,
  input_tokens            INTEGER,
  cached_tokens           INTEGER,
  output_tokens           INTEGER,
  reported_cost_usd       REAL,
  started_at              INTEGER NOT NULL,
  ended_at                INTEGER
);
CREATE INDEX IF NOT EXISTS idx_consolidation_runs_kind_time ON consolidation_runs(job_kind, started_at DESC);

CREATE TABLE IF NOT EXISTS memory_extractions (
  id                TEXT PRIMARY KEY,
  category          TEXT NOT NULL CHECK (category IN (
                      'owner_decision','owner_requirement','owner_correction',
                      'project_fact','open_commitment'
                    )),
  authority         TEXT NOT NULL CHECK (authority IN ('owner_said','model_inferred')),
  status            TEXT NOT NULL DEFAULT 'active' CHECK (status IN (
                      'active','stale','superseded','fulfilled','retracted','promoted','dismissed'
                    )),
  scope_type        TEXT NOT NULL CHECK (scope_type IN ('project','module','seat','workflow')),
  scope_seat        TEXT,
  scope_paths_json  TEXT NOT NULL DEFAULT '[]',
  topic_key         TEXT,
  title             TEXT NOT NULL,
  summary           TEXT NOT NULL,
  verbatim_quote    TEXT NOT NULL CHECK (length(trim(verbatim_quote, ${TRIM_WS})) > 0),
  source_type       TEXT NOT NULL CHECK (source_type IN ('timeline','run','task','bug')),
  source_id         TEXT NOT NULL CHECK (length(trim(source_id, ${TRIM_WS})) > 0),
  source_turn_id    TEXT,
  source_at         INTEGER,
  source_seat       TEXT,
  source_agent      TEXT,
  repo_head         TEXT,
  meta_json         TEXT NOT NULL DEFAULT '{}',
  confidence        REAL,
  ttl_policy        TEXT,
  expires_at        INTEGER,
  superseded_by     TEXT REFERENCES memory_extractions(id) ON DELETE SET NULL,
  promoted_rule_id  TEXT REFERENCES rules(id),
  extraction_run_id TEXT REFERENCES consolidation_runs(id) ON DELETE SET NULL,
  model_id          TEXT,
  created_at        INTEGER NOT NULL,
  updated_at        INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_memory_extractions_status ON memory_extractions(status, authority, category, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_memory_extractions_scope ON memory_extractions(scope_type, scope_seat, status);
CREATE INDEX IF NOT EXISTS idx_memory_extractions_topic ON memory_extractions(topic_key, category);
CREATE INDEX IF NOT EXISTS idx_memory_extractions_source ON memory_extractions(source_type, source_id);

CREATE TABLE IF NOT EXISTS memory_extraction_sources (
  extraction_id TEXT NOT NULL REFERENCES memory_extractions(id) ON DELETE CASCADE,
  source_type   TEXT NOT NULL CHECK (source_type IN ('task','run','change','check','bug','timeline','rule')),
  source_id     TEXT NOT NULL,
  role          TEXT NOT NULL CHECK (role IN ('primary','context','corroborates','supersedes','invalidated_by','fulfilled_by')),
  source_at     INTEGER,
  PRIMARY KEY (extraction_id, source_type, source_id, role)
);
CREATE INDEX IF NOT EXISTS idx_memory_extraction_sources_source ON memory_extraction_sources(source_type, source_id);

CREATE VIRTUAL TABLE IF NOT EXISTS extraction_search_index USING fts5(
  extraction_id UNINDEXED,
  category      UNINDEXED,
  authority     UNINDEXED,
  title,
  summary,
  verbatim_quote,
  paths,
  tokenize = 'trigram'
);
CREATE TRIGGER IF NOT EXISTS extraction_search_insert AFTER INSERT ON memory_extractions WHEN new.status='active' BEGIN
  INSERT INTO extraction_search_index(rowid,extraction_id,category,authority,title,summary,verbatim_quote,paths)
  VALUES(new.rowid,new.id,new.category,new.authority,new.title,new.summary,new.verbatim_quote,new.scope_paths_json);
END;
CREATE TRIGGER IF NOT EXISTS extraction_search_delete AFTER DELETE ON memory_extractions WHEN old.status='active' BEGIN
  DELETE FROM extraction_search_index WHERE rowid=old.rowid;
END;
CREATE TRIGGER IF NOT EXISTS extraction_search_update_off AFTER UPDATE ON memory_extractions
  WHEN old.status='active' AND new.status<>'active' BEGIN
  DELETE FROM extraction_search_index WHERE rowid=old.rowid;
END;
CREATE TRIGGER IF NOT EXISTS extraction_search_update_on AFTER UPDATE ON memory_extractions
  WHEN old.status<>'active' AND new.status='active' BEGIN
  INSERT INTO extraction_search_index(rowid,extraction_id,category,authority,title,summary,verbatim_quote,paths)
  VALUES(new.rowid,new.id,new.category,new.authority,new.title,new.summary,new.verbatim_quote,new.scope_paths_json);
END;
CREATE TRIGGER IF NOT EXISTS extraction_search_update_active AFTER UPDATE ON memory_extractions
  WHEN old.status='active' AND new.status='active'
    AND (old.id IS NOT new.id OR old.category IS NOT new.category OR old.authority IS NOT new.authority
      OR old.title IS NOT new.title OR old.summary IS NOT new.summary
      OR old.verbatim_quote IS NOT new.verbatim_quote OR old.scope_paths_json IS NOT new.scope_paths_json) BEGIN
  DELETE FROM extraction_search_index WHERE rowid=old.rowid;
  INSERT INTO extraction_search_index(rowid,extraction_id,category,authority,title,summary,verbatim_quote,paths)
  VALUES(new.rowid,new.id,new.category,new.authority,new.title,new.summary,new.verbatim_quote,new.scope_paths_json);
END;
`;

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

function sourceMemoryDirectory() {
  const checkout = path.resolve(__dirname, '../../..');
  if (/^app\.asar(?:\.unpacked)?$/i.test(path.basename(checkout))) return null;
  // Packaged helpers live under resources/integration. Only the module's own checkout can supply its .git.
  const dotGit = path.join(checkout, '.git');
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
  return path.join(fs.realpathSync.native(gitDir), 'agentrix');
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

function checkSelfMemoryWrite(dir) {
  if (guardSelfMemoryPath(dir)) throw memoryError(SELF_MEMORY_GUARD, 'Source checkout memory requires AGENTRIX_ALLOW_SELF_MEMORY=1');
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

function resolveDbPath(cwd, { userData, sshFolder, create = false, canWrite } = {}) {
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
  let common, root;
  try {
    [common, root] = execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir', '--show-toplevel'], {
      cwd, encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, LC_ALL: 'C' },
    }).replace(/\r?\n$/, '').split(/\r?\n/);
  } catch (error) {
    if (!/not a git repository/.test(error.stderr || '')) return null;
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

function gitExecOptions() {
  const env = { ...process.env, GIT_NO_LAZY_FETCH: '1', GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0' };
  for (const key of Object.keys(env)) {
    if (/^GIT_(DIR|WORK_TREE|INDEX_FILE|COMMON_DIR|NAMESPACE|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES)$/i.test(key)) delete env[key];
  }
  return { env, encoding: 'utf8', windowsHide: true, timeout: 2_000, stdio: ['ignore', 'pipe', 'ignore'] };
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
    fs.unlinkSync(path.join(lock, owner));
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

function waitForMemoryWrite(db, action) {
  if (db.waitForLock !== false) return action();
  // Give these synchronous operations SQLite's bounded wait without changing the shared connection's retry policy.
  db.exec('PRAGMA busy_timeout = ' + BUSY_TIMEOUT);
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
        db.exec(RUN_FACTS + runStepsSql(Date.now()) + CONSOLIDATION_SCHEMA + EXTRACTION_SCHEMA);
        require('./keyed-schema.cjs').installKeyedSchema(db);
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
    if (!readOnly && !hasConsolidation(db)) runInTx(db, () => db.exec(CONSOLIDATION_SCHEMA));
    if (!readOnly) ensureExtractionSchema(db);
    if (!readOnly && !hasKeyedMemories(db)) runInTx(db, () => require('./keyed-schema.cjs').installKeyedSchema(db));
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
const hasRoleResultReadFact = db => {
  const row = db.prepare("SELECT sql FROM sqlite_schema WHERE type='table' AND name='run_facts'").get();
  return Boolean(row?.sql?.includes("'role-result-read'"));
};
function ensureRunFactsSchema(db) {
  if (hasRunFacts(db) && hasRoleResultReadFact(db)) return;
  runInTx(db, () => {
    if (!hasRunFacts(db)) { db.exec(RUN_FACTS); return; }
    if (hasRoleResultReadFact(db)) return;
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
// consolidation_state is created last in CONSOLIDATION_SCHEMA.
const hasConsolidation = db => hasTable(db, 'consolidation_state');
// extraction_search_index is created last in EXTRACTION_SCHEMA.
const hasExtractions = db => hasTable(db, 'extraction_search_index');
const hasKeyedMemories = db => hasTable(db, 'memory_key_edits');

function ensureConsolidationSchema(db) {
  if (isUnavailable(db) || db.readOnly) return false;
  if (hasConsolidation(db)) return true;
  runInTx(db, () => db.exec(CONSOLIDATION_SCHEMA));
  return true;
}

function ensureExtractionSchema(db) {
  if (isUnavailable(db) || db.readOnly) return false;
  if (hasExtractions(db)) return true;
  runInTx(db, () => {
    db.exec(EXTRACTION_SCHEMA);
    if (hasKeyedMemories(db)) require('./keyed-schema.cjs').installKeyedSchema(db);
  });
  return true;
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

function spoolWrite(dir, op, payload, id = randomUUID()) {
  checkSelfMemoryWrite(dir);
  const folder = path.join(dir, 'pending-writes');
  // Keep dependent writes in order even when one process queues several in the same millisecond.
  const at = Math.max(Date.now(), lastSpoolTime);
  spoolSequence = at === lastSpoolTime ? spoolSequence + 1 : 0;
  lastSpoolTime = at;
  const file = path.join(folder, String(at).padStart(13, '0') + '-' + process.pid + '-' + String(spoolSequence).padStart(8, '0') + '-' + id + '.json');
  const temporary = file + '.' + randomUUID() + '.tmp';
  try {
    const fd = inWriteDirectory(folder, () => fs.openSync(temporary, 'wx', 0o600));
    try {
      fs.writeFileSync(fd, JSON.stringify({ version: 1, id, op, payload }) + '\n');
      fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
    fs.renameSync(temporary, file);
    syncDirectory(folder);
  } catch (error) {
    fs.rmSync(temporary, { force: true });
    throw error;
  }
  return file;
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
            : item.op === 'finalizeRun' ? { ...item.payload, [replayingHandback]: true } : item.payload;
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
  allowMissingTimelineRun, replayingTimeline, replayingHandback,
  SCHEMA_VERSION, FULL_COMMIT_ID, FINAL_STATES, PLACEHOLDER_BUG_TITLES, TRIM_WS,
  isSqliteAvailable, resolveDbPath, resolveCommitId, resolveGitDir, gitExecOptions, currentRepoHead, isCommitAncestor, openMemoryDb,
  runInTx, spoolWrite, drainSpool, enforceSingleActiveRun, acquireInitLock, archiveWrite, batchChangedPaths,
  bytes, checkpointMemoryWal, clipBugTitle, ensureConsolidationSchema, ensureExtractionSchema, getRow, insertRow, isCorruption, isSelfMemoryPath, isStorageError,
  isUnavailable, legacyIncidentInfo, memoryError, checkSelfMemoryWrite, hasPending, hasQueuedWrites,
  hasConsolidation, hasExtractions, hasKeyedMemories, hasRunFacts, hasRunSteps, isBusy, normalizeTimelineKind, posixPath, prefixBytes, projectPath, quickCheck,
  recoveryMarkerOf, rememberWrite, quarantinedWrites, recoveryOrphans, repairStaleRecords, replayRecoveryWrites,
  rowStatement, setLockWait, syncDirectory, timelineId, updateRow, validBugTitle, waitForMemoryWrite,
};
