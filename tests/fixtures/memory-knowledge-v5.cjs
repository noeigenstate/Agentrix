// The knowledge layer as earlier releases created it in a v5 project database: digests, annotations,
// extractions and keyed memories, with their search tables, triggers and view. The program no longer creates any of it;
// tests install it here to prove that an existing database still opens and that a writable open removes it.
const KNOWLEDGE_SCHEMA = `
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
  verbatim_quote    TEXT NOT NULL CHECK (length(trim(verbatim_quote, char(9)||char(10)||char(13)||' ')) > 0),
  source_type       TEXT NOT NULL CHECK (source_type IN ('timeline','run','task','bug')),
  source_id         TEXT NOT NULL CHECK (length(trim(source_id, char(9)||char(10)||char(13)||' ')) > 0),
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
ALTER TABLE memory_extractions ADD COLUMN memory_key TEXT;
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
CREATE UNIQUE INDEX IF NOT EXISTS idx_memory_extraction_key ON memory_extractions(memory_key) WHERE memory_key IS NOT NULL;
CREATE TABLE IF NOT EXISTS memory_key_revisions (
  id TEXT PRIMARY KEY,
  key TEXT NOT NULL,
  summary TEXT NOT NULL,
  body TEXT NOT NULL,
  quote TEXT,
  aliases_json TEXT NOT NULL CHECK(json_valid(aliases_json) AND json_type(aliases_json)='array'),
  actor TEXT NOT NULL CHECK(actor IN ('orchestrator','role')),
  seat TEXT,
  session_id TEXT NOT NULL,
  run_id TEXT,
  saved_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_memory_key_revisions_key ON memory_key_revisions(key,saved_at);
CREATE TABLE IF NOT EXISTS memory_key_edits (
  id TEXT PRIMARY KEY,
  key TEXT NOT NULL,
  revision TEXT,
  summary TEXT,
  replacement TEXT,
  edited_at INTEGER NOT NULL,
  CHECK((summary IS NOT NULL AND revision IS NOT NULL AND replacement IS NULL)
     OR (summary IS NULL AND revision IS NULL AND replacement IS NOT NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_memory_key_replacement ON memory_key_edits(key) WHERE replacement IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_memory_key_summary ON memory_key_edits(key,revision) WHERE summary IS NOT NULL;
CREATE VIEW IF NOT EXISTS memory_key_current AS
WITH entries AS (
  SELECT m.key,m.id AS revision,m.summary,m.body,m.quote,m.aliases_json,m.actor,m.seat,m.session_id,m.run_id,NULL AS source_id,
    'recorded' AS authority,m.saved_at AS source_at,m.saved_at AS updated_at,'active' AS status,NULL AS superseded_by,NULL AS expires_at,2 AS priority
  FROM memory_key_revisions m WHERE m.rowid=(
    SELECT r.rowid FROM memory_key_revisions r WHERE r.key=m.key ORDER BY r.saved_at DESC,r.rowid DESC LIMIT 1
  )
  UNION ALL
  SELECT e.memory_key,e.id,e.summary,e.summary,e.verbatim_quote,'[]','extraction',e.source_seat,t.provider_session_id,t.run_id,e.source_id,
    e.authority,coalesce(e.source_at,e.created_at),coalesce(e.source_at,e.updated_at),e.status,replacement.memory_key,e.expires_at,
    CASE WHEN e.scope_type NOT IN ('project','workflow') THEN 3
      WHEN e.category='owner_correction' THEN 6 WHEN e.category='owner_requirement' THEN 5 ELSE 4 END
  FROM memory_extractions e LEFT JOIN timeline t ON e.source_type='timeline' AND t.id=e.source_id
  LEFT JOIN memory_extractions replacement ON replacement.id=e.superseded_by
  WHERE e.memory_key IS NOT NULL AND e.authority='owner_said'
    AND NOT EXISTS (SELECT 1 FROM memory_key_revisions m WHERE m.key=e.memory_key)
)
SELECT e.key,e.revision,coalesce(s.summary,e.summary) AS summary,e.body,e.quote,e.aliases_json,e.actor,e.seat,e.session_id,e.run_id,e.source_id,
  e.authority,e.source_at,max(e.updated_at,coalesce(s.edited_at,0),coalesce(r.edited_at,0)) AS updated_at,
  CASE WHEN r.replacement IS NOT NULL THEN 'superseded' ELSE e.status END AS status,
  coalesce(r.replacement,e.superseded_by) AS superseded_by,e.expires_at,e.priority
FROM entries e LEFT JOIN memory_key_edits r ON r.key=e.key AND r.replacement IS NOT NULL
LEFT JOIN memory_key_edits s ON s.rowid=(
  SELECT max(edit.rowid) FROM memory_key_edits edit WHERE edit.key=e.key AND edit.revision=e.revision AND edit.summary IS NOT NULL
);
`;

// One row in every knowledge table, tied to a real owner rule and a real timeline message.
function installKnowledgeLayer(db, { ruleId, timelineId, at = 1000 }) {
  db.exec(KNOWLEDGE_SCHEMA);
  db.prepare("INSERT INTO consolidation_runs(id,job_kind,status,started_at) VALUES('cr-1','extract_owner','succeeded',?)").run(at);
  db.prepare(`INSERT INTO memory_extractions(id,category,authority,scope_type,title,summary,verbatim_quote,source_type,source_id,
    promoted_rule_id,extraction_run_id,created_at,updated_at,memory_key)
    VALUES('ext-1','owner_requirement','owner_said','project','Numeric baseline','Compare numbers before and after','Always compare the numbers',
    'timeline',?,?,'cr-1',?,?,'owner-extracted-numeric-baseline-1')`).run(timelineId, ruleId, at, at);
  db.prepare("INSERT INTO memory_extraction_sources(extraction_id,source_type,source_id,role,source_at) VALUES('ext-1','timeline',?,'primary',?)")
    .run(timelineId, at);
  db.prepare(`INSERT INTO memory_digests(id,kind,tier,scope_key,title,body,promoted_rule_id,created_at,updated_at)
    VALUES('digest-1','rule_candidate',1,'project','Candidate rule','Always compare the numbers',?,?,?)`).run(ruleId, at, at);
  db.prepare("INSERT INTO memory_digest_sources(digest_id,source_type,source_id,role,source_at) VALUES('digest-1','timeline',?,'evidence',?)")
    .run(timelineId, at);
  db.prepare("INSERT INTO memory_annotations(entity_type,entity_id,annotation_kind,updated_at) VALUES('timeline',?,'resolved_decision',?)")
    .run(timelineId, at);
  db.prepare("INSERT INTO consolidation_state(key,value,updated_at) VALUES('tier1.watermark','7',?)").run(at);
  db.prepare(`INSERT INTO memory_key_revisions(id,key,summary,body,aliases_json,actor,session_id,saved_at)
    VALUES('rev-1','release-steps','How to release','Tag, then publish','[]','orchestrator','session-1',?)`).run(at);
  db.prepare("INSERT INTO memory_key_edits(id,key,revision,summary,edited_at) VALUES('edit-1','release-steps','rev-1','Release steps',?)").run(at);
}

module.exports = { installKnowledgeLayer };
