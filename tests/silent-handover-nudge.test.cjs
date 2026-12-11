'use strict';
// A lead that passed the owner's message to a role (start_role with toOwner) has nothing to say: its turn ends after that
// step, so no empty reply is asked for and Claude Code never adds its "[Your previous response had no visible output…]" turn.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { createClaudeRuntime } = require('../electron/features/claude-sdk/index.cjs');
const { queryOptions, turnState } = require('../electron/features/claude-sdk/query.cjs');
const { createPolicy } = require('../electron/features/claude-sdk/policy.cjs');
const { turnResult } = require('../electron/features/claude-sdk/result.cjs');
const { fakeSdk } = require('./fixtures/claude-sdk.cjs');
const { harness, opening, finish } = require('./fixtures/claude-real.cjs');

const START = 'mcp__agentrix__start_role';
const NUDGE = 'Your previous response had no visible output';
const key = 'sk-ant-api03-fake-test-value-never-real';
const safeStorage = { isEncryptionAvailable: () => true, encryptString: value => Buffer.from([...value].reverse().join('')),
  decryptString: value => [...value.toString()].reverse().join('') };
const leadServer = { command: process.execPath, args: ['lead-tools'], env: {} };
const directory = t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-handover-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};
const optionsOf = (spec, onTurnEnd, turn) => queryOptions(spec, { key, executable: process.execPath, abort: new AbortController(), version: '2.1.341',
  policy: createPolicy(spec), canUseTool: async () => ({ behavior: 'deny', message: 'unused' }), onTurnEnd, turn });
const hook = (options, name) => options.hooks[name][0].hooks[0];
const call = (name, id, input = {}) => ({ tool_name: name, tool_input: input, tool_use_id: id });
async function step(options, calls, succeeded) {
  for (const item of calls.filter(item => succeeded.includes(item.tool_use_id))) {
    await hook(options, 'PostToolUse')({ hook_event_name: 'PostToolUse', ...item, tool_response: [] });
  }
  return hook(options, 'PostToolBatch')({ hook_event_name: 'PostToolBatch', tool_calls: calls });
}

test("a lead's turn ends after a successful toOwner start_role, and after no other start", async t => {
  let ended = 0;
  const lead = optionsOf({ owner: 'gui', cwd: directory(t), env: {}, roleServer: leadServer }, () => { ended++; });
  assert.deepEqual(await step(lead, [call(START, 'a', { seat: 'backend', toOwner: true })], ['a']), { continue: false });
  assert.equal(ended, 1);
  // A start the tool refused goes back to the lead; a start without toOwner leaves the lead its turn to go on.
  assert.deepEqual(await step(lead, [call(START, 'b', { seat: 'backend', toOwner: true })], []), {});
  assert.deepEqual(await step(lead, [call(START, 'c', { seat: 'backend', brief: 'part' })], ['c']), {});
  assert.equal(ended, 1);
  // A role's session has no lead tools: a call of that name there ends nothing.
  const role = optionsOf({ owner: 'dispatch', cwd: directory(t), allow: ['**'], env: {}, roleServer: { command: process.execPath, args: ['role'] } });
  assert.deepEqual(await step(role, [call(START, 'd', { toOwner: true })], ['d']), {});
});

