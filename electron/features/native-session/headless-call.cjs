const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { adapterOf } = require('../cli-adapters/registry.cjs');
const { adapterOfModel, canonicalModelId, localModel } = require('../cli-adapters/registry.mjs');
const { READ_ONLY_MODE } = require('../claude-runtime/decide.cjs');

const UNREPORTED_MODEL = 'unreported';
const DEFAULT_TIMEOUT_MS = 120_000;
const BILLING_PROVIDER_SUFFIX = Object.freeze({ api: 'Api', subscription: 'Subscription' });

const hasDualBilling = agent => adapterOf(agent)?.manifest?.usage?.apiSpend === true;

const CODE_GROUPS = [
  ['timeout', new Set(['timeout', 'rpc_timeout', 'sdk_initialization_timeout', 'ETIMEDOUT'])],
  ['not_installed', new Set([
    'not_installed', 'ENOENT', 'codex_cli_required', 'unsupported_codex_version', 'agy_cli_required',
    'agy_cli_outdated', 'native_cli_required', 'native_cli_outdated', 'cli_too_old', 'cli_required', 'cli_outdated',
  ])],
  ['not_logged_in', new Set([
    'not_logged_in', 'unauthorized', 'unauthenticated', 'auth_required', 'authentication_failed',
    'authentication_error', 'codex_auth_required', 'agy_auth_required', 'no_key', 'invalid_key',
    'key_forbidden', 'billing_identity_mismatch',
  ])],
  ['quota_exhausted', new Set([
    'quota_exhausted', 'usageLimitExceeded', 'sessionBudgetExceeded', 'credits_exhausted',
    'credits_required', 'spend_limit', 'account_limit', 'billing_error', 'insufficient_quota',
  ])],
  ['rate_limited', new Set([
    'rate_limited', 'rateLimitExceeded', 'rate_limit', 'rate_limit_error', 'rapid_refill_breaker',
    'serverOverloaded', 'overloaded_error', 'too_many_requests',
  ])],
  ['model_unavailable', new Set([
    'model_unavailable', 'modelNotFound', 'model_not_found', 'agy_invalid_model',
    'agy_config_mismatch', 'model_fallback', 'model_rerouted',
  ])],
];

const TEXT_RULES = [
  ['timeout', /\b(?:timeout|timed\s*out)\b|超时/i],
  ['not_installed', /\b(?:not installed|command not found|cli_required|version\b.*too old)\b|未找到.*(?:程序|CLI|Claude Code)|版本过低/i],
  ['not_logged_in', /\b(?:not logged in|please log\s*in|sign\s*in|invalid api key|authentication failed|unauthorized)\b|请先登录|未登录|请先保存\s*API\s*密钥/i],
  ['quota_exhausted', /\b(?:credit balance is too low|credits? exhausted|usage limit|spend limit|quota exceeded|insufficient[_ ]quota)\b|额度已用完|用量已达上限|余额不足/i],
  ['rate_limited', /\b(?:rate[_ ]?limit|too many requests|overloaded|429)\b|请求过于频繁|受到限流/i],
  ['model_unavailable', /\b(?:model[_ ]?not[_ ]?found|unknown model|model\b.{0,30}\b(?:unavailable|not available|deprecated|unsupported))\b|找不到请求的模型|模型.*不可用/i],
];

const nonNegInt = value => Number.isSafeInteger(value) && value >= 0 ? value : null;
const nonNegNum = value => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
const isRealModelName = value => typeof value === 'string' && value.trim().length > 0
  && value.trim() !== '<synthetic>' && value.trim() !== UNREPORTED_MODEL;

function normalizeTimestampMs(value) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return null;
  return value < 1e12 ? Math.floor(value * 1000) : Math.floor(value);
}

function normalizeModelToken(name) {
  const trimmed = String(name || '').trim();
  if (!trimmed) return '';
  try { return localModel(canonicalModelId(trimmed)).toLowerCase(); }
  catch { return trimmed.toLowerCase(); }
}

