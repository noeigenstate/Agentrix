// Whether this session's idle app-server may be released. A resume brings back the conversation and nothing else, so whatever else
// this process was seen to start keeps it for good, even once that thing ended, and an answer Codex does not give counts as a no.
// Loaded for an owner's session on this computer only: a role or an SSH session is never released, and the SSH bundle leaves this out.
const fs = require('node:fs');
const { StringDecoder } = require('node:string_decoder');

const ASK_MS = 2000;
// Items that leave nothing running once their turn has ended. commandExecution and mcpToolCall are judged on their own.
const PLAIN_ITEMS = new Set(['userMessage', 'hookPrompt', 'agentMessage', 'plan', 'reasoning', 'fileChange', 'webSearch', 'imageView', 'sleep',
  'imageGeneration', 'enteredReviewMode', 'exitedReviewMode', 'contextCompaction']);
const AGENT_ITEMS = new Set(['subAgentActivity', 'collabAgentToolCall']);
// The model's own tools that keep nothing in the process, by the names the conversation file and a script use.
const PLAIN_TOOL = new RegExp('^(?:exec|exec_command|shell|shell_command|write_stdin|wait|apply_patch|update_plan|view_image|web_search|request_user_input'
  + '|list_agent_models|list_agents|list_mcp_resources|list_mcp_resource_templates|read_mcp_resource|(?:clock__)?(?:sleep|curr_time))$');
const YIELDED_CELL = /Script running with cell ID/;
// store() keeps a value for later scripts; tools reached other than by a written name could be any tool.
const HIDDEN_STATE = /\bstore\s*\(|(?<![\w/.-])tools\s*(?:\?\.|\[)|[=(,]\s*tools\b(?!\s*\.)/;

// 'none', or why the configured MCP servers keep the process. Codex reads Agentrix's own server from the thread's settings, never from
// its configuration: a configured server of the same name is someone else's.
function externalServers(config, projected) {
  const configured = config?.config?.mcp_servers;
  if (!configured || typeof configured !== 'object' || Array.isArray(configured)) return 'mcp_unknown';
  const off = ([name, entry]) => entry?.enabled === false || projected?.[name]?.enabled === false;
  return Object.entries(configured).every(off) ? 'none' : 'external_mcp';
}

function createParkState(spec) {
  const own = name => name === 'agentrix' && !!spec.roleServer;
  const running = new Set();
  let reason = null, projected = null, opened = null;
  const hold = value => { reason ??= value; };

  function observeItem(method, item) {
    if (item?.type === 'commandExecution') {
      if (method === 'item/started') running.add(item.id); else running.delete(item.id);
    } else if (item?.type === 'mcpToolCall') { if (!own(item.server)) hold('external_mcp'); }
    else if (AGENT_ITEMS.has(item?.type)) hold('background_activity');
    else if (!PLAIN_ITEMS.has(item?.type)) hold('process_state');
  }
  function observe(method, params, ownThreads) {
    if (method === 'item/started' || method === 'item/completed') return observeItem(method, params.item);
    // A command still running when its turn ends is a background terminal.
    if (method === 'turn/completed') { if (running.size) hold('background_terminal'); }
    else if (method === 'thread/started') { if (!ownThreads.includes(params.thread?.id)) hold('background_activity'); }
    else if (method === 'mcpServer/startupStatus/updated') {
      if (!own(params.name) && !['disabled', 'failed'].includes(params.status)) hold('external_mcp');
    } else if (method.startsWith('thread/realtime/') || method === 'thread/goal/updated') hold('process_state');
  }

  // Code mode's scripts show in no notice and no list: only the conversation file names them. `opened` is where it stood when this
  // process opened the thread; what comes before belongs to processes already gone.
  function keepsState({ type = '', name = '', namespace, input = '', output }) {
    if (type.endsWith('_call_output')) return YIELDED_CELL.test(JSON.stringify(output));
    if (type !== 'custom_tool_call' && type !== 'function_call') return false;
    const plain = tool => PLAIN_TOOL.test(tool) || own('agentrix') && tool.startsWith('mcp__agentrix__');
    if (!plain(namespace && namespace !== 'functions' ? `${namespace}__${name}` : name)) return true;
    return name === 'exec' && (HIDDEN_STATE.test(input) || [...input.matchAll(/(?<![\w/.-])tools\.(\w+)/g)].some(([, tool]) => !plain(tool)));
  }
  async function heldByScripts(file) {
    const start = opened?.path === file ? opened.size : 0, handle = await fs.promises.open(file);
    try {
      if ((await handle.stat()).size < start) return true;
      const decoder = new StringDecoder('utf8');
      let rest = '';
      for await (const bytes of handle.createReadStream({ start, highWaterMark: 1024 * 1024, autoClose: false })) {
        const lines = (rest + decoder.write(bytes)).split('\n');
        rest = lines.pop();
        if (lines.some(line => line.includes('_call') && keepsState(JSON.parse(line).payload || {}))) return true;
      }
      return rest !== '';
    } finally { await handle.close(); }
  }

  // Asks Codex itself, right before parking. Resolves true only when every answer says a resume loses nothing.
  async function confirm(request, { cwd, threadId }) {
    const ask = (method, params) => request(method, params, ASK_MS);
    const [config, { thread }, turns, terminals] = await Promise.all([ask('config/read', { cwd, includeLayers: false }),
      ask('thread/read', { threadId, includeTurns: false }), ask('thread/turns/list', { threadId, limit: 1, sortDirection: 'desc', itemsView: 'notLoaded' }),
      ask('thread/backgroundTerminals/list', { threadId })]);
    if (terminals.data.length || terminals.nextCursor) hold('background_terminal');
    // A thread without a first message has no record a resume could open.
    if (reason || externalServers(config, projected) !== 'none' || thread.id !== threadId || thread.status.type !== 'idle'
      || !turns.data.length || turns.data[0].status === 'inProgress') return false;
    if (await heldByScripts(thread.path)) hold('process_state');
    return !reason;
  }

  return {
    observe, hold, confirm, reason: () => reason,
    reset() { reason = projected = opened = null; running.clear(); },
    configured(config, servers) {
      projected = servers;
      const external = externalServers(config, servers);
      if (external !== 'none') hold(external);
    },
    opened(thread) {
      let size = 0;
      try { size = fs.statSync(thread.path).size; } catch {}
      opened = { path: thread.path, size };
    },
  };
}

// A woken thread runs with the permissions it was asked for or, where nothing was asked, with those it had before. The code is the
// sandbox's: the owner reads its message as written.
function assertHeldPermissions(asked, applied, held) {
  const policy = asked.approvalPolicy ?? held?.approvalPolicy, sandbox = !asked.sandbox && held?.sandbox?.type;
  if ((!policy || JSON.stringify(policy) === JSON.stringify(applied.approvalPolicy)) && (!sandbox || sandbox === applied.sandbox?.type)) return;
  throw Object.assign(new Error('Codex 恢复会话后没有应用原来的权限，已停止恢复。请检查 Codex 配置或管理策略后重试。'), { code: 'sandbox_mismatch' });
}

module.exports = { createParkState, assertHeldPermissions };