// The pass-through ends the turn only as the step's one call, in a turn that started no role before it: any other call's result
// or error, and a role started earlier in the turn, still go back to the lead.
test("a toOwner start_role beside any other call, or after a start earlier in the turn, leaves the lead its turn", async t => {
  let ended = 0;
  const turn = turnState();
  const lead = optionsOf({ owner: 'gui', cwd: directory(t), env: {}, roleServer: leadServer }, () => { ended++; }, turn);
  const pass = id => call(START, id, { seat: 'backend', toOwner: true });
  const beside = [
    [call(START, 'b1', { seat: 'qa', brief: 'part' }), ['a1', 'b1']],
    [call(START, 'b2', { seat: 'qa', brief: 'part' }), ['a2']],
    [call('Read', 'b3', { file_path: 'x' }), ['a3', 'b3']],
    [call('mcp__agentrix__memory_search', 'b4', { query: 'x' }), ['a4']],
    [call(START, 'b5', { seat: 'qa', brief: 'part', wakeAlone: true }), ['a5', 'b5']],
    [call(START, 'b6', { seat: 'qa', brief: 'part', wakeAlone: true }), ['a6']],
  ];
  for (const [index, [other, succeeded]] of beside.entries()) {
    assert.deepEqual(await step(lead, [pass(`a${index + 1}`), other], succeeded), {}, other.tool_use_id);
    turn.clear();
  }
  assert.equal(ended, 0);
  // A role started, or tried, by an earlier step of the turn: the later pass-through alone still goes back to the lead.
  for (const earlier of [[call(START, 'c1', { seat: 'qa', brief: 'part' }), ['c1']], [call(START, 'c2', { seat: 'qa' }), []],
    [call(START, 'c3', { seat: 'qa', brief: 'part', wakeAlone: true }), ['c3']], [call(START, 'c4', { seat: 'qa', wakeAlone: true }), []]]) {
    assert.deepEqual(await step(lead, [earlier[0]], earlier[1]), {});
    assert.deepEqual(await step(lead, [call('Read', `${earlier[0].tool_use_id}r`)], [`${earlier[0].tool_use_id}r`]), {});
    assert.deepEqual(await step(lead, [pass(`${earlier[0].tool_use_id}p`)], [`${earlier[0].tool_use_id}p`]), {}, earlier[0].tool_use_id);
    turn.clear();
  }
  assert.equal(ended, 0);
  // Another tool in an earlier step starts no role: the pass-through alone after it ends the turn.
  assert.deepEqual(await step(lead, [call('Read', 'd')], ['d']), {});
  assert.deepEqual(await step(lead, [pass('e')], ['e']), { continue: false });
  assert.equal(ended, 1);
});

// A Claude Code without PostToolBatch runs only PostToolUse: what it records lasts until the session clears the turn.
test('the turn record holds one turn at most: the session clears it as each turn ends', async t => {
  const turn = turnState();
  const lead = optionsOf({ owner: 'gui', cwd: directory(t), env: {}, roleServer: leadServer }, () => {}, turn);
  for (let i = 0; i < 50; i++) {
    await hook(lead, 'PostToolUse')({ hook_event_name: 'PostToolUse', ...call(START, `old${i}`, { seat: 'backend', toOwner: true }), tool_response: [] });
  }
  turn.started = true;
  assert.equal(turn.succeeded.size, 50);
  turn.clear();
  assert.deepEqual([turn.succeeded.size, turn.started], [0, false]);
});

test('the owner session reports the turn a toOwner handover ended as completed and stays open', async t => {
  const dir = directory(t), fake = fakeSdk({ auto: false }), events = [];
  const runtime = createClaudeRuntime({ directory: dir, safeStorage, loadSdk: async () => fake.sdk, resolveExecutable: async () => process.execPath });
  runtime.credentials.save(key);
  const session = runtime.create({ cwd: dir, worktree: dir, agent: 'claude', owner: 'gui', terminalId: 'lead', projectId: 'project',
    runtimeSessionId: randomUUID(), env: { PATH: '' }, roleServer: leadServer }, event => events.push(event));
  t.after(() => session.close());
  await session.start();
  await session.send({ clientMessageId: randomUUID(), text: 'please pass this on' });
  for (let i = 0; i < 500 && !fake.inputs.length; i++) await new Promise(resolve => setTimeout(resolve, 2));
  fake.emit({ type: 'assistant', uuid: randomUUID(), message: { id: randomUUID(), model: 'claude-sonnet-5-5',
    content: [{ type: 'tool_use', id: 'pass', name: START, input: { seat: 'backend', toOwner: true } }] } });
  assert.deepEqual(await step(fake.calls[0].options, [call(START, 'pass', { seat: 'backend', toOwner: true })], ['pass']), { continue: false });
  fake.emit({ type: 'result', uuid: randomUUID(), subtype: 'success', is_error: false, terminal_reason: 'hook_stopped', queued_turn_count: 0,
    total_cost_usd: 0.1, usage: { input_tokens: 1, output_tokens: 1 }, modelUsage: {} });
  for (let i = 0; i < 500 && !events.some(event => event.type === 'turn.completed'); i++) await new Promise(resolve => setTimeout(resolve, 2));
  const completed = events.find(event => event.type === 'turn.completed');
  assert.equal(completed?.payload.status, 'completed');
  assert.equal(completed.payload.error, null);
  assert.equal(fake.closes.length, 0, 'an owner query stays open at idle');
});

