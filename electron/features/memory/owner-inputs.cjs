const OWNER_LIMIT = 12, RECENT_LIMIT = 12;
const boardStatus = ['planned', 'queued', 'running', 'waiting', 'blocked', 'changes_requested', 'handed_back', 'verified', 'accepted'];
const currentRow = "NOT EXISTS (SELECT 1 FROM timeline newer WHERE newer.supersedes_id=timeline.id)";
const conversationScope = "provider_session_id=? AND speaker_agent=? AND json_valid(metadata_json) AND json_extract(metadata_json, '$.terminalId')=?";
const ownerAsk = "kind='owner_ask' AND speaker_kind='owner' AND body<>'' AND " + currentRow;

// The provider's thread ID alone does not prove which pane submitted an input.
function readLeadHandoff(db, { terminalId, agent, providerSessionId, replyId } = {}) {
  if (!terminalId || !agent || !providerSessionId) return { available: false, reason: 'conversation_unbound' };
  const scope = [providerSessionId, agent, terminalId];
  const messages = db.prepare(`SELECT body, count(*) OVER () AS total FROM timeline
    WHERE ${conversationScope} AND ${ownerAsk} ORDER BY occurred_at DESC, seq DESC LIMIT ?`).all(...scope, OWNER_LIMIT);
  const replies = db.prepare(`SELECT body, count(*) OVER () AS total FROM timeline
    WHERE ${conversationScope} AND kind='orchestrator_reply' AND body<>'' AND ${currentRow}
    AND turn_id IN (SELECT turn_id FROM timeline WHERE ${conversationScope} AND ${ownerAsk})
    ORDER BY occurred_at DESC, seq DESC LIMIT ?`).all(...scope, ...scope, RECENT_LIMIT);
  const replySaved = !replyId || !!db.prepare(`SELECT 1 FROM timeline WHERE id=? AND kind='orchestrator_reply' AND ${conversationScope}`).get(replyId, ...scope);
  const ownerMessageTotal = messages[0]?.total ?? 0, replyTotal = replies[0]?.total ?? 0;
  return { available: true, replySaved, ownerMessageTotal, replyTotal, ownerMessages: messages.reverse().map(row => row.body),
    replies: replies.reverse().map(row => row.body) };
}

function handoffSection(title, items, total, cap, maxItemBytes) {
  return { title, head: '## ' + title + '\n', items, total, cap, maxItemBytes };
}

// Leave the general project handoff alone. The switch needs totals before caps, and its conversation is read separately.
function readLeadProjectContext(db, reader, { folderLabel = '' } = {}) {
  const rules = reader.listActiveRules(), board = reader.taskBoard({ status: boardStatus, include_done_limit: 5, lean: true });
  if (!Array.isArray(rules) || !board.tasks) return { available: false };
  const taskTitles = new Map(db.prepare('SELECT id,title FROM tasks WHERE id IN (SELECT value FROM json_each(?))')
    .all(JSON.stringify(board.tasks.map(task => task.id))).map(row => [row.id, row.title]));
  const bugs = db.prepare(`SELECT title,severity,count(*) OVER () AS total FROM bugs
    WHERE status IN ('open','investigating') ORDER BY updated_at DESC,id DESC LIMIT 12`).all();
  const checks = db.prepare(`SELECT command,summary,count(*) OVER () AS total FROM checks
    WHERE status IN ('fail','error') AND recorded_at>=? ORDER BY recorded_at DESC,id DESC LIMIT 12`).all(Date.now() - 7 * 86400000);
  const sections = [
    handoffSection('Owner rules', rules.slice(0, 50).map(rule => `- ${rule.title}: ${rule.body}\n`), rules.length, 3 * 1024, 1200),
    handoffSection('Tasks', board.tasks.map(task => `- ${task.id} | ${task.status} | ${taskTitles.get(task.id) ?? task.title}\n`),
      Object.values(board.counts).reduce((sum, count) => sum + count, 0), 4 * 1024, 380),
    handoffSection('Open issues', bugs.map(bug => `- ${bug.title} | ${bug.severity}\n`), bugs[0]?.total ?? 0, 2 * 1024, 540),
    handoffSection('Failed checks', checks.map(check => `- ${check.command} | ${check.summary ?? ''}\n`), checks[0]?.total ?? 0, 2 * 1024, 540),
  ];
  return { available: true, header: '# Project memory for ' + String(folderLabel).slice(0, 240) + '\n', sections };
}

module.exports = { readLeadHandoff, readLeadProjectContext };
