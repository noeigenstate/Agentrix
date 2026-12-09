const { handoffFailedChecks, handoffOpenBugs } = require('./query.cjs');

const ROUND_LIMIT = 12;
const boardStatus = ['planned', 'queued', 'running', 'waiting', 'blocked', 'changes_requested', 'handed_back', 'verified', 'accepted'];
const conversationScope = "provider_session_id=? AND speaker_agent=? AND json_valid(metadata_json) AND json_extract(metadata_json, '$.terminalId')=?";
const conversationObservations = `SELECT id,id AS canonical_id,turn_id,kind,body,occurred_at,seq FROM timeline WHERE ${conversationScope}
    AND (kind='owner_ask' AND speaker_kind='owner' OR kind='orchestrator_reply')
  UNION ALL
  SELECT json_extract(copy.value,'$.id'),timeline.id,json_extract(copy.value,'$.turn_id'),kind,body,occurred_at,seq FROM timeline
    JOIN json_each(CASE WHEN json_valid(metadata_json) THEN metadata_json END, '$.archivedReplies') AS copy ON copy.type='object'
    WHERE kind='orchestrator_reply' AND provider_session_id=? AND speaker_agent=?
      AND json_extract(copy.value,'$.metadata.terminalId')=? AND json_extract(copy.value,'$.provenance')='transcript_backfill'`;

// The provider's thread ID alone does not prove which pane submitted an input.
function readLeadHandoff(db, { terminalId, agent, providerSessionId, replyId } = {}) {
  if (!terminalId || !agent || !providerSessionId) return { available: false, reason: 'conversation_unbound' };
  const scope = [providerSessionId, agent, terminalId, providerSessionId, agent, terminalId];
  const scoped = `SELECT DISTINCT turn_id,kind,body,occurred_at,seq FROM (${conversationObservations}) AS observation
    WHERE body<>'' AND NOT EXISTS (SELECT 1 FROM timeline newer WHERE newer.supersedes_id=observation.canonical_id)`;
  const rows = db.prepare(`WITH scoped AS MATERIALIZED (${scoped}), paired AS (
    SELECT turn_id, max(CASE WHEN kind='owner_ask' THEN occurred_at END) AS at,
      max(CASE WHEN kind='owner_ask' THEN seq END) AS last_seq, count(*) OVER () AS total
    FROM scoped WHERE turn_id IS NOT NULL GROUP BY turn_id
    HAVING max(kind='owner_ask') AND max(kind='orchestrator_reply')
    ORDER BY at DESC,last_seq DESC LIMIT ?
  )
  SELECT scoped.turn_id,kind,body,paired.at,total FROM paired JOIN scoped USING(turn_id)
    ORDER BY paired.at DESC,paired.last_seq DESC,occurred_at,seq`).all(...scope, ROUND_LIMIT);
  const byTurn = new Map();
  for (const row of rows) {
    if (!byTurn.has(row.turn_id)) byTurn.set(row.turn_id, { turnId: row.turn_id, at: row.at, owners: [], replies: [] });
    byTurn.get(row.turn_id)[row.kind === 'owner_ask' ? 'owners' : 'replies'].push(row.body);
  }
  const unpaired = db.prepare(`WITH scoped AS MATERIALIZED (${scoped}) SELECT count(*) AS total
    FROM scoped AS owner WHERE owner.kind='owner_ask' AND NOT EXISTS (
      SELECT 1 FROM scoped WHERE turn_id=owner.turn_id AND kind='orchestrator_reply'
    )`).get(...scope).total;
  const replySaved = !replyId || !!db.prepare(`SELECT 1 FROM (${conversationObservations}) WHERE id=? AND kind='orchestrator_reply'`).get(...scope, replyId);
  return { available: true, replySaved, rounds: [...byTurn.values()], roundTotal: rows[0]?.total ?? 0, unpaired, recordFile: db.dbPath };
}

function handoffSection(title, items, total, cap, maxItemBytes) {
  return { title, head: '## ' + title + '\n', items, total, cap, maxItemBytes };
}

// Leave the general project handoff alone. The switch needs totals before caps, and its conversation is read separately.
function readLeadProjectContext(db, reader, { folderLabel = '' } = {}) {
  const rules = reader.listActiveRules();
  const board = reader.taskBoard({
    status: boardStatus, include_done_limit: 5, lean: true, exclude_stale_waiting: true, exclude_settled: true,
  });
  if (!Array.isArray(rules) || !board.tasks) return { available: false };
  const taskTitles = new Map(db.prepare('SELECT id,title FROM tasks WHERE id IN (SELECT value FROM json_each(?))')
    .all(JSON.stringify(board.tasks.map(task => task.id))).map(row => [row.id, row.title]));
  const { bugs, total: bugTotal } = handoffOpenBugs(db);
  const { checks, total: checkTotal } = handoffFailedChecks(db);
  const taskTotal = Object.values(board.counts).reduce((sum, count) => sum + count, 0) + (board.omitted ?? 0);
  // The new lead reads team memory as a lead does, when the project has any; the closing sentence stays when entries have to yield.
  const team = reader.teamBrief({ lead: true }, { maxBytes: 3 * 1024, itemBytes: 600 });
  // The share grows to hold every locked entry of the owner; the other entries yield as before.
  const teamCap = Math.max(3 * 1024 + 512, team.lockedBytes + 1024);
  const teamSection = { ...handoffSection('Team memory', team.lines.map(line => line + '\n'), team.total, teamCap, 620), footer: team.note + '\n' };
  const sections = [
    handoffSection('Owner rules', rules.slice(0, 50).map(rule => `- ${rule.title}: ${rule.body}\n`), rules.length, 3 * 1024, 1200),
    ...(team.total ? [teamSection] : []),
    handoffSection('Tasks', board.tasks.map(task => `- ${task.id} | ${task.status} | ${taskTitles.get(task.id) ?? task.title}\n`),
      taskTotal, 4 * 1024, 380),
    handoffSection('Open issues', bugs.map(bug => `- ${bug.title} | ${bug.severity}\n`), bugTotal, 2 * 1024, 540),
    handoffSection('Failed checks', checks.map(check => `- ${check.command} | ${check.summary ?? ''}\n`), checkTotal, 2 * 1024, 540),
  ];
  return { available: true, header: '# Project memory for ' + String(folderLabel).slice(0, 240) + '\n', sections };
}

module.exports = { readLeadHandoff, readLeadProjectContext };