// Each turn of a lead session after a pass-through starts afresh: the owner's next message and a role's end notice (an internal
// message) open turns of their own, and what an earlier turn saw is gone once its result has come.
test("after a pass-through ended its turn, the owner's next message and a role's notice each start a new turn", async t => {
  const dir = directory(t), fake = fakeSdk({ auto: false }), events = [];
  const runtime = createClaudeRuntime({ directory: dir, safeStorage, loadSdk: async () => fake.sdk, resolveExecutable: async () => process.execPath });
  runtime.credentials.save(key);
  const session = runtime.create({ cwd: dir, worktree: dir, agent: 'claude', owner: 'gui', terminalId: 'lead', projectId: 'project',
    runtimeSessionId: randomUUID(), env: { PATH: '' }, roleServer: leadServer }, event => events.push(event));
  t.after(() => session.close());
  await session.start();
  const completed = () => events.filter(event => event.type === 'turn.completed');
  // One turn: the message goes in, each step's calls run their hooks, and the CLI's result ends it.
  async function turn(text, internal, steps, stopped, last = async () => {}) {
    const inputs = fake.inputs.length, done = completed().length;
    await session.send({ clientMessageId: randomUUID(), text, ...(internal && { internal: true }) });
    for (let i = 0; i < 500 && fake.inputs.length === inputs; i++) await new Promise(resolve => setTimeout(resolve, 2));
    assert.equal(fake.inputs.length, inputs + 1, `${text} reaches the CLI`);
    const options = fake.calls.at(-1).options, answers = [];
    for (const [calls, succeeded] of steps) {
      fake.emit({ type: 'assistant', uuid: randomUUID(), message: { id: randomUUID(), model: 'claude-sonnet-5-5',
        content: calls.map(item => ({ type: 'tool_use', id: item.tool_use_id, name: item.tool_name, input: item.tool_input })) } });
      answers.push(await step(options, calls, succeeded));
    }
    await last(options);
    fake.emit({ type: 'result', uuid: randomUUID(), subtype: 'success', is_error: false, terminal_reason: stopped ? 'hook_stopped' : 'completed',
      queued_turn_count: 0, total_cost_usd: 0.1, usage: { input_tokens: 1, output_tokens: 1 }, modelUsage: {} });
    for (let i = 0; i < 500 && completed().length === done; i++) await new Promise(resolve => setTimeout(resolve, 2));
    assert.equal(completed().at(-1)?.payload.status, 'completed', text);
    return answers;
  }
  const pass = id => call(START, id, { seat: 'backend', toOwner: true });
  assert.deepEqual(await turn('pass this on', false, [[[pass('p1')], ['p1']]], true), [{ continue: false }]);
  // A turn that starts a role and ends as usual; the result clears what it saw, so the next pass-through alone ends its turn.
  assert.deepEqual(await turn('split the work', false, [[[call(START, 's1', { seat: 'qa', brief: 'part' })], ['s1']]], false), [{}]);
  assert.deepEqual(await turn('a role ended', true, [[[pass('p2')], ['p2']]], true), [{ continue: false }]);
  assert.deepEqual(await turn('and this one', false, [[[pass('p3')], ['p3']]], true), [{ continue: false }]);
  // A pass-through a CLI without PostToolBatch saw succeed is forgotten with its turn: a later step naming it ends nothing.
  await turn('an old CLI', false, [], false, options => hook(options, 'PostToolUse')({ hook_event_name: 'PostToolUse', ...pass('old'), tool_response: [] }));
  assert.deepEqual(await turn('next', false, [[[pass('old')], []]], false), [{}]);
  assert.equal(fake.closes.length, 0, 'an owner query stays open at idle');
});

// The real Claude Code: a reply with nothing visible after a tool step draws its nudge turn; the lead's stop asks for none.
const cli = process.env.AGENTRIX_REAL_CLAUDE;
const SERVER = `const { serve } = require(process.argv[2]);
const tool = { name: 'start_role', description: 'start', inputSchema: { type: 'object', properties: { seat: { type: 'string' }, toOwner: { type: 'boolean' } } } };
serve({ name: 'agentrix', roles: { list: () => [tool], tools: { async start_role(input) {
  if (input.seat === 'refused') throw new Error('Start refused: no such seat');
  return { id: 'run', seat: input.seat };
} } } });
`;
const toolUse = (index, name, input) => [{ type: 'content_block_start', index, content_block: { type: 'tool_use', id: `toolu_${randomUUID().replaceAll('-', '')}`, name, input: {} } },
  { type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: JSON.stringify(input) } }, { type: 'content_block_stop', index }];