function modelsMatch(requested, observed, effort = null) {
  if (!isRealModelName(requested) || !isRealModelName(observed)) return false;
  const req = normalizeModelToken(requested), obs = normalizeModelToken(observed);
  if (req === obs) return true;
  const manifest = adapterOfModel(req)?.manifest;
  if (manifest?.models?.aliases?.includes(req) && new RegExp(`^${manifest.id}-${req}(?:-|$)`).test(obs)) return true;
  if (obs.startsWith(`${req}-`) && /^\d{8}$/.test(obs.slice(req.length + 1))) return true;
  const effortMatch = /-(low|medium|high|xhigh)$/.exec(obs);
  if (effortMatch && (!effort || effort === 'default' || effortMatch[1] === effort)) {
    return obs.slice(0, -effortMatch[0].length) === req;
  }
  return false;
}

function extractResetsAtMs(error, extra = {}) {
  const candidates = [
    error?.resetsAtMs, error?.resetsAt, error?.limit?.resetsAtMs,
    extra.limitNotice?.resetsAtMs, extra.limitResetsAtMs,
  ];
  for (const value of candidates) {
    const ms = normalizeTimestampMs(value);
    if (ms !== null) return ms;
  }
  return null;
}

function classifyFailure(error, extra = {}) {
  if (extra.aborted) return { reason: 'aborted', detail: 'aborted', resetsAtMs: null };
  if (extra.timedOut) return { reason: 'timeout', detail: extra.detail || 'timeout', resetsAtMs: null };
  const codes = [
    error?.reason, error?.code, extra.terminalReason, extra.lastError?.code,
    extra.limitNotice?.code, extra.endReason,
  ].filter(value => typeof value === 'string' && value.length > 0);
  const text = [
    error?.message, error?.serverMessage, extra.terminalMessage,
    extra.lastError?.message, extra.detail, ...codes,
  ].filter(value => typeof value === 'string' && value.length > 0).join(' | ');
  const resetsAtMs = extractResetsAtMs(error, extra);
  const status = error?.status ?? error?.statusCode;
  if (error?.outdated === true) return { reason: 'not_installed', detail: text || 'cli_too_old', resetsAtMs };
  for (const [category, set] of CODE_GROUPS) {
    if (codes.some(code => set.has(code))) return { reason: category, detail: codes[0] || text || category, resetsAtMs };
  }
  if (status === 401 || status === 403) return { reason: 'not_logged_in', detail: text || `http_${status}`, resetsAtMs };
  if (status === 429 || status === 529) return { reason: 'rate_limited', detail: text || `http_${status}`, resetsAtMs };
  for (const [category, pattern] of TEXT_RULES) {
    if (pattern.test(text)) return { reason: category, detail: codes[0] || text.slice(0, 200), resetsAtMs, presenceEligible: false };
  }
  return { reason: 'launch_failed', detail: codes[0] || text.slice(0, 200) || 'launch_failed', resetsAtMs, presenceEligible: false };
}

function normalizeUsage(raw, durationMs) {
  const input = nonNegInt(raw?.inputTokens ?? raw?.input);
  const cached = nonNegInt(raw?.cachedTokens ?? raw?.cachedInput ?? raw?.cacheReadTokens);
  const output = nonNegInt(raw?.outputTokens ?? raw?.output);
  const micros = nonNegNum(raw?.costUsdMicros);
  const reportedCostUsd = nonNegNum(raw?.reportedCostUsd) ?? (micros !== null ? micros / 1e6 : null);
  return {
    inputTokens: input,
    cachedTokens: cached,
    outputTokens: output,
    reportedCostUsd,
    durationMs: nonNegInt(raw?.durationMs) ?? nonNegInt(durationMs) ?? 0,
  };
}

function resolveAgyDir({ agyBackgroundDir, dataDir, env, projectId, cwd }) {
  const configured = typeof agyBackgroundDir === 'function' ? agyBackgroundDir({ projectId, cwd }) : agyBackgroundDir;
  if (typeof configured === 'string' && configured.trim()) return path.resolve(configured.trim());
  const root = dataDir || env?.AGENTRIX_DATA_DIR;
  if (typeof root === 'string' && root.trim()) return path.resolve(root.trim(), 'agy', 'memory-service');
  return null;
}

