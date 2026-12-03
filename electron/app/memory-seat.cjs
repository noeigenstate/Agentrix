const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { writeFileAtomic } = require('../atomic-write.cjs');
const { createServiceRunner, modelsMatch, normalizeTimestampMs } = require('../features/native-session/service-runner.cjs');
const { readJson: readNativeJson } = require('../features/native-session/storage.cjs');
const { adapters, adapterOf, defaultNativeAgent } = require('../features/cli-adapters/registry.cjs');
const { localModel } = require('../features/cli-adapters/registry.mjs');
const { createRpc, stopProcess, workerEnvironment } = require('../features/codex-app-server/index.cjs');
const { apiEnvironment } = require('../features/claude-sdk/index.cjs');
const { resolveClaudeExecutable } = require('../features/claude-sdk/executable.cjs');

const DEFAULT_PROJECT_DAILY_LIMIT = 10;
const DEFAULT_GLOBAL_DAILY_LIMIT = 30;
const MAX_DAILY_LIMIT = 100_000;
const MAX_STDERR_CHARS = 4000;
const MAX_STDOUT_BYTES = 2 * 1024 * 1024;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const LIMIT_CODES = new Set(['credits_required', 'spend_limit', 'credits_exhausted', 'account_limit', 'quota_exhausted']);
const CODEX_DENY_RESPONSES = Object.freeze({
  'item/commandExecution/requestApproval': { decision: 'decline' },
  'item/fileChange/requestApproval': { decision: 'decline' },
  'item/permissions/requestApproval': { permissions: {}, scope: 'turn' },
  'mcpServer/elicitation/request': { action: 'cancel', content: null, _meta: null },
  'item/tool/requestUserInput': { answers: {} },
});

const safeLocalModel = model => {
  try { return localModel(String(model || '')); }
  catch { return String(model || ''); }
};
const nonNegInt = value => Number.isSafeInteger(value) && value >= 0;
const validLimit = value => nonNegInt(value) && value <= MAX_DAILY_LIMIT;
const isPlainObject = value => !!value && typeof value === 'object' && !Array.isArray(value);

function localDateKey(ms) {
  const d = new Date(ms);
  const pad = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function emptyUsageState(date) {
  return { version: 1, date, global: 0, projects: {} };
}

function isValidUsageState(raw) {
  if (!isPlainObject(raw) || raw.version !== 1) return false;
  if (typeof raw.date !== 'string' || !DATE_RE.test(raw.date)) return false;
  if (!nonNegInt(raw.global) || !isPlainObject(raw.projects)) return false;
  return Object.values(raw.projects).every(nonNegInt);
}

function writeAtomicJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  writeFileAtomic(file, JSON.stringify(value));
}

function readUsageFile(usageFile, today, rebuildCorrupt) {
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(usageFile, 'utf8'));
  } catch (error) {
    if (error?.code === 'ENOENT') return { state: emptyUsageState(today), rebuilt: false };
    const fresh = emptyUsageState(today);
    if (rebuildCorrupt) { try { writeAtomicJson(usageFile, fresh); } catch {} }
    return { state: fresh, rebuilt: true };
  }
  if (!isValidUsageState(raw)) {
    const fresh = emptyUsageState(today);
    if (rebuildCorrupt) { try { writeAtomicJson(usageFile, fresh); } catch {} }
    return { state: fresh, rebuilt: true };
  }
  if (raw.date !== today) return { state: emptyUsageState(today), rebuilt: false };
  return { state: { version: 1, date: raw.date, global: raw.global, projects: { ...raw.projects } }, rebuilt: false };
}