for (const toOwner of [true, false]) {
  test(`real CLI: a silent reply after a start_role ${toOwner ? 'with toOwner is never asked for' : 'without toOwner still draws the nudge'}`,
    { skip: !cli && 'set AGENTRIX_REAL_CLAUDE', timeout: 60000 }, async t => {
      const bodies = [];
      const f = await harness(t, data => {
        bodies.push(JSON.stringify(data.messages));
        if (bodies.length === 1) return [opening(data), ...toolUse(0, START, { seat: 'backend', toOwner }), ...finish('tool_use')];
        return [opening(data), ...finish('end_turn')];
      });
      const server = path.join(f.cwd, '..', 'lead-server.cjs');
      fs.writeFileSync(server, SERVER);
      const spec = { owner: 'gui', cwd: f.cwd, env: f.env, model: 'claude-sonnet-4-5',
        roleServer: { command: process.execPath, args: [server, path.resolve(__dirname, '../integration/role-tools.cjs')] } };
      let ended = false;
      const lead = queryOptions(spec, { key: f.env.ANTHROPIC_API_KEY, executable: cli, abort: new AbortController(), policy: createPolicy(spec),
        canUseTool: async (_name, input) => ({ behavior: 'allow', updatedInput: input }), onTurnEnd: () => { ended = true; } });
      const result = await f.run({ hooks: lead.hooks, mcpServers: lead.mcpServers, permissionMode: lead.permissionMode });
      if (toOwner) {
        assert.equal(bodies.length, 1, 'no reply is asked for after the handover');
        assert.equal(turnResult(result, { turnEnded: ended }).status, 'completed');
      } else {
        assert.equal(ended, false);
        assert.ok(bodies.some(body => body.includes(NUDGE)), 'Claude Code itself sends the nudge after an empty reply');
      }
    });
}

// The real Claude Code: a pass-through beside another start, or after a start the tool refused earlier in the turn, ends nothing,
// so both results reach the model. The second also shows PostToolBatch names a failed call.
const CASES = {
  'beside another start': [[[0, { seat: 'backend', toOwner: true }], [1, { seat: 'qa', brief: 'part' }]]],
  'after a refused start': [[[0, { seat: 'refused', brief: 'part' }]], [[0, { seat: 'backend', toOwner: true }]]],
};
for (const [name, steps] of Object.entries(CASES)) {
  test(`real CLI: a toOwner start_role ${name} leaves the lead its turn`, { skip: !cli && 'set AGENTRIX_REAL_CLAUDE', timeout: 60000 }, async t => {
    const bodies = [];
    const f = await harness(t, data => {
      bodies.push(JSON.stringify(data.messages));
      const calls = steps[bodies.length - 1];
      if (!calls) return [opening(data), ...finish('end_turn')];
      return [opening(data), ...calls.flatMap(([index, input]) => toolUse(index, START, input)), ...finish('tool_use')];
    });
    const server = path.join(f.cwd, '..', 'lead-server.cjs');
    fs.writeFileSync(server, SERVER);
    const spec = { owner: 'gui', cwd: f.cwd, env: f.env, model: 'claude-sonnet-4-5',
      roleServer: { command: process.execPath, args: [server, path.resolve(__dirname, '../integration/role-tools.cjs')] } };
    let ended = false;
    const lead = queryOptions(spec, { key: f.env.ANTHROPIC_API_KEY, executable: cli, abort: new AbortController(), policy: createPolicy(spec),
      canUseTool: async (_name, input) => ({ behavior: 'allow', updatedInput: input }), onTurnEnd: () => { ended = true; } });
    const result = await f.run({ hooks: lead.hooks, mcpServers: lead.mcpServers, permissionMode: lead.permissionMode });
    assert.equal(ended, false);
    assert.ok(bodies.length > steps.length, 'the model is asked again after the pass-through');
    assert.notEqual(result.terminal_reason, 'hook_stopped');
    if (name === 'after a refused start') assert.match(bodies[1], /Start refused: no such seat/);
    else assert.equal((bodies[1].match(/tool_result/g) || []).length, 2, 'both results go back');
  });
}
