// Development memory handed from one CLI to the next in the same folder. Claude Code and Codex each remember only their
// own conversations, so a new session of either starts knowing nothing of the work done here before. When one starts,
// the folder's permanent memory (project-memory.cjs) is brought up to date and its latest rounds are written down for
// it, with where the whole history is; the startup note (startupNote) tells it to read this before its first reply, so
// the person does nothing to carry the work over. Kept in Agentrix's own data, never in the project.
const { existsSync } = require('node:fs');
const { writeFileAtomic } = require('../../atomic-write.cjs');
const { gather, readArchive, writeMemoryBook, renderRound, forAgents } = require('./project-memory.cjs');
const { scrubText } = require('./skill-privacy.cjs');
const { adapterOf } = require('../cli-adapters/registry.cjs');

const { plain } = require('../routing/mode-notes.cjs');

const ROUND_LIMIT = 12, CONTEXT_LIMIT = 16 * 1024 - Buffer.byteLength(forAgents(''));
const EMPTY_HANDOFF = forAgents('No earlier work is included in this handoff.\n');
// A lead switch hands over more than a new session's start: the old lead's note, the roles it leaves and the project.
const SWITCH_LIMIT = 32 * 1024, OWNER_MESSAGE_COUNT = 6, OWNER_MESSAGE_BYTES = 6 * 1024;
const FOOTER = 'Use memory_search, memory_get, task_board or file_history for details.';
const CUT_LINE = '- Omitted: the rest of the switch details and role list; list the roles with roles_status.';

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

async function readHandoffRounds(memoryDir, folder) {
  const rounds = await readArchive(memoryDir, folder);
  if (!rounds.length) return null;
  const items = rounds.slice(-ROUND_LIMIT).reverse().map(round => renderRound(round) + '\n');
  return { sections: [{ title: 'Earlier work in this folder', head: earlierWork(folder, rounds.length), items }] };
}

// The terminal can start while the project memory is still being read.
function ensureHandoff(file, replace = false) {
  if (replace || !existsSync(file)) writeFileAtomic(file, EMPTY_HANDOFF);
}

async function writeHandoff(file, cwd, { memoryDir, codexHome, claudeHome, readContext, current = () => true } = {}) {
  const context = await readContext?.({ folderLabel: cwd, maxBytes: CONTEXT_LIMIT });
  if (context?.timedOut || !current()) return false;
  let text = context?.empty === false ? boundedContext(context.markdown) : null;
  if (!context || context.available === false) {
    await gather(memoryDir, cwd, { codexHome, claudeHome });
    text = await handoffText(memoryDir, cwd);
  }
  else if (context.empty) text = await handoffText(memoryDir, cwd);
  if (!current()) return false;
  writeFileAtomic(file, text ? forAgents(text) : EMPTY_HANDOFF);
  return !!text;
}

const cliName = (agent, model) => `${adapterOf(agent)?.manifest.label ?? agent ?? 'another CLI'}${model ? ` (${model})` : ''}`;
const oneLine = value => String(value ?? '').replace(/\s+/g, ' ').trim();
// Quoted, so the headings of a note or a message cannot pose as sections of the handoff.
const quote = text => String(text).replace(/\r\n?/g, '\n').split('\n').map(line => `> ${line}`.trimEnd()).join('\n');

const HEADINGS = {
  en: ['Current goal', 'Done', 'In progress', 'Next steps', 'Agreements and decisions with the owner', 'Open problems and questions for the owner', 'Cautions',
    'Workspace state'],
  zh: ['当前目标', '已经完成的', '正在进行的', '下一步打算', '和主人的约定与决定', '未解决的问题与等主人回答的事', '注意事项', '工作区现状'],
};
const GIVEN_SECRET = { en: 'the owner gave one; ask again when needed', zh: '主人给过，需要时再问' };
const LEAD_REQUEST = '<agentrix-handoff> [Agentrix] This is a handoff request from Agentrix, not a new task from the owner.';
const handoffLanguage = language => /^(?:zh|chinese)|中文/i.test(language || '') ? 'zh' : 'en';

