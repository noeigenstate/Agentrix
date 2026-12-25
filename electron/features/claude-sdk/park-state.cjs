const fs = require('node:fs');
const path = require('node:path');

// The tools that leave nothing in the CLI process a resume would miss. A tool not named here is not known to be one of them.
const AGENT_TOOLS = new Set(['Agent', 'Task']), SHELL_TOOLS = new Set(['Bash', 'PowerShell']);
const RESUMABLE_TOOLS = new Set([...AGENT_TOOLS, ...SHELL_TOOLS, 'AskUserQuestion', 'BashOutput', 'CronDelete', 'CronList', 'Edit', 'Glob', 'Grep',
  'KillShell', 'ListAgents', 'LS', 'LSP', 'MultiEdit', 'NotebookEdit', 'NotebookRead', 'Read', 'ReportFindings', 'SendUserMessage', 'Skill', 'StructuredOutput',
  'TaskCreate', 'TaskGet', 'TaskList', 'TaskOutput', 'TaskStop', 'TaskUpdate', 'TodoWrite', 'ToolSearch', 'WebFetch', 'WebSearch', 'Write']);
const HOLDING_TOOLS = new Map([['CronCreate', 'process_timer'], ['ScheduleWakeup', 'process_timer'], ['Monitor', 'process_timer'], ['Workflow', 'background_task']]);
// A command that leaves work behind in its own shell: a lone `&`, or a word that detaches it.
const DETACHES = /\b(?:nohup|setsid|disown|Start-Process|Start-Job|Start-ThreadJob)\b/i;
const LONE_AMPERSAND = { Bash: /(?:^|[^&|<>\\])&(?![&>])/, PowerShell: /[^&]&\s*(?:$|[;)\r\n])/ };

function folderKey(folder) {
  let real;
  try { real = fs.realpathSync.native(folder); } catch { real = path.resolve(folder); }
  real = real.normalize('NFC');
  return process.platform === 'win32' ? real.toLowerCase() : real;
}

