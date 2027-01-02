// Development memory handed from one CLI to the next in the same folder. Claude Code and Codex each remember only their
// own conversations, so a new session of either starts knowing nothing of the work done here before. When one starts,
// the folder's permanent memory (project-memory.cjs) is brought up to date and its latest rounds are written down for
// it, with where the whole history is; the startup note (startupNote) tells it to read this before its first reply, so
// the person does nothing to carry the work over. Kept in Agentrix's own data, never in the project.
const { existsSync, readdirSync, readFileSync } = require('node:fs');
const path = require('node:path');
const { writeFileAtomic } = require('../../atomic-write.cjs');
const { gather, writeMemoryBook, renderRound, forAgents } = require('./project-memory.cjs');
const { scrubText } = require('./skill-privacy.cjs');
const { adapterOf } = require('../cli-adapters/registry.cjs');

const { plain } = require('../routing/mode-notes.cjs');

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
const RUN_STATES = { running: 'running', unknown: 'unknown, check it with role_result', ended: 'ended, result not read yet' };
const quote = text => text.split('\n').map(line => '> ' + line).join('\n');

function roleEntry({ run_id, seat, title, status }) {
  const label = oneLine(title);
  return { text: '- ' + [oneLine(run_id), oneLine(seat) || 'unassigned', cut(label, 300) || 'untitled', RUN_STATES[status] ?? 'running'].join(' | ') + '\n',
    shortened: bytes(label) > 300 };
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
  'Team memory': { rank: 4, unit: 'entries', where: 'with memory_search (kinds ["entry"])' },
  Tasks: { rank: 4, unit: 'tasks', where: 'with task_board' },
  'Open issues': { rank: 5, unit: 'issues', where: 'with memory_search' },
  'Failed checks': { rank: 5, unit: 'checks', where: 'with check_result or memory_search' },
  'Open issues and failed checks': { rank: 5, unit: 'lines', where: 'with memory_search or check_result' },
};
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
  const roleTools = 'with roles_status, wait_roles, role_result and stop_role';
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
  for (const { title, head, items, ...limits } of base?.sections ?? []) {
    if (items?.length || limits.total || limits.unavailable) {
      const heading = head || (title && items?.length ? `## ${title}\n` : '');
      parts.push(part(heading, items, { name: title, unit: 'entries', where: 'with memory_search', ...BASE_PARTS[title], ...limits }));
    }
  }
  if (roundTotal > 3 || earlierIssue) {
    parts.push(part('## Earlier conversation\n', rounds.slice(3).map(round => roundMessages(round).map(item => item.whole).join('') + '\n'),
      { name: 'Earlier conversation', rank: 6, unit: 'rounds', where: HISTORY_TOOL, total: Math.max(0, roundTotal - 3), unavailable: earlierIssue }));
  }
  return writeParts(parts, limit);
}

const REMOTE_DISPATCH = '{AGENTRIX_DISPATCH}';
const RULES_FIRST = ' Follow repository rules and Owner rules first.';
const handoffSentence = file => ` Before your first reply in this session, read the file ${file.replace(/\\/g, '/')} for any recent development work in this folder. `
  + 'Use memory_search, task_board or file_history for more detail. Do not mention reading it unless asked.';

// Whether a local skills folder holds a usable skill: a folder whose SKILL.md opens with front matter naming and describing it.
function hasSkills(folder) {
  let entries;
  try { entries = readdirSync(folder, { withFileTypes: true }); } catch { return false; }
  return entries.some(entry => {
    if (!entry.isDirectory()) return false;
    let text;
    try { text = readFileSync(path.join(folder, entry.name, 'SKILL.md'), 'utf8'); } catch { return false; }
    const head = /^﻿?---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text)?.[1] ?? '';
    return /^name:[ \t]*\S/m.test(head) && /^description:[ \t]*\S/m.test(head);
  });
}

