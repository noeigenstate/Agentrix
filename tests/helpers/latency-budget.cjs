// Latency budgets for timing tests. A workstation holds the measured budget. Shared CI runners (slow disks, two cores)
// print the measurement and fail only past a wide limit that catches a hang.
const assert = require('node:assert/strict');
const { timeoutScale } = require('../../scripts/wait.mjs');

const HANG_LIMIT_MS = 1000;
const onCi = [process.env.CI, process.env.GITHUB_ACTIONS].some(value => value && value !== 'false' && value !== '0');

const latencyLimit = budgetMs => (onCi ? HANG_LIMIT_MS : budgetMs) * timeoutScale;
function assertLatency(t, label, measuredMs, budgetMs) {
  const limit = latencyLimit(budgetMs);
  t.diagnostic(`${label}: ${measuredMs.toFixed(2)} ms (limit ${limit} ms${onCi ? ', CI hang limit' : ''})`);
  assert.ok(measuredMs <= limit, `${label} ${measuredMs.toFixed(2)} ms exceeds ${limit} ms`);
}

module.exports = { assertLatency, latencyLimit };