// Whether one CLI process may be given back. What it started or changed that a resume does not bring back holds it until it ends:
// whether such work is over is never followed, and what cannot be read counts as such work.
function createProcessTracker(spec) {
  const hasOwnServer = !!spec.roleServer && spec.owner !== 'dispatch', folders = new Set([spec.cwd]);
  // The shell commands whose folder afterwards no hook has told yet, and the settings' own hook commands still running.
  const openShells = new Set(), openHooks = new Set();
  let held = null, servers = 'mcp_unknown', working = false;
  const hold = reason => { held ??= reason; };
  const ownServer = server => hasOwnServer && server?.name === 'agentrix' && (server.source ?? server.scope ?? 'dynamic') === 'dynamic';

  function observeMcp(list) {
    servers = Array.isArray(list) ? null : 'mcp_unknown';
    if (!servers && !list.every(ownServer)) hold('external_mcp');
  }
  function observeFolder(folder) {
    if (held || folder === undefined || folders.has(folder)) return;
    if (typeof folder !== 'string' || typeof spec.cwd !== 'string' || folderKey(folder) !== folderKey(spec.cwd)) hold('process_state');
    else folders.add(folder);
  }
  const observeWork = (list, reason) => { if (list !== undefined && !(Array.isArray(list) && !list.length)) hold(reason); };
  function observeTool(name, input) {
    if (typeof name === 'string' && name.startsWith('mcp__')) {
      if (!hasOwnServer || !name.startsWith('mcp__agentrix__')) hold('external_mcp');
      return;
    }
    if (!RESUMABLE_TOOLS.has(name)) return hold(HOLDING_TOOLS.get(name) || 'process_state');
    // Claude Code runs a sub-agent in the background unless the call says otherwise.
    if (AGENT_TOOLS.has(name) && input?.run_in_background !== false) hold('background_task');
    if (SHELL_TOOLS.has(name) && (typeof input?.command !== 'string' || input.run_in_background || DETACHES.test(input.command)
      || LONE_AMPERSAND[name].test(input.command))) hold('background_task');
  }
  // A command can leave the CLI in another folder. The hooks after it name that folder; a turn stopped before them leaves it unknown.
  function observeShell({ hook_event_name: event, tool_name: name, tool_use_id: id, tool_calls: calls }) {
    if (event === 'PreToolUse' && SHELL_TOOLS.has(name)) openShells.add(id);
    else if (event === 'PostToolUse') openShells.delete(id);
    else if (event === 'PostToolBatch') for (const call of calls || []) openShells.delete(call.tool_use_id);
    else if (event === 'Stop') openShells.clear();
  }
  // Every hook of the main agent or a sub-agent names its folder; a Stop also lists the timers and tasks still there.
  function observeHook(input) {
    observeFolder(input.cwd);
    observeShell(input);
    if (input.permission_mode === 'plan') hold('process_state');
    if (input.tool_name !== undefined) observeTool(input.tool_name, input.tool_input);
    observeWork(input.session_crons, 'process_timer');
    observeWork(input.background_tasks, 'background_task');
  }
  function observeSystem(message) {
    if (message.subtype === 'init' && !message.parent_tool_use_id) observeMcp(message.mcp_servers);
    if (message.subtype === 'status' && message.status !== undefined) working = message.status !== null;
    if (message.subtype === 'compact_boundary') working = false;
    if (message.subtype === 'hook_started') openHooks.add(message.hook_id);
    if (message.subtype === 'hook_response') openHooks.delete(message.hook_id);
    observeFolder(message.cwd);
    if (message.permissionMode === 'plan') hold('process_state');
    if (message.subtype === 'background_tasks_changed') observeWork(message.tasks ?? null, 'background_task');
    if (message.subtype === 'task_started' && message.is_backgrounded !== false || message.patch?.is_backgrounded === true) hold('background_task');
  }
  function observeStream(message) {
    if (message.isReplay === true) return;
    if (message.type === 'system') return observeSystem(message);
    if (message.type === 'result' && !message.parent_tool_use_id) {
      working = false;
      // A turn waits for its hooks, except an `async: true` one: it runs on, and what it says is kept in this process for the next turn.
      if (openHooks.size) hold('background_task');
    }
    if (message.type === 'assistant' && Array.isArray(message.message?.content)) {
      for (const block of message.message.content) if (block?.type === 'tool_use') observeTool(block.name, block.input);
    }
    // A foreground call the CLI moved to the background says so in its result.
    const result = message.type === 'user' ? message.tool_use_result ?? message.toolUseResult : null;
    if (result?.backgroundTaskId || result?.isAsync || /_launched$/.test(result?.status)) hold('background_task');
  }
  return { observeMcp, observeHook, observeStream, reason: () => held ?? (openShells.size ? 'process_state' : openHooks.size ? 'background_task' : working ? 'compacting' : servers) };
}

function evaluateParkable(ctx) {
  if (ctx.isRemote) return { ok: false, reason: 'remote' };
  if (ctx.isWorker) return { ok: false, reason: 'worker' };
  if (ctx.closed || ctx.stopping) return { ok: false, reason: 'closed' };
  if (ctx.waking) return { ok: false, reason: 'waking' };
  if (ctx.parking) return { ok: false, reason: 'parking' };
  if (ctx.parked) return { ok: false, reason: 'parked' };
  if (!ctx.started || ctx.starting) return { ok: false, reason: 'not_started' };
  if (ctx.preparing || ctx.opening) return { ok: false, reason: 'starting' };
  if (!ctx.run || ctx.run.closing) return { ok: false, reason: 'not_running' };
  if (!ctx.run.initialized && !ctx.run.woken) return { ok: false, reason: 'not_initialized' };
  if (ctx.requestCount > 0 || ctx.state === 'waiting') return { ok: false, reason: 'request_open' };
  if (ctx.shellRunning) return { ok: false, reason: 'shell_running' };
  if (ctx.turnActive) return { ok: false, reason: 'turn_active' };
  if (ctx.inputQueued) return { ok: false, reason: 'input_queued' };
  if (ctx.transitioning) return { ok: false, reason: 'transitioning' };
  if (ctx.state !== 'idle') return { ok: false, reason: 'not_idle' };
  if (!ctx.providerId || !ctx.resumable) return { ok: false, reason: 'not_resumable' };
  if (ctx.subagentRunning) return { ok: false, reason: 'subagent_running' };
  if (ctx.processReason) return { ok: false, reason: ctx.processReason };
  return { ok: true };
}

module.exports = { createProcessTracker, evaluateParkable };