function createDailyLimitStore({
  dataDir,
  now = Date.now,
  defaultProjectLimit = DEFAULT_PROJECT_DAILY_LIMIT,
  defaultGlobalLimit = DEFAULT_GLOBAL_DAILY_LIMIT,
} = {}) {
  const usageFile = path.join(dataDir, 'memory-seat-usage.json');
  const limitsFile = path.join(dataDir, 'memory-seat-limits.json');
  const defaults = { project: defaultProjectLimit, global: defaultGlobalLimit };

  function getLimits() {
    try {
      const raw = JSON.parse(fs.readFileSync(limitsFile, 'utf8'));
      if (!isPlainObject(raw)) return { ...defaults };
      return {
        project: validLimit(raw.project) ? raw.project : defaults.project,
        global: validLimit(raw.global) ? raw.global : defaults.global,
      };
    } catch {
      return { ...defaults };
    }
  }

  function setLimits(patch = {}) {
    if (!isPlainObject(patch)) throw new Error('invalid_daily_limits');
    const current = getLimits();
    const project = patch.project === undefined ? current.project : patch.project;
    const global = patch.global === undefined ? current.global : patch.global;
    if (!validLimit(project) || !validLimit(global)) throw new Error('invalid_daily_limits');
    writeAtomicJson(limitsFile, { version: 1, project, global });
    return { project, global };
  }

  function getUsage(projectId) {
    const { state } = readUsageFile(usageFile, localDateKey(now()), true);
    const project = typeof projectId === 'string' && projectId ? (state.projects[projectId] || 0) : 0;
    return { date: state.date, project, global: state.global };
  }

  function consume(projectId) {
    const { state } = readUsageFile(usageFile, localDateKey(now()), false);
    state.global += 1;
    if (typeof projectId === 'string' && projectId) {
      state.projects[projectId] = (state.projects[projectId] || 0) + 1;
    }
    writeAtomicJson(usageFile, state);
    return { date: state.date, project: projectId ? (state.projects[projectId] || 0) : 0, global: state.global };
  }

  return { usageFile, limitsFile, getLimits, setLimits, getUsage, consume };
}

function claudeSubscriptionEnv(baseEnv) {
  const clean = { ...(baseEnv || process.env) };
  for (const name of Object.keys(clean)) {
    if (/^(ANTHROPIC_API_KEY|AGENTRIX_(BOOTSTRAP|SESSION|CONTROL|CAPABILITY|EVENT))/i.test(name)) {
      delete clean[name];
    }
  }
  return clean;
}

function parseClaudeJsonOutput(stdout) {
  const trimmed = String(stdout || '').trim();
  if (!trimmed) return null;
  try {
    const whole = JSON.parse(trimmed);
    if (whole && typeof whole === 'object') return whole;
  } catch {}
  for (const line of trimmed.split(/\r?\n/).reverse()) {
    const part = line.trim();
    if (!part.startsWith('{')) continue;
    try {
      const parsed = JSON.parse(part);
      if (parsed && typeof parsed === 'object' && parsed.type === 'result') return parsed;
    } catch {}
  }
  return null;
}

function extractClaudeObservedModel(parsed) {
  const usageMap = parsed?.modelUsage;
  if (!isPlainObject(usageMap)) return null;
  return Object.keys(usageMap).find(name => name && name !== '<synthetic>') || null;
}

