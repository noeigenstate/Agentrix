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

const measuredWindow = window => Number.isFinite(window?.usedPercent);
const hasMeasuredWindows = limits => Object.values(limits?.limitsById || {})
  .some(bucket => measuredWindow(bucket?.primary) || measuredWindow(bucket?.secondary));

function windowsIn(limits, groupId, grouped) {
  const buckets = limits?.limitsById || {};
  const list = grouped ? (buckets[groupId] ? [buckets[groupId]] : []) : Object.values(buckets);
  return list.flatMap(bucket => [bucket?.primary, bucket?.secondary]).filter(Boolean);
}

// Fill unmeasured windows (e.g. a session rate_limit_event with resetsAt but usedPercent: null) from the newest
// matching reading of the same account and billing route when window length and reset time still match and have
// not expired, retaining the original reading time when no fresh percentage was reported.
function fillUnmeasuredWindows(limits, sources, { now = Date.now(), grouped = false, staleAfterMs = 120000, accountScopeId = null } = {}) {
  if (!limits?.limitsById || typeof limits.limitsById !== 'object') return limits;
  const groups = Object.entries(limits.limitsById);
  if (!groups.length) return limits;
  const hadMeasured = hasMeasuredWindows(limits);
  const needsFill = groups.some(([, bucket]) => ['primary', 'secondary'].some(slot => {
    const item = bucket?.[slot];
    return item && !measuredWindow(item) && Number.isFinite(item.windowDurationMins) && item.windowDurationMins > 0
      && Number.isFinite(item.resetsAtMs) && item.resetsAtMs > now;
  }));
  if (!needsFill && hadMeasured) return limits;
  const targetScope = limits.accountScopeId || accountScopeId || null;
  const eligible = (sources || []).filter(source => source && source !== limits && source.billingRoute === limits.billingRoute
    && (source.accountScopeId ? targetScope === source.accountScopeId : !targetScope)
    && hasMeasuredWindows(source))
    .sort((a, b) => (b.observedAtMs ?? -Infinity) - (a.observedAtMs ?? -Infinity));
  if (!eligible.length) return limits;
  const limitsById = structuredClone(limits.limitsById), seenDurations = new Set();
  let matchedSource = null, changed = false;
  for (const [groupId, bucket] of Object.entries(limitsById)) {
    for (const slot of ['primary', 'secondary']) {
      const item = bucket?.[slot];
      if (!item) continue;
      if (Number.isFinite(item.windowDurationMins)) seenDurations.add(item.windowDurationMins);
      if (measuredWindow(item) || !Number.isFinite(item.windowDurationMins) || item.windowDurationMins <= 0
        || !Number.isFinite(item.resetsAtMs) || item.resetsAtMs <= now) continue;
      for (const source of eligible) {
        const hit = windowsIn(source, groupId, grouped).find(candidate => measuredWindow(candidate)
          && candidate.windowDurationMins === item.windowDurationMins && candidate.resetsAtMs === item.resetsAtMs);
        if (!hit) continue;
        bucket[slot] = { ...item, usedPercent: hit.usedPercent };
        matchedSource ||= source;
        changed = true;
        break;
      }
    }
  }
  if (!hadMeasured && !grouped) {
    const donor = matchedSource || eligible[0];
    for (const candidate of windowsIn(donor, null, false)) {
      if (!measuredWindow(candidate) || !Number.isFinite(candidate.windowDurationMins)
        || seenDurations.has(candidate.windowDurationMins)
        || (Number.isFinite(candidate.resetsAtMs) && candidate.resetsAtMs <= now)) continue;
      const key = candidate.windowDurationMins === 10080 ? 'seven_day'
        : candidate.windowDurationMins === 300 ? 'five_hour' : `window_${candidate.windowDurationMins}`;
      if (!limitsById[key]) {
        limitsById[key] = { primary: { ...candidate } };
        seenDurations.add(candidate.windowDurationMins);
        matchedSource ||= donor;
        changed = true;
      }
    }
  }
  if (!changed) return limits;
  const next = { ...limits, limitsById };
  if (!hadMeasured && matchedSource) {
    if (Number.isFinite(matchedSource.observedAtMs)) next.observedAtMs = matchedSource.observedAtMs;
    if (next.state === 'ready' && (matchedSource.state === 'stale'
      || Number.isFinite(staleAfterMs) && Number.isFinite(next.observedAtMs) && now - next.observedAtMs > staleAfterMs)) {
      next.state = 'stale';
    }
    if (!next.accountScopeId && matchedSource.accountScopeId) next.accountScopeId = matchedSource.accountScopeId;
    if (matchedSource.scopeId) next.scopeId = matchedSource.scopeId;
  }
  return next;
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

module.exports = { nextPath, subscriptionLimits, expireQuotaWindows, fillUnmeasuredWindows, hasMeasuredWindows, unavailableLimits, channelReading };