function leadNoteProblem(note, language) {
  const lines = note.split(/\r?\n/).map(line => line.trim().replace(/^(?:#+|\d+[.)])\s*|\*\*/g, '').replace(/[:：]$/, '').trim().toLowerCase());
  const required = HEADINGS[handoffLanguage(language)];
  const missing = required.filter(heading => !lines.includes(heading.toLowerCase()));
  const headings = new Set(required.map(heading => heading.toLowerCase()));
  const short = [...lines.filter(line => !headings.has(line)).join('').replace(/\s/g, '')].length < 40;
  return [short && 'the note is too short', missing.length && 'missing headings: ' + missing.join(', ')].filter(Boolean).join('; ');
}

// The message Agentrix sends the old lead before a switch. Its reply is the last one the owner sees there and the core
// of the new lead's handoff. One line without double quotes, so any CLI's input takes it.
function leadHandoffPrompt({ toAgent, toModel, language } = {}) {
  const lang = handoffLanguage(language);
  const [goal, done, progress, next, agreed, open, cautions, workspace] = HEADINGS[lang];
  const written = lang === 'zh' ? 'Chinese' : /^en\b/i.test(language || '') ? 'English' : oneLine(language) || 'the language the owner uses with you';
  return plain(LEAD_REQUEST + ' '
    + `The owner has moved the lead seat to ${cliName(toAgent, toModel)}, which carries on this work in a new conversation starting from what you write now; `
    + 'your reply is also the last message the owner sees in this conversation. '
    + `Write the handoff in ${written}, facts only and no pleasantries, under these headings in this order: ${goal}; ${done}; `
    + `${progress} (for every role still running or with a result not yet read: its run id, seat, what it does, the files it may change and what it is to hand back); `
    + `${next}; ${agreed}; ${open}; ${cautions} (what must not be done, pitfalls already hit); `
    + `${workspace} (branch, uncommitted changes, unpushed commits and any release in progress). `
    + `Never write passwords, tokens or keys the owner gave in this conversation; write instead: ${GIVEN_SECRET[lang]}. `
    + 'Do not call any tool and do not start new work. Keep it within about 6 KiB. </agentrix-handoff>');
}

const RUN_STATES = { running: 'running', ended: 'ended, result not read yet' };
function roleLine({ run_id, seat, title, status, question }) {
  const state = status === 'waiting' ? 'waiting for an answer' + (question ? ': ' + cut(oneLine(question), 300) : '')
    : RUN_STATES[status] ?? (oneLine(status) || 'running');
  return '- ' + [oneLine(run_id), oneLine(seat) || 'unassigned', cut(oneLine(title), 200) || 'untitled', state].join(' | ');
}

function repoLines(repo) {
  if (!repo) return ['- Not read at switch time; check with git status.'];
  return [['Branch', repo.branch], ['HEAD', repo.head], ['Uncommitted files', repo.uncommitted], ['Unpushed commits', repo.unpushed]]
    .map(([name, value]) => `- ${name}: ${oneLine(value) || 'unknown'}`);
}

// A long latest message gets a prefix and leaves some room for earlier instructions.
function ownerSection(messages, total) {
  const head = "## Owner's latest messages\n", block = text => `### Owner\n${quote(text)}\n`;
  const kept = [];
  let size = 0;
  for (const [index, message] of [...messages].reverse().entries()) {
    if (kept.length === OWNER_MESSAGE_COUNT) break;
    const clean = scrubSecrets(String(message).replace(/\r\n?/g, '\n'));
    let text = block(clean), shortened = null;
    if (index === 0 && bytes(text) > OWNER_MESSAGE_BYTES) {
      const room = OWNER_MESSAGE_BYTES - (messages.length > 1 ? 1024 : 0);
      const chars = [...clean];
      let low = 0, high = Math.min(chars.length, room);
      while (low < high) {
        const mid = Math.ceil((low + high) / 2);
        if (bytes(block(chars.slice(0, mid).join('') + '…')) <= room) low = mid;
        else high = mid - 1;
      }
      text = block(chars.slice(0, low).join('') + '…');
      shortened = `latest owner message shortened, ${chars.length - low} characters omitted`;
    }
    if (size + bytes(text) > OWNER_MESSAGE_BYTES) continue;
    kept.unshift({ text, shortened });
    size += bytes(text);
  }
  return part(head, kept, { name: "Owner's latest messages", rank: 2, unit: 'owner messages', where: 'with memory_search', keepEnd: true, total });
}

// The start of the handoff a lead switch writes: who hands over to whom, the roles the new lead inherits, the
// repository, the old lead's note (or why there is none) and what the owner said last.
function liveSwitchParts({ fromAgent, fromModel, fromSessionId, toAgent, toModel, at = Date.now(), activeRuns = [], note, noteMissingReason, noteIncompleteReason,
  repo, ownerMessages = [], ownerMessageTotal = ownerMessages.length, lastReplySaved = true } = {}) {
  const when = new Date(at);
  const roles = activeRuns.length ? 'These roles belong to this conversation: take them over with roles_status, wait_roles, answer_role, role_result and stop_role. '
    + 'Do not dispatch them again.\n' + activeRuns.map(roleLine).join('\n') : 'No role is running or waiting to be read.';
  const head = [
    `# Lead switch handoff\n\nAgentrix moved this conversation from ${cliName(fromAgent, fromModel)} to ${cliName(toAgent, toModel)} at `
      + `${Number.isNaN(when.getTime()) ? 'an unknown time' : when.toISOString()}. You are the new lead and carry on the work in progress.\n`
      + `The previous conversation (session ${oneLine(fromSessionId) || 'unknown'}) is kept in history and can be resumed.\n`,
    !lastReplySaved && 'Agentrix could not confirm that the preceding reply reached project memory. Check the previous conversation for it.\n',
    `## Roles you inherit\n${roles}\n`,
    `## Repository\n${repoLines(repo).join('\n')}\n`,
  ].filter(Boolean).join('\n');
  const noteText = String(note ?? '').trim();
  const items = noteText ? quote(scrubSecrets(noteText)).split('\n').map(line => line + '\n') : [
    `The previous lead wrote no handoff note: ${oneLine(noteMissingReason) || 'no reason was given'}. Rebuild the picture from the rest of this file and the project memory.\n`,
  ];
  const parts = [part(head)];
  if (repo?.files?.length || repo?.uncommitted > 0 && repo.files) parts.push(part('Changed files\n',
    repo.files.map(file => '- ' + oneLine(file) + '\n'),
    { name: 'Changed files', rank: 3, unit: 'files', where: 'with git status', total: repo.uncommitted, cap: 2500 }));
  const noteStatus = noteIncompleteReason ? `The previous lead's note is incomplete: ${noteIncompleteReason}.\n\n` : '';
  parts.push(part('## Note from the previous lead\n' + noteStatus, items,
    { name: 'Note from the previous lead', rank: 1, unit: 'lines', where: 'in the previous conversation, kept in history' }));
  if (ownerMessageTotal) parts.push(ownerSection(ownerMessages, ownerMessageTotal));
  return parts;
}

function formatLiveSwitchSummary({ fromAgent, fromModel, fromSessionId, repo, noteMissingReason }) {
  const text = [`Taking over work from ${cliName(fromAgent, fromModel)} (session ${oneLine(fromSessionId) || 'unknown'}).`,
    noteMissingReason ? `Previous lead note unavailable: ${oneLine(noteMissingReason)}.` : 'Read the previous lead’s full note in the handoff file.',
    ...repoLines(repo)].join('\n');
  return boundedContext(scrubText(text, { secretsOnly: true }).text, 2500);
}

// Higher ranks are dropped first. When the newest items are last, remove the first items first.
const BASE_PARTS = {
  "Owner's latest messages": { unit: 'owner messages', where: 'with memory_search' },
  'Owner rules': { rank: 3, unit: 'rules', where: 'with memory_search' },
  Tasks: { rank: 4, unit: 'tasks', where: 'with task_board' },
  'Open issues': { rank: 5, unit: 'issues', where: 'with memory_search' },
  'Failed checks': { rank: 5, unit: 'checks', where: 'with check_result or memory_search' },
  'Open issues and failed checks': { rank: 5, unit: 'lines', where: 'with memory_search or check_result' },
  'Recent conversation': { rank: 6, unit: 'messages', where: 'with memory_search', keepEnd: true },
  'Earlier work in this folder': { rank: 7, unit: 'rounds', where: 'with memory_search' },
};
const scrubSecrets = text => scrubText(text, { secretsOnly: true }).text;

function part(heading, entries = [], spec = {}) {
  const head = scrubSecrets(heading), items = [];
  let size = bytes(head) + 1;
  for (const entry of spec.keepEnd ? [...entries].reverse() : entries) {
    const text = scrubSecrets(entry.text ?? entry);
    const clipped = spec.maxItemBytes && bytes(text) > spec.maxItemBytes;
    const value = clipped ? cut(text.trimEnd(), spec.maxItemBytes - 1) + '\n' : text;
    if (spec.cap && size + bytes(value) > spec.cap) break;
    items.push({ text: value, shortened: entry.shortened || (clipped ? true : null) });
    size += bytes(value);
  }
  if (spec.keepEnd) items.reverse();
  return { rank: 0, total: entries.length, ...spec, head, items, bytes: size,
    dropped: !!spec.unavailable || !items.length && entries.length > 0 };
}

function omissions(parts, extra) {
  const lines = [];
  for (const { items, total, unit, name, where, unavailable } of parts) {
    if (unavailable) { lines.push(`- Omitted: ${name} (${unavailable}); find them ${where}.`); continue; }
    const lost = total - items.length, label = unit === 'owner messages' ? unit : `${unit} of ${name}`;
    if (lost) lines.push(`- Omitted: ${lost === total ? 'all ' + total : `${lost} of ${total}`} ${label}; find them ${where}.`);
    const clipped = items.filter(item => item.shortened === true).length;
    if (clipped) lines.push(`- Omitted: part of ${clipped} of ${total} ${label}; read the full entries ${where}.`);
    for (const item of items) if (typeof item.shortened === 'string') lines.push(`- Omitted: ${item.shortened}; read the full message ${where}.`);
  }
  if (extra) lines.push(extra);
  return lines.length ? '## Omitted from this handoff\n' + lines.join('\n') + '\n' : '';
}

// The kept parts in their order, with the list of what was left out right after the switch details.
function render(parts, detailsCount) {
  const texts = parts.map(item => item.dropped ? '' : item.head + item.items.map(value => value.text).join(''));
  return [...texts.slice(0, detailsCount), omissions(parts), ...texts.slice(detailsCount), FOOTER].filter(Boolean).join('\n');
}

// The lead switch's handoff: the switch details, then the memory's sections, within limit bytes.
// What does not fit is dropped from the least important part first and named with where to find it; a header that is
// still too long is cut on a character boundary. The local handoff keeps paths and addresses the next lead needs.
function buildHandoffText(base, details, { limit = SWITCH_LIMIT } = {}) {
  const parts = liveSwitchParts(details);
  const detailsCount = parts.length;
  if (base?.header) parts.push(part(base.header, [], { rank: 3 }));
  for (const { title, head, items, ...limits } of base?.sections ?? []) {
    if (items?.length || limits.total || limits.unavailable) parts.push(part(head || '', items, { name: title, unit: 'entries', ...BASE_PARTS[title], ...limits }));
  }
  let total = bytes(FOOTER) + parts.reduce((sum, item) => sum + (item.dropped ? 0 : item.bytes), 0);
  const over = () => { const omitted = omissions(parts); return total + (omitted ? bytes(omitted) + 1 : 0) > limit; };
  const order = parts.filter(item => item.rank > 0).sort((a, b) => b.rank - a.rank || parts.indexOf(b) - parts.indexOf(a));
  for (const item of order) {
    while (!item.dropped && over()) {
      if (item.items.length) {
        const removed = bytes((item.keepEnd ? item.items.shift() : item.items.pop()).text);
        item.bytes -= removed; total -= removed;
      }
      if (!item.items.length) { total -= item.bytes; item.dropped = true; }
    }
  }
  const text = render(parts, detailsCount);
  if (bytes(text) <= limit) return text;
  // Only the switch details are left, and they alone are over the limit.
  const kept = parts.filter(item => !item.dropped).map(item => item.head + item.items.map(value => value.text).join('')).join('\n');
  const tail = [omissions(parts, CUT_LINE), FOOTER].join('\n');
  return cut(kept, Math.max(0, limit - bytes(tail) - 1), '…\n') + '\n' + tail;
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
    + 'the previous lead\'s note, the roles you inherit and the project state. Take over those roles with roles_status, wait_roles, answer_role, role_result and stop_role; '
    + 'do not dispatch a running role again and do not redo finished work. Use memory_search, memory_get, task_board or file_history for details.';
  else if (file) note += ` Before your first reply in this session, read the file ${file.replace(/\\/g, '/')} for any recent development work in this folder. `
    + 'Use memory_search, task_board or file_history for more detail. Do not mention reading it unless asked.';
  if (skills) note += ` This project keeps its skills in ${skills.replace(/\\/g, '/')} (a folder per skill holding a SKILL.md that starts with name and description front matter). `
    + 'When you take on a task, look there and follow the skills whose description fits. When the work shows a procedure, convention or lesson that will come up again in this project, '
    + 'create or update a skill there: short, specific, and tested. Skills are committed to the repository and shared, so never write personal or private data into them: '
    + 'no names of people, email addresses, phone numbers, user names, home folder paths, host names or IP addresses, passwords, tokens or keys; write placeholders such as <home>, <user>, <host> or <secret> instead.';

  return plain(launch?.note ? note + ' ' + launch.note : note);
}

module.exports = { ensureHandoff, writeHandoff, handoffText, readHandoffRounds, startupNote, boundedContext, CONTEXT_LIMIT,
  leadHandoffPrompt, leadNoteProblem, formatLiveSwitchSummary, buildHandoffText, SWITCH_LIMIT };