const SPEC_BY_TRANSPORT = Object.freeze({
  'codex-app-server': ({ base }) => ({
    ...base,
    ephemeral: true,
    persistSession: false,
    permissions: 'read-only',
    sandbox: 'read-only',
    approvalPolicy: 'never',
    autoReset: false,
    allowAutoReset: false,
    mcpServers: [],
  }),
  'agy-acp': ({ base, deps, env, projectId, cwd }) => {
    const geminiDir = resolveAgyDir({ agyBackgroundDir: deps.agyBackgroundDir, dataDir: deps.dataDir, env, projectId, cwd });
    if (!geminiDir) throw Object.assign(new Error('agy_background_dir_required'), { code: 'agy_background_dir_required' });
    return {
      ...base,
      fast: false,
      geminiDir,
      mcpServers: [],
      allowModelFallback: false,
      decidePermission: () => 'service_read_only_denied',
    };
  },
  'claude-sdk': ({ base, candidate, billingPath }) => {
    const local = (() => { try { return localModel(candidate.model); } catch { return candidate.model; } })();
    const cliArgs = [
      '-p',
      ...(billingPath === 'api' ? ['--bare'] : []),
      '--no-session-persistence', '--tools', '',
      '--strict-mcp-config', '--disable-slash-commands',
      '--permission-mode', 'plan', '--permission-prompts', 'none',
      '--output-format', 'json', '--model', local,
      ...(candidate.effort && candidate.effort !== 'default' ? ['--effort', candidate.effort] : []),
      ...(base.context ? ['--system-prompt', base.context] : []),
    ];
    return {
      ...base,
      billingPath: billingPath || 'unknown',
      persistSession: false,
      noSessionPersistence: true,
      disallowedTools: ['*'],
      permission: READ_ONLY_MODE,
      mcpServers: null,
      cliArgs,
    };
  },
});

function buildProviderSpec(request, deps) {
  const { candidate, projectId, cwd, systemPrompt, billingPath, runtimeSessionId } = request;
  const env = deps.getEnv ? deps.getEnv(candidate.agent, { projectId, cwd, billingPath }) : (deps.env || {});
  const base = {
    agent: candidate.agent,
    owner: 'service',
    kind: 'local',
    runtimeSessionId,
    terminalId: `service-memory:${runtimeSessionId}`,
    projectId: projectId ?? null,
    cwd,
    model: candidate.model,
    effort: candidate.effort ?? null,
    fast: candidate.fast ?? false,
    context: typeof systemPrompt === 'string' ? systemPrompt : '',
    readOnly: true,
    allow: [],
    commands: false,
    tools: [],
    roleServer: null,
    env,
  };
  const transport = adapterOf(candidate.agent)?.nativePolicy?.transport;
  const builder = transport ? SPEC_BY_TRANSPORT[transport] : null;
  return builder ? builder({ base, candidate, billingPath, deps, env, projectId, cwd }) : { ...base, mcpServers: [] };
}

