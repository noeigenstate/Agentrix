const { canonicalModelId } = require('../cli-adapters/registry.mjs');
const {
  UNREPORTED_MODEL,
  DEFAULT_TIMEOUT_MS,
  createHeadlessCaller,
  hasDualBilling,
  modelsMatch,
  normalizeTimestampMs,
  quotaGroupFor,
} = require('./headless-call.cjs');

const MINUTE = 60_000;
const COOLDOWN_MS = Object.freeze({
  not_installed: 10 * MINUTE,
  not_logged_in: 15 * MINUTE,
  quota_exhausted: 30 * MINUTE,
  model_unavailable: 60 * MINUTE,
});
const ESCALATING_REASONS = new Set(['rate_limited', 'launch_failed', 'timeout']);
const ESCALATING_COOLDOWN_MS = Object.freeze([5 * MINUTE, 15 * MINUTE, 30 * MINUTE]);
const MAX_QUOTA_COOLDOWN_MS = 6 * 60 * MINUTE;
const OUTDATED_REASONS = new Set(['too_old', 'cli_too_old', 'outdated', 'agy_cli_outdated', 'unsupported_codex_version', 'native_cli_outdated']);
const LIMIT_NOTICE_CODES = new Set(['credits_required', 'spend_limit', 'credits_exhausted', 'account_limit', 'quota_exhausted']);

const safeCanonical = model => {
  try { return canonicalModelId(String(model || '')); }
  catch { return String(model || ''); }
};
const quotaScopeOf = (agent, model, billingPath) => (
  hasDualBilling(agent) ? (billingPath || 'api') : (quotaGroupFor(agent, model) || 'default')
);
const authScopeOf = (agent, billingPath) => (hasDualBilling(agent) ? (billingPath || 'api') : 'default');

function cooldownKeyFor(agent, model, billingPath, reason) {
  const canonical = safeCanonical(model);
  if (reason === 'not_installed') return `install:${agent}`;
  if (reason === 'not_logged_in') return `auth:${agent}:${authScopeOf(agent, billingPath)}`;
  if (reason === 'quota_exhausted') return `quota:${agent}:${quotaScopeOf(agent, canonical, billingPath)}`;
  if (reason === 'launch_failed') return `launch:${agent}`;
  if (reason === 'model_unavailable') return `model:${agent}:${canonical}`;
  if (reason === 'rate_limited') return `rate:${agent}:${canonical}`;
  if (reason === 'timeout') return `timeout:${agent}:${canonical}`;
  return `other:${agent}:${canonical}:${reason}`;
}

function candidateCooldownKeys(agent, model, billingPath) {
  return [
    cooldownKeyFor(agent, model, billingPath, 'not_installed'),
    cooldownKeyFor(agent, model, billingPath, 'not_logged_in'),
    cooldownKeyFor(agent, model, billingPath, 'quota_exhausted'),
    cooldownKeyFor(agent, model, billingPath, 'launch_failed'),
    cooldownKeyFor(agent, model, billingPath, 'model_unavailable'),
    cooldownKeyFor(agent, model, billingPath, 'rate_limited'),
    cooldownKeyFor(agent, model, billingPath, 'timeout'),
  ];
}

function createCooldownStore(now) {
  const entries = new Map();

  function activeFor(agent, model, billingPath) {
    const at = now();
    for (const key of candidateCooldownKeys(agent, model, billingPath)) {
      const entry = entries.get(key);
      if (entry && entry.until > at) return entry;
    }
    return null;
  }

  function record({ agent, model, billingPath, reason, resetsAtMs = null }) {
    if (reason === 'aborted') return null;
    const at = now();
    const canonical = safeCanonical(model);
    const key = cooldownKeyFor(agent, canonical, billingPath, reason);
    const prev = entries.get(key);
    let strikes = 1, until;
    if (ESCALATING_REASONS.has(reason)) {
      strikes = Math.min(ESCALATING_COOLDOWN_MS.length, (prev?.strikes || 0) + 1);
      until = at + ESCALATING_COOLDOWN_MS[strikes - 1];
    } else if (reason === 'quota_exhausted') {
      const reset = normalizeTimestampMs(resetsAtMs);
      until = reset && reset > at ? Math.min(reset, at + MAX_QUOTA_COOLDOWN_MS) : at + COOLDOWN_MS.quota_exhausted;
    } else {
      until = at + (COOLDOWN_MS[reason] ?? ESCALATING_COOLDOWN_MS[0]);
    }
    const entry = {
      key,
      agent,
      model: ['model_unavailable', 'rate_limited', 'timeout'].includes(reason) ? canonical : null,
      billingPath: hasDualBilling(agent) ? (billingPath || null) : null,
      reason,
      strikes,
      until,
      recordedAt: at,
    };
    entries.set(key, entry);
    return entry;
  }

  function clearSuccess(agent, model, billingPath) {
    for (const key of candidateCooldownKeys(agent, model, billingPath)) entries.delete(key);
  }

  function clear(filter = null) {
    if (!filter || typeof filter !== 'object' || !Object.keys(filter).length) {
      entries.clear();
      return;
    }
    const targetModel = filter.model ? safeCanonical(filter.model) : null;
    const reasonSet = filter.reasons ? new Set(filter.reasons) : filter.reason ? new Set([filter.reason]) : null;
    for (const [key, entry] of entries) {
      if (filter.agent && entry.agent !== filter.agent) continue;
      if (targetModel && entry.model !== targetModel) continue;
      if (filter.billingPath && entry.billingPath !== filter.billingPath) continue;
      if (reasonSet && !reasonSet.has(entry.reason)) continue;
      entries.delete(key);
    }
  }

  function snapshot() {
    const at = now();
    return [...entries.values()].filter(entry => entry.until > at).map(entry => ({ ...entry }));
  }

  return { activeFor, record, clearSuccess, clear, snapshot };
}

