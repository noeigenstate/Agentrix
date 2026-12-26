const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { randomUUID } = require('node:crypto');
const { createClaudeSession } = require('../electron/features/claude-sdk/session.cjs');
const { createRouter } = require('../electron/features/native-session/router.cjs');
const { fakeSdk } = require('./fixtures/claude-sdk.cjs');
const { harness, opening, textBlock, finish, stream } = require('./fixtures/claude-real.cjs');
const { waitFor } = require('../scripts/wait.mjs');

const realCli = process.env.AGENTRIX_REAL_CLAUDE;

function open(t, { spec = {}, loadSdk, routed = false, ...deps }) {
  const events = [], emit = event => events.push(event);
  const fullSpec = { agent: 'claude', owner: 'gui', projectId: 'p', terminalId: 't', runtimeSessionId: randomUUID(),
    cwd: __dirname, env: {}, model: 'claude-sonnet-4-5', ...spec };
  const create = (own, send) => createClaudeSession(own, send, {
    loadSdk, resolveExecutable: async () => process.execPath, credentials: { read: () => 'sk-ant-offline-hunt-not-real' },
    usage: { record: () => ({ snapshot: {}, deltaUsdMicros: 0 }) }, ...deps });
  const session = routed ? throughRouter(fullSpec, create, emit) : create(fullSpec, emit);
  t.after(() => session.close());
  return { session, events, of: type => events.filter(event => event.type === type).map(event => event.payload) };
}

// The same session as the window drives it: every call and event passes the router.
function throughRouter(spec, create, emit) {
  let runtime, id;
  const router = createRouter({ settings: { get: () => ({}) }, emit, resolveSpec: () => ({ ...spec }),
    claude: { facts: () => [], usage: { summary: () => ({}) }, create: (own, send) => runtime = create(own, send) } });
  return { start: async () => { ({ runtimeSessionId: id } = await router.start('t', { agent: 'claude' })); },
    send: message => router.send('t', id, message), answer: (requestId, answer) => router.answer('t', id, requestId, answer),
    interrupt: () => router.interrupt('t', id), applyRouting: seat => router.applyRouting('t', seat), activity: () => runtime.activity(), close: () => router.close() };
}

// A session on the scripted SDK: each turn's messages are the test's own.
async function scripted(t, options = {}) {
  const fake = fakeSdk({ auto: false, init: false }), sets = [];
  const sdk = { query: spec => Object.assign(fake.sdk.query(spec), { setModel: async model => { sets.push(model); await options.modelChange?.promise; }, applyFlagSettings: async flags => { sets.push(flags); }, mcpServerStatus: async () => [], supportedModels: async () => [], supportedCommands: async () => [] }) };
  const f = open(t, { loadSdk: async () => sdk, ...options });
  await f.session.start();
  const begin = async id => {
    await f.session.send({ clientMessageId: id, text: id });
    await waitFor(() => fake.inputs.some(input => input.uuid === id), 'the message reaches the CLI');
    fake.emit({ type: 'system', subtype: 'init', session_id: fake.sessionId, apiKeySource: 'ANTHROPIC_API_KEY', model: 'fake', mcp_servers: [] });
  };
  const end = async id => {
    const before = f.of('turn.completed').length;
    fake.emit({ type: 'assistant', uuid: randomUUID(), user_message_uuid: id, message: { id: randomUUID(), content: [{ type: 'text', text: 'ok' }] } });
    fake.emit({ type: 'result', uuid: randomUUID(), user_message_uuid: id, user_message_uuids: [id], subtype: 'success', terminal_reason: 'completed',
      queued_turn_count: 0, total_cost_usd: 0.1, modelUsage: {} });
    await waitFor(() => f.of('turn.completed').length > before, 'the turn ends');
  };
  // The main turn is over and its background sub-agent waits for the owner.
  const helperWaits = async () => {
    await begin('go');
    fake.emit({ type: 'system', subtype: 'background_tasks_changed', tasks: [{ task_id: 'agent-1', run_id: '1', tool_use_id: 'toolu_1' }] });
    await waitFor(() => f.session.activity().count === 1, 'the sub-agent is in the background');
    const helper = f.ask('agent-1');
    await end('go');
    return { helper, requestId: f.of('request.opened').at(-1).requestId };
  };
  return Object.assign(f, { fake, sets, begin, end, helperWaits, ask: (agentID, signal) => fake.calls.at(-1).options.canUseTool('Bash', { command: 'npm test' }, { toolUseID: randomUUID(), agentID, signal }) });
}