function createTurnCollector(spec, getRuntime) {
  const texts = new Map();
  let observedModel = null, modelSwapped = null, lastError = null, limitNotice = null, limitResetsAtMs = null;
  let usageRaw = null, settled = null, resolveTurn = null;
  const done = new Promise(resolve => { resolveTurn = resolve; });
  const finish = value => { if (!settled) { settled = value; resolveTurn(value); } };

  function handleLimits(payload) {
    if (payload?.notice) limitNotice = payload.notice;
    for (const group of Object.values(payload?.limitsById || {})) {
      for (const slot of [group?.primary, group?.secondary]) {
        if (slot && Number.isFinite(slot.usedPercent) && slot.usedPercent >= 100 && Number.isFinite(slot.resetsAtMs)) {
          limitResetsAtMs = limitResetsAtMs === null ? slot.resetsAtMs : Math.min(limitResetsAtMs, slot.resetsAtMs);
        }
      }
    }
  }

  function handleRouting(payload) {
    const observed = payload?.observed?.model;
    const effective = payload?.effective?.model;
    if (isRealModelName(observed)) observedModel = observed.trim();
    if (['model_fallback', 'model_rerouted'].includes(payload?.reason)) {
      modelSwapped = { to: observed || effective || 'unknown', reason: payload.reason };
    } else if (isRealModelName(effective) && !modelsMatch(spec.model, effective, spec.effort)) {
      modelSwapped = { to: effective.trim(), reason: payload?.reason || 'effective_model_mismatch' };
    }
  }

  function onEvent(event) {
    if (!event || event.replay) return;
    const { type, payload = {}, itemId } = event;
    if (type === 'request.opened' && payload.requestId) {
      Promise.resolve().then(() => getRuntime()?.answer?.(payload.requestId, { decision: 'deny' })).catch(() => {});
      return;
    }
    if (type === 'item.upsert' && payload.kind === 'agent-message' && typeof payload.content?.text === 'string') {
      texts.set(itemId || 'default', payload.content.text);
    } else if (type === 'item.delta' && payload.channel === 'text' && typeof payload.text === 'string') {
      const key = itemId || 'default';
      texts.set(key, (texts.get(key) || '') + payload.text);
    } else if (type === 'routing.updated') handleRouting(payload);
    else if (type === 'usage.updated') usageRaw = { ...(usageRaw || {}), ...(payload.round || payload), costUsdMicros: payload.costUsdMicros ?? usageRaw?.costUsdMicros ?? null };
    else if (type === 'limits.updated') handleLimits(payload);
    else if (type === 'error') lastError = payload;
    else if (type === 'turn.completed') {
      if (isRealModelName(payload.observedModel)) observedModel = payload.observedModel.trim();
      if (payload.tokens || payload.costUsdMicros != null || payload.durationMs != null) {
        usageRaw = {
          ...(usageRaw || {}),
          ...(payload.tokens || {}),
          costUsdMicros: payload.costUsdMicros ?? usageRaw?.costUsdMicros ?? null,
          durationMs: payload.durationMs ?? usageRaw?.durationMs ?? null,
        };
      }
      finish({ type: 'completed', payload });
    } else if (type === 'session.state' && ['failed', 'disconnected', 'stopped'].includes(payload.state)) {
      finish({ type: 'ended', state: payload.state, reason: payload.reason || payload.state });
    }
  }

  return {
    onEvent,
    done,
    state: () => ({
      text: [...texts.values()].join(''),
      observedModel,
      modelSwapped,
      lastError,
      limitNotice,
      limitResetsAtMs,
      usageRaw,
    }),
  };
}

function createAbortRace({ signal, timeoutMs, timers }) {
  const controller = new AbortController();
  let timedOut = false, aborted = false, timer = null, settleRace = null;
  const raced = new Promise(resolve => { settleRace = resolve; });
  const triggerAbort = () => {
    if (aborted || timedOut) return;
    aborted = true;
    controller.abort(new Error('aborted'));
    settleRace({ type: 'aborted' });
  };
  if (signal?.aborted) triggerAbort();
  else signal?.addEventListener('abort', triggerAbort, { once: true });
  if (!aborted && Number.isFinite(timeoutMs) && timeoutMs > 0) {
    timer = timers.setTimeout(() => {
      if (aborted || timedOut) return;
      timedOut = true;
      controller.abort(new Error('timeout'));
      settleRace({ type: 'timeout' });
    }, timeoutMs);
    timer?.unref?.();
  }
  return {
    signal: controller.signal,
    raced,
    isAborted: () => aborted || !!signal?.aborted,
    isTimedOut: () => timedOut,
    dispose() {
      if (timer !== null) timers.clearTimeout(timer);
      signal?.removeEventListener('abort', triggerAbort);
    },
  };
}

function finalizeSuccess({ spec, text, observedModel, modelSwapped, fast, usageRaw, billingPath, durationMs }) {
  const realObserved = isRealModelName(observedModel) ? observedModel.trim() : null;
  if (modelSwapped) {
    return {
      ok: false,
      reason: 'model_unavailable',
      detail: `model substituted: requested ${spec.model}, got ${modelSwapped.to} (${modelSwapped.reason})`,
      resetsAtMs: null,
      durationMs,
    };
  }
  if (realObserved && !modelsMatch(spec.model, realObserved, spec.effort)) {
    return {
      ok: false,
      reason: 'model_unavailable',
      detail: `model substituted: requested ${spec.model}, observed ${realObserved}`,
      resetsAtMs: null,
      durationMs,
    };
  }
  return {
    ok: true,
    text: typeof text === 'string' ? text : '',
    observedModel: realObserved ?? UNREPORTED_MODEL,
    ...(fast != null && { fast }),
    billingPath: ['api', 'subscription', 'unknown'].includes(billingPath) ? billingPath : 'unknown',
    usage: normalizeUsage(usageRaw, durationMs),
    durationMs,
  };
}

