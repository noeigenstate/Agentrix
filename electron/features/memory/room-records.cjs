const { createHash } = require('node:crypto');

const metadata = "CASE WHEN json_valid(metadata_json) THEN metadata_json ELSE '{}' END";
const value = key => `json_extract(${metadata}, '$.${key}')`;
// The stored prefix is lowercase. GLOB lets SQLite bound the search on the binary id index.
const roomRange = "id GLOB 'room:*'";
const roomScope = `${roomRange} AND ${value('roomTerminal')}=?`;
const entryScope = `${roomScope} AND ${value('roomEntry.id')} IS NOT NULL`;

function roomTargetRecord(terminalId, segmentId, messageId, runId, at) {
  return { id: `room:target:${messageId}:${runId}`, kind: 'owner_intervention', speaker_kind: 'owner', provenance: 'ipc_send',
    run_id: runId, body: '', occurred_at: at, metadata: { roomTerminal: terminalId, segmentId, messageId, runId } };
}

function deferredRoomReply(terminalId, { event, from, to }) {
  return { id: `room:deferred:${event.id}`, kind: 'system_notice', speaker_kind: 'role', speaker_seat: from.seatId,
    speaker_agent: from.agent, speaker_model: from.model, provenance: 'native_event', run_id: from.runId, body: '', occurred_at: event.at,
    metadata: { roomTerminal: terminalId, roomDeferred: { event, from, to } } };
}

function roomRunRecord(terminalId, roomRun) {
  const id = createHash('sha256').update(JSON.stringify([terminalId, roomRun])).digest('hex');
  return { id: `room:run:${id}`, kind: 'system_notice', speaker_kind: 'owner', provenance: 'ipc_send', run_id: roomRun.id,
    title: roomRun.title, body: '', occurred_at: roomRun.endedAt ?? roomRun.startedAt,
    metadata: { roomTerminal: terminalId, segmentId: roomRun.segmentId, roomRun } };
}

function roomRecord(terminalId, entry, source = {}) {
  const { speaker } = entry, block = entry.blocks[0];
  const owner = speaker.kind === 'owner';
  const role = speaker.kind === 'agent' && speaker.role === 'role';
  const digest = createHash('sha256').update(JSON.stringify([entry, source])).digest('hex');
  return { id: `room:${digest}`, kind: owner ? 'owner_ask' : role || source.kind ? 'role_finding' : 'orchestrator_reply',
    speaker_kind: owner ? 'owner' : source.kind || role ? 'role' : 'orchestrator', speaker_agent: source.agent ?? speaker.agent ?? null,
    speaker_model: source.model ?? speaker.model ?? null, speaker_seat: source.from?.seat ?? speaker.seatId ?? null,
    run_id: source.runId ?? speaker.runId ?? null, provenance: owner ? 'ipc_send' : 'native_event',
    ...(source.supersedesId && { supersedes_id: source.supersedesId }),
    body: source.projectionOnly ? '' : source.text ?? block.text ?? block.summary ?? block.title ?? block.question ?? '', occurred_at: source.at ?? entry.at,
    metadata: { roomTerminal: terminalId, roomEntry: entry, roomEvent: source.kind ? source : undefined, roomRun: source.run,
      terminalId, imageCount: entry.blocks.find(item => item.kind === 'images')?.count ?? 0 } };
}

function readRoomRecords(db, { terminalId, segmentId, key, before, limit = 100, runSegments, registeredIds = [], target, deferredAsk, sourceId, askBudget }) {
  if (askBudget) {
    const ids = field => db.prepare(`SELECT ${value('askId')} AS id FROM timeline WHERE ${roomScope} AND ${value('askBudget.' + field)}=?
      AND ('room:ask-cancel:' || ${value('askId')}) NOT IN (SELECT id FROM timeline WHERE id GLOB 'room:ask-cancel:*') ORDER BY seq`)
      .all(terminalId, askBudget[field]).map(row => row.id);
    return { available: true, pair: ids('pair'), round: ids('round') };
  }
  if (sourceId) {
    const row = db.prepare(`SELECT 1 AS found FROM timeline WHERE id=? AND ${value('room.id')}=?`).get(`room:${sourceId}`, sourceId);
    return { available: true, exists: !!row };
  }
  if (deferredAsk) {
    const rows = db.prepare(`SELECT ${value('roomDeferred')} AS reply FROM timeline WHERE ${roomScope}
      AND ${value('roomDeferred.event.replyTo')}=? ORDER BY seq LIMIT 32`).all(terminalId, deferredAsk);
    return { available: true, replies: rows.map(row => JSON.parse(row.reply)) };
  }
  if (target) {
    const row = db.prepare(`SELECT 1 AS found FROM timeline WHERE id=? AND ${roomScope} AND ${value('segmentId')}=?`)
      .get(`room:target:${target.messageId}:${target.runId}`, terminalId, segmentId);
    return { available: true, proved: !!row };
  }
  if (runSegments) {
    const runs = db.prepare(`WITH observed AS (
      SELECT ${value('roomRun')} AS run, ROW_NUMBER() OVER (PARTITION BY ${value('roomRun.id')} ORDER BY seq DESC) AS revision
      FROM timeline WHERE ${roomScope} AND ${value('roomRun.id')} IS NOT NULL
        AND COALESCE(${value('roomEntry.segmentId')}, ${value('segmentId')}) IN (SELECT value FROM json_each(?))
    ) SELECT run FROM observed WHERE revision=1 LIMIT 500`).all(terminalId, JSON.stringify(runSegments));
    const registered = db.prepare(`SELECT id, seat, agent, cwd, provider_session_id AS session, started_at AS startedAt,
      ended_at AS endedAt, end_reason AS reason, exit_code AS exitCode FROM runs WHERE id IN (SELECT value FROM json_each(?))`).all(JSON.stringify(registeredIds));
    return { available: true, runs: runs.map(row => JSON.parse(row.run)), registered };
  }
  if (key) {
    const suffix = `:room:${key}`;
    const row = db.prepare(`SELECT id, ${value('roomEntry')} AS entry FROM timeline WHERE ${entryScope}
      AND (${value('roomEntry.id')}=? OR substr(${value('roomEntry.id')}, -length(?))=?) ORDER BY seq DESC LIMIT 1`).get(terminalId, key, suffix, suffix);
    const entries = row ? [JSON.parse(row.entry)] : [];
    addStopNext(db, entries);
    return { available: true, entries, ...(row && { recordId: row.id }) };
  }
  const cutoff = before ? 'WHERE (at, first_seq) < (?, ?)' : '';
  const rows = db.prepare(`WITH revisions AS (
    SELECT ${value('roomEntry')} AS entry, ${value('roomEntry.at')} AS at,
      MIN(seq) OVER (PARTITION BY ${value('roomEntry.id')}) AS first_seq,
      ROW_NUMBER() OVER (PARTITION BY ${value('roomEntry.id')} ORDER BY seq DESC) AS revision
    FROM timeline WHERE ${entryScope} AND ${value('roomEntry.segmentId')}=?
  ) SELECT entry, at, first_seq AS seq FROM (SELECT * FROM revisions WHERE revision=1) ${cutoff}
    ORDER BY at DESC, first_seq DESC LIMIT ?`).all(terminalId, segmentId, ...(before ? [before.at, before.seq] : []), limit);
  const page = rows.map(row => ({ entry: JSON.parse(row.entry), at: row.at, seq: row.seq }));
  addStopNext(db, page.map(row => row.entry));
  return { available: true, rows: page };
}