test('an approval a background sub-agent asks for stays open when the main turn ends, and its answer reaches the sub-agent', async t => {
  const { session, fake, begin, end, ask, of } = await scripted(t, { spec: { permissions: 'ask' } });
  await begin('go');
  fake.emit({ type: 'system', subtype: 'background_tasks_changed', tasks: [{ task_id: 'agent-1', run_id: '1', tool_use_id: 'toolu_1' }] });
  await waitFor(() => session.activity().count === 1, 'the sub-agent is in the background');
  const own = ask(), helper = ask('agent-1'), requestId = of('request.opened').at(-1).requestId;
  await end('go');
  assert.equal((await own).behavior, 'deny', 'the ended turn’s own approval is gone');
  assert.deepEqual(of('request.resolved').filter(row => row.requestId === requestId), []);
  assert.equal(of('session.state').at(-1).state, 'waiting');
  session.answer(requestId, { decision: 'allow' });
  assert.equal((await helper).behavior, 'allow');
  assert.equal(of('session.state').at(-1).state, 'idle');

  const lost = ask('agent-1');
  fake.end();
  assert.equal((await lost).behavior, 'deny', 'a CLI that ends takes its approvals with it');
});

const SEAT = { model: 'claude-opus-4-5', effort: 'high', fast: false };
for (const routed of [false, true]) test(`a new model, depth or speed leaves a background sub-agent and its approval alone, and a Stop still ends them${routed ? ', through the router' : ''}`, async t => {
  const { session, fake, sets, helperWaits, ask, of } = await scripted(t, { routed, spec: { permissions: 'ask' } });
  const { helper, requestId } = await helperWaits();
  await session.applyRouting(SEAT);
  assert.deepEqual([fake.interrupts.length, fake.closes.length, of('request.resolved').length], [0, 0, 0]);
  assert.deepEqual(sets, [SEAT.model, { effortLevel: 'high', fastMode: false }], 'the running query takes the new seat');
  session.answer(requestId, { decision: 'allow' });
  assert.equal((await helper).behavior, 'allow');

  // What the sub-agent asks after a change reaches the owner too, also one made while nothing was asked.
  await session.applyRouting({ ...SEAT, effort: 'low' });
  const next = ask('agent-1');
  assert.equal(of('request.opened').length, 2);
  assert.equal(of('session.state').at(-1).state, 'waiting');
  await session.interrupt();
  assert.equal((await next).behavior, 'deny');
  assert.equal(fake.interrupts.length, 1);
});

test('what a background sub-agent asks for while the model changes waits for the change, then has its card', async t => {
  const modelChange = Promise.withResolvers();
  const { session, fake, sets, helperWaits, ask, of } = await scripted(t, { modelChange, spec: { permissions: 'ask' } });
  const { helper } = await helperWaits(), change = session.applyRouting(SEAT);
  await waitFor(() => sets.length, 'the change is under way');
  const next = ask('agent-1');
  assert.equal(of('request.opened').length, 1, 'no card during the change');
  modelChange.resolve(); await change;
  await waitFor(() => of('request.opened').length === 2, 'the card opens after the change');
  assert.deepEqual([of('request.resolved').length, of('session.state').at(-1).state, fake.interrupts.length], [0, 'waiting', 0]);
  for (const { requestId } of of('request.opened')) session.answer(requestId, { decision: 'allow' });
  assert.deepEqual([(await helper).behavior, (await next).behavior], ['allow', 'allow']);
});

for (const [name, end] of [['a Stop', f => f.session.interrupt()], ['a close', f => { void f.session.close(); }], ['a query that ends', f => f.fake.end()],
  ['a cancel of the call', f => f.call.abort()]]) test(`${name} during a model change denies at once what a sub-agent asked for meanwhile, and no card follows`, async t => {
  const modelChange = Promise.withResolvers(), f = await scripted(t, { modelChange, spec: { permissions: 'ask' } });
  const { helper, requestId } = await f.helperWaits();
  f.session.answer(requestId, { decision: 'allow' }); await helper;
  const change = f.session.applyRouting(SEAT).catch(() => {});
  await waitFor(() => f.sets.length, 'the change is under way');
  f.call = new AbortController();
  const next = f.ask('agent-1', f.call.signal);
  await end(f);
  assert.equal((await next).behavior, 'deny');
  if (name === 'a Stop') assert.equal(f.fake.interrupts.length, 1, 'the sub-agent is stopped as with its card open');
  modelChange.resolve(); await change;
  assert.equal(f.of('request.opened').length, 1);
});

