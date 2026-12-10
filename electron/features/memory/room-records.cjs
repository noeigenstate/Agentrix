const { createHash } = require('node:crypto');

const metadata = "CASE WHEN json_valid(metadata_json) THEN metadata_json ELSE '{}' END";
const value = key => `json_extract(${metadata}, '$.${key}')`;
const roomScope = `id LIKE 'room:%' AND ${value('roomTerminal')}=?`;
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
      AND ('room:ask-cancel:' || ${value('askId')}) NOT IN (SELECT id FROM timeline WHERE id LIKE 'room:ask-cancel:%')`)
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
    return { available: true, entries: row ? [withStopNext(db, JSON.parse(row.entry))] : [], ...(row && { recordId: row.id }) };
  }
  const cutoff = before ? 'WHERE (at, first_seq) < (?, ?)' : '';
  const rows = db.prepare(`WITH revisions AS (
    SELECT ${value('roomEntry')} AS entry, ${value('roomEntry.at')} AS at,
      MIN(seq) OVER (PARTITION BY ${value('roomEntry.id')}) AS first_seq,
      ROW_NUMBER() OVER (PARTITION BY ${value('roomEntry.id')} ORDER BY seq DESC) AS revision
    FROM timeline WHERE ${entryScope} AND ${value('roomEntry.segmentId')}=?
  ) SELECT entry, at, first_seq AS seq FROM (SELECT * FROM revisions WHERE revision=1) ${cutoff}
    ORDER BY at DESC, first_seq DESC LIMIT ?`).all(terminalId, segmentId, ...(before ? [before.at, before.seq] : []), limit);
  return { available: true, rows: rows.map(row => ({ entry: withStopNext(db, JSON.parse(row.entry)), at: row.at, seq: row.seq })) };
}

// Next run of the same task after `run`, proven by the runs table (preferring the room dispatch title when recorded).
function nextTaskRun(db, run) {
  if (!run?.task_id || !Number.isSafeInteger(run.started_at)) return null;
  const next = db.prepare(`SELECT r.id, t.title AS taskTitle FROM runs r JOIN tasks t ON t.id=r.task_id
    WHERE r.task_id=? AND r.id<>? AND r.started_at IS NOT NULL
      AND (r.started_at>? OR (r.started_at=? AND r.rowid>?))
    ORDER BY r.started_at ASC, r.rowid ASC LIMIT 1`).get(run.task_id, run.id, run.started_at, run.started_at, run.rowid);
  if (!next) return null;
  const room = db.prepare(`SELECT ${value('roomRun.title')} AS title FROM timeline
    WHERE id LIKE 'room:%' AND ${value('roomRun.id')}=? AND ${value('roomRun.title')} IS NOT NULL
    ORDER BY seq DESC LIMIT 1`).get(next.id);
  const title = (typeof room?.title === 'string' && room.title.trim()) || (typeof next.taskTitle === 'string' && next.taskTitle.trim()) || '';
  return title ? { runId: next.id, title } : null;
}

function withStopNext(db, entry) {
  const block = entry?.blocks?.[0];
  if (block?.kind !== 'run-stop' || block.next || typeof block.runId !== 'string' || !block.runId) return entry;
  const run = db.prepare('SELECT rowid, id, task_id, started_at FROM runs WHERE id=?').get(block.runId);
  const next = nextTaskRun(db, run);
  return next ? { ...entry, blocks: [{ ...block, next }, ...entry.blocks.slice(1)] } : entry;
}

function readRoomHandback(db, { runId }) {
  const run = db.prepare(`SELECT rowid, id, task_id, started_at, answer_text, needs_decision_json, answer_source, findings_json, unverified_json
    FROM runs WHERE id=?`).get(runId);
  if (!run) return { available: true };
  const files = db.prepare(`SELECT COUNT(DISTINCT file_path) AS count FROM change_files JOIN changes ON changes.id=change_files.change_id
    WHERE changes.run_id=? AND changes.change_kind='worker_diff'`).get(runId).count;
  const checks = db.prepare("SELECT status, COUNT(*) AS count FROM checks WHERE run_id=? AND source='finish_role' GROUP BY status").all(runId);
  // The checks the role handed back one by one, in its order, for the report's 完成状态.
  const ran = db.prepare("SELECT command, status, summary AS note FROM checks WHERE run_id=? AND source='finish_role' ORDER BY rowid LIMIT 12").all(runId);
  const next = nextTaskRun(db, run);
  const { rowid: _rowid, id: _id, started_at: _startedAt, ...summary } = run;
  return { available: true, run: summary, files, checks, ran, taskId: run.task_id ?? null, ...(next ? { next } : {}) };
}

module.exports = { roomRecord, roomTargetRecord, deferredRoomReply, roomRunRecord, readRoomRecords, readRoomHandback };