function runSpawnedProcess({ file, args, cwd, env, stdinText, signal, spawnProcess, stopChild }) {
  return new Promise(resolve => {
    let child, settled = false, stdout = '', stderr = '', stdoutOverflow = false;
    const finish = value => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', onAbort);
      resolve(value);
    };
    const onAbort = () => {
      void Promise.resolve().then(() => stopChild(child)).catch(() => {});
      finish({ aborted: true, stdout, stderr, exitCode: null });
    };
    if (signal?.aborted) { finish({ aborted: true, stdout, stderr, exitCode: null }); return; }
    try {
      child = spawnProcess(file, args, {
        cwd, env, windowsHide: true, shell: false,
        detached: process.platform !== 'win32',
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (error) {
      finish({ error, stdout, stderr, exitCode: null });
      return;
    }
    signal?.addEventListener('abort', onAbort, { once: true });
    child.stdin?.on('error', () => {});
    child.stdout?.on('data', chunk => {
      if (stdoutOverflow) return;
      stdout += chunk.toString('utf8');
      if (Buffer.byteLength(stdout) > MAX_STDOUT_BYTES) {
        stdoutOverflow = true;
        void Promise.resolve().then(() => stopChild(child)).catch(() => {});
        finish({ error: Object.assign(new Error('stdout_limit_exceeded'), { code: 'stdout_limit_exceeded' }), stdout, stderr, exitCode: null });
      }
    });
    child.stderr?.on('data', chunk => {
      stderr = (stderr + chunk.toString('utf8')).slice(-MAX_STDERR_CHARS);
    });
    child.once('error', error => finish({ error, stdout, stderr, exitCode: null }));
    child.once('close', exitCode => finish({ exitCode, stdout, stderr }));
    if (child.stdin) {
      try { child.stdin.end(stdinText); } catch {}
    }
  });
}

function buildClaudeEnv(deps, spec, billingPath) {
  if (billingPath !== 'api') return { ok: true, env: claudeSubscriptionEnv(spec.env || process.env) };
  let key = null;
  try {
    key = deps.readClaudeApiKey ? deps.readClaudeApiKey() : deps.getClaudeRuntime?.()?.credentials?.read?.();
  } catch (error) {
    return { ok: false, error: Object.assign(new Error(error?.message || 'no_key'), { code: 'no_key' }) };
  }
  if (!key) return { ok: false, error: Object.assign(new Error('no_key'), { code: 'no_key' }), detail: 'no_api_key' };
  return { ok: true, env: apiEnvironment(spec.env || process.env, key, 'dispatch') };
}

function createClaudeMemoryProvider(deps, billingPath) {
  const spawnProcess = deps.spawnProcess || spawn;
  const stopChild = deps.stopChild || stopProcess;
  const resolveClaude = deps.resolveClaudeExecutable || (() => resolveClaudeExecutable({ locator: deps.getClaudeLocator?.() }));

  return async ({ spec, prompt, signal }) => {
    let file;
    try { file = await resolveClaude({ env: spec.env || process.env }); }
    catch (error) { return { ok: false, error, detail: error?.message || 'native_cli_required' }; }
    if (!file) return { ok: false, error: Object.assign(new Error('native_cli_required'), { code: 'native_cli_required' }) };

    const envRes = buildClaudeEnv(deps, spec, billingPath);
    if (!envRes.ok) return envRes;

    const args = Array.isArray(spec.cliArgs) && spec.cliArgs.length ? spec.cliArgs : [
      '-p', ...(billingPath === 'api' ? ['--bare'] : []), '--no-session-persistence', '--tools', '',
      '--strict-mcp-config', '--disable-slash-commands', '--permission-mode', 'plan', '--permission-prompts', 'none',
      '--output-format', 'json', '--model', safeLocalModel(spec.model),
    ];
    const run = await runSpawnedProcess({ file, args, cwd: spec.cwd, env: envRes.env, stdinText: prompt, signal, spawnProcess, stopChild });
    if (run.aborted) return { ok: false, error: Object.assign(new Error('aborted'), { code: 'aborted' }) };
    if (run.error) return { ok: false, error: run.error, detail: run.stderr || run.error.message };

    const parsed = parseClaudeJsonOutput(run.stdout);
    if (run.exitCode !== 0 || !parsed || parsed.is_error === true) {
      const detail = [
        ...(Array.isArray(parsed?.errors) ? parsed.errors : []),
        typeof parsed?.result === 'string' ? parsed.result : '',
        run.stderr,
      ].filter(Boolean).join(' | ');
      return { ok: false, error: new Error(detail || `claude_exit_${run.exitCode}`), detail: detail || `exit_${run.exitCode}` };
    }

    const rawUsage = parsed.usage || {};
    return {
      ok: true,
      text: typeof parsed.result === 'string' ? parsed.result : '',
      observedModel: extractClaudeObservedModel(parsed),
      billingPath,
      usage: {
        inputTokens: rawUsage.input_tokens ?? null,
        cachedTokens: rawUsage.cache_read_input_tokens ?? null,
        outputTokens: rawUsage.output_tokens ?? null,
        reportedCostUsd: billingPath === 'api' && typeof parsed.total_cost_usd === 'number' ? parsed.total_cost_usd : null,
        durationMs: typeof parsed.duration_ms === 'number' ? parsed.duration_ms : null,
      },
    };
  };
}

function codexTurnError(turn, stderr) {
  const info = turn?.error?.codexErrorInfo;
  const code = typeof info === 'string' ? info : (info && Object.keys(info)[0]) || turn?.error?.code || 'launch_failed';
  const message = turn?.error?.message || stderr || code;
  const resetsAtMs = normalizeTimestampMs(turn?.error?.resetsAtMs ?? turn?.error?.resetsAt);
  return { ok: false, error: Object.assign(new Error(message), { code, resetsAtMs }), detail: message };
}

function createCodexCollector(getRpc, turnDone) {
  const texts = new Map();
  let effectiveModel = null, observedModel = null, usageRaw = null;
  return {
    setEffectiveModel: value => { if (typeof value === 'string') effectiveModel = value; },
    onRequest(message) {
      const rpc = getRpc();
      if (!rpc) return;
      if (Object.hasOwn(CODEX_DENY_RESPONSES, message.method)) rpc.respond(message.id, CODEX_DENY_RESPONSES[message.method]);
      else rpc.reject(message.id);
    },
    onNotification(method, params = {}) {
      if (method === 'thread/settings/updated' && typeof params.threadSettings?.model === 'string') {
        effectiveModel = params.threadSettings.model;
      } else if (method === 'item/agentMessage/delta' && typeof params.delta === 'string') {
        const id = params.itemId || 'default';
        texts.set(id, (texts.get(id) || '') + params.delta);
      } else if (method === 'item/completed' && params.item?.type === 'agentMessage' && typeof params.item.text === 'string') {
        texts.set(params.item.id || 'default', params.item.text);
      } else if (method === 'thread/tokenUsage/updated' && params.tokenUsage?.last) {
        const last = params.tokenUsage.last;
        usageRaw = {
          inputTokens: last.inputTokens ?? last.input_tokens ?? null,
          cachedTokens: last.cachedInputTokens ?? last.cached_input_tokens ?? null,
          outputTokens: last.outputTokens ?? last.output_tokens ?? null,
        };
      } else if (method === 'turn/completed') {
        if (typeof params.turn?.model === 'string') observedModel = params.turn.model;
        turnDone.resolve({ type: 'completed', turn: params.turn });
      }
    },
    onDisconnect(reason) { turnDone.resolve({ type: 'disconnected', reason }); },
    snapshot: () => ({ text: [...texts.values()].join(''), effectiveModel, observedModel, usageRaw }),
  };
}

function createCodexMemoryProvider(deps) {
  const spawnProcess = deps.spawnProcess || spawn;
  const stopChild = deps.stopChild || stopProcess;
  const rpcFactory = deps.createRpc || createRpc;
  const buildEnv = deps.workerEnvironment || workerEnvironment;

  return async ({ spec, prompt, systemPrompt, timeoutMs, signal }) => {
    const env = buildEnv(spec.env || process.env);
    const resolveCodex = deps.resolveCodexExecutable || deps.getCodexExecutable?.();
    const file = typeof resolveCodex === 'function' ? await resolveCodex(env) : null;
    if (!file) return { ok: false, error: Object.assign(new Error('codex_cli_required'), { code: 'codex_cli_required' }) };
    if (signal?.aborted) return { ok: false, error: Object.assign(new Error('aborted'), { code: 'aborted' }) };

    let child, rpc, stderr = '';
    const turnDone = Promise.withResolvers();
    const collector = createCodexCollector(() => rpc, turnDone);
    const initTimeout = Math.max(1000, Math.min(timeoutMs || 120_000, 120_000));
    const openTimeout = Math.max(1000, Math.min(timeoutMs || 60_000, 60_000));
    const onAbort = () => {
      turnDone.resolve({ type: 'aborted' });
      rpc?.close();
      void Promise.resolve().then(() => stopChild(child)).catch(() => {});
    };

    try {
      child = spawnProcess(file, ['app-server', '--listen', 'stdio://'], {
        cwd: spec.cwd, env, windowsHide: true, shell: false,
        detached: process.platform !== 'win32',
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      child.stderr?.on('data', chunk => { stderr = (stderr + chunk.toString('utf8')).slice(-MAX_STDERR_CHARS); });
      signal?.addEventListener('abort', onAbort, { once: true });
      rpc = rpcFactory(child, {
        timeout: openTimeout,
        onRequest: collector.onRequest,
        onNotification: collector.onNotification,
        onDisconnect: collector.onDisconnect,
      });

      await rpc.request('initialize', { clientInfo: { name: 'agentrix-memory', version: '1.0.0' }, capabilities: { experimentalApi: true } }, initTimeout);
      rpc.notify('initialized');

      const requestedModel = safeLocalModel(spec.model);
      const started = await rpc.request('thread/start', {
        cwd: spec.cwd, model: requestedModel, ephemeral: true, sandbox: 'read-only',
        approvalPolicy: 'never', approvalsReviewer: 'user',
        ...(spec.fast ? { serviceTier: 'fast' } : {}),
        config: {
          ...(spec.effort && spec.effort !== 'default' ? { model_reasoning_effort: spec.effort } : {}),
          ...(systemPrompt ? { developer_instructions: systemPrompt } : {}),
          mcp_servers: {},
        },
      }, openTimeout);
      if (started?.sandbox?.type && started.sandbox.type !== 'readOnly') {
        return { ok: false, error: Object.assign(new Error('sandbox_mismatch'), { code: 'sandbox_mismatch' }) };
      }
      collector.setEffectiveModel(started?.model);
      const preSnap = collector.snapshot();
      if (preSnap.effectiveModel && !modelsMatch(spec.model, preSnap.effectiveModel, spec.effort)) {
        return { ok: true, text: '', modelSwapped: { to: preSnap.effectiveModel, reason: 'effective_model_mismatch' } };
      }

      await rpc.request('turn/start', {
        threadId: started.thread.id,
        input: [{ type: 'text', text: prompt, text_elements: [] }],
        model: requestedModel,
        ...(spec.effort && spec.effort !== 'default' ? { effort: spec.effort } : {}),
        ...(spec.fast ? { serviceTier: 'fast' } : {}),
      }, openTimeout);

      const outcome = await turnDone.promise;
      if (outcome.type === 'aborted') return { ok: false, error: Object.assign(new Error('aborted'), { code: 'aborted' }) };
      if (outcome.type === 'disconnected') return { ok: false, error: new Error(stderr || outcome.reason || 'disconnected'), detail: stderr || outcome.reason };
      if (outcome.turn?.status !== 'completed') return codexTurnError(outcome.turn, stderr);

      const snap = collector.snapshot();
      const modelSwapped = snap.effectiveModel && !modelsMatch(spec.model, snap.effectiveModel, spec.effort)
        ? { to: snap.effectiveModel, reason: 'effective_model_mismatch' } : null;
      return { ok: true, text: snap.text, observedModel: snap.observedModel, modelSwapped, usage: snap.usageRaw };
    } catch (error) {
      return { ok: false, error, detail: stderr || error?.serverMessage || error?.message };
    } finally {
      signal?.removeEventListener('abort', onAbort);
      rpc?.close();
      try { await stopChild(child); } catch {}
    }
  };
}

const hasDualBilling = (resolveAdapter, agent) => resolveAdapter(agent)?.manifest?.usage?.apiSpend === true;
const usesClaudeApi = (resolveAdapter, agent) => resolveAdapter(agent)?.nativePolicy?.usesClaudeAvailability === true;
const ACCOUNT_FALLBACKS = Object.freeze({
  'claude-sdk': deps => deps.getClaudeAccounts?.()?.account ?? null,
  'codex-app-server': deps => [...(deps.getCodexAccounts?.()?.entries?.values?.() || [])][0]?.value ?? null,
});

function createAgyMemoryProvider(deps) {
  let factoryPromise = null;
  const resolveAdapter = deps.adapterOf || adapterOf;
  const listAdapters = deps.adapters || adapters;
  const getAdapter = () => {
    const id = listAdapters().find(item => item.nativePolicy?.transport === 'agy-acp')?.manifest?.id;
    return id ? resolveAdapter(id) : null;
  };
  const loadFactory = () => {
    if (typeof deps.loadAgyRuntime === 'function') return Promise.resolve().then(() => deps.loadAgyRuntime());
    return factoryPromise ||= Promise.resolve().then(() => getAdapter().native.load()).catch(error => {
      factoryPromise = null;
      throw error;
    });
  };

  return {
    async create(spec, emit) {
      const createRuntime = await loadFactory();
      const adapter = getAdapter();
      const extra = adapter?.nativePolicy?.ownerContext?.({ ...spec, roleServer: null }, adapter) || {};
      const runtime = createRuntime({
        dataDir: deps.dataDir,
        clientVersion: deps.clientVersion || '0.0.0',
        ...(deps.agyRuntimeOptions || {}),
      });
      return runtime.create({ ...spec, ...extra, roleServer: null, mcpServers: [] }, emit);
    },
  };
}

function isQuotaCurrentlyExhausted(quota, now) {
  if (!isPlainObject(quota)) return false;
  if (quota.exhausted === true) {
    const reset = normalizeTimestampMs(quota.resetsAtMs ?? quota.resetsAt);
    return reset === null || reset > now;
  }
  if (quota.ordinaryUsageAllowed === false) return true;
  if (quota.notice?.code && LIMIT_CODES.has(quota.notice.code)) {
    const reset = normalizeTimestampMs(quota.notice.resetsAtMs ?? quota.notice.resetsAt);
    return reset === null || reset > now;
  }
  for (const bucket of Object.values(quota.limitsById || {})) {
    for (const slot of [bucket?.primary, bucket?.secondary]) {
      if (!slot || !Number.isFinite(slot.usedPercent) || slot.usedPercent < 100) continue;
      const reset = normalizeTimestampMs(slot.resetsAtMs ?? slot.resetsAt);
      if (reset === null || reset > now) return true;
    }
  }
  return false;
}

function readClaudeApiFacts(claudeRuntime, projectId) {
  try {
    const facts = claudeRuntime?.facts?.(projectId || '') || [];
    return {
      keyFact: facts.find(item => item?.name === 'key') || null,
      limitFact: facts.find(item => item?.name === 'limit') || null,
    };
  } catch {
    return { keyFact: null, limitFact: null };
  }
}

function readAccountFromSnapshot(account) {
  if (!isPlainObject(account)) return null;
  const conn = account.connection;
  if (conn?.kind === 'none' && Number.isFinite(conn.observedAt)) return { loggedIn: false, connectionKind: 'none' };
  if (account.reason === 'auth_required') return { loggedIn: false, connectionKind: 'none' };
  if (conn?.kind === 'subscription' || conn?.kind === 'api') {
    return { loggedIn: true, billingPath: conn.kind, connectionKind: conn.kind };
  }
  if (Array.isArray(account.limits) && account.limits.length > 0) {
    return { loggedIn: true, billingPath: 'subscription', connectionKind: 'subscription' };
  }
  return null;
}

function createStateReaders(deps) {
  const resolveAdapter = deps.adapterOf || adapterOf;
  const getInstallState = agent => {
    try {
      const state = deps.getAgents?.()?.getState?.()?.[agent];
      return isPlainObject(state) ? state : null;
    } catch { return null; }
  };

  const getModelCatalog = agent => {
    try {
      const catalog = deps.getRouting?.()?.modelCatalog;
      const refreshedAt = catalog?.timestamps?.()?.[agent] ?? null;
      if (!Number.isFinite(refreshedAt) || refreshedAt <= 0) return null;
      const models = (catalog.rows?.() || []).filter(row => row?.family === agent);
      return models.length ? { refreshedAt, models } : null;
    } catch { return null; }
  };

  const getAccountState = (agent, { projectId, billingPath } = {}) => {
    try {
      if (usesClaudeApi(resolveAdapter, agent) && billingPath === 'api') {
        const runtime = deps.getClaudeRuntime?.();
        const status = runtime?.credentials?.status?.();
        if (!status && !runtime) return null;
        const { keyFact } = readClaudeApiFacts(runtime, projectId);
        const invalid = keyFact && ['invalid_key', 'key_forbidden'].includes(keyFact.reason);
        return {
          ...(typeof status?.saved === 'boolean' ? { hasApiKey: status.saved } : {}),
          ...(invalid ? { apiKeyValid: false } : {}),
          billingPath: 'api',
        };
      }
      const snapshot = deps.getProjectAccounts?.()?.snapshot?.(projectId);
      const transport = resolveAdapter(agent)?.nativePolicy?.transport;
      const account = snapshot?.[agent] || ACCOUNT_FALLBACKS[transport]?.(deps) || null;
      return readAccountFromSnapshot(account);
    } catch { return null; }
  };

  const getQuotaState = (agent, { projectId, billingPath } = {}) => {
    try {
      if (usesClaudeApi(resolveAdapter, agent) && billingPath === 'api') {
        const { limitFact } = readClaudeApiFacts(deps.getClaudeRuntime?.(), projectId);
        if (limitFact && ['credits_exhausted', 'account_limit'].includes(limitFact.reason)) {
          return { exhausted: true, reason: limitFact.reason, resetsAtMs: null };
        }
        return null;
      }
      const limits = deps.readSubscriptionLimits?.(projectId)?.[agent];
      return isPlainObject(limits) ? limits : null;
    } catch { return null; }
  };

  return { getInstallState, getModelCatalog, getAccountState, getQuotaState };
}

function observeAgentsInstall(seen, onCliInstalled, state, listAdapters) {
  if (!isPlainObject(state)) return;
  for (const { manifest: { id: agent } } of listAdapters()) {
    const info = state[agent];
    if (!isPlainObject(info)) continue;
    const ready = info.installed === true && info.reason !== 'too_old' && info.status !== 'too_old';
    const sig = ready ? `ok:${info.version || ''}:${info.fileShown || info.file || ''}` : `bad:${info.reason || info.status || 'missing'}`;
    const prev = seen.get(agent);
    seen.set(agent, sig);
    if (ready && prev !== sig) onCliInstalled(agent);
  }
}

function observeCatalogTimestamps(seen, onCatalogRefreshed, timestamps) {
  if (!isPlainObject(timestamps)) return;
  for (const [agent, at] of Object.entries(timestamps)) {
    if (!Number.isFinite(at) || at <= 0) continue;
    const prev = seen.get(agent);
    seen.set(agent, at);
    if (prev === undefined || at > prev) onCatalogRefreshed(agent);
  }
}

function observeConnectionState(seen, onAuthRecovered, resolveAdapter, agent, connection, billingPath) {
  if (!agent || !isPlainObject(connection)) return;
  const key = `${agent}:${billingPath || 'default'}`;
  const loggedIn = connection.kind === 'subscription' || connection.kind === 'api';
  const prev = seen.get(key);
  seen.set(key, loggedIn ? connection.kind : 'none');
  if (loggedIn && prev !== connection.kind) {
    onAuthRecovered(agent, hasDualBilling(resolveAdapter, agent) ? (billingPath || connection.kind) : undefined);
  }
}

function observeQuotaState(seen, onQuotaRecovered, resolveAdapter, now, agent, limits, billingPath) {
  if (!agent || !isPlainObject(limits)) return;
  const key = `${agent}:${billingPath || 'default'}`;
  const exhausted = isQuotaCurrentlyExhausted(limits, now());
  const at = Number.isFinite(limits.observedAtMs) ? limits.observedAtMs : now();
  const prev = seen.get(key);
  seen.set(key, { at, exhausted });
  const hasReading = limits.state === 'ready' || limits.ordinaryUsageAllowed === true || Object.keys(limits.limitsById || {}).length > 0;
  if (!exhausted && hasReading && (!prev || prev.exhausted || at > prev.at)) {
    onQuotaRecovered(agent, hasDualBilling(resolveAdapter, agent) ? billingPath : undefined);
  }
}

function watchClaudeApiRuntime(claudeRuntime, apiAgent, onAuthRecovered, onQuotaRecovered) {
  if (typeof claudeRuntime.credentials?.save === 'function' && !claudeRuntime.credentials._memorySeatWrapped) {
    const originalSave = claudeRuntime.credentials.save.bind(claudeRuntime.credentials);
    claudeRuntime.credentials.save = key => {
      const result = originalSave(key);
      onAuthRecovered(apiAgent, 'api');
      onQuotaRecovered(apiAgent, 'api');
      return result;
    };
    claudeRuntime.credentials._memorySeatWrapped = true;
  }
  let keyOkPrev = null, limitedPrev = false;
  const check = () => {
    const saved = claudeRuntime.credentials?.status?.()?.saved === true;
    const { keyFact, limitFact } = readClaudeApiFacts(claudeRuntime, '');
    const keyOk = saved && !(keyFact && ['invalid_key', 'key_forbidden', 'no_key'].includes(keyFact.reason));
    const limited = !!(limitFact && ['credits_exhausted', 'account_limit'].includes(limitFact.reason));
    if (keyOk && keyOkPrev !== true) onAuthRecovered(apiAgent, 'api');
    if (saved && !limited && limitedPrev) onQuotaRecovered(apiAgent, 'api');
    keyOkPrev = keyOk;
    limitedPrev = limited;
  };
  check();
  return claudeRuntime.onAvailabilityChange?.(check) || null;
}

function createCooldownObserver({
  clearCooldown, now, readSubscriptionLimits, getProjectAccounts,
  resolveAdapter = adapterOf, listAdapters = adapters,
}) {
  const seen = { install: new Map(), catalog: new Map(), auth: new Map(), quota: new Map() };
  let claudeUnsub = null;

  const onCliInstalled = agent => { if (agent) clearCooldown({ agent, reason: 'not_installed' }); };
  const onAuthRecovered = (agent, billingPath) => {
    if (agent) clearCooldown({ agent, ...(billingPath ? { billingPath } : {}), reason: 'not_logged_in' });
  };
  const onCatalogRefreshed = agent => { if (agent) clearCooldown({ agent, reason: 'model_unavailable' }); };
  const onQuotaRecovered = (agent, billingPath) => {
    if (agent) clearCooldown({ agent, ...(billingPath ? { billingPath } : {}), reason: 'quota_exhausted' });
  };

  const observeAgentsState = state => observeAgentsInstall(seen.install, onCliInstalled, state, listAdapters);
  const observeCatalog = timestamps => observeCatalogTimestamps(seen.catalog, onCatalogRefreshed, timestamps);
  const observeConnection = (agent, conn, bp) => observeConnectionState(seen.auth, onAuthRecovered, resolveAdapter, agent, conn, bp);
  const observeQuota = (agent, limits, bp) => observeQuotaState(seen.quota, onQuotaRecovered, resolveAdapter, now, agent, limits, bp);

  const observeClaudeRuntime = claudeRuntime => {
    claudeUnsub?.();
    claudeUnsub = null;
    if (!claudeRuntime) return;
    const apiAgent = listAdapters().find(item => item.nativePolicy?.usesClaudeAvailability)?.manifest?.id || defaultNativeAgent;
    claudeUnsub = watchClaudeApiRuntime(claudeRuntime, apiAgent, onAuthRecovered, onQuotaRecovered);
  };

  const observeNativeEvent = event => {
    if (!event || event.replay || !event.provider) return;
    const agent = event.provider;
    if (event.type === 'limits.updated') {
      const bp = ['api', 'subscription'].includes(event.payload?.billingRoute) ? event.payload.billingRoute : undefined;
      observeQuota(agent, event.payload, bp);
      if (event.payload?.state === 'ready') observeConnection(agent, { kind: bp || 'subscription', observedAt: event.payload.observedAtMs ?? now() }, bp);
    } else if (event.type === 'turn.completed' && event.payload?.status === 'completed') {
      const apiNative = resolveAdapter(agent)?.nativePolicy?.path === 'api';
      onAuthRecovered(agent, apiNative ? 'api' : undefined);
      if (apiNative) onQuotaRecovered(agent, 'api');
    }
  };

  const observeUsageSnapshot = projectId => {
    const accounts = getProjectAccounts?.()?.snapshot?.(projectId) || {};
    const limits = readSubscriptionLimits?.(projectId) || {};
    for (const { manifest: { id: agent } } of listAdapters()) {
      const bp = hasDualBilling(resolveAdapter, agent) ? 'subscription' : undefined;
      if (accounts[agent]?.connection) observeConnection(agent, accounts[agent].connection, bp);
      if (limits[agent]) observeQuota(agent, limits[agent], bp);
    }
  };
  // The app shell hands every message it sends the window here; the seat alone knows which one reports a usage
  // change (sent by the dispatch intake and the native usage reader), so the shell stays unaware of that message.
  const observeWindowMessage = (channel, payload) => {
    if (channel === 'agents:usage-changed') observeUsageSnapshot(payload?.projectId);
  };

  return {
    onCliInstalled, onAuthRecovered, onCatalogRefreshed, onQuotaRecovered,
    observeAgentsState, observeCatalog, observeConnection, observeQuota,
    observeClaudeRuntime, observeNativeEvent, observeUsageSnapshot, observeWindowMessage,
    dispose() { claudeUnsub?.(); claudeUnsub = null; },
  };
}

function createMemorySeat(deps = {}) {
  const now = deps.now || Date.now;
  const dataDir = deps.dataDir;
  const dailyLimit = createDailyLimitStore({
    dataDir, now,
    defaultProjectLimit: deps.defaultProjectLimit,
    defaultGlobalLimit: deps.defaultGlobalLimit,
  });
  const agyBackgroundDir = deps.agyBackgroundDir || path.resolve(dataDir, 'agy', 'memory-service');
  const nativeSettingsFile = path.join(dataDir, 'native-session', 'settings.json');
  const readers = createStateReaders(deps);

  const providers = {
    codex: deps.providers?.codex || createCodexMemoryProvider(deps),
    agy: deps.providers?.agy || createAgyMemoryProvider(deps),
    claudeApi: deps.providers?.claudeApi || createClaudeMemoryProvider(deps, 'api'),
    claudeSubscription: deps.providers?.claudeSubscription || createClaudeMemoryProvider(deps, 'subscription'),
  };

  const runner = createServiceRunner({
    now, timers: deps.timers, dataDir, agyBackgroundDir, providers, dailyLimit,
    getMemorySeat: projectId => deps.getRouting?.()?.memorySeat?.(projectId) ?? null,
    getSettings: () => deps.getNativeSessions?.()?.getSettings?.() || readNativeJson(nativeSettingsFile, { claudePath: 'api-then-terminal' }),
    getEnv: () => (typeof deps.getEnv === 'function' ? deps.getEnv() : deps.env || process.env),
    getInstallState: deps.getInstallState || readers.getInstallState,
    getModelCatalog: deps.getModelCatalog || readers.getModelCatalog,
    getAccountState: deps.getAccountState || readers.getAccountState,
    getQuotaState: deps.getQuotaState || readers.getQuotaState,
  });

  const observer = createCooldownObserver({
    clearCooldown: runner.clearCooldown, now,
    readSubscriptionLimits: deps.readSubscriptionLimits,
    getProjectAccounts: deps.getProjectAccounts,
    resolveAdapter: deps.adapterOf || adapterOf,
    listAdapters: deps.adapters || adapters,
  });

  return {
    ...runner, ...observer, agyBackgroundDir, dailyLimit,
    getDailyLimits: dailyLimit.getLimits,
    setDailyLimits: dailyLimit.setLimits,
    getDailyUsage: dailyLimit.getUsage,
  };
}

module.exports = {
  DEFAULT_PROJECT_DAILY_LIMIT,
  DEFAULT_GLOBAL_DAILY_LIMIT,
  createDailyLimitStore,
  createCodexMemoryProvider,
  createClaudeMemoryProvider,
  createAgyMemoryProvider,
  createMemorySeat,
};