// The note both CLIs get at start: what the reading view shows; for a local folder, where its handoff is; and the
// project's skills, how they grow and that they carry nothing personal. Paths are written with forward slashes: the
// note travels inside a TOML string to Codex, where a backslash escapes. It holds no double quote or line break.
// takeover: { fromAgent, fromModel } when the session takes over from a lead on another CLI; its handoff is the switch's.
// A local folder without a usable skill gets no skills sentence, so a small project is not led to write one; an SSH note
// (dispatchHelper REMOTE_DISPATCH) cannot see the server's folder and keeps it.
// position: of a split lead (shared/positions.mjs), by default the launch's. The owner reads no reply of the manager, so it is told nothing of them.
function startupNote(readingNote, file, skills, launch = null, dispatchHelper = null, takeover = null, position = launch?.position) {
  // The homework card shows these three parts first (src/features/home/delivery.ts); it reads the labels in either language, and which one to write in is the agent's choice.
  let note = position === 'manager' ? 'Your replies here are working notes: the Researcher tells the owner.'
    : readingNote + ' When you finish a task, end your reply with a delivery summary: a line 【交付】 or Delivery, '
    + 'then three lines, for a fix 问题：/Problem: 原因：/Cause: 结果：/Result: (and how verified), '
    + 'for an optimization 优化：/Optimization: 解决：/Solves: 对比：/Before and after: (measured numbers). '
    + 'One or two plain sentences each, with these labels exactly, either set.';
  const remote = dispatchHelper === REMOTE_DISPATCH;
  if (remote) note += ' {AGENTRIX_DISPATCH_NOTE}';
  else if (dispatchHelper) note += ` Dispatch helper: node ${dispatchHelper.replace(/\\/g, '/')} — start every command-line Codex or Claude worker through it; a call made from a terminal is rerouted through it automatically, and a Claude worker follows your run mode (see the agent-dispatch rules).`;
  if (takeover) note += ` You are taking over work in progress from ${cliName(takeover.fromAgent, takeover.fromModel)}, the previous lead of this conversation. `
    + `Before your first reply, read ${file ? `the whole file ${file.replace(/\\/g, '/')}` : 'the lead switch handoff Agentrix gave you'}: `
    + 'the recent conversation, the roles you inherit and the project state. Take over those roles with roles_status, wait_roles, role_result and stop_role; '
    + 'do not dispatch a running role again and do not redo finished work. Use memory_search, memory_get, task_board or file_history for details.';
  else if (file) note += handoffSentence(file);
  if (takeover || file) note += RULES_FIRST;
  if (skills && (remote || hasSkills(skills))) note += ` Project skills: ${skills.replace(/\\/g, '/')}, a folder each with a SKILL.md (name and description front matter). `
    + 'For each task, look there and follow the skills whose description fits. Create or change a skill only when the owner asks, when this work makes one outdated or wrong, '
    + 'or when it yields a tested multi-step procedure later tasks will repeat. '
    + 'Never write one for an ordinary task, a bug fix, a test summary or common knowledge. They are committed and shared: never write personal or private data into them '
    + '(people, emails, phone numbers, user names, home paths, hosts, IP addresses, passwords, tokens, keys), but placeholders such as <home> or <user>.';

  return plain(launch?.note ? note + ' ' + launch.note : note);
}

// A local startup note without its handoff reading when the refreshed handoff holds only the placeholder, so a session in a
// folder with no earlier work does not open it. The note is made before the handoff is refreshed: apply this after the
// refresh. A takeover note and an unreadable or filled handoff keep the note as it is.
function withoutEmptyHandoff(context, file) {
  if (typeof context !== 'string' || !file) return context;
  let text;
  try { text = readFileSync(file, 'utf8'); } catch { return context; }
  return text === EMPTY_HANDOFF ? context.replace(plain(handoffSentence(file) + RULES_FIRST), '') : context;
}

module.exports = { ensureHandoff, writeHandoff, handoffText, startupNote, withoutEmptyHandoff, boundedContext, CONTEXT_LIMIT, buildHandoffText, SWITCH_LIMIT };
