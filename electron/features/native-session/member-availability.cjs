// Whether a team member can work right now: its CLI is installed and signed in, its model is listed, its plan has room
// and its last launch did not just fail. Read from facts the app already holds; nothing here starts a CLI.
const { canonicalModelId } = require('../cli-adapters/registry.mjs');
const { adapterOf } = require('../cli-adapters/registry.cjs');
const { releaseOf } = require('../routing/seat-rules.mjs');
const { hasAvailableCredits } = require('../agents/agent-usage.cjs');
const { isScopedLimit } = require('../agents/claude-account-usage.cjs');
const { createStateReaders, watchAvailability, withMemberPresence } = require('./service-availability.cjs');

const MINUTE = 60_000;
// A CLI whose launch failed stays offline longer each time in a row, until a launch is confirmed.
const LAUNCH_COOLDOWN_MS = Object.freeze([5 * MINUTE, 15 * MINUTE, 30 * MINUTE]);
const OUTDATED_REASONS = new Set(['too_old', 'cli_too_old', 'outdated', 'agy_cli_outdated', 'unsupported_codex_version', 'native_cli_outdated']);
const LIMIT_NOTICE_CODES = new Set(['credits_required', 'spend_limit', 'credits_exhausted', 'account_limit', 'quota_exhausted']);

const safeCanonical = model => {
  try { return canonicalModelId(String(model || '')); }
  catch { return String(model || ''); }
};
const hasDualBilling = agent => adapterOf(agent)?.manifest?.usage?.apiSpend === true;
// The allowances the model draws on: its CLI's group, else the CLI's own one, else all but those of another model or a product area.
function quotaBuckets(byId, agent, model) {
  const { usage, models } = adapterOf(agent)?.manifest ?? {}, group = usage?.quotaGroup?.(model);
  if (group) return Object.keys(byId).filter(id => id === group || id.startsWith(`${group}-`)).map(id => byId[id]);
  if (Object.hasOwn(byId, agent)) return [byId[agent]];
  const own = releaseOf(model)?.[1] ?? model.replace(/\[.*\]$/, '');
  const draws = id => isScopedLimit(id) ? id.split('_').includes(own) : !models?.aliases.some(alias => alias !== own && id.endsWith(`_${alias}`));
  return Object.keys(byId).filter(draws).map(id => byId[id]);
}
function normalizeTimestampMs(value) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return null;
  return value < 1e12 ? Math.floor(value * 1000) : Math.floor(value);
}

function createLaunchCooldowns(now, changed) {
  const entries = new Map();
  return {
    until(agent) {
      const entry = entries.get(agent);
      return entry && entry.until > now() ? entry.until : null;
    },
    record(agent) {
      const strikes = Math.min(LAUNCH_COOLDOWN_MS.length, (entries.get(agent)?.strikes || 0) + 1);
      entries.set(agent, { strikes, until: now() + LAUNCH_COOLDOWN_MS[strikes - 1] });
      changed();
    },
    clear(agent) { if (entries.delete(agent)) changed(); },
  };
}

function checkInstall(state) {
  if (!state || typeof state !== 'object') return null;
  if (state.installed === false || state.status === 'missing') {
    return { reason: 'not_installed', detail: state.reason || 'not_installed' };
  }
  if (state.incomplete === true) return { reason: 'not_installed', detail: 'incomplete' };
  if (state.tooOld === true || state.status === 'too_old' || OUTDATED_REASONS.has(state.reason)) {
    return { reason: 'not_installed', detail: 'cli_too_old' };
  }
  return null;
}

function checkCatalog(catalog, agent, model) {
  if (!catalog || typeof catalog !== 'object') return null;
  if (!Number.isFinite(catalog.refreshedAt) || catalog.refreshedAt <= 0) return null;
  if (!Array.isArray(catalog.models)) return null;
  const target = safeCanonical(model).toLowerCase();
  // The CLI resolves its own aliases, so a list that leaves one out does not rule it out.
  if (adapterOf(agent)?.manifest.models.aliases.includes(target)) return null;
  const found = catalog.models.some(item => {
    if (typeof item === 'string') return safeCanonical(item).toLowerCase() === target;
    if (!item || typeof item !== 'object') return false;
    if (item.listed === false || item.available === false) return false;
    if (typeof item.model === 'string' && safeCanonical(item.model).toLowerCase() === target) return true;
    return typeof item.alias === 'string' && item.alias.toLowerCase() === target;
  });
  return found ? null : { reason: 'model_unavailable', detail: 'not_in_catalog' };
}

function findExhaustedWindow(quota, { agent, model, now }) {
  const byId = quota?.limitsById;
  if (!byId || typeof byId !== 'object') return null;
  let earliest = null;
  for (const bucket of quotaBuckets(byId, agent, model)) {
    const resets = [bucket?.primary, bucket?.secondary].filter(slot => slot && Number.isFinite(slot.usedPercent) && slot.usedPercent >= 100)
      .map(slot => normalizeTimestampMs(slot.resetsAtMs ?? slot.resetsAt)).filter(reset => reset === null || reset > now);
    if (!resets.length) continue;
    // A limit opens again once its last used-up window does.
    const known = resets.filter(reset => reset !== null), reset = known.length ? Math.max(...known) : null;
    if (!earliest || reset !== null && (earliest.resetsAt === null || reset < earliest.resetsAt)) earliest = { detail: 'quota_window_exhausted', resetsAt: reset };
  }
  return earliest;
}