function checkInstall(state) {
  if (!state || typeof state !== 'object') return null;
  if (state.installed === false || state.status === 'missing') {
    return { reason: 'not_installed', detail: state.reason || 'not_installed' };
  }
  if (state.tooOld === true || state.status === 'too_old' || OUTDATED_REASONS.has(state.reason)) {
    return { reason: 'not_installed', detail: 'cli_too_old' };
  }
  return null;
}

function checkCatalog(catalog, model) {
  if (!catalog || typeof catalog !== 'object') return null;
  if (!Number.isFinite(catalog.refreshedAt) || catalog.refreshedAt <= 0) return null;
  if (!Array.isArray(catalog.models)) return null;
  const target = safeCanonical(model).toLowerCase();
  const found = catalog.models.some(item => {
    if (typeof item === 'string') return safeCanonical(item).toLowerCase() === target;
    if (!item || typeof item !== 'object') return false;
    if (item.listed === false || item.available === false) return false;
    if (typeof item.model === 'string' && safeCanonical(item.model).toLowerCase() === target) return true;
    return typeof item.alias === 'string' && item.alias.toLowerCase() === target;
  });
  return found ? null : { reason: 'model_unavailable', detail: 'not_in_catalog' };
}

function isQuotaExhausted(quota, { agent, model, now }) {
  if (!quota || typeof quota !== 'object') return null;
  if (quota.exhausted === true) {
    const reset = normalizeTimestampMs(quota.resetsAtMs ?? quota.resetsAt);
    if (reset === null || reset > now) return { reason: 'quota_exhausted', detail: quota.reason || 'quota_exhausted' };
    return null;
  }
  if (quota.exhausted === false) return null;
  if (quota.ordinaryUsageAllowed === false || LIMIT_NOTICE_CODES.has(quota.notice?.code)) {
    const reset = normalizeTimestampMs(quota.notice?.resetsAtMs ?? quota.notice?.resetsAt);
    if (reset === null || reset > now) return { reason: 'quota_exhausted', detail: quota.notice?.code || 'quota_exhausted' };
  }
  const byId = quota.limitsById;
  if (!byId || typeof byId !== 'object') return null;
  const group = quotaGroupFor(agent, model);
  const groups = group && Object.hasOwn(byId, group) ? [byId[group]] : Object.values(byId);
  for (const bucket of groups) {
    for (const slot of [bucket?.primary, bucket?.secondary]) {
      if (!slot || !Number.isFinite(slot.usedPercent) || slot.usedPercent < 100) continue;
      const reset = normalizeTimestampMs(slot.resetsAtMs ?? slot.resetsAt);
      if (reset === null || reset > now) return { reason: 'quota_exhausted', detail: 'quota_window_exhausted' };
    }
  }
  return null;
}

function checkAuthForPath(agent, account, billingPath) {
  if (!account || typeof account !== 'object') return null;
  if (hasDualBilling(agent)) {
    if (billingPath === 'api') {
      if (account.hasApiKey === false) return { reason: 'not_logged_in', detail: 'no_api_key' };
      if (account.apiKeyValid === false) return { reason: 'not_logged_in', detail: 'invalid_api_key' };
      return null;
    }
    if (account.loggedIn === false || account.connectionKind === 'none') {
      return { reason: 'not_logged_in', detail: 'not_logged_in' };
    }
    return null;
  }
  if (account.loggedIn === false || (account.connectionKind === 'none' && account.hasApiKey !== true)) {
    return { reason: 'not_logged_in', detail: 'not_logged_in' };
  }
  return null;
}

