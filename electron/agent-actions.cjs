const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { TranscriptTail } = require('./transcript-tail.cjs');
const { messageText, ownMessage, promptText } = require('./prompt-queue.cjs');
const { frontMatter } = require('./shared/front-matter.cjs');
const { memoryCallOf, memoryNoteOf } = require('./features/run-steps/run-steps.mjs');

// What an agent is doing, step by step: each tool it calls becomes one action the window can show
// ("editing src/App.tsx", "running npm test", "skill code-review", "MCP github · create_issue").
// Both agents already write this down: Claude Code in its transcript, Codex in its rollout file.
// Reading those costs the agents nothing, unlike a hook that would run before every tool.
//
// An action is { id, at, kind, tool, target, detail, description, done, failed }; an edit also lists its
// files as { path, change } with change add | update | delete | write (written whole, new or replaced).
// kind: edit | command | read | search | web | skill | mcp | agent | other.
const clip = (value, limit) => { const text = String(value ?? '').replace(/\s+/g, ' ').trim(); return text.length > limit ? `${text.slice(0, limit - 1)}…` : text; };

// A file named by the agent, relative to the project when it lies inside it.
function projectPath(file, cwd) {
  if (typeof file !== 'string' || !file) return '';
  if (cwd && path.isAbsolute(file)) {
    const relative = path.relative(cwd, file);
    if (relative && !relative.startsWith('..') && !path.isAbsolute(relative)) return relative.split(path.sep).join('/');
  }
  return file.split('\\').join('/');
}

// SSH folders belong to the remote system, even when the app is running on Windows.
const resolvePath = (cwd, file) => (cwd?.startsWith('/') || file.startsWith('/') ? path.posix : path).resolve(cwd || '.', file);

// These records are Claude's own bookkeeping, not a prompt that starts another round.
function claudeOwnRecord(record) {
  if (record?.isCompactSummary || record?.isVisibleInTranscriptOnly) return true;
  if (record?.type !== 'user') return false;
  return ownMessage(messageText(record.message?.content));
}

// A prompt sent to Claude, which starts a round; tool results come back as user records too.
function claudePrompt(record) {
  return record?.type === 'user' && promptText(record.message?.content, record) !== null;
}

// SDK frames bind this enum to the tool id; persisted transcripts carry the equivalent denial kind.
// Cancellation is not a tool failure, even when the tool_result is_error flag is set.
function claudeToolInterrupted(record, block) {
  const result = record.tool_use_result ?? record.toolUseResult;
  return block.interrupted === true || result?.interrupted === true || record.toolDenialKind === 'user-rejected'
    || Array.isArray(record.tool_result_meta) && record.tool_result_meta.some(meta => meta.id === block.tool_use_id && meta.non_execution_kind === 'user-rejected');
}

// mcp__server__tool, the name both agents give a tool that an MCP server provides.
function mcpTool(name) {
  const match = /^mcp__(.+?)__(.+)$/.exec(name);
  return match ? { server: match[1], tool: match[2] } : null;
}

// The conductor's role tools and the project record tools beside them (integration/role-tools.cjs) in each CLI's spelling,
// the same names src/shared/role-steps.ts roleToolOf reads; change both together.
// answer_role is retired; it stays so older conversations still read its calls as role steps.
const ROLE_TOOLS = ['start_role', 'start_roles', 'discuss', 'suggest_scope', 'waive_check', 'long_wait', 'reply_owner', 'wait_roles', 'stop_role', 'role_result', 'roles_status', 'answer_role', 'edit_team'];
const RECORD_TOOLS = new Set(['plan_task', 'update_task', 'record_commit', 'sync_ci', 'watch_ci', 'cancel_ci_watch', 'report_bug', 'update_bug', 'memory_search', 'memory_get', 'task_board',
  'file_history', 'check_result', 'my_task', 'update_my_task', 'propose_memory', 'settle_memory', 'schedule', 'finish_role']);
const RUN_RESULT_TOOLS = new Set(['start_role', 'start_roles', 'discuss', 'wait_roles', 'stop_role', 'role_result', 'roles_status', 'answer_role']);
const ROLE_NAMES = new Map(['agentrix', 'agentrix_role'].flatMap(server => [...ROLE_TOOLS, ...RECORD_TOOLS].flatMap(tool =>
  [`mcp__${server}__${tool}`, `${server}.${tool}`, `mcp_${server}_${tool}`].map(name => [name, tool]))));
