// Development memory handed from one CLI to the next in the same folder. Claude Code and Codex each remember only their
// own conversations, so a new session of either starts knowing nothing of the work done here before. When one starts,
// the folder's permanent memory (project-memory.cjs) is brought up to date and its latest rounds are written down for
// it, with where the whole history is; the startup note (startupNote) tells it to read this before its first reply, so
// the person does nothing to carry the work over. Kept in Agentrix's own data, never in the project.
const { existsSync } = require('node:fs');
const { writeFileAtomic } = require('../../atomic-write.cjs');
const { gather, writeMemoryBook, renderRound, forAgents } = require('./project-memory.cjs');
const { scrubText } = require('./skill-privacy.cjs');
const { adapterOf } = require('../cli-adapters/registry.cjs');

const { plain } = require('../routing/mode-notes.cjs');
const { CATALOG_TITLE, CATALOG_HELP } = require('../memory/query.cjs');

const ROUND_LIMIT = 12, CONTEXT_LIMIT = 16 * 1024 - Buffer.byteLength(forAgents(''));
const EMPTY_HANDOFF = forAgents('No earlier work is included in this handoff.\n');
// A lead switch hands over more than a new session's start: the recent conversation, the roles it leaves and the project.
const SWITCH_LIMIT = 32 * 1024;
const FOOTER = 'Use memory_search, memory_get, task_board or file_history for details.';

const bytes = text => Buffer.byteLength(text);
// The longest prefix within max bytes that ends on a character boundary, with mark appended when cut.
function cut(text, max, mark = '…') {
  const buffer = Buffer.from(text);
  if (buffer.length <= max) return text;
  let end = Math.max(0, max - bytes(mark));
  while (end > 0 && (buffer[end] & 0xc0) === 0x80) end--;
  return buffer.subarray(0, end).toString('utf8') + mark;
}
const boundedContext = (text, limit = CONTEXT_LIMIT) => cut(text, limit, '…\n');

// The handoff for a CLI starting in a folder, from its memory (folder as the memory names it; label as the CLI knows
// it), or null when nothing was ever done there. withBook: name the whole memory's file, which only a CLI on this
// computer can open.
function earlierWork(label, count, book) {
  return `# Earlier work in this folder\n\nFolder: ${label}\nWritten by Agentrix when this session started: the latest ${Math.min(ROUND_LIMIT, count)} of ${count} rounds `
    + `worked here with Claude Code or Codex, newest first. If one is from the conversation you are resuming, you already have it.\n`
    + (book ? `The whole history is kept in ${book.replace(/\\/g, '/')}: read it when the work needs more than this.\n` : '') + '\n';
}

async function handoffText(memoryDir, folder, label = folder, withBook = true) {
  const { file: book, rounds } = await writeMemoryBook(memoryDir, folder);
  if (!rounds.length) return null;
  let text = earlierWork(label, rounds.length, withBook ? book : null);
  for (const round of rounds.slice(-ROUND_LIMIT).reverse()) {
    const part = renderRound(round) + '\n';
    text += part;
    if (Buffer.byteLength(text) > CONTEXT_LIMIT) break;
  }
  return boundedContext(text);
}

// The terminal can start while the project memory is still being read.
function ensureHandoff(file, replace = false) {
  if (replace || !existsSync(file)) writeFileAtomic(file, EMPTY_HANDOFF);
}

async function writeHandoff(file, cwd, { memoryDir, codexHome, claudeHome, readContext, roleNoticeSender, current = () => true } = {}) {
  const context = await readContext?.({ folderLabel: cwd, maxBytes: CONTEXT_LIMIT });
  if (context?.timedOut || !current()) return false;
  let text = context?.empty === false ? boundedContext(context.markdown) : null;
  if (!context || context.available === false) {
    await gather(memoryDir, cwd, { codexHome, claudeHome }, roleNoticeSender);
    text = await handoffText(memoryDir, cwd);
  }
  else if (context.empty) text = await handoffText(memoryDir, cwd);
  if (!current()) return false;
  writeFileAtomic(file, text ? forAgents(text) : EMPTY_HANDOFF);
  return !!text;
}

const cliName = (agent, model) => `${adapterOf(agent)?.manifest.label ?? agent ?? 'another CLI'}${model ? ` (${model})` : ''}`;
const oneLine = value => String(value ?? '').replace(/\s+/g, ' ').trim();
const scrubSecrets = text => scrubText(text, { secretsOnly: true }).text;
const RUN_STATES = { running: 'running', ended: 'ended, result not read yet' };
const quote = text => text.split('\n').map(line => '> ' + line).join('\n');

