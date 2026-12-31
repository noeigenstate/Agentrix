// The calls after which the session has nothing left to say: a role's saved handback, and a lead's pass-through of the owner's
// message to a role (toOwner), after which its rules leave it silent. Another model reply would only repeat the handback, or be
// empty, which Claude Code answers by asking the model once more for visible output. A pass-through ends the turn only as the
// step's one call in a turn that started no role before it (`alone`): another call's result or error, or a role started earlier
// in the turn, is still the lead's to answer.
// A lead's batch start (`start_roles`, or `discuss`, which starts its researchers as one) ends the turn too, as a step whose every
// call is a role start that succeeded (`batches`): the batch wakes the lead when its roles end, so a reply now would only say they started.
const LEAD_START = 'mcp__agentrix__start_role', LEAD_BATCHES = ['mcp__agentrix__start_roles', 'mcp__agentrix__discuss'];
const LEAD_STARTS = [LEAD_START, ...LEAD_BATCHES];
const ENDS_TURN = {
  role: { ends: name => name === 'mcp__agentrix_role__finish_role', alone: false },
  lead: { ends: (name, input) => name === LEAD_START && input?.toOwner === true, alone: true, batches: LEAD_BATCHES },
};
// What was seen of the current turn: the ending calls that succeeded, the role starts that succeeded, and whether a step started
// a role. The session clears it as each turn ends (its result), so a CLI that runs no PostToolBatch never lets it grow past one turn.
function turnState() {
  const state = { succeeded: new Set(), dispatched: new Set(), started: false,
    clear() { state.succeeded.clear(); state.dispatched.clear(); state.started = false; } };
  return state;
}
// A batch start's result names the roles it could not start (`failed`, role-tools.cjs); the lead is left its turn to answer for them.
function startFailed(response) {
  const blocks = typeof response === 'string' ? [{ text: response }] : Array.isArray(response) ? response : Array.isArray(response?.content) ? response.content : [];
  return blocks.some(block => typeof block?.text === 'string' && /"failed":\s*\[\s*\{/.test(block.text));
}
// A step of role starts alone, one of them a batch start, every one of which succeeded.
const batchStarted = (batches, calls, dispatched) => !!batches && calls.some(call => batches.includes(call.tool_name))
  && calls.every(call => LEAD_STARTS.includes(call.tool_name) && dispatched.has(call.tool_use_id));
// The one rule for a turn that ends on a call, for the running session (query.cjs turnEndHooks) and for a saved conversation
// (savedTurnEnds): `succeeded` takes each call that succeeded, `step` all calls of a finished step and says whether the turn ends there.
// A call has the fields Claude Code's hooks give it.
function turnEnds({ ends, alone, batches }, turn = turnState()) {
  return {
    clear: turn.clear,
    succeeded({ tool_name: name, tool_input: input, tool_use_id: id, tool_response: response }) {
      if (ends(name, input)) turn.succeeded.add(id);
      if (batches && LEAD_STARTS.includes(name) && !startFailed(response)) turn.dispatched.add(id);
    },
    step(calls) {
      const ended = calls.some(call => turn.succeeded.has(call.tool_use_id)) && (!alone || calls.length === 1 && !turn.started)
        || batchStarted(batches, calls, turn.dispatched);
      for (const call of calls) { turn.succeeded.delete(call.tool_use_id); turn.dispatched.delete(call.tool_use_id); }
      if (calls.some(call => LEAD_STARTS.includes(call.tool_name))) turn.started = true;
      if (ended) turn.clear();
      return ended;
    },
  };
}
// The rule over the records of a saved conversation, where a step is the calls of one assistant message. A role's and a lead's tools
// have different names, so both are read. `ended`: the last step has all its results and ended its turn.
function savedTurnEnds() {
  const rules = Object.values(ENDS_TURN).map(rule => turnEnds(rule)), open = new Set();
  let messageId = null, calls = [];
  const settle = () => { const step = calls; calls = []; return rules.map(rule => rule.step(step)).includes(true); };
  return {
    clear() { calls = []; open.clear(); for (const rule of rules) rule.clear(); },
    call(id, block) {
      if (id !== messageId) { settle(); open.clear(); messageId = id; }
      calls.push({ tool_name: block.name, tool_input: block.input, tool_use_id: block.id }); open.add(block.id);
    },
    result(id, response, succeeded) {
      const call = open.delete(id) && calls.find(item => item.tool_use_id === id);
      if (call && succeeded) for (const rule of rules) rule.succeeded({ ...call, tool_response: response });
    },
    ended: () => !open.size && settle(),
  };
}

module.exports = { ENDS_TURN, turnState, turnEnds, savedTurnEnds };
