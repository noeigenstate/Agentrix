'use strict';
// A Claude role's saved finish_role ends its turn: the model is asked for nothing more after the step that saved it.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { createClaudeRuntime } = require('../electron/features/claude-sdk/index.cjs');
const { queryOptions } = require('../electron/features/claude-sdk/query.cjs');
const { createPolicy } = require('../electron/features/claude-sdk/policy.cjs');
const { turnResult } = require('../electron/features/claude-sdk/result.cjs');
const { fakeSdk } = require('./fixtures/claude-sdk.cjs');
const { harness, opening, textBlock, finish } = require('./fixtures/claude-real.cjs');

const FINISH = 'mcp__agentrix_role__finish_role';
const key = 'sk-ant-api03-fake-test-value-never-real';
const safeStorage = { isEncryptionAvailable: () => true, encryptString: value => Buffer.from([...value].reverse().join('')),
  decryptString: value => [...value.toString()].reverse().join('') };
const roleServer = { command: process.execPath, args: ['role-tools'], toolNames: ['finish_role'] };
const directory = t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-finish-turn-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};
const optionsOf = (spec, onTurnEnd) => queryOptions(spec, { key, executable: process.execPath, abort: new AbortController(), version: '2.1.341',
  policy: createPolicy(spec), canUseTool: async () => ({ behavior: 'deny', message: 'unused' }), onTurnEnd });
const hook = (options, name) => options.hooks[name][0].hooks[0];
const call = (name, id, input = {}) => ({ tool_name: name, tool_input: input, tool_use_id: id });
async function step(options, calls, succeeded) {
  for (const item of calls.filter(item => succeeded.includes(item.tool_use_id))) {
    assert.deepEqual(await hook(options, 'PostToolUse')({ hook_event_name: 'PostToolUse', ...item, tool_response: [] }), {});
  }
  return hook(options, 'PostToolBatch')({ hook_event_name: 'PostToolBatch', tool_calls: calls });
}

test('a role turn ends after the step whose finish_role was saved, and only then', async t => {
  const cwd = directory(t), spec = { owner: 'dispatch', cwd, allow: ['**'], env: {}, roleServer };
  let ended = 0;
  const options = optionsOf(spec, () => { ended++; });
  // A step with another call ends only once every call of it has finished: PostToolBatch runs after all of them.
  const saved = [call(FINISH, 'a', { answer: 'done' }), call('Bash', 'b', { command: 'echo hi' })];
  assert.deepEqual(await step(options, saved, ['a', 'b']), { continue: false });
  assert.equal(ended, 1);
  // A refused handback never reaches PostToolUse: its error goes back to the role, which keeps its turn to try again.
  assert.deepEqual(await step(options, [call(FINISH, 'c', { answer: 'bad' })], []), {});
  assert.deepEqual(await step(options, [call('Bash', 'd')], ['d']), {});
  // A sub-agent's calls never end the role's turn.
  await hook(options, 'PostToolUse')({ hook_event_name: 'PostToolUse', agent_id: 'child', ...call(FINISH, 'e'), tool_response: [] });
  assert.deepEqual(await hook(options, 'PostToolBatch')({ hook_event_name: 'PostToolBatch', agent_id: 'child', tool_calls: [call(FINISH, 'e')] }), {});
  assert.equal(ended, 1);
});

test("only a role with its result server has the handback stop; a lead's session has none for finish_role", async t => {
  const cwd = directory(t);
  assert.equal(optionsOf({ owner: 'dispatch', cwd, allow: ['**'], env: {} }).hooks.PostToolBatch, undefined);
  assert.equal(optionsOf({ owner: 'gui', cwd, env: {} }).hooks.PostToolBatch, undefined);
  let ended = 0;
  const lead = optionsOf({ owner: 'gui', cwd, env: {}, roleServer: { command: process.execPath, args: ['lead'] } }, () => { ended++; });
  assert.deepEqual(await step(lead, [call(FINISH, 'a', { answer: 'done' })], ['a']), {});
  assert.equal(ended, 0);
});

