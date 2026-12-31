const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createClaudeSession } = require('../electron/features/claude-sdk/session.cjs');
const { createRouter } = require('../electron/features/native-session/router.cjs');
const { createHostInputs } = require('../electron/features/native-session/host-inputs.cjs');
const { createSessionPresentation } = require('../electron/app/session-presentation.cjs');
const { updateBootstrapMode } = require('../electron/features/terminal-events/bootstrap-file.cjs');
const { validEvent } = require('../electron/features/native-session/validate.cjs');
const { adapterOf } = require('../electron/features/cli-adapters/registry.cjs');
const { fakeSdk } = require('./fixtures/claude-sdk.cjs');

const SEAT = { model: 'claude-opus-5-6', effort: 'high', fast: false };
const PLAIN = { fastMode: false, autoMemoryEnabled: false, autoDreamEnabled: false };
const CONDUCTOR = '总指挥模式不使用 Ultracode：它会运行 Claude 自己的工作流，而这里的每个助手都是团队角色。';
const UNSUPPORTED = '当前 Claude 模型或版本不支持 Ultracode，本对话未启用。';
const UNCONFIRMED = '未能切换 Ultracode，消息已照常发送；发送下一条消息时会再试一次。';

function fixture(t, seat, { conductor = false, query = {}, answer = async (_value, take) => take() } = {}) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-ultracode-')), bootstrapFile = path.join(cwd, 'pane.json');
  const mode = value => updateBootstrapMode(bootstrapFile, value);
  mode(conductor);
  const fake = fakeSdk({ auto: false, init: false }), start = fake.sdk.query, flags = [], settings = [], events = [], waiting = [];
  // The setting the CLI runs with, and with which each message reached it. `answer` says when a change is taken and answered.
  let on = false;
  const ran = [];
  fake.sdk.query = spec => {
    const { settings: given } = spec.options;
    settings.push(typeof given === 'string' ? JSON.parse(fs.readFileSync(given, 'utf8')) : given);
    on = settings.at(-1).ultracode === true;
    const applyFlagSettings = async value => { flags.push(value); await answer(value, () => { on = value.ultracode ?? on; }); };
    return Object.assign(start(spec), { setModel: async () => {}, applyFlagSettings, mcpServerStatus: async () => [], ...query });
  };
  const spec = { cwd, owner: 'gui', agent: 'claude', projectId: 'p', terminalId: 't', runtimeSessionId: randomUUID(), env: {}, bootstrapFile, ...SEAT, ...seat };
  const channel = { appliedRouting: { conductor }, request: async () => ({ root: false }), close() {} };
  const create = (value, emit) => createClaudeSession(value, emit, { loadSdk: async () => fake.sdk, resolveExecutable: async () => process.execPath,
    launchRemote: async () => ({ cwd, connection: channel, spawn() {} }),
    credentials: { read: () => null }, usage: { record: () => ({ snapshot: {}, deltaUsdMicros: 0 }) } });
  const emit = event => {
    // A role's activity goes to its helper alone, never to a window.
    if (event.type !== 'worker.activity') assert.equal(validEvent({ ...event, transport: 'claude-sdk' }), true, event.type);
    events.push(event);
    if (event.type === 'input.receipt' && event.payload.status === 'delivered') ran.push([event.payload.clientMessageId, on]);
    for (const item of waiting.splice(0)) if (item.match(event)) item.resolve(event); else waiting.push(item);
  };
  const next = match => new Promise(resolve => waiting.push({ match, resolve }));
  const notices = () => events.filter(event => [CONDUCTOR, UNSUPPORTED, UNCONFIRMED].includes(event.payload.notice)).map(event => event.payload.notice);
  // One turn as the CLI reports it: its settings, the reply, the Stop hook a park reads, the end.
  async function reply(id) {
    const idle = next(event => event.type === 'session.state' && event.payload.state === 'idle');
    fake.emit({ type: 'system', subtype: 'init', session_id: fake.calls.at(-1).options.resume || fake.sessionId, apiKeySource: 'none', model: SEAT.model, mcp_servers: [] });
    fake.emit({ type: 'assistant', uuid: randomUUID(), user_message_uuid: id, message: { id: randomUUID(), model: SEAT.model, content: [{ type: 'text', text: 'reply' }] } });
    await fake.calls.at(-1).options.hooks.Stop[0].hooks[0]({ prompt_id: id, session_crons: [], background_tasks: [] });
    fake.emit({ type: 'result', uuid: randomUUID(), user_message_uuid: id, user_message_uuids: [id], subtype: 'success', terminal_reason: 'completed',
      queued_turn_count: 0, total_cost_usd: 0, modelUsage: {} });
    await idle;
  }
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  return { cwd, spec, fake, flags, settings, events, mode, channel, create, emit, reply, notices, ran, next, hook: call => fake.calls.at(-1).options.hooks.PreToolUse[0].hooks[0](call) };
}
async function open(t, seat, options) {
  const f = fixture(t, seat, options), session = f.create(f.spec, f.emit);
  t.after(() => session.close());
  await session.start();
  const turn = async () => {
    const id = randomUUID();
    await session.send({ clientMessageId: id, text: 'work' });
    await f.reply(id);
  };
  // Sends a message and resolves once the CLI has it.
  const say = async id => {
    const got = f.next(event => event.type === 'input.receipt' && event.payload.clientMessageId === id && event.payload.status === 'delivered');
    assert.equal((await session.send({ clientMessageId: id, text: id })).status, 'queued');
    await got;
  };
  const background = async () => {
    f.fake.emit({ type: 'system', subtype: 'background_tasks_changed', session_id: f.fake.sessionId, tasks: [{ task_id: 'bg', run_id: 1 }] });
    for (let n = 0; n < 500 && !session.activity().count; n++) await new Promise(resolve => setTimeout(resolve, 2));
  };
  return { ...f, session, turn, say, background };
}

