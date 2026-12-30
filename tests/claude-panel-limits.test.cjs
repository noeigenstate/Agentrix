const { test } = require('node:test');
const assert = require('node:assert/strict');
const { answer, createTally } = require('../electron/features/claude-sdk/panel.cjs');

test('/usage answers with exactly the plan’s limits and says so; without the plan’s reading, with what the session saw', async () => {
  const limits = { limitsById: { five_hour: { primary: { usedPercent: 90, resetsAtMs: 5 } }, seven_day: { primary: { usedPercent: 40, resetsAtMs: 6 } } } };
  const ask = rate_limits => answer('usage', { tally: createTally(), session: () => ({}), summary: {}, limits, planUsage: async () => ({ rate_limits }) });
  const told = await ask({ five_hour: null, seven_day: { utilization: 12, resets_at: null }, model_scoped: [{ display_name: 'Fable', utilization: null, resets_at: null }] });
  assert.deepEqual([told.complete, told.limits], [true, [{ id: 'seven_day', usedPercent: 12, resetsAtMs: null },
    { id: 'seven_day_fable', name: 'Fable', usedPercent: null, resetsAtMs: null }]]);
  const seen = await ask(null);
  assert.deepEqual([seen.complete, seen.limits.map(row => row.id)], [undefined, ['five_hour', 'seven_day']]);
});
