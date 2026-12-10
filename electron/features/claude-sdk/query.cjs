const { apiEnvironment } = require('./credentials.cjs');
const { billingIdentityError, loginRequired } = require('./identity.cjs');
const { routeSettings } = require('./routing.cjs');
const { workerTools, roleMcpNames } = require('./policy.cjs');
const { READ_ONLY_MODE, READ_ONLY_DENIED, WORKER_DENIED } = require('../claude-runtime/decide.cjs');
const { OWN_AGENTS_OFF, ownAgentsOff } = require('../agent-projection/own-agents.cjs');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// These instructions describe host capabilities proved by the paired real-CLI tests.
// Keep the CLI's own preset and entrypoint; do not replace its system prompt.
const IDENTITY_CONTEXT = "You are Claude Code, Anthropic's official CLI for Claude.";
const ROLE_ENV = new Set(['AGENTRIX_BOOTSTRAP', 'CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'ELECTRON_RUN_AS_NODE']);
const OWN_AGENT_TOOLS = ['Agent', 'Task'];
const OWN_AGENTS_DENIED = { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny',
  permissionDecisionReason: OWN_AGENTS_OFF + ' If start_role is not loaded, load mcp__agentrix__start_role with ToolSearch first.' } };
const NATIVE_CONTEXT = IDENTITY_CONTEXT + '\n'
  + 'If you need the user to run a shell command themselves, suggest they type `! <command>` in the prompt; its output becomes context in this conversation.\n';
function privateSettings(value, signal) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-claude-settings-'));
  const file = path.join(directory, 'settings.json');
  const remove = () => { try { fs.unlinkSync(file); } catch { } try { fs.rmdirSync(directory); } catch { } };
  try {
    fs.writeFileSync(file, JSON.stringify(value), { mode: 0o600, flag: 'wx' });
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

// `spawn`: an SSH project's spawn seam (session.cjs). Everything the CLI is given then goes inline or names the server's own files:
// the settings as JSON, and the role tools with the server's helper and environment. `root`: the CLI runs as root, where
// A session on a server asks nothing of its CLI's subprocess scrub, which needs bubblewrap there: the scrub keeps this computer's
// key from a role's tools, and a server's session is given no key of this computer (its sign-in and variables are the server's,
// which its lead's tools see as well, and the role's Agentrix variables are left out, ROLE_HIDDEN). The server's own setting holds.
function sessionEnvironment(spec, key, remote) {
  const env = apiEnvironment(spec.env || process.env, key, spec.owner || 'gui');
  if (remote) delete env.CLAUDE_CODE_SUBPROCESS_ENV_SCRUB;
  return env;
}

// Claude Code refuses bypassPermissions as root; the default mode then asks `canUseTool`, which answers as the chosen value would (ownerAsks).
function queryOptions(spec, { key, executable, abort, spawn, root = localRoot(), providerSessionId, policy, canUseTool, onSubagent = () => {}, onRefusal = () => {},
  onEffort = () => {}, permissions = spec.permissions }) {
  const worker = spec.owner === 'dispatch', readOnly = worker && spec.readOnly, remote = spec.kind === 'ssh';
  const resultServer = worker && spec.roleServer;
  // The SDK serializes this descriptor into --mcp-config in the child's argv.
  const roleServer = spec.roleServer && { type: 'stdio', ...spec.roleServer };
  if (resultServer) delete roleServer.toolNames;
  if (!worker && !remote && roleServer?.env) roleServer.env = Object.fromEntries(Object.entries(roleServer.env).filter(([name]) => ROLE_ENV.has(name.toUpperCase())));
  const workerDenied = readOnly ? READ_ONLY_DENIED : [...WORKER_DENIED, 'mcp__*'];
  // Agent and Task calls the hook let through and no sub-agent has started for yet. Claude Code's own helpers (the automatic
  // compact among them) start sub-agents too, typed or not: only a start that one of these calls launched is the conversation's.
  let launches = 0;
  const reportSubagent = kind => async (input, toolUseId) => {
    const launched = kind === 'start' && launches > 0 && launches-- > 0;
    // Visibility must never block the CLI or add context to either conversation.
    try { void Promise.resolve(onSubagent(kind, input, toolUseId, launched)).catch(() => {}); } catch { }
    return {};
  };
  // The effort Claude Code applied to the session's own turn, which only its hooks name (a sub-agent's hook carries its own).
  const reportEffort = input => { try { if (!input.agent_id && typeof input.effort?.level === 'string') onEffort(input.effort.level); } catch { } };
  const settings = { fastMode: spec.fast === true, autoMemoryEnabled: false, autoDreamEnabled: false, ...(key && routeSettings(spec)) };
  return {
    cwd: spec.cwd, model: spec.model || undefined, effort: spec.effort || 'high', pathToClaudeCodeExecutable: executable,
    // A saved key pins the route so only that key is billed. Claude Code's own memory stays off: the project's knowledge
    // lives in its Agentrix memory, so nothing one project learns reaches another.
    settings: remote ? settings : privateSettings(settings, abort.signal), ...(spawn && { spawnClaudeCodeProcess: spawn }),
    env: sessionEnvironment(spec, key, remote),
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
      await policy.prepare?.(input.tool_name, input.tool_input);
      const decision = policy(input.tool_name, input.tool_input);
      // The policy's 'defer' means "not ours to decide". To the CLI a hook's 'defer' means "pause this tool and end the turn",
      // so the owner's rules get their say by the hook answering nothing. The session's mode is read on every call, so a
      // conversation the owner switches to conductor mode loses its own sub-agents at once.
      const ownAgent = OWN_AGENT_TOOLS.includes(input.tool_name);
      if (decision.behavior === 'defer') {
        if (ownAgent && ownAgentsOff(spec)) return OWN_AGENTS_DENIED;
        if (ownAgent) launches++;
        return {};
      }
      if (ownAgent && decision.behavior !== 'deny') launches++;
      if (decision.behavior === 'deny' && decision.action) onRefusal({ action: decision.action, reason: decision.reasonCode });
      return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: decision.behavior, permissionDecisionReason: decision.reason } };
    }] }],
    SubagentStart: [{ hooks: [reportSubagent('start')] }],
    SubagentStop: [{ hooks: [reportSubagent('stop')] }],
    // A turn's end leaves no launch pending: an Agent call that was refused after the hook started nothing.
    Stop: [{ hooks: [async input => { reportEffort(input); if (!input.agent_id) launches = 0; return {}; }] }] },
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

module.exports = { inputQueue, queryOptions, bypassAsks, ownerAsks, ownerMode, ownerPermissions, localRoot, openQuery, readBillingIdentity, NATIVE_CONTEXT, IDENTITY_CONTEXT };