function raceStep(task, race) {
  const safe = Promise.resolve().then(task);
  safe.catch(() => {});
  return Promise.race([safe, race.raced]);
}

async function runRuntimeSession(provider, { spec, prompt, timeoutMs, billingPath, signal, now, timers }) {
  const startedAt = now();
  const race = createAbortRace({ signal, timeoutMs, timers });
  let runtime = null, closing = null, finished = false;
  const closeRuntime = (target = runtime) => {
    if (!target) return Promise.resolve();
    if (target === runtime) return closing ||= Promise.resolve().then(() => target.close?.()).catch(() => {});
    return Promise.resolve().then(() => target.close?.()).catch(() => {});
  };
  const cancelRuntime = () => {
    Promise.resolve().then(() => runtime?.interrupt?.()).catch(() => {});
    return closeRuntime();
  };
  const onRaceAbort = () => { void cancelRuntime(); };
  race.signal.addEventListener('abort', onRaceAbort, { once: true });
  const collector = createTurnCollector(spec, () => runtime);
  const elapsed = () => Math.max(0, now() - startedAt);
  const abortResult = () => ({
    ...classifyFailure(null, { aborted: race.isAborted(), timedOut: race.isTimedOut(), ...(race.isTimedOut() && { detail: `timeout after ${timeoutMs}ms` }) }),
    durationMs: elapsed(),
  });
  try {
    if (race.isAborted()) return abortResult();
    const created = Promise.resolve().then(() => provider.create(spec, collector.onEvent));
    created.then(rt => { if (finished && rt && rt !== runtime) void closeRuntime(rt); }, () => {});
    const candidate = await Promise.race([created, race.raced]);
    if (race.isAborted() || race.isTimedOut() || !candidate || candidate.type) {
      await cancelRuntime();
      return abortResult();
    }
    runtime = candidate;
    const startRes = await raceStep(() => runtime.start(spec), race);
    if (race.isAborted() || race.isTimedOut() || startRes?.type) { await cancelRuntime(); return abortResult(); }
    const sendRes = await raceStep(() => runtime.send({ clientMessageId: randomUUID(), text: prompt }), race);
    if (race.isAborted() || race.isTimedOut() || sendRes?.type) { await cancelRuntime(); return abortResult(); }
    if (sendRes?.status === 'rejected') {
      const snap = collector.state();
      return { ...classifyFailure(Object.assign(new Error(sendRes.reason || 'input_rejected'), { code: sendRes.reason }), snap), durationMs: elapsed() };
    }
    const outcome = await Promise.race([collector.done, race.raced]);
    const snap = collector.state();
    if (race.isAborted() || race.isTimedOut() || outcome?.type === 'aborted' || outcome?.type === 'timeout') {
      await cancelRuntime();
      return abortResult();
    }
    if (outcome?.payload?.status === 'unknown' && outcome.payload.terminalReason === 'end_turn') {
      return { ok: false, reason: 'unknown', detail: 'end_turn', durationMs: elapsed() };
    }
    if (outcome?.type === 'ended' || outcome?.payload?.status !== 'completed') {
      return {
        ...classifyFailure(null, {
          ...snap, terminalReason: outcome?.payload?.terminalReason,
          terminalMessage: outcome?.payload?.error || outcome?.payload?.message, endReason: outcome?.reason,
        }),
        durationMs: elapsed(),
      };
    }
    return finalizeSuccess({
      spec, text: snap.text, observedModel: snap.observedModel, modelSwapped: snap.modelSwapped,
      usageRaw: snap.usageRaw, billingPath, durationMs: elapsed(),
    });
  } catch (error) {
    const snap = collector.state();
    return {
      ...classifyFailure(error, { ...snap, aborted: race.isAborted(), timedOut: race.isTimedOut(), ...(race.isTimedOut() && { detail: `timeout after ${timeoutMs}ms` }) }),
      durationMs: elapsed(),
    };
  } finally {
    finished = true;
    race.signal.removeEventListener('abort', onRaceAbort);
    race.dispose();
    await closeRuntime();
  }
}

