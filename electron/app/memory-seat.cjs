const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { createServiceRunner, modelsMatch, normalizeTimestampMs, createStateReaders, createCooldownObserver } = require('../features/native-session/service-runner.cjs');
const { readJson: readNativeJson } = require('../features/native-session/storage.cjs');
const { adapters, adapterOf } = require('../features/cli-adapters/registry.cjs');
const { localModel } = require('../features/cli-adapters/registry.mjs');
const { createRpc, stopProcess, workerEnvironment, tierOfFast, fastFromTier, requestWithServiceTier } = require('../features/codex-app-server/index.cjs');
const { apiEnvironment } = require('../features/claude-sdk/index.cjs');
const { resolveClaudeExecutable } = require('../features/claude-sdk/executable.cjs');

const MAX_STDERR_CHARS = 4000;
const MAX_STDOUT_BYTES = 2 * 1024 * 1024;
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
const isPlainObject = value => !!value && typeof value === 'object' && !Array.isArray(value);

// Releases up to 1.6.12-beta.1 kept a per-day call count in these two files; nothing reads them any more.
function removeRetiredDailyLimitFiles(dataDir) {
  for (const name of ['memory-seat-usage.json', 'memory-seat-limits.json']) {
    try { fs.rmSync(path.join(dataDir, name), { force: true }); } catch {}
  }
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
      const { result: started, serviceTier } = await requestWithServiceTier(params => rpc.request('thread/start', params, openTimeout), {
        cwd: spec.cwd, model: requestedModel, ephemeral: true, sandbox: 'read-only',
        approvalPolicy: 'never', approvalsReviewer: 'user',
        serviceTier: tierOfFast(spec.fast),
        config: {
          ...(spec.effort && spec.effort !== 'default' ? { model_reasoning_effort: spec.effort } : {}),
          ...(systemPrompt ? { developer_instructions: systemPrompt } : {}),
          mcp_servers: {},
        },
      });
      if (started?.sandbox?.type && started.sandbox.type !== 'readOnly') {
        return { ok: false, error: Object.assign(new Error('sandbox_mismatch'), { code: 'sandbox_mismatch' }) };
      }
      collector.setEffectiveModel(started?.model);
      const preSnap = collector.snapshot();
      if (preSnap.effectiveModel && !modelsMatch(spec.model, preSnap.effectiveModel, spec.effort)) {
        return { ok: true, text: '', modelSwapped: { to: preSnap.effectiveModel, reason: 'effective_model_mismatch' } };
      }

      const { serviceTier: turnTier } = await requestWithServiceTier(params => rpc.request('turn/start', params, openTimeout), {
        threadId: started.thread.id,
        input: [{ type: 'text', text: prompt, text_elements: [] }],
        model: requestedModel,
        ...(spec.effort && spec.effort !== 'default' ? { effort: spec.effort } : {}),
        serviceTier: tierOfFast(fastFromTier(started?.serviceTier)) ?? serviceTier,
      });

      const outcome = await turnDone.promise;
      if (outcome.type === 'aborted') return { ok: false, error: Object.assign(new Error('aborted'), { code: 'aborted' }) };
      if (outcome.type === 'disconnected') return { ok: false, error: new Error(stderr || outcome.reason || 'disconnected'), detail: stderr || outcome.reason };
      if (outcome.turn?.status !== 'completed') return codexTurnError(outcome.turn, stderr);

      const snap = collector.snapshot();
      const modelSwapped = snap.effectiveModel && !modelsMatch(spec.model, snap.effectiveModel, spec.effort)
        ? { to: snap.effectiveModel, reason: 'effective_model_mismatch' } : null;
      return { ok: true, text: snap.text, observedModel: snap.observedModel, modelSwapped, fast: fastFromTier(turnTier), usage: snap.usageRaw };
    } catch (error) {
      return { ok: false, error, detail: stderr || error?.serverMessage || error?.message };
    } finally {
      signal?.removeEventListener('abort', onAbort);
      rpc?.close();
      try { await stopChild(child); } catch {}
    }
  };
}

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

function createMemorySeat(deps = {}) {
  const now = deps.now || Date.now;
  const dataDir = deps.dataDir;
  removeRetiredDailyLimitFiles(dataDir);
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
    now, timers: deps.timers, dataDir, agyBackgroundDir, providers, onAvailabilityChange: deps.onAvailabilityChange,
    getMemorySeat: projectId => deps.getRouting?.()?.memorySeat?.(projectId) ?? null,
    getSettings: () => deps.getNativeSessions?.()?.getSettings?.() || readNativeJson(nativeSettingsFile, { claudePath: 'api-then-terminal' }),
    getEnv: () => (typeof deps.getEnv === 'function' ? deps.getEnv() : deps.env || process.env),
    getInstallState: deps.getInstallState || readers.getInstallState,
    getModelCatalog: deps.getModelCatalog || readers.getModelCatalog,
    getAccountState: deps.getAccountState || readers.getAccountState,
    getQuotaState: deps.getQuotaState || readers.getQuotaState,
  });

  const observer = createCooldownObserver({
    clearCooldown: runner.clearCooldown, now, changed: deps.onAvailabilityChange,
    readSubscriptionLimits: deps.readSubscriptionLimits,
    getProjectAccounts: deps.getProjectAccounts,
    resolveAdapter: deps.adapterOf || adapterOf,
    listAdapters: deps.adapters || adapters,
  });

  return { ...runner, ...observer, agyBackgroundDir };
}

module.exports = {
  createCodexMemoryProvider,
  createClaudeMemoryProvider,
  createAgyMemoryProvider,
  createMemorySeat,
};
