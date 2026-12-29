const fs = require('node:fs/promises');
const path = require('node:path');
const { createRpc, SILENCE_DEADLINE } = require('../../shared/stdio-rpc.cjs');
const { workerLocalModel: localModel, workerModelKey, ROLE_MCP_TOOLS } = require('../cli-adapters/workers.cjs');
const { cliEnvironment, supportedExecutable } = require('./locator.cjs');
const { prepareProfile, profileHooks } = require('./profile.cjs');

// Only the app's main process starts an agy without a launcher of its caller's: the helper that serves an SSH role brings its own.
const loadOwnProcesses = () => require(path.join(__dirname, '../agents/own-processes.cjs'));
const spawnOwned = (...args) => loadOwnProcesses().spawnOwned(...args);

const SESSION_ID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const ROLE_SERVER = 'agentrix_role';
const ROLE_TOOLS = new Set(ROLE_MCP_TOOLS.map(name => `mcp_${ROLE_SERVER}_${name}`));
const errorWithCode = (code, message = code) => Object.assign(new Error(message), { code });
const config = (options, id) => Array.isArray(options) ? options.find(option => option?.id === id) : undefined;
const TRANSPORT = 'agy-acp';
const modelKey = model => model ? workerModelKey(model, 'agy') : null;
// One spelling for a depth, as in the model list. A connection remembers how the program spelled each depth in its last settings.
const depthName = depth => typeof depth === 'string' ? depth.trim().toLowerCase() : '';
const listedDepths = new WeakMap();
const NOT_SESSION_MISSING = /\b(?:dir(?:ectory)?|folder|path|file|cwd|command|binary|executable|model)\b[\s\S]{0,20}\bnot found\b/i;
const SESSION_NOT_FOUND = new RegExp([
  String.raw`\b(?:session|conversation|thread|chat|resource)\b[\s\S]{0,40}\b(?:not found|missing|does not exist|doesn't exist|no longer exists|deleted)\b`,
  String.raw`\b(?:no such|cannot find (?:the )?|unknown) (?:session|conversation|thread)\b`,
  String.raw`^\s*not found\s*$`,
].join('|'), 'i');
const isConfigRejection = error => error?.code === 'agy_config_mismatch'
  || (error?.message === 'rpc_rejected' && error?.code !== 'agy_auth_required');
const choiceOf = (option, value) => option?.options?.find(item => item?.value === value);
const choiceAvailable = (option, value) => !!option && (!Array.isArray(option.options) || !!choiceOf(option, value));
const choiceLabel = (option, value) => choiceOf(option, value)?.name || value;
const backendSend = (peer, method, params) => peer.backendRequest
  ? peer.backendRequest(method, params)
  : peer.request(method, params, SILENCE_DEADLINE);

function isSessionNotFound(error) {
  if (error?.message !== 'rpc_rejected' || error?.code === 'agy_auth_required') return false;
  const text = error.serverMessage || '';
  if (NOT_SESSION_MISSING.test(text)) return false;
  return error.code === -32002 || SESSION_NOT_FOUND.test(text);
}

// The settings an answer names, with their depths by depthName. ACP lists a depth as { value } or by its bare name.
function readSettings(peer, options) {
  if (!Array.isArray(options)) return options;
  const listed = new Map(), depths = new Map(), thinking = config(options, 'thought_level');
  listedDepths.set(peer.rpc ?? peer, listed);
  if (!thinking) return options;
  for (const option of Array.isArray(thinking.options) ? thinking.options : []) {
    const spelled = option?.value ?? option, value = depthName(spelled);
    if (!value || depths.has(value) && spelled !== value) continue;
    listed.set(value, spelled);
    depths.set(value, { ...(typeof option === 'object' && option), value });
  }
  const current = depthName(thinking.currentValue);
  if (current && !listed.has(current)) listed.set(current, thinking.currentValue);
  const row = { ...thinking, ...(current && { currentValue: current }), ...(Array.isArray(thinking.options) && { options: [...depths.values()] }) };
  return options.map(option => option === thinking ? row : option);
}