const word = value => (typeof value === 'string' && value.trim() ? clip(value, 240) : undefined);
// The arguments a step says, as src/shared/role-steps.ts roleCallOf reads them: the seat and title, a run id, or what a record step looks up.
const CALL_FIELDS = ['seat', 'title', 'id', 'query', 'command', 'path'];
// A role or record call with the arguments its step names (the reading view's RoleCall), or null for any other tool.
function roleCall(name, input) {
  const call = ROLE_NAMES.get(name);
  if (!call) return null;
  input = input && typeof input === 'object' ? input : {};
  const fields = CALL_FIELDS.map(key => [key, word(input[key])]).concat([['sha', word(input.sha) ?? word(input.commit_sha)]]).filter(([, value]) => value);
  const ids = Array.isArray(input.ids) ? input.ids.map(word).filter(Boolean) : [];
  return { call, ...Object.fromEntries(fields), ...(ids.length && { ids }) };
}
// One run of a role call's result, cut to what its step says: who, which task, its state and end reason, whether it waits on an answer,
// and startSeconds, whose presence marks a run that a wait saw change.
const ROW_FIELDS = ['id', 'seat', 'title', 'state', 'reason', 'startSeconds'];
function roleRow(row) {
  if (!row || typeof row !== 'object' || Array.isArray(row)) return null;
  const kept = ROW_FIELDS.filter(key => key in row && (row[key] === null || typeof row[key] !== 'object'))
    .map(key => [key, typeof row[key] === 'string' ? clip(row[key], 240) : row[key]]);
  // Only results kept by older versions say a run waits on an answer (waiting or menu).
  return { ...Object.fromEntries(kept), ...(row.waiting != null || row.menu != null ? { waiting: true } : {}) };
}
const ROLE_RUNS = value => Array.isArray(value) ? value.map(roleRow)
  : Array.isArray(value?.roles) ? { roles: value.roles.map(roleRow) }
  : Array.isArray(value?.started) ? { started: value.started.map(roleRow) }
  : roleRow(value);
// Codex's script tool heads what the script printed with these lines.
const SCRIPT_HEAD = /^(?:Script \w+|Wall time [\d.]+ seconds|Output:)$/;
// What a role call returned, for its step: the runs it named as JSON (ROLE_RUNS), for a record call only { available: false } when the project record
// could not be reached, or for a failed call the first line of its message.
// result: the tool_result content or the Codex output, a string or text parts. call: the step's role call. Nothing else of the result is kept.
function roleOutput(result, failed, call) {
  const texts = (typeof result === 'string' ? [result] : Array.isArray(result) ? result.map(part => typeof part === 'string' ? part : part?.text) : [])
    .filter(text => typeof text === 'string');
  for (const text of texts) {
    let value; try { value = JSON.parse(text); } catch { continue; }
    // Codex can hand back the MCP result itself, its text parts inside content.
    if (Array.isArray(value?.content)) return roleOutput(value.content, failed || value.isError === true, call);
    if (RECORD_TOOLS.has(call)) { if (value?.available === false) return JSON.stringify({ available: false }); continue; }
    if (!RUN_RESULT_TOOLS.has(call)) continue;
    const runs = value && typeof value === 'object' ? ROLE_RUNS(value) : null;
    if (runs) return JSON.stringify(runs);
  }
  const line = failed && texts.join('\n').split(/\r?\n/).map(row => row.trim()).find(row => row && !SCRIPT_HEAD.test(row));
  return line ? clip(line, 160) : undefined;
}
function withMcpCall(action, input) {
  const role = roleCall(action.tool, input);
  if (role) action.role = role;
  const memory = memoryNoteOf(action.tool, null, { key: input?.key, summary: input?.summary });
  if (memory) action.memory = memory;
  return action;
}
const memoryOutput = (action, result) => action.memory && memoryNoteOf(action.tool, null, action.memory, result);

