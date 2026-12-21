const { randomUUID } = require('node:crypto');
const { workerRefusal, killsByName } = require('../cli-adapters/workers.cjs');
const { commandPhrase } = require('../../command-phrase.cjs');
const { ROLE_SERVER, ROLE_TOOLS, errorWithCode } = require('./session.cjs');

const READ_TOOLS = new Set(['read_file', 'view_file', 'view_file_outline', 'view_code_item', 'list_dir', 'grep_search', 'find_by_name']);
const EDIT_TOOLS = new Set(['edit_file', 'write_file', 'write_to_file', 'replace_file_content', 'multi_replace_file_content']);
const PATH_FIELDS = ['AbsolutePath', 'FilePath', 'TargetFile', 'SearchPath', 'SearchDirectory', 'DirectoryPath', 'WorkingDirectory', 'Cwd',
  'Path', 'path', 'paths', 'cwd', 'file_path'];
// An event names its item only by an ID of the session's form (native-session/validate.cjs), or the router drops the card. Another tool
// call ID links the card to no item; agy is still answered by its own request ID.
const itemLink = value => typeof value === 'string' && /^[\w:.-]{1,160}$/.test(value) ? value : null;
const kindOf = operation =>({ command: 'command', edit: 'file-change' })[operation] || 'tool';
const optionOf = (options, decision) => options.find(option => option?.kind === (decision === 'allow' ? 'allow_once' : 'reject_once'))?.optionId
  ?? options.find(option => option?.optionId === decision)?.optionId;

// agy's MCP wrapper call is judged as the tool it names (mcp_<server>_<tool>); an unread one logs its field names.
const MCP_CALL = 'call_mcp_tool';
const field = (input, names) => names.map(name => input[name]).find(value => typeof value === 'string' && /^[\w.-]{1,128}$/.test(value));
function wrappedTool(input) {
  const server = field(input, ['ServerName', 'serverName', 'server_name', 'server']), name = field(input, ['ToolName', 'toolName', 'tool_name', 'name']);
  return !name ? MCP_CALL : name.startsWith('mcp_') || !server ? name : `mcp_${server}_${name}`;
}

function toolIntent(toolCall) {
  const { rawInput, args, locations } = toolCall;
  const input = rawInput ?? args ?? {};
  const tool = toolCall.name === MCP_CALL && input instanceof Object ? wrappedTool(input) : toolCall.name;
  const listed = Array.isArray(locations) ? locations.map(location => location?.path) : [];
  const paths = [...new Set([...PATH_FIELDS.flatMap(key => [input[key]].flat()), ...listed]
    .filter(value => typeof value === 'string' && value))];
  if (tool === 'run_command') return { operation: 'command', command: input.CommandLine, paths, tool };
  if (EDIT_TOOLS.has(tool)) return { operation: 'edit', paths, tool };
  if (READ_TOOLS.has(tool)) return { operation: 'read', paths, tool };
  return { operation: 'tool', paths, tool, ...(tool === MCP_CALL && input instanceof Object && { fields: Object.keys(input).slice(0, 16) }) };
}

function refusal(spec, intent) {
  if (intent.operation === 'tool') return 'unknown_tool';
  return workerRefusal(spec, intent);
}