test('a !command runs while only a background sub-agent waits for the owner, and its card stays answerable', async t => {
  const ran = Promise.withResolvers(), runCommand = () => ran.promise;
  const { session, fake, helperWaits, end, ask, of } = await scripted(t, { spec: { permissions: 'ask' }, runCommand });
  const { helper, requestId } = await helperWaits(), last = () => of('session.state').at(-1).state;
  const shell = session.shell('sh', 'ls');
  assert.equal(last(), 'waiting', 'the card still waits');
  assert.throws(() => session.shell('sh2', 'ls'), /当前正在工作/);
  session.answer(requestId, { decision: 'allow' });
  assert.deepEqual([(await helper).behavior, last()], ['allow', 'running']);
  const next = ask('agent-1');
  ran.resolve({ exitCode: 0, stdout: 'hi', stderr: '', closed: Promise.resolve() });
  assert.equal((await shell).exitCode, 0);
  await waitFor(() => fake.inputs.some(input => input.uuid === 'sh'), 'the output reaches the CLI');
  assert.throws(() => session.shell('sh3', 'ls'), /当前正在工作/, 'its turn runs');
  await end('sh');
  assert.equal(last(), 'waiting');
  session.answer(of('request.opened').at(-1).requestId, { decision: 'allow' });
  assert.deepEqual([(await next).behavior, last()], ['allow', 'idle']);
});

for (const routed of [false, true]) test(`a new seat during a turn still stops it with its approvals${routed ? ', through the router' : ''}`, async t => {
  const { session, fake, begin, ask } = await scripted(t, { routed, spec: { permissions: 'ask' } });
  await begin('go');
  await waitFor(() => fake.calls.length, 'the query is open');
  const own = ask();
  await session.applyRouting(SEAT);
  assert.equal((await own).behavior, 'deny');
  assert.equal(fake.interrupts.length, 1);
});

test('a new seat stops a running !command and keeps the approval a background sub-agent asked for meanwhile', async t => {
  const runCommand = ({ signal }) => new Promise(resolve => signal.addEventListener('abort', () => resolve({ exitCode: null, stdout: '', stderr: '', closed: Promise.resolve() })));
  const { session, fake, helperWaits, ask, of } = await scripted(t, { spec: { permissions: 'ask' }, runCommand });
  const { helper, requestId } = await helperWaits();
  session.answer(requestId, { decision: 'allow' }); await helper;
  const shell = session.shell('sh', 'sleep'), waiting = ask('agent-1');
  await session.applyRouting(SEAT);
  assert.equal((await shell).exitCode, null);
  assert.deepEqual([fake.interrupts.length, of('session.state').at(-1).state], [0, 'waiting']);
  session.answer(of('request.opened').at(-1).requestId, { decision: 'allow' });
  assert.equal((await waiting).behavior, 'allow');
});

test('a !command on a freed conversation asks the host to wake it, and a refused wake says its output was not sent', async t => {
  const order = [], runCommand = async () => { order.push('command'); return { exitCode: 0, stdout: 'hi', stderr: '', closed: Promise.resolve() }; };
  let hostWake = async () => { order.push('room'); if (order.length > 4) throw Object.assign(new Error('no room'), { code: 'no_room' }); await session.wake(); };
  const { session, fake, begin, end } = await scripted(t, { spec: { requestWake: () => hostWake() }, runCommand });
  await begin('first'); await end('first');
  assert.equal(await session.park(), true);
  await session.shell('sh', 'echo hi');
  assert.deepEqual([order, fake.calls.length, session.parked], [['command', 'room'], 2, false]);
  await waitFor(() => fake.inputs.some(input => input.uuid === 'sh'), 'the output reaches the CLI');
  fake.emit({ type: 'system', subtype: 'init', session_id: fake.sessionId, apiKeySource: 'ANTHROPIC_API_KEY', model: 'fake', mcp_servers: [] });
  await end('sh');
  assert.equal(await session.park(), true);
  order.push('again');
  await assert.rejects(session.shell('sh2', 'echo hi'), /输出未发送给模型/);
  assert.deepEqual([fake.calls.length, session.parked], [2, true]);
  // A stop while the host makes room starts nothing afterwards.
  const room = Promise.withResolvers(); let asked = false;
  hostWake = () => { asked = true; return room.promise; };
  const stopped = session.shell('sh3', 'echo hi').catch(error => error);
  await waitFor(() => asked, 'the host is asked');
  await session.interrupt(); room.resolve(); await stopped;
  assert.deepEqual([fake.calls.length, session.parked], [2, true]);
});

