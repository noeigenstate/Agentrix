const fs = require('node:fs');
const path = require('node:path');
const { matches } = require('../../boundaries.cjs');
const { imageMetadata } = require('../../oversized-record.cjs');
const { routingVerdict: strictRoutingVerdict } = require('../dashboard/records-routing.cjs');
const manifests = require('./manifests/worker.cjs');
const { gitMutationInCommand } = require('./worker-git.cjs');

const word = value => typeof value === 'string' && value.trim() ? value.trim() : null;
const count = value => Number.isSafeInteger(value) && value >= 0 ? value : null;
const atCapacity = /\bat capacity\b|\boverloaded\b|\bcapacity exceeded\b/i;
const capacityCodes = new Set(['overloaded_error', 'overloaded', 'capacity_exceeded', 529, '529']);
const failedResult = record => /^error_/.test(record.subtype || '');

// What Claude Code printed for one of its own commands: "Set model to `Opus 5.5` …", "Set effort level to max (…)",
// and fast mode turned on or off.
function claudeStdout(record) {
  const content = record.message?.content;
  const words = typeof content === 'string' ? content : Array.isArray(content) ? content.map(block => typeof block?.text === 'string' ? block.text : '').join('\n') : '';
  return /<local-command-stdout>([\s\S]*?)<\/local-command-stdout>/.exec(words)?.[1].replace(/\x1b\[[0-9;]*m/g, '');
}

const fastEcho = /^[ \t]*(?:↯\s*|Kept\s+)?Fast mode\s+(?:is (?:now )?)?(on|enabled|off|disabled)\b/i;
const fastEnabled = /^(?:on|enabled)$/i;

function claudeCommandOutput(record) {
  const output = claudeStdout(record);
  if (!output) return null;
  const model = /^\s*Set model to\s+`?([^`\n(]+?)`?(?:\s+\(|\s+and\b|\s+for this session only\b|\s*$)/im.exec(output)?.[1];
  const effort = /^\s*Set effort level to\s+([a-z]+)\b/im.exec(output)?.[1];
  const fast = fastEcho.exec(output)?.[1];
  const fastModel = fast && /\bmodel set to\s+`?([^`·\n]+?)`?(?:\s*·|\s*$)/i.exec(output)?.[1];
  const standaloneUltra = /^\s*Ultracode (?:on|off) \(|^\s*Ultracode off\. Effort stays \w+\./i;
  const ultracode = (effort || standaloneUltra.test(output)) && /\bUltracode\s+(on|off)\b/i.exec(output)?.[1];
  if (!model && !effort && !fast && !ultracode) return null;
  return { model: word(model || fastModel), effort: word(effort)?.toLowerCase() ?? null,
    fast: fast ? fastEnabled.test(fast) : null, ultracode: ultracode ? ultracode.toLowerCase() === 'on' : null };
}

function claudeSettings(record) {
  // A subagent's replies carry its own model, not the session's.
  if (record.isSidechain) return null;
  if (record.type === 'assistant' || record.type === 'user' || record.type === 'system' && record.subtype === 'init') {
    const model = word(record.message?.model ?? record.model), speed = record.message?.usage?.speed ?? record.usage?.speed;
    const effort = word(record.perTurnEffort) ?? word(record.effort);
    const fast = speed === 'fast' ? true : speed === 'standard' ? false : null;
    if (record.type === 'user') {
      const echo = claudeCommandOutput(record);
      if (!model && !effort && fast === null) return echo;
      return { model: model || echo?.model || null, effort: effort ?? echo?.effort ?? null, fast: fast ?? echo?.fast ?? null, ultracode: echo?.ultracode ?? null };
    }
    return { model: model && model !== '<synthetic>' ? model : null, effort, fast };
  }
  if (record.type === 'attachment') {
    const kind = record.attachment?.type;
    if (kind === 'ultra_effort_enter' || kind === 'ultra_effort_exit') return { ultracode: kind === 'ultra_effort_enter' };
  }
  return null;
}

function codexSettings(record) {
  const payload = record.payload || {};
  if (record.type === 'turn_context') return { model: word(payload.model), effort: word(payload.effort) ?? word(payload.collaboration_mode?.settings?.reasoning_effort) };
  if (record.type === 'event_msg' && payload.type === 'thread_settings_applied') {
    const settings = payload.thread_settings || {}, tier = settings.service_tier;
    return { model: word(settings.model), effort: word(settings.reasoning_effort),
      fast: tier === 'ultrafast' ? tier : tier === undefined ? null : tier === 'priority' || tier === 'fast' };
  }
  return null;
}

const READ_ONLY_MODE = 'dontAsk';
const READ_TOOLS = ['Read', 'Glob', 'Grep', 'LS'];
const EDIT_TOOLS = ['Edit', 'Write', 'MultiEdit', 'NotebookEdit'];
const WORKER_DENIED = ['EnterPlanMode', 'Agent', 'Task'];
const READ_ONLY_DENIED = [...EDIT_TOOLS, ...WORKER_DENIED, 'ExitPlanMode', 'AskUserQuestion', 'mcp__*'];
const ROLE_MCP_TOOLS = Object.freeze(['finish_role', 'my_task', 'update_my_task', 'propose_memory', 'memory_search', 'memory_get',
  'task_board', 'file_history', 'check_result',
  'reply_owner', 'ask_role', 'reply_role']);
const roleResultConfig = ({ toolNames, ...server }) => ({ mcpServers: { agentrix_role: server } });

const FORBIDDEN_GIT_OPERATIONS = ['commit', 'push', 'reset --hard'];
// The older terminal hook embeds this regexp in a standalone script.
const forbiddenGit = new RegExp('\\bgit\\b[^\\n;&|]*(?:' + FORBIDDEN_GIT_OPERATIONS
  .map(operation => '\\b' + operation.replace(' ', '\\b[^\\n;&|]*') + '\\b').join('|') + ')', 'i');

function realTarget(file) {
  let parent = file;
  const suffix = [];
  while (!fs.lstatSync(parent, { throwIfNoEntry: false })) {
    const next = path.dirname(parent);
    if (next === parent) throw new Error('Invalid path');
    suffix.unshift(path.basename(parent));
    parent = next;
  }
  return path.join(fs.realpathSync.native(parent), ...suffix);
}

// `target(file)`: where an edited file really leads; `paths`: the path rules of the machine it is on.
function pathRefusal(root, file, edit, allow, target = name => realTarget(path.isAbsolute(name) ? name : root + path.sep + name), paths = path) {
  if (typeof file !== 'string' || !file.trim() || file.includes('\0')) return 'invalid_path';
  if (!edit) return null;
  if (file.startsWith('~') || /^[A-Za-z]:[^\\/]/.test(file)) return 'outside_worktree';
  let relative;
  try { relative = paths.relative(root, target(file)); }
  catch { return 'invalid_path'; }
  if (paths.isAbsolute(relative) || relative === '..' || relative.startsWith('..' + paths.sep)) return 'outside_worktree';
  const normalized = relative.replaceAll('\\', '/');
  return normalized && matches(allow, normalized) ? null : 'outside_scope';
}

// Roles always may run commands. `commands: false` is only for a service call such as memory upkeep, which runs no command.
// `real`: a role whose files are on an SSH server, where each absolute path was resolved (claude-sdk/policy.cjs, `serverFile`); it
// answers the real target of one, or nothing when it could not be resolved.
function workerRefusal({ cwd, readOnly, allow = [], commands, real }, { operation, command, paths = [] }) {
  if (commands === false && operation === 'command') return 'commands_disabled';
  if (typeof command === 'string' && gitMutationInCommand(command)) return 'git_forbidden';
  if (operation === 'command' && (typeof command !== 'string' || !command.trim())) return 'invalid_command';
  const edit = operation === 'edit';
  if (edit && readOnly) return 'read_only';
  if (!paths.length) return edit ? 'invalid_path' : null;
  let root;
  if (edit) {
    try { root = real ? real(cwd) : realTarget(path.resolve(cwd)); }
    catch { return 'invalid_path'; }
    if (!root) return 'invalid_path';
  }
  const target = real && (file => {
    const value = real(serverFile(cwd, file));
    if (!value) throw new Error('Invalid path');
    return value;
  });
  for (const file of paths) {
    const reason = real ? pathRefusal(root, file, edit, allow, target, serverRules(cwd)) : pathRefusal(root, file, edit, allow);
    if (reason) return reason;
  }
  return null;
}

// A server's paths follow its own rules, which its folder's form tells; a file names an absolute path there.
const serverRules = folder => path.win32.isAbsolute(folder) && !folder.startsWith('/') ? path.win32 : path.posix;
const serverFile = (folder, file) => serverRules(folder).isAbsolute(file) ? file : serverRules(folder).join(folder, file);

const isReadOnly = options => options.readOnly || ['plan', READ_ONLY_MODE].includes(options.permission);

function workerToolArgs(readOnly, platform = process.platform, configFile, roleTools = ['finish_role']) {
  const shells = platform === 'win32' ? ['Bash', 'PowerShell'] : ['Bash'];
  const gitRules = shells.flatMap(shell => FORBIDDEN_GIT_OPERATIONS.map(operation => {
    const command = operation.includes(' ') ? operation.replace(' ', ' *') + '*' : operation + ' *';
    return shell + '(git ' + command + ')';
  }));
  const tools = readOnly ? ['--tools', [...READ_TOOLS, ...shells].join(',')] : [];
  const denied = readOnly ? READ_ONLY_DENIED.filter(tool => !configFile || tool !== 'mcp__*') : WORKER_DENIED;
  const allowed = [...READ_TOOLS, ...shells, ...(configFile ? roleTools.map(name => `mcp__agentrix_role__${name}`) : [])];
  return [...tools, '--allowedTools', allowed.join(','),
    '--disallowedTools', [...denied, ...gitRules].join(','),
    ...(configFile ? ['--mcp-config', configFile, '--strict-mcp-config'] : [])];
}

function workerToolEnvironment(env, platform = process.platform) {
  const key = 'CLAUDE_CODE_USE_POWERSHELL_TOOL';
  if (platform !== 'win32' || Object.keys(env).some(name => name.toUpperCase() === key)) return env;
  return { ...env, [key]: '1' };
}

const claudePermission = readOnly => readOnly ? READ_ONLY_MODE : 'acceptEdits';
const claudePolicy = (readOnly, platform, configFile, server) => ({
  args: workerToolArgs(readOnly, platform, configFile, server?.toolNames), mode: claudePermission(readOnly),
  refusal: ({ cwd, allow, real }, intent) => workerRefusal({ cwd, allow, readOnly, real }, intent),
  ...(server && { mcpConfig: roleResultConfig(server) }) });

function claudeCommand(options) {
  const settings = options.fast || options.fastFromSeat ? ['--settings', JSON.stringify({ fastMode: options.fast })] : [];
  const readOnly = isReadOnly(options), mode = claudePermission(readOnly);
  const args = workerToolArgs(readOnly, undefined, options.roleConfig, options.roleToolNames);
  return ['-p', ...(options.resume ? ['--resume', options.resume] : []), '--model', options.model,
    '--effort', options.effort, ...settings, '--permission-mode', mode, ...args, '--output-format', 'stream-json', '--verbose'];
}

function claudeOptions(options) {
  if (options.readOnly || options.images.length) throw new Error('Claude supports --permission, not Codex options');
  if (!['plan', READ_ONLY_MODE, 'acceptEdits'].includes(options.permission)) throw new Error('Expected --permission dontAsk or acceptEdits');
  if (options.permission === 'plan') options.permission = READ_ONLY_MODE;
  if (options.permission === READ_ONLY_MODE) options.readOnly = true;
}

const stdoutUsage = (inputTokens, cached, output) => ({ inputTokens, cachedTokens: count(cached), outputTokens: count(output) });
function codexUsage(input, cached, output) {
  return stdoutUsage(count(input) !== null && count(cached) !== null && input >= cached ? input - cached : null, cached, output);
}
function claudeUsage({ input, cachedInput, cacheWrite, output, costUsdMicros }) {
  const micros = count(costUsdMicros);
  return { usage: stdoutUsage(count(input) !== null && count(cacheWrite) !== null ? count(input + cacheWrite) : null, cachedInput, output),
    cost: micros === null ? null : micros / 1e6 };
}

function claudeRecord(record) {
  if (record.parent_tool_use_id || record.isSidechain) return null;
  const { type, session_id: sessionId } = record;
  if (type === 'system' && record.subtype === 'init') return { sessionId: word(sessionId), confirmed: true, settings: [record] };
  if (type === 'assistant') return { settings: [record, record.message || {}], measure: record };
  if (type === 'user') {
    const content = record.message?.content;
    const inputId = typeof record.uuid === 'string' && (typeof content === 'string' || content?.some(part => part.type === 'text')) ? record.uuid : null;
    return { inputId, measure: record };
  }
  if (type !== 'result') return {};
  const models = Object.keys(record.modelUsage || {}), settings = models.length === 1 ? [record, { model: models[0] }] : [record];
  const { input_tokens: rawInput, cache_creation_input_tokens: rawCreation, cache_read_input_tokens: cached, output_tokens: output } = record.usage || {};
  const input = count(rawInput), creation = count(rawCreation), cost = record.total_cost_usd, session = word(sessionId);
  return { ...(session && { sessionId: session }), confirmSession: true, settings,
    result: typeof record.result === 'string' ? record.result : null,
    stdoutUsage: stdoutUsage(input !== null && creation !== null ? input + creation : null, cached, output),
    reportedCostUsd: Number.isFinite(cost) && cost >= 0 ? cost : null,
    resetFailure: !record.is_error && !failedResult(record),
    // Final API totals can time the response without counting the whole process.
    ...(count(output) !== null && { outputTokens: output, activeMs: Number.isFinite(record.duration_api_ms) && record.duration_api_ms > 0 ? record.duration_api_ms : null }) };
}

function codexRecord(record) {
  if (record.type === 'thread.started') return { sessionId: word(record.thread_id) };
  if (record.type !== 'turn.completed') return {};
  const usage = record.usage || {};
  return { resetFailure: true, completed: true, stdoutUsage: codexUsage(usage.input_tokens, usage.cached_input_tokens, usage.output_tokens) };
}

function capacityFailure(record) {
  const error = record.error;
  if ([record.code, record.status, error?.code, error?.type, error?.status].some(code => capacityCodes.has(code))) return true;
  return [record.message, typeof error === 'string' ? error : error?.message, ...(Array.isArray(record.errors) ? record.errors : [])]
    .some(message => typeof message === 'string' && atCapacity.test(message));
}

function workerOutput(normalizeRecord) {
  function* records(record) {
    if (Array.isArray(record)) { for (const entry of record) yield* records(entry); return; }
    if (!record || typeof record !== 'object') return;
    const event = normalizeRecord(record);
    if (!event) return;
    if (['error', 'turn.failed'].includes(record.type) || record.is_error === true || record.type === 'result' && failedResult(record)) {
      event.failure = { capacity: capacityFailure(record) };
    }
    yield event;
  }
  function* output(line, { stderr = false } = {}) {
    const clean = line.replace(/\x1b\[[0-9;]*m/g, '').trim();
    let value;
    try { value = JSON.parse(clean, imageMetadata); } catch {
      // The CLI's error stream carries its own failure text in varying wordings ("API Error: 529 Overloaded"); a plain
      // line on the normal output must say it is an error before its words count, so tool output cannot fake one.
      const capacity = (stderr || /^(?:error|failed):/i.test(clean)) && atCapacity.test(clean);
      const header = /^(model|reasoning effort|service tier|speed):\s*(.+)$/i.exec(clean);
      if (!header) { if (capacity) yield { capacity, silent: true }; return; }
      const [, key, text] = header, name = key.toLowerCase();
      yield { settings: [{ [name.replace('reasoning effort', 'effort').replace('service tier', 'service_tier')]: text }] };
      return;
    }
    yield* records(value);
  }
  return { output, records };
}

function claudeRoutingVerdict(actual, declared) {
  // Bundled alias floor (major, minor): bump this one line with a supported release.
  const CLAUDE_ALIAS_FLOOR = [5, 5];
  const target = declared?.model;
  const current = /^(opus|sonnet|haiku)$/.test(target) && CLAUDE_ALIAS_FLOOR;
  const model = actual.model?.replace(/(?:\[(?:1m|fast)\]|-\d{8})+$/gi, '');
  const resolved = /^claude-(opus|sonnet|haiku|fable)-(\d+)(?:[.-](\d+))?(?:[.-]\d+)*$/.exec(model || '');
  const follows = current && resolved?.[1] === target && (Number(resolved[2]) > current[0]
    || Number(resolved[2]) === current[0] && Number(resolved[3] || 0) >= current[1]);
  return strictRoutingVerdict(actual, follows ? { ...declared, model: actual.model } : declared);
}

function agyUsage({ input, cachedInput, cacheWrite, output }) {
  // ACP counts cached reads separately from uncached input. Cache writes belong to input.
  const uncached = count(input);
  return { usage: stdoutUsage(uncached === null ? null : count(uncached + (count(cacheWrite) ?? 0)), cachedInput, output), cost: null };
}

function agyBrokerRequired() {
  throw new Error('Antigravity roles require an Agentrix broker connection.');
}

const readOnlyArgs = readOnly => readOnly ? ['--read-only'] : [];

function workerRules(rules) {
  return options => {
    const { allow = [], files = [], inline } = options;
    const readOnly = isReadOnly(options);
    const scope = readOnly ? rules.readOnlyScope
      : allow.length === 1 && allow[0] === '**' ? 'You may change any project file; stay inside the task.'
      : allow.length ? 'Change only the paths under "Files you may change"; stay inside the task.'
      : 'Change only what the task needs.';
    const standard = files.length ? `read ${files.map(file => `\`${file}\``).join(' and ')} and follow them`
      : 'follow the project\'s code-standard skill if it has one, and the project\'s conventions';
    return ['# Standing rules\n\nAgentrix gives these to every worker. They hold unless the task below states an exception.\n',
      inline ? 'Follow the Code standards below in any code you write or review.' : `Code standard: ${standard} in any code you write or review.`,
      `Scope: ${scope}`,
      ...(options.lab ? [] : ['Roles run with the same account and permissions as the orchestrator and can access the network.']),
      'Do not commit, push, or run git reset --hard. Do not change files outside the project. Do not start another worker or agent.',
      'Reply with reply_owner or reply_role, then keep working.',
      'Run no GUI smoke test and never read or write the system clipboard.',
      ...(rules.commands ? [rules.commands] : []),
      ...(readOnly && rules.shellScope ? [rules.shellScope] : []),
      'Trust the task brief and its attached materials as the source; verify claims yourself rather than taking self-reported conclusions on faith.',
      'Done when the work described in the role and task is finished with simple checks run and handed back to the lead. '
        + 'Stop and report if required information is missing, a prerequisite is unmet, you need files outside your scope, or the same issue fails twice in a row.',
      'Run only the tests the task touches, never the whole suite.',
      'Use check_result before running a check. Skip a rerun only when check.reusable is true. '
        + 'If it is false, rerun the check and use the saved result for reference. Consult failed results as usual.',
      'Skip a named skill only if it is neither installed nor present under the repository\'s skills/ folder. Do not search elsewhere.',
      'Never ask the user. Finish independent work. Record exact refusals in finish_role.needsApproval. Do not work around them.',
      'Decide implementation (one line, why), take the smaller option (note the other), '
        + 'defer scope changes, irreversible actions, or changes to UI or behavior in finish_role.needsDecision (options, effects, recommendation).',
      ...(rules.answer ? [rules.answer] : []),
      'Call finish_role; once saved, reply with one short confirmation only (do not repeat the answer). Send final text if the tool is unavailable.',
      `Report ${readOnly ? 'what you found' : 'what you changed'}, what you ran with its result, and what stays unverified.`,
      'Write your messages and report in the language the task is written in; code, identifiers and comments follow the project\'s convention.',
    ].map((line, index) => index ? `- ${line}` : line).join('\n') + (inline ? `\n\n# Code standards\n\n${inline}` : '');
  };
}

// `sshImages` names how an SSH project's room pictures reach the role: 'broker' keeps them in main for its broker run,
// 'upload' sends them to the server as image IDs. `imageInputBySession` marks a CLI whose session decides image input.
const claudeWorker = Object.freeze({
  roomImages: true, sshImages: 'broker',
  // Every Claude role runs through main's SDK broker; only the Lab's sandbox, which has no broker, runs Claude Code itself.
  command: () => 'broker', labCommand: claudeCommand, policy: claudePolicy, validate: claudeOptions, ...workerOutput(claudeRecord),
  resultServer: roleResultConfig,
  roleArgs: readOnly => ['--permission', claudePermission(readOnly)],
  nativeUsage: claudeUsage, multilineOutput: true, pinEffort: true, cliEnvironment: workerToolEnvironment,
  confirmMemoryWithFirstModel: true,
  brokerMethod: 'claude-sdk.run', leadMode: () => 'native', routingVerdict: claudeRoutingVerdict,
  // In an SSH project too: the helper there asks main over the project's channel, and main runs the server's Claude Code.
  sshBroker: true,
  acceptsRateRecord: (meter, record) => (!record.isSidechain || meter.sidechain) && !!(record.uuid || record.message || meter.pending.size),
  applyRateRecord: (meter, record) => meter.claude(record),
  parseSettings: claudeSettings,
  rules: workerRules({
    readOnlyScope: 'This task is read-only: do not change, create, or delete project files.',
    commands: 'You may run commands and tests. Decide whether to run tests and which to run based on the task.',
    shellScope: 'Read-only tool permissions do not sandbox shell commands. Run only commands that leave files unchanged.',
    answer: 'Never call ExitPlanMode.',
  }),
});
const codexWorker = Object.freeze({
  roomImages: true, sshImages: 'upload',
  command: () => 'native', leadMode: () => 'codex', allowFastDowngrade: true,
  validate: options => { if (options.permission) throw new Error('--permission is only for Claude'); },
  ...workerOutput(codexRecord), roleArgs: readOnlyArgs,
  nativeUsage: value => ({ usage: codexUsage(value.input, value.cachedInput, value.output), cost: null }),
  routingVerdict: strictRoutingVerdict,
  applyRateRecord: (meter, record) => meter.codex(record),
  parseSettings: codexSettings,
  rules: workerRules({ readOnlyScope: 'This task is read-only: change, create and delete no file.' }),
});

const agyWorker = Object.freeze({
  roomImages: true, sshImages: 'upload', imageInputBySession: true,
  command: () => 'broker', leadMode: structured => structured ? 'native-independent' : null, brokerMethod: 'agy-acp.run', observedRouting: true, recoversDeniedTurn: true,
  sshRuntime: true,
  resultServer: agyBrokerRequired, cliEnvironment: agyBrokerRequired,
  validate: options => {
    if (agentOfModel(options.model) !== 'agy') throw new Error('Expected an Antigravity model for --model.');
    if (options.permission || options.fast || options.images.length) throw new Error('Antigravity roles do not support --permission, --fast or --image.');
  },
  roleArgs: readOnlyArgs, nativeUsage: agyUsage,
  routingVerdict: (actual, declared) => {
    if (!word(actual.model)) return 'unverified';
    const model = declared && sameWorkerModel(actual.model, declared.model) ? declared.model : actual.model;
    return strictRoutingVerdict({ model, effort: actual.effort, fast: actual.fast }, declared);
  },
  rules: workerRules({
    readOnlyScope: 'This task is read-only: do not change, create, or delete project files.',
    commands: 'Agentrix checks ACP approval requests. Commands outside those requests are not sandboxed by Agentrix. Run only commands allowed by this role.',
    shellScope: 'For this read-only role, execute only commands that leave files unchanged.',
  }),
});

const workers = new Map([['claude', claudeWorker], ['agy', agyWorker], ['codex', codexWorker]]);
const workerOf = id => workers.get(id);
const readOnlyNotice = access => access === 'read' ? 'The role definition permits read-only access. Any editable scope was ignored.' : undefined;
const workerIds = () => [...workers.keys()];
const brokerMethods = new Set([...workers.values()].map(worker => worker.brokerMethod).filter(Boolean));
const manifestOfModel = model => manifests.find(({ models }) => models.match.test(model));
const agentOfModel = model => manifestOfModel(model).id;
const workerManifest = id => manifests.find(manifest => manifest.id === id);
const workerLocalModel = model => {
  const { prefix } = manifestOfModel(model).models;
  return prefix && model.startsWith(prefix) ? model.slice(prefix.length) : model;
};
const workerModelKey = (model, id) => {
  const { prefix } = workerManifest(id).models;
  return prefix && (model.startsWith(prefix) || agentOfModel(model) !== id) ? prefix + model : model;
};

function sameWorkerModel(left, right) {
  if (left === right) return true;
  const manifest = manifestOfModel(left), { prefix } = manifest.models;
  if (!prefix || manifest !== manifestOfModel(right)) return false;
  const local = model => model.startsWith(prefix) ? model.slice(prefix.length) : model;
  return local(left) === local(right);
}

module.exports = { workerOf, readOnlyNotice, workerIds, brokerMethods, claudeSettings, codexSettings, agentOfModel, manifestOfModel,
  workerManifest, workerLocalModel, workerModelKey, ROLE_MCP_TOOLS,
  defaultWorkerRules: codexWorker.rules, isReadOnly, word, count,
  READ_ONLY_MODE, READ_TOOLS, EDIT_TOOLS, READ_ONLY_DENIED, WORKER_DENIED, workerToolArgs, workerToolEnvironment, forbiddenGit, workerRefusal, serverFile };
