const count = value => Number.isSafeInteger(value) && value >= 0 ? value : null;
const { LIMIT_MESSAGES, creditsLow } = require('./identity.cjs');
const seconds = value => count(value) !== null ? count(value * 1000) : null;
const refusalReason = code => ({ credits_required: 'credits_exhausted', rate_limited: 'rate_limited', spend_limit: 'account_limit' })[code];
// A plan's own windows, on Claude Code's sign-in, and any other limit there. No time in them: the window adds the notice's reset time.
const WEEK = 'Claude Code 的每周额度已用完，请等恢复后再发送。', MODEL_WEEK = 'Claude Code 当前模型的每周额度已用完，请换一个模型，或等恢复后再发送。';
const PLAN_MESSAGES = { five_hour: 'Claude Code 的五小时额度已用完，请等恢复后再发送。', seven_day: WEEK, seven_day_overage_included: WEEK,
  seven_day_opus: MODEL_WEEK, seven_day_sonnet: MODEL_WEEK };
// Not windows of their own: extra credits, and the weekly limit of a model the event does not name (the plan's reading has it).
const UNNAMED_LIMITS = new Set(['overage', 'seven_day_overage_included']);
const SIGN_IN_RATE = 'Claude Code 的请求达到速率限制，请稍后再发送。';
const hasMeasured = buckets => Object.values(buckets || {}).some(bucket =>
  Number.isFinite(bucket?.primary?.usedPercent) || Number.isFinite(bucket?.secondary?.usedPercent));

function rateLimits(message, previous, scopeId, now, billingRoute = 'api') {
  const info = message.type === 'rate_limit_event' ? message.rate_limit_info : null;
  const failed = message.type === 'assistant' && typeof message.error === 'string'
    || message.type === 'result' && (message.is_error === true || message.subtype?.startsWith('error_'));
  if (!info && !failed) return null;
  const parts = [message.result, ...(Array.isArray(message.errors) ? message.errors : []),
    ...(Array.isArray(message.message?.content) ? message.message.content.map(block => block.text) : [])];
  const text = parts.filter(value => typeof value === 'string').join('\n');
  const spend = ['enforced_spend_limit_reached', 'spend_limit'].includes(info?.errorCode)
    || /enforced_spend_limit_reached|You have reached your specified API usage limits/i.test(text);
  const balance = creditsLow(text);
  let code = null;
  if (spend || message.error === 'spend_limit') code = 'spend_limit';
  else if (info?.errorCode === 'credits_required' || message.error === 'billing_error' || balance) code = 'credits_required';
  else if (info?.status === 'rejected' || message.error === 'rate_limit') code = 'rate_limited';
  if (!info && !code) return null;
  const samePrevious = !!previous && previous.billingRoute === billingRoute
    && (!scopeId || previous.scopeId === scopeId || previous.scopeId?.startsWith(`${scopeId}:`));
  const buckets = samePrevious ? { ...previous.limitsById } : {};
  const held = samePrevious && previous.notice?.code === code ? previous.notice : null;
  const reset = seconds(info?.resetsAt) ?? held?.resetsAtMs ?? null;
  let windowDurationMins = null, ordinaryUsageAllowed = null;
  if (info?.rateLimitType === 'five_hour') windowDurationMins = 300;
  else if (info?.rateLimitType?.startsWith('seven_day')) windowDurationMins = 10080;
  if (code) ordinaryUsageAllowed = false;
  else if (['allowed', 'allowed_warning'].includes(info?.status)) ordinaryUsageAllowed = true;
  let observedAtMs = now, nextScopeId = scopeId;
  // When each window was last told. One event tells one window and nothing of the others.
  const windowTimes = samePrevious ? { ...previous.windowTimes } : {};
  if (UNNAMED_LIMITS.has(info?.rateLimitType)) {
    if (hasMeasured(buckets) && Number.isFinite(previous.observedAtMs)) observedAtMs = previous.observedAtMs;
  } else if (info?.rateLimitType) {
    const resetsAtMs = seconds(info.resetsAt);
    const measured = Number.isFinite(info.utilization) && info.utilization >= 0 && info.utilization <= 1 ? info.utilization * 100 : null;
    const prior = buckets[info.rateLimitType]?.primary;
    // Retain the last known percentage and its reading time while the same window and reset time remain active.
    const sameWindow = measured === null && Number.isFinite(prior?.usedPercent)
      && Number.isFinite(windowDurationMins) && prior.windowDurationMins === windowDurationMins
      && Number.isFinite(resetsAtMs) && prior.resetsAtMs === resetsAtMs && resetsAtMs > now;
    windowTimes[info.rateLimitType] = now;
    buckets[info.rateLimitType] = { primary: { usedPercent: sameWindow ? prior.usedPercent : measured, windowDurationMins, resetsAtMs } };
    if (measured === null && (sameWindow || hasMeasured(buckets)) && samePrevious && Number.isFinite(previous.observedAtMs)) {
      observedAtMs = previous.observedAtMs;
    }
    if (measured === null && !sameWindow && prior && scopeId
      && (prior.resetsAtMs !== resetsAtMs || prior.windowDurationMins !== windowDurationMins || Number.isFinite(prior.usedPercent))) {
      // A window whose reset rolled over or expired replaces the prior reading instead of merging back in retainLimits.
      const candidate = `${scopeId}:${info.rateLimitType}:${resetsAtMs ?? now}`;
      nextScopeId = candidate === previous?.scopeId ? `${candidate}:${now}` : candidate;
    }
  }
  const plan = PLAN_MESSAGES[info?.rateLimitType] ?? (held && (held.resetsAtMs === null || held.resetsAtMs > now) ? held.message : null)
    ?? (/hit your session limit/i.test(text) ? PLAN_MESSAGES.five_hour : /hit your weekly limit/i.test(text) ? WEEK : SIGN_IN_RATE);
  const line = code === 'rate_limited' && billingRoute === 'subscription' ? plan : LIMIT_MESSAGES[refusalReason(code)];
  const notice = code ? { code, resetsAtMs: reset, message: line,
    ...(code === 'credits_required' ? { action: 'check-console', url: 'https://platform.claude.com/settings/billing' } : {}) } : null;
  return { scopeId: nextScopeId, billingRoute, observedAtMs, state: code ? 'unavailable' : 'ready', limitsById: buckets,
    ...(Object.keys(windowTimes).length && { windowTimes }), resetCredits: null, ordinaryUsageAllowed,
    source: 'claude-sdk', ...(info && ['allowed', 'allowed_warning', 'rejected'].includes(info.status) ? { providerStatus: info.status } : {}), notice };
}
module.exports = { rateLimits, refusalReason };
