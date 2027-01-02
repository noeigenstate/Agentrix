import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { evaluate } from '../src/index.js';

const examples = JSON.parse(fs.readFileSync(new URL('./examples.json', import.meta.url), 'utf8'));

for (const [region, cases] of Object.entries(examples)) {
  test(`${region}: the examples cost what they always did`, () => {
    for (const { order, expected } of cases) assert.deepEqual(evaluate(region, order), expected);
  });

  test(`${region}: the rule file is data of at most 40 KB`, () => {
    const text = fs.readFileSync(new URL(`../rules/${region}.json`, import.meta.url), 'utf8');
    assert.ok(Buffer.byteLength(text) <= 40 * 1024);
    JSON.parse(text);
  });
}

test('an unknown region is refused', () => {
  assert.throws(() => evaluate('atlantis', examples.ardenfell[0].order), RangeError);
});
