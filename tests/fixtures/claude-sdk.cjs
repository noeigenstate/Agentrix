const { randomUUID } = require('node:crypto');
function channel() {
  const items = []; let wake, done = false, failure;
  return { put(value) { items.push(value); wake?.(); }, end() { done = true; wake?.(); },
    fail(error) { failure = error; done = true; wake?.(); },
    async *[Symbol.asyncIterator]() {
      while (!done || items.length) { if (items.length) yield items.shift(); else await new Promise(resolve => { wake = resolve; }); }
      if (failure) throw failure;
    } };
}
// The process a query starts through the session's own spawn, as the SDK does. Its input ends with the query: `leaves` then goes at once,
// `stays` lives on although the query has ended, until kill().
const CLI = { leaves: "process.stdin.resume().on('end', () => process.exit())", stays: 'setInterval(() => {}, 1000)' };
// `recalls`: a Claude Code that drops its unread messages on interrupt({ cancelQueued: true }), as the bundled 2.1.332 does: each gets a
// 'cancelled' notice and stands in the answer, which comes before any result. A result follows only for a turn that runs: none when all
// it had were messages no turn had started. `answer`: a promise the answer waits for.
function fakeSdk({ auto = true, source = 'ANTHROPIC_API_KEY', preflightSource = 'ANTHROPIC_API_KEY', sessionId = randomUUID(), closeError = false,
  init = true, interruptResult = true, uniqueSessions = false, tokenSource = 'none', cli, recalls = false, answer } = {}) {
  let output = channel();
  const calls = [], inputs = [], closes = [], interrupts = [], modes = [], processes = [];
  let count = 0;
  const sdk = { query(spec) {
    const current = output = channel(), unread = new Set(), { put } = current; let initialized = false, turn = null;
    current.put = value => {
      const ids = [...value.user_message_uuids || [], value.user_message_uuid, value.state === 'started' && value.command_uuid].filter(Boolean);
      for (const id of ids) unread.delete(id);
      if (value.type === 'result') turn = null;
      else if (ids.length || value.type === 'assistant') turn = [...new Set([...turn || [], ...ids])];
      put(value);
    };
    const currentSessionId = spec.options.resume || (uniqueSessions ? randomUUID() : sessionId);
    calls.push(spec);
    const child = cli && spec.options.spawnClaudeCodeProcess?.({ command: process.execPath, args: ['-e', CLI[cli]], env: process.env });
    if (child) processes.push(child);
    void (async () => {
      for await (const input of spec.prompt) {
        inputs.push(input); unread.add(input.uuid);
        if (!initialized && init) {
          initialized = true;
          for (const state of ['queued', 'started']) current.put({ type: 'command_lifecycle', command_uuid: input.uuid, state, uuid: randomUUID(), session_id: currentSessionId });
          current.put({ type: 'system', subtype: 'init', session_id: currentSessionId, apiKeySource: source, model: 'fake-model', ...(recalls && { capabilities: ['interrupt_cancel_queued_v1'] }) });
        }
        if (auto) {
          current.put({ type: 'assistant', uuid: randomUUID(), user_message_uuid: input.uuid, message: { id: randomUUID(), content: [{ type: 'text', text: 'fake answer' }] } });
          current.put({ type: 'result', uuid: randomUUID(), user_message_uuid: input.uuid, user_message_uuids: [input.uuid], subtype: 'success', terminal_reason: 'completed', queued_turn_count: 0,
            total_cost_usd: ++count * 0.1, modelUsage: { fake: { inputTokens: count * 10, cacheReadInputTokens: 2, cacheCreationInputTokens: 3, outputTokens: count * 4, contextWindow: 100 } } });
        }
      }
    })().catch(() => {});
    return { [Symbol.asyncIterator]: () => current[Symbol.asyncIterator](),
      async initializationResult() { return { account: { apiKeySource: preflightSource, tokenSource } }; },
      async setPermissionMode(mode) { modes.push(mode); return { mode }; },
      close() { closes.push(spec); child?.stdin.end(); closeError ? current.fail(Object.assign(new Error('fake abort'), { name: 'AbortError' })) : current.end(); },
      async interrupt(options) {
        interrupts.push(spec);
        const cancelled = recalls && options?.cancelQueued ? [...unread] : null, ran = turn;
        for (const id of cancelled || []) { unread.delete(id); current.put({ type: 'command_lifecycle', command_uuid: id, state: 'cancelled', uuid: randomUUID(), session_id: currentSessionId }); }
        await answer;
        if (interruptResult && (!recalls || ran)) current.put({ type: 'result', uuid: randomUUID(), is_error: true, subtype: 'error_during_execution',
          total_cost_usd: count * 0.1, modelUsage: {}, ...(recalls && ran.length && { user_message_uuids: ran }), ...(typeof interruptResult === 'object' ? interruptResult : {}) });
        if (recalls) return { still_queued: cancelled ? [] : [...unread], ...(cancelled && { cancelled }) };
      } };
  } };
  const alive = () => processes.filter(child => child.exitCode === null && child.signalCode === null);
  const kill = () => Promise.all(alive().map(child => new Promise(resolve => { child.once('exit', resolve); child.kill('SIGKILL'); })));
  return { sdk, calls, inputs, closes, interrupts, modes, processes, alive, kill, emit: value => output.put(value), fail: error => output.fail(error), end: () => output.end(), sessionId };
}
module.exports = { fakeSdk, channel };
