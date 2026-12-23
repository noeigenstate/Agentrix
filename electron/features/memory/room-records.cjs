const { createHash } = require('node:crypto');

const metadata = "CASE WHEN json_valid(metadata_json) THEN metadata_json ELSE '{}' END";
const value = key => `json_extract(${metadata}, '$.${key}')`;
// The stored prefix is lowercase. GLOB lets SQLite bound the search on the binary id index.
const roomRange = "id GLOB 'room:*'";
const roomScope = `${roomRange} AND ${value('roomTerminal')}=?`;
const entryScope = `${roomScope} AND ${value('roomEntry.id')} IS NOT NULL`;
const ownerMatch = `kind='owner_ask' AND ${value('roomEntry.speaker.kind')}='owner' AND lower(${value('roomEntry.id')})=lower(?)`;

function roomTargetRecord(terminalId, segmentId, messageId, runId, at, requiresReceipt = false) {
  return { id: `room:target:${messageId}:${runId}`, kind: 'owner_intervention', speaker_kind: 'owner', provenance: 'ipc_send',
    run_id: runId, body: '', occurred_at: at, metadata: { roomTerminal: terminalId, segmentId, messageId, runId, ...(requiresReceipt && { requiresReceipt }) } };
}

const revocationId = (messageId, runId) => `room:revoked:${messageId.toLowerCase()}:${runId}`;
const handoffId = (messageId, runId) => `room:handoff:${messageId.toLowerCase()}:${runId}`;

function roomTargetHandoff(terminalId, segmentId, messageId, runId, at) {
  return { id: handoffId(messageId, runId), kind: 'system_notice', speaker_kind: 'owner', provenance: 'ipc_send',
    body: '', occurred_at: at, metadata: { roomTerminal: terminalId, segmentId, messageId, runId } };
}

function provedTarget(db, terminalId, segmentId, { messageId, runId, at, pending }) {
  const row = db.prepare(`SELECT occurred_at, ${value('requiresReceipt')} AS requiresReceipt FROM timeline WHERE id=? COLLATE NOCASE AND ${roomScope} AND ${value('segmentId')}=?
    AND lower(${value('messageId')})=lower(?) AND ${value('runId')}=?
    AND NOT EXISTS (SELECT 1 FROM timeline WHERE id=? AND ${roomScope})`)
    .get(`room:target:${messageId}:${runId}`, terminalId, segmentId, messageId, runId, revocationId(messageId, runId), terminalId);
  if (!row || at !== undefined && row.occurred_at !== at) return false;
  const { entries: [entry] } = readRoomRecords(db, { terminalId, key: messageId, owner: true });
  // A legacy retry can have lost its waiting revision. Its queue file still rules out a direct send.
  if (!entry) return !pending && !row.requiresReceipt;
  if (entry.at !== row.occurred_at || entry.segmentId !== segmentId || entry.delivery === 'failed') return false;
  const items = entry.deliveries;
  if (items === undefined && !pending && !row.requiresReceipt) return true;
  if (items !== undefined) {
    if (!Array.isArray(items) || items.some(item => item?.status === 'failed' && (item.runId ?? item.target?.runId) === runId)) return false;
    if (items.some(item => item?.runId === runId && (['delivered', 'started', 'resumed', 'unknown'].includes(item.status)
      || item.status === 'queued' && !item.blockedBy))) return true;
    if (!items.some(item => item?.status === 'waiting' || item?.status === 'queued' && item.blockedBy || item?.status === 'unknown' && !item.runId)) return false;
  }
  // While a batch is outstanding the channel can have taken one recipient's message already.
  return !!db.prepare(`SELECT 1 FROM timeline WHERE id=? AND ${roomScope} AND ${value('segmentId')}=? AND occurred_at=?
    AND lower(${value('messageId')})=lower(?) AND ${value('runId')}=?`)
    .get(handoffId(messageId, runId), terminalId, segmentId, row.occurred_at, messageId, runId);
}