function isQuotaExhausted(quota, { agent, model, now }) {
  if (!quota || typeof quota !== 'object') return null;
  if (quota.exhausted === true) {
    const reset = normalizeTimestampMs(quota.resetsAtMs ?? quota.resetsAt);
    if (reset === null || reset > now) return { reason: 'quota_exhausted', detail: quota.reason || 'quota_exhausted', resetsAt: reset };
    return null;
  }
  if (quota.exhausted === false) return null;
  const explicitlyRefused = LIMIT_NOTICE_CODES.has(quota.notice?.code)
    || quota.providerStatus === 'rejected' && quota.notice?.code !== 'rate_limited';
  if (explicitlyRefused) {
    const reset = normalizeTimestampMs(quota.notice?.resetsAtMs ?? quota.notice?.resetsAt);
    if (reset === null || reset > now) return { reason: 'quota_exhausted', detail: quota.notice?.code || 'quota_exhausted', resetsAt: reset };
  }
  const exhaustedWindow = findExhaustedWindow(quota, { agent, model, now });
  if (quota.ordinaryUsageAllowed !== false && !exhaustedWindow) return null;
  // Included plan allowance is exhausted, but pay-as-you-go credits are available and unblocked.
  if (hasAvailableCredits(quota)) return null;
  if (exhaustedWindow) return { reason: 'quota_exhausted', ...exhaustedWindow };
  const reset = normalizeTimestampMs(quota.notice?.resetsAtMs ?? quota.notice?.resetsAt);
  if (reset === null || reset > now) return { reason: 'quota_exhausted', detail: quota.notice?.code || 'quota_exhausted', resetsAt: reset };
  return null;
}

function isUsingCredits(quota, { agent, model, now }) {
  if (!quota || typeof quota !== 'object' || quota.exhausted === true) return false;
  if (LIMIT_NOTICE_CODES.has(quota.notice?.code) || quota.providerStatus === 'rejected') return false;
  return (quota.ordinaryUsageAllowed === false || !!findExhaustedWindow(quota, { agent, model, now })) && hasAvailableCredits(quota);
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

const online = Object.freeze({ state: 'online' });

function readPresence(ctx, { projectId, agent, model, billingPath = 'unknown', running, remote, ssh, noLead }) {
  if (running) return online;
  const offline = (reason, resetsAt) => ({ state: 'offline', reason, ...(resetsAt != null && { resetsAt }) });
  if (ssh) return offline('ssh');
  if (!agent || !model) return offline('no_model');
  if (remote) return noLead ? offline('no_lead') : online;
  const { facts, cooldowns, now } = ctx;
  const spec = { projectId, model, billingPath };
  const install = checkInstall(facts.getInstallState(agent, spec));
  if (install) return offline(install.detail === 'cli_too_old' ? 'cli_too_old' : install.reason);
  const catalog = checkCatalog(facts.getModelCatalog(agent, spec), agent, model);
  if (catalog) return offline(catalog.reason);
  const auth = checkAuthForPath(agent, facts.getAccountState(agent, spec), billingPath);
  if (auth) return offline(auth.reason);
  const quotaState = facts.getQuotaState(agent, spec);
  const at = now();
  const quota = isQuotaExhausted(quotaState, { agent, model, now: at });
  if (quota) return offline(quota.reason, quota.resetsAt);
  const cooledUntil = cooldowns.until(agent);
  if (cooledUntil) return offline('launch_cooldown', cooledUntil);
  if (noLead) return offline('no_lead');
  return isUsingCredits(quotaState, { agent, model, now: at }) ? { state: 'online', usingCredits: true } : online;
}

// deps: the app's own state (getAgents, getRouting, getClaudeRuntime, getProjectAccounts, getClaudeAccounts, getCodexAccounts,
// readSubscriptionLimits, adapterOf), or the four fact readers themselves, and onAvailabilityChange.
function createMemberAvailability(deps = {}) {
  const now = deps.now || Date.now, changed = deps.onAvailabilityChange ?? (() => {});
  const readers = createStateReaders(deps);
  const facts = Object.fromEntries(Object.keys(readers).map(name => [name, deps[name] || readers[name]]));
  const cooldowns = createLaunchCooldowns(now, changed);
  const ctx = { facts, cooldowns, now };
  return {
    presence: spec => readPresence(ctx, spec),
    observeRoleLaunch(agent, model, confirmed) {
      if (!agent || !model) return;
      if (confirmed) cooldowns.clear(agent);
      else cooldowns.record(agent);
    },
    ...watchAvailability(changed),
  };
}

module.exports = { createMemberAvailability, withMemberPresence, isQuotaExhausted, isUsingCredits, LAUNCH_COOLDOWN_MS };