function emptyUsage(durationMs) {
  return { inputTokens: null, cachedTokens: null, outputTokens: null, reportedCostUsd: null, durationMs };
}

function buildReceipt({ chain, actual, fallbackIndex, attempts, usage, startedAt, endedAt, status }) {
  const first = Array.isArray(chain) && chain.length ? chain[0] : null;
  return {
    seat: 'memory',
    configuredPrimary: first ? { model: first.model, effort: first.effort ?? null, fast: first.fast === true } : null,
    actual,
    fallbackIndex,
    attempts,
    usage: usage || emptyUsage(Math.max(0, endedAt - startedAt)),
    startedAt,
    endedAt,
    status,
  };
}

async function safeRead(fn, ...args) {
  if (typeof fn !== 'function') return null;
  try { return await fn(...args); }
  catch { return null; }
}

async function checkDailyCap(dailyLimit, projectId) {
  if (!dailyLimit) return null;
  const limits = await safeRead(dailyLimit.getLimits, projectId);
  if (!limits || typeof limits !== 'object') return null;
  const projectLimit = limits.project, globalLimit = limits.global;
  if (projectLimit <= 0 || globalLimit <= 0) return { reason: 'daily_limit_reached', detail: 'limit_disabled' };
  const usage = (await safeRead(dailyLimit.getUsage, projectId)) || {};
  if (typeof projectLimit === 'number' && Number.isFinite(projectLimit) && (usage.project ?? 0) >= projectLimit) {
    return { reason: 'daily_limit_reached', detail: 'project_limit_reached' };
  }
  if (typeof globalLimit === 'number' && Number.isFinite(globalLimit) && (usage.global ?? 0) >= globalLimit) {
    return { reason: 'daily_limit_reached', detail: 'global_limit_reached' };
  }
  return null;
}

async function evaluatePath(ctx, candidate, projectId, billingPath) {
  const account = await safeRead(ctx.deps.getAccountState, candidate.agent, { projectId, billingPath });
  const authIssue = checkAuthForPath(candidate.agent, account, billingPath);
  if (authIssue) return { ok: false, ...authIssue };
  const quota = await safeRead(ctx.deps.getQuotaState, candidate.agent, { projectId, model: candidate.model, billingPath });
  const quotaIssue = isQuotaExhausted(quota, { agent: candidate.agent, model: candidate.model, now: ctx.now() });
  if (quotaIssue) return { ok: false, ...quotaIssue };
  const cooled = ctx.cooldowns.activeFor(candidate.agent, candidate.model, billingPath);
  if (cooled) return { ok: false, reason: 'cooldown', detail: `cooldown(${cooled.reason})` };
  const resolvedBilling = hasDualBilling(candidate.agent) ? billingPath
    : (['api', 'subscription'].includes(account?.billingPath) ? account.billingPath
      : ['api', 'subscription'].includes(account?.connectionKind) ? account.connectionKind : 'unknown');
  return { ok: true, billingPath: resolvedBilling };
}

async function preflightCandidate(ctx, candidate, projectId) {
  const install = await safeRead(ctx.deps.getInstallState, candidate.agent, { projectId });
  const installIssue = checkInstall(install);
  if (installIssue) return { ok: false, ...installIssue };
  const catalog = await safeRead(ctx.deps.getModelCatalog, candidate.agent, { projectId });
  const catalogIssue = checkCatalog(catalog, candidate.model);
  if (catalogIssue) return { ok: false, ...catalogIssue };
  if (!hasDualBilling(candidate.agent)) return evaluatePath(ctx, candidate, projectId, 'unknown');
  const mode = ctx.readSettings().claudePath || 'api-then-terminal';
  if (mode === 'api-only') return evaluatePath(ctx, candidate, projectId, 'api');
  if (mode === 'terminal-only') return evaluatePath(ctx, candidate, projectId, 'subscription');
  const apiCheck = await evaluatePath(ctx, candidate, projectId, 'api');
  if (apiCheck.ok) return apiCheck;
  const subCheck = await evaluatePath(ctx, candidate, projectId, 'subscription');
  return subCheck.ok ? subCheck : apiCheck;
}

