import test from 'node:test';
import assert from 'node:assert/strict';
import { createOracle } from '../sim/oracle.js';
import { createScheduler } from '../sim/scheduler.js';
import { runSeed } from '../sim/world.js';
import { START, createOffice } from '../sim/kit.js';

test('events run in the order of their time, and promises settle in between', async () => {
  const scheduler = createScheduler(0), seen = [];
  scheduler.at(20, () => seen.push(['late', scheduler.now()]));
  scheduler.at(10, () => { Promise.resolve().then(() => seen.push(['settled', scheduler.now()])); scheduler.after(5, () => seen.push(['after', scheduler.now()])); });
  await scheduler.run();
  assert.deepEqual(seen, [['settled', 10], ['after', 15], ['late', 20]]);
});

test('an error nobody waits for ends the run', async () => {
  const scheduler = createScheduler(0);
  scheduler.at(1, () => scheduler.fail(new Error('lost')));
  await assert.rejects(scheduler.run(), /lost/);
});

test('a seed always gives the same weekend', async () => {
  const [first, second, other] = [await runSeed(11), await runSeed(11), await runSeed(12)];
  assert.deepEqual(first, second);
  assert.notDeepEqual(first.trace, other.trace);
  assert.ok(first.readings > 20);
});

test('the oracle is content with a quiet office and notices what is missing', async () => {
  const { notebooks: { n01, n02 }, hub } = createOffice(['n01', 'n02']), oracle = createOracle();
  const id = n01.record({ well: 'W-03', measure: 'level', value: 1, takenAt: START });
  oracle.recorded(n01.reading(id));
  const before = n01.reading(id);
  n01.amend(id, { value: 2 });
  oracle.amended('n01', before, { value: 2 }, n01.reading(id));
  await n01.sync();
  await n02.sync();
  assert.deepEqual(oracle.checkEnd({ hub, apps: [n01, n02] }), []);
  oracle.recorded({ ...before, id: 'n01:99', value: 3 });
  const problems = oracle.checkEnd({ hub, apps: [n01, n02] });
  assert.ok(problems.includes('n02: reading n01:99 is missing'));
  assert.ok(problems.includes('hub: sheet W-03 2026-03-06 has n01:99 0 times'));
});
