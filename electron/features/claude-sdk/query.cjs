const { apiEnvironment } = require('./credentials.cjs');
const { billingIdentityError, loginRequired } = require('./identity.cjs');
const { routeSettings } = require('./routing.cjs');
const { workerTools, roleMcpNames } = require('./policy.cjs');
const { READ_ONLY_MODE, READ_ONLY_DENIED, WORKER_DENIED } = require('../claude-runtime/decide.cjs');
const { OWN_AGENTS_OFF, ownAgentsOff } = require('../agent-projection/own-agents.cjs');
const { adapterOf } = require('../cli-adapters/registry.mjs');
const { releasedFrom } = require('../cli-adapters/capabilities.mjs');
const { settingsFolder } = require('./settings-sweep.cjs');
const { roleCommandEnvironment, REMOTE_ROLE_HOOKS, shorterCall } = require('./role-commands.cjs');
const fs = require('node:fs');

// These instructions describe host capabilities proved by the paired real-CLI tests.
// Keep the CLI's own preset and entrypoint; do not replace its system prompt.
const IDENTITY_CONTEXT = "You are Claude Code, Anthropic's official CLI for Claude.";
const ROLE_ENV = new Set(['AGENTRIX_BOOTSTRAP', 'CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'ELECTRON_RUN_AS_NODE']);
const OWN_AGENT_TOOLS = ['Agent', 'Task', 'Workflow'];
const OWN_AGENTS_DENIED = OWN_AGENTS_OFF + ' If start_role is not loaded, load mcp__agentrix__start_role with ToolSearch first.';
// Why a call of Claude's own helpers is refused in the mode the session has now, or null.
const ownAgentRefusal = (spec, name) => OWN_AGENT_TOOLS.includes(name) && ownAgentsOff(spec) ? OWN_AGENTS_DENIED : null;
// Ultracode tells Claude to run its own workflows on every substantive task, so a conductor or a role never gets it.
const ultracodeOn = spec => spec.ultracode === true && !ownAgentsOff(spec);
const NATIVE_CONTEXT = IDENTITY_CONTEXT + '\n'
  + 'If you need the user to run a shell command themselves, suggest they type `! <command>` in the prompt; its output becomes context in this conversation.\n';
// A text of the session in a private folder of its own, which goes with the session (settings-sweep.cjs, which knows one file name).
function privateFile(text, signal) {
  const { file, remove } = settingsFolder();
  try {
    fs.writeFileSync(file, text, { mode: 0o600, flag: 'wx' });
    signal.addEventListener('abort', remove, { once: true });
    if (signal.aborted) remove();
    return file;
  } catch (error) { remove(); throw error; }
}

function inputQueue(onTake = () => {}) {
  const values = [];
  let wake, closed = false;
  return {
    push(value) {
      if (closed) throw new Error('会话已停止。');
      values.push(value); wake?.();
    },
    close() { closed = true; values.length = 0; wake?.(); },
    size: () => values.length,
    async *[Symbol.asyncIterator]() {
      while (!closed) {
        if (!values.length) await new Promise(resolve => { wake = resolve; });
        wake = null;
        if (!closed && values.length) {
          const value = values.shift(); onTake(value.uuid); yield value;
        }
      }
    },
  };
}

// What Claude Code still asks about under bypassPermissions (the CLI's `can_use_tool` fields): a tool whose card is the user's
// answer, a call an ask rule of the settings names, and a safety check: one no always-allow rule may silence (suppressAlwaysAllowRule;
// Claude Code 2.1.340 asks so in both modes about `cd <folder> && rm -f fr/*`, tests/claude-sdk-real-cli.test.cjs). Every other ask is
// one bypassPermissions runs unasked.
const bypassAsks = context => context?.requiresUserInteraction === true || !!context?.matchedAskRule || context?.suppressAlwaysAllowRule === true
  || ['rule', 'safetyCheck'].includes(context?.decisionReasonType);
// The owner's own sessions (Settings → Claude Code 权限; dispatched roles keep their role policy). One decision for the three values,
// local, SSH and root: the mode the CLI runs in, and whether a call the CLI asks about goes to the owner as a card.
// 'risky' (the default): bypassPermissions, so only what bypassAsks names reaches the owner. 'full': the same mode, and a safety
// check is allowed too; the owner's own ask rules and Claude's questions still ask. 'ask': the CLI's default mode, where commands
// and edits ask first and reads do not. A CLI running as root refuses bypassPermissions: it runs in the default mode and this
// decision answers as the chosen value would.
const OWNER_PERMISSIONS = ['full', 'risky', 'ask'];
const ownerPermissions = value => OWNER_PERMISSIONS.includes(value) ? value : 'risky';
const ownerMode = (permissions, root) => ownerPermissions(permissions) === 'ask' || root ? 'default' : 'bypassPermissions';
// Whether a tool call the CLI asks about (`canUseTool`) goes to the owner. `defaultMode`: the CLI runs in the default mode (as root, or
// for 先询问), where it asks about every command; in bypassPermissions it asks only for what still stops there, which 风险操作时询问 shows.
function ownerAsks(permissions, context, defaultMode) {
  const value = ownerPermissions(permissions);
  if (value === 'ask') return true;
  if (value === 'full') return context?.requiresUserInteraction === true || !!context?.matchedAskRule || context?.decisionReasonType === 'rule';
  return !defaultMode || bypassAsks(context);
}
// Whether a Claude Code this computer starts runs as root (Linux and macOS; never on Windows).
const localRoot = () => process.getuid?.() === 0;
// Whether this Claude Code takes a server-level `alwaysLoad` in its --mcp-config: a plain release from the manifest's proved
// version on. An older one may refuse the whole config and fail to start, and a prerelease or build of a proved version is not
// the release that was proved, so one whose version, or whether it printed a plain release (`release`), is not known gets none.
const ALWAYS_LOAD_FROM = adapterOf('claude').manifest.roleServer.alwaysLoadFrom;
const takesAlwaysLoad = (version, release) => release === true && releasedFrom(version, ALWAYS_LOAD_FROM);

// The calls after which the session has nothing left to say: a role's saved handback, and a lead's pass-through of the owner's
// message to a role (toOwner), after which its rules leave it silent. Another model reply would only repeat the handback, or be
// empty, which Claude Code answers by asking the model once more for visible output. A pass-through ends the turn only as the
// step's one call in a turn that started no role before it (`alone`): another call's result or error, or a role started earlier
// in the turn, is still the lead's to answer.
// A lead's batch start (`start_roles`) ends the turn too, as a step whose every call is a role start that succeeded (`batch`):
// the batch wakes the lead when its roles end, so a reply now would only say they started.
const LEAD_START = 'mcp__agentrix__start_role', LEAD_BATCH = 'mcp__agentrix__start_roles';
const LEAD_STARTS = [LEAD_START, LEAD_BATCH];
const ENDS_TURN = {
  role: { ends: name => name === 'mcp__agentrix_role__finish_role', alone: false },
  lead: { ends: (name, input) => name === LEAD_START && input?.toOwner === true, alone: true, batch: LEAD_BATCH },
};
// What the turn-ending hooks saw of the current turn: the ending calls that succeeded, the role starts that succeeded, and
// whether a step started a role. The session clears it as each turn ends (its result), so a CLI that runs no PostToolBatch
// never lets it grow past one turn.
function turnState() {
  const state = { succeeded: new Set(), dispatched: new Set(), started: false,
    clear() { state.succeeded.clear(); state.dispatched.clear(); state.started = false; } };
  return state;
}
// A start_roles result names the roles it could not start (`failed`, role-tools.cjs); the lead is left its turn to answer for them.
function startFailed(response) {
  const blocks = typeof response === 'string' ? [{ text: response }] : Array.isArray(response) ? response : Array.isArray(response?.content) ? response.content : [];
  return blocks.some(block => typeof block?.text === 'string' && /"failed":\s*\[\s*\{/.test(block.text));
}
// A step of role starts alone, one of them a batch start, every one of which succeeded.
const batchStarted = (batch, calls, dispatched) => !!batch && calls.some(call => call.tool_name === batch)
  && calls.every(call => LEAD_STARTS.includes(call.tool_name) && dispatched.has(call.tool_use_id));
// Claude Code runs PostToolUse only for a call that succeeded (a refused handback goes to PostToolUseFailure and its error
// reaches the model, which may try again), and PostToolBatch once every call of the step has finished, before the next model
// request, naming every call of the step, failed ones too. Its `continue: false` ends the turn there: the result is a success
// whose terminal_reason is hook_stopped, which `onTurnEnd` lets the session report as a completed turn. A sub-agent's calls
// (agent_id) never end the session's turn.
function turnEndHooks({ ends, alone, batch }, onTurnEnd, turn) {
  return {
    PostToolUse: [{ hooks: [async input => {
      if (input.agent_id) return {};
      if (ends(input.tool_name, input.tool_input)) turn.succeeded.add(input.tool_use_id);
      if (batch && LEAD_STARTS.includes(input.tool_name) && !startFailed(input.tool_response)) turn.dispatched.add(input.tool_use_id);
      return {};
    }] }],
    PostToolBatch: [{ hooks: [async input => {
      if (input.agent_id) return {};
      const calls = input.tool_calls || [];
      const ended = calls.some(call => turn.succeeded.has(call.tool_use_id)) && (!alone || calls.length === 1 && !turn.started)
        || batchStarted(batch, calls, turn.dispatched);
      for (const call of calls) { turn.succeeded.delete(call.tool_use_id); turn.dispatched.delete(call.tool_use_id); }
      if (calls.some(call => LEAD_STARTS.includes(call.tool_name))) turn.started = true;
      if (!ended) return {};
      turn.clear(); onTurnEnd();
      return { continue: false };
    }] }],
  };
}

// `spawn`: an SSH project's spawn seam (session.cjs). Everything the CLI is given then goes inline or names the server's own files:
// the settings as JSON, and the role tools with the server's helper and environment. `root`: the CLI runs as root, where
// A session on a server asks nothing of its CLI's subprocess scrub, which needs bubblewrap there: the scrub keeps this computer's
// key from a role's tools, and a server's session is given no key of this computer (its sign-in and variables are the server's,
// which its lead's tools see as well, and the role's Agentrix variables are left out, ROLE_HIDDEN). The server's own setting holds.
// A role's commands on this computer get their empty input and their time limit here (role-commands.cjs).
function sessionEnvironment(spec, key, remote, signal) {
  const env = apiEnvironment(spec.env || process.env, key, spec.owner || 'gui');
  if (remote) delete env.CLAUDE_CODE_SUBPROCESS_ENV_SCRUB;
  return spec.owner === 'dispatch' && !remote ? roleCommandEnvironment(env, text => privateFile(text, signal)) : env;
}

// Claude Code refuses bypassPermissions as root; the default mode then asks `canUseTool`, which answers as the chosen value would (ownerAsks).
// `version`: the version of the Claude Code it runs, as its check read it (null when it is not known); `release`: that check saw
// a plain release, with no prerelease or build suffix after it. `turn`: the turn-ending hooks' record, which the session clears
// as each turn ends (turnState).
function queryOptions(spec, { key, executable, version = null, release = false, abort, spawn, root = localRoot(), providerSessionId, policy, canUseTool,
  onSubagent = () => {}, onRefusal = () => {}, onEffort = () => {}, onTurnEnd = () => {}, onHook = () => {}, turn = turnState(), permissions = spec.permissions }) {
  const worker = spec.owner === 'dispatch', readOnly = worker && spec.readOnly, remote = spec.kind === 'ssh';
  const resultServer = worker && spec.roleServer;
  // The SDK serializes this descriptor into --mcp-config in the child's argv. A lead's server is always loaded on a Claude Code
  // that takes it (takesAlwaysLoad): the CLI then waits for it (at most its 5 s connect limit) before building the first turn's
  // prompt, so start_role is there from the first turn. MCP startup otherwise does not wait; the per-tool alwaysLoad then holds
  // once the server has connected, and before that the lead finds start_role with ToolSearch.
  const roleServer = spec.roleServer && { type: 'stdio', ...spec.roleServer, ...!worker && takesAlwaysLoad(version, release) && { alwaysLoad: true } };
  if (resultServer) delete roleServer.toolNames;
  if (!worker && !remote && roleServer?.env) roleServer.env = Object.fromEntries(Object.entries(roleServer.env).filter(([name]) => ROLE_ENV.has(name.toUpperCase())));
  const workerDenied = readOnly ? READ_ONLY_DENIED : [...WORKER_DENIED, 'mcp__*'];
  const reportSubagent = kind => async (input, toolUseId) => {
    // Visibility must never block the CLI or add context to either conversation.
    try { void Promise.resolve(onSubagent(kind, input, toolUseId)).catch(() => {}); } catch { }
    return {};
  };
  // The effort Claude Code applied to the session's own turn, which only its hooks name (a sub-agent's hook carries its own).
  const reportEffort = input => { try { if (!input.agent_id && typeof input.effort?.level === 'string') onEffort(input.effort.level); } catch { } };
  const settings = { fastMode: spec.fast === true, autoMemoryEnabled: false, autoDreamEnabled: false, ...(ultracodeOn(spec) && { ultracode: true }), ...(key && routeSettings(spec)),
    ...(worker && remote && { hooks: REMOTE_ROLE_HOOKS }) };
  return {
    cwd: spec.cwd, model: spec.model || undefined, effort: spec.effort || 'high', pathToClaudeCodeExecutable: executable,
    // A saved key pins the route so only that key is billed. Claude Code's own memory stays off: the project's knowledge
    // lives in its Agentrix memory, so nothing one project learns reaches another.
    settings: remote ? settings : privateFile(JSON.stringify(settings), abort.signal), ...(spawn && { spawnClaudeCodeProcess: spawn }),
    env: sessionEnvironment(spec, key, remote, abort.signal),
    // The owner's sessions run in the mode Settings → Claude Code 权限 names (ownerMode). A worker's limits are its PreToolUse policy, which still denies under
    // this mode, and questions still reach canUseTool: both proved against the real CLI in tests/claude-sdk-real-cli.test.cjs.
    abortController: abort, permissionMode: readOnly ? READ_ONLY_MODE : worker ? root ? 'default' : 'bypassPermissions' : ownerMode(permissions, root),
    ...(!readOnly && !root && { allowDangerouslySkipPermissions: true }), includePartialMessages: true,
    // Only the repository's own settings and CLAUDE.md: the owner's global settings, hooks, plugins, skills and MCP servers
    // and their personal per-folder settings stay out, so the same project and input start every session alike.
    settingSources: ['project'], strictMcpConfig: true,
    ...(worker && { tools: workerTools(readOnly), disallowedTools: workerDenied.filter(tool => !resultServer || tool !== 'mcp__*') }),
    ...(resultServer && { allowedTools: roleMcpNames(resultServer) }),
    // The owner's ! commands run on this computer's Bash, so an SSH session does not suggest them.
    systemPrompt: { type: 'preset', preset: 'claude_code', append: [spec.owner === 'gui' && !remote ? NATIVE_CONTEXT : IDENTITY_CONTEXT,
      spec.owner === 'gui' && !Object.entries(spec.env || process.env).some(([name, value]) => name.toUpperCase() === 'CLAUDE_CODE_DISABLE_BACKGROUND_TASKS' && value === '1')
        ? 'The fork subagent runs in the background, so you can keep chatting with the user while it works.' : null,
      spec.context].filter(Boolean).join('\n\n') },
    ...(providerSessionId ? { resume: providerSessionId } : {}),
    ...(roleServer && { mcpServers: { [worker ? 'agentrix_role' : 'agentrix']: roleServer } }),
    hooks: { PreToolUse: [{ onFailure: 'block', hooks: [async input => {
      reportEffort(input);
      onHook(input);
      await policy.prepare?.(input.tool_name, input.tool_input);
      const decision = policy(input.tool_name, input.tool_input);
      // The policy's 'defer' means "not ours to decide". To the CLI a hook's 'defer' means "pause this tool and end the turn",
      // so the owner's rules get their say by the hook answering nothing. The session's mode is read on every call, so a
      // conversation the owner switches to conductor mode loses its own sub-agents at once.
      const refusal = decision.behavior === 'defer' ? ownAgentRefusal(spec, input.tool_name) : null;
      if (refusal) return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: refusal } };
      if (decision.behavior === 'defer') return {};
      if (decision.behavior === 'deny' && decision.action) onRefusal({ action: decision.action, reason: decision.reasonCode });
      const updatedInput = worker && remote && decision.behavior === 'allow' ? shorterCall(input.tool_name, input.tool_input) : null;
      return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: decision.behavior, permissionDecisionReason: decision.reason,
        ...(updatedInput && { updatedInput }) } };
    }] }],
    ...(roleServer && turnEndHooks(worker ? ENDS_TURN.role : ENDS_TURN.lead, onTurnEnd, turn)),
    SubagentStart: [{ hooks: [reportSubagent('start')] }],
    SubagentStop: [{ hooks: [reportSubagent('stop')] }],
    Stop: [{ hooks: [async input => { reportEffort(input); return {}; }] }] },
    canUseTool,
  };
}

