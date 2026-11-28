// Development memory handed from one CLI to the next in the same folder. Claude Code and Codex each remember only their
// own conversations, so a new session of either starts knowing nothing of the work done here before. When one starts,
// the folder's permanent memory (project-memory.cjs) is brought up to date and its latest rounds are written down for
// it, with where the whole history is; the startup note (startupNote) tells it to read this before its first reply, so
// the person does nothing to carry the work over. Kept in Agentrix's own data, never in the project.
const { existsSync } = require('node:fs');
const { writeFileAtomic } = require('../../atomic-write.cjs');
const { gather, writeMemoryBook, renderRound, forAgents } = require('./project-memory.cjs');

const { plain } = require('../routing/mode-notes.cjs');

const ROUND_LIMIT = 12, CONTEXT_LIMIT = 16 * 1024 - Buffer.byteLength(forAgents(''));
const EMPTY_HANDOFF = forAgents('No earlier work is included in this handoff.\n');

function boundedContext(text) {
  const bytes = Buffer.from(text);
  if (bytes.length <= CONTEXT_LIMIT) return text;
  let end = CONTEXT_LIMIT - Buffer.byteLength('…\n');
  while ((bytes[end] & 0xc0) === 0x80) end--;
  return bytes.subarray(0, end).toString('utf8') + '…\n';
}

// The handoff for a CLI starting in a folder, from its memory (folder as the memory names it; label as the CLI knows
// it), or null when nothing was ever done there. withBook: name the whole memory's file, which only a CLI on this
// computer can open.
async function handoffText(memoryDir, folder, label = folder, withBook = true) {
  const { file: book, rounds } = await writeMemoryBook(memoryDir, folder);
  if (!rounds.length) return null;
  let text = `# Earlier work in this folder\n\nFolder: ${label}\nWritten by Agentrix when this session started: the latest ${Math.min(ROUND_LIMIT, rounds.length)} of ${rounds.length} rounds `
    + `worked here with Claude Code or Codex, newest first. If one is from the conversation you are resuming, you already have it.\n`
    + (withBook ? `The whole history is kept in ${book.replace(/\\/g, '/')}: read it when the work needs more than this.\n` : '') + '\n';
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

// The note both CLIs get at start: what the reading view shows; for a local folder, where its handoff is; and the
// project's skills, how they grow and that they carry nothing personal. Paths are written with forward slashes: the
// note travels inside a TOML string to Codex, where a backslash escapes. It holds no double quote or line break.
function startupNote(readingNote, file, skills, launch = null, dispatchHelper = null) {
  // The homework card shows these three parts first (src/features/home/delivery.ts); the labels are what it reads.
  let note = `${readingNote} When you finish a task, end your reply with a delivery summary for the user to grade: a line 【交付】, then for a fix three lines 问题：(the problem solved) 原因：(its specific cause) 结果：(the outcome and how it was verified), `
    + 'or for an optimization three lines 优化：(what was optimized) 解决：(the problem it solves) 对比：(before and after, with numbers when measured). One or two plain sentences each, with these labels exactly.';
  if (dispatchHelper === '{AGENTRIX_DISPATCH}') note += ' {AGENTRIX_DISPATCH_NOTE}';
  else if (dispatchHelper) note += ` Dispatch helper: node ${dispatchHelper.replace(/\\/g, '/')} — start every command-line Codex or Claude worker through it; a call made from a terminal is rerouted through it automatically, and a Claude worker follows your run mode (see the agent-dispatch rules).`;
  if (file) note += ` Before your first reply in this session, read the file ${file.replace(/\\/g, '/')} for any recent development work in this folder. `
    + 'Use memory_search, task_board or file_history for more detail. Do not mention reading it unless asked.';
  if (skills) note += ` This project keeps its skills in ${skills.replace(/\\/g, '/')} (a folder per skill holding a SKILL.md that starts with name and description front matter). `
    + 'When you take on a task, look there and follow the skills whose description fits. When the work shows a procedure, convention or lesson that will come up again in this project, '
    + 'create or update a skill there: short, specific, and tested. Skills are committed to the repository and shared, so never write personal or private data into them: '
    + 'no names of people, email addresses, phone numbers, user names, home folder paths, host names or IP addresses, passwords, tokens or keys; write placeholders such as <home>, <user>, <host> or <secret> instead.';

  return plain(launch?.note ? note + ' ' + launch.note : note);
}

module.exports = { ensureHandoff, writeHandoff, handoffText, startupNote, boundedContext, CONTEXT_LIMIT };