function roleEntry({ run_id, seat, title, status, question }) {
  const label = oneLine(title), ask = oneLine(question);
  const state = status === 'waiting' ? 'waiting for an answer' + (ask ? ': ' + cut(ask, 600) : '') : RUN_STATES[status] ?? 'running';
  return { text: '- ' + [oneLine(run_id), oneLine(seat) || 'unassigned', cut(label, 300) || 'untitled', state].join(' | ') + '\n',
    shortened: bytes(label) > 300 || bytes(ask) > 600 };
}

function repositoryLines(repo) {
  if (!repo) return '';
  return [['Branch', repo.branch], ['HEAD', repo.head], ['Uncommitted files', repo.uncommitted], ['Unpushed commits', repo.unpushed]]
    .map(([name, value]) => `- ${name}: ${cut(oneLine(value) || 'unknown', 220)}\n`).join('');
}

function previousConversation({ fromSessionId, fromAgent, terminalId, recordFile }) {
  const session = cut(oneLine(fromSessionId), 220);
  if (!session) return 'The previous CLI did not assign a conversation ID, so there is no saved conversation to resume.\n';
  const scope = `provider_session_id = ${JSON.stringify(session)}`;
  const record = recordFile ? `the project record ${JSON.stringify(recordFile.replace(/\\/g, '/'))}`
    : "the project's Agentrix SQLite record, in Git's agentrix directory or in the app data folder for a project without Git";
  const pane = terminalId ? ` and the metadata terminalId ${JSON.stringify(terminalId)}` : '';
  return `The previous conversation (session ${session}) is kept in history and can be resumed.\n`
    + `For earlier messages from session ${session}, use node:sqlite with a read-only connection to ${record}. `
    + `Read the timeline rows by ${scope}, speaker_agent ${JSON.stringify(fromAgent ?? '')}${pane}; use memory_get with entity_type=timeline and the row id for the full entry.\n`;
}

function message(label, value) {
  const text = scrubSecrets(String(value).replace(/\r\n?/g, '\n'));
  const heading = `### ${label}\n`, whole = heading + quote(text) + '\n';
  return { text, heading, whole, size: bytes(whole) };
}

// Count Unicode code points while reserving a Markdown quote marker for every new line.
function shortenMessage(message, budget) {
  const { text, heading, whole, size } = message;
  if (size <= budget) return { text: whole };
  let sizeLeft = budget - bytes(heading + '> …\n'), end = 0, omitted = 0;
  for (const char of text) {
    sizeLeft -= bytes(char) + (char === '\n' ? 2 : 0);
    if (sizeLeft >= 0) end += char.length;
    else omitted++;
  }
  return { text: heading + quote(text.slice(0, end) + '…') + '\n', shortened: omitted };
}

function roundMessages({ owners, replies }) {
  return [...owners.map(text => message('Owner', text)), ...replies.map(text => message('Orchestrator', text))];
}

function recentRounds(rounds, budget) {
  const grouped = rounds.map(roundMessages), rendered = new Map();
  const bySize = grouped.flat().sort((a, b) => a.size - b.size);
  let room = budget - grouped.length * 2;
  for (const [index, item] of bySize.entries()) {
    const row = shortenMessage(item, Math.floor(room / (bySize.length - index)));
    rendered.set(item, row); room -= bytes(row.text);
  }
  return grouped.map((messages, index) => ({
    text: messages.map(item => rendered.get(item).text).join('') + '\n',
    shortened: messages.flatMap(item => {
      const { shortened } = rendered.get(item);
      return shortened ? [`recent round ${index + 1}, ${item.heading.startsWith('### Owner') ? 'owner message' : 'reply'}: ${shortened} characters omitted`] : [];
    }),
  }));
}

const HISTORY_TOOL = 'with node:sqlite by the previous session id and memory_get';
const BASE_PARTS = {
  'Owner rules': { rank: 3, unit: 'rules', where: 'with memory_search' },
  [CATALOG_TITLE]: { rank: 3, unit: 'keys', where: 'with memory_search' },
  'Open commitments': { rank: 4, unit: 'commitments', where: 'with memory_search', cap: 1024 },
  'Candidate rules': { rank: 5, unit: 'candidates', where: 'with memory_search' },
  'Key conclusions': { rank: 4, unit: 'conclusions', where: 'with memory_search', cap: 2 * 1024 },
  '关键结论': { rank: 4, unit: 'conclusions', where: 'with memory_search', cap: 2 * 1024 },
  Tasks: { rank: 4, unit: 'tasks', where: 'with task_board' },
  'Open issues': { rank: 5, unit: 'issues', where: 'with memory_search' },
  'Failed checks': { rank: 5, unit: 'checks', where: 'with check_result or memory_search' },
  'Open issues and failed checks': { rank: 5, unit: 'lines', where: 'with memory_search or check_result' },
};
const EXTRACTED_SECTIONS = [CATALOG_TITLE, 'Open commitments'];