const CLAUDE_KINDS ={ Edit: 'edit', Write: 'edit', MultiEdit: 'edit', NotebookEdit: 'edit', Read: 'read', Bash: 'command', PowerShell: 'command', BashOutput: 'command', Grep: 'search', Glob: 'search', WebFetch: 'web', WebSearch: 'web', Skill: 'skill', Agent: 'agent', Task: 'agent' };
// One tool_use block of a Claude Code transcript.
function claudeAction(block, at, cwd) {
  const name = String(block.name || ''), input = block.input && typeof block.input === 'object' ? block.input : {};
  const action = { id: String(block.id || ''), at, kind: CLAUDE_KINDS[name] || 'other', tool: name, target: '', detail: '', description: '', done: false, failed: false };
  const mcp = mcpTool(name);
  if (mcp) { action.kind = 'mcp'; action.target = `${mcp.server} · ${mcp.tool}`; action.server = mcp.server; withMcpCall(action, input); }
  else if (action.kind === 'edit' || action.kind === 'read') {
    const file = input.file_path || input.notebook_path;
    action.target = projectPath(file, cwd);
    if (action.kind === 'read' && /(?:^|[\\/])SKILL\.md$/i.test(file || '')) {
      action.kind = 'skill'; action.skillFile = file; action.cwd = cwd;
      action.target = String(file).replace(/\\/g, '/').split('/').at(-2) || 'skill';
    }
  }
  else if (action.kind === 'command') { action.target = clip(input.command || input.bash_id, 240); action.detail = clip(input.description, 160); Object.assign(action, commandPhrase(input.command || '')); markSkillRead(action, input.command || '', cwd); }
  else if (action.kind === 'search') { action.target = clip(input.pattern, 160); action.detail = projectPath(input.path, cwd); }
  else if (action.kind === 'web') action.target = clip(input.url || input.query, 240);
  else if (action.kind === 'skill') { action.target = clip(input.skill, 120); action.detail = clip(input.args, 160); }
  else if (action.kind === 'agent') { action.target = clip(input.description || input.subagent_type, 160); action.detail = clip(input.subagent_type, 80); }
  else action.target = name;
  if (action.kind === 'edit' && action.target) action.files = [{ path: action.target, change: name === 'Write' ? 'write' : 'update' }];
  return action;
}

// What a shell command does, in a few words: "运行测试", "查看改动". The first rule that matches wins, so
// specific ones come first; the window translates the phrase and shows the full command on hover.
const { commandPhrase, PHRASES } = require('./command-phrase.cjs');