test('start, resume and wake carry Ultracode; unset and off start exactly as before', async t => {
  for (const seat of [{}, { providerSessionId: randomUUID() }]) {
    const f = await open(t, { ultracode: true, ...seat });
    await f.turn();
    assert.equal(await f.session.park(), true);
    await f.turn();
    assert.deepEqual(f.settings, [{ ...PLAIN, ultracode: true }, { ...PLAIN, ultracode: true }]);
    assert.deepEqual([f.fake.calls[0].options.effort, f.flags, f.notices()], ['high', [], []]);
  }
  for (const seat of [{}, { ultracode: false }]) {
    const f = await open(t, seat);
    await f.turn();
    await f.session.applyRouting({ ...SEAT, effort: 'max' });
    await f.session.applyMode();
    assert.deepEqual([f.settings, f.flags], [[PLAIN], [{ effortLevel: 'max', fastMode: false }]]);
  }
});

test('a switch in the seat reaches the running conversation, and a depth change sends both keys', async t => {
  const f = await open(t, { ultracode: false });
  await f.turn();
  await f.session.applyRouting({ ...SEAT, ultracode: true });
  await f.session.applyRouting({ ...SEAT, ultracode: true });
  await f.session.applyRouting({ ...SEAT, effort: 'low', ultracode: true });
  await f.session.applyRouting({ ...SEAT, effort: 'low', ultracode: false });
  await f.session.applyRouting({ ...SEAT, ultracode: false });
  const flag = (effortLevel, extra) => ({ effortLevel, fastMode: false, ...extra });
  assert.deepEqual(f.flags, [flag('high', { ultracode: true }), flag('low', { ultracode: true }), flag('low', { ultracode: false }), flag('high')]);
  assert.equal(f.spec.effort, 'high');
});