function roomTargetRevocation(terminalId, messageId, runId) {
  return { id: revocationId(messageId, runId), kind: 'system_notice', speaker_kind: 'owner', provenance: 'ipc_send',
    body: '', metadata: { roomTerminal: terminalId, messageId: messageId.toLowerCase(), runId } };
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

// Filter after choosing each message's newest revision. A resend supersedes an older failure.
function earlierFailures(db, terminalId, segments) {
  if (!segments.length) return [];
  const rows = db.prepare(`WITH owners AS (
      SELECT MAX(seq) AS latest, MIN(seq) AS first_seq FROM timeline WHERE ${roomScope}
        AND kind='owner_ask' AND ${value('roomEntry.speaker.kind')}='owner'
        AND ${value('roomEntry.segmentId')} IN (SELECT value FROM json_each(?))
      GROUP BY lower(${value('roomEntry.id')})
    ) SELECT ${value('roomEntry')} AS entry FROM owners JOIN timeline ON seq=latest
      WHERE EXISTS (SELECT 1 FROM json_each(${metadata}, '$.roomEntry.deliveries') d
        WHERE d.type='object' AND json_extract(d.value, '$.status')='failed' AND json_extract(d.value, '$.resentAs') IS NULL)
      ORDER BY ${value('roomEntry.at')} DESC, first_seq DESC LIMIT 20`).all(terminalId, JSON.stringify(segments));
  return rows.map(row => JSON.parse(row.entry));
}

function readRoomRecords(db, query) {
  const { terminalId, segmentId, key, owner, sentId, before, limit = 100, runSegments, registeredIds = [], target, deferredAsk, sourceId, askBudget, earlierSegments } = query;
  if (sentId) {
    // Only existence is project-wide. The original and its delivery proofs belong to one pane.
    const row = db.prepare(`SELECT 1 FROM timeline WHERE ${roomRange} AND ${ownerMatch} LIMIT 1`).get(sentId);
    return { available: true, exists: !!row };
  }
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
  if (target) return { available: true, proved: provedTarget(db, terminalId, segmentId, target) };
  if (query.observedRunId) {
    // Replayed events have no segment of their own. A dispatched run first appears on its
    // card, an owner run on its binding, and an intervened run can also have a saved handoff.
    const segment = `COALESCE(${value('roomEntry.segmentId')}, ${value('segmentId')})`;
    const found = db.prepare(`SELECT ${segment} AS segmentId, ${value('roomRun.endedAt')} AS endedAt,
        CASE WHEN ${value('roomEntry.blocks[0].kind')}='dispatch' THEN ${value('roomEntry.speaker')} END AS lead
      FROM timeline WHERE ${roomScope} AND ${segment} IS NOT NULL AND
        (${value('roomRun.id')}=? OR ${value('roomEntry.blocks[0].runId')}=? OR (id GLOB 'room:handoff:*' AND ${value('runId')}=?))
      ORDER BY ${value('roomRun.endedAt')} IS NOT NULL DESC, seq LIMIT 1`)
      .get(terminalId, query.observedRunId, query.observedRunId, query.observedRunId);
    return { available: true, ...(found && { segmentId: found.segmentId, endedAt: found.endedAt, lead: found.lead && JSON.parse(found.lead) }) };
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
    let match = owner ? ownerMatch : `(${value('roomEntry.id')}=? OR substr(${value('roomEntry.id')}, -length(?))=?)`;
    const args = owner ? [key] : [key, suffix, suffix];
    if (query.replyTo && query.runId && !owner) {
      match = `(${match} OR (lower(${value('roomEntry.replyTo.entryId')})=lower(?) AND ${value('roomEntry.speaker.runId')}=?))`;
      args.push(query.replyTo, query.runId);
    }
    const row = db.prepare(`SELECT id, ${value('roomEntry')} AS entry, ${value('roomEvent.decisionKey')} AS replyDecisionKey
      FROM timeline WHERE ${entryScope} AND ${match} ORDER BY seq DESC LIMIT 1`)
      .get(terminalId, ...args);
    const entries = row ? [JSON.parse(row.entry)] : [];
    addStopNext(db, entries);
    return { available: true, entries, ...(row && { recordId: row.id }), ...(query.replyTo && row?.replyDecisionKey && { replyDecisionKey: row.replyDecisionKey }) };
  }
  const sortAt = 'COALESCE(at, -1)';
  const cutoff = before ? `WHERE (${sortAt}, first_seq) < (?, ?)` : '';
  const identity = `CASE WHEN kind='owner_ask' THEN lower(${value('roomEntry.id')}) ELSE ${value('roomEntry.id')} END`;
  const rows = db.prepare(`WITH revisions AS (
    SELECT ${value('roomEntry')} AS entry, ${value('roomEntry.at')} AS at,
      MIN(seq) OVER (PARTITION BY ${identity}) AS first_seq,
      ROW_NUMBER() OVER (PARTITION BY ${identity} ORDER BY seq DESC) AS revision
    FROM timeline WHERE ${entryScope} AND ${value('roomEntry.segmentId')}=?
  ) SELECT entry, at, first_seq AS seq FROM (SELECT * FROM revisions WHERE revision=1) ${cutoff}
    ORDER BY ${sortAt} DESC, first_seq DESC LIMIT ?`).all(terminalId, segmentId, ...(before ? [before.at ?? -1, before.seq] : []), limit);
  const page = rows.map(row => ({ entry: JSON.parse(row.entry), at: row.at, seq: row.seq }));
  addStopNext(db, page.map(row => row.entry));
  return { available: true, rows: page, ...(earlierSegments && { earlier: earlierFailures(db, terminalId, earlierSegments) }) };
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

module.exports = { roomRecord, roomTargetRecord, roomTargetHandoff, roomTargetRevocation, deferredRoomReply, roomRunRecord, readRoomRecords, readRoomHandback };