const chosen = value => value && value !== 'default' ? value : null;

// How the chosen model or depth differs from what the program confirmed or, once a reply showed it (`seen`), really ran.
// `refused`: the choices a resume could not apply, which differ even when the program does not say what it kept.
function routeGap({ declared, effective }, seen, refused, options) {
  const requested = chosen(declared.model && localModel(declared.model)), effort = chosen(depthName(declared.effort));
  const runs = { model: seen.model ?? effective.model, effort: seen.effort ?? effective.effort };
  const model = refused.has('model') || !!requested && !!runs.model && runs.model !== modelKey(requested);
  const depth = refused.has('effort') || !!effort && !!runs.effort && runs.effort !== effort;
  if (!model && !depth) return null;
  // Each difference has its own reason. A choice a resume could not apply is told last by the fallback, the one the window shows.
  const reasons = [depth && 'effort_mismatch', model && 'model_mismatch', refused.size && 'model_fallback'].filter(Boolean);
  const row = config(options, 'model'), named = key => row?.options?.find(item => modelKey(item?.value) === key)?.name || key;
  const observed = model && seen.model || depth && seen.effort;
  if (observed || model && depth) {
    const label = (name, level) => [name && named(name), depth && level].filter(Boolean).join(' · ');
    return { reasons, notice: `设置的是 ${label(requested && modelKey(requested), effort)}，实际运行的是 ${label(runs.model, runs.effort) || '未知'}。` };
  }
  const [what, wanted, current] = model ? ['模型', requested, runs.model && named(runs.model)]
    : ['思考强度', effort, runs.effort && choiceLabel(config(options, 'thought_level'), runs.effort)];
  return { reasons, notice: `原来的${what} ${wanted} 已不可用，${current ? `当前继续使用 ${current}` : `已保留对话当前的${what}`}。` };
}

// A broken Codex installation must not prevent agy from loading. If the tree helper itself cannot load,
// stop the child directly and report the lost tree stop, as the helper does on a failed tree command.
function stopLocalProcess(child, options) {
  let stop;
  try { stop = require('../codex-app-server/index.cjs').stopProcess; }
  catch {
    if (child.exitCode == null && child.signalCode == null) {
      child.kill('SIGKILL');
      options?.onTreeStopFailure?.(new Error('process_tree_stop_unavailable'));
    }
    return;
  }
  return stop(child, options);
}