// Order all starts of the requested tasks before filtering down to the stops on this page.
function nextTaskRuns(db, ids) {
  const next = new Map();
  if (!ids.length) return next;
  const runs = db.prepare(`WITH requested AS (
    SELECT id, task_id FROM runs WHERE id IN (SELECT value FROM json_each(?)) AND task_id<>'' AND typeof(started_at)='integer'
  ), ordered AS (
    SELECT id, task_id, LEAD(id) OVER (PARTITION BY task_id ORDER BY started_at, rowid) AS nextId
    FROM runs WHERE task_id IN (SELECT task_id FROM requested) AND started_at IS NOT NULL
  ) SELECT r.id, r.nextId, t.title FROM ordered r JOIN tasks t ON t.id=r.task_id
    WHERE r.id IN (SELECT id FROM requested) AND r.nextId IS NOT NULL`).all(JSON.stringify(ids));
  if (!runs.length) return next;
  const rooms = db.prepare(`WITH titles AS (
    SELECT ${value('roomRun.id')} AS runId, ${value('roomRun.title')} AS title,
      ROW_NUMBER() OVER (PARTITION BY ${value('roomRun.id')} ORDER BY seq DESC) AS revision
    FROM timeline WHERE ${roomRange} AND ${value('roomRun.id')} IN (SELECT value FROM json_each(?)) AND ${value('roomRun.title')} IS NOT NULL
  ) SELECT runId, title FROM titles WHERE revision=1`).all(JSON.stringify(runs.map(run => run.nextId)));
  const titles = new Map(rooms.map(row => [row.runId, row.title]));
  for (const run of runs) {
    const room = titles.get(run.nextId);
    const title = (typeof room === 'string' && room.trim()) || (typeof run.title === 'string' && run.title.trim());
    if (title) next.set(run.id, { runId: run.nextId, title });
  }
  return next;
}

function addStopNext(db, entries) {
  const stops = entries.map(entry => entry?.blocks?.[0]).filter(block => block?.kind === 'run-stop' && !block.next && typeof block.runId === 'string' && block.runId);
  const next = nextTaskRuns(db, stops.map(block => block.runId));
  for (const block of stops) if (next.has(block.runId)) block.next = next.get(block.runId);
}

function readRoomHandback(db, { runId }) {
  const run = db.prepare(`SELECT task_id, answer_text, needs_decision_json, answer_source, findings_json, unverified_json
    FROM runs WHERE id=?`).get(runId);
  if (!run) return { available: true };
  const files = db.prepare(`SELECT COUNT(DISTINCT file_path) AS count FROM change_files JOIN changes ON changes.id=change_files.change_id
    WHERE changes.run_id=? AND changes.change_kind='worker_diff'`).get(runId).count;
  const checks = db.prepare("SELECT status, COUNT(*) AS count FROM checks WHERE run_id=? AND source='finish_role' GROUP BY status").all(runId);
  // The checks the role handed back one by one, in its order, for the report's 完成状态.
  const ran = db.prepare("SELECT command, status, summary AS note FROM checks WHERE run_id=? AND source='finish_role' ORDER BY rowid LIMIT 12").all(runId);
  const next = nextTaskRuns(db, [runId]).get(runId);
  return { available: true, run: { ...run }, files, checks, ran, taskId: run.task_id ?? null, ...(next ? { next } : {}) };
}

module.exports = { roomRecord, roomTargetRecord, deferredRoomReply, roomRunRecord, readRoomRecords, readRoomHandback };