test("the turn a role's handback stopped completes as a normal end; another hook's stop is still an interruption", async t => {
  const dir = directory(t), fake = fakeSdk({ auto: false }), events = [];
  const runtime = createClaudeRuntime({ directory: dir, safeStorage, loadSdk: async () => fake.sdk, resolveExecutable: async () => process.execPath });
  runtime.credentials.save(key);
  const session = runtime.create({ cwd: dir, worktree: dir, agent: 'claude', owner: 'dispatch', allow: ['**'], terminalId: 'role', projectId: 'project',
    runtimeSessionId: randomUUID(), env: { PATH: '' }, roleServer }, event => events.push(event));
  t.after(() => session.close());
  await session.start();
  await session.send({ clientMessageId: randomUUID(), text: 'work' });
  for (let i = 0; i < 500 && !fake.inputs.length; i++) await new Promise(resolve => setTimeout(resolve, 2));
  const options = fake.calls[0].options;
  fake.emit({ type: 'assistant', uuid: randomUUID(), message: { id: randomUUID(), model: 'claude-sonnet-5-5',
    content: [{ type: 'tool_use', id: 'saved', name: FINISH, input: { answer: 'done' } }] } });
  assert.deepEqual(await step(options, [call(FINISH, 'saved', { answer: 'done' })], ['saved']), { continue: false });
  fake.emit({ type: 'result', uuid: randomUUID(), subtype: 'success', is_error: false, terminal_reason: 'hook_stopped', queued_turn_count: 0,
    total_cost_usd: 0.1, usage: { input_tokens: 1, output_tokens: 1 }, modelUsage: {} });
  for (let i = 0; i < 500 && !events.some(event => event.type === 'turn.completed'); i++) await new Promise(resolve => setTimeout(resolve, 2));
  const completed = events.find(event => event.type === 'turn.completed');
  assert.equal(completed?.payload.status, 'completed');
  assert.equal(completed.payload.terminalReason, 'completed');
  assert.equal(completed.payload.error, null);
  // A project hook's stop without a saved handback keeps its own meaning.
  assert.equal(turnResult({ subtype: 'success', is_error: false, terminal_reason: 'hook_stopped' }).status, 'interrupted');
});

// The real Claude Code: its PostToolBatch `continue: false` ends the turn before another model request, as a success.
const cli = process.env.AGENTRIX_REAL_CLAUDE;
const SERVER = `const { serve } = require(process.argv[2]);
const tool = { name: 'finish_role', description: 'save', inputSchema: { type: 'object', properties: { answer: { type: 'string' } }, required: ['answer'] } };
serve({ name: 'agentrix_role', roles: { list: () => [tool], tools: { async finish_role(input) {
  if (input.answer === 'refused') throw new Error('Handback refused: try again');
  return { saved: true, calls: 1 };
} } } });
`;
const toolUse = (index, name, input) => [{ type: 'content_block_start', index, content_block: { type: 'tool_use', id: `toolu_${randomUUID().replaceAll('-', '')}`, name, input: {} } },
  { type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: JSON.stringify(input) } }, { type: 'content_block_stop', index }];

for (const answer of ['saved', 'refused']) {
  test(`real CLI: a ${answer} finish_role ${answer === 'saved' ? 'ends the turn after its step' : 'leaves the turn to the role'}`,
    { skip: !cli && 'set AGENTRIX_REAL_CLAUDE', timeout: 60000 }, async t => {
      const bodies = [];
      const f = await harness(t, data => {
        bodies.push(JSON.stringify(data.messages));
        if (bodies.length > 1) return [opening(data), ...textBlock(0, 'REPEATED HANDBACK'), ...finish('end_turn')];
        return [opening(data), ...toolUse(0, FINISH, { answer }), ...toolUse(1, 'Bash', { command: 'echo step-done > step-done.txt', description: 'probe' }), ...finish('tool_use')];
      });
      const server = path.join(f.cwd, '..', 'role-server.cjs');
      fs.writeFileSync(server, SERVER);
      const spec = { owner: 'dispatch', cwd: f.cwd, env: f.env, model: 'claude-sonnet-4-5', allow: ['**'],
        roleServer: { command: process.execPath, args: [server, path.resolve(__dirname, '../integration/role-tools.cjs')], toolNames: ['finish_role'] } };
      let ended = false;
      const role = queryOptions(spec, { key: f.env.ANTHROPIC_API_KEY, executable: cli, abort: new AbortController(), policy: createPolicy(spec),
        canUseTool: async (_name, input) => ({ behavior: 'allow', updatedInput: input }), onTurnEnd: () => { ended = true; } });
      const pick = ['hooks', 'mcpServers', 'allowedTools', 'tools', 'disallowedTools', 'permissionMode', 'systemPrompt'];
      const result = await f.run(Object.fromEntries(pick.map(name => [name, role[name]])));
      if (answer === 'saved') {
        assert.equal(bodies.length, 1, 'no model request follows the saved handback');
        assert.equal(ended, true);
        assert.equal(result.terminal_reason, 'hook_stopped');
        assert.equal(turnResult(result, { turnEnded: ended }).status, 'completed');
      } else {
        assert.equal(ended, false);
        assert.equal(bodies.length, 2, 'the refusal goes back to the role');
        assert.match(bodies[1], /Handback refused: try again/);
        assert.equal(result.terminal_reason, 'completed');
      }
      // The other call of the step ran to its end before the turn ended.
      assert.equal(fs.readFileSync(path.join(f.cwd, 'step-done.txt'), 'utf8').trim(), 'step-done');
    });
}
