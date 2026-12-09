const { decide, nameOf } = require('../claude-runtime/decide.cjs');
const { cliFact } = require('../claude-runtime/resolver.cjs');
const { adapterOf } = require('../cli-adapters/registry.cjs');
const { hasAvailableCredits } = require('../agents/agent-usage.cjs');

// What a new session takes, in the usage panel's words: only the CLI check given here counts (an SSH project gives none,
// and this computer's CLI is not its).
const SAID = { native_cli_required: 'cli_missing', cli_too_old: 'cli_too_old' };
function nextPath(agent, facts = [], cli) {
  const policy = adapterOf(agent)?.nativePolicy;
  const fact = cliFact(cli);
  if (!policy?.usesClaudeAvailability) return fact ? { path: null, reason: SAID[nameOf(fact.reason)] ?? nameOf(fact.reason) }
    : { path: policy?.path ?? null, reason: null };
  const given = [...facts.filter(value => value.name !== 'cli'), fact].filter(Boolean);
  const { path, reason, wire } = decide(given, { agent });
  return { path, reason: path === 'api' ? null : SAID[nameOf(reason)] ?? wire };
}

// Account readers already normalize reset times to milliseconds. Never query or scale them again here.
function subscriptionLimits(account, scopeId, staleAfterMs, now = Date.now()) {
  if (!account) return null;
  const connection = account.connection;
  const signedOut = connection?.kind === 'none' && Number.isFinite(connection.observedAt);
  const windows = signedOut ? [] : (account.limits || []).filter(value => Number.isFinite(value.percent) && value.percent >= 0);
  const left = account.resets?.left;
  if (!windows.length && !account.resetQuery && !Number.isSafeInteger(left) && !Number.isFinite(connection?.observedAt)) return null;
  const bucket = {};
  for (const [index, value] of windows.slice(0, 2).entries()) {
    const name = value.minutes === 10080 ? 'secondary' : value.minutes === 300 ? 'primary' : index === 0 ? 'primary' : 'secondary';
    bucket[name] = { usedPercent: value.percent, windowDurationMins: Number.isFinite(value.minutes) ? value.minutes : null,
      resetsAtMs: Number.isFinite(value.resetsAt) ? value.resetsAt : null };
  }
  const observedAtMs = windows.length && Number.isFinite(account.at) ? account.at : Number.isFinite(connection?.observedAt) ? connection.observedAt : Number.isFinite(account.at) ? account.at : null;
  const readable = !signedOut && (windows.length > 0 || Number.isSafeInteger(left) && left >= 0);
  const state = readable ? observedAtMs !== null && now - observedAtMs > staleAfterMs ? 'stale' : 'ready'
    : ['loading', 'error', 'unavailable'].includes(account.resetQuery?.state) ? account.resetQuery.state : 'unavailable';
  const ordinaryUsageAllowed = !signedOut && typeof account.ordinaryUsageAllowed === 'boolean' ? account.ordinaryUsageAllowed : null;
  const credits = !signedOut && account.credits !== undefined ? account.credits : undefined;
  const spendControlReached = !signedOut && account.spendControlReached !== undefined ? account.spendControlReached : undefined;
  const rateLimitReachedType = !signedOut && account.rateLimitReachedType !== undefined ? account.rateLimitReachedType : undefined;
  const windowExhausted = Object.values(bucket).some(window => Number.isFinite(window?.usedPercent) && window.usedPercent >= 100
    && (window.resetsAtMs == null || window.resetsAtMs > now));
  const usingCredits = !signedOut && (ordinaryUsageAllowed === false || windowExhausted)
    && hasAvailableCredits({ credits, spendControlReached, rateLimitReachedType });
  // accountScopeId names the account these numbers were read for, so they are never kept for or merged into another's.
  const result = { scopeId: connection?.scopeId ? `${scopeId}:${connection.scopeId}` : scopeId, accountScopeId: connection?.scopeId || null,
    billingRoute: 'subscription', observedAtMs, state,
    limitsById: windows.length ? { subscription: bucket } : {},
    resetCredits: !signedOut && Number.isSafeInteger(left) && left >= 0 ? { availableCount: left } : null,
    ordinaryUsageAllowed,
    ...(credits !== undefined && { credits }),
    ...(spendControlReached !== undefined && { spendControlReached }),
    ...(rateLimitReachedType !== undefined && { rateLimitReachedType }),
    ...(usingCredits && { usingCredits: true }),
    source: account.source || scopeId };
  // Host-only evidence: the facade can compare a cache/account observation with
  // an older sign-in placeholder. This metadata never crosses IPC.
  return Object.defineProperty(result, 'accountConnection', { value: connection });
}

function expireQuotaWindows(limits, now) {
  if (!limits) return limits;
  const limitsById = Object.fromEntries(Object.entries(limits.limitsById || {}).map(([id, group]) => [id,
    Object.fromEntries(Object.entries(group).map(([slot, window]) => [slot,
      Number.isFinite(window?.resetsAtMs) && window.resetsAtMs <= now ? { ...window, usedPercent: null } : window]))]));
  return { ...limits, limitsById };
}

// What an SSH project's panel shows for a CLI whose quota cannot be read there, with the sentence that says why.
function unavailableLimits(scopeId, reason) {
  return { scopeId, state: 'unavailable', source: 'ssh', limitsById: {}, billingRoute: 'unknown', observedAtMs: null, resetCredits: null,
    ordinaryUsageAllowed: null, reason };
}

// One reading per channel, read again once `interval` has passed since the last read began and shared while it runs. A read
// that gives nothing (it failed, or timed out) keeps the channel's last reading, as the local readers keep theirs.
function channelReading(cache, remote, interval, read, now = Date.now) {
  if (!remote || remote.closed) return Promise.resolve(null);
  const at = now(), previous = cache.get(remote);
  if (previous?.pending) return previous.pending;
  if (previous && at - previous.at < interval) return Promise.resolve(remote.closed ? null : previous.value);
  const entry = { at, value: previous?.value ?? null };
  entry.pending = Promise.resolve().then(read).catch(() => null).then(value => {
    entry.pending = null;
    if (value) entry.value = value;
    return remote.closed ? null : entry.value;
  });
  cache.set(remote, entry);
  return entry.pending;
}

module.exports = { nextPath, subscriptionLimits, expireQuotaWindows, unavailableLimits, channelReading };