async function executeMemoryCall(ctx, { projectId = null, cwd = process.cwd(), prompt, systemPrompt = '', timeoutMs = DEFAULT_TIMEOUT_MS, signal } = {}) {
  const startedAt = ctx.now();
  const attempts = [];
  let chain = [];
  const skip = (reason, status = 'skipped') => ({
    ok: false,
    skipped: true,
    reason,
    receipt: buildReceipt({ chain, actual: null, fallbackIndex: null, attempts, usage: null, startedAt, endedAt: ctx.now(), status }),
  });
  try {
    if (typeof prompt !== 'string' || !prompt.trim()) return skip('invalid_request', 'skipped');
    if (signal?.aborted) return skip('aborted', 'skipped');
    const seat = await Promise.resolve().then(() => ctx.readMemorySeat(projectId));
    chain = Array.isArray(seat?.chain) ? seat.chain : [];
    if (!seat || seat.enabled === false) return skip('disabled', 'skipped');
    if (!chain.length) return skip('no_candidates', 'skipped');
    const capIssue = await checkDailyCap(ctx.deps.dailyLimit, projectId);
    if (capIssue) return skip(capIssue.reason, 'skipped');

    const effectiveTimeoutMs = typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : DEFAULT_TIMEOUT_MS;
    let consumed = false, launched = false;
    for (let index = 0; index < chain.length; index++) {
      if (signal?.aborted) return skip('aborted', launched ? 'failed' : 'skipped');
      const candidate = chain[index];
      const check = await preflightCandidate(ctx, candidate, projectId);
      if (!check.ok) {
        attempts.push({ index, agent: candidate.agent, model: candidate.model, outcome: 'skipped', reason: check.reason, detail: check.detail ?? null, durationMs: 0 });
        continue;
      }
      if (!consumed && ctx.deps.dailyLimit?.consume) {
        consumed = true;
        await safeRead(ctx.deps.dailyLimit.consume, projectId, { seat: 'memory', agent: candidate.agent, model: candidate.model });
      }
      launched = true;
      const result = await ctx.caller.call({
        candidate, projectId, cwd, prompt, systemPrompt, billingPath: check.billingPath, timeoutMs: effectiveTimeoutMs, signal,
      });
      if (result.ok) {
        ctx.cooldowns.clearSuccess(candidate.agent, candidate.model, result.billingPath || check.billingPath);
        attempts.push({ index, agent: candidate.agent, model: candidate.model, outcome: 'succeeded', reason: null, detail: null, durationMs: result.durationMs ?? 0 });
        const actual = {
          agent: candidate.agent,
          model: candidate.model,
          observedModel: result.observedModel || UNREPORTED_MODEL,
          effort: candidate.effort ?? null,
          fast: candidate.fast === true,
          billingPath: result.billingPath || check.billingPath || 'unknown',
        };
        return {
          ok: true,
          text: result.text,
          receipt: buildReceipt({ chain, actual, fallbackIndex: index, attempts, usage: result.usage, startedAt, endedAt: ctx.now(), status: 'succeeded' }),
        };
      }
      const failReason = result.reason || 'launch_failed';
      attempts.push({ index, agent: candidate.agent, model: candidate.model, outcome: 'failed', reason: failReason, detail: result.detail ?? null, durationMs: result.durationMs ?? 0 });
      if (failReason === 'aborted' || signal?.aborted) return skip('aborted', 'failed');
      ctx.cooldowns.record({ agent: candidate.agent, model: candidate.model, billingPath: check.billingPath, reason: failReason, resetsAtMs: result.resetsAtMs ?? null });
    }
    return skip(launched ? 'all_failed' : 'all_unavailable', launched ? 'failed' : 'skipped');
  } catch {
    return skip('internal_error', attempts.some(a => a.outcome === 'failed') ? 'failed' : 'skipped');
  }
}

function createServiceRunner(deps = {}) {
  const now = deps.now || Date.now;
  const timers = deps.timers || globalThis;
  const cooldowns = createCooldownStore(now);
  const caller = deps.caller || createHeadlessCaller({ ...deps, now, timers });
  const ctx = {
    deps,
    now,
    cooldowns,
    caller,
    readMemorySeat: projectId => (
      typeof deps.getMemorySeat === 'function' ? deps.getMemorySeat(projectId) : deps.routing?.memorySeat?.(projectId)
    ),
    readSettings: () => (typeof deps.getSettings === 'function' ? deps.getSettings() : deps.settings) || {},
  };
  return {
    runMemoryCall: request => executeMemoryCall(ctx, request),
    clearCooldown: filter => cooldowns.clear(filter),
    cooldowns: () => cooldowns.snapshot(),
  };
}

module.exports = {
  createServiceRunner,
  modelsMatch,
  normalizeTimestampMs,
  COOLDOWN_MS,
  ESCALATING_COOLDOWN_MS,
  MAX_QUOTA_COOLDOWN_MS,
  UNREPORTED_MODEL,
};