// agy answers its startup calls only once its backend has started and signed in (about five seconds for agy 1.5.21 before
// any reply, more on a slow network), and session/load first replays the whole conversation as notifications. Handshake,
// open/load and startup configuration calls (backendRequest) use the shared silence deadline, not the short 8s deadline.
function createConnection({ spawnProcess = spawnOwned, resolveExecutable = supportedExecutable, stopChild = stopLocalProcess, onTreeStopFailure, launchRemote,
  silenceMs = SILENCE_DEADLINE.silenceMs } = {}) {
  async function launchLocal({ profile, serverDataFolder = false, cwd, env = process.env, checkOpen }, leadBootstrap) {
    // Without --gemini-dir agy reads the owner's ~/.gemini. An SSH role (`serverDataFolder`) uses agy's own folder there, where
    // its sign-in is, as the server's lead does; its sub-agents are stopped by turns.cjs stopOwnAgent.
    if (!profile && !serverDataFolder) throw errorWithCode('agy_profile_required');
    const file = await resolveExecutable(env);
    if (!file) throw errorWithCode('agy_cli_required');
    if (profile) await prepareProfile(profile, profileHooks());
    checkOpen?.();
    return { cwd, child: spawnProcess(file, ['acp', ...(profile ? ['--gemini-dir', profile] : [])], {
      cwd, env: cliEnvironment(env, { AGENTRIX_LEAD_BOOTSTRAP: leadBootstrap }), stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, detached: process.platform !== 'win32',
    }) };
  }
  return async ({ spec, purpose, signal, rpcTimeoutMs, onMessage, onProcess, onRequest, onNotification, onDisconnect, onDropped, ...local }) => {
    const remote = spec?.kind === 'ssh';
    // Only a lead has a mode: every other session's own sub-agents stay off (profile.cjs).
    const launched = remote ? await launchRemote(spec, { signal, readOnly: purpose !== 'session', purpose })
      : await launchLocal(local, spec?.owner === 'gui' && spec.bootstrapFile || '');
    const { child } = launched;
    onProcess?.(child);
    const rpc = createRpc(child, { jsonrpc: true, timeout: rpcTimeoutMs, onMessage, onRequest, onNotification, onDisconnect, onDropped,
      errorDetails: error => error.code === -32000 && /auth|log.?in|sign.?in/i.test(error.message || '') ? { code: 'agy_auth_required' } : {} });
    const stopProcess = async () => {
      rpc.close();
      if (remote) {
        try { await child.stop(); }
        finally { child.dispose(); }
      } else await stopChild(child, { onTreeStopFailure });
    };
    if (remote) {
      const abort = () => child.dispose();
      signal?.addEventListener('abort', abort, { once: true });
      if (signal?.aborted) abort();
      try { await child.opened; }
      catch (error) { rpc.close(); child.dispose(); throw error; }
      finally { signal?.removeEventListener('abort', abort); }
    }
    let stop;
    // A local stop that failed is tried again by the next close.
    const close = () => stop ??= Promise.resolve().then(stopProcess).catch(error => { if (!remote) stop = null; throw error; });
    // After `keep` what a local agy started outlives it, until `endKept`.
    const keep = () => loadOwnProcesses().keepOwned(child), endKept = () => loadOwnProcesses().endOwned(child);
    return { ...launched, rpc, pid: child.pid, close, keep, endKept,
      backendRequest: (method, params) => rpc.request(method, params, { ...SILENCE_DEADLINE, silenceMs }) };
  };
}

async function projectExtensions(cwd) {
  const folder = path.join(cwd, '.agents');
  const hooks = await fs.stat(path.join(folder, 'hooks.json')).then(stat => stat.isFile(), () => false);
  let names = [];
  try {
    const config = JSON.parse((await fs.readFile(path.join(folder, 'mcp_config.json'), 'utf8')).replace(/^\uFEFF/, ''));
    if (config?.mcpServers && typeof config.mcpServers === 'object' && !Array.isArray(config.mcpServers)) names = Object.keys(config.mcpServers);
  } catch { /* The CLI handles unreadable or invalid project configuration. */ }
  if (names.some(name => name.toLowerCase() === ROLE_SERVER)) {
    throw errorWithCode('agy_role_server_conflict', 'The project MCP server agentrix_role conflicts with Kapelo role tools.');
  }
  return { hooks, mcp: names.length > 0 };
}

// forms: the session has an owner who can fill one in (requests.cjs openForm). agy asks its questions in the chat otherwise.
async function initialize(peer, version = '0.0.0', { forms = false } = {}) {
  const clientCapabilities = forms ? { elicitation: { form: {} } } : {};
  const result = await backendSend(peer, 'initialize', { protocolVersion: 1, clientCapabilities, clientInfo: { name: 'Agentrix', title: 'Agentrix', version } });
  if (result?.protocolVersion !== 1) throw errorWithCode('agy_unsupported_protocol');
  return result;
}

async function openSession(connection, spec, resumed = false) {
  const sessionId = resumed ? spec.providerSessionId : null;
  if (resumed && !SESSION_ID.test(sessionId)) throw errorWithCode('agy_invalid_session');
  const params = { cwd: spec.cwd, mcpServers: spec.mcpServers ?? [] };
  if (resumed) params.sessionId = sessionId;
  else if (spec._meta) params._meta = spec._meta;
  const method = !resumed ? 'session/new' : spec.owner === 'gui' ? 'session/load' : 'session/resume';
  let result;
  try { result = await connection.backendRequest(method, params); }
  catch (error) {
    if (resumed && isSessionNotFound(error)) {
      throw Object.assign(errorWithCode('agy_session_not_found', error.serverMessage || 'agy_session_not_found'),
        { serverMessage: error.serverMessage, cause: error });
    }
    throw error;
  }
  const id = result?.sessionId ?? sessionId;
  if (!SESSION_ID.test(id) || resumed && id !== sessionId) throw errorWithCode('agy_invalid_session');
  return { ...result, configOptions: readSettings(connection, result?.configOptions), sessionId: id };
}

