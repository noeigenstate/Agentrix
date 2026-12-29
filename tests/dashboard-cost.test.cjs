const { test } = require('node:test');
const assert = require('node:assert/strict');
const { modelKey } = require('../electron/features/dashboard/cost.cjs');

test('model ids match after trimming context and date suffixes and case', () => {
  for (const model of ['claude-sonnet-5-5[1m]', 'claude-sonnet-5-5-20260101', 'claude-sonnet-5-5-20260101[1m]', ' Claude-Sonnet-5-5 ']) {
    assert.equal(modelKey(model), 'claude-sonnet-5-5', model);
  }
  assert.notEqual(modelKey('claude-sonnet-5-5-mini'), 'claude-sonnet-5-5');
  assert.notEqual(modelKey('claude-sonnet-5'), 'claude-sonnet-5-5');
  assert.equal(modelKey(null), '');
});