test('conductor mode turns it off and native mode on again; the choice stays and one notice says why', async t => {
  const f = await open(t, { ultracode: true });
  await f.turn();
  f.mode(true); await f.session.applyMode(); await f.session.applyMode();
  await f.turn(); await f.turn();
  assert.deepEqual([f.flags, f.spec.ultracode, f.notices()], [[{ ultracode: false }], true, [CONDUCTOR]]);
  await f.session.applyRouting({ ...SEAT, effort: 'low', ultracode: true });
  assert.deepEqual(f.flags.at(-1), { effortLevel: 'low', fastMode: false });
  // A switch no applyMode told of (one saved while the seat was changing) is seen before the next message.
  f.mode(false); await f.turn();
  assert.deepEqual(f.flags.at(-1), { ultracode: true });
  await f.session.park(); f.mode(true); await f.turn();
  assert.deepEqual([f.settings.at(-1), f.notices()], [PLAIN, [CONDUCTOR]]);
});

test('a session opened in conductor mode says so before the first message, and a resumed one after its history', async t => {
  const fresh = await open(t, { ultracode: true }, { conductor: true });
  assert.deepEqual([fresh.notices(), fresh.events.at(-1).payload.reason], [[CONDUCTOR], 'model_fallback']);
  await fresh.turn();
  assert.deepEqual([fresh.settings, fresh.notices()], [[PLAIN], [CONDUCTOR]]);
  const resumed = await open(t, { ultracode: true, providerSessionId: randomUUID() }, { conductor: true });
  assert.deepEqual(resumed.notices(), [], 'the history’s own route report would take it back');
  await resumed.turn();
  assert.deepEqual(resumed.notices(), [CONDUCTOR]);
});

test('a mode Claude Code did not take over ends the idle query, and the next message opens one in the mode', async t => {
  const f = await open(t, { ultracode: true }, { query: { applyFlagSettings: async () => { throw new Error('refused'); } } });
  await f.turn();
  f.mode(true); await f.session.applyMode();
  assert.equal(f.fake.closes.length, 1);
  await f.turn();
  assert.deepEqual(f.settings, [{ ...PLAIN, ultracode: true }, PLAIN]);
  f.mode(false); await f.turn();
  assert.deepEqual([f.settings.length, f.settings.at(-1).ultracode], [3, true]);
});

test('a switch and back while the first answer is out: the message runs in the mode it is sent in', async t => {
  for (const conductor of [true, false]) {
    let gate = null;
    const f = await open(t, { ultracode: true }, { conductor, answer: async (_value, take) => { take(); await gate?.promise; } });
    await f.turn();
    gate = Promise.withResolvers();
    f.mode(!conductor); const change = f.session.applyMode();
    f.mode(conductor); const sent = f.say('X');
    gate.resolve(); await sent; await change;
    assert.deepEqual([f.ran.at(-1), f.flags], [['X', !conductor], [{ ultracode: conductor }, { ultracode: !conductor }]]);
  }
});

test('a change refused or unanswered under running work: the message goes out, one notice says so, each next message tries again', async t => {
  const never = new Promise(() => {});
  for (const fail of [async () => { throw new Error('refused'); }, () => never]) {
    let failing = true;
    const f = await open(t, { ultracode: true, rpcTimeoutMs: 20 }, { answer: async (_value, take) => { if (failing) await fail(); take(); } });
    await f.turn(); await f.background();
    f.mode(true); await f.session.applyMode();
    for (const id of ['X', 'Y']) { await f.say(id); await f.reply(id); }
    assert.deepEqual([f.ran.slice(1), f.flags.length, f.notices(), f.fake.closes.length], [[['X', true], ['Y', true]], 3, [UNCONFIRMED], 0]);
    failing = false;
    await f.say('Z'); await f.reply('Z');
    assert.deepEqual([f.ran.at(-1), f.notices()], [['Z', false], [UNCONFIRMED, CONDUCTOR]]);
    failing = true;
    await f.say('W'); f.mode(false); await Promise.all([f.say('M1'), f.say('M2')]);
    assert.deepEqual(f.ran.slice(-2), [['M1', false], ['M2', false]], 'queued in a running turn');
  }
});