const EDITING_COMMAND = /\b(apply_patch|writeFileSync|appendFileSync|write_text|write_bytes|Set-Content|Add-Content|Out-File|sed\s+-i|tee\s)|\.write\(/;
function markSkillRead(action, command, cwd) {
  if (EDITING_COMMAND.test(command) || !/\b(?:Get-Content|Select-String|cat|head|tail|type|more|sed|grep|rg|readFile(?:Sync)?|read_text|read_bytes|open)\b/i.test(command) || /\brg\b[^;&|]*--files\b/.test(command)) return;
  const files = [...command.matchAll(/(?:["']([^"'\r\n]*[\\/]SKILL\.md)["']|([^\s"'`]*[\\/]SKILL\.md))/gi)].map(match => match[1] || match[2]);
  if (!files.length) return;
  action.kind = 'skill'; action.skillFile = files[0]; action.skillFiles = files; action.cwd = cwd;
  action.target = files[0].replace(/\\/g, '/').split('/').at(-2);
}
// Read literal arguments without executing the script. Interpolated templates cannot name a command reliably.
const LITERAL = `("(?:[^"\\\\]|\\\\.)*"|'(?:[^'\\\\]|\\\\.)*'|\x60(?:[^\x60\\\\]|\\\\.)*\x60)`;
function scriptString(input, key) {
  const match = new RegExp(`(?:\\b${key}|"${key}"|'${key}')\\s*:\\s*${LITERAL}`).exec(input);
  return match ? literalValue(match[1]) : null;
}
// A literal list of literal strings, ids: ["a", "b"]; an entry that is not a literal is left out.
function scriptList(input, key) {
  const match = new RegExp(`(?:\\b${key}|"${key}"|'${key}')\\s*:\\s*\\[([^\\]]*)\\]`).exec(input);
  return match ? [...match[1].matchAll(new RegExp(LITERAL, 'g'))].map(item => literalValue(item[1])) : null;
}
// The arguments a script gave a role or record tool, as far as they are written out literally.
function scriptMcpInput(name, rest) {
  if (memoryCallOf(name)) return { key: scriptString(rest, 'key'), summary: scriptString(rest, 'summary') };
  return { ...Object.fromEntries([...CALL_FIELDS, 'sha', 'commit_sha'].map(key => [key, scriptString(rest, key)])), ids: scriptList(rest, 'ids') };
}
// A call's first argument when it is a string: tools.apply_patch("*** Begin Patch\n*** Add File: …").
function scriptArgument(input) {
  const match = new RegExp(`^\\s*${LITERAL}`).exec(input);
  return match ? literalValue(match[1]) : null;
}
function literalValue(literal) {
  if (literal[0] === '`' && literal.includes('${')) return null;
  try {
    if (literal[0] === '"') return JSON.parse(literal);
    return literal.slice(1, -1).replace(/\\(?:\r?\n|u[\da-f]{4}|x[\da-f]{2}|.)/gi, escape => {
      const char = escape.slice(1);
      if (/^[ux][\da-f]+$/i.test(char)) return String.fromCharCode(parseInt(char.slice(1), 16));
      return ({ n: '\n', r: '\r', t: '\t', b: '\b', f: '\f', v: '\v', '0': '\0', '\n': '', '\r\n': '' })[char] ?? char;
    });
  } catch { return null; }
}
// A shell command Codex ran. Codex edits files through the shell too (apply_patch or a script that writes).
function codexCommand(id, at, command, cwd) {
  const action = { id, at, cwd, kind: 'command', tool: 'exec_command', target: clip(command, 240), detail: '', description: '', done: false, failed: false };
  const files = [...String(command).matchAll(/^\*\*\* (Update|Add|Delete) File: (.+)$/gm)].map(match => ({ path: projectPath(match[2].trim(), cwd), change: match[1].toLowerCase() }));
  if (files.length) { action.kind = 'edit'; action.files = files; action.target = files.slice(0, 3).map(file => file.path).join('、') + (files.length > 3 ? ` +${files.length - 3}` : ''); }
  else if (EDITING_COMMAND.test(String(command))) { action.kind = 'edit'; action.detail = action.target; action.target = ''; }
  else { Object.assign(action, commandPhrase(command)); markSkillRead(action, String(command), cwd); }
  return action;
}
// One response_item of a Codex rollout that calls a tool. Newer Codex wraps every call in a script
// for its "exec" tool (tools.exec_command({cmd: "…"})); older versions call shell and apply_patch directly.
function codexActions(payload, at, cwd) {
  const id = String(payload.call_id || payload.id || '');
  if (payload.type === 'custom_tool_call' && typeof payload.input === 'string') {
    const actions = [], input = payload.input;
    for (const match of input.matchAll(/tools\.([\w.]+)\(/g)) {
      const name = match[1], rest = input.slice(match.index + match[0].length).split(/tools\.[\w.]+\(/)[0];
      if (name === 'exec_command' || name === 'shell') {
        const text = scriptString(rest, 'cmd') || '', workdir = scriptString(rest, 'workdir');
        const directory = workdir === null ? cwd : resolvePath(cwd, workdir);
        actions.push(codexCommand(`${id}:${actions.length}`, at, text, directory));
      } else if (name === 'apply_patch') actions.push(codexCommand(`${id}:${actions.length}`, at, `apply_patch\n${scriptArgument(rest) ?? rest}`, cwd));
      else if (name === 'write_stdin') continue;
      else {
        const mcp = mcpTool(name) || (name.includes('.') ? { server: name.split('.')[0], tool: name.split('.').slice(1).join('.') } : null);
        const action = { id: `${id}:${actions.length}`, at, kind: mcp ? 'mcp' : 'other', tool: name, target: mcp ? `${mcp.server} · ${mcp.tool}` : name,
          detail: '', description: '', done: false, failed: false, ...(mcp ? { server: mcp.server } : {}) };
        actions.push(mcp ? withMcpCall(action, scriptMcpInput(name, rest)) : action);
      }
    }
    if (!actions.length && payload.name === 'apply_patch') actions.push(codexCommand(`${id}:0`, at, `apply_patch\n${input}`, cwd));
    return actions;
  }
  if (payload.type === 'function_call' || payload.type === 'local_shell_call') {
    let args = {}; try { args = typeof payload.arguments === 'string' ? JSON.parse(payload.arguments) : payload.action || {}; } catch { }
    const name = String(payload.name || 'shell'), mcp = mcpTool(name);
    if (mcp) {
      const action = { id: `${id}:0`, at, kind: 'mcp', tool: name, target: `${mcp.server} · ${mcp.tool}`, detail: '', description: '', done: false, failed: false, server: mcp.server };
      return [withMcpCall(action, args)];
    }
    const command = Array.isArray(args.command) ? args.command.join(' ') : args.command || args.cmd || args.input || '';
    if (['shell', 'exec_command', 'local_shell', 'apply_patch', 'container.exec'].includes(name)) return [codexCommand(`${id}:0`, at, name === 'apply_patch' ? `apply_patch\n${command}` : command, typeof args.workdir === 'string' ? resolvePath(cwd, args.workdir) : cwd)];
    return [{ id: `${id}:0`, at, kind: 'other', tool: name, target: name, detail: '', description: '', done: false, failed: false }];
  }
  return [];
}
// The call id a Codex output record answers, or null.
function codexFinished(payload) {
  return ['custom_tool_call_output', 'function_call_output', 'local_shell_call_output'].includes(payload.type) ? String(payload.call_id || '') : null;
}

// Outputs have used JSON metadata, plain shell status lines and text blocks. An absent exit code says nothing failed.
function codexFailed(payload) {
  const failed = (output, depth = 0) => {
    if (depth > 8 || output == null) return false;
    if (typeof output === 'string') {
      try { return failed(JSON.parse(output), depth + 1); } catch { }
      const status = /^(?:Chunk ID:[^\r\n]*\r?\nWall time:[^\r\n]*\r?\n)?(?:Exit code:[ \t]*|Process exited with code[ \t]+)(-?\d+)\b/.exec(output);
      return !!status && Number(status[1]) !== 0;
    }
    if (Array.isArray(output)) return output.some(item => failed(item, depth + 1));
    if (typeof output !== 'object') return false;
    const code = output.metadata?.exit_code ?? output.exit_code;
    if (typeof code === 'number' || typeof code === 'string' && /^-?\d+$/.test(code)) return Number(code) !== 0;
    return ['output', 'content', 'text'].some(key => failed(output[key], depth + 1));
  };
  return failed(payload);
}

// The steps of the current round, oldest first. changed is called with what to tell the window.
class ActionLog {
  constructor(changed = () => {}, limit = 200) { this.changed = changed; this.limit = limit; this.list = []; }
  // since: a prompt's time. Claude Code writes a session's first prompt after the steps it started, so the steps stamped
  // after the prompt stay.
  reset(since) {
    const kept = Number.isFinite(since) ? this.list.filter(action => action.at > since) : [];
    if (kept.length === this.list.length) return;
    this.list = kept; this.changed({ reset: true });
  }
  add(action) {
    if (!action.id || this.list.some(item => item.id === action.id)) return;
    this.list.push(action);
    if (this.list.length > this.limit) this.list.shift();
    this.changed({ action });
  }
  // prefix: a Codex call id covers every step its script made.
  finish(id, failed = false, prefix = false, result) {
    const actions = this.list.filter(action => !action.done && (prefix ? action.id.startsWith(`${id}:`) : action.id === id));
    for (const action of actions) {
      const memory = !failed && actions.length === 1 && memoryOutput(action, result);
      if (memory) action.memory = memory;
      action.done = true; action.failed = failed; this.changed({ action, finished: true });
    }
  }
  // A round that ended leaves nothing running, whatever the transcript recorded last.
  settle() { for (const action of this.list) if (!action.done) { action.done = true; this.changed({ action }); } }
  update(action) { this.changed({ action }); }
  // What the card names: the step in progress, else the latest one.
  current() { return this.list.findLast(action => !action.done) || this.list.at(-1) || null; }
}

// One record of a Claude Code transcript, applied to the log: a prompt starts a new round, a tool_use
// block is a step, its tool_result ends it. Child agents (sidechains) are part of their parent's step.
function claudeRecord(log, record, cwd) {
  if (!record || record.isSidechain || !record.message || claudeOwnRecord(record)) return;
  const content = record.message.content, at = Date.parse(record.timestamp) || Date.now();
  if (claudePrompt(record)) { log.reset(Date.parse(record.timestamp)); return; }
  if (!Array.isArray(content)) return;
  const added = [];
  for (const block of content) {
    if (record.type === 'assistant' && block.type === 'tool_use') { const action = claudeAction(block, at, cwd || record.cwd); log.add(action); added.push(action); }
    else if (record.type === 'user' && block.type === 'tool_result') {
      log.finish(String(block.tool_use_id || ''), block.is_error === true && !claudeToolInterrupted(record, block), false, block.content);
    }
  }
  return added;
}
// One record of a Codex rollout, applied to the log.
function codexRecord(log, record, cwd) {
  if (!record?.payload) return;
  const at = Date.parse(record.timestamp) || Date.now();
  // A different conversation (the reader moved to another rollout file) or a new round starts over.
  if (record.type === 'session_meta' || record.type === 'event_msg' && ['task_started', 'turn_started'].includes(record.payload.type)) { log.reset(); return; }
  if (record.type === 'event_msg' && ['task_complete', 'turn_completed', 'turn_aborted', 'turn_interrupted'].includes(record.payload.type)) { log.settle(); return; }
  if (record.type !== 'response_item') return;
  const finished = codexFinished(record.payload);
  if (finished) { log.finish(finished, codexFailed(record.payload), true, record.payload.output); return; }
  const added = codexActions(record.payload, at, cwd);
  for (const action of added) log.add(action);
  return added;
}

// What a skill is for: the description at the top of its SKILL.md. Skills live in the project, in the
// user's Claude and Codex folders, and inside installed plugins; the folders are indexed once in a while.
const SKILL_ROOTS = () => [path.join(os.homedir(), '.claude', 'skills'), path.join(os.homedir(), '.claude', 'plugins'), path.join(os.homedir(), '.codex', 'skills')];
const skillIndexes = new Map();
async function skillIndex(root) {
  const known = skillIndexes.get(root);
  if (known && Date.now() - known.at < 5 * 60000) return known.files;
  const files = new Map();
  const visit = async (folder, depth) => {
    let entries; try { entries = await fs.readdir(folder, { withFileTypes: true }); } catch { return; }
    if (entries.some(entry => entry.isFile() && entry.name === 'SKILL.md') && !files.has(path.basename(folder))) files.set(path.basename(folder), path.join(folder, 'SKILL.md'));
    if (depth < 8) await Promise.all(entries.filter(entry => entry.isDirectory() && entry.name !== 'node_modules' && entry.name !== '.git').map(entry => visit(path.join(folder, entry.name), depth + 1)));
  };
  await visit(root, 0);
  skillIndexes.set(root, { at: Date.now(), files });
  return files;
}
async function readSkillDescription(file) {
  let handle; try { handle = await fs.open(file, 'r'); } catch { return ''; }
  try {
    const buffer = Buffer.alloc(8192), { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    const description = frontMatter(buffer.toString('utf8', 0, bytesRead))?.fields.description;
    return typeof description === 'string' ? clip(description.replace(/^[>|][+-]?\s*/, ''), 400) : '';
  } catch { return '';
  } finally { await handle.close(); }
}
// name: "skill" or "plugin:skill". file: a SKILL.md the agent itself read (Codex), relative to cwd.
async function skillDescription(name, cwd, file) {
  if (file) { const direct = await readSkillDescription(path.resolve(cwd || '.', file)); if (direct) return direct; }
  const skill = String(name || '').split(':').at(-1);
  if (!/^[\w.-]{1,120}$/.test(skill)) return '';
  for (const root of [...(cwd ? [path.join(cwd, '.claude', 'skills'), path.join(cwd, '.codex', 'skills')] : []), ...SKILL_ROOTS()]) {
    const found = (await skillIndex(root)).get(skill);
    if (found) { const description = await readSkillDescription(found); if (description) return description; }
  }
  return '';
}

module.exports = { ActionLog, TranscriptTail, claudeAction, claudeRecord, claudeOwnRecord, claudePrompt, claudeToolInterrupted, codexActions, codexRecord, codexFailed, memoryOutput,
  commandPhrase, PHRASES, roleOutput, skillDescription, projectPath, resolvePath };