function orderBaseSections(sections) {
  if (!sections?.length || !sections.some(item => EXTRACTED_SECTIONS.includes(item.title))) return sections ?? [];
  const extracted = EXTRACTED_SECTIONS.flatMap(title => sections.filter(item => item.title === title));
  const rest = sections.filter(item => !EXTRACTED_SECTIONS.includes(item.title));
  const rulesIndex = rest.findIndex(item => item.title === 'Owner rules');
  rest.splice(rulesIndex >= 0 ? rulesIndex + 1 : 0, 0, ...extracted);
  return rest;
}

function periodBounds(entry) {
  if (!entry || typeof entry !== 'object') return null;
  const meta = entry.meta && typeof entry.meta === 'object' ? entry.meta : {};
  const day = entry.day ?? meta.day ?? null;
  const firstAt = entry.first_at ?? meta.first_at ?? null;
  const lastAt = entry.last_at ?? meta.last_at ?? null;
  return day || (firstAt != null && lastAt != null) ? { day, firstAt, lastAt } : null;
}

function roundCoveredBy(round, bounds) {
  if (round?.at == null) return false;
  const utcDay = new Date(round.at).toISOString().slice(0, 10);
  return bounds.some(({ day, firstAt, lastAt }) =>
    (firstAt != null && lastAt != null && round.at >= firstAt && round.at <= lastAt) || (day && utcDay === day));
}

function formatPeriodSummary(entry) {
  if (typeof entry === 'string') return entry.endsWith('\n') ? entry : entry + '\n';
  const title = oneLine(entry.title || (entry.day ? `Period summary ${entry.day}` : 'Period summary'));
  const body = String(entry.body ?? '').replace(/\r\n?/g, '\n').trimEnd();
  const ref = entry.id ? ` [digest:${oneLine(entry.id)}]` : '';
  return `### ${title}${ref}\n${body ? body + '\n' : ''}\n`;
}

function earlierConversationPart(rounds, roundTotal, periodSummaries, earlierIssue) {
  const summaries = Array.isArray(periodSummaries) ? periodSummaries.filter(Boolean) : [];
  if (!summaries.length) {
    if (!(roundTotal > 3 || earlierIssue)) return null;
    return part('## Earlier conversation\n',
      rounds.slice(3).map(round => roundMessages(round).map(item => item.whole).join('') + '\n'), {
        name: 'Earlier conversation', rank: 6, unit: 'rounds', where: HISTORY_TOOL,
        total: Math.max(0, roundTotal - 3), unavailable: earlierIssue,
      });
  }
  const earlierRounds = rounds.slice(3);
  const bounds = summaries.map(periodBounds).filter(Boolean);
  const uncovered = bounds.length && earlierRounds.some(round => round?.at != null)
    ? earlierRounds.filter(round => !roundCoveredBy(round, bounds)) : [];
  const entries = [
    ...uncovered.map(round => roundMessages(round).map(item => item.whole).join('') + '\n'),
    ...summaries.map(formatPeriodSummary),
  ];
  return part('## Earlier conversation\n', entries, {
    name: 'Earlier conversation', rank: 6, unit: uncovered.length ? 'entries' : 'summaries',
    where: HISTORY_TOOL, total: entries.length, unavailable: earlierIssue,
  });
}

function part(heading, entries = [], spec = {}) {
  const head = scrubSecrets(heading), items = [];
  const footer = spec.footer ?? '';
  let size = bytes(head + footer) + 1;
  for (const entry of entries) {
    const text = scrubSecrets(entry.text ?? entry);
    const clipped = spec.maxItemBytes && bytes(text) > spec.maxItemBytes;
    const value = clipped ? cut(text.trimEnd(), spec.maxItemBytes - 1) + '\n' : text;
    if (spec.cap && size + bytes(value) > spec.cap) break;
    items.push({ text: value, shortened: entry.shortened || !!clipped });
    size += bytes(value);
  }
  return { rank: 0, total: entries.length, ...spec, head, footer, items, bytes: size,
    dropped: !!spec.unavailable || !items.length && entries.length > 0 };
}

