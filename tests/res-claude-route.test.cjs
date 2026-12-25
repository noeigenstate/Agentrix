const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createClaudeSession } = require('../electron/features/claude-sdk/session.cjs');
const { fakeSdk } = require('./fixtures/claude-sdk.cjs');

const OPUS = 'claude-opus-5-5', SONNET = 'claude-sonnet-5-5';
const DEPTHS = ['low', 'medium', 'high', 'xhigh', 'max'];
const none = { model: null, effort: null, fast: null };

async function open(t, seat, { owner = 'gui', ...query } = {}) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-claude-route-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const fake = fakeSdk({ auto: false, init: false }), start = fake.sdk.query, events = [], waiting = new Set(), sets = [];
  fake.sdk.query = spec => Object.assign(start(spec), { setModel: async model => { sets.push(model); },
    applyFlagSettings: async flags => { sets.push(flags); }, mcpServerStatus: async () => [], ...query });
  const spec = { cwd, owner, agent: 'claude', projectId: 'p', terminalId: 't', runtimeSessionId: 'route', env: {}, ...seat };
  const session = createClaudeSession(spec, event => {
    events.push(event);
    for (const waiter of waiting) if (waiter.match(event)) { waiting.delete(waiter); waiter.resolve(event); }
  }, { loadSdk: async () => fake.sdk, resolveExecutable: async () => process.execPath,
    credentials: { read: () => 'sk-ant-api03-fake-test-value-never-real' }, usage: { record: () => ({ snapshot: {}, deltaUsdMicros: 0 }) } });
  t.after(() => session.close());
  await session.start();
  const wait = match => new Promise(resolve => waiting.add({ match, resolve }));
  const routing = () => events.findLast(event => event.type === 'routing.updated')?.payload;
  // One turn in the order the CLI reports it: the prompt it started, its settings, the reply, a hook with the depth, the end.
  async function turn(ran, { init = {}, reply = {} } = {}) {
    const id = randomUUID(), idle = wait(event => event.type === 'session.state' && event.payload.state === 'idle');
    await session.send({ clientMessageId: id, text: 'work' });
    fake.emit({ type: 'command_lifecycle', command_uuid: id, state: 'started' });
    fake.emit({ type: 'system', subtype: 'init', session_id: fake.sessionId, apiKeySource: 'ANTHROPIC_API_KEY', model: ran.model, mcp_servers: [],
      ...(ran.fast != null && { fast_mode_state: ran.fast ? 'on' : 'off' }), ...init });
    const began = wait(event => event.type === 'input.receipt' && event.payload.clientMessageId === id && event.payload.status === 'consumed');
    fake.emit({ type: 'assistant', uuid: randomUUID(), user_message_uuid: id,
      message: { id: randomUUID(), model: ran.model, content: [{ type: 'text', text: 'reply' }], ...reply } });
    await began;
    const { UserPromptSubmit, Stop } = fake.calls.at(-1).options.hooks;
    await UserPromptSubmit[0].hooks[0]({ prompt_id: id });
    if (ran.effort) await Stop[0].hooks[0]({ prompt_id: id, session_crons: [], background_tasks: [], effort: { level: ran.effort } });
    fake.emit({ type: 'result', uuid: randomUUID(), user_message_uuid: id, user_message_uuids: [id], subtype: 'success', terminal_reason: 'completed',
      queued_turn_count: 0, total_cost_usd: 0.1, modelUsage: {} });
    await idle;
    return routing();
  }
  return { session, spec, fake, events, sets, routing, turn, wait };
}

