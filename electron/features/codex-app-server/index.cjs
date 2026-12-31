const process = require('node:process');
const path = require('node:path');
const { physicalDirectory, sameDirectory, expandShortPath } = require('../../session-files.cjs');
const { execFile } = require('node:child_process');
const { ownPid } = require('../../shared/own-child.cjs');
const { randomUUID, createHash } = require('node:crypto');
const { homedir, tmpdir, constants: { signals } } = require('node:os');
const { createRpc, LOADING_DEADLINE, OPEN_DEADLINE, tierOfFast, fastFromTier, requestWithServiceTier } = require('./codex-rpc.cjs');
const { createEvents, turnCompletion, limitNotice, inlineImage, userContent } = require('./events.cjs');
const { createRequests } = require('./requests.cjs');
const { mergeLimits, accountConnection, restrictedLimits, nextReset } = require('./account.cjs');
const { assertCompatible, probeCapabilities, refusalCategory, commandName, builtinCommands, unsupported, startupMessage, INIT_PROMPT } = require('./compatibility.cjs');
const { scopePathKey, usageAtLimit, resetCreditMessage } = require('../agents/codex-account-usage.cjs');
const { codexExecutable } = require('../codex-runtime/locator.cjs');
const { workerEnvironment } = require('./environment.cjs');
const { readHostSetup, codexThreadConfig, hostRules, hostSkill, OWNER_QUESTIONS } = require('../agent-projection/codex.cjs');
const { ownAgentsOff } = require('../agent-projection/own-agents.cjs');
const { statusPanel } = require('./status.cjs');
const { fastDowngraded } = require('../dashboard/records-routing.cjs');

const { startupDetail, stderrTail } = require('../agents/start-failure.cjs');
const { routingCommand, routingPatch, routingOwned } = require('../agents/agent-command.cjs');
const { ownerShell, ownerShellCommand } = require('../../shared/agentrix-shims.cjs');
const { guardHookCommand, guardThreadConfig, guardTrust, createGuardCache, runGuard } = require('./process-guard.cjs');
// Codex's own instructions ask for commentary while it works: an update before exploring, every 30 s and before tool calls. A role's
// messages reach no one while it works, and the first update alone held each role's first tool call back by about 1.5 s.
const ROLE_INSTRUCTIONS = 'You run as a dispatched role and no one reads your messages while you work. Send no intermediary updates, '
  + 'preambles or progress commentary: start with your tools, and report once, when you hand back.';
// Windows PowerShell 5.1 has no utf8NoBOM, puts a mark in front of UTF-8 it writes and reads UTF-8 without one garbled: roles sent whole files twice.
const WINDOWS_FILES = 'The shell may be Windows PowerShell 5.1: write files only with apply_patch, one operation per file in a patch (to replace a file, '
  + 'delete it in one patch and add it in the next), and read text with Get-Content -Encoding utf8.';
let sharedGuardCache;
const loadHistoryPages = () => require(path.join(__dirname, 'history-pages.cjs'));
const loadHistoryList = () => require(path.join(__dirname, 'history-list.cjs'));
const loadLiveTurns = () => require(path.join(__dirname, 'live-turns.cjs'));
const loadParkState = () => require(path.join(__dirname, 'park-state.cjs'));
const loadFailureWords = () => require(path.join(__dirname, 'failure-words.cjs'));
const loadHeldInputs = () => require(path.join(__dirname, 'held-inputs.cjs'));
// Only the app's main process starts a Codex without a launcher of its caller's: the helper that serves a role brings its own.
const loadOwnProcesses = () => require(path.join(__dirname, '../agents/own-processes.cjs'));
const spawnOwned = (...args) => loadOwnProcesses().spawnOwned(...args);
const loadRefusedCommands = () => require(path.join(__dirname, '../agents/refused-commands.cjs'));

// What the owner's own session may do without asking (Settings.codexPermissions, and /permissions for one session): what
// thread/start is given. 'config' gives nothing, so the CLI's own configuration decides. The names are electron/codex-permissions.cjs's
// (tests/codex-permissions.test.cjs holds them equal); this module cannot require it, because the dispatch helper carries the runtime to an
// SSH host file by file. A spec without a choice (any caller but main, whose Settings hold one of the three) runs full, the Settings default.
const PERMISSIONS = {
  full: { approvalPolicy: 'never', sandbox: 'danger-full-access' },
  config: {},
  ask: { approvalPolicy: 'on-request', sandbox: 'workspace-write' },
};
const permissionMode = value => typeof value === 'string' && Object.hasOwn(PERMISSIONS, value) ? value : 'full';
const tierId = tier => typeof tier === 'string' ? tier : tier?.id;
function fastSupport(row) {
  const lists = [row.serviceTiers, row.additionalSpeedTiers, row.service_tiers, row.additional_speed_tiers].filter(Array.isArray);
  const speeds = lists.flat().map(tierId);
  const fast = speeds.includes('fast') || speeds.includes('priority');
  return { fast, ...(!fast && { fastReason: lists.length ? 'unsupported' : 'unknown' }), ...(speeds.includes('ultrafast') && { ultrafast: true }) };
}

async function listModelRows(rpc, check) {
  const rows = new Map(), cursors = new Set();
  let cursor = null;
  do {
    const page = await rpc.request('model/list', { cursor, limit: 100, includeHidden: false });
    check();
    for (const row of page.data || []) {
      if (rows.size >= 300) break;
      if (typeof row?.model === 'string' && row.model.length > 0 && row.model.length <= 160 && !rows.has(row.model)) rows.set(row.model, row);
    }
    cursor = page.nextCursor;
    if (cursors.has(cursor)) break;
    cursors.add(cursor);
  } while (cursor && rows.size < 300 && cursors.size < 10);
  return [...rows.values()];
}

function modelOption(row) {
  return { value: row.model, displayName: String(row.displayName || row.model), description: String(row.description || ''),
    // As Codex sent it: an empty list says the model has no depths, a missing one says nothing.
    supportedReasoningEfforts: row.supportedReasoningEfforts,
    efforts: (row.supportedReasoningEfforts || []).map(value => value.reasoningEffort).filter(value => typeof value === 'string'),
    defaultEffort: row.defaultReasoningEffort, isDefault: row.isDefault, ...fastSupport(row),
    additionalSpeedTiers: row.additionalSpeedTiers ?? row.additional_speed_tiers, serviceTiers: row.serviceTiers ?? row.service_tiers };
}
const dispatchRoleServer = ({ toolNames = ['finish_role'], ...server }) => ({ ...server,
  tools: Object.fromEntries(toolNames.map(name => [name, { approval_mode: 'approve' }])) });
// Whether a session only reads, with no approval to ask for: a read-only role, and the Researcher of a split lead (shared/positions.mjs).
const onlyReads = spec => !!spec.readOnly && (spec.owner === 'dispatch' || spec.position === 'researcher');
// The Engineering Manager's questions go to the Researcher. Said outright: a thread of a single lead, and the owner's own configuration, can have the tool on.
const NO_QUESTIONS = Object.fromEntries(Object.keys(OWNER_QUESTIONS).map(name => [name, false]));
const SANDBOX_TYPES = { 'read-only': 'readOnly', 'workspace-write': 'workspaceWrite', 'danger-full-access': 'dangerFullAccess' };
// Windows and an SSH host answer a writable request read-only when their Codex has no Windows sandbox configured.
const REMOTE_WRITE = '远端 Codex 只给了只读沙箱，无法使用「先询问」。远端是 Windows 时，请在远端 Codex 用户配置的 [windows] 中设置 sandbox = "unelevated"（Kapelo 不会改远端的配置），或改用「全部放开」或「按 Codex 配置」。';
const SANDBOX_REFUSALS = {
  start: {
    'read-only': 'Codex 未应用只读沙箱，已停止启动。请检查 Codex 沙箱配置后重试。',
    'workspace-write': 'Codex 未应用工作区可写沙箱，已停止启动。请检查 Codex 沙箱配置后重试。',
    'danger-full-access': 'Codex 未应用完全访问权限，已停止启动。请检查 Codex 的沙箱配置或管理策略后重试。',
    windows: 'Codex 返回只读沙箱。请在 Codex 用户配置的 [windows] 中设置 sandbox = "unelevated"，然后重试。',
    ssh: REMOTE_WRITE,
  },
  change: {
    'workspace-write': 'Codex 不会应用工作区可写沙箱，本会话权限未更改。请检查 Codex 沙箱配置。',
    'danger-full-access': 'Codex 不会应用完全访问权限，本会话权限未更改。请检查 Codex 的沙箱配置或管理策略。',
    // A local Windows thread has a Windows sandbox only when it started writable; a later configuration change does not give it one.
    windows: '这个会话启动时没有 Windows 沙箱，中途不能切换到「先询问」，修改 Codex 配置后也一样。请新建会话使用「先询问」，新会话会带上 Windows 沙箱。',
    ssh: REMOTE_WRITE,
  },
};
function containsDirectory(parent, child) {
  const relative = path.relative(parent, child);
  return !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep);
}
function dispatchTempRoot(cwd) {
  const temp = expandShortPath(tmpdir());
  if (!path.isAbsolute(temp)) return null;
  const overlaps = (a, b) => containsDirectory(a, b) || containsDirectory(b, a);
  return overlaps(cwd, temp) || overlaps(physicalDirectory(cwd), physicalDirectory(temp)) ? null : temp;
}
// A fresh name on every RPC prevents a same-named host profile from supplying inherited or extra permissions.
function temporaryProfile({ sandbox, ...params }, temp) {
  const id = 'agentrix-' + randomUUID();
  const profile = { filesystem: { ':root': 'read', [params.cwd]: 'read', [temp]: 'write' }, network: { enabled: true } };
  return { ...params, permissions: id, runtimeWorkspaceRoots: [], config: { default_permissions: id, permissions: { [id]: profile } } };
}
// Codex reports even a temp-only profile as workspaceWrite in its legacy field. Never send that policy back to Codex.
function assertProfile(request, { activePermissionProfile: profile, runtimeWorkspaceRoots, sandbox }, tmpdirEnv) {
  const roots = sandbox?.writableRoots, temp = dispatchTempRoot(request.cwd);
  const isTemp = root => typeof root === 'string' && path.isAbsolute(root) && sameDirectory(root, temp);
  // Codex also reports TMPDIR or /tmp as implicit roots when they coincide with the explicit writable directory.
  const noExtraRoot = (excluded, root) => excluded === true || excluded === false && isTemp(root);
  if (temp && request.config.permissions[request.permissions].filesystem[temp] === 'write'
    && profile?.id === request.permissions && profile.extends === null
    && Array.isArray(runtimeWorkspaceRoots) && runtimeWorkspaceRoots.length === 0
    && sandbox?.type === 'workspaceWrite' && sandbox.networkAccess === true
    && Array.isArray(roots) && roots.length === 1 && isTemp(roots[0])
    && noExtraRoot(sandbox.excludeTmpdirEnvVar, tmpdirEnv) && noExtraRoot(sandbox.excludeSlashTmp, '/tmp')) return;
  rejectSandbox('read-only', sandbox);
}
// A session stops when Codex applies a different sandbox from the one requested.
function assertSandbox(requested, applied, place, phase) {
  if (requested && applied?.type !== SANDBOX_TYPES[requested]) rejectSandbox(requested, applied, place, phase);
}
// Whether the configuration, as a thread it gave reports it, lets a session do less without asking than 'ask' does, which writes in the working
// directory. What a profile of the owner's own leaves out the reported sandbox does not tell, so such a one counts as less.
function allowsLessThanAsk({ sandbox, approvalPolicy, activePermissionProfile: profile }) {
  return sandbox.type === 'readOnly' || approvalPolicy === 'untrusted'
    || sandbox.type === 'workspaceWrite' && !!profile?.id && !profile.id.startsWith(':');
}
function rejectSandbox(requested, applied, place, phase = 'start') {
  throw Object.assign(new Error(SANDBOX_REFUSALS[phase][requested === 'workspace-write' && place ? place : requested]),
    { code: 'sandbox_mismatch', requestedSandbox: requested, appliedSandbox: typeof applied?.type === 'string' ? applied.type : null });
}

// A rejected request can echo the whole configuration, even in a malformed error code. Only carry known
// classifications across the startup boundary, after any protocol-specific handling of the reply.
const STARTUP_CODES = new Set([
  'ENOENT', 'EACCES', 'EPERM', 'UNKNOWN', 'EFTYPE', 'ENOEXEC', 'EINVAL', 'ECONNRESET', 'EPIPE', 'ETIMEDOUT', 'ECONNREFUSED', 'ENOTFOUND',
  'codex_cli_required', 'remote_transport_required', 'invalid_cwd', 'closed', 'session_closed', 'process_failed', 'process_exited',
  'disconnected', 'write_failed', 'rpc_timeout', 'frame_limit', 'history_frame_limit', 'invalid_response', 'invalid_json', 'invalid_id',
  'invalid_frame', 'invalid_payload', 'truncated_frame', 'unsupported_codex_version', 'unsupported_codex_capabilities', 'capability_probe_failed',
  'missing_thread', 'invalid_thread', 'thread_in_use', 'invalid_history', 'process_stop_timeout', 'hook_untrusted',
]);
// Only a request that reached the wire can be in flight. The same stage also includes local checks between requests.
async function startupRequest(rpc, method, params, deadline) {
  try { return await rpc.request(method, params, deadline); }
  catch (error) {
    if (error.uncertain || error.message === 'rpc_rejected' || error.code === 'history_frame_limit') error.method = method;
    throw error;
  }
}

function startupCode(error) {
  if (error?.message === 'rpc_rejected') return Number.isSafeInteger(error.code) ? error.code : 'invalid_response';
  const code = error?.code || error?.message;
  return STARTUP_CODES.has(code) ? code : 'codex_start_failed';
}