function openQuery(sdk, prompt, options) {
  return sdk.query({ prompt, options });
}

// The deadline yields one turn of the event loop before it fails: an initialize answer already waiting while main was
// busy wins, so a busy main is not taken for a slow CLI. The failure says how long it waited.
async function readBillingIdentity(query, { signal, timeoutMs = 30000, key = null, remote = false }) {
  const started = Date.now();
  let timer, abort, initialization;
  try {
    initialization = await Promise.race([query.initializationResult(), new Promise((_, reject) => {
      abort = () => reject(new Error('会话已停止。'));
      signal.addEventListener('abort', abort, { once: true });
      if (signal.aborted) return abort();
      timer = setTimeout(() => setImmediate(() => reject(Object.assign(new Error('sdk_initialization_timeout'),
        { code: 'sdk_initialization_timeout', elapsedMs: Date.now() - started }))), timeoutMs);
    })]);
  } finally { clearTimeout(timer); if (abort) signal.removeEventListener('abort', abort); }
  if (signal.aborted) throw new Error('会话已停止。');
  const source = initialization?.account?.apiKeySource, tokenSource = initialization?.account?.tokenSource;
  // Without a saved key any credential Claude Code signed in with is the owner's choice; only none at all is refused.
  if (!key) {
    if (source === 'none' && [undefined, null, 'none'].includes(tokenSource)) throw loginRequired(remote);
    return source ?? null;
  }
  if (source !== 'ANTHROPIC_API_KEY' || ['apiKeyHelper', 'ANTHROPIC_AUTH_TOKEN'].includes(tokenSource)) {
    throw billingIdentityError(source, { beforeInput: true, tokenSource });
  }
  return source;
}

module.exports = { inputQueue, queryOptions, ultracodeOn, ownAgentRefusal, turnState, bypassAsks, ownerAsks, ownerMode, ownerPermissions,
  localRoot, openQuery, readBillingIdentity, NATIVE_CONTEXT, IDENTITY_CONTEXT };
