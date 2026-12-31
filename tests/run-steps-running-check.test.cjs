const { test } = require('node:test');
const assert = require('node:assert/strict');
const { foldSteps, progressOf } = require('../electron/features/run-steps/run-steps.mjs');
const { countWords, stepText } = require('../src/features/agents/member-window.ts');

const run = (itemId, at, status, extra, name = itemId) => ({ type: 'item.upsert', itemId, at, kind: 'command', status,
  content: { command: `node --test ${name}.test.cjs`, phrase: '运行测试', ...extra } });
const passed = (id, at, name) => run(id, at, 'completed', { exitCode: 0 }, name);
const failed = (id, at, name) => run(id, at, 'failed', { exitCode: 1 }, name);
const end = at => ({ type: 'run.end', at });
const steps = events => foldSteps(events, { redact: value => value }).steps;
const t = (text, values = {}) => text.replace(/\{(\w+)\}/g, (_, key) => values[key]);
// The check count of a run, as numbers and as the window's words; null when it has none.
function checks(events, live = !events.some(event => event.type === 'run.end')) {
  const count = progressOf(steps(events), { live, failed: false }).counts.find(item => item.key === 'checks');
  return count ? [count.value, count.failed, countWords([count], 0, t)[0].text] : null;
}

test('a running check is not counted, and one with no result is never among the passed', () => {
  const open = run('b', 2, 'running');
  assert.equal(checks([open]), null, 'the only check still runs');
  assert.deepEqual(checks([passed('a', 1), open]), [1, 0, '检查 1 项 · 全部通过']);
  assert.deepEqual(checks([failed('a', 1), open]), [1, 1, '检查 1 项 · 1 项没过']);
  assert.equal(checks([open], false), null, 'nor in an ended run whose record still says running');
  assert.equal(checks([open, end(5)]), null, 'cut off by the end of its run');
  assert.deepEqual(checks([passed('a', 1), open, end(5)]), [1, 0, '检查 1 项 · 全部通过']);
  assert.deepEqual(checks([failed('a', 1), open, end(5)]), [2, 1, '检查 2 项 · 1 项没过'], 'beside a failure it is one of those run');
  assert.deepEqual(checks([run('a', 1, 'interrupted')]), [1, 1, '检查 1 项 · 1 项没过'], 'one cut off earlier did not pass');
});

test('a rerun with no result yet takes back a pass, never a failure, and its own end decides', () => {
  const again = run('a2', 2, 'running', {}, 'a');
  assert.equal(checks([passed('a1', 1, 'a'), again]), null);
  assert.equal(checks([passed('a1', 1, 'a'), again, end(5)]), null);
  assert.deepEqual(checks([failed('a1', 1, 'a'), again]).slice(0, 2), [1, 1]);
  assert.deepEqual(checks([failed('a1', 1, 'a'), again, end(5)]).slice(0, 2), [1, 1]);
  assert.deepEqual(checks([failed('a1', 1, 'a'), passed('a2', 2, 'a')]).slice(0, 2), [1, 0]);
  assert.deepEqual(checks([passed('a1', 1, 'a'), failed('a2', 2, 'a')]).slice(0, 2), [1, 1]);
});

test('a check that ended in a state its CLI did not name is not called passed, unless its output says so', () => {
  const unknown = run('a', 1, 'unknown'), told = run('a', 1, 'unknown', { output: 'ℹ pass 3\nℹ fail 0' });
  assert.equal(checks([unknown]), null);
  assert.equal(stepText(steps([unknown])[0], t), '运行测试，完成');
  assert.deepEqual(checks([told]).slice(0, 2), [1, 0]);
  assert.equal(stepText(steps([told])[0], t), '运行测试：3 项全部通过');
  assert.equal(stepText(steps([passed('a', 1)])[0], t), '运行测试，通过');
});