test('an answer that comes after the limit is not believed: the value is sent again', async t => {
  let gate = Promise.withResolvers();
  const f = await open(t, { ultracode: true, rpcTimeoutMs: 20 }, { conductor: true, answer: async (_value, take) => { take(); await gate?.promise; } });
  await f.turn(); await f.background();
  f.mode(false); await f.session.applyMode();
  gate.resolve(); gate = null;
  f.mode(true); await f.session.applyMode();
  for (const id of ['X', 'Y']) { await f.say(id); await f.reply(id); }
  assert.deepEqual([f.ran.slice(1), f.flags], [[['X', false], ['Y', false]], [{ ultracode: true }, { ultracode: false }]]);
});

test('messages that wait for one change keep their order, one that comes as it settles too', async t => {
  const waits = [];
  const f = await open(t, { ultracode: true }, { answer: async (_value, take) => { take(); const gate = Promise.withResolvers(); waits.push(gate); await gate.promise; } });
  await f.turn();
  f.mode(true); const change = f.session.applyMode();
  const early = [f.say('M1'), f.say('M2')], late = change.then(() => f.say('M3'));
  for (const gate of waits) gate.resolve();
  await Promise.all([...early, late]);
  assert.deepEqual([f.ran.slice(1), f.flags.length], [[['M1', false], ['M2', false], ['M3', false]], 1]);
});

test('a seat change under way keeps its query when the mode change before it is refused', async t => {
  const seat = Promise.withResolvers(), mode = Promise.withResolvers();
  const f = await open(t, { ultracode: true }, { answer: async (value, take) => {
    if (!('effortLevel' in value)) { await mode.promise; throw new Error('refused'); }
    await seat.promise; take();
  } });
  await f.turn();
  f.mode(true); const change = f.session.applyMode();
  const moved = f.session.applyRouting({ ...SEAT, effort: 'low', ultracode: true }), sent = f.say('X');
  mode.resolve();
  for (let n = 0; n < 5 && !f.fake.closes.length; n++) await new Promise(resolve => setTimeout(resolve, 2));
  assert.equal(f.fake.closes.length, 0);
  seat.resolve(); await moved; await sent; await change;
  assert.deepEqual([f.spec.effort, f.ran.at(-1), f.fake.calls.map(call => call.options.effort)], ['low', ['X', false], ['high', 'low']]);
});

test('a permission card for Claude’s own helpers follows the mode at the answer', async t => {
  const f = await open(t, { ultracode: true, permissions: 'ask' });
  await f.turn();
  const ask = async (name, conductor) => {
    f.mode(false);
    const opened = f.next(event => event.type === 'request.opened');
    const card = f.fake.calls.at(-1).options.canUseTool(name, { prompt: 'x' }, { signal: new AbortController().signal, toolUseID: name });
    const { payload } = await opened;
    f.mode(conductor); f.session.answer(payload.requestId, { decision: 'allow' });
    return card;
  };
  for (const name of ['Workflow', 'Agent']) {
    assert.equal((await ask(name, false)).behavior, 'allow');
    const refused = await ask(name, true);
    assert.deepEqual([refused.behavior, f.events.findLast(event => event.type === 'request.resolved').payload.resolution], ['deny', 'denied']);
    assert.match(refused.message, /Your own sub-agents are off/);
    assert.equal((await f.fake.calls.at(-1).options.canUseTool(name, {}, {})).behavior, 'deny', 'no card is opened in conductor mode');
  }
  assert.equal((await ask('Bash', true)).behavior, 'allow');
});