function createRequests({ spec, rpc, events, providerSessionId, active, setState }) {
  const pending = new Map();
  const trustedRoleTool = spec.mcpServers?.filter(server => server.name === ROLE_SERVER).length === 1;
  const owner = spec.owner === 'gui';
  function respond(id, options, decision) {
    const optionId = decision && (owner ? optionOf(options, decision) : options.find(option => option?.optionId === decision)?.optionId);
    return rpc.respond(id, { outcome: typeof optionId === 'string' ? { outcome: 'selected', optionId } : { outcome: 'cancelled' } });
  }

  function publishResolved(requestId, { intent, itemId }, resolution, reason) {
    const { operation, command, tool } = intent;
    const action = operation === 'command' && typeof command === 'string' ? commandPhrase(command).phrase
      : operation === 'tool' ? `Unknown tool request${intent.fields ? ` (${intent.fields})` : ''}` : tool;
    events.publish('request.resolved', { requestId, resolution, reason, ...(reason && { action }) }, { itemId });
  }

  function settle(requestId, decision, resolution, reason = null) {
    const task = pending.get(requestId);
    if (!task || task.settling) throw errorWithCode('request_expired');
    task.settling = true;
    try {
      if (!rpc.closed) respond(task.id, task.options, decision);
    } finally {
      pending.delete(requestId);
      publishResolved(requestId, task, resolution, reason);
      if (!pending.size && active()) setState('running');
    }
  }

  function open(message) {
    const { id, method, params } = message;
    if (method !== 'session/request_permission') return rpc.reject(id);
    if (params?.sessionId !== providerSessionId() || !active() || !params.toolCall || !Array.isArray(params.options) || pending.size >= 100)
      return rpc.respond(id, { outcome: { outcome: 'cancelled' } });
    const intent = toolIntent(params.toolCall), requestId = randomUUID(), itemId = itemLink(params.toolCall.toolCallId);
    if (!owner && trustedRoleTool && ROLE_TOOLS.has(intent.tool)) return respond(id, params.options, 'allow');
    // An owner's session keeps its own permission choice for everything but a stop by program name, which reaches the whole computer.
    const killing = owner && intent.operation === 'command' && killsByName(intent.command);
    if (owner && spec.permissions !== 'ask' && !killing) return respond(id, params.options, 'allow');
    const policyReason = owner ? killing ? 'kill_by_name' : null : refusal(spec, intent);
    // A refusal known at once is answered at once: no approval card opens and the session does not wait.
    if (policyReason) {
      respond(id, params.options, 'deny');
      return publishResolved(requestId, { intent, itemId }, 'denied', policyReason);
    }
    const payload = { requestId, kind: kindOf(intent.operation), blocking: true, title: 'agy 工具审批',
      preview: String(intent.command || intent.paths.join('\n') || intent.tool || '').slice(0, 8000),
      actions: ['allow', 'deny'], providerData: { itemId } };
    const decided = owner || !spec.decidePermission;
    const task = { id, itemId, options: params.options, payload, intent, authorized: decided };
    pending.set(requestId, task);
    setState('waiting');
    if (!pending.has(requestId)) return;
    events.publish('request.opened', payload, { itemId });
    if (decided) return;
    void Promise.resolve().then(() => spec.decidePermission(intent)).catch(() => 'approval_check_failed').then(decision => {
      if (!pending.has(requestId)) return;
      const reason = decision === null ? null : typeof decision === 'string' && decision ? decision : 'approval_required';
      task.authorized = !reason;
      settle(requestId, task.authorized ? 'allow' : 'deny', task.authorized ? 'allowed' : 'denied', reason);
    }).catch(() => {});
  }

  return {
    open,
    answer(requestId, answer) {
      const task = pending.get(requestId);
      if (!task) throw errorWithCode('request_expired');
      if (answer?.decision === 'deny') return settle(requestId, 'deny', 'denied');
      if (answer?.decision === 'allow' && task.authorized) return settle(requestId, 'allow', 'allowed');
      throw errorWithCode('invalid_answer');
    },
    cancel: requestId => settle(requestId, 'deny', 'cancelled'),
    // Every request goes, each on its own: an answer that cannot be written keeps none of the others waiting and does not stop the turn's end or the close.
    clear: () => {
      for (const [id, task] of [...pending]) if (!task.settling) try { settle(id, null, 'cancelled'); } catch {}
    },
    workerIntent: requestId => pending.get(requestId)?.intent,
    snapshot: () => [...pending.values()].map(task => task.payload),
  };
}

module.exports = { createRequests, toolIntent };
