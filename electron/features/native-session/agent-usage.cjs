const { adapterOf } = require('../cli-adapters/registry.mjs');
const { isScopedLimit } = require('../agents/claude-account-usage.cjs');
const count = value => Number.isSafeInteger(value) && value >= 0 ? value : null;
function createNativeUsage(agent) {
  const manifest = adapterOf(agent)?.manifest;
  let total = null, round = null, context = null, model = null, rate = null, limits = [], limitsAt = null, limitsFrom = null;
  const tokens = value => {
    if (!value || count(value.input) === null || count(value.output) === null || count(value.cachedInput) === null) return null;
    const input = manifest?.usage?.inputExcludesCache ? value.input + value.cachedInput + (count(value.cacheWrite) ?? 0) : value.input;
    return { input, cached: value.cachedInput, output: value.output };
  };
  return {
    apply(event, tokenRate) {
      if (event.replay) return;
      const value = event.payload;
      if (event.type === 'turn.started') round = null;
      if (event.type === 'usage.updated') {
        if (tokenRate) { const { model: observed, ...sample } = tokenRate; rate = sample; if (observed) model = observed; }
        total = tokens(value); round = tokens(value.round);
        context = count(value.contextTokens) !== null && count(value.contextWindow) > 0 ? { used: value.contextTokens, window: value.contextWindow } : null;
      }
      if (event.type === 'routing.updated') {
        const next = value.observed?.model ?? value.effective?.model ?? model;
        if (next !== model) rate = null;
        model = next;
      }
      if (event.type === 'limits.updated') {
        limits = Object.entries(value.limitsById).filter(([id]) => !isScopedLimit(id)).flatMap(([, bucket]) => [bucket.primary, bucket.secondary])
          .filter(item => Number.isFinite(item?.usedPercent) && item.usedPercent >= 0 && item.usedPercent <= 100)
          .map(item => ({ minutes: item.windowDurationMins, percent: item.usedPercent, resetsAt: item.resetsAtMs }));
        limitsAt = value.observedAtMs; limitsFrom = value.source;
      }
    },
    snapshot(calls) { return { provider: manifest?.usage?.provider ?? manifest?.label ?? null, context, round, total, limits, limitsAt, limitsFrom, model, rate, calls: calls || [] }; },
  };
}
module.exports = { createNativeUsage };