for (const effort of DEPTHS) for (const fast of [false, true]) {
  const seat = { model: OPUS, effort, fast };
  test(`Claude at ${effort}${fast ? ' fast' : ''}: start, resume, change and wake confirm nothing early and tell each difference`, async t => {
    const start = await open(t, seat), resume = await open(t, { ...seat, providerSessionId: randomUUID() });
    const change = await open(t, { model: SONNET, effort: 'high', fast: false }), wake = await open(t, seat);
    await change.turn({ model: SONNET, effort: 'high', fast: false });
    await change.session.applyRouting(seat);
    assert.deepEqual(change.sets, [OPUS, { effortLevel: effort, fastMode: fast }]);
    assert.partialDeepStrictEqual(change.routing(), { declared: seat, effective: seat, observed: none, reason: null });
    await wake.turn(seat);
    assert.equal(await wake.session.park(), true, JSON.stringify(wake.session.parkable()));
    const other = effort === 'low' ? 'high' : 'low';
    for (const f of [start, resume, change, wake]) {
      assert.partialDeepStrictEqual(await f.turn(seat), { declared: seat, effective: seat, observed: seat, reason: null });
      const { model, effort: depth, fast: speed } = f.fake.calls.at(-1).options;
      if (f !== change) assert.deepEqual([model, depth, speed], [OPUS, effort, undefined]);
      const lower = await f.turn({ ...seat, effort: other });
      assert.partialDeepStrictEqual(lower, { declared: seat, observed: { model: OPUS, effort: other }, reason: 'effort_mismatch' });
      assert.equal(lower.notice, `设置的是 ${OPUS} · ${effort}，实际运行的是 ${OPUS} · ${other}。`);
      assert.equal((await f.turn({ model: OPUS })).reason, 'effort_mismatch', 'a turn that names no depth clears nothing');
      assert.partialDeepStrictEqual(await f.turn({ ...seat, model: SONNET }), { declared: seat, observed: { model: SONNET }, reason: 'model_mismatch' });
      assert.equal((await f.turn({ ...seat, fast: false })).reason, fast ? 'fast_unsupported' : null);
      const right = await f.turn(seat);
      assert.deepEqual([right.reason, right.notice], [null, undefined]);
    }
  });
}

test('a difference outlives a parked query and a change of another setting, and a newly chosen model starts unknown', async t => {
  const f = await open(t, { model: OPUS, effort: 'xhigh', fast: false });
  await f.turn({ model: SONNET, effort: 'xhigh', fast: false });
  assert.equal(await f.session.park(), true);
  await f.session.applyRouting({ model: OPUS, effort: 'max', fast: false });
  assert.partialDeepStrictEqual(f.routing(), { declared: { model: OPUS, effort: 'max' }, effective: none, observed: none, reason: 'model_mismatch' });
  await f.session.applyRouting({ model: 'claude-haiku-5-5', effort: 'max', fast: false });
  assert.partialDeepStrictEqual(f.routing(), { effective: none, observed: none, reason: null });
});

test('a change that stops a turn and retires its query is confirmed by nobody until the next query reports', async t => {
  const seat = { model: SONNET, effort: 'xhigh', fast: true };
  const f = await open(t, { model: OPUS, effort: 'high', fast: false }, { interrupt: async () => f.fake.emit({ type: 'result', uuid: randomUUID(),
    is_error: true, subtype: 'error_during_execution', queued_turn_count: 1, total_cost_usd: 0, modelUsage: {} }) });
  const seen = f.wait(event => event.type === 'routing.updated');
  await f.session.send({ clientMessageId: 'running', text: 'work' });
  f.fake.emit({ type: 'system', subtype: 'init', session_id: f.fake.sessionId, apiKeySource: 'ANTHROPIC_API_KEY', model: OPUS });
  await seen;
  await f.session.applyRouting(seat);
  assert.deepEqual([f.sets, f.fake.closes.length], [[], 1]);
  assert.partialDeepStrictEqual(f.routing(), { declared: seat, effective: none, observed: none, reason: null });
  assert.partialDeepStrictEqual(await f.turn(seat), { declared: seat, effective: seat, observed: seat, reason: null });
});

test('suffixes, dates and aliases of the chosen model are no difference, and a reply alone tells one', async t => {
  for (const [chosen, ran, reason] of [
    [`${OPUS}[1m]`, OPUS, null], [OPUS, `${OPUS}[1m]`, null], [OPUS, `${OPUS}-20260901`, null], ['opus', 'claude-opus-5-6', null],
    ['opus', SONNET, 'model_mismatch'], [null, SONNET, null], [OPUS, 'claude-opus-5-4', 'model_mismatch'],
  ]) {
    const f = await open(t, { model: chosen, effort: 'high', fast: false });
    assert.equal((await f.turn({ model: ran })).reason, reason, `${chosen} → ${ran}`);
  }
  const f = await open(t, { model: OPUS, effort: 'high', fast: true });
  const told = await f.turn({ model: OPUS, effort: 'low', fast: true }, { reply: { model: SONNET, usage: { speed: 'standard' } } });
  assert.deepEqual(f.events.filter(event => event.type === 'routing.updated').slice(-3).map(event => event.payload.reason),
    ['fast_unsupported', 'effort_mismatch', 'model_mismatch'], 'each difference has its own report');
  assert.partialDeepStrictEqual(told, { observed: { model: SONNET, fast: false }, reason: 'model_mismatch' });
});