function startupFailure(failure, stage) {
  if (failure?.code === 'ssh_auth_cancelled' && (stage === 'ssh_connect' || stage === 'spawn')) {
    return Object.assign(failure, { stage, category: failure.code, uncertain: false });
  }
  const probe = stage === 'capability_probe', thread = stage === 'thread_start' || stage === 'thread_resume';
  const method = (probe || thread || ['initialize', 'host_setup', 'history', 'models'].includes(stage)) && failure?.method;
  // Only writes of a real thread request can leave a new or resumed conversation unaccounted for.
  const uncertain = thread && failure?.uncertain === true;
  // These two errors are raised locally with an actionable explanation of the enforced policy.
  if (thread && failure?.message !== 'rpc_rejected' && ['sandbox_mismatch', 'approval_policy_mismatch'].includes(failure?.code)) {
    return Object.assign(failure, { stage, category: failure.code, uncertain });
  }
  const code = startupCode(failure);
  const category = probe ? failure?.category || code : Number.isInteger(code) ? `rpc_${code}` : code;
  const error = Object.assign(new Error(Number.isInteger(code) ? 'rpc_rejected' : code), { code, category });
  if (failure?.missingThread === true) error.missingThread = true;
  if (Number.isFinite(failure?.waitedMs)) error.waitedMs = failure.waitedMs;
  if (['EPIPE', 'ECONNRESET'].includes(failure?.cause)) error.cause = failure.cause;
  return Object.assign(error, { stage, ...(method && { method }), uncertain });
}

// The shared scrubber handles bearer tokens and known credential names. Config dumps can use arbitrary prefixes.
const CREDENTIAL = '(?:key|token|secret|password|authorization)';
const AUTH_SCHEME = String.raw`(?:(?:Basic|Bearer|Token|Digest)\s+)?`;
// In nested JSON, an escaped quote inside a value has twice the delimiter's backslashes plus one.
const QUOTED_SECRET = String.raw`(\\*)(["'\x60])(?:\2\\\2[\s\S]|(?!\2\3)[\s\S])*(?:\2\3|$)`;
const SECRET_FIELD = new RegExp(String.raw`(${CREDENTIAL}\\*["']\s*[:=]\s*)${AUTH_SCHEME}(?:${QUOTED_SECRET}|[^\s,;}]+)`, 'gi');
// Only a quoted field name gives punctuation a structural meaning. An argument runs to the next unquoted space.
const ARGUMENT_PREFIX = String.raw`(--[\w.-]*${CREDENTIAL}(?:\s*[:=]\s*|\s+)|${CREDENTIAL}\s*[:=]\s*)`;
// An argument may join any number of quoted and unquoted parts without a space between them.
const SECRET_ARGUMENT = new RegExp(String.raw`${ARGUMENT_PREFIX}${AUTH_SCHEME}(?:${QUOTED_SECRET}|[^\s"'\x60])+`, 'gi');
const maskCredentials = text => text.replace(SECRET_FIELD, '$1$2$3<secret>$2$3').replace(SECRET_ARGUMENT, '$1$2$3<secret>$2$3');
function lastError(stderr = '', hosts) {
  // A full stdio-rpc tail may begin inside a credential. Only use a complete line in that case.
  if (stderr.length === 4096) stderr = stderr.replace(/^[^\n]*(?:\n|$)/, '');
  const mask = text => maskCredentials(text).trimEnd().split(/[\r\n]/).pop();
  const last = stderrTail(stderr, { hosts, limit: 200, mask });
  return last.replace(/^…?\S*?\d{4}-\d\d-\d\dT[\d:.]+Z\s+[A-Z]+\s+[\w:]+:\s*/, '').trim() || null;
}

const occupied = new Map();
const MAX_SCOPES = 64;
const routingWord = value => typeof value === 'string' && value ? value : null;
const sameRouting = (a, b) => !!a && !!b && a.model === b.model && a.effort === b.effort && a.fast === b.fast;
// The depth 'default' names none: none is sent, and any reported one is right.
const sentEffort = effort => effort === 'default' ? null : effort;
function routingReasons(actual, declared) {
  const reasons = [];
  if (declared.fast != null && actual.fast != null && actual.fast !== declared.fast) {
    reasons.push(fastDowngraded(actual, declared) ? 'fast_unsupported' : 'fast_mismatch');
  }
  if (sentEffort(declared.effort) != null && actual.effort != null && actual.effort !== declared.effort) reasons.push('effort_mismatch');
  if (declared.model != null && actual.model != null && actual.model !== declared.model) reasons.push('model_mismatch');
  return reasons;
}
const inputFingerprint = (text, images) => createHash('sha256').update(JSON.stringify([text, images || []])).digest('hex');

function echoFingerprint(parts) {
  const text = parts.filter(part => part.type === 'text').map(part => part.text).join('\n');
  const images = parts.filter(part => part.type === 'image' || part.type === 'localImage').map(part => part.type === 'image' ? part.url : part.path);
  return inputFingerprint(text, images);
}