test('a model or version without Ultracode is told once, only where Claude Code itself says so', async t => {
  const said = applied => ({ getSettings: async () => ({ applied }) });
  for (const [query, expected] of [[said({ ultracode: false, ultracodeRequested: true }), [UNSUPPORTED]], [said({ ultracode: true }), []],
    [said({}), []], [{}, []], [{ getSettings: async () => { throw new Error('unknown request'); } }, []]]) {
    const f = await open(t, { ultracode: true }, { query });
    await f.turn(); await f.turn();
    await f.session.applyRouting({ ...SEAT, effort: 'low', ultracode: true });
    await f.turn();
    assert.deepEqual(f.notices(), expected);
  }
  const off = await open(t, {}, { query: { getSettings: () => assert.fail('not asked') } });
  await off.turn();
});

test('a role never gets it, and Workflow is refused as Agent is while the session is in conductor mode', async t => {
  const role = await open(t, { ultracode: true, owner: 'dispatch' });
  await role.turn();
  assert.deepEqual([role.settings, role.notices()], [[PLAIN], []]);
  const lead = await open(t, {}, { conductor: true });
  await lead.turn();
  const call = name => lead.hook({ tool_name: name, tool_input: {}, tool_use_id: name });
  const refused = await call('Agent');
  assert.equal(refused.hookSpecificOutput.permissionDecision, 'deny');
  assert.deepEqual(await call('Workflow'), refused);
  lead.mode(false);
  assert.deepEqual(await call('Workflow'), {});
});

test('an SSH session carries it in its inline settings and follows the mode its channel applied', async t => {
  const f = await open(t, { ultracode: true, kind: 'ssh', bootstrapFile: null });
  await f.turn();
  assert.deepEqual([typeof f.fake.calls[0].options.settings, f.settings], ['object', [{ ...PLAIN, ultracode: true }]]);
  f.channel.appliedRouting = { conductor: true };
  await f.session.applyMode(); await f.turn();
  assert.deepEqual([f.flags, f.notices()], [[{ ultracode: false }], [CONDUCTOR]]);
});

test('the router hands a seat’s switch and a mode switch to the live session', async t => {
  const f = fixture(t, { ultracode: false }), applied = [];
  const claude = { facts: () => [], usage: { summary: () => ({}) }, credentials: { status: () => ({}) }, create: (spec, emit) => f.create(spec, event => { f.emit(event); emit(event); }) };
  const router = createRouter({ claude, codex: claude, settings: { get: () => ({}) }, resolveSpec: () => ({ ...f.spec }), emit() {},
    routingApplied: value => applied.push(value.ultracode) });
  t.after(() => router.close());
  const { runtimeSessionId } = await router.start('t', { agent: 'claude' });
  const id = randomUUID();
  await router.send('t', runtimeSessionId, { clientMessageId: id, text: 'work' }, 'owner');
  await f.reply(id);
  await router.applyRouting('t', { ...SEAT, ultracode: true });
  await router.applyRouting('t', { ...SEAT, ultracode: true });
  f.mode(true); await router.applyMode('t');
  assert.deepEqual([f.flags, applied], [[{ effortLevel: 'high', fastMode: false, ultracode: true }, { ultracode: false }], [true]]);
});

test('a saved seat tells the running Claude lead its Ultracode and names it to no other CLI', () => {
  const told = (agent, seat) => {
    let sent;
    const host = { adapterOf, sessions: new Map([['t', { projectId: 'p', terminalId: 't', agent, nativeStructured: true, status: 'running' }]]),
      store: { projects: [{ id: 'p' }] }, routing: { seatsInfo: () => ({ leadAgent: agent }), leadOptions: () => seat, dispatchSeats: () => ({}) },
      nativeSessions: { applyRouting: async (_id, options) => { sent = options; } }, report: assert.fail };
    createSessionPresentation(host).refreshRoutingNotes();
    return sent;
  };
  assert.deepEqual(told('claude', { ...SEAT, ultracode: true }), { ...SEAT, ultracode: true });
  assert.deepEqual(told('claude', SEAT), { ...SEAT, ultracode: false });
  for (const agent of ['codex', 'agy']) assert.deepEqual(told(agent, SEAT), SEAT);
  const move = seat => createHostInputs({ routing: { seatsInfo: () => ({ leadAgent: 'claude', leads: { claude: seat } }) } })
    .leadSwitchTarget({ spec: { agent: 'codex', projectId: 'p' } }, () => ({}));
  assert.deepEqual([move({ ...SEAT, ultracode: true }).ultracode, 'ultracode' in move(SEAT)], [true, false]);
});