test('the SDK starts a role’s Claude Code below normal priority and the owner’s as it is, and a role that cannot start still says why', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-hunt-claude-')), cli = path.join(dir, 'claude.mjs');
  t.after(() => fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }));
  fs.writeFileSync(cli, `import { createRequire } from 'node:module';
    process.argv.splice(2, 0, 'claude'); createRequire(import.meta.url)(${JSON.stringify(path.join(__dirname, 'fixtures/claude-sdk-cli.cjs'))});`);
  const env = { PATH: path.dirname(process.execPath), HOME: dir, USERPROFILE: dir, CLAUDE_CONFIG_DIR: dir, AGENTRIX_FAKE_NODE: process.execPath, AGENTRIX_FAKE_CLI: path.join(__dirname, 'fixtures/claude-sdk-cli.cjs'),
    AGENTRIX_FAKE_OUTPUT: dir, ...(process.env.SystemRoot && { SystemRoot: process.env.SystemRoot }) };
  const sdk = await import(pathToFileURL(require.resolve('@anthropic-ai/claude-agent-sdk')).href);
  const started = async (owner, extra) => {
    const f = open(t, { spec: { owner, allow: ['**'], cwd: dir, env: { ...env, ...extra } }, loadSdk: async () => sdk, resolveExecutable: async () => cli,
      executableVersion: () => ({ version: '2.1.317', release: true }) });
    await f.session.start();
    return f;
  };
  const priorityOf = async owner => {
    const { session } = await started(owner);
    await session.prepareResume({ allowFresh: true });
    const { pid } = fs.readFileSync(path.join(dir, 'claude-wire.jsonl'), 'utf8').trim().split('\n').map(JSON.parse).findLast(row => row.spawn);
    const priority = os.getPriority(pid);
    await session.close();
    return priority;
  };
  assert.deepEqual([await priorityOf('dispatch'), await priorityOf('gui')], [os.constants.priority.PRIORITY_BELOW_NORMAL, os.getPriority()]);
  const refused = await started('dispatch', { AGENTRIX_FAKE_NO_BWRAP: '1' });
  await assert.rejects(refused.session.prepareResume({ allowFresh: true }), /bubblewrap is required/);
});

for (const reseated of [false, true]) test(`real Claude Code: a background sub-agent’s approval is still answerable after the main turn ended${reseated ? ' and the owner chose another model' : ''}`, { skip: !realCli && 'set AGENTRIX_REAL_CLAUDE', timeout: 60000 }, async t => {
  const call = (name, input) => [{ type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: `toolu_${randomUUID().replaceAll('-', '')}`, name, input: {} } },
    { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: JSON.stringify(input) } }, { type: 'content_block_stop', index: 0 }];
  let main = null, answered = false; const models = [];
  const h = await harness(t, (data, response) => {
    const text = JSON.stringify(data.messages), helper = !text.includes('MAIN_TASK'), results = text.includes('"tool_result"');
    if (helper && results) answered = true;
    if (helper) return [opening(data), ...results ? [...textBlock(0, 'HELPER DONE'), ...finish('end_turn')] : [...call('Bash', { command: 'node -e "require(\'fs\').writeFileSync(\'made.txt\',\'1\')"', description: 'make' }), ...finish('tool_use')]];
    if (!results) return [opening(data), ...call('Agent', { description: 'helper', prompt: 'HELPER_TASK', subagent_type: 'general-purpose', run_in_background: true }), ...finish('tool_use')];
    if (main) { models.push(data.model); return [opening(data), ...textBlock(0, 'NOTED'), ...finish('end_turn')]; }
    main = () => response.end(stream([...textBlock(0, 'MAIN DONE'), ...finish('end_turn')]));
    return { events: [opening(data)], hold: true };
  });
  const f = open(t, { routed: reseated, spec: { cwd: h.cwd, env: h.env, permissions: 'ask' }, loadSdk: async () => h.sdk, resolveExecutable: async () => realCli,
    credentials: { read: () => h.env.ANTHROPIC_API_KEY } });
  await f.session.start();
  await f.session.send({ clientMessageId: randomUUID(), text: 'MAIN_TASK' });
  await waitFor(() => main && f.of('request.opened').length, 'the sub-agent asks while the main turn runs');
  main();
  await waitFor(() => f.of('turn.completed').length, 'the main turn ends');
  if (reseated) await f.session.applyRouting(SEAT);
  assert.deepEqual(f.of('request.resolved'), []);
  f.session.answer(f.of('request.opened')[0].requestId, { decision: 'allow' });
  await waitFor(() => answered, 'the sub-agent goes on with the command’s result');
  assert.equal(fs.existsSync(path.join(h.cwd, 'made.txt')), true);
  if (reseated) await waitFor(() => models.includes(SEAT.model), 'the main agent goes on with the new model');
  await f.session.close(); // before the harness removes the folder the CLI runs in
});