async function setConfig(peer, sessionId, configId, value) {
  const send = peer.backendRequest ? peer.backendRequest : (method, params) => peer.request(method, params);
  const depth = configId === 'thought_level' && depthName(value);
  const sent = depth && listedDepths.get(peer.rpc ?? peer)?.get(depth) || value;
  const response = await send('session/set_config_option', { sessionId, configId, value: sent });
  const options = Array.isArray(response?.configOptions) ? readSettings(peer, response.configOptions) : null;
  // The settings a differing answer names are the ones the program is on now.
  if (config(options, configId)?.currentValue !== (depth || value)) throw Object.assign(errorWithCode('agy_config_mismatch'), options && { configOptions: options });
  return options;
}

async function configure(peer, session, spec, hooks = {}) {
  const { applied, resumed = false, onFallback } = typeof hooks === 'function' ? { applied: hooks } : hooks;
  let options = session.configOptions, refused = false;
  const select = async (id, value) => {
    try { options = await setConfig(peer, session.sessionId, id, value); }
    catch (error) {
      if (error.configOptions) { options = error.configOptions; applied?.(options); }
      throw error;
    }
    applied?.(options);
  };
  const applyChoice = async (id, value, kind) => {
    const option = config(options, id);
    if (option?.currentValue === value) return;
    const note = () => { refused = true; onFallback?.(kind); };
    if (resumed && !choiceAvailable(option, value)) return note();
    try { await select(id, value); }
    catch (error) {
      if (resumed && isConfigRejection(error)) return note();
      throw error;
    }
  };
  const model = spec.model && localModel(spec.model);
  const previousModel = config(options, 'model')?.currentValue;
  if (model && model !== 'default') await applyChoice('model', model, 'model');
  const effort = config(options, 'thought_level'), depth = depthName(spec.effort), listed = !!effort?.options?.length;
  if (depth === 'default' && !(listed && choiceAvailable(effort, 'default'))) {
    // Without a default among the levels, selecting the model supplies it. A change of model already did that.
    // Where no levels are named, only a live change takes back a depth in use.
    if ((applied ? listed || chosen(effort?.currentValue) : resumed && listed) && !refused && previousModel && (!model || model === previousModel))
      await select('model', previousModel);
  } else if (listed && depth) await applyChoice('thought_level', depth, 'effort');
  else if (depth && effort?.currentValue !== depth && !config(options, 'model')?.currentValue?.toLowerCase().endsWith('-' + depth)) {
    // No depths were named: the program itself takes the chosen one, or it is told as not applied. A live change is refused with
    // the code that keeps the session open on the settings in use.
    try { await select('thought_level', depth); }
    catch (error) {
      if (!isConfigRejection(error)) throw error;
      if (applied) throw Object.assign(errorWithCode('agy_invalid_effort'), { cause: error });
      onFallback?.('effort');
    }
  }
  const mode = config(options, 'mode');
  if (mode && mode.currentValue !== 'default') {
    await select('mode', 'default');
    if (config(options, 'mode')?.currentValue !== 'default') throw errorWithCode('agy_config_mismatch');
  }
  return options;
}

// A program that names no levels still says the depth it is on; its bare 'default' names none.
function effectiveOptions(options) {
  const thinking = config(options, 'thought_level');
  const effort = thinking?.options?.length ? thinking.currentValue : chosen(thinking?.currentValue);
  return { model: modelKey(config(options, 'model')?.currentValue), effort, fast: false };
}

module.exports = {
  SESSION_ID, ROLE_SERVER, ROLE_TOOLS, TRANSPORT, errorWithCode, config, modelKey, depthName, isConfigRejection, isSessionNotFound, createConnection, projectExtensions,
  initialize, openSession, setConfig, configure, effectiveOptions, routeGap, stopLocalProcess,
};