const cli = process.env.AGENTRIX_REAL_CLAUDE;
test('real Claude Code: Ultracode is on at start, after a depth change and on resume, off in conductor mode, where Workflow is refused',
  { skip: !cli && 'set AGENTRIX_REAL_CLAUDE', timeout: 120000 }, async t => {
    const { harness, opening, textBlock, finish } = require('./fixtures/claude-real.cjs');
    const bodies = [], ON = 'Ultracode is on', OFF = 'Ultracode is off';
    let workflow = false;
    const f = await harness(t, data => {
      bodies.push(data);
      if (!workflow) return [opening(data), ...textBlock(0, 'OK'), ...finish('end_turn')];
      workflow = false;
      return [opening(data), { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'toolu_workflow', name: 'Workflow', input: {} } },
        { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: JSON.stringify({ script: 'export const meta = { name: "probe", description: "probe" };\nreturn 1;' }) } },
        { type: 'content_block_stop', index: 0 }, ...finish('tool_use')];
    });
    const bootstrapFile = path.join(f.cwd, 'pane.json');
    updateBootstrapMode(bootstrapFile, false);
    const open = async seat => {
      const events = [], waiting = [];
      const spec = { cwd: f.cwd, owner: 'gui', agent: 'claude', projectId: 'p', terminalId: 't',
        runtimeSessionId: randomUUID(), env: f.env, bootstrapFile, ...SEAT, ultracode: true, ...seat };
      const session = createClaudeSession(spec, event => { events.push(event); if (event.type === 'turn.completed') waiting.shift()?.(event); },
        { loadSdk: async () => f.sdk, resolveExecutable: async () => cli, credentials: { read: () => f.env.ANTHROPIC_API_KEY }, usage: { record: () => ({ snapshot: {}, deltaUsdMicros: 0 }) } });
      f.cleanup(() => session.close());
      await session.start();
      const turn = async () => {
        const done = new Promise(resolve => waiting.push(resolve));
        await session.send({ clientMessageId: randomUUID(), text: 'work' });
        return done;
      };
      return { session, events, turn, last: () => JSON.stringify(bodies.at(-1).messages) };
    };
    const live = await open(), first = await live.turn();
    assert.equal(first.payload.status, 'completed', JSON.stringify(live.events.filter(event => event.type === 'error')));
    assert.ok(live.last().includes(ON));
    assert.equal(bodies.at(-1).output_config?.effort, 'high');
    await live.session.applyRouting({ ...SEAT, effort: 'low', ultracode: true });
    await live.turn();
    assert.deepEqual([bodies.at(-1).output_config?.effort, live.last().includes(OFF)], ['low', false]);
    updateBootstrapMode(bootstrapFile, true);
    await live.session.applyMode();
    workflow = true;
    await live.turn();
    assert.ok(live.last().includes(OFF));
    assert.match(live.last(), /Your own sub-agents are off/);
    await live.session.close();
    updateBootstrapMode(bootstrapFile, false);
    const resumed = await open({ providerSessionId: first.providerSessionId });
    await resumed.turn();
    assert.ok(resumed.last().lastIndexOf(ON) > resumed.last().lastIndexOf(OFF));
    const old = await open({ model: 'claude-sonnet-4-5' });
    await old.turn(); await old.turn();
    assert.equal(old.last().includes(ON), false);
    assert.deepEqual(old.events.filter(event => event.payload.notice).map(event => event.payload.notice), [UNSUPPORTED]);
    assert.equal(live.events.some(event => event.payload.notice === UNSUPPORTED), false);
  });
