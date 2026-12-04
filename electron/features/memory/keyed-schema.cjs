const OWNER_KEY_PREFIX = 'owner-extracted-';
const normalizeKey = value => String(value ?? '').normalize('NFKC').toLowerCase()
  .replace(/[^\p{L}\p{M}\p{N}]+/gu, '-').replace(/^-+|-+$/g, '');

function extractedKey(topic, id) {
  const readable = [...normalizeKey(topic)].slice(0, 36).join('').replace(/-+$/, '');
  return OWNER_KEY_PREFIX + (readable ? readable + '-' : '') + id.replace(/^ext:/, '');
}

const schema = `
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

// Runs inside the writable open transaction, including on an unchanged v5 database.
function installKeyedSchema(db) {
  if (!db.prepare("SELECT 1 FROM pragma_table_info('memory_extractions') WHERE name='memory_key'").get()) {
    db.exec('ALTER TABLE memory_extractions ADD COLUMN memory_key TEXT');
  }
  const rows = db.prepare(`SELECT id,title FROM memory_extractions WHERE memory_key IS NULL
    AND category IN ('owner_decision','owner_requirement','owner_correction')`).all();
  const update = db.prepare('UPDATE memory_extractions SET memory_key=? WHERE id=?');
  for (const row of rows) update.run(extractedKey(row.title, row.id), row.id);
  db.exec(schema);
}

module.exports = { OWNER_KEY_PREFIX, extractedKey, installKeyedSchema, normalizeKey };