async function runDirectProvider(runner, { spec, prompt, systemPrompt, timeoutMs, billingPath, signal, now, timers }) {
  const startedAt = now();
  const race = createAbortRace({ signal, timeoutMs, timers });
  const elapsed = () => Math.max(0, now() - startedAt);
  try {
    if (race.isAborted()) return { ok: false, reason: 'aborted', detail: 'aborted', resetsAtMs: null, durationMs: elapsed() };
    const result = await raceStep(() => runner({ spec, prompt, systemPrompt, timeoutMs, signal: race.signal }), race);
    if (race.isAborted() || result?.type === 'aborted') {
      return { ok: false, reason: 'aborted', detail: 'aborted', resetsAtMs: null, durationMs: elapsed() };
    }
    if (race.isTimedOut() || result?.type === 'timeout') {
      return { ok: false, reason: 'timeout', detail: `timeout after ${timeoutMs}ms`, resetsAtMs: null, durationMs: elapsed() };
    }
    if (!result || result.ok === false) {
      return { ...classifyFailure(result?.error || result, { detail: result?.detail }), durationMs: elapsed() };
    }
    return finalizeSuccess({
      spec,
      text: result.text,
      observedModel: result.observedModel,
      modelSwapped: result.modelSwapped || null,
      fast: result.fast,
      usageRaw: result.usage,
      billingPath: result.billingPath || billingPath,
      durationMs: elapsed(),
    });
  } catch (error) {
    return {
      ...classifyFailure(error, { aborted: race.isAborted(), timedOut: race.isTimedOut(), ...(race.isTimedOut() && { detail: `timeout after ${timeoutMs}ms` }) }),
      durationMs: elapsed(),
    };
  } finally {
    race.dispose();
  }
}

function selectProvider(providers, agent, billingPath) {
  if (!providers) return null;
  const suffix = hasDualBilling(agent) ? BILLING_PROVIDER_SUFFIX[billingPath] : null;
  if (suffix && providers[`${agent}${suffix}`]) return providers[`${agent}${suffix}`];
  return providers[agent] || null;
}

function createHeadlessCaller(deps = {}) {
  const { providers = {}, now = Date.now, timers = globalThis } = deps;
  async function call({ candidate, projectId, cwd, prompt, systemPrompt = '', billingPath = 'unknown', timeoutMs = DEFAULT_TIMEOUT_MS, signal }) {
    const startedAt = now();
    const provider = selectProvider(providers, candidate.agent, billingPath);
    if (!provider) {
      return { ok: false, reason: 'launch_failed', detail: `provider_missing:${candidate.agent}`, resetsAtMs: null, durationMs: 0 };
    }
    let spec;
    try {
      spec = buildProviderSpec({
        candidate, projectId, cwd, systemPrompt, billingPath, runtimeSessionId: randomUUID(),
      }, deps);
    } catch (error) {
      return { ...classifyFailure(error), durationMs: Math.max(0, now() - startedAt) };
    }
    const callOptions = { spec, prompt, systemPrompt, timeoutMs, billingPath, signal, now, timers };
    if (typeof provider === 'function') return runDirectProvider(provider, callOptions);
    if (typeof provider.create === 'function') return runRuntimeSession(provider, callOptions);
    return { ok: false, reason: 'launch_failed', detail: `invalid_provider:${candidate.agent}`, resetsAtMs: null, durationMs: 0 };
  }
  return { call };
}

function quotaGroupFor(agent, model) {
  const fn = adapterOf(agent)?.manifest?.usage?.quotaGroup;
  return typeof fn === 'function' ? fn(model) : null;
}

module.exports = {
  UNREPORTED_MODEL,
  DEFAULT_TIMEOUT_MS,
  createHeadlessCaller,
  buildProviderSpec,
  classifyFailure,
  hasDualBilling,
  modelsMatch,
  normalizeTimestampMs,
  quotaGroupFor,
};
