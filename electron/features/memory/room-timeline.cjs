const metadata = "CASE WHEN json_valid(metadata_json) THEN metadata_json ELSE '{}' END";
const inputKinds = "kind IN ('owner_ask','session_input','system_notice')";
const leadScope = `(${inputKinds} OR kind='orchestrator_reply') AND provider_session_id=? AND speaker_agent=?
  AND json_extract(${metadata}, '$.terminalId')=?`;
const roleScope = `kind='role_finding' AND speaker_kind='role' AND provenance='finish_role' AND run_id IN (SELECT value FROM json_each(?))
  AND occurred_at>? AND occurred_at<=?`;
const imageCount = `json_extract(${metadata}, '$.imageCount')`;
const present = `NOT EXISTS (SELECT 1 FROM timeline newer WHERE newer.supersedes_id=timeline.id)
  AND (body<>'' OR (${inputKinds} AND ${imageCount}>0))`;
// Older records saved wake-ups and unpaired queue rows before they were marked. Their machine prefixes identify them,
// also when Claude Code stored a long typed notice batch inside its paste wrapper. New rows carry internalKind instead.
const notices = ['[Agentrix] Role run ', '[Agentrix] CI watch '];
const wrapped = prefix => `(instr(ltrim(COALESCE(body, ''), char(9, 10, 13, 32)), '<pasted_content')=1
  AND instr(body, '>' || char(10) || '${prefix}')=instr(body, '>'))`;
// A handback notice (lead-runs.cjs roleEndText) heads its text with one line, `[Agentrix] <seat> (<uuid>) · <outcome>`, the seat
// optionally carrying a specialty and replica number, the outcome one of dispatch-events.cjs ROLE_OUTCOMES. A terminal's echo may wrap it in
// Claude Code's paste block and start it with the notice's id tag (`[Agentrix notice <uuid>] `); both are taken off first.
const hex = count => '[0-9a-fA-F]'.repeat(count);
const uuid = `${hex(8)}-${hex(4)}-${hex(4)}-${hex(4)}-${hex(12)}`;
const OUTCOMES = ['handed back', 'not handed back (failure)', 'stopped by the lead', 'stopped by the owner',
  'stopped because the SSH connection went away', 'stopped', 'failed'].map(text => `'${text}'`).join(', ');
const echoed = `CASE WHEN instr(ltrim(COALESCE(body, ''), char(9, 10, 13, 32)), '<pasted_content')=1
  AND instr(body, '>' || char(10))=instr(body, '>') THEN substr(body, instr(body, '>') + 2) ELSE COALESCE(body, '') END`;
const untagged = `CASE WHEN e GLOB '[[]Agentrix notice ${uuid}] *' THEN substr(e, 56) ELSE e END`;
const headed = `SELECT t, instr(t, ' (') AS p FROM (SELECT ${untagged} AS t FROM (SELECT ${echoed} AS e))`;
const handbackBody = `EXISTS (SELECT 1 FROM (SELECT t, p, substr(t, p + 42) AS r FROM (${headed}))
  WHERE t GLOB '[[]Agentrix] [a-zA-Z]*' AND p BETWEEN 13 AND 71 AND substr(t, 12, p - 12) NOT GLOB '*[^a-zA-Z0-9/#-]*'
  AND substr(t, p, 42) GLOB ' (${uuid}) · ' AND rtrim(substr(r, 1, instr(r || char(10), char(10)) - 1), char(13)) IN (${OUTCOMES}))`;
const legacyPrefixes = [...notices, "Agentrix: the owner has just switched this conversation''s mode", '<task-notification', '<scheduled-task', '<cron-trigger']
  .map(prefix => `instr(COALESCE(body, ''), '${prefix}')=1`).concat(notices.map(wrapped), handbackBody).join(' OR ');
// No-change self-check replies and unpaired queue operations stay out of the room while still claiming their snapshot copy.
const suppressed = `json_extract(${metadata}, '$.suppressedNoChange') IS 1
  OR (kind='session_input' AND turn_id IS NULL AND id GLOB 'terminal-in:claude:*:queue-operation:*')`;
// System wake-ups and notices stay as hidden system markers so replies to them start a separate round.
const internalNotice = `(${inputKinds}) AND (json_extract(${metadata}, '$.internalKind') IS NOT NULL
  OR (kind IN ('session_input','system_notice') AND (${legacyPrefixes})))`;
const visible = `${present} AND NOT (${suppressed})`;
const columns = `id, seq, kind, speaker_kind, speaker_agent, speaker_model, speaker_seat, turn_id, run_id, body, provenance,
  occurred_at, ${imageCount} AS image_count, CASE WHEN ${internalNotice} THEN 1 ELSE 0 END AS is_internal`;

