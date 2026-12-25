const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { queryOptions } = require('../electron/features/claude-sdk/query.cjs');
const { writeBootstrap, removeBootstrap, updateBootstrapLead, updateDispatchSeats, updateBootstrapMode } = require('../electron/features/terminal-events/bootstrap-file.cjs');
const { argumentsOf, commandOf, WorkerOutput } = require('../integration/dispatch.cjs');
const { seatRouting } = require('../integration/agent-event.cjs');
const { adapterOfModel, agentOfModel } = require('../electron/features/routing/seat-rules.mjs');
const { CLAUDE_EFFORT, agentOfModel: workerAgentOfModel } = require('../electron/features/agents/call-seat.cjs');

const seats = {
  designer: { model: 'claude-sonnet-5-5', agentModel: 'sonnet', effort: 'high', fast: false },
  developer: { model: 'gpt-6.2-sol', effort: 'xhigh', fast: true },
  qa: { model: 'claude-opus-5[1m]', effort: 'high' },
  reviewer: { model: 'opus', effort: 'adaptive' },
};
const input = { description: '[designer] Mockup role library', prompt: 'Make a sketch', model: 'haiku', effort: 'medium', run_in_background: true };
const hook = (tool_input = input, tool_name = 'Agent', hook_event_name = 'PreToolUse') =>
  ({ tool_input, tool_name, hook_event_name, session_id: 'fixture', tool_use_id: 'toolu_1' });
const developer = { model: 'opus', effort: 'low' };
const frontend = { model: 'claude-sonnet-5-5', agentModel: 'sonnet', effort: 'high' };
const specialtyCases = [
  ['developer/frontend', { developer, frontend }, frontend],
  ['developer/frontend', { frontend }, frontend],
  ['developer/frontend', { developer }, developer],
  ['developer/frontend', {}, null],
  ['x-mobile', { 'x-mobile': frontend }, frontend],
  ['x-mobile', { developer }, null],
];
module.exports = { specialtyCases };

const deferred = () => ({ behavior: 'defer' });
test("a lead's Agent and Task calls are refused in conductor mode at the moment of the call and run untouched in native mode", async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'own-agents-')), bootstrapFile = path.join(directory, 'lead.json');
  const abort = new AbortController();
  t.after(() => { abort.abort(); fs.rmSync(directory, { recursive: true, force: true }); });
  const lead = policy => queryOptions({ env: {}, cwd: process.cwd(), owner: 'gui', bootstrapFile, seatsMap: seats }, { key: 'synthetic', abort, policy }).hooks;
  const hooks = lead(deferred), [matcher] = hooks.PreToolUse, pre = matcher.hooks[0];
  assert.equal(matcher.onFailure, 'block');
  assert.equal(hooks.PostToolUse, undefined, 'no hook rewrites or reports an Agent call any more');
  updateBootstrapMode(bootstrapFile, false);
  for (const tool of ['Agent', 'Task']) assert.deepEqual(await pre(hook(input, tool)), {}, 'native mode: Claude Code runs its own sub-agent, seat label or not');
  // The owner switches the running session: the same hook, asked again, refuses.
  updateBootstrapMode(bootstrapFile, true);
  for (const tool of ['Agent', 'Task']) {
    const { hookSpecificOutput: decision } = await pre(hook(input, tool));
    assert.equal(decision.hookEventName, 'PreToolUse');
    assert.equal(decision.permissionDecision, 'deny');
    assert.match(decision.permissionDecisionReason, /own sub-agents are off.*start_role.*Do not call this tool again/);
    assert.equal(decision.updatedInput, undefined);
  }
  assert.deepEqual(await pre(hook({ command: 'node --version' }, 'Bash')), {}, "every other tool stays with the owner's rules");
  updateBootstrapMode(bootstrapFile, false);
  assert.deepEqual(await pre(hook()), {}, 'and back in native mode the call runs again');
  await assert.rejects(lead(() => { throw new Error('policy failed'); }).PreToolUse[0].hooks[0](hook()), /policy failed/);
});