function omissions(parts) {
  const lines = [];
  for (const { items, total, unit, name, where, unavailable } of parts) {
    if (unavailable) { lines.push(`- Omitted: ${name} (${unavailable}); find it ${where}.`); continue; }
    const lost = total - items.length, label = `${unit} of ${name}`;
    if (lost) lines.push(`- Omitted: ${lost === total ? 'all ' + total : `${lost} of ${total}`} ${label}; find them ${where}.`);
    const clipped = items.filter(item => item.shortened === true).length;
    if (clipped) lines.push(`- Omitted: part of ${clipped} of ${total} ${label}; read the full entries ${where}.`);
    for (const item of items) for (const message of Array.isArray(item.shortened) ? item.shortened : []) {
      lines.push(`- Omitted: ${message}; read the full message ${where}.`);
    }
  }
  return lines.length ? '## Omitted from this handoff\n' + lines.join('\n') + '\n' : '';
}

function writeParts(parts, limit) {
  let total = bytes(FOOTER) + parts.reduce((sum, item) => sum + (item.dropped ? 0 : item.bytes), 0);
  const over = () => { const omitted = omissions(parts); return total + (omitted ? bytes(omitted) + 1 : 0) > limit; };
  const order = parts.filter(item => item.rank > 0).sort((a, b) => b.rank - a.rank || parts.indexOf(b) - parts.indexOf(a));
  for (const item of order) {
    while (!item.dropped && over()) {
      if (item.items.length) {
        const removed = bytes(item.items.pop().text);
        item.bytes -= removed; total -= removed;
      }
      if (!item.items.length) { total -= item.bytes; item.dropped = true; }
    }
  }
  const body = parts.filter(item => !item.dropped).map(item => item.head + item.items.map(value => value.text).join('') + item.footer).join('\n');
  const tail = [omissions(parts), FOOTER].filter(Boolean).join('\n');
  if (bytes(body) + bytes(tail) + 1 <= limit) return body + '\n' + tail;
  // A pathological number of messages in a single turn can exhaust even the reserved space.
  const where = '\nSome conversation text exceeded the handoff limit. Read it ' + HISTORY_TOOL + '.\n';
  return cut(body, Math.max(0, limit - bytes(where + tail))) + where + cut(tail, Math.max(0, limit - bytes(where) - 3));
}

function buildHandoffText(base, details, { limit = SWITCH_LIMIT } = {}) {
  const { fromAgent, fromModel, toAgent, toModel, at = Date.now(), activeRuns, repo, rounds = [], roundTotal = rounds.length,
    conversationIssue, earlierIssue = conversationIssue, unpaired, replySaved = true } = details;
  const when = new Date(at), time = Number.isNaN(when.getTime()) ? 'an unknown time' : when.toISOString();
  const start = `# Lead switch handoff\n\nAgentrix moved this conversation from ${cliName(fromAgent, fromModel)} to ${cliName(toAgent, toModel)} at ${time}. `
    + 'You are the new lead and carry on the work in progress.\n' + previousConversation(details);
  const roleTools = 'with roles_status, wait_roles, answer_role, role_result and stop_role';
  const roles = '## Roles you inherit\n' + (activeRuns?.length ? `Take over these roles ${roleTools}. Do not dispatch them again.\n`
    : activeRuns ? 'No role is running or waiting to be read.\n' : '');
  const parts = [
    part(start),
    part(roles, activeRuns?.map(roleEntry), { name: 'Roles you inherit', unit: 'roles', where: roleTools,
      cap: Math.min(5 * 1024, Math.floor(limit / 5)), unavailable: activeRuns ? null : 'role list unavailable' }),
    part('## Repository\n' + repositoryLines(repo), [], { name: 'Repository', where: 'with git status', unavailable: repo ? null : 'Git state unavailable' }),
  ];
  if (repo?.files && repo.uncommitted > 0) parts.push(part('Changed files\n', repo.files.map(file => '- ' + oneLine(file) + '\n'),
    { name: 'Changed files', rank: 1, unit: 'paths', where: 'with git status', total: repo.uncommitted, cap: 2500, maxItemBytes: 300 }));
  if (repo && repo.unpushed == null) parts.push(part('', [], { name: 'Unpushed commits', where: 'with git rev-list', unavailable: 'count unavailable' }));
  const heading = '## Recent conversation\n';
  const reserve = Math.min(2300, Math.floor(limit / 5));
  const recentBudget = limit - reserve - bytes(heading + FOOTER) - parts.reduce((sum, item) => sum + item.bytes, 0);
  parts.push(part(heading + (rounds.length ? '' : 'No paired owner rounds were available.\n'), recentRounds(rounds.slice(0, 3), recentBudget),
    { name: 'Recent conversation', unit: 'rounds', where: HISTORY_TOOL, unavailable: conversationIssue }));
  if (unpaired || !replySaved) parts.push(part('', [], { name: 'Unpaired conversation records', where: HISTORY_TOOL,
    unavailable: [unpaired && `${unpaired} owner messages without a saved matching reply`, !replySaved && 'the last reply could not be confirmed'].filter(Boolean).join(', ') }));
  const baseEarlier = (base?.sections ?? []).find(item => item.title === 'Earlier conversation' && item.items?.length);
  const periodSummaries = details.periodSummaries ?? details.earlierSummaries ?? base?.periodSummaries ?? baseEarlier?.items ?? [];
  for (const { title, head, items, ...limits } of orderBaseSections(base?.sections)) {
    if (title === 'Earlier conversation' && baseEarlier && periodSummaries === baseEarlier.items) continue;
    if (items?.length || limits.total || limits.unavailable) {
      const heading = head || (title && items?.length ? `## ${title}\n` : '');
      parts.push(part(heading, items, { name: title, unit: 'entries', where: 'with memory_search', ...BASE_PARTS[title], ...limits }));
    }
  }
  const earlier = earlierConversationPart(rounds, roundTotal, periodSummaries, earlierIssue);
  if (earlier) parts.push(earlier);
  return writeParts(parts, limit);
}

