const { spawn } = require('node:child_process');
const fs = require('node:fs/promises');
const path = require('node:path');
const { createRpc, SILENCE_DEADLINE } = require('../../shared/stdio-rpc.cjs');
const { workerLocalModel: localModel, workerModelKey, ROLE_MCP_TOOLS } = require('../cli-adapters/workers.cjs');
const { cliEnvironment, supportedExecutable } = require('./locator.cjs');
const { prepareProfile, profileHooks } = require('./profile.cjs');

const SESSION_ID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const ROLE_SERVER = 'agentrix_role';
const ROLE_TOOLS = new Set(ROLE_MCP_TOOLS.map(name => `mcp_${ROLE_SERVER}_${name}`));
const errorWithCode = (code, message = code) => Object.assign(new Error(message), { code });
const config = (options, id) => Array.isArray(options) ? options.find(option => option?.id === id) : undefined;
const TRANSPORT = 'agy-acp';
const modelKey = model => model ? workerModelKey(model, 'agy') : null;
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

function fallbackNotice(fallback) {
  if (!fallback) return null;
  if (fallback.kind === 'model') {
    return fallback.current
      ? `原来的模型 ${fallback.requested} 已不可用，当前继续使用 ${fallback.current}。`
      : `原来的模型 ${fallback.requested} 已不可用，已保留对话当前的模型。`;
  }
  return fallback.current
    ? `原来的思考强度 ${fallback.requested} 已不可用，当前继续使用 ${fallback.current}。`
    : `原来的思考强度 ${fallback.requested} 已不可用，已保留对话当前的思考强度。`;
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
function createConnection({ spawnProcess = spawn, resolveExecutable = supportedExecutable, stopChild = stopLocalProcess, onTreeStopFailure, launchRemote,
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
    return { ...launched, rpc, pid: child.pid, close: () => stop ??= Promise.resolve().then(stopProcess),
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
    throw errorWithCode('agy_role_server_conflict', 'The project MCP server agentrix_role conflicts with Agentrix role tools.');
  }
  return { hooks, mcp: names.length > 0 };
}

async function initialize(peer, version = '0.0.0') {
  const result = await backendSend(peer, 'initialize', { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: 'Agentrix', title: 'Agentrix', version } });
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
  return { ...result, sessionId: id };
}

async function setConfig(peer, sessionId, configId, value) {
  const send = peer.backendRequest ? peer.backendRequest : (method, params) => peer.request(method, params);
  const response = await send('session/set_config_option', { sessionId, configId, value });
  if (!Array.isArray(response?.configOptions) || config(response.configOptions, configId)?.currentValue !== value)
    throw errorWithCode('agy_config_mismatch');
  return response.configOptions;
}

async function configure(peer, session, spec, hooks = {}) {
  const { applied, resumed = false, onFallback } = typeof hooks === 'function' ? { applied: hooks } : hooks;
  let options = session.configOptions, fallback = null;
  const select = async (id, value) => {
    options = await setConfig(peer, session.sessionId, id, value);
    applied?.(options);
  };
  const applyChoice = async (id, value, kind) => {
    const option = config(options, id);
    if (option?.currentValue === value) return;
    const note = () => {
      const current = option?.currentValue ? choiceLabel(option, option.currentValue) : null;
      fallback ||= { kind, requested: value, current };
    };
    if (resumed && !choiceAvailable(option, value)) { note(); return; }
    try { await select(id, value); }
    catch (error) {
      if (resumed && isConfigRejection(error)) { note(); return; }
      throw error;
    }
  };
  const model = spec.model && localModel(spec.model);
  const previousModel = config(options, 'model')?.currentValue;
  if (model && model !== 'default') await applyChoice('model', model, 'model');
  const effort = config(options, 'thought_level');
  if (effort?.options?.length && spec.effort) {
    if (spec.effort !== 'default' || choiceAvailable(effort, 'default')) await applyChoice('thought_level', spec.effort, 'effort');
    // With only concrete levels, selecting the model supplies its default. A change of model already did that.
    else if ((resumed || applied) && !fallback && previousModel && (!model || model === previousModel))
      await select('model', previousModel);
  }
  const mode = config(options, 'mode');
  if (mode && mode.currentValue !== 'default') {
    await select('mode', 'default');
    if (config(options, 'mode')?.currentValue !== 'default') throw errorWithCode('agy_config_mismatch');
  }
  if (fallback) onFallback?.(fallbackNotice(fallback), fallback);
  return options;
}

function effectiveOptions(options) {
  const appliedEffort = config(options, 'thought_level');
  return { model: modelKey(config(options, 'model')?.currentValue), effort: appliedEffort?.options?.length ? appliedEffort.currentValue : null, fast: false };
}

module.exports = {
  SESSION_ID, ROLE_SERVER, ROLE_TOOLS, TRANSPORT, errorWithCode, config, modelKey, isSessionNotFound, createConnection, projectExtensions,
  initialize, openSession, setConfig, configure, effectiveOptions, stopLocalProcess,
};
