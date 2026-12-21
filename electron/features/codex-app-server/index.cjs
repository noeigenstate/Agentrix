const process = require('node:process');
const path = require('node:path');
const { physicalDirectory, sameDirectory, expandShortPath } = require('../../session-files.cjs');
const { spawn, execFile } = require('node:child_process');
const { randomUUID, createHash } = require('node:crypto');
const { homedir, tmpdir, constants: { signals } } = require('node:os');
const { createRpc, LOADING_DEADLINE, OPEN_DEADLINE, tierOfFast, fastFromTier, requestWithServiceTier } = require('./codex-rpc.cjs');
const { createEvents, itemPayload, settleReplayed, turnCompletion, inlineImage, userContent } = require('./events.cjs');
const { createRequests } = require('./requests.cjs');
const { mergeLimits, accountConnection, restrictedLimits } = require('./account.cjs');
const { assertCompatible, probeCapabilities, refusalCategory, commandName, builtinCommands, unsupported } = require('./compatibility.cjs');
const { scopePathKey, usageAtLimit, resetCreditMessage } = require('../agents/codex-account-usage.cjs');
const { codexExecutable } = require('../codex-runtime/locator.cjs');
const { workerEnvironment } = require('./environment.cjs');
const { readHostSetup, codexThreadConfig, hostRules, hostSkill } = require('../agent-projection/codex.cjs');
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
let sharedGuardCache;
// A resumed conversation reads back this many of its newest generated pictures at once; older ones wait for the reader.
const RECENT_PICTURES = 6;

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
    efforts: (row.supportedReasoningEfforts || []).map(value => value.reasoningEffort).filter(value => typeof value === 'string'),
    defaultEffort: row.defaultReasoningEffort, isDefault: row.isDefault, ...fastSupport(row),
    additionalSpeedTiers: row.additionalSpeedTiers ?? row.additional_speed_tiers, serviceTiers: row.serviceTiers ?? row.service_tiers };
}
const dispatchRoleServer = ({ toolNames = ['finish_role'], ...server }) => ({ ...server,
  tools: Object.fromEntries(toolNames.map(name => [name, { approval_mode: 'approve' }])) });
const SANDBOX_TYPES = { 'read-only': 'readOnly', 'workspace-write': 'workspaceWrite', 'danger-full-access': 'dangerFullAccess' };
// Windows and an SSH host answer a writable request read-only when their Codex has no Windows sandbox configured.
const REMOTE_WRITE = '远端 Codex 只给了只读沙箱，无法使用「先询问」。远端是 Windows 时，请在远端 Codex 用户配置的 [windows] 中设置 sandbox = "unelevated"（Agentrix 不会改远端的配置），或改用「全部放开」或「按 Codex 配置」。';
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
function rejectSandbox(requested, applied, place, phase = 'start') {
  throw Object.assign(new Error(SANDBOX_REFUSALS[phase][requested === 'workspace-write' && place ? place : requested]),
    { code: 'sandbox_mismatch', requestedSandbox: requested, appliedSandbox: typeof applied?.type === 'string' ? applied.type : null });
}
// A failed /permissions request in the owner's words. One that reached Codex and was not answered may have been applied.
function permissionsFailure(error, sent) {
  if (error.code === 'sandbox_mismatch' || error.code === 'closed') return error;
  // Config validation can use the same RPC code as an unsupported field. Keep the policy cause, never its raw words.
  if (/workspace-write|sandbox[_ ]mode/i.test(error.serverMessage || '')
    && /not allowed|not permitted|disallowed|forbidden/i.test(error.serverMessage || '')
    && /requirements|managed|policy|allowed values/i.test(error.serverMessage || '')) {
    return Object.assign(new Error('Codex 的托管策略不允许所选沙箱，本会话权限未更改。请联系管理员或选择策略允许的权限。'),
      { code: 'permissions_policy_refused', cause: error });
  }
  const reason = error.code === 'rpc_timeout' ? sent ? 'Codex 没有及时确认权限更改，可能已经应用，请用 /status 查看。' : 'Codex 没有及时回应，本会话权限未更改。请稍后重试。'
    : [-32600, -32601, -32602].includes(error.code) ? '这个版本的 Codex 不支持在会话中切换权限，本会话权限未更改。请升级 Codex 或新建会话。'
      : Number.isInteger(error.code) ? 'Codex 拒绝了权限更改，本会话权限未更改。'
        : sent ? '与 Codex 的连接已断开，未能确认权限是否已更改。' : '与 Codex 的连接已断开，本会话权限未更改。';
  return Object.assign(new Error(reason), { code: 'permissions_failed', cause: error });
}

// A rejected request can echo the whole configuration, even in a malformed error code. Only carry known
// classifications across the startup boundary, after any protocol-specific handling of the reply.
const STARTUP_CODES = new Set([
  'ENOENT', 'EACCES', 'EPERM', 'EINVAL', 'ECONNRESET', 'EPIPE', 'ETIMEDOUT', 'ECONNREFUSED', 'ENOTFOUND',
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
function lastError(stderr = '', hosts) {
  // A full stdio-rpc tail may begin inside a credential. Only use a complete line in that case.
  if (stderr.length === 4096) stderr = stderr.replace(/^[^\n]*(?:\n|$)/, '');
  const replacement = '$1$2$3<secret>$2$3';
  const mask = text => text.replace(SECRET_FIELD, replacement).replace(SECRET_ARGUMENT, replacement).trimEnd().split(/[\r\n]/).pop();
  const last = stderrTail(stderr, { hosts, limit: 200, mask });
  return last.replace(/^…?\S*?\d{4}-\d\d-\d\dT[\d:.]+Z\s+[A-Z]+\s+[\w:]+:\s*/, '').trim() || null;
}

const occupied = new Map();
const MAX_SCOPES = 64;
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
  const tree = !child.remote && process.platform === 'win32' && child.pid;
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
      execFile(path.join(process.env.SystemRoot || 'C:\\Windows', 'System32/taskkill.exe'), ['/pid', String(child.pid), '/t', '/f'],
        { windowsHide: true, timeout: 2000 }, error => {
          if (error) {
            // The process can exit before taskkill looks up its PID (128, process not found).
            if (error.code !== 128) onTreeStopFailure(new Error(`taskkill ${typeof error.code === 'number' ? `exited with code ${error.code}` : error.code || 'failed'}`));
            if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
          }
          treeStopped = true; settle();
        });
    } else if (!child.pid) child.kill('SIGKILL'); // No pid, no process group to stop: the child alone is asked to go, and no tree stop failed.
    else {
      try { process.kill(-child.pid, 'SIGKILL'); }
      catch (error) { if (error.code !== 'ESRCH') onTreeStopFailure(error); child.kill('SIGKILL'); }
    }
  });
}