test('Codex dispatch resolves its seat before admission through the private bootstrap snapshot', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'dispatch-seats-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const file = path.join(directory, 'dispatch.json'), env = { AGENTRIX_BOOTSTRAP: file };
  writeBootstrap({ file, eventServer: { name: 'fixture', address: '/fixture' }, dispatchSeats: seats });
  const argv = ['codex', '--role', 'investigate', '--title', 'Test', '--cwd', '.', '--brief', 'brief.md', '--out', 'out.md', '--seat', 'developer/backend'];
  const launch = argumentsOf(argv, env);
  assert.deepEqual([launch.model, launch.effort, launch.fast], ['gpt-6.2-sol', 'xhigh', true]);
  updateDispatchSeats(file, { developer: { model: 'gpt-6.2-astra', effort: 'high', fast: false } });
  assert.equal(argumentsOf(argv, env).model, 'gpt-6.2-astra');
  assert.equal(argumentsOf(argv, { ...env, AGENTRIX_SEATS: JSON.stringify(seats) }).model, 'gpt-6.2-astra');
  assert.equal(argumentsOf([...argv, '--model', 'gpt-explicit', '--effort', 'medium', '--fast'], env).model, 'gpt-6.2-astra');
  const frozenEnv = { ...env, AGENTRIX_SEATS: JSON.stringify(seats) };
  const oldFlags = [...argv, '--model', launch.model, '--effort', launch.effort, '--fast'];
  for (const launchEnv of [env, frozenEnv]) {
    const stale = argumentsOf(oldFlags, launchEnv);
    assert.deepEqual([stale.model, stale.effort, stale.fast], ['gpt-6.2-astra', 'high', false]);
  }
  updateDispatchSeats(file, { developer });
  assert.throws(() => argumentsOf(oldFlags, env), /uses claude/);
  assert.deepEqual(JSON.parse(updateDispatchSeats(file, { ...seats, padding: '\u754c'.repeat(5200) })),
    { format: 'agentrix.seat-map', version: 1, seats: null });
  assert.equal(argumentsOf(argv, env).model, launch.model);
  assert.equal(argumentsOf(argv, { ...env, AGENTRIX_SEATS: JSON.stringify(seats) }).model, launch.model);
  removeBootstrap(file);
  assert.equal(fs.existsSync(file + '.seats'), false);
  assert.equal(fs.existsSync(file + '.launch-seats'), false);
});

test('a Windows sharing violation retries the atomic seat write', { skip: process.platform !== 'win32' }, t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'dispatch-seats-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const file = path.join(directory, 'dispatch.json'), rename = fs.renameSync;
  updateDispatchSeats(file, seats);
  let attempts = 0;
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (++attempts <= 2) throw Object.assign(new Error('busy'), { code: attempts === 1 ? 'EPERM' : 'EBUSY' });
    return rename(from, to);
  });
  updateDispatchSeats(file, { developer });
  assert.equal(attempts, 3);
  assert.deepEqual(JSON.parse(fs.readFileSync(file + '.seats', 'utf8')), { format: 'agentrix.seat-map', version: 1, seats: { developer } });
  assert.deepEqual(fs.readdirSync(directory), ['dispatch.json.seats']);
});

test('a failed dispatch seat snapshot write leaves the required bootstrap usable', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'dispatch-seats-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const file = path.join(directory, 'dispatch.json'), sidecar = file + '.seats';
  fs.mkdirSync(sidecar);
  const snapshot = writeBootstrap({ file, eventServer: { name: 'fixture', address: '/fixture' }, sessionKey: 'fixture-key', dispatchSeats: seats });
  assert.equal(snapshot, undefined);
  const bootstrap = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(bootstrap.sessionKey, 'fixture-key');
  assert.equal(bootstrap.pipeName, process.platform === 'win32' ? 'fixture' : '/fixture');
  assert.equal(Object.hasOwn(bootstrap, 'dispatchSeats'), false);
});

test('the CLI registry and the carried CJS helper agree on Claude model family and built-in effort values', () => {
  const ids = ['opus', 'haiku', 'sonnet', 'fable', 'claude-internal', 'opus-next', 'gpt-6.2-sol', 'o4-mini', 'x-claude-opus'];
  assert.deepEqual(ids.map(workerAgentOfModel), ids.map(agentOfModel));
  const effortValues = ['low', 'medium', 'high', 'xhigh', 'max', 'adaptive', 'HIGH'];
  assert.deepEqual(effortValues.filter(effort => CLAUDE_EFFORT.test(effort)), adapterOfModel('sonnet').manifest.models.efforts);
});

test('dispatch uses provider settings and leaves missing effort and speed unreported', () => {
  const output = new WorkerOutput('codex');
  output.nativeRouting({ declared: { model: 'gpt-6.2-sol', effort: 'high', fast: true }, effective: { model: 'gpt-6.2-sol' } });
  assert.deepEqual(output.routing(), { model: 'gpt-6.2-sol', effort: null, fast: null });
  output.nativeRouting({ effective: { model: 'gpt-6.2-sol', effort: 'medium', fast: false } });
  assert.deepEqual(output.routing(), { model: 'gpt-6.2-sol', effort: 'medium', fast: false });
  output.nativeRouting({ effective: { model: 'gpt-6.2-sol', effort: 'high', fast: true }, observed: { effort: 'max', fast: false } });
  assert.deepEqual(output.routing(), { model: 'gpt-6.2-sol', effort: 'max', fast: false });
});
