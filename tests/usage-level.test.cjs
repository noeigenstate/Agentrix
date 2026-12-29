const test = require('node:test');
const assert = require('node:assert/strict');
const { usageLevel } = require('../src/shared/usage-level.ts');

test('a usage bar is green below half, yellow from 50% and red from 80%, by the figure shown', () => {
  assert.deepEqual([0, 49, 49.9, 50, 79.9, 80, 100].map(usageLevel), ['low', 'low', 'low', 'mid', 'mid', 'high', 'high']);
});