// The note both CLIs get at start: what the reading view shows; for a local folder, where its handoff is; and the
// project's skills, how they grow and that they carry nothing personal. Paths are written with forward slashes: the
// note travels inside a TOML string to Codex, where a backslash escapes. It holds no double quote or line break.
// takeover: { fromAgent, fromModel } when the session takes over from a lead on another CLI; its handoff is the switch's.
function startupNote(readingNote, file, skills, launch = null, dispatchHelper = null, takeover = null) {
  // The homework card shows these three parts first (src/features/home/delivery.ts); the labels are what it reads.
  let note = `${readingNote} When you finish a task, end your reply with a delivery summary for the user to grade: a line 【交付】, then for a fix three lines 问题：(the problem solved) 原因：(its specific cause) 结果：(the outcome and how it was verified), `
    + 'or for an optimization three lines 优化：(what was optimized) 解决：(the problem it solves) 对比：(before and after, with numbers when measured). One or two plain sentences each, with these labels exactly.';
  if (dispatchHelper === '{AGENTRIX_DISPATCH}') note += ' {AGENTRIX_DISPATCH_NOTE}';
  else if (dispatchHelper) note += ` Dispatch helper: node ${dispatchHelper.replace(/\\/g, '/')} — start every command-line Codex or Claude worker through it; a call made from a terminal is rerouted through it automatically, and a Claude worker follows your run mode (see the agent-dispatch rules).`;
  if (takeover) note += ` You are taking over work in progress from ${cliName(takeover.fromAgent, takeover.fromModel)}, the previous lead of this conversation. `
    + `Before your first reply, read ${file ? `the whole file ${file.replace(/\\/g, '/')}` : 'the lead switch handoff Agentrix gave you'}: `
    + 'the recent conversation, the roles you inherit and the project state. Take over those roles with roles_status, wait_roles, answer_role, role_result and stop_role; '
    + 'do not dispatch a running role again and do not redo finished work. Use memory_search, memory_get, task_board or file_history for details.';
  else if (file) note += ` Before your first reply in this session, read the file ${file.replace(/\\/g, '/')} for any recent development work in this folder. `
    + 'Use memory_search, task_board or file_history for more detail. Do not mention reading it unless asked.';
  if (takeover || file) note += ` Follow repository rules and Owner rules first. Check the project memory catalog for owner decisions and requirements. ${CATALOG_HELP}`
    + ' Save shared project knowledge with memory_remember instead of writing it to your CLI memory files.';
  if (skills) note += ` This project keeps its skills in ${skills.replace(/\\/g, '/')} (a folder per skill holding a SKILL.md that starts with name and description front matter). `
    + 'When you take on a task, look there and follow the skills whose description fits. When the work shows a procedure, convention or lesson that will come up again in this project, '
    + 'create or update a skill there: short, specific, and tested. Skills are committed to the repository and shared, so never write personal or private data into them: '
    + 'no names of people, email addresses, phone numbers, user names, home folder paths, host names or IP addresses, passwords, tokens or keys; write placeholders such as <home>, <user>, <host> or <secret> instead.';

  return plain(launch?.note ? note + ' ' + launch.note : note);
}

module.exports = { ensureHandoff, writeHandoff, handoffText, startupNote, boundedContext, CONTEXT_LIMIT, buildHandoffText, SWITCH_LIMIT };
