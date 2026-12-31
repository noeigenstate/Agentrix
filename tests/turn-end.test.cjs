// Which steps of a lead leave it nothing to say (turn-end.cjs), in the running session and in a saved conversation.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { ENDS_TURN, turnEnds, savedTurnEnds } = require('../electron/features/claude-sdk/turn-end.cjs');

const [DISCUSS, BATCH, START] = ['discuss', 'start_roles', 'start_role'].map(name => 'mcp__agentrix__' + name);
const reply = failed => [{ type: 'text', text: JSON.stringify({ started: [{ id: 'r1' }], failed }, null, 2) }];
const ok = reply([]), partial = reply([{ index: 1, error: 'busy' }]);

// Each step lists [tool, its result, its input]; no result: the call was refused.
function live(steps) {
  const rule = turnEnds(ENDS_TURN.lead);
  return steps.map((step, at) => {
    const calls = step.map(([tool_name, tool_response, tool_input = {}], index) => ({ tool_name, tool_input, tool_use_id: `${at}-${index}`, tool_response }));
    for (const call of calls) if (call.tool_response) rule.succeeded(call);
    return rule.step(calls);
  }).at(-1);
}
function saved(steps) {
  const rule = savedTurnEnds();
  steps.forEach((step, at) => {
    step.forEach(([name, , input = {}], index) => rule.call(`m${at}`, { name, input, id: `${at}-${index}` }));
    step.forEach(([, response], index) => rule.result(`${at}-${index}`, response ?? 'refused', !!response));
  });
  return rule.ended();
}

test('a discussion ends the lead’s turn as start_roles does; a refused one does not', () => {
  for (const [name, steps, ends] of [
    ['a discussion', [[[DISCUSS, ok]]], true],
    ['beside other starts', [[[DISCUSS, ok], [START, ok], [BATCH, ok]]], true],
    ['refused', [[[DISCUSS]]], false],
    ['refused beside a start that succeeded', [[[DISCUSS], [BATCH, ok]]], false],
    ['one researcher did not start', [[[DISCUSS, partial]]], false],
    ['beside a read', [[[DISCUSS, ok], ['Read', ok]]], false],
    ['single starts alone', [[[START, ok], [START, ok]]], false],
    ['a pass-through after a discussion of the same turn', [[[DISCUSS, ok], ['Read', ok]], [[START, ok, { toOwner: true }]]], false],
  ]) assert.deepEqual([live(steps), saved(steps)], [ends, ends], name);
});
