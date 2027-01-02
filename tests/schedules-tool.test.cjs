const test = require('node:test');
const assert = require('node:assert/strict');
const { scheduleTool } = require('../electron/features/schedules/tool.cjs');
const { validInput } = require('../integration/role-artifacts.cjs');

const definition = (name, description, properties, required = []) => ({ name, description, inputSchema: { type: 'object', properties, required, additionalProperties: false } });
function toolWith(ask, conductor = true) {
  const { tool, run } = scheduleTool(definition, validInput);
  return { tool, run: args => run(args, () => conductor, async (bootstrap, binding, ...request) => {
    assert.deepEqual([bootstrap, binding], ['boot', { cwd: '/work', leadControl: true }]);
    return ask(...request);
  }, 'boot', '/work') };
}

test('the tool hands what the lead gave to main and its answer back', async () => {
  const asked = [], { tool, run } = toolWith(async (...args) => { asked.push(args); return { jobs: [] }; });
  assert.equal(tool.name, 'schedule');
  const add = { action: 'add', text: 'Check the site.', weekly: { days: ['mon'], time: '09:00' } };
  for (const args of [add, { action: 'list' }, { action: 'remove', id: 'ab' }]) assert.deepEqual(await run(args), { jobs: [] });
  assert.deepEqual(asked.map(([method, payload]) => [method, payload.action]), [['schedule', 'add'], ['schedule', 'list'], ['schedule', 'remove']]);
  assert.deepEqual(asked[0][1], add);
});

test('wrong arguments never reach main, and a refusal or a broken connection is said in words', async () => {
  const silent = toolWith(() => assert.fail('asked'));
  for (const args of [{}, { action: 'stop' }, { action: 'add', every: { minutes: 9 } }, { action: 'add', weekly: { days: ['mon'] } }, { action: 'list', more: 1 }]) {
    await assert.rejects(silent.run(args), /Invalid schedule arguments/);
  }
  await assert.rejects(toolWith(() => assert.fail('asked'), false).run({ action: 'list' }), /Conductor mode is off/);
  const answering = answer => toolWith(async () => answer).run({ action: 'list' });
  await assert.rejects(answering({ refused: 'At most 20.' }), /^Error: At most 20\.$/);
  await assert.rejects(answering({ available: false }), /Nothing was done/);
  const failing = error => toolWith(async () => { throw error; }).run({ action: 'list' });
  await assert.rejects(failing(Object.assign(new Error('x'), { uncertain: true })), /list/);
  await assert.rejects(failing(Object.assign(new Error('x'), { category: 'dispatch.conductor_off' })), /Conductor mode is off/);
  await assert.rejects(failing(new Error('x')), /Nothing was done/);
});