function readRoomTimeline(db, { segment, terminalId, before, limit, matches = [] }) {
  const params = [segment.providerSessionId, segment.agent, terminalId];
  const roleParams = [JSON.stringify(segment.runIds), segment.startedAt ?? 0, segment.endedAt];
  const cutoff = before ? `AND (COALESCE(occurred_at, -1), seq) < (?, ?)` : '';
  const rows = db.prepare(`SELECT ${columns} FROM timeline WHERE ((${leadScope}) OR (${roleScope})) AND ${visible} ${cutoff}
    ORDER BY occurred_at DESC, seq DESC LIMIT ?`).all(...params, ...roleParams, ...(before ? [before.at, before.seq] : []), limit);
  return { available: true, rows, matches: matches.length ? matchSnapshot(db, params, matches) : [] };
}

const MATCH_WINDOW_MS = 2000;
const matchSpeaker = `CASE ? WHEN 'agent' THEN kind='orchestrator_reply'
  WHEN 'owner' THEN kind='owner_ask' AND speaker_kind='owner'
  WHEN 'system' THEN kind IN ('session_input','system_notice') AND speaker_kind IN ('system','unknown')
  ELSE ${inputKinds} AND speaker_kind IN ('owner','unknown','system') END`;

function matchSnapshot(db, params, matches) {
  // Match the bounded live snapshot even when its durable copy lies outside this page.
  const identifiedInput = db.prepare(`SELECT id FROM timeline WHERE ${leadScope} AND ${present} AND (${matchSpeaker})
    AND (substr(id, -length(?))=? OR EXISTS (SELECT 1 FROM timeline_aliases WHERE timeline_id=timeline.id AND substr(id, -length(?))=?))
    ORDER BY seq DESC LIMIT 2`);
  const exactTurn = db.prepare(`SELECT id FROM timeline WHERE ${leadScope} AND ${present} AND (${matchSpeaker})
    AND body=? AND turn_id=? ORDER BY seq DESC LIMIT 2`);
  const nearby = db.prepare(`SELECT id, ABS(occurred_at - ?) AS distance FROM timeline WHERE ${leadScope} AND ${present} AND (${matchSpeaker})
    AND body=? AND occurred_at BETWEEN ? AND ? ORDER BY distance, seq LIMIT ?`);
  const resolved = new Map(), used = new Set();
  function claim(id, row, otherItems = []) {
    if (!row || used.has(row.id)) return;
    resolved.set(id, { id: row.id, ...(otherItems.length && { otherItems }) });
    for (const itemId of otherItems) resolved.set(itemId, null);
    used.add(row.id);
  }

  // Resolve the strongest evidence first, so a close timestamp cannot take a row with a known identity.
  for (const { id, inputId, actor } of matches) {
    if (!inputId || actor === 'agent') continue;
    const suffix = ':' + inputId;
    const rows = identifiedInput.all(...params, actor, suffix, suffix, suffix, suffix);
    if (rows.length === 1) claim(id, rows[0]);
  }
  // Native memory can store several message items as one reply. Require its complete body before replacing that group.
  const repliesByTurn = new Map();
  for (const item of matches) {
    if (item.actor !== 'agent' || !item.turnId || !item.text) continue;
    if (!repliesByTurn.has(item.turnId)) repliesByTurn.set(item.turnId, []);
    repliesByTurn.get(item.turnId).push(item);
  }
  for (const [turnId, replies] of repliesByTurn) {
    if (replies.length < 2) continue;
    const rows = exactTurn.all(...params, 'agent', replies.map(item => item.text).join('\n\n'), turnId);
    if (rows.length === 1) claim(replies[0].id, rows[0], replies.slice(1).map(item => item.id));
  }
  for (const { id, turnId, text, actor } of matches) {
    if (!turnId || resolved.has(id)) continue;
    const rows = exactTurn.all(...params, actor, text, turnId);
    if (rows.length === 1) claim(id, rows[0]);
  }

  const pending = [];
  for (const { id, text, at, actor } of matches) {
    if (!text || resolved.has(id)) continue;
    // At most one row per snapshot entry can be consumed. Keep one extra to detect an equal-distance tie.
    const rows = nearby.all(at, ...params, actor, text, at - MATCH_WINDOW_MS, at + MATCH_WINDOW_MS, matches.length + 1)
      .filter(row => !used.has(row.id));
    if (rows.length) pending.push({ id, rows });
  }
  pending.sort((a, b) => a.rows[0].distance - b.rows[0].distance);
  for (const { id, rows } of pending) {
    const [nearest, next] = rows.filter(row => !used.has(row.id));
    if (nearest && nearest.distance !== next?.distance) claim(id, nearest);
  }
  return matches.map(({ id }) => [id, resolved.get(id) ?? null]);
}

module.exports = { readRoomTimeline };