function releaseTurnInputs(entries, retry) {
  for (const entry of entries) if (entry !== retry) delete entry.input;
  entries.clear();
}
function replaceContextCwd(context, cwd, wireCwd) {
  if (typeof context !== 'string' || !cwd || cwd === wireCwd) return context;
  const forward = value => value.replace(/\\/g, '/');
  const paths = new Map([[forward(cwd), forward(wireCwd)], [cwd, wireCwd]]);
  const alternatives = [...paths.keys()].map(from => from.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
  const delimiters = '[\\s"\'\x60<>(){}\\[\\],;:=]';
  const bounded = new RegExp(`(^|${delimiters})(${alternatives})(?=$|[\\\\/]|${delimiters})`, 'g');
  return context.replace(bounded, (_match, before, from) => before + paths.get(from));
}
function stopProcess(child, { onTreeStopFailure = () => {} } = {}) {
  if (!child) return Promise.resolve();
  // A CLI metadata child can inherit stdout after the app-server itself exits.
  // Release our pipe ends on proved local exit; a pipe holder is not a live server.
  const release = () => { if (!child.remote) for (const pipe of [child.stdin, child.stdout, child.stderr]) pipe?.destroy?.(); };
  if (child.exitCode != null || child.signalCode != null) { release(); return Promise.resolve(); }
  // Windows finds the tree only through a live app-server, and Codex's children outlive it (no job ends them): the tree is
  // stopped before our input ends (Codex leaves on end of input), and the stop ends when the server has gone and taskkill has finished.
  const pid = ownPid(child), tree = pid && process.platform === 'win32';
  return new Promise((resolve, reject) => {
    let gone = false, treeStopped = !tree;
    const remove = () => { clearTimeout(timer); child.removeListener('close', closed); child.removeListener('exit', exited); };
    const settle = () => { if (gone && treeStopped) { remove(); resolve(); } };
    const closed = () => { gone = true; settle(); };
    const exited = () => { release(); closed(); };
    // Past the deadline the stop is given up: our pipe ends go too, and the wait keeps no process alive.
    const timer = setTimeout(() => { remove(); release(); reject(new Error('process_stop_timeout')); }, 3000);
    timer.unref?.();
    child.once('close', closed);
    if (!child.remote) child.once('exit', exited);
    if (child.remote) { try { child.stdin.end(); } catch { } child.kill('SIGKILL'); }
    else if (tree) {
      execFile(path.join(process.env.SystemRoot || 'C:\\Windows', 'System32/taskkill.exe'), ['/pid', String(pid), '/t', '/f'],
        { windowsHide: true, timeout: 2000 }, error => {
          if (error) {
            // The process can exit before taskkill looks up its PID (128, process not found).
            if (error.code !== 128) onTreeStopFailure(new Error(`taskkill ${typeof error.code === 'number' ? `exited with code ${error.code}` : error.code || 'failed'}`));
            if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
          }
          treeStopped = true; settle();
        });
    } else if (!pid) child.kill('SIGKILL'); // Not started here, no process group to stop: the child alone is asked to go, and no tree stop failed.
    else {
      try { process.kill(-pid, 'SIGKILL'); }
      catch (error) { if (error.code !== 'ESRCH') onTreeStopFailure(error); child.kill('SIGKILL'); }
    }
  });
}

function createCodexRuntime({ spawnProcess = spawnOwned, resolveExecutable = codexExecutable, launchRemote, now = Date.now, timers = globalThis,
  renderImage, settleImage, resetAtLimit, translate = value => value, platform = process.platform, shellOf = ownerShell, accountKey,
  appServerArgs = ['app-server', '--listen', 'stdio://'], onTreeStopFailure, stopChild = stopProcess, processGuard,
  onGuardUnavailable = reason => console.warn(`Codex thread started without the process-name stop guard: ${reason}`),
  guardCache = processGuard && (sharedGuardCache ||= createGuardCache()) } = {}) {
  // Limits per account scope, or per session for one without a scope until it closes; the most recently written are kept.
  const scopes = new Map();
  const keepScope = (scope, value) => {
    scopes.delete(scope); scopes.set(scope, value);
    if (scopes.size > MAX_SCOPES) scopes.delete(scopes.keys().next().value);
    return value;
  };
  async function processDiagnostics(error, rpc, stop) {
    let diagnostics;
    try { diagnostics = await rpc?.diagnostics({ stop, timers, writeFailed: error.code === 'write_failed' }); } catch {}
    error.exitCode = Number.isSafeInteger(diagnostics?.exitCode) ? diagnostics.exitCode : null;
    error.signal = typeof diagnostics?.signal === 'string' && Object.hasOwn(signals, diagnostics.signal) ? diagnostics.signal : null;
    return diagnostics?.stderr;
  }
  async function readOnly(spec, { signal } = {}, readStage, read) {
    const abort = new AbortController(); let child, rpc, stopping;
    let stage = spec.kind === 'ssh' ? 'ssh_connect' : 'resolve_executable';
    const stop = () => stopping ??= Promise.resolve().then(() => stopChild(child));
    const cancel = () => { abort.abort(); rpc?.close(); };
    const check = () => { if (abort.signal.aborted) throw new Error('session_closed'); };
    signal?.addEventListener('abort', cancel, { once: true }); if (signal?.aborted) cancel();
    try {
      check();
      const remote = spec.kind === 'ssh' ? await launchRemote(spec, { signal: abort.signal, readOnly: true }) : null;
      const cwd = spec.kind === 'ssh' ? remote?.cwd || spec.cwd : expandShortPath(spec.cwd);
      if (remote) { stage = 'spawn'; child = remote.child; }
      else {
        const env = workerEnvironment(spec.env || process.env), file = await resolveExecutable(env);
        check();
        if (!file) throw new Error('codex_cli_required');
        stage = 'spawn';
        child = spawnProcess(file, ['app-server', '--listen', 'stdio://'], { cwd, env, windowsHide: true, detached: process.platform !== 'win32', stdio: ['pipe', 'pipe', 'pipe'] });
      }
      check(); rpc = createRpc(child);
      await child.opened;
      stage = 'initialize';
      const lookup = { request: startupRequest.bind(null, rpc) };
      assertCompatible(await lookup.request('initialize', { clientInfo: { name: 'agentrix-lookup', version: '1.0.0' }, capabilities: { experimentalApi: true } },
        LOADING_DEADLINE));
      rpc.notify('initialized');
      stage = readStage;
      return await read(lookup, check, cwd, remote);
    } catch (failure) {
      // Keep the launcher's own refusal codes. A written lookup cannot have created or resumed a thread.
      const error = failure.code && stage !== 'initialize' && stage !== readStage
        ? Object.assign(failure, { stage, uncertain: false }) : startupFailure(failure, stage);
      error.category = refusalCategory(failure) || error.category || error.code;
      await processDiagnostics(error, rpc, stop);
      throw error;
    } finally {
      signal?.removeEventListener('abort', cancel); rpc?.close();
      try { await stop(); } catch {}
      finally { try { child?.dispose?.(); } finally { abort.abort(); } }
    }
  }
  return {
    limits: scope => scopes.get(scope) || null,
    models: (spec, options) => readOnly(spec, options, 'models', listModelRows),
    history: (spec, options) => readOnly(spec, options, 'history', (...lookup) => loadHistoryList().findThread(spec, ...lookup)),
    listHistory: (spec, options) => readOnly(spec, options, 'history', (...lookup) => loadHistoryList().historyPage(spec, options, ...lookup)),
    create(initialSpec, emit) {
      const spec = { ...initialSpec, runtimeSessionId: initialSpec.runtimeSessionId || randomUUID() };
      const render = (item, mode) => renderImage?.(item, spec, mode);
      // What a picture's later read and copy find reaches a session that is still open only.
      const settle = settleImage && (async (item, mode) => { const later = await settleImage(item, spec, mode); return closed ? null : later; });
      let currentUsage = null;
      function emitEvent(event) { if (event.type === 'usage.updated') currentUsage = event.payload; emit(event); }
      const events = createEvents(spec, emitEvent, now, render, translate, settle, emit.captureReply, timers,
        (error, compaction) => words?.explain(error, compaction)), receipts = new Map(), finished = new Set();
      const words = spec.owner === 'dispatch' ? null : loadFailureWords().createFailureWords({ spec, now, translate,
        clean: text => maskCredentials(events.clean(text)),
        resetsAt: () => nextReset(scopes.get(spec.scopeId || spec.runtimeSessionId), now()) });
      let rpc, child, requests, state = 'stopped', stateReason = null, closed = false, sending = Promise.resolve(), origin = 'user', clientMessageId = null;
      let lockKey, active = false, threadResponse, permissionEvidence, accountGeneration = 0, limitsRead = null;
      // reconnecting: this runtime is retiring its own app-server, so its exit is no disconnect. agentsOff: the thread was opened without Codex's own sub-agents.
      let reconnecting = false, reopening = false, silentReopen = false, agentsOff = false, creatingThread = false;
      let parked = false, parking = null, waking = null, pendingSends = 0, pendingOptions = 0, pendingReads = 0;
      // wakeStopped: a stop took the current wake back. wakeFailure: why the last wake that failed did.
      let wakeStopped = false, wakeFailure = null;
      let releasedThreadId = null, lastAccount = null, lastRouting = null, turnFastDowngrade = false, parkCheck = null;
      const parkState = spec.owner === 'dispatch' || spec.kind === 'ssh' ? null : loadParkState().createParkState(spec);
      const stoppingChildren = new WeakMap();
      let unstopped = null, closing = null;
      // App-servers that left to rest: what they started ends when the conversation closes.
      const rested = [];
      let skills = null, fallbackSkills = null, skillsRead = null, skillsGeneration = 0, skillsExpireAt = 0;
      let wireCwd = spec.cwd, wireHome, bindRemote, userAgent;
      let accountRead = null, historyPages = null;
      // Only history paging asks what this process ran itself, and a dispatched role never pages history.
      const live = spec.owner === 'dispatch' ? null : loadLiveTurns().createLiveTurns({ echoFingerprint });
      function getHistoryPages() {
        historyPages ??= loadHistoryPages().createHistoryPages({
          spec, events, render, translate, live: live ?? {},
          request: (method, params, deadline) => startupRequest(rpc, method, params, deadline),
          isAvailable: () => !closed && !!rpc && !!events.binding.providerSessionId,
          isClosed: () => closed,
          isRpcClosed: () => !rpc || rpc.closed,
          failure: words && (error => words.failure(error, false)),
          isWorking: () => active || !!startingTurn,
        });
        return historyPages;
      }
      let catalog = null, changingOptions = Promise.resolve(), manualCommand = null, settingsSeen = null;
      let routing = null, routingGeneration = 0, updatingRoute = null, startingTurn = null, stoppingTurn = null;
      // Plain stops so far: one covers every input sent before it (interrupt). sendSeq increments on every new turn/command attempt.
      let stops = 0, sendSeq = 0;
      // One target probe for this process's CLI home and request. A changed request or a provider close invalidates it.
      let permissionProbe = null, probing = null, timedOutProbes = 0;
      // Whether this thread started with a writable sandbox Codex applied: on local Windows only such a thread has a Windows sandbox to run "ask" in.
      let startedWritable = false, legacyReadOnly = false;
      // A resume opens the thread with the choice it has then: any but "ask" would take the Windows sandbox, and "ask" with it, away.
      const resumeLosesAsk = mode => windowsLocal() && startedWritable && PERMISSIONS[mode].sandbox !== 'workspace-write';
      // Run options belong to a thread: a change made while the session starts waits until the thread exists (or the session closes).
      let threadKnown; const threadReady = new Promise(resolve => { threadKnown = resolve; });
      const connectionAbort = new AbortController();
      const stopped = code => Object.assign(new Error(translate('本轮已中断。')), { code, uncertain: false });
      const assertOpen = () => { if (closed) throw Object.assign(new Error('session_closed'), { code: 'closed' }); };
      let executionSeen = false, resetting = null, resetRetry = null, lastReset = null;
      function clearResetRetry() {
        if (!resetRetry) return;
        delete resetRetry.entry.input;
        resetRetry = null;
      }
      const turnEntries = new Set();
      const canReset = spec.owner === 'gui' && spec.kind !== 'ssh' && !spec.remote && !!resetAtLimit;
      const heldInputs = spec.owner === 'dispatch' ? null : loadHeldInputs().createHeldInputs({ timers, startMs: spec.rpcTimeoutMs || 8000, session: {
        active: () => active, command: () => manualCommand, abandon: () => { manualCommand = null; },
        permissions: () => spec.permissions, readAccount: () => readAccount(), accountChanges: () => accountGeneration, settled: () => routing || changingOptions,
        give: (input, context) => deliverMessage(input, context), fail: (input, error) => failedInput(input, error),
        queue(task) { ++pendingSends; sending = sending.catch(() => {}).then(task).finally(() => { --pendingSends; }); },
      } });
      const setState = (value, reason = null) => {
        // The transport can report the loss before the pending input settles.
        if (value === 'disconnected' && (closed || state === value)) return;
        state = value; stateReason = reason;
        if (value === 'disconnected') { heldInputs?.giveBack('disconnected'); events.clearTimers(); stoppingTurn?.reject(new Error('disconnected')); }
        if (['stopping', 'stopped', 'failed', 'disconnected'].includes(value)) events.publish('context.compacting', { active: false });
        events.publish('session.state', { state, reason });
      };
      // A helper's card can wait for the owner while the lead rests: the session then waits, and still takes what an idle one does.
      const resting = () => state === 'idle' || state === 'waiting' && !active;
      const restingState = () => requests.waits() ? 'waiting' : 'idle';
      // What a card does to the state never brings back a session that has left.
      const requestState = next => { if (['idle', 'running', 'waiting'].includes(state)) setState(next); };
      const windowsLocal = () => platform === 'win32' && spec.kind !== 'ssh';
      const place = () => windowsLocal() ? 'windows' : spec.kind === 'ssh' ? 'ssh' : null;
      const releaseThread = threadId => rpc?.request('thread/unsubscribe', { threadId }).catch(() => {});
      // Only the owner's own writable session has a permissions choice.
      const ownPermissions = () => spec.owner === 'gui' && !spec.readOnly;
      // Dispatch answers Codex approvals using the role's assignment. The owner's session keeps its own permissions choice.
      function threadPolicy() {
        if (onlyReads(spec)) return { sandbox: 'read-only', approvalPolicy: 'never' };
        if (spec.owner === 'dispatch') return { sandbox: 'danger-full-access', approvalPolicy: 'untrusted' };
        const policy = ownPermissions() ? PERMISSIONS[spec.permissions] : {};
        const sandbox = spec.readOnly ? 'read-only' : policy.sandbox;
        return { ...(sandbox ? { sandbox } : {}), ...(policy.approvalPolicy ? { approvalPolicy: policy.approvalPolicy } : {}) };
      }
      // Windows without a configured sandbox answers a writable request read-only: the same request is made once more with a request-scoped
      // unelevated sandbox, which changes neither the user's configuration nor another request.
      const unelevated = (params, result) => windowsLocal() && params.sandbox === 'workspace-write' && result.sandbox?.type === 'readOnly'
        ? { ...params, config: { ...params.config, 'windows.sandbox': 'unelevated' } } : null;
      function bind(threadId) {
        const home = spec.codexHome || spec.env?.CODEX_HOME || path.join(spec.env?.HOME || spec.env?.USERPROFILE || homedir(), '.codex');
        const key = spec.kind === 'ssh' ? `ssh:${child?.remoteScope || spec.projectId}:${threadId}` : `${scopePathKey(wireHome || home)}:${threadId}`;
        if (occupied.has(key) && occupied.get(key) !== spec.runtimeSessionId) throw new Error('thread_in_use');
        occupied.set(key, spec.runtimeSessionId); lockKey = key; events.binding.providerSessionId = threadId;
      }
      // The turn a notice names: an inline review's notices name its child turn, and the turn the review began as its root. Codex
      // runs one turn at a time, so a completion that names another turn is a late one of a turn a newer one replaced: it ends nothing.
      const turnId = turn => manualCommand === 'review' && turn?.rootTurnId ? turn.rootTurnId : turn?.id;
      // Codex 0.180 stops a turn by the id it announced, a review's child too, and refuses the one review/start answered with.
      let announced = null;
      const stopId = () => announced?.of === events.binding.turnId ? announced.id : events.binding.turnId;
      function started(turn) {
        const raw = turn;
        if (turnId(turn) !== turn?.id) turn = { ...turn, id: turnId(turn) };
        if (!turn || typeof turn.id !== 'string') throw Object.assign(new Error('invalid_turn'), { uncertain: true });
        // The acknowledgement still counts as delivery if the process exited in the same read.
        if (closed || state === 'disconnected') return;
        parkCheck = null;
        live?.settled();
        if (finished.has(turn.id)) return;
        if (active && events.binding.turnId === turn.id) { live?.again(raw); return; }
        live?.begin(raw, clientMessageId, receipts.get(clientMessageId)?.echoFingerprint);
        events.binding.turnId = turn.id; active = true; currentUsage = null; executionSeen = false; events.beginTurn(manualCommand === 'compact');
        startingTurn?.resolve();
        const entry = receipts.get(clientMessageId);
        if (entry) entry.turnId = turn.id;
        events.publish('turn.started', { origin, clientMessageId }); setState('running');
        if (requests.waits()) setState('waiting');
      }
      // Where the owner chose nothing, the thread goes on with what it opened with, whatever the configuration says by then.
      let openedWith = {};
      const seat = () => ({ model: spec.model ?? openedWith.model ?? null, effort: sentEffort(spec.effort ?? openedWith.effort ?? null), fast: spec.fast ?? openedWith.fast ?? null });
      function chooseSeat(chosen) { Object.assign(spec, chosen); openedWith = {}; turnFastDowngrade = false; }
      const declaredRouting = () => ({ model: spec.model ?? null, effort: spec.effort ?? null, fast: spec.fast ?? null });
      function publishRouting(effective, defaultReason = null) {
        const confirmed = {
          model: routingWord(effective?.model), effort: routingWord(effective?.effort),
          fast: typeof effective?.fast === 'boolean' || effective?.fast === 'ultrafast' ? effective.fast : null,
        };
        const declared = declaredRouting(), reasons = routingReasons(confirmed, declared);
        lastRouting = confirmed;
        const observed = { model: null, effort: null, fast: null };
        for (const reason of reasons.length ? reasons : [defaultReason]) {
          events.publish('routing.updated', { declared, effective: confirmed, observed, reason });
        }
      }
      async function sendTurn(params) {
        const { model, effort, fast } = seat(), requested = tierOfFast(fast), generation = routingGeneration;
        const starting = startingTurn = Promise.withResolvers();
        live?.starting(receipts.get(params.clientUserMessageId)?.echoFingerprint);
        try {
          const { result, serviceTier } = await requestWithServiceTier(value => {
            if (generation !== routingGeneration) throw new Error('routing_changed');
            return rpc.request('turn/start', value);
          }, {
            ...params, model, effort, serviceTier: requested,
            // A policy here would replace the profile. Only the old read-only sandbox needs network access restored per turn.
            ...(legacyReadOnly && { sandboxPolicy: { type: 'readOnly', networkAccess: true } }),
          });
          if (generation === routingGeneration && (serviceTier !== requested || turnFastDowngrade)) {
            turnFastDowngrade = serviceTier !== requested;
            threadResponse = { ...threadResponse, serviceTier };
            publishRouting({ model: lastRouting?.model ?? null, effort: lastRouting?.effort ?? null, fast: fastFromTier(serviceTier) });
          }
          started(result.turn);
        } finally {
          starting.resolve();
          if (startingTurn === starting) { startingTurn = null; live?.settled(); }
        }
      }
      // Steered items can omit clientId. Match within the named turn, in send order for identical inputs, and keep
      // the item binding across started/completed and duplicate notices. A later send must not claim an earlier echo.
      function echoedEntry(item, turnId) {
        if (item.clientId) {
          const entry = receipts.get(item.clientId);
          if (!entry?.turnId || entry.turnId === turnId) return entry;
          return;
        }
        let match, key;
        for (const entry of receipts.values()) {
          if (!entry.id || entry.turnId !== turnId || ['rejected', 'unknown'].includes(entry.status)) continue;
          if (entry.itemId === item.id) return entry;
          if (entry.itemId || match) continue;
          key ??= echoFingerprint(item.content || []);
          if (entry.echoFingerprint === key) match = entry;
        }
        return match;
      }
      function userMessage(method, params) {
        const { item } = params;
        const entry = echoedEntry(item, params.turnId ?? events.binding.turnId);
        if (!entry?.id || ['rejected', 'unknown'].includes(entry.status)) return events.notification(method, params);
        entry.itemId = item.id;
        let content = item.content;
        if (entry.roomNote && Array.isArray(content)) {
          const note = content.findLastIndex(part => part.type === 'text' && part.text === entry.roomNote);
          if (note !== -1) { content = content.slice(); content.splice(note, 1); }
        }
        events.notification(method, { ...params, item: { ...item, content, clientId: entry.id } });
        if (method === 'item/completed') inputReceipt(entry.id, 'consumed', entry.turnId);
      }
      function settingsUpdated({ threadId, turnId, threadSettings: settings }) {
        if (threadId !== events.binding.providerSessionId || turnId && (finished.has(turnId) || turnId !== events.binding.turnId)) return;
        if (settings.sandboxPolicy || settings.approvalPolicy || Object.hasOwn(settings, 'approvalsReviewer')) {
          permissionEvidence = [settings.sandboxPolicy, settings.approvalPolicy, settings.approvalsReviewer];
          threadResponse = { ...threadResponse, ...(settings.sandboxPolicy && { sandbox: settings.sandboxPolicy }),
            ...(settings.approvalPolicy && { approvalPolicy: settings.approvalPolicy }), ...(settings.approvalsReviewer && { approvalsReviewer: settings.approvalsReviewer }) };
        }
        settingsSeen?.(settings, threadId);
        if (routing && !updatingRoute) return;
        const { model, effort, serviceTier } = settings;
        if (model === undefined && effort === undefined && serviceTier === undefined) return;
        // serviceTier: null means the server did not state a tier; never treat null as fast refused.
        const fast = fastFromTier(serviceTier);
        if (updatingRoute) {
          // A repeated default can be a real downgrade. Keep the last notice until the reply.
          updatingRoute.report = { model: routingWord(model), effort: routingWord(effort), serviceTier, fast };
          return;
        }
        turnFastDowngrade = false;
        const nextModel = model === undefined ? lastRouting?.model ?? null : routingWord(model);
        const nextEffort = effort === undefined ? lastRouting?.effort ?? null : routingWord(effort);
        const nextFast = serviceTier === undefined ? lastRouting?.fast ?? null : fast;
        threadResponse = { ...threadResponse, ...(model !== undefined && { model: nextModel }),
          ...(effort !== undefined && { reasoningEffort: nextEffort }), ...(serviceTier !== undefined && { serviceTier }) };
        publishRouting({ model: nextModel, effort: nextEffort, fast: nextFast });
      }
      function handleEphemeralNotice(method, params) {
        if (method === 'thread/started' && params.thread?.ephemeral === true && typeof params.thread.id === 'string') {
          // A successful probe is already released once read; only a timed-out read abandons a late announcement.
          if (probing) probing.add(params.thread.id);
          else if (timedOutProbes && params.thread.id !== permissionProbe?.threadId) { --timedOutProbes; releaseThread(params.thread.id); }
          return true;
        }
        return false;
      }
      function notification(method, params) {
        if (closed) {
          // What the turn took as it was stopped for the close is in the conversation.
          if (method === 'item/completed' && params.item?.type === 'userMessage' && params.threadId === events.binding.providerSessionId) userMessage(method, params);
          return;
        }
        if (method === 'codex/event/item_completed' && params.msg?.item?.kind === 'image_gen.generation') {
          method = 'item/completed'; params = { ...params, item: { ...params.msg.item, type: 'imageGeneration' } };
        }
        if (handleEphemeralNotice(method, params)) return;
        // A helper asks and changes files from its own thread.
        if (method === 'serverRequest/resolved') return requests.resolved(params.requestId);
        requests.observeFileChange(method, params);
        if (params.threadId && params.threadId !== events.binding.providerSessionId) {
          if (events.helperNotice(method, params.threadId, params.turn?.id)) requests.declineEnded();
          return;
        }
        parkState?.observe(method, params, [events.binding.providerSessionId, releasedThreadId]);
        if (method === 'thread/settings/updated' && params.threadSettings) return settingsUpdated(params);
        if (method === 'model/rerouted') {
          const model = routingWord(params.toModel);
          threadResponse = { ...threadResponse, model };
          publishRouting({ model, effort: lastRouting?.effort ?? null, fast: lastRouting?.fast ?? null },
            spec.model == null ? routingWord(params.reason) : null);
          return;
        }
        if (method.startsWith('item/')) live?.item(params);
        if (active && (method.startsWith('item/') && params.item?.type !== 'userMessage'
          || ['thread/tokenUsage/updated', 'turn/plan/updated', 'turn/diff/updated'].includes(method))) executionSeen = true;
        if (method === 'skills/changed') { ++skillsGeneration; skills = null; fallbackSkills = null; skillsRead = null; }
        if (method === 'turn/started') { announced = { of: turnId(params.turn), id: params.turn?.id }; started(params.turn); }
        else if (method === 'turn/completed') {
          const turn = params.turn, id = turnId(turn);
          if (typeof id !== 'string' || finished.has(id) || id !== events.binding.turnId) return;
          const interrupted = stoppingTurn?.id === id;
          finished.add(id); active = false; requests.cancelAll({ keepHelpers: true });
          live?.finish(id, turn);
          if (interrupted) stoppingTurn.resolve();
          events.flushUsage();
          const outcome = turnCompletion(interrupted ? { ...turn, status: 'interrupted', error: null } : turn, currentUsage,
            words && (error => words.failure(error, events.compactionFailed())));
          const scope = spec.scopeId || spec.runtimeSessionId, previous = scopes.get(scope);
          const limited = outcome.status === 'failed' && limitNotice(outcome.terminalReason);
          if (limited || previous?.notice && outcome.status === 'completed' && !outcome.error && !manualCommand) {
            const limit = limited ? restrictedLimits(previous, limited, scope, now())
              : mergeLimits(previous, { ordinaryUsageAllowed: true }, scope, now());
            events.publish('limits.updated', keepScope(scope, limit));
          }
          events.finishTurn(outcome.status, turn.items); events.publish('turn.completed', outcome);
          manualCommand = null; setState(restingState());
          heldInputs?.release();
          if (limited && outcome.terminalReason === 'usageLimitExceeded') {
            const entry = receipts.get(clientMessageId);
            const safe = !executionSeen && !currentUsage && Array.isArray(turn.items) && turn.items.length === 0 && entry?.input
              && entry.turnId === id && ['queued', 'delivered'].includes(entry.status) && !entry.retried;
            if (!entry?.retried) void resetLimit(safe ? entry : null, id, sendSeq);
          }
          releaseTurnInputs(turnEntries, resetRetry?.entry);
        } else if (method === 'account/rateLimits/updated') {
          const scope = spec.scopeId || spec.runtimeSessionId;
          events.publish('limits.updated', keepScope(scope, mergeLimits(scopes.get(scope), params, scope, now())));
          if (usageAtLimit(params)) void resetLimit(null, events.binding.turnId, sendSeq);
        } else if (method === 'account/updated') {
          ++accountGeneration;
          clearResetRetry();
          resetting = null;
          lastReset = null;
          catalog = null;
          accountRead = null;
          lastAccount = null;
          limitsRead = null;
          scopes.delete(spec.scopeId || spec.runtimeSessionId);
          events.publish('limits.updated', { scopeId: spec.scopeId || spec.runtimeSessionId, billingRoute: 'unknown', observedAtMs: now(), state: 'unavailable', limitsById: {}, resetCredits: null, ordinaryUsageAllowed: null, source: 'codex-app-server' });
        } else {
          if (manualCommand === 'compact' && params.item?.type === 'contextCompaction') params = { ...params, item: { ...params.item, trigger: 'manual' } };
          if (params.item?.type === 'userMessage' && typeof params.item.id === 'string') return userMessage(method, params);
          events.notification(method, params);
          requests.declineEnded();
        }
      }
      async function finishReset(task, result, failedTurnId, failedSeq, generation, reused) {
        if (!result || closed || generation !== accountGeneration) return;
        const initialTurnId = resetRetry?.turnId ?? failedTurnId, initialSeq = resetRetry?.turnSeq ?? failedSeq;
        if (result.confirmed || ['redeemed', 'uncertain'].includes(result.status)) {
          lastReset = { turnId: initialTurnId, turnSeq: initialSeq, result };
        }
        if (result.limits) {
          const scope = spec.scopeId || spec.runtimeSessionId;
          events.publish('limits.updated', keepScope(scope, mergeLimits(scopes.get(scope), result.limits, scope, now())));
        }
        let message = resetCreditMessage(result, translate);
        if (!message) return;
        if (result.auditFailed) message += translate('自动重置的日志未能保存。');
        // Serialize retry decision and turn/start with send() so concurrent sends never launch a second turn.
        const step = sending.catch(() => {}).then(async () => {
          let switchFailed = false;
          while (true) {
            const pending = routing || changingOptions, isRoute = !!routing;
            try { await pending; } catch { if (isRoute) switchFailed = true; }
            if (!routing && pending === changingOptions) break;
          }
          if (closed || generation !== accountGeneration) return;
          const candidate = resetRetry; resetRetry = null;
          const retryTurnId = candidate?.turnId ?? initialTurnId, retrySeq = candidate?.turnSeq ?? initialSeq;
          const target = candidate?.entry;
          lastReset = { turnId: retryTurnId, turnSeq: retrySeq, result };
          const eligible = () => !switchFailed && result.confirmed && target && !target.retried
            && ['queued', 'delivered'].includes(target.status)
            && target.input && retrySeq === sendSeq && events.binding.turnId === retryTurnId
            && candidate.stop === stops && candidate.routeGen === routingGeneration
            && !active && !startingTurn && !manualCommand && resting() && !routing && !closed;
          let retry = eligible();
          if (retry && agentsOff !== ownAgentsOff(spec)) {
            try { await modeBeforeSend(); } catch { switchFailed = true; }
            if (closed || generation !== accountGeneration) {
              if (target) delete target.input;
              if (resetting === task) resetting = null;
              return;
            }
            retry = eligible();
          }
          if (result.confirmed) message += translate(retry ? '正在继续本条消息。' : '现在可以继续发送消息。');
          if (!reused || retry) {
            const content = {
              text: reused ? translate('正在继续本条消息。') : message,
              resetCredit: { status: result.status, outcome: result.outcome || null, remaining: result.remaining ?? null, confirmed: !!result.confirmed },
            };
            events.publish('item.upsert', { kind: 'agent-message', status: 'completed', content }, { itemId: randomUUID() });
          }
          if (!retry) {
            if (target) delete target.input;
            if (resetting === task) resetting = null;
            return;
          }
          target.retried = true; clientMessageId = target.id; origin = 'user'; ++sendSeq;
          try {
            await sendTurn({ threadId: events.binding.providerSessionId, clientUserMessageId: target.id, input: target.input });
            inputReceipt(target.id, 'delivered');
          } catch (error) {
            if (!closed) {
              if (error.uncertain) inputReceipt(target.id, 'unknown');
              else inputReceipt(target.id, 'rejected', undefined, refusalReason(error));
              events.publish('error', {
                code: 'reset_continue_failed', message: translate('自动重置后未能继续本条消息，请核对会话后继续。'),
                retryable: false, willRetry: false, stage: 'turn',
              });
            }
          } finally { delete target.input; }
        });
        sending = step;
        await step;
      }
      async function resetLimit(entry, failedTurnId, failedSeq = sendSeq) {
        if (!canReset || closed || routing) return;
        const saveRetry = () => {
          if (!entry) return;
          if (resetRetry?.entry && resetRetry.entry !== entry) clearResetRetry();
          resetRetry = { entry, turnId: failedTurnId, turnSeq: failedSeq, stop: stops, routeGen: routingGeneration };
        };
        if (resetting) { saveRetry(); return; }
        const sameReset = lastReset?.turnId === failedTurnId && lastReset.turnSeq === failedSeq;
        if (sameReset && !lastReset.result.confirmed && ['redeemed', 'uncertain'].includes(lastReset.result.status)) return;
        const reused = sameReset && lastReset.result.confirmed;
        if (reused && !entry) return;
        saveRetry();
        const generation = accountGeneration, cached = reused ? lastReset.result : null;
        const task = Promise.resolve().then(() => {
          if (closed || accountGeneration !== generation) return null;
          return cached ?? resetAtLimit(spec, { atLimit: true, current: () => !closed && accountGeneration === generation });
        })
          .then(result => finishReset(task, result, failedTurnId, failedSeq, generation, reused))
          .catch(() => {})
          .finally(() => { if (resetting === task) { clearResetRetry(); resetting = null; } });
        resetting = task; await task;
      }
      // Give the router each change of identity without announcing another session start.
      function publishThread(threadId) {
        events.binding.providerSessionId = threadId;
        events.publish('context.compacting', { active: false });
      }
      function observeMessage(message, method) {
        // The server may exit in this same read. Bind the id to outgoing events before the disconnect reaches the router.
        if (creatingThread && !closed && !events.binding.providerSessionId) {
          const thread = method === 'thread/start' && !message.error ? message.result?.thread
            : message.method === 'thread/started' && message.id === undefined ? message.params?.thread : null;
          // A late notice for the released read-only thread must not claim its replacement's request.
          if (thread?.ephemeral !== true && typeof thread?.id === 'string' && thread.id && thread.id !== releasedThreadId) publishThread(thread.id);
        }
        spec.observeProtocol?.(message, method);
      }
      async function connectThread(executable, env, onStage, isReconnecting) {
        if (silentReopen && wakeStopped) throw stopped('interrupted');
        child ||= spawnProcess(executable, appServerArgs, { cwd: wireCwd, env, windowsHide: true,
          detached: process.platform !== 'win32', stdio: ['pipe', 'pipe', 'pipe'] });
        rpc = createRpc(child, { timeout: spec.rpcTimeoutMs || 8000, onMessage: observeMessage, onNotification: notification,
          onDropped: bytes => { parkState?.hold('process_state'); events.publish('item.dropped', { reason: 'too_large', bytes }); },
          onRequest: message => closed ? requests.refuse(message) : routing && !events.helper(message.params?.threadId) || finished.has(message.params?.turnId) ? rpc.reject(message.id) : requests.open(message), onDisconnect: reason => {
            if (closed || isReconnecting()) return;
            permissionProbe = null; permissionEvidence = null; timedOutProbes = 0;
            requests?.cancelAll(); releaseTurnInputs(turnEntries); setState('disconnected', reason);
          } });
        requests = createRequests(rpc, events, requestState, () => !closed && active, () => ownPermissions() ? spec.permissions : null, isSessionFolder, spec);
        // SSH resolves Codex before the handshake deadline starts.
        await child.opened;
        onStage('initialize');
        const init = await startupRequest(rpc, 'initialize', { clientInfo: { name: 'agentrix', version: '1.0.0' }, capabilities: { experimentalApi: true } },
          LOADING_DEADLINE);
        assertOpen();
        const compatibility = assertCompatible(init);
        userAgent = init.userAgent;
        rpc.notify('initialized');
        onStage('capability_probe'); await probeCapabilities(rpc);
        assertOpen();
        return compatibility;
      }

      // A child is this session's until it has gone, so a stop that failed can be asked `again`. What a server runs is not looked at,
      // and a start that got no process id left none.
      function stopCurrentChild(target, again = false) {
        if (!target) return Promise.resolve();
        if (stoppingChildren.has(target) && !(again && target === unstopped)) return stoppingChildren.get(target);
        unstopped = null;
        const forget = () => { if (child === target) child = null; };
        const task = Promise.resolve().then(() => stopChild(target, { onTreeStopFailure })).then(forget, error => {
          if (target.remote || !target.pid) forget(); else unstopped = target;
          throw error;
        }).finally(() => target.dispose?.());
        stoppingChildren.set(target, task);
        return task;
      }
      function resetProcessState() {
        requests = null; permissionProbe = null; permissionEvidence = null; timedOutProbes = 0;
        parkState?.reset(); finished.clear(); events.clearTimers(); events.forgetChildren();
      }
      const isSessionFolder = cwd => spec.kind === 'ssh' ? scopePathKey(cwd) === scopePathKey(wireCwd) : sameDirectory(cwd, wireCwd);
      function parseSkillMap(result) {
        const next = new Map();
        for (const entry of result?.data || []) {
          if (typeof entry.cwd !== 'string' || !isSessionFolder(entry.cwd)) continue;
          for (const skill of Array.isArray(entry.skills) ? entry.skills : []) {
            if (next.size >= 300) break;
            if (skill.enabled !== true || hostSkill(skill) || !/^[\w][\w:.-]{0,159}$/.test(skill.name || '') || next.has(skill.name)
              || typeof skill.path !== 'string' || !path.isAbsolute(skill.path) || skill.path.length > 4096) continue;
            next.set(skill.name, { name: skill.name, path: skill.path, description: String(skill.description || '').slice(0, 1024) });
          }
        }
        return next;
      }

      function acceptThread(result, options, { threadId, resumed, resuming, tmpdirEnv }) {
        if (typeof result?.thread?.id !== 'string' || resumed && result.thread.id !== threadId || result.cwd
          && (spec.kind === 'ssh' ? path.resolve(result.cwd) !== path.resolve(wireCwd) : !sameDirectory(result.cwd, wireCwd))) throw new Error('invalid_thread');
        if (options.permissions) assertProfile(options, result, tmpdirEnv);
        else assertSandbox(options.sandbox, result.sandbox, place());
        if ((spec.owner === 'dispatch' || onlyReads(spec)) && result.approvalPolicy !== options.approvalPolicy) {
          throw Object.assign(new Error('Codex did not apply the worker approval policy.'), { code: 'approval_policy_mismatch' });
        }
        if (silentReopen) loadParkState().assertHeldPermissions(options, result, threadResponse);
        startedWritable = options.sandbox === 'workspace-write';
        legacyReadOnly = onlyReads(spec) && options.sandbox === 'read-only';
        if (resuming && result.thread.status?.type === 'active') throw new Error('thread_in_use');
        assertOpen();
        parkState?.opened(result.thread);
        bind(result.thread.id); threadResponse = result; turnFastDowngrade = false;
        permissionEvidence = [result.sandbox, result.approvalPolicy, result.approvalsReviewer];
        const fallback = options.serviceTier !== tierOfFast(seat().fast) ? fastFromTier(options.serviceTier) : null;
        const fast = fastFromTier(result.serviceTier) ?? fallback;
        const effective = { model: routingWord(result.model), effort: routingWord(result.reasoningEffort), fast };
        openedWith = { model: openedWith.model ?? effective.model, effort: openedWith.effort ?? effective.effort, fast: openedWith.fast ?? fast };
        if (!silentReopen || !sameRouting(lastRouting, effective) || routingReasons(effective, declaredRouting()).length > 0) {
          publishRouting(effective);
        }
      }

      async function explainFailure(error, hosts, silent = false) {
        const stderr = await processDiagnostics(error, rpc, () => silent ? stopCurrentChild(child) : shutdown(error));
        const { stage, method, exitCode, signal } = error;
        const ended = exitCode != null || signal != null;
        const code = error.code === 'write_failed' && ended ? 'process_exited' : error.code;
        if (code === 'process_exited') error.cause ??= code;
        const category = stage === 'capability_probe' ? error.category : null;
        // The diagnostic log gets only classifications, even when the owner can see a redacted error line.
        const summary = { stage, method: method !== stage && method, category, code };
        error.diagnosticDetail = startupDetail(summary, { exitCode, signal });
        const line = lastError(stderr, hosts);
        if (ended) error.ended = { exitCode, signal, lastError: line };
        else if (line) error.lastError = line;
        error.detail = line ? startupDetail(summary, { exitCode, signal, stderr: line }) : error.diagnosticDetail;
      }

      // A thread's config on start and resume: the owner's host setup kept out (agent-projection), Agentrix's role server in, of
      // whose tools only the registered worker tools are approved without a separate request.
      async function threadConfig(context) {
        const own = !spec.roleServer ? {} : spec.owner === 'dispatch' ? { agentrix_role: dispatchRoleServer(spec.roleServer) }
          // Without approvals Codex refuses every tool that would need one, so the lead's own are approved: main decides their rights.
          : { agentrix: onlyReads(spec) ? { ...spec.roleServer, default_tools_approval_mode: 'approve' } : spec.roleServer };
        agentsOff = ownAgentsOff(spec);
        const instructions = spec.owner === 'dispatch' ? [context, ROLE_INSTRUCTIONS, windowsLocal() && WINDOWS_FILES].filter(Boolean).join('\n\n') : context || '';
        let configRead = null;
        const setupRpc = {
          get closed() { return rpc.closed; },
          request: async (method, params) => {
            const value = await rpc.request(method, params);
            if (method === 'config/read') configRead = value;
            if (method === 'skills/list' && !skills) fallbackSkills = parseSkillMap(value);
            return value;
          },
        };
        const projected = codexThreadConfig(await readHostSetup(setupRpc, wireCwd), own, instructions, agentsOff);
        parkState?.configured(configRead, projected.mcp_servers);
        assertOpen();
        const guarded = processGuard && spec.kind !== 'ssh' && await guardConfig(projected);
        assertOpen();
        return { ...projected, ...guarded, ...(spec.owner === 'gui' && (spec.position === 'manager' ? NO_QUESTIONS : OWNER_QUESTIONS)), ...(seat().effort && { model_reasoning_effort: seat().effort }) };
      }

      // Every thread on this computer, an owner's (lead or not) and a role's (a read-only one asks no approval), refuses stops by
      // program name through Codex's own hook (process-guard.cjs); the thread keeps its own sandbox and approvals. A Codex without
      // hooks starts the thread without it; so does one whose probe fails or times out, and onGuardUnavailable records why. Either
      // way the role card's rule, and a writable role's command approval, still stand. A probe thread announced after its start
      // timed out is let go when it is announced, as a permission probe's is.
      async function guardConfig(config) {
        const announced = new Set(); probing = announced;
        try {
          const hook = guardHookCommand(processGuard, platform);
          const guardRpc = { request: (method, params, deadline) => startupRequest(rpc, method, params, deadline) };
          return await guardThreadConfig(guardRpc, { cwd: wireCwd, hook, config, trust: guardTrust(guardCache, { child, userAgent, hook, home: wireHome }),
            release: threadId => { announced.delete(threadId); releaseThread(threadId); } });
        } catch (error) {
          if (rpc.closed) throw error;
          if (error.probeThread && error.code === 'rpc_timeout' && error.uncertain === true && !announced.size) ++timedOutProbes;
          for (const threadId of announced) releaseThread(threadId);
          onGuardUnavailable(String(startupCode(error)));
          return null;
        } finally { probing = null; }
      }

      async function requestThread(params, config, resumeId) {
        let options;
        const send = value => {
          options = value;
          creatingThread = !resumeId;
          return startupRequest(rpc, resumeId ? 'thread/resume' : 'thread/start', {
            ...value, ...(resumeId && { threadId: resumeId, excludeTurns: true }), config: { ...config, ...value.config },
          }, resumeId ? LOADING_DEADLINE : OPEN_DEADLINE).finally(() => { creatingThread = false; });
        };
        const legacy = /(?:^|\s)(?:agentrix|codex(?:_cli_rs|-cli)?)\/0\.(?:166|167)\./.test(userAgent);
        const temp = onlyReads(spec) && spec.kind !== 'ssh' && !legacy && dispatchTempRoot(params.cwd);
        let response;
        try { response = await requestWithServiceTier(temp ? value => send(temporaryProfile(value, temp)) : send, params); }
        catch (error) {
          if (!temp || error.code !== -32600 || error.missingThread || error.uncertain) throw error;
          assertOpen();
          response = await requestWithServiceTier(send, params);
        }
        return { options, result: response.result };
      }

      async function connectRemote() {
        if (!launchRemote) throw new Error('remote_transport_required');
        const remote = await launchRemote(spec, { signal: connectionAbort.signal });
        bindRemote = remote.bindHost;
        spec.cwd = remote.cwd; spec.env = {}; spec.context = remote.context || ''; spec.roleServer = remote.roleServer;
        child = remote.child;
        if (closed) { try { await stopProcess(child); } finally { child.dispose?.(); child = null; } assertOpen(); }
        return remote.hosts;
      }

      async function handleOpenFailure(failure, stage, hosts, silent) {
        const error = startupFailure(failure, stage), openedChild = child;
        // The reason is only added: working it out must never replace the error or skip cleanup below.
        try { if (!silent || !wakeStopped) await explainFailure(error, hosts, silent); } catch { }
        if (error.code === -32601 || error.code === -32602) error.code = 'unsupported_codex_capabilities';
        // Dispatch reports the specific probe's RPC classification. The router needs the reason to stop retrying.
        if (spec.owner !== 'dispatch') error.category = refusalCategory(failure) || error.category;
        if (silent) return failWake(error, openedChild);
        try { await shutdown(error); } catch {}
        throw error;
      }
      // The session stays parked as it was, for the next order to wake. Only a process that would not stop ends it: it may still hold the thread.
      async function failWake(error, openedChild) {
        let gone = error.code !== 'process_stop_timeout';
        reconnecting = true;
        rpc?.close();
        try { await stopCurrentChild(openedChild); } catch { gone = false; }
        reconnecting = false; rpc = null; resetProcessState();
        // No order was written, so none can have run.
        error.uncertain = false;
        if (closed) throw error;
        if (gone && wakeStopped) throw stopped('interrupted');
        const code = typeof error.code === 'string' ? error.code : 'codex_start_failed';
        events.publish('error', { code, message: translate(startupMessage(error, spec)),
          retryable: !error.missingThread && error.code !== 'sandbox_mismatch', willRetry: false, stage: 'startup' });
        if (!gone) { parked = false; setState('disconnected', 'process_stop_timeout'); }
        throw error;
      }

      async function open(resuming, override) {
        if (rpc || closed) throw new Error('session_already_started');
        const silent = silentReopen;
        Object.assign(spec, override || {});
        if (!silent) setState('starting');
        origin = resuming ? 'resume' : 'user';
        if (ownPermissions()) spec.permissions = permissionMode(spec.permissions);
        let stage = 'resolve_executable', hosts;
        try {
          if (spec.kind === 'ssh') { stage = 'ssh_connect'; hosts = await connectRemote(); }
          if (!path.isAbsolute(spec.cwd || '')) throw new Error('invalid_cwd');
          wireCwd = spec.kind === 'ssh' ? spec.cwd : expandShortPath(spec.cwd);
          const source = spec.env || process.env, env = workerEnvironment(source);
          if (spec.owner === 'gui' && typeof source.AGENTRIX_BOOTSTRAP === 'string') env.AGENTRIX_BOOTSTRAP = source.AGENTRIX_BOOTSTRAP;
          const executable = child ? 'codex' : await resolveExecutable(env);
          assertOpen();
          if (!executable) throw new Error('codex_cli_required');
          stage = 'spawn';
          const connect = () => connectThread(executable, env, value => { stage = value; }, () => reconnecting || silentReopen);
          let compatibility = await connect();
          assertOpen();
          stage = resuming ? 'thread_resume' : 'thread_start';
          const threadId = spec.providerSessionId || spec.threadId || spec.sessionId;
          if (resuming && !threadId) throw new Error('missing_thread');
          if (spec.kind !== 'ssh') wireHome = physicalDirectory(spec.codexHome || spec.env?.CODEX_HOME || path.join(spec.env?.HOME || spec.env?.USERPROFILE || homedir(), '.codex'));
          assertOpen();
          if (resuming) bind(threadId);
          if (ownPermissions() && spec.keptPermissions) await applyKeptPermissions();
          const params = { cwd: wireCwd, model: seat().model, serviceTier: tierOfFast(seat().fast), ...threadPolicy(), approvalsReviewer: 'user' };
          stage = 'host_setup';
          const config = await threadConfig(replaceContextCwd(spec.context, spec.cwd, wireCwd));
          stage = resuming ? 'thread_resume' : 'thread_start';
          let options, result, resumed = resuming;
          try { ({ options, result } = await requestThread(params, config, resuming && threadId)); }
          catch (error) {
            // A woken session stays the same conversation or says why it cannot.
            if (!resuming || silent || !spec.allowFreshResume || !error.missingThread) throw error;
            occupied.delete(lockKey); lockKey = null; events.binding.providerSessionId = null; resumed = false;
            stage = 'thread_start';
            ({ options, result } = await requestThread(params, config, null));
          }
          assertOpen();
          const retry = unelevated(options, result);
          if (retry) {
            if (!resumed) {
              releasedThreadId = result.thread?.id; publishThread(null); releaseThread(releasedThreadId);
            } else {
              reconnecting = true; rpc.close(); await stopCurrentChild(child); reconnecting = false;
              assertOpen(); compatibility = await connect(); stage = 'thread_resume';
            }
            ({ options, result } = await requestThread(retry, config, resumed && threadId));
            assertOpen();
          }
          acceptThread(result, options, { threadId, resumed, resuming, tmpdirEnv: env.TMPDIR });
          if (resumed && !silent && ownPermissions() && spec.permissions === 'config' && result.sandbox?.type !== 'readOnly') await resumeConfigured();
          threadKnown();
          if (resumed && spec.owner !== 'dispatch' && !reopening) { stage = 'history'; await getHistoryPages().replayHistory(); }
          assertOpen();
          if (rpc.closed) throw Object.assign(new Error('disconnected'), { code: 'disconnected' });
          const rules = spec.owner === 'gui' && spec.kind !== 'ssh' && !reopening && hostRules(wireHome);
          if (rules) events.publish('session.notice', { code: 'host_rules', path: rules });
          // From here a lost process is a disconnect again, before anyone waiting for the wake goes on.
          if (silent) parked = silentReopen = false;
          else setState('idle');
          if (!reopening) void readLimits().catch(() => {});
          return { providerSessionId: result.thread.id, runtimeSessionId: spec.runtimeSessionId, reason: compatibility.reason };
        } catch (failure) {
          return handleOpenFailure(failure, stage, hosts, silent);
        }
      }
      function inputReceipt(id, status, turnId = events.binding.turnId, reason) {
        const entry = receipts.get(id);
        if (entry?.status === 'consumed') return;
        // A completed item can confirm the resend before the RPC replies, even if that reply is lost.
        if (entry?.ownerInput && entry.status === 'queued' && ['delivered', 'consumed'].includes(status)) replaceUnsent(entry.fingerprint);
        if (entry) entry.status = status;
        events.publish('input.receipt', { clientMessageId: id, status, ...(reason && { reason }) }, { turnId });
      }
      // A resend has a new ID. Retire one matching owner draft only after Codex accepts the new input.
      function replaceUnsent(fingerprint) {
        for (const [id, entry] of receipts) {
          if (!entry.unsent || entry.fingerprint !== fingerprint) continue;
          delete entry.unsent;
          events.publish('item.upsert', { kind: 'user-message', status: 'interrupted',
            content: { clientMessageId: id, text: '', images: [], unsent: false, discarded: true } }, { itemId: id });
          return;
        }
      }
      function refusalReason(error) {
        if (words) return words.refusal(error);
        // The helper of a role sends such a message again once the role is resumed, and knows it by this code.
        if (error.code === -32602) return 'worker_ended';
        const line = lastError(error.serverMessage || '');
        return line ? `Codex 没有接受这条消息：${line}` : 'Codex 没能处理这条消息。请重新发送。';
      }
      function failedInput(input, error) {
        const { clientMessageId: id } = input, entry = receipts.get(id);
        turnEntries.delete(entry);
        delete entry.input;
        const status = error.uncertain ? 'unknown' : 'rejected', reason = error.uncertain ? undefined : refusalReason(error);
        // The queued receipt already reached the router, so its fallback for a refusal without a receipt cannot retain this draft.
        if (status === 'rejected' && entry.ownerInput && entry.status !== 'consumed') {
          entry.unsent = true;
          const content = { ...userContent(input.text, id, input.images), unsent: true };
          events.publish('item.upsert', { kind: 'user-message', status: 'interrupted', content }, { itemId: id });
        }
        inputReceipt(id, status, undefined, reason);
        if (error.uncertain) setState('disconnected', 'input_delivery_unknown');
        return { clientMessageId: id, status, ...(reason && { reason }) };
      }
      const turnSettings = () => [routingGeneration, spec.permissions, ownAgentsOff(spec)].join();
      async function fallbackFromSteer(error, entry, clientId, userInput, base, settings, stop) {
        // Codex 0.180 says so when the turn has ended.
        if (error.serverMessage === 'no active turn to steer') error.code = -32602;
        // A steer refused around a plain stop or a change of settings is never started again as a turn of its own.
        const keep = () => { if (error.uncertain || error.code !== -32602 || settings !== turnSettings() || stop !== stops) throw error; };
        const { threadId } = base;
        let previous;
        // Only the refusal plus an idle thread after the same turn lets the input start. A read without that proof is repeated.
        for (let tries = 3; !previous;) {
          keep();
          let thread, turn;
          try {
            ({ thread } = await rpc.request('thread/read', { threadId, includeTurns: false }));
            [turn] = (await rpc.request('thread/turns/list', { threadId, limit: 1, sortDirection: 'desc', itemsView: 'notLoaded' })).data;
          } catch {}
          keep();
          await changingOptions;
          keep();
          if (thread?.id === threadId && thread.status?.type === 'idle' && turn?.id === entry.turnId
            && ['completed', 'failed', 'interrupted'].includes(turn.status)) previous = turn;
          else if (!--tries) throw error;
          else await new Promise(resolve => timers.setTimeout(resolve, 100));
        }
        notification('turn/completed', { turn: previous });
        if (active || startingTurn) throw error;
        delete entry.turnId;
        clearResetRetry();
        ++sendSeq;
        turnEntries.add(entry);
        if (canReset) entry.input = userInput;
        clientMessageId = clientId; origin = 'user';
        await sendTurn(base);
      }
      // A model change can come between Codex's refusal of a service tier and the next try: the message waits for it and goes with the new seat.
      async function sendNewTurn(base, order) {
        for (;;) {
          try { return await sendTurn(base); } catch (error) { if (error.message !== 'routing_changed') throw error; }
          while (routing) await routing;
          if (order.stops !== stops) throw stopped('stopped');
        }
      }
      function holdInput(input, context) {
        const { clientId } = context, entry = receipts.get(clientId);
        turnEntries.delete(entry);
        delete entry.turnId; delete entry.input;
        heldInputs.add(input, context);
        return { clientMessageId: clientId, status: 'queued' };
      }
      async function deliverMessage(input, context) {
        const { clientId, fingerprint, order, owned, released } = context;
        if (!released) inputReceipt(clientId, 'queued');
        const userInput = [...(input.text.trim() ? [{ type: 'text', text: input.text, text_elements: [] }] : []),
          ...(input.images || []).map(value => value.startsWith('data:') ? { type: 'image', url: value } : { type: 'localImage', path: value })];
        if (input.roomNote) userInput.push({ type: 'text', text: input.roomNote, text_elements: [] });
        try {
          await awake(order);
          await modeBeforeSend();
          while (routing) await routing;
          if (!rpc || closed || !['idle', 'running', 'waiting'].includes(state)) throw Object.assign(new Error('session_unavailable'), { uncertain: false });
          const command = owned && /^\/([\w][\w:.-]{0,159})(?:\s|$)/.exec(input.text.trim());
          if (command) {
            await commands();
            const skill = skills?.get(command[1]);
            if (skill) userInput.push({ type: 'skill', name: command[1], path: skill.path });
          }
          const moved = context.released && await heldInputs.otherAccount(context);
          while (routing) await routing;
          // A plain stop made since this send covers it: nothing is written, and the owner gets the input back unsent.
          if (order.stops !== stops) throw stopped('stopped');
          if (heldInputs?.holds(context)) return holdInput(input, context);
          heldInputs?.assertTerms(context, moved);
          const steering = active, settings = turnSettings();
          const entry = receipts.get(clientId); entry.id = clientId; turnEntries.add(entry);
          if (steering) entry.turnId = events.binding.turnId;
          entry.echoFingerprint = input.roomNote || !input.text.trim() ? echoFingerprint(userInput) : fingerprint;
          live?.sent(clientId, entry.echoFingerprint, steering);
          if (canReset) entry.input = userInput;
          const base = { threadId: events.binding.providerSessionId, clientUserMessageId: clientId, input: userInput };
          let result, newTurn = !steering;
          try {
            if (steering) result = await rpc.request('turn/steer', { ...base, expectedTurnId: entry.turnId });
            else { clearResetRetry(); ++sendSeq; clientMessageId = clientId; origin = 'user'; await sendNewTurn(base, order); }
          } catch (error) {
            if (!steering) throw error;
            if (heldInputs && error.notSteerable && order.stops === stops) return holdInput(input, context);
            await fallbackFromSteer(error, entry, clientId, userInput, base, settings, order.stops);
            newTurn = true;
          }
          if (!newTurn && result?.turnId !== entry.turnId) throw Object.assign(new Error('invalid_steer_response'), { uncertain: true });
          // An accepted notice releases its hold immediately. Owner and worker consumption follows the echoed item.
          const status = !newTurn && input.internal === true ? 'consumed' : 'delivered';
          inputReceipt(clientId, status);
          return { clientMessageId: clientId, status };
        } catch (error) { return failedInput(input, error); }
      }
      function send(input) {
        const imageValid = value => inlineImage(value) || spec.owner === 'dispatch' && typeof value === 'string' && path.isAbsolute(value);
        if (!input || typeof input.clientMessageId !== 'string' || !/^[\w:.-]{1,160}$/.test(input.clientMessageId)
          || typeof input.text !== 'string' || !input.text.trim() && !input.images?.length || input.text.length > 1024 * 1024
          || input.images && (!Array.isArray(input.images) || input.images.length > 8 || input.images.some(x => !imageValid(x)))) return Promise.reject(new Error('invalid_input'));
        // Only the owner's own session reads a leading "/" or "!" as a command. A dispatched worker's text is never one: it goes to the model as written.
        const owned = spec.owner !== 'dispatch', name = owned ? commandName(input.text) : null;
        const refused = owned && loadRefusedCommands().refusedCommand('codex', input.text);
        if (refused) return Promise.reject(refused);
        // The prompt travels as a note beside the typed command, which stays the message the owner sees.
        if (name === 'init') input = { ...input, roomNote: [translate(INIT_PROMPT), input.roomNote].filter(Boolean).join('\n\n') };
        if (['status', 'usage'].includes(name)) return observe(input, name);
        const fingerprint = inputFingerprint(input.text, input.images), prior = receipts.get(input.clientMessageId), order = arrival();
        if (prior) return prior.fingerprint === fingerprint ? prior.promise : Promise.reject(new Error('message_id_conflict'));
        if (receipts.size >= 2000) {
          const oldest = [...receipts].find(([, entry]) => entry.settled && !entry.input && entry.status !== 'queued' && !turnEntries.has(entry));
          if (!oldest) return Promise.reject(new Error('input_limit'));
          receipts.delete(oldest[0]);
        }
        const queuedWhileParked = parked || !!parking || !!waking;
        ++pendingSends;
        const promise = sending.catch(() => {}).then(async () => {
          if (parking) await parking.catch(() => {});
          await (routing || changingOptions);
          if (closed) throw new Error('session_unavailable');
          const clientId = input.clientMessageId;
          if (unsupported.has(name)) throw new Error(translate('原生模式暂不支持这个命令'));
          if (['permissions', 'new', 'clear'].includes(name)) throw new Error(translate('请使用原生输入框的命令菜单。'));
          if (['compact', 'review'].includes(name) || owned && input.text.trim().startsWith('!')) {
            if (input.images?.length) throw new Error(translate('命令不能附带图片。'));
            await awake(order);
            await modeBeforeSend();
            while (routing) await routing;
            if (!rpc || closed || !['idle', 'running', 'waiting'].includes(state)) throw new Error('session_unavailable');
            if (order.stops !== stops) throw stopped('stopped');
            return localCommand(clientId, input.text.trim(), name);
          }
          if (!parked && !waking && !queuedWhileParked) {
            await modeBeforeSend();
            while (routing) await routing;
            if (!rpc || closed || !['idle', 'running', 'waiting'].includes(state)) throw new Error('session_unavailable');
          }
          return deliverMessage(input, { clientId, fingerprint, order, owned });
        }).finally(() => { --pendingSends; });
        const entry = { fingerprint, promise, settled: false, roomNote: input.roomNote, ownerInput: owned && !input.internal };
        receipts.set(input.clientMessageId, entry);
        // A refused local control never reached the provider. It may be corrected
        // and retried by the caller; accepted/uncertain requests stay deduplicated.
        void promise.then(() => { entry.settled = true; }, () => {
          entry.settled = true;
          if (!entry.status) receipts.delete(input.clientMessageId);
        });
        sending = promise; return promise;
      }
      const optionsSnapshot = () => ({ model: lastRouting?.model ?? spec.model ?? null,
        effort: lastRouting?.effort ?? spec.effort ?? null, fast: lastRouting?.fast ?? spec.fast ?? false });
      async function models() {
        assertOpen();
        if (parked || parking) {
          if (catalog) return catalog.map(modelOption);
          catalog = await readOnly(spec, {}, 'models', listModelRows);
          assertOpen();
          return catalog.map(modelOption);
        }
        if (!rpc) throw new Error('session_unavailable');
        catalog = await listModelRows(rpc, assertOpen);
        return catalog.map(modelOption);
      }
      // The owner's session also reports the permissions it runs with now; the router keeps them for its next conversation.
      const permissionsField = () => ownPermissions() ? { permissions: spec.permissions } : {};
      async function stopForRouting() {
        if (!active && startingTurn) await startingTurn.promise;
        if (!active) { requests?.cancelAll({ resume: true, halt: false }); return; }
        if (stoppingTurn) return stoppingTurn.task;
        const stop = stoppingTurn = { id: events.binding.turnId, ...Promise.withResolvers() };
        const timer = timers.setTimeout(() => stop.reject(new Error('interrupt_timeout')), spec.rpcTimeoutMs || 8000);
        // An interrupt reply only acknowledges the request. The next input must wait for this turn's completion.
        stop.task = Promise.all([stopTurn({ halt: false }), stop.promise]).finally(() => {
          timers.clearTimeout(timer);
          stoppingTurn = null;
        });
        return stop.task;
      }
      async function updateRoute({ model, effort, fast }, generation) {
        assertOpen();
        if (generation !== routingGeneration) return optionsSnapshot();
        const threadId = events.binding.providerSessionId;
        if (!rpc || !threadId || state === 'disconnected' || active) throw new Error('session_unavailable');
        const depth = sentEffort(effort);
        const params = { threadId, ...(model != null && { model }), ...(depth != null && { effort: depth }),
          ...(fast !== undefined && { serviceTier: tierOfFast(fast) }) };
        const target = { model, effort, fast };
        let serviceTier = params.serviceTier, unsupportedUpdate = false;
        try {
          if (Object.keys(params).length > 1) {
            const update = value => {
              // An in-process peer can answer inside write(). A queued write must ignore notices until it actually goes out.
              let written = false;
              updatingRoute = target; target.report = null;
              const pending = rpc.request('thread/settings/update', value, undefined, {
                onWritten() { written = true; updatingRoute = target; },
              });
              if (!written) updatingRoute = null;
              return pending;
            };
            ({ serviceTier } = await requestWithServiceTier(update, params));
          }
        } catch (error) {
          // Older servers accept the seat only on turn/start.
          if (error.uncertain || ![-32601, -32602].includes(error.code)) throw error;
          unsupportedUpdate = true;
        } finally { updatingRoute = null; }
        assertOpen();
        if (generation !== routingGeneration) return optionsSnapshot();
        chooseSeat({ model, effort, fast });
        if (unsupportedUpdate) {
          threadResponse = { ...threadResponse, model: null, reasoningEffort: null, serviceTier: undefined };
          publishRouting({ model: null, effort: null, fast: null });
          return optionsSnapshot();
        }
        const applied = target.report ?? { model: routingWord(model), effort: routingWord(depth), serviceTier, fast: fastFromTier(serviceTier) };
        if (serviceTier !== params.serviceTier && applied.fast == null) Object.assign(applied, { serviceTier, fast: fastFromTier(serviceTier) });
        threadResponse = { ...threadResponse, model: applied.model, reasoningEffort: applied.effort, serviceTier: applied.serviceTier };
        publishRouting({ model: applied.model, effort: applied.effort, fast: applied.fast });
        return optionsSnapshot();
      }
      // Without a process the seat is kept for the next one.
      function keepSeat(chosen) {
        const same = chosen.model === spec.model && chosen.effort === spec.effort && chosen.fast === spec.fast;
        if (!same) chooseSeat(chosen);
        if (parked && !same) {
          threadResponse = { ...threadResponse, model: null, reasoningEffort: null, serviceTier: undefined };
          publishRouting({ model: null, effort: null, fast: null });
        }
        return optionsSnapshot();
      }
      async function applyRouting({ model, effort, fast }) {
        assertOpen();
        if (parking) await parking.catch(() => {});
        assertOpen();
        // A resume under way was asked with the seat before this one: the new one is set on its thread once it is open.
        if (parked && !waking || state === 'stopped' && !rpc) {
          if (parked) ++routingGeneration;
          return keepSeat({ model, effort, fast });
        }
        if (!routing && lastRouting && model === spec.model && effort === spec.effort && fast === spec.fast
          && model === lastRouting.model && (effort === 'default' || effort === lastRouting.effort) && fast === lastRouting.fast) return optionsSnapshot();
        const generation = ++routingGeneration;
        clearResetRetry();
        const task = Promise.all([changingOptions, threadReady, stopForRouting()])
          .then(async () => {
            while (waking) await waking.catch(() => {});
            return parked && generation === routingGeneration ? keepSeat({ model, effort, fast }) : updateRoute({ model, effort, fast }, generation);
          })
          .finally(() => { if (routing === task) routing = null; });
        routing = task;
        changingOptions = task.then(() => {}, () => {});
        return task;
      }
      async function transitions() { while (parking || waking) await (parking || waking).catch(() => {}); }
      async function runOptions(patch) {
        if (!Object.keys(patch).length) { await changingOptions; assertOpen(); return { ...optionsSnapshot(), ...permissionsField() }; }
        if (routingPatch(patch)) throw routingOwned();
        if (!Object.hasOwn(patch, 'permissions') || Object.keys(patch).length > 1) throw new Error(translate('无效的运行选项。'));
        ++pendingOptions;
        const previous = changingOptions, order = arrival();
        const task = previous.catch(() => {}).then(async () => {
          await threadReady; await transitions(); assertOpen();
          await changePermissions(patch.permissions, order);
          return { ...optionsSnapshot(), ...permissionsField() };
        }).finally(() => { --pendingOptions; });
        changingOptions = task.then(() => {}, () => {}); return task;
      }
      // /permissions changes what this session's thread may do from its next turn (a turn already running keeps what it started with), never the
      // Settings default. The target is read from an ephemeral thread for the same home and request and that probe thread is unsubscribed once
      // read so no idle probe thread stays open; the extracted target is retained per home and request until another request, disconnect or park.
      async function permissionsTarget(request) {
        const key = JSON.stringify([wireHome || child?.remoteScope, request]);
        if (permissionProbe?.key === key) return permissionProbe.target;
        const announced = new Set(); probing = announced;
        let threadId = null;
        try {
          let target = await rpc.request('thread/start', request);
          const retry = unelevated(request, target);
          if (retry) { announced.delete(target.thread?.id); await releaseThread(target.thread?.id); target = await rpc.request('thread/start', retry); }
          assertOpen();
          if (typeof target?.thread?.id !== 'string') throw Object.assign(new Error('invalid_thread'), { code: 'invalid_thread' });
          threadId = target.thread.id;
          announced.delete(threadId);
          await releaseThread(threadId);
          permissionProbe = { key, threadId, target: { sandbox: target.sandbox, approvalPolicy: target.approvalPolicy,
            activePermissionProfile: target.activePermissionProfile } };
          return permissionProbe.target;
        } catch (error) {
          if (error.code === 'rpc_timeout' && error.uncertain === true && !announced.size) ++timedOutProbes;
          throw error;
        } finally {
          probing = null;
          for (const id of announced) {
            if (threadId && timedOutProbes) --timedOutProbes;
            releaseThread(id);
          }
        }
      }
      const permissionsRequest = mode => ({ cwd: wireCwd, ephemeral: true, approvalsReviewer: 'user', ...PERMISSIONS[mode] });
      function permissionsError(error, sent) {
        const failure = loadFailureWords().permissionsFailure(error, sent);
        if (failure !== error) failure.message = translate(failure.message);
        return failure;
      }
      async function changePermissions(mode, order) {
        if (!ownPermissions()) throw new Error(translate('这个会话不能更改权限。'));
        if (!Object.hasOwn(PERMISSIONS, mode)) throw new Error(translate('无效的权限选项。'));
        const request = permissionsRequest(mode);
        if (request.sandbox === 'workspace-write' && windowsLocal() && !startedWritable) assertSandbox(request.sandbox, null, place(), 'change');
        // A resume names the policy of the other two. For 'config' it names none and Codex brings back what the thread last ran with: set it live,
        // as a choice whose resume would lose "ask" is.
        if (parked && mode !== 'config' && !resumeLosesAsk(mode)) { spec.permissions = mode; threadResponse = { ...threadResponse, sandbox: undefined, approvalPolicy: undefined }; return; }
        let target, sent = false, updating = false, waiting, timer;
        try {
          await awake(order);
          target = await permissionsTarget(request);
          assertOpen();
          try { assertSandbox(request.sandbox, target.sandbox, place(), 'change'); }
          catch (error) { permissionProbe = null; throw error; }
          const applied = () => JSON.stringify(permissionEvidence)
            === JSON.stringify([target.sandbox, target.approvalPolicy, 'user']);
          if (!applied()) {
            // Confirm from this notice alone: a retained reviewer from an older snapshot is no proof.
            const confirmed = new Promise(resolve => {
              let settled = false;
              waiting = value => { if (settled) return; settled = true; timers.clearTimeout(timer); settingsSeen = null; resolve(value); };
              settingsSeen = (settings, threadId) => {
                if (closed) waiting(false);
                else if (sent && threadId === events.binding.providerSessionId
                  && JSON.stringify([settings?.sandboxPolicy, settings?.approvalPolicy, settings?.approvalsReviewer])
                    === JSON.stringify([target.sandbox, target.approvalPolicy, 'user'])) waiting(true);
              };
            });
            updating = true;
            await rpc.request('thread/settings/update', { threadId: events.binding.providerSessionId, approvalPolicy: target.approvalPolicy, approvalsReviewer: 'user',
              ...(target.activePermissionProfile?.id ? { permissions: target.activePermissionProfile.id } : { sandboxPolicy: target.sandbox }) }, undefined,
            { timeoutFromWrite: true, onWritten() { sent = true; timer = timers.setTimeout(() => waiting(false), spec.rpcTimeoutMs || 8000); } });
            if (!await confirmed) throw Object.assign(new Error('rpc_timeout'), { code: 'rpc_timeout' });
            assertOpen();
          }
          spec.permissions = mode;
        } catch (error) {
          waiting?.(false);
          throw permissionsError(error, sent || updating && error.uncertain === true);
        }
      }
      // A resume under 'config' names no policy, and Codex brings back what the thread last ran with, which can be full access. A read-only
      // thread, which nothing widens, is left as it is. A Codex that refuses the change stops the resume with its reason: the conversation never runs with more than it shows.
      async function resumeConfigured() {
        try { await changePermissions('config', arrival()); }
        catch (error) { throw openingRefusal(error); }
      }
      function openingRefusal(error) {
        if (Number.isInteger(error.cause?.code)) error.code = 'sandbox_mismatch';
        return error.code === 'permissions_failed' ? error.cause : error;
      }
      // Settings leave the permissions to Codex's configuration and the owner chose others for this thread: it opens with the stricter of the two,
      // and without a reading of the configuration not at all. Once open, the session keeps what it has over a sleep.
      async function applyKeptPermissions() {
        let target;
        try {
          target = await permissionsTarget(permissionsRequest('config'));
          if (!Object.values(SANDBOX_TYPES).includes(target.sandbox?.type) || !target.approvalPolicy) throw Object.assign(new Error('invalid_response'), { code: 'invalid_response' });
        } catch (error) { throw openingRefusal(permissionsError(error, false)); }
        spec.permissions = allowsLessThanAsk(target) ? 'config' : spec.keptPermissions;
        spec.keptPermissions = null;
        spec.openedPermissions?.(spec.permissions);
      }
      // /status and /usage are read-only observations for the owner's popup: no conversation item, no input receipt, no turn and no place in the send
      // queue, so a message sent right after never waits for these reads. The answer travels in the return value only: neither the snapshot nor a
      // replay can show it again, and repeated queries never fill the input limit.
      async function observe(input, name) {
        const order = arrival();
        ++pendingOptions;
        try {
          if (parking) await parking.catch(() => {});
          await changingOptions;
          await awake(order);
          if (!rpc || closed || !['idle', 'running', 'waiting'].includes(state)) throw new Error('session_unavailable');
          if (input.images?.length) throw new Error(translate('命令不能附带图片。'));
          if (input.text.trim().slice(name.length + 1).trim()) throw new Error(translate('这个命令不接受参数。'));
          const values = await Promise.allSettled([readAccount(true), readLimits()]); assertOpen();
          const [account, limits] = values.map(value => value.status === 'fulfilled' ? value.value : null);
          const errors = values.flatMap((value, index) => value.status === 'rejected' ? [[['account/read', 'account/rateLimits/read'][index], value.reason]] : []);
          const options = { model: lastRouting?.model ?? spec.model ?? null, effort: lastRouting?.effort ?? spec.effort ?? null,
            fast: lastRouting?.fast ?? (threadResponse?.serviceTier === undefined ? spec.fast ?? null : null), ...permissionsField() };
          const local = { command: name, ...statusPanel({ options, thread: threadResponse || {}, cwd: wireCwd, usage: currentUsage, account, limits, errors }, translate) };
          return { clientMessageId: input.clientMessageId, status: 'consumed', local };
        } finally { --pendingOptions; }
      }
      async function localCommand(id, text, name) {
        const argument = name ? text.slice(name.length + 1).trim() : text.slice(1).trim();
        if (!resting() || heldInputs?.size()) throw new Error(translate('请等待当前任务结束后再运行命令。'));
        if (name === 'compact' && argument) throw new Error(translate('这个命令不接受参数。'));
        if (!name && !argument) throw new Error(translate('请输入要运行的命令。'));
        const entry = receipts.get(id); turnEntries.add(entry);
        clearResetRetry(); ++sendSeq;
        clientMessageId = id; origin = 'user'; manualCommand = name || 'shell'; live?.starting();
        const previousTurn = events.binding.turnId;
        try {
          const params = { threadId: events.binding.providerSessionId };
          let response;
          if (name === 'compact') {
            events.publish('context.compacting', { active: true }); response = await rpc.request('thread/compact/start', params);
          } else if (name === 'review') {
            response = await rpc.request('review/start', { ...params, target: argument ? { type: 'custom', instructions: argument } : { type: 'uncommittedChanges' }, delivery: 'inline' });
            if (response.reviewThreadId !== events.binding.providerSessionId) throw Object.assign(new Error('invalid_review_thread'), { uncertain: true });
            started(response.turn);
          } else {
            // The owner's own command runs the real CLIs, not the planner's shims that the app-server's env carries.
            await rpc.request('thread/shellCommand', { ...params, command: spec.kind === 'ssh' ? argument : ownerShellCommand(argument, spec.env, shellOf({ platform, env: spec.env })) });
          }
          if (!active) turnEntries.delete(entry);
          inputReceipt(id, 'consumed'); return { clientMessageId: id, status: 'consumed' };
        } catch (error) {
          turnEntries.delete(entry);
          manualCommand = null; events.publish('context.compacting', { active: false });
          const uncertain = error.uncertain || events.binding.turnId !== previousTurn;
          if (uncertain) { inputReceipt(id, 'unknown'); setState('disconnected', 'input_delivery_unknown'); }
          throw Object.assign(new Error(translate('命令未能确认执行，请查看会话状态。')), { uncertain });
        } finally { live?.settled(); }
      }
      function parkable() {
        if (closed) return { ok: false, reason: 'closed' };
        if (waking) return { ok: false, reason: 'waking' };
        if (parking || parkCheck) return { ok: false, reason: 'parking' };
        if (parked) return { ok: false, reason: 'already_parked' };
        if (spec.kind === 'ssh' || spec.remote) return { ok: false, reason: 'remote' };
        if (spec.owner === 'dispatch') return { ok: false, reason: 'dispatch' };
        if (reconnecting || reopening) return { ok: false, reason: 'reopening' };
        if (!rpc || rpc.closed || !child) return { ok: false, reason: 'not_started' };
        if (!events.binding.providerSessionId) return { ok: false, reason: 'no_session_id' };
        if (requests?.snapshot().length > 0) return { ok: false, reason: 'open_request' };
        if (active || startingTurn || stoppingTurn || manualCommand || events.compacting()) return { ok: false, reason: 'turn_active' };
        if (pendingSends > 0 || heldInputs?.size()) return { ok: false, reason: 'input_queued' };
        if (routing || updatingRoute || pendingOptions > 0 || probing) return { ok: false, reason: 'options_changing' };
        if (pendingReads > 0) return { ok: false, reason: 'history_loading' };
        if (resetting || resetRetry) return { ok: false, reason: 'reset_pending' };
        if (state !== 'idle') return { ok: false, reason: 'not_idle' };
        const work = events.activity();
        if (!work.known || work.count > 0) return { ok: false, reason: 'background_activity' };
        const held = threadResponse?.approvalPolicy, asked = threadPolicy().approvalPolicy;
        if (!held || asked && asked !== held) return { ok: false, reason: 'permissions_unconfirmed' };
        if (resumeLosesAsk(spec.permissions)) return { ok: false, reason: 'ask_not_restorable' };
        return parkState.reason() ? { ok: false, reason: parkState.reason() } : { ok: true };
      }
      async function park() {
        if (!parkable().ok) return false;
        const currentChild = child, currentRpc = rpc, check = parkCheck = {};
        const confirmed = await parkState.confirm(rpc.request, { cwd: wireCwd, threadId: events.binding.providerSessionId }).catch(() => false);
        // A turn begun or a wake asked for meanwhile takes the check back.
        if (parkCheck !== check) return false;
        parkCheck = null;
        if (!confirmed || rpc !== currentRpc || !parkable().ok) return false;
        reconnecting = true;
        if (skillsRead) ++skillsGeneration;
        const task = (async () => {
          try {
            requests?.cancelAll();
            currentRpc.close();
            loadOwnProcesses().keepOwned(currentChild); rested.push(currentChild);
            await stopCurrentChild(currentChild);
            if (rpc === currentRpc) rpc = null;
            resetProcessState();
            if (!closed) parked = true;
            return !closed;
          } catch (error) {
            if (rpc === currentRpc) rpc = null;
            resetProcessState();
            if (!closed) setState('disconnected', 'process_stop_timeout');
            throw error;
          } finally {
            reconnecting = false;
            if (parking === task) parking = null;
          }
        })();
        parking = task;
        return task;
      }
      async function wake() {
        parkCheck = null;
        const before = stops;
        // A start a stop took back ends first: what came after the stop starts its own.
        while (parking || waking && wakeStopped) await (parking || waking).catch(() => {});
        if (closed || !parked) return;
        if (before !== stops) throw stopped('interrupted');
        if (waking) return waking;
        const task = (async () => {
          reopening = silentReopen = true; wakeStopped = false;
          try { await open(true, { providerSessionId: events.binding.providerSessionId }); }
          catch (error) { if (error.code !== 'interrupted') wakeFailure = error; throw error; }
          finally {
            reopening = silentReopen = false;
            if (waking === task) waking = null;
          }
        })();
        waking = task;
        return task;
      }
      // What an order finds when it arrives. One that a stop took back since, or that waited for a start that failed, starts no process.
      const arrival = () => ({ stops, wakeFailure, permissions: spec.permissions });
      async function awake(order) {
        if (parking) await parking.catch(() => {});
        if (!parked) return;
        const assertWanted = () => { if (order.stops !== stops) throw stopped('stopped'); };
        assertWanted();
        if (order.wakeFailure !== wakeFailure) throw wakeFailure;
        // The host's own wake first makes room for the process; without a host the session starts it itself.
        try { await spec.requestWake?.(); assertWanted(); await wake(); } catch (error) { assertWanted(); throw error; }
      }
      // A read only this process can answer keeps it until the answer.
      async function reading(read) {
        ++pendingReads;
        try { return await read(); } finally { --pendingReads; }
      }
      // The owner switched this session's mode after its thread opened, in either direction: the app-server is retired and the same
      // thread resumed, which is the only moment Codex takes the own-agents limits. The history stays as the stream already holds
      // it, and messages sent meanwhile wait behind changingOptions. A turn still running is the caller's to stop first.
      function applyMode() {
        ++pendingOptions;
        const task = changingOptions.catch(() => {}).then(async () => {
          await transitions();
          if (closed || parked || !rpc || agentsOff === ownAgentsOff(spec) || spec.kind === 'ssh') return;
          if (startingTurn) await startingTurn.promise;
          if (active) throw new Error('turn_active');
          reconnecting = reopening = true;
          try {
            requests?.cancelAll(); rpc.close();
            // A server that did not stop may still hold the thread: no second one opens it, and the session says it lost its connection.
            try { await stopCurrentChild(child); }
            catch (error) { if (!closed) setState('disconnected', 'process_stop_timeout'); throw error; }
            finally { rpc = null; }
            resetProcessState(); reconnecting = false;
            assertOpen();
            await open(true, { providerSessionId: events.binding.providerSessionId });
          } finally { reconnecting = reopening = false; }
        }).finally(() => { --pendingOptions; });
        changingOptions = task.catch(() => {});
        return task;
      }
      // A send applies a switched mode first. Helpers still running in the background would end with the process: the message goes
      // to the open session, and the mode is taken once they have ended, by the host's mode question or by the next send.
      const modeBeforeSend = async () => { if (!active && !events.activity().count) await applyMode(); };
      async function stopTurn({ halt = true } = {}) {
        if (closed || !rpc) return;
        const turnId = active && stopId();
        requests.cancelAll({ resume: true, halt });
        if (turnId) await rpc.request('turn/interrupt', { threadId: events.binding.providerSessionId, turnId });
      }
      // A plain stop also covers the inputs sent before it that Codex has not answered: the turn an unanswered turn/start names is stopped
      // by that ID, and send refuses an input not yet written and a refused steer. keepQueue stops only the current turn.
      async function interrupt(options) {
        if (closed) return;
        if (options?.keepQueue !== true) {
          ++stops;
          heldInputs?.giveBack('stopped');
          clearResetRetry();
          if (waking && parked) { wakeStopped = true; rpc?.close(); return; }
          if (!active && startingTurn) await startingTurn.promise;
        }
        if (!rpc) return;
        return stopTurn();
      }
      async function endProcess() {
        if (child) await stopCurrentChild(child, true);
        if (parking) await parking.catch(() => {});
        if (waking) await waking.catch(() => {});
        if (child) await stopCurrentChild(child, true);
      }
      // One that could not end the process can be asked again.
      function close() {
        return closing ??= (closed ? endProcess() : shutdown()).catch(error => { closing = null; throw error; });
      }
      // Only an explicit close publishes stopped: the pane consumes it as a request to forget automatic restore.
      async function shutdown(failure) {
        if (closed) return;
        closed = true; parked = false; threadKnown(); settingsSeen?.(); connectionAbort.abort();
        events.clearTimers();
        historyPages?.clear();
        live?.clear(); clearResetRetry();
        stoppingTurn?.reject(new Error('session_closed'));
        if (!failure) setState('stopping');
        requests?.cancelAll();
        heldInputs?.giveBack('closed');
        releaseTurnInputs(turnEntries);
        if (active && rpc && !stoppingTurn) {
          try { await rpc.request('turn/interrupt', { threadId: events.binding.providerSessionId, turnId: stopId() }, 250); } catch {}
        }
        rpc?.close();
        try { await endProcess(); } finally {
          for (const gone of rested.splice(0)) void loadOwnProcesses().endOwned(gone);
          if (lockKey && occupied.get(lockKey) === spec.runtimeSessionId) occupied.delete(lockKey);
          if (!spec.scopeId) scopes.delete(spec.runtimeSessionId);
          try { child?.dispose?.(); } finally {
            if (failure) setState('failed', typeof failure.code === 'string' ? failure.code : failure.message);
            else setState('stopped');
          }
        }
      }
      // The app-server's connection, which a failed mode switch leaves empty: then the session is unavailable, as for send().
      function connected() { if (!rpc) throw new Error('session_unavailable'); return rpc; }
      function readLimits() {
        if (parked || parking) {
          const cached = scopes.get(spec.scopeId || spec.runtimeSessionId);
          return cached ? Promise.resolve(cached) : Promise.reject(new Error('session_unavailable'));
        }
        if (limitsRead) return limitsRead;
        const generation = accountGeneration;
        const task = (async () => {
          const scope = spec.scopeId || spec.runtimeSessionId, result = await connected().request('account/rateLimits/read', {});
          if (closed || generation !== accountGeneration) throw new Error('account_changed');
          const value = keepScope(scope, mergeLimits(scopes.get(scope), result, scope, now())); events.publish('limits.updated', value); return value;
        })();
        limitsRead = task.finally(() => { if (generation === accountGeneration) limitsRead = null; }); return limitsRead;
      }
      function readAccount(strict = false) {
        if (closed) return Promise.resolve({ kind: 'none', source: null, observedAt: null });
        if (parked || parking) return Promise.resolve(lastAccount || { kind: 'unknown', source: 'codex-app-server account/read', observedAt: null });
        if (!rpc) return Promise.resolve({ kind: 'none', source: null, observedAt: null });
        if (accountRead) return strict ? accountRead : accountRead.catch(() => ({ kind: 'unknown', source: 'codex-app-server account/read', observedAt: null }));
        const generation = accountGeneration;
        const task = rpc.request('account/read', { refreshToken: false }).then(value => {
          if (closed || generation !== accountGeneration) return { kind: 'unknown', source: null, observedAt: null };
          return lastAccount = accountConnection(value, now(), accountKey);
        });
        accountRead = task.finally(() => { if (generation === accountGeneration) accountRead = null; });
        return strict ? accountRead : accountRead.catch(() => ({ kind: 'unknown', source: 'codex-app-server account/read', observedAt: null }));
      }
      async function planUsage() {
        if (closed || parked || parking || !rpc) return null;
        const [accountResult, limitsResult] = await Promise.allSettled([readAccount(true), readLimits()]);
        if (closed) return null;
        const account = accountResult.status === 'fulfilled' ? accountResult.value : null;
        const limits = limitsResult.status === 'fulfilled' ? limitsResult.value : null;
        if (account?.kind === 'none') return { account, limits: null };
        return limits ? { account, limits } : null;
      }
      async function commands() {
        if (closed) return [];
        const list = (source = skills) => {
          const builtins = builtinCommands();
          const extra = [...(source?.values() || [])]
            .filter(skill => !routingCommand(skill.name) && !unsupported.has(skill.name) && !builtins.some(command => command.name === '/' + skill.name))
            .map(skill => ({ name: '/' + skill.name, description: skill.description, source: 'skill', view: 'reading' }));
          return [...builtins, ...extra];
        };
        if (parked || parking || waking) return list(skills ?? fallbackSkills);
        if (!rpc) return [];
        if (skills && now() < skillsExpireAt) return list();
        if (skillsRead) return skillsRead;
        const generation = skillsGeneration;
        const task = rpc.request('skills/list', { cwds: [wireCwd], forceReload: false }).then(async result => {
          if (closed || generation !== skillsGeneration) return [];
          const next = parseSkillMap(result);
          if (closed || generation !== skillsGeneration) return [];
          skills = next; skillsExpireAt = now() + 30000;
          return list();
        }).catch(() => {
          if (!closed && generation === skillsGeneration) { skills = new Map(); skillsExpireAt = now() + 5000; }
          return list();
        }).finally(() => { if (skillsRead === task) skillsRead = null; });
        skillsRead = task; return task;
      }
      return { start: override => open(false, override), resume: override => open(true, override), send, interrupt,
        parkable, park, wake, get parked() { return parked; },
        // An SSH session's channel becomes its pane's once the pane's record is this session's (native-session/host.cjs).
        bindHost: () => bindRemote?.(),
        answer: (id, answer) => requests.answer(id, answer), cancel: id => requests.cancel(id),
        workerIntent: id => requests.workerIntent(id),
        status: () => ({ state, reason: stateReason, requests: requests?.snapshot() || [] }),
        snapshot: () => ({ ...events.snapshot(), state, requests: requests?.snapshot() || [] }), close,
        readLimits, readAccount, planUsage, commands, models, runOptions, applyRouting, applyMode, activity: events.activity, tokenRate: events.tokenRate,
        shell: async (id, command) => {
          try { await send({ clientMessageId: id, text: '!' + command }); return { exitCode: null }; }
          catch (error) {
            if (error.uncertain) events.publish('item.upsert', { kind: 'command', status: 'unknown', content: { command, modelDelivery: 'unknown', output: null, exitCode: null } }, { itemId: `shell:${id}` });
            throw error;
          }
        },
        async canContinueInterrupted() {
          if (closed || parked || active || state !== 'idle') return false;
          try {
            const page = await rpc.request('thread/turns/list', { threadId: events.binding.providerSessionId, limit: 1, sortDirection: 'desc', itemsView: 'notLoaded' });
            return !closed && !active && state === 'idle' && Array.isArray(page.data) && ['inProgress', 'interrupted'].includes(page.data[0]?.status);
          } catch (error) {
            if (!closed && !active) events.publish('error', { code: error.code === 'rpc_timeout' ? 'rpc_timeout' : 'auto_continue_failed',
              message: translate('无法确认上次任务的状态，请查看对话后继续。'), stage: 'auto_continue_check', retryable: false, willRetry: false });
            throw error;
          }
        },
        readUsage: () => reading(async () => connected().request('account/usage/read', {})),
        history: cursor => reading(async () => connected().request('thread/turns/list', { threadId: events.binding.providerSessionId, cursor: cursor || null, limit: 50,
          sortDirection: 'desc', itemsView: 'full' }, OPEN_DEADLINE)),
        historyCursor: held => (held?.evicted && events.binding.providerSessionId ? getHistoryPages() : historyPages)?.cursor(held) ?? null,
        loadOlderHistory: options => reading(async () => {
          if (closed || !events.binding.providerSessionId) throw new Error('session_unavailable');
          await awake(arrival());
          if (closed || !rpc) throw new Error('session_unavailable');
          return getHistoryPages().loadOlderHistory(options);
        }),
        // Codex 0.180 answers turn/steer at once (`delivered`). The message's own item (`consumed`) says the turn has it and the saved conversation too: a process
        // ended between the two leaves no trace of it.
        readsLater: true,
        exited: () => !child || child.exitCode != null || child.signalCode != null,
        get pid() { return child?.pid; }, get threadResponse() { return threadResponse; },
      };
    },
  };
}

module.exports = { createCodexRuntime, workerEnvironment, createRpc, stopProcess, replaceContextCwd, releaseTurnInputs,
  tierOfFast, fastFromTier, requestWithServiceTier, runGuard, ROLE_INSTRUCTIONS, WINDOWS_FILES };