function createCodexRuntime({ spawnProcess = spawn, resolveExecutable = codexExecutable, launchRemote, now = Date.now, timers = globalThis,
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
    history: (spec, options) => readOnly(spec, options, 'history', async (rpc, check, cwd, remote) => {
      const rows = new Map();
      // Retain threads recorded under the caller's old alias as well as new
      // threads created with the physical cwd. SSH paths stay remote-only.
      for (const directory of new Set(remote ? [cwd] : [cwd, spec.cwd, physicalDirectory(spec.cwd)])) {
        const page = await rpc.request('thread/list', { cwd: directory, limit: 100, sortKey: 'updated_at', sortDirection: 'desc', archived: false, sourceKinds: ['cli', 'vscode'] },
          OPEN_DEADLINE);
        if (!Array.isArray(page.data)) throw new Error('invalid_history');
        for (const row of page.data) {
          if (typeof row.cwd !== 'string' || !path.isAbsolute(row.cwd)
            || (remote ? row.cwd !== cwd : !sameDirectory(row.cwd, cwd))) continue;
          if (!rows.has(row.id) || row.updatedAt > rows.get(row.id).updatedAt) rows.set(row.id, row);
        }
      }
      const ordered = [...rows.values()].sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
      let thread = ordered.find(thread => thread.id === spec.providerSessionId) || ordered[0];
      if (spec.providerSessionId && thread?.id !== spec.providerSessionId) {
        try { thread = (await rpc.request('thread/read', { threadId: spec.providerSessionId, includeTurns: false }, OPEN_DEADLINE)).thread; }
        catch (error) { if (!error.missingThread) throw error; }
      }
      if (!thread || typeof thread.id !== 'string' || typeof thread.cwd !== 'string' || !path.isAbsolute(thread.cwd)
        || (remote ? thread.cwd !== cwd : !sameDirectory(thread.cwd, cwd))) return null;
      check();
      return { id: thread.id, title: String(thread.name || thread.preview || '').slice(0, 200), at: Number.isSafeInteger(thread.updatedAt) ? thread.updatedAt * 1000 : null };
    }),
    create(initialSpec, emit) {
      const spec = { ...initialSpec, runtimeSessionId: initialSpec.runtimeSessionId || randomUUID() };
      let requestedFast = spec.fast;
      const render = (item, mode) => renderImage?.(item, spec, mode);
      // What a picture's later read and copy find reaches a session that is still open only.
      const settle = settleImage && (async (item, mode) => { const later = await settleImage(item, spec, mode); return closed ? null : later; });
      let currentUsage = null;
      function emitEvent(event) { if (event.type === 'usage.updated') currentUsage = event.payload; emit(event); }
      const events = createEvents(spec, emitEvent, now, render, translate, settle, emit.captureReply), receipts = new Map(), finished = new Set();
      let rpc, child, requests, state = 'stopped', closed = false, sending = Promise.resolve(), origin = 'user', clientMessageId = null;
      let lockKey, active = false, threadResponse, permissionEvidence, accountGeneration = 0, limitsRead = null;
      // reconnecting: this runtime is retiring its own app-server, so its exit is no disconnect. agentsOff: the thread was opened without Codex's own sub-agents.
      let reconnecting = false, reopening = false, agentsOff = false, creatingThread = false;
      let releasedThreadId = null;
      let skills = null, skillsRead = null, skillsGeneration = 0, skillsExpireAt = 0;
      let wireCwd = spec.cwd, wireHome, bindRemote, userAgent;
      let accountRead = null, historyCursor = null;
      let catalog = null, changingOptions = Promise.resolve(), manualCommand = null, settingsSeen = null;
      let routing = null, routingGeneration = 0, updatingRoute = null, startingTurn = null, stoppingTurn = null;
      // Plain stops so far: one covers every input sent before it (interrupt).
      let stops = 0;
      // One target probe for this process's CLI home and request. A changed request or a provider close invalidates it.
      let permissionProbe = null, probing = null, timedOutProbes = 0;
      // Whether this thread started with a writable sandbox Codex applied: on local Windows only such a thread has a Windows sandbox to run "ask" in.
      let startedWritable = false, legacyReadOnly = false;
      // Run options belong to a thread: a change made while the session starts waits until the thread exists (or the session closes).
      let threadKnown; const threadReady = new Promise(resolve => { threadKnown = resolve; });
      const connectionAbort = new AbortController();
      const assertOpen = () => { if (closed) throw Object.assign(new Error('session_closed'), { code: 'closed' }); };
      let executionSeen = false, resetting = null, resetRetry = null, lastReset = null;
      const turnEntries = new Set();
      const canReset = spec.owner === 'gui' && spec.kind !== 'ssh' && !spec.remote && !!resetAtLimit;
      const setState = (value, reason = null) => {
        // The transport can report the loss before the pending input settles.
        if (value === 'disconnected' && (closed || state === value)) return;
        state = value;
        if (value === 'disconnected') stoppingTurn?.reject(new Error('disconnected'));
        if (['stopping', 'stopped', 'failed', 'disconnected'].includes(value)) events.publish('context.compacting', { active: false });
        events.publish('session.state', { state, reason });
      };
      const windowsLocal = () => platform === 'win32' && spec.kind !== 'ssh';
      const place = () => windowsLocal() ? 'windows' : spec.kind === 'ssh' ? 'ssh' : null;
      const releaseThread = threadId => rpc?.request('thread/unsubscribe', { threadId }).catch(() => {});
      // Only the owner's own writable session has a permissions choice.
      const ownPermissions = () => spec.owner === 'gui' && !spec.readOnly;
      // Dispatch answers Codex approvals using the role's assignment. The owner's session keeps its own permissions choice.
      function threadPolicy() {
        if (spec.owner === 'dispatch') return spec.readOnly ? { sandbox: 'read-only', approvalPolicy: 'never' }
          : { sandbox: 'danger-full-access', approvalPolicy: 'untrusted' };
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
      function started(turn) {
        if (turnId(turn) !== turn?.id) turn = { ...turn, id: turnId(turn) };
        if (!turn || typeof turn.id !== 'string') throw Object.assign(new Error('invalid_turn'), { uncertain: true });
        // The acknowledgement still counts as delivery if the process exited in the same read.
        if (closed || state === 'disconnected' || finished.has(turn.id) || active && events.binding.turnId === turn.id) return;
        events.binding.turnId = turn.id; active = true; currentUsage = null; executionSeen = false; events.beginTurn();
        startingTurn?.resolve();
        const entry = receipts.get(clientMessageId);
        if (entry) entry.turnId = turn.id;
        events.publish('turn.started', { origin, clientMessageId }); setState('running');
      }
      function publishRouting(effective) {
        const requested = requestedFast ?? spec.fast ?? null;
        const downgraded = fastDowngraded(effective, { fast: requested });
        if (downgraded) spec.fast = effective.fast;
        events.publish('routing.updated', {
          declared: { model: spec.model ?? null, effort: spec.effort ?? null, fast: requested },
          effective, observed: { model: null, effort: null, fast: null }, reason: downgraded ? 'fast_unsupported' : null,
        });
      }
      async function sendTurn(params) {
        const requested = tierOfFast(spec.fast), generation = routingGeneration;
        const starting = startingTurn = Promise.withResolvers();
        try {
          const { result, serviceTier } = await requestWithServiceTier(value => {
            if (generation !== routingGeneration) throw new Error('routing_changed');
            return rpc.request('turn/start', value);
          }, {
            ...params, model: spec.model ?? null, effort: spec.effort ?? null, serviceTier: requested,
            // A policy here would replace the profile. Only the old read-only sandbox needs network access restored per turn.
            ...(legacyReadOnly && { sandboxPolicy: { type: 'readOnly', networkAccess: true } }),
          });
          if (generation === routingGeneration && serviceTier !== requested && tierOfFast(spec.fast) === requested) {
            threadResponse = { ...threadResponse, serviceTier };
            publishRouting({ model: threadResponse.model ?? null, effort: threadResponse.reasoningEffort ?? null, fast: fastFromTier(serviceTier) });
          }
          started(result.turn);
        } finally {
          starting.resolve();
          if (startingTurn === starting) startingTurn = null;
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
        const target = updatingRoute ?? spec;
        const { model, effort, serviceTier } = settings;
        const fast = serviceTier === null && target.fast ? false : fastFromTier(serviceTier);
        // A settings notice need not carry a turn id. After a switch, only the new seat can supply evidence.
        if (routingGeneration && (target.model != null && model !== target.model || target.effort != null && effort !== target.effort)) return;
        if (routingGeneration && fast != null && target.fast != null && fast !== target.fast
          && (!(updatingRoute || turnId) || !fastDowngraded({ fast }, target))) return;
        if (updatingRoute) {
          // A repeated default can be a real downgrade. Keep the last matching notice until the reply.
          target.report = { model, effort, serviceTier, fast };
          return;
        }
        if (model == null && effort == null && serviceTier === undefined) return;
        threadResponse = { ...threadResponse, model, reasoningEffort: effort, serviceTier };
        publishRouting({ model: model ?? null, effort: effort ?? null, fast });
      }
      function notification(method, params) {
        if (closed) return;
        if (method === 'codex/event/item_completed' && params.msg?.item?.kind === 'image_gen.generation') {
          method = 'item/completed'; params = { ...params, item: { ...params.msg.item, type: 'imageGeneration' } };
        }
        if (method === 'thread/started' && params.thread?.ephemeral === true && typeof params.thread.id === 'string') {
          // A successful probe may be announced after its reply. Only a timed-out read abandons a late announcement.
          if (probing) probing.add(params.thread.id);
          else if (timedOutProbes && params.thread.id !== permissionProbe?.target.thread.id) { --timedOutProbes; releaseThread(params.thread.id); }
          return;
        }
        if (['thread/closed', 'thread/unsubscribed'].includes(method) && params.threadId === permissionProbe?.target.thread.id) permissionProbe = null;
        if (params.threadId && params.threadId !== events.binding.providerSessionId) return;
        if (method === 'thread/settings/updated' && params.threadSettings) return settingsUpdated(params);
        if (active && (method.startsWith('item/') && params.item?.type !== 'userMessage'
          || ['thread/tokenUsage/updated', 'turn/plan/updated', 'turn/diff/updated'].includes(method))) executionSeen = true;
        if (method === 'skills/changed') { ++skillsGeneration; skills = null; skillsRead = null; }
        if (method === 'turn/started') started(params.turn);
        else if (method === 'turn/completed') {
          const turn = params.turn, id = turnId(turn);
          if (typeof id !== 'string' || finished.has(id) || id !== events.binding.turnId) return;
          finished.add(id); active = false; requests.cancelAll();
          const interrupted = stoppingTurn?.id === id;
          if (interrupted) stoppingTurn.resolve();
          const outcome = turnCompletion(interrupted ? { ...turn, status: 'interrupted', error: null } : turn, currentUsage);
          const scope = spec.scopeId || spec.runtimeSessionId, previous = scopes.get(scope);
          const limited = outcome.status === 'failed' && ['usageLimitExceeded', 'rateLimitExceeded'].includes(outcome.terminalReason);
          if (limited || previous?.notice && outcome.status === 'completed' && !outcome.error && !manualCommand) {
            const limit = limited ? restrictedLimits(previous, outcome.terminalReason === 'usageLimitExceeded' ? 'spend_limit' : 'rate_limited', scope, now())
              : mergeLimits(previous, { ordinaryUsageAllowed: true }, scope, now());
            events.publish('limits.updated', keepScope(scope, limit));
          }
          events.finishTurn(outcome.status, turn.items); events.publish('turn.completed', outcome);
          manualCommand = null; setState('idle');
          if (limited && outcome.terminalReason === 'usageLimitExceeded') {
            const entry = receipts.get(clientMessageId);
            const safe = !executionSeen && !currentUsage && Array.isArray(turn.items) && turn.items.length === 0 && entry?.input
              && ['queued', 'delivered'].includes(entry.status) && !entry.retried;
            if (!entry?.retried) void resetLimit(safe ? entry : null, id);
          }
          releaseTurnInputs(turnEntries, resetRetry?.entry);
        } else if (method === 'serverRequest/resolved') requests.resolved(params.requestId);
        else if (method === 'account/rateLimits/updated') {
          const scope = spec.scopeId || spec.runtimeSessionId;
          events.publish('limits.updated', keepScope(scope, mergeLimits(scopes.get(scope), params, scope, now())));
          if (usageAtLimit(params)) void resetLimit(null, events.binding.turnId);
        } else if (method === 'account/updated') {
          ++accountGeneration;
          catalog = null;
          accountRead = null;
          limitsRead = null;
          scopes.delete(spec.scopeId || spec.runtimeSessionId);
          events.publish('limits.updated', { scopeId: spec.scopeId || spec.runtimeSessionId, billingRoute: 'unknown', observedAtMs: now(), state: 'unavailable', limitsById: {}, resetCredits: null, ordinaryUsageAllowed: null, source: 'codex-app-server' });
        } else {
          if (spec.owner === 'dispatch') requests.observeFileChange(method, params);
          if (manualCommand === 'compact' && params.item?.type === 'contextCompaction') params = { ...params, item: { ...params.item, trigger: 'manual' } };
          if (params.item?.type === 'userMessage' && typeof params.item.id === 'string') return userMessage(method, params);
          events.notification(method, params);
        }
      }
      async function resetLimit(entry, failedTurnId) {
        if (!canReset || closed || routing) return;
        if (entry) resetRetry = { entry, turnId: failedTurnId };
        if (resetting) return;
        const reused = lastReset?.turnId === failedTurnId && lastReset.result.confirmed;
        if (reused && !entry) return;
        const generation = accountGeneration;
        const task = Promise.resolve().then(() => reused ? lastReset.result : resetAtLimit(spec, { atLimit: true, current: () => !closed && accountGeneration === generation })).then(async result => {
          if (!result || closed || generation !== accountGeneration) return;
          const candidate = resetRetry; resetRetry = null;
          const retryTurnId = candidate?.turnId ?? failedTurnId;
          entry = candidate?.entry;
          lastReset = { turnId: retryTurnId, result };
          if (result.limits) {
            const scope = spec.scopeId || spec.runtimeSessionId;
            events.publish('limits.updated', keepScope(scope, mergeLimits(scopes.get(scope), result.limits, scope, now())));
          }
          let message = resetCreditMessage(result, translate);
          if (!message) return;
          if (result.auditFailed) message += translate('自动重置的日志未能保存。');
          const retry = result.confirmed && entry && !entry.retried && ['queued', 'delivered'].includes(entry.status)
            && events.binding.turnId === retryTurnId && !active && state === 'idle';
          if (result.confirmed) message += translate(retry ? '正在继续本条消息。' : '现在可以继续发送消息。');
          if (!reused || retry) events.publish('item.upsert', { kind: 'agent-message', status: 'completed', content: { text: reused ? translate('正在继续本条消息。') : message,
            resetCredit: { status: result.status, outcome: result.outcome || null, remaining: result.remaining ?? null, confirmed: !!result.confirmed } } }, { itemId: randomUUID() });
          if (!retry) return;
          entry.retried = true; clientMessageId = entry.id; origin = 'user';
          await sendTurn({ threadId: events.binding.providerSessionId, clientUserMessageId: entry.id, input: entry.input });
          inputReceipt(entry.id, 'delivered');
        }).catch(error => {
          if (!entry?.retried) return;
          inputReceipt(entry.id, error.uncertain ? 'unknown' : 'rejected');
          if (!closed) events.publish('error', { code: 'reset_continue_failed', message: translate('自动重置后未能继续本条消息，请核对会话后继续。'), retryable: false, willRetry: false, stage: 'turn' });
        }).finally(() => {
          if (entry) delete entry.input;
          if (resetting === task) {
            if (resetRetry) delete resetRetry.entry.input;
            resetting = null; resetRetry = null;
          }
        });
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
        child ||= spawnProcess(executable, appServerArgs, { cwd: wireCwd, env, windowsHide: true,
          detached: process.platform !== 'win32', stdio: ['pipe', 'pipe', 'pipe'] });
        rpc = createRpc(child, { timeout: spec.rpcTimeoutMs || 8000, onMessage: observeMessage, onNotification: notification,
          onDropped: bytes => events.publish('item.dropped', { reason: 'too_large', bytes }),
          onRequest: message => routing || finished.has(message.params?.turnId) ? rpc.reject(message.id) : requests.open(message), onDisconnect: reason => {
            if (closed || isReconnecting()) return;
            permissionProbe = null; permissionEvidence = null; timedOutProbes = 0;
            requests?.cancelAll(); releaseTurnInputs(turnEntries); setState('disconnected', reason);
          } });
        requests = createRequests(rpc, events, setState, () => !closed && active);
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

      function acceptThread(result, options, { threadId, resumed, resuming, tmpdirEnv }) {
        if (typeof result?.thread?.id !== 'string' || resumed && result.thread.id !== threadId || result.cwd
          && (spec.kind === 'ssh' ? path.resolve(result.cwd) !== path.resolve(wireCwd) : !sameDirectory(result.cwd, wireCwd))) throw new Error('invalid_thread');
        if (options.permissions) assertProfile(options, result, tmpdirEnv);
        else assertSandbox(options.sandbox, result.sandbox, place());
        if (spec.owner === 'dispatch' && result.approvalPolicy !== options.approvalPolicy) {
          throw Object.assign(new Error('Codex did not apply the worker approval policy.'), { code: 'approval_policy_mismatch' });
        }
        startedWritable = options.sandbox === 'workspace-write';
        legacyReadOnly = spec.owner === 'dispatch' && options.sandbox === 'read-only';
        if (resuming && result.thread.status?.type === 'active') throw new Error('thread_in_use');
        assertOpen();
        bind(result.thread.id); threadResponse = result;
        permissionEvidence = [result.sandbox, result.approvalPolicy, result.approvalsReviewer];
        const fallback = options.serviceTier !== tierOfFast(spec.fast) ? fastFromTier(options.serviceTier) : null;
        const fast = result.serviceTier === null && spec.fast ? false : fastFromTier(result.serviceTier) ?? fallback;
        spec.model ??= result.model ?? null;
        spec.effort ??= result.reasoningEffort ?? null;
        spec.fast ??= fast;
        threadKnown();
        publishRouting({ model: result.model ?? null, effort: result.reasoningEffort ?? null, fast });
      }

      async function explainFailure(error, hosts) {
        const stderr = await processDiagnostics(error, rpc, () => shutdown(error));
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
        const own = !spec.roleServer ? {} : spec.owner === 'dispatch' ? { agentrix_role: dispatchRoleServer(spec.roleServer) } : { agentrix: spec.roleServer };
        agentsOff = ownAgentsOff(spec);
        const instructions = spec.owner === 'dispatch' ? [context, ROLE_INSTRUCTIONS].filter(Boolean).join('\n\n') : context || '';
        const projected = codexThreadConfig(await readHostSetup(rpc, wireCwd), own, instructions, agentsOff);
        assertOpen();
        const guarded = processGuard && spec.kind !== 'ssh' && await guardConfig(projected);
        assertOpen();
        return { ...projected, ...guarded, ...(spec.effort && { model_reasoning_effort: spec.effort }) };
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
        const temp = spec.owner === 'dispatch' && spec.readOnly && spec.kind !== 'ssh' && !legacy && dispatchTempRoot(params.cwd);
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

      async function open(resuming, override) {
        if (rpc || closed) throw new Error('session_already_started');
        Object.assign(spec, override || {}); setState('starting'); origin = resuming ? 'resume' : 'user';
        if (ownPermissions()) spec.permissions = permissionMode(spec.permissions);
        let stage = 'resolve_executable', hosts;
        try {
          if (spec.kind === 'ssh') { stage = 'ssh_connect'; hosts = await connectRemote(); }
          if (!path.isAbsolute(spec.cwd || '')) throw new Error('invalid_cwd');
          // Windows sandbox roots must use one spelling of the same directory;
          // an 8.3 cwd otherwise becomes an unenforceable split writable root.
          wireCwd = spec.kind === 'ssh' ? spec.cwd : expandShortPath(spec.cwd);
          const source = spec.env || process.env, env = workerEnvironment(source);
          // The GUI planner's helpers must reach their authenticated project control channel.
          // Dispatched workers still strip the bootstrap and cannot inherit the planner capability.
          if (spec.owner === 'gui' && typeof source.AGENTRIX_BOOTSTRAP === 'string') env.AGENTRIX_BOOTSTRAP = source.AGENTRIX_BOOTSTRAP;
          const executable = child ? 'codex' : await resolveExecutable(env);
          assertOpen();
          if (!executable) throw new Error('codex_cli_required');
          stage = 'spawn';
          const connect = () => connectThread(executable, env, value => { stage = value; }, () => reconnecting);
          let compatibility = await connect();
          assertOpen();
          stage = resuming ? 'thread_resume' : 'thread_start';
          const threadId = spec.providerSessionId || spec.threadId || spec.sessionId;
          if (resuming && !threadId) throw new Error('missing_thread');
          if (spec.kind !== 'ssh') wireHome = physicalDirectory(spec.codexHome || spec.env?.CODEX_HOME || path.join(spec.env?.HOME || spec.env?.USERPROFILE || homedir(), '.codex'));
          assertOpen();
          if (resuming) bind(threadId);
          const params = { cwd: wireCwd, model: spec.model ?? null, serviceTier: tierOfFast(spec.fast), ...threadPolicy(), approvalsReviewer: 'user' };
          stage = 'host_setup';
          const config = await threadConfig(replaceContextCwd(spec.context, spec.cwd, wireCwd));
          stage = resuming ? 'thread_resume' : 'thread_start';
          let options, result, resumed = resuming;
          try { ({ options, result } = await requestThread(params, config, resuming && threadId)); }
          catch (error) {
            if (!resuming || !spec.allowFreshResume || !error.missingThread) throw error;
            occupied.delete(lockKey); lockKey = null; events.binding.providerSessionId = null; resumed = false;
            stage = 'thread_start';
            ({ options, result } = await requestThread(params, config, null));
          }
          assertOpen();
          const retry = unelevated(options, result);
          if (retry) {
            // A resumed thread is cached in its process. Retire the first read-only
            // runtime before retrying the same thread so the request override is applied; a new read-only thread is let go.
            if (!resumed) {
              releasedThreadId = result.thread?.id;
              publishThread(null);
              releaseThread(releasedThreadId);
            } else {
              reconnecting = true; rpc.close(); await stopProcess(child); child.dispose?.(); child = null; reconnecting = false;
              assertOpen(); compatibility = await connect(); stage = 'thread_resume';
            }
            ({ options, result } = await requestThread(retry, config, resumed && threadId));
            assertOpen();
          }
          acceptThread(result, options, { threadId, resumed, resuming, tmpdirEnv: env.TMPDIR });
          // Dispatch needs the resumed model context, not a copy of its historical output.
          if (resumed && spec.owner !== 'dispatch' && !reopening) { stage = 'history'; await replayHistory(); }
          assertOpen();
          if (rpc.closed) throw Object.assign(new Error('disconnected'), { code: 'disconnected' });
          // No setting keeps a global rules file out: the session starts, and the owner is told it applies to every project.
          const rules = spec.owner === 'gui' && spec.kind !== 'ssh' && !reopening && hostRules(wireHome);
          if (rules) events.publish('session.notice', { code: 'host_rules', path: rules });
          setState('idle');
          void readLimits().catch(() => {});
          return { providerSessionId: result.thread.id, runtimeSessionId: spec.runtimeSessionId, reason: compatibility.reason };
        } catch (failure) {
          const error = startupFailure(failure, stage);
          // The reason is only added: working it out must never replace the error or skip the close below.
          try { await explainFailure(error, hosts); } catch { }
          if (error.code === -32601 || error.code === -32602) error.code = 'unsupported_codex_capabilities';
          // Dispatch reports the specific probe's RPC classification. The router needs the reason to stop retrying.
          if (spec.owner !== 'dispatch') error.category = refusalCategory(failure) || error.category;
          try { await shutdown(error); } catch {}
          throw error;
        }
      }
      const isVisiblePayload = payload => {
        if (!payload) return false;
        if (payload.kind === 'user-message') return payload.content?.internal !== true;
        return payload.kind === 'agent-message' || payload.kind === 'plan';
      };
      async function requestTurnsPage(cursor, limit, maxPageLimit) {
        let current = limit;
        while (true) {
          try {
            const page = await startupRequest(rpc, 'thread/turns/list', {
              threadId: events.binding.providerSessionId, cursor, limit: current, sortDirection: 'desc', itemsView: 'full',
            }, OPEN_DEADLINE);
            if (!Array.isArray(page?.data)) throw new Error('invalid_history');
            return { page, nextLimit: Math.min(maxPageLimit, current * 2), droppedBytes: null };
          } catch (error) {
            if (error.code !== 'history_frame_limit') throw error;
            if (current > 1) { current = Math.max(1, Math.floor(current / 2)); continue; }
            // A single enormous turn cannot fit the display budget. Advance using metadata, keeping the session usable.
            const page = await startupRequest(rpc, 'thread/turns/list', {
              threadId: events.binding.providerSessionId, cursor, limit: 1, sortDirection: 'desc', itemsView: 'notLoaded',
            }, OPEN_DEADLINE);
            if (!Array.isArray(page?.data)) throw new Error('invalid_history');
            return { page, nextLimit: Math.min(maxPageLimit, 2), droppedBytes: error.bytes };
          }
        }
      }
      async function replayHistory() {
        const boundedInitial = Number.isSafeInteger(spec.initialReplayLimit) && spec.initialReplayLimit > 0;
        const targetItems = boundedInitial ? Math.min(spec.initialReplayLimit, 1000) : 1000;
        const maxPageLimit = boundedInitial ? Math.min(20, targetItems) : 50;
        const history = [], cursors = new Set();
        let limit = maxPageLimit, bytes = 0, turns = 0, pictures = 0;
        historyCursor = null;
        while (history.length < targetItems && turns < 1000) {
          const before = history.length;
          try {
            const { page, nextLimit, droppedBytes } = await requestTurnsPage(historyCursor, limit, maxPageLimit);
            if (droppedBytes !== null) events.publish('item.dropped', { reason: 'too_large', bytes: droppedBytes }, { replay: true });
            limit = nextLimit;
            for (const turn of page.data) {
              ++turns;
              for (const item of [...(turn.items || [])].reverse()) {
                // History comes newest first: its newest generated pictures are read back now, older ones when asked.
                let mode = null;
                const picture = image => render(image, mode = pictures++ < RECENT_PICTURES ? 'history' : 'later');
                const serialized = JSON.stringify({ payload: settleReplayed(itemPayload(item, true, picture, translate), turn.status), itemId: item.id, turnId: turn.id, mode });
                const size = Buffer.byteLength(serialized) + 1024;
                if (history.length >= 1000 || bytes + size > 4 * 1024 * 1024) { turns = 1000; break; }
                // Detach bounded text slices from the large provider frame before retaining them.
                history.push(JSON.parse(serialized)); bytes += size;
              }
              if (turns >= 1000) break;
            }
            historyCursor = page.nextCursor && !cursors.has(page.nextCursor) ? page.nextCursor : null;
          } catch (error) {
            if (closed || rpc.closed) throw error;
            // The thread is already bound. Keep the pages we read and the cursor for the missing page.
            history.length = before;
            events.publish('error', { code: 'history_unavailable', message: translate('暂时无法读取历史消息，可以继续对话。'),
              stage: 'history', retryable: true, willRetry: false });
            break;
          }
          if (!historyCursor) break;
          cursors.add(historyCursor);
        }
        for (const item of history.reverse()) if (events.publish('item.upsert', item.payload, { itemId: item.itemId, turnId: item.turnId, replay: true }) && item.mode) events.settle(item.itemId, item.mode);
      }
      async function loadOlderHistory({ cursor: startCursor, limit: requested = 20 } = {}) {
        if (closed || !rpc || !events.binding.providerSessionId) throw new Error('session_unavailable');
        if (typeof startCursor !== 'string' || !startCursor) throw new Error('invalid_cursor');
        const targetVisible = Number.isSafeInteger(requested) && requested > 0 ? Math.min(requested, 100) : 20;
        const maxRaw = targetVisible * 4, maxPageLimit = Math.min(20, targetVisible);
        const collected = [], cursors = new Set([startCursor]);
        let cursor = startCursor, limit = maxPageLimit, bytes = 0, visible = 0, nextCursor = null;
        while (visible < targetVisible && collected.length < maxRaw && bytes < 4 * 1024 * 1024) {
          const { page, nextLimit, droppedBytes } = await requestTurnsPage(cursor, limit, maxPageLimit);
          if (closed) throw new Error('session_closed');
          if (droppedBytes !== null) {
            collected.push({ type: 'item.dropped', payload: { reason: 'too_large', bytes: droppedBytes }, itemId: null, turnId: null, occurredAtMs: null });
            ++visible;
          }
          limit = nextLimit;
          nextCursor = page.nextCursor && !cursors.has(page.nextCursor) ? page.nextCursor : null;
          for (const turn of page.data) {
            for (const item of [...(turn.items || [])].reverse()) {
              const picture = image => render(image, 'later');
              const serialized = JSON.stringify({
                type: 'item.upsert',
                payload: settleReplayed(itemPayload(item, true, picture, translate), turn.status),
                itemId: item.id, turnId: turn.id, occurredAtMs: null,
              });
              const size = Buffer.byteLength(serialized) + 1024;
              if (collected.length >= 1000 || bytes + size > 4 * 1024 * 1024) { bytes = 4 * 1024 * 1024; break; }
              const entry = JSON.parse(serialized);
              collected.push(entry); bytes += size;
              if (isVisiblePayload(entry.payload)) ++visible;
            }
            if (bytes >= 4 * 1024 * 1024) break;
          }
          if (!nextCursor) break;
          cursors.add(nextCursor); cursor = nextCursor;
        }
        return { events: collected.reverse(), nextCursor };
      }
      function inputReceipt(id, status, turnId = events.binding.turnId) {
        const entry = receipts.get(id);
        if (entry?.status === 'consumed') return;
        // A completed item can confirm the resend before the RPC replies, even if that reply is lost.
        if (entry?.ownerInput && entry.status === 'queued' && ['delivered', 'consumed'].includes(status)) replaceUnsent(entry.fingerprint);
        if (entry) entry.status = status;
        events.publish('input.receipt', { clientMessageId: id, status }, { turnId });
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
      function failedInput(input, error) {
        const { clientMessageId: id } = input, entry = receipts.get(id);
        turnEntries.delete(entry);
        delete entry.input;
        const status = error.uncertain ? 'unknown' : 'rejected';
        // The queued receipt already reached the router, so its fallback for a refusal without a receipt cannot retain this draft.
        if (status === 'rejected' && entry.ownerInput && entry.status !== 'consumed') {
          entry.unsent = true;
          const content = { ...userContent(input.text, id, input.images), unsent: true };
          events.publish('item.upsert', { kind: 'user-message', status: 'interrupted', content }, { itemId: id });
        }
        inputReceipt(id, status);
        if (error.uncertain) setState('disconnected', 'input_delivery_unknown');
        return { clientMessageId: id, status, ...(!error.uncertain && error.code === -32602 ? { reason: 'worker_ended' } : {}) };
      }
      function send(input) {
        const imageValid = value => inlineImage(value) || spec.owner === 'dispatch' && typeof value === 'string' && path.isAbsolute(value);
        if (!input || typeof input.clientMessageId !== 'string' || !/^[\w:.-]{1,160}$/.test(input.clientMessageId)
          || typeof input.text !== 'string' || !input.text.trim() && !input.images?.length || input.text.length > 1024 * 1024
          || input.images && (!Array.isArray(input.images) || input.images.length > 8 || input.images.some(x => !imageValid(x)))) return Promise.reject(new Error('invalid_input'));
        // Only the owner's own session reads a leading "/" or "!" as a command. A dispatched worker's text is never one: it goes to the model as written.
        const owned = spec.owner !== 'dispatch', name = owned ? commandName(input.text) : null;
        if (routingCommand(name)) return Promise.reject(routingOwned());
        if (['status', 'usage'].includes(name)) return observe(input, name);
        const fingerprint = inputFingerprint(input.text, input.images), prior = receipts.get(input.clientMessageId), stop = stops;
        if (prior) return prior.fingerprint === fingerprint ? prior.promise : Promise.reject(new Error('message_id_conflict'));
        if (receipts.size >= 2000) {
          const oldest = [...receipts].find(([, entry]) => entry.settled && !entry.input && !turnEntries.has(entry));
          if (!oldest) return Promise.reject(new Error('input_limit'));
          receipts.delete(oldest[0]);
        }
        const promise = sending.catch(() => {}).then(async () => {
          await (routing || changingOptions);
          // Whoever switched the mode, no turn starts on a thread opened for the other one.
          if (!active) await applyMode();
          while (routing) await routing;
          if (!rpc || closed || !['idle', 'running', 'waiting'].includes(state)) throw new Error('session_unavailable');
          const clientId = input.clientMessageId;
          if (unsupported.has(name)) throw new Error(translate('原生模式暂不支持这个命令'));
          if (['permissions', 'new', 'clear'].includes(name)) throw new Error(translate('请使用原生输入框的命令菜单。'));
          if (['compact', 'review'].includes(name) || owned && input.text.trim().startsWith('!')) {
            if (input.images?.length) throw new Error(translate('命令不能附带图片。'));
            return localCommand(clientId, input.text.trim(), name);
          }
          inputReceipt(clientId, 'queued');
          const userInput = [...(input.text.trim() ? [{ type: 'text', text: input.text, text_elements: [] }] : []), ...(input.images || []).map(value => value.startsWith('data:') ? { type: 'image', url: value } : { type: 'localImage', path: value })];
          if (input.roomNote) userInput.push({ type: 'text', text: input.roomNote, text_elements: [] });
          try {
            const command = owned && /^\/([\w][\w:.-]{0,159})(?:\s|$)/.exec(input.text.trim());
            if (command) {
              await commands();
              const skill = skills?.get(command[1]);
              if (skill) userInput.push({ type: 'skill', name: command[1], path: skill.path });
            }
            while (routing) await routing;
            // A plain stop made since this send covers it: nothing is written, and the owner gets the input back unsent.
            if (stop !== stops) throw Object.assign(new Error('stopped'), { code: 'stopped' });
            const steering = active, generation = routingGeneration;
            const entry = receipts.get(clientId); entry.id = clientId; turnEntries.add(entry);
            if (steering) entry.turnId = events.binding.turnId;
            entry.echoFingerprint = input.roomNote || !input.text.trim() ? echoFingerprint(userInput) : fingerprint;
            if (canReset) entry.input = userInput;
            clientMessageId = clientId; origin = 'user';
            const base = { threadId: events.binding.providerSessionId, clientUserMessageId: clientId, input: userInput };
            let result, newTurn = !steering;
            try { result = steering ? await rpc.request('turn/steer', { ...base, expectedTurnId: entry.turnId }) : await sendTurn(base); }
            catch (error) {
              // A steer refused after a plain stop is never started again as a turn of its own.
              if (!steering || error.uncertain || error.code !== -32602 || generation !== routingGeneration || stop !== stops) throw error;
              const read = await rpc.request('thread/read', { threadId: events.binding.providerSessionId, includeTurns: false });
              const page = await rpc.request('thread/turns/list', { threadId: events.binding.providerSessionId, limit: 1, sortDirection: 'desc', itemsView: 'notLoaded' });
              if (generation !== routingGeneration || stop !== stops) throw error;
              const previous = page?.data?.find(turn => turn.id === entry.turnId);
              if (read?.thread?.id !== events.binding.providerSessionId || read.thread.status?.type !== 'idle' || !['completed', 'failed', 'interrupted'].includes(previous?.status)) throw error;
              // Only an explicit rejected steer plus an idle thread proves the input did not execute.
              notification('turn/completed', { turn: previous });
              turnEntries.add(entry);
              if (canReset) entry.input = userInput;
              newTurn = true; await sendTurn(base);
            }
            if (!newTurn && result?.turnId !== entry.turnId) throw Object.assign(new Error('invalid_steer_response'), { uncertain: true });
            // An accepted notice releases its hold immediately. Owner and worker consumption follows the echoed item.
            const status = !newTurn && input.internal === true ? 'consumed' : 'delivered';
            inputReceipt(clientId, status);
            return { clientMessageId: clientId, status };
          } catch (error) { return failedInput(input, error); }
        });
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
      const optionsSnapshot = () => ({ model: spec.model ?? threadResponse?.model ?? null,
        effort: spec.effort ?? threadResponse?.reasoningEffort ?? null, fast: spec.fast ?? false });
      async function models() {
        assertOpen(); if (!rpc) throw new Error('session_unavailable');
        catalog = await listModelRows(rpc, assertOpen);
        return catalog.map(modelOption);
      }
      // The owner's session also reports the permissions it runs with now; the router keeps them for its next conversation.
      const permissionsField = () => ownPermissions() ? { permissions: spec.permissions } : {};
      async function stopForRouting() {
        if (!active && startingTurn) await startingTurn.promise;
        if (!active) { requests?.cancelAll(); return; }
        if (stoppingTurn) return stoppingTurn.task;
        const stop = stoppingTurn = { id: events.binding.turnId, ...Promise.withResolvers() };
        const timer = timers.setTimeout(() => stop.reject(new Error('interrupt_timeout')), spec.rpcTimeoutMs || 8000);
        // An interrupt reply only acknowledges the request. The next input must wait for this turn's completion.
        stop.task = Promise.all([stopTurn(), stop.promise]).finally(() => {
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
        const params = { threadId, ...(model != null && { model }), ...(effort != null && { effort }),
          ...(fast !== undefined && { serviceTier: tierOfFast(fast) }) };
        const target = { model, effort, fast };
        let serviceTier = params.serviceTier;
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
        } finally { updatingRoute = null; }
        assertOpen();
        if (generation !== routingGeneration) return optionsSnapshot();
        requestedFast = fast;
        Object.assign(spec, { model, effort, fast });
        const applied = target.report ?? { model, effort, serviceTier, fast: fastFromTier(serviceTier) };
        if (serviceTier !== params.serviceTier && applied.fast == null) Object.assign(applied, { serviceTier, fast: fastFromTier(serviceTier) });
        threadResponse = { ...threadResponse, model: applied.model, reasoningEffort: applied.effort, serviceTier: applied.serviceTier };
        publishRouting({ model: applied.model ?? null, effort: applied.effort ?? null, fast: applied.fast });
        return optionsSnapshot();
      }
      async function applyRouting({ model, effort, fast }) {
        assertOpen();
        if (state === 'stopped' && !rpc) {
          requestedFast = fast;
          Object.assign(spec, { model, effort, fast });
          return optionsSnapshot();
        }
        if (!routing && threadResponse && model === spec.model && effort === spec.effort && fast === spec.fast && model === threadResponse.model
          && effort === threadResponse.reasoningEffort && fast === fastFromTier(threadResponse.serviceTier)) return optionsSnapshot();
        const generation = ++routingGeneration;
        if (resetRetry) { delete resetRetry.entry.input; resetRetry = null; }
        const task = Promise.all([changingOptions, threadReady, stopForRouting()])
          .then(() => updateRoute({ model, effort, fast }, generation))
          .finally(() => { if (routing === task) routing = null; });
        routing = task;
        changingOptions = task.then(() => {}, () => {});
        return task;
      }
      async function runOptions(patch) {
        if (!Object.keys(patch).length) { await changingOptions; assertOpen(); return { ...optionsSnapshot(), ...permissionsField() }; }
        if (routingPatch(patch)) throw routingOwned();
        if (!Object.hasOwn(patch, 'permissions') || Object.keys(patch).length > 1) throw new Error(translate('无效的运行选项。'));
        const previous = changingOptions;
        const task = previous.catch(() => {}).then(async () => {
          await threadReady; assertOpen();
          await changePermissions(patch.permissions);
          return { ...optionsSnapshot(), ...permissionsField() };
        });
        changingOptions = task.then(() => {}, () => {}); return task;
      }
      // /permissions changes what this session's thread may do from its next turn (a turn already running keeps what it started with), never the
      // Settings default. The target is what a new session with that choice would get, read from an ephemeral thread for the same home and request:
      // the CLI's own configuration (writable roots, network, a managed policy) still applies, and a sandbox Codex will not apply is refused as it
      // stops a start. On local Windows "ask" is taken only by a thread that started writable (decided at its start, never by the configuration
      // read now): thread/settings/update carries no configuration, so another thread would report workspace-write without a Windows sandbox; the
      // target is read as that start read it, with the unelevated retry. The change is applied only when thread/settings/updated reports the target
      // with the user as the only approver; until then, or a deadline, it is not taken as done.
      async function permissionsTarget(request) {
        const key = JSON.stringify([wireHome || child?.remoteScope, request]);
        if (permissionProbe?.key === key) return permissionProbe.target;
        if (permissionProbe) { await releaseThread(permissionProbe.target.thread.id); permissionProbe = null; }
        const announced = new Set(); probing = announced;
        try {
          let target = await rpc.request('thread/start', request);
          const retry = unelevated(request, target);
          if (retry) { announced.delete(target.thread?.id); await releaseThread(target.thread?.id); target = await rpc.request('thread/start', retry); }
          assertOpen();
          if (typeof target?.thread?.id !== 'string') throw Object.assign(new Error('invalid_thread'), { code: 'invalid_thread' });
          permissionProbe = { key, target };
          return target;
        } catch (error) {
          if (error.code === 'rpc_timeout' && error.uncertain === true && !announced.size) ++timedOutProbes;
          throw error;
        } finally {
          probing = null;
          for (const threadId of announced) if (threadId !== permissionProbe?.target.thread.id) {
            if (permissionProbe && timedOutProbes) --timedOutProbes;
            releaseThread(threadId);
          }
        }
      }
      async function changePermissions(mode) {
        if (!ownPermissions()) throw new Error(translate('这个会话不能更改权限。'));
        if (!Object.hasOwn(PERMISSIONS, mode)) throw new Error(translate('无效的权限选项。'));
        const request = { cwd: wireCwd, ephemeral: true, approvalsReviewer: 'user', ...PERMISSIONS[mode] };
        if (request.sandbox === 'workspace-write' && windowsLocal() && !startedWritable) assertSandbox(request.sandbox, null, place(), 'change');
        let target, sent = false, updating = false, waiting, timer;
        try {
          target = await permissionsTarget(request);
          assertOpen();
          assertSandbox(request.sandbox, target.sandbox, place(), 'change');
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
          const failure = permissionsFailure(error, sent || updating && error.uncertain === true);
          if (failure !== error) failure.message = translate(failure.message);
          throw failure;
        }
      }
      // /status and /usage are read-only observations for the owner's popup: no conversation item, no input receipt, no turn and no place in the send
      // queue, so a message sent right after never waits for these reads. The answer travels in the return value only: neither the snapshot nor a
      // replay can show it again, and repeated queries never fill the input limit.
      async function observe(input, name) {
        await changingOptions;
        if (!rpc || closed || !['idle', 'running', 'waiting'].includes(state)) throw new Error('session_unavailable');
        if (input.images?.length) throw new Error(translate('命令不能附带图片。'));
        if (input.text.trim().slice(name.length + 1).trim()) throw new Error(translate('这个命令不接受参数。'));
        const values = await Promise.allSettled([readAccount(true), readLimits()]); assertOpen();
        const [account, limits] = values.map(value => value.status === 'fulfilled' ? value.value : null);
        const errors = values.flatMap((value, index) => value.status === 'rejected' ? [[['account/read', 'account/rateLimits/read'][index], value.reason]] : []);
        const options = { ...optionsSnapshot(), fast: spec.fast ?? null, ...permissionsField() };
        const local = { command: name, ...statusPanel({ options, thread: threadResponse || {}, cwd: wireCwd, usage: currentUsage, account, limits, errors }, translate) };
        return { clientMessageId: input.clientMessageId, status: 'consumed', local };
      }
      async function localCommand(id, text, name) {
        const argument = name ? text.slice(name.length + 1).trim() : text.slice(1).trim();
        if (state !== 'idle') throw new Error(translate('请等待当前任务结束后再运行命令。'));
        if (name === 'compact' && argument) throw new Error(translate('这个命令不接受参数。'));
        if (!name && !argument) throw new Error(translate('请输入要运行的命令。'));
        const entry = receipts.get(id); turnEntries.add(entry);
        clientMessageId = id; origin = 'user'; manualCommand = name || 'shell';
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
        }
      }
      // The owner switched this session's mode after its thread opened, in either direction: the app-server is retired and the same
      // thread resumed, which is the only moment Codex takes the own-agents limits. The history stays as the stream already holds
      // it, and messages sent meanwhile wait behind changingOptions. A turn still running is the caller's to stop first.
      function applyMode() {
        const task = changingOptions.catch(() => {}).then(async () => {
          if (closed || !rpc || agentsOff === ownAgentsOff(spec) || spec.kind === 'ssh') return;
          if (active) throw new Error('turn_active');
          reconnecting = reopening = true;
          try {
            requests?.cancelAll(); rpc.close();
            // A server that did not stop may still hold the thread: no second one opens it, and the session says it lost its connection.
            try { await stopChild(child, { onTreeStopFailure }); }
            catch (error) { if (!closed) setState('disconnected', 'process_stop_timeout'); throw error; }
            finally { child.dispose?.(); child = null; rpc = null; }
            permissionProbe = null; permissionEvidence = null; timedOutProbes = 0; reconnecting = false;
            events.forgetChildren();
            assertOpen();
            await open(true, { providerSessionId: events.binding.providerSessionId });
          } finally { reconnecting = reopening = false; }
        });
        changingOptions = task.catch(() => {});
        return task;
      }
      async function stopTurn() {
        if (closed || !rpc) return;
        const turnId = active && events.binding.turnId;
        requests.cancelAll({ resume: true });
        if (turnId) await rpc.request('turn/interrupt', { threadId: events.binding.providerSessionId, turnId });
      }
      // A plain stop also covers the inputs sent before it that Codex has not answered: the turn an unanswered turn/start names is stopped
      // by that ID, and send refuses an input not yet written and a refused steer. keepQueue stops only the current turn.
      async function interrupt(options) {
        if (closed || !rpc) return;
        if (options?.keepQueue !== true) {
          ++stops;
          if (!active && startingTurn) await startingTurn.promise;
        }
        return stopTurn();
      }
      // Only an explicit close publishes stopped: the pane consumes it as a request to forget automatic restore.
      async function shutdown(failure) {
        if (closed) return;
        closed = true; threadKnown(); settingsSeen?.(); connectionAbort.abort();
        stoppingTurn?.reject(new Error('session_closed'));
        if (!failure) setState('stopping');
        requests?.cancelAll();
        releaseTurnInputs(turnEntries);
        if (active && rpc && !stoppingTurn) {
          try { await rpc.request('turn/interrupt', { threadId: events.binding.providerSessionId, turnId: events.binding.turnId }, 250); } catch {}
        }
        rpc?.close();
        try { await stopChild(child, { onTreeStopFailure }); }
        finally {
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
        if (closed || !rpc) return Promise.resolve({ kind: 'none', source: null, observedAt: null });
        if (accountRead) return strict ? accountRead : accountRead.catch(() => ({ kind: 'unknown', source: 'codex-app-server account/read', observedAt: null }));
        const generation = accountGeneration;
        const task = rpc.request('account/read', { refreshToken: false }).then(value => {
          if (closed || generation !== accountGeneration) return { kind: 'unknown', source: null, observedAt: null };
          return accountConnection(value, now(), accountKey);
        });
        accountRead = task.finally(() => { if (generation === accountGeneration) accountRead = null; });
        return strict ? accountRead : accountRead.catch(() => ({ kind: 'unknown', source: 'codex-app-server account/read', observedAt: null }));
      }
      async function commands() {
        if (closed || !rpc) return [];
        const list = () => {
          const builtins = builtinCommands();
          return [...builtins, ...[...(skills?.values() || [])].filter(skill => !routingCommand(skill.name) && !unsupported.has(skill.name) && !builtins.some(command => command.name === '/' + skill.name))
            .map(skill => ({ name: '/' + skill.name, description: skill.description, source: 'skill', view: 'reading' }))];
        };
        if (skills && now() < skillsExpireAt) return list();
        if (skillsRead) return skillsRead;
        const generation = skillsGeneration;
        const task = rpc.request('skills/list', { cwds: [wireCwd], forceReload: false }).then(async result => {
          if (closed || generation !== skillsGeneration) return [];
          const next = new Map();
          for (const entry of result?.data || []) {
            if (typeof entry.cwd !== 'string' || (spec.kind === 'ssh' ? scopePathKey(entry.cwd) !== scopePathKey(wireCwd) : !sameDirectory(entry.cwd, wireCwd))) continue;
            if (closed || generation !== skillsGeneration) return [];
            for (const skill of Array.isArray(entry.skills) ? entry.skills : []) {
              if (next.size >= 300) break;
              // The owner's own skills are off in every thread Agentrix starts (agent-projection).
              if (skill.enabled !== true || hostSkill(skill) || !/^[\w][\w:.-]{0,159}$/.test(skill.name || '') || next.has(skill.name)
                || typeof skill.path !== 'string' || !path.isAbsolute(skill.path) || skill.path.length > 4096) continue;
              next.set(skill.name, { name: skill.name, path: skill.path, description: String(skill.description || '').slice(0, 1024) });
            }
          }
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
        // An SSH session's channel becomes its pane's once the pane's record is this session's (native-session/host.cjs).
        bindHost: () => bindRemote?.(),
        answer: (id, answer) => requests.answer(id, answer), cancel: id => requests.cancel(id),
        workerIntent: id => requests.workerIntent(id),
        snapshot: () => ({ ...events.snapshot(), state, requests: requests?.snapshot() || [] }), close: () => shutdown(),
        readLimits, readAccount, commands, models, runOptions, applyRouting, applyMode, activity: events.activity, tokenRate: events.tokenRate,
        shell: async (id, command) => {
          try { await send({ clientMessageId: id, text: '!' + command }); return { exitCode: null }; }
          catch (error) {
            if (error.uncertain) events.publish('item.upsert', { kind: 'command', status: 'unknown', content: { command, modelDelivery: 'unknown', output: null, exitCode: null } }, { itemId: `shell:${id}` });
            throw error;
          }
        },
        async canContinueInterrupted() {
          if (closed || active || state !== 'idle') return false;
          try {
            const page = await rpc.request('thread/turns/list', { threadId: events.binding.providerSessionId, limit: 1, sortDirection: 'desc', itemsView: 'notLoaded' });
            return !closed && !active && state === 'idle' && Array.isArray(page.data) && ['inProgress', 'interrupted'].includes(page.data[0]?.status);
          } catch (error) {
            if (!closed && !active) events.publish('error', { code: error.code === 'rpc_timeout' ? 'rpc_timeout' : 'auto_continue_failed',
              message: translate('无法确认上次任务的状态，请查看对话后继续。'), stage: 'auto_continue_check', retryable: false, willRetry: false });
            throw error;
          }
        },
        readUsage: async () => connected().request('account/usage/read', {}),
        history: async cursor => connected().request('thread/turns/list', { threadId: events.binding.providerSessionId, cursor: cursor || null, limit: 50, sortDirection: 'desc',
          itemsView: 'full' }, OPEN_DEADLINE),
        historyCursor: () => historyCursor, loadOlderHistory,
        get pid() { return child?.pid; }, get threadResponse() { return threadResponse; },
      };
    },
  };
}

module.exports = { createCodexRuntime, workerEnvironment, createRpc, stopProcess, replaceContextCwd, releaseTurnInputs,
  tierOfFast, fastFromTier, requestWithServiceTier, runGuard, ROLE_INSTRUCTIONS };
