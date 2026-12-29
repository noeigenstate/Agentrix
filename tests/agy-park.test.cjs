const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { PassThrough, Writable } = require('node:stream');
const { temporary, session, recordEvents, recordSession } = require('./helpers/agy-runtime.cjs');
const { startupMessage, UNSENT } = require('../electron/features/agy-acp/messages.cjs');
const { createAgyRuntime } = require('../electron/features/agy-acp/index.cjs');
const { createRouter } = require('../electron/features/native-session/router.cjs');

const SESSION = '670f1895-da18-4940-b596-4e80e0c3c387';
const NEON = 'gemini-4-neon', CARBON = 'gemini-4-carbon';
const select = (id, currentValue, values) => ({ id, currentValue, options: values.map(value => ({ value, name: value })) });

// Scripted agy processes, all written in `peers`. Each keeps its own settings, as a new process does.
// `answer` may take over a request with { error } or { hold: true }.
function scripted({ loadSession = true } = {}) {
  const peers = [], hooks = { answer: () => null, stop: async () => {} };
  const spawnProcess = () => {
    const child = Object.assign(new EventEmitter(), { pid: 1000 + peers.length, stdout: new PassThrough(), stderr: new PassThrough(), exitCode: null });
    const peer = { child, written: [], model: NEON };
    const say = peer.say = message => child.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
    const options = () => [select('model', peer.model, [NEON, CARBON]), select('mode', 'default', ['default'])];
    const reply = ({ method, params }) => {
      if (method === 'initialize') return { protocolVersion: 1, agentCapabilities: { loadSession } };
      if (method === 'session/set_config_option') { if (params.configId === 'model') peer.model = params.value; return { configOptions: options() }; }
      if (method === 'session/prompt') return { stopReason: 'end_turn', usage: { outputTokens: 1 } };
      if (method === 'session/load') say({ method: 'session/update', params: { sessionId: SESSION, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'old words' } } } });
      return { sessionId: SESSION, configOptions: options() };
    };
    child.stdin = new Writable({ write(bytes, _encoding, done) {
      for (const message of bytes.toString().trim().split('\n').map(JSON.parse)) {
        peer.written.push(message);
        const other = hooks.answer(message, peer);
        if (message.id !== undefined && !other?.hold) say({ id: message.id, ...(other?.error ? other : { result: reply(message) }) });
      }
      done();
    } });
    peers.push(peer);
    return child;
  };
  return { peers, hooks, spawnProcess };
}

// An owner's conversation on them.
async function open(t, { owner = 'gui', loadSession, recorded = true, requestWake } = {}) {
  const { peers, hooks, spawnProcess } = scripted({ loadSession });
  const dir = await temporary(t);
  if (recorded) await recordSession(dir, SESSION);
  const { runtime, events, factory } = session(dir, { owner, permissions: 'ask', geminiDir: dir, model: NEON, requestWake },
    { resolveExecutable: () => 'agy', spawnProcess, stopChild: child => hooks.stop(child) });
  t.after(() => runtime.close().catch(() => {}));
  await runtime.start();
  const turn = async (text, id = text) => {
    const end = events.wait(event => event.type === 'turn.completed'), receipt = await runtime.send({ text, clientMessageId: id });
    return [receipt.status, (await end).payload.status];
  };
  return { runtime, events, peers, hooks, turn, dir, factory };
}

const RUNNING = id => `Tool is running as a background task with task id: ${SESSION}/task-${id}`;
const frame = (toolCallId, status, more) => ({ sessionUpdate: status === 'in_progress' ? 'tool_call' : 'tool_call_update', toolCallId, status, ...more });
const launched = (name, rawInput, rawOutput = RUNNING(1)) => [frame('c', 'in_progress', { name, rawInput }), frame('c', 'completed', { rawOutput })];
const planned = (...names) => ({ type: 'PLANNER_RESPONSE', tool_calls: names.map(name => ({ name, args: {} })) });
const result = (status, content) => ({ type: 'GENERIC', status, content });
const told = (sender, content) => ({ type: 'SYSTEM_MESSAGE', status: 'DONE', content: `[Message] timestamp=now sender=${sender} priority=MESSAGE_PRIORITY_HIGH content=${content}` });
const TASK = `${SESSION}/task-1`;

// One turn that sends `frames` and logs `rows`; `stop` ends it by the owner's Stop instead of a finished reply.
async function worked(t, { frames = [], rows = [], stop = false }) {
  const session = await open(t), { runtime, events, hooks, dir, turn } = session;
  const logs = path.join(dir, 'antigravity-cli', 'brain', SESSION, '.system_generated', 'logs');
  const update = (value, peer = session.peers[0]) => peer.say({ method: 'session/update', params: { sessionId: SESSION, update: value } });
  const log = (...lines) => {
    fs.mkdirSync(logs, { recursive: true });
    fs.appendFileSync(path.join(logs, 'transcript.jsonl'), lines.map(row => (typeof row === 'string' ? row : JSON.stringify(row)) + '\n').join(''));
  };
  let prompt;
  hooks.answer = (message, peer) => {
    if (message.method === 'session/cancel') peer.say({ id: prompt, result: { stopReason: 'cancelled' } });
    if (message.method !== 'session/prompt') return null;
    prompt = message.id;
    for (const value of frames) update(value, peer);
    if (rows.length) log(...rows);
    return stop ? { hold: true } : null;
  };
  if (stop) {
    const sent = events.wait(event => event.payload.status === 'delivered'), end = events.wait(event => event.type === 'turn.completed');
    await runtime.send({ text: 'work', clientMessageId: 'work' });
    await sent;
    await runtime.interrupt();
    await end;
  } else await turn('work');
  hooks.answer = () => null;
  return { ...session, update, log };
}

for (const [name, work] of Object.entries({
  'a background command after a finished reply': { frames: launched('run_command', { CommandLine: 'npm test' }) },
  'a background command after Stop': { frames: launched('run_command', { CommandLine: 'npm test' }), stop: true },
  'a command Stop found running, with no end told': { frames: [frame('c', 'in_progress', { name: 'run_command' })], stop: true },
  'a call a finished reply left open': { frames: [frame('c', 'in_progress', { name: 'read_file' })] },
  'a command that ended without a word': { frames: launched('run_command', {}, null) },
  "a sub-agent of agy's own": { frames: launched('invoke_subagent', {}, 'Created the following subagent: {}') },
  'a command only the log knows': { rows: [planned('run_command'), result('RUNNING', RUNNING(1))] },
  'a logged call without its result': { rows: [planned('read_file', 'run_command'), result('DONE', 'file')], stop: true },
  'a log line that cannot be read': { rows: ['{"type":"GENERIC","status":"RUNN'] },
  'a command that is told to be still running': { rows: [planned('run_command'), result('RUNNING', RUNNING(1)), told(TASK, 'Background command is still running after 120s: x')] },
})) test('the process is kept for ' + name, async t => {
  const { runtime, peers } = await worked(t, work);
  assert.deepEqual([runtime.parkable().reason, await runtime.park(), peers.length], ['background_activity', false, 1]);
});

test('the process may go once the end of all its work was seen, also after the turn', async t => {
  const free = async (work, after = () => {}) => {
    const session = await worked(t, work), heard = session.events.wait(event => event.type === 'usage.updated');
    after(session);
    session.update({ sessionUpdate: 'usage_update', used: 1, size: 2 });
    await heard;
    return session.runtime.parkable().ok;
  };
  const command = { frames: launched('run_command', { CommandLine: 'npm test' }) };
  assert.equal(await free({ frames: launched('run_command', {}, 'exit 0'), rows: [planned('run_command'), result('DONE', 'exit 0')] }), true);
  assert.equal(await free({ ...command, stop: true }, ({ log }) => log(told(TASK, `Task id "${TASK}" finished with result:`))), true);
  assert.equal(await free(command, ({ log }) => log(told('system', '[Notice] All your subagents and background tasks have been stopped'))), true);
  assert.equal(await free(command, ({ update }) => { for (const value of launched('manage_task', { Action: '"kill"', TaskId: 'task-1' }, 'ok')) update(value); }), true);
  assert.equal(await free({ frames: [frame('c', 'in_progress', { name: 'run_command' })], stop: true }, ({ update }) => update(frame('c', 'failed'))), true);
  assert.equal(await free({ frames: launched('schedule', { DurationSeconds: 30 }) }, ({ log }) => log(told(TASK, 'time to look'))), true);
});

test('what a load replays is not work of the new process', async t => {
  const { runtime, hooks, turn } = await open(t);
  await runtime.park();
  hooks.answer = ({ method }, peer) => {
    if (method === 'session/load') for (const update of launched('run_command', {})) peer.say({ method: 'session/update', params: { sessionId: SESSION, update } });
    return null;
  };
  await turn('two');
  assert.deepEqual([runtime.activity().count, runtime.parkable().ok], [0, true]);
});

test('a freed conversation comes back in a new process with the seat chosen since, and repeats nothing', async t => {
  let asked = 0;
  const { runtime, events, peers, turn } = await open(t, { requestWake: async () => { asked++; } });
  await runtime.setModelOptions({ model: CARBON });
  await turn('one');
  const before = events.all.length;
  assert.equal(await runtime.park(), true);
  assert.deepEqual([runtime.parked, runtime.pid, runtime.snapshot().state, runtime.parkable().ok, events.all.length], [true, undefined, 'idle', false, before]);
  assert.equal(runtime.modelOptions().model, CARBON);
  assert.deepEqual(await Promise.all([turn('two'), runtime.wake()]), [['queued', 'completed'], undefined]);
  assert.deepEqual([asked, peers.length, runtime.parked, runtime.pid], [1, 2, false, 1001]);
  assert.deepEqual(peers[1].written.map(message => message.method), ['initialize', 'session/load', 'session/set_config_option', 'session/prompt']);
  assert.equal(peers[1].model, CARBON);
  assert.equal(events.all.some(event => JSON.stringify(event).includes('old words')), false);
  assert.equal(events.all.slice(before).some(event => event.payload.state === 'starting'), false);
  // The process let go says nothing more.
  peers[0].child.emit('exit'); peers[0].child.emit('close');
  assert.equal(runtime.snapshot().state, 'idle');
  assert.equal(await runtime.park(), true);
});

test('only an owner conversation at rest that the program can load again is freed', async t => {
  const why = async options => (await open(t, options)).runtime.parkable().reason;
  assert.deepEqual(await Promise.all([why({ loadSession: false }), why({ owner: 'dispatch' }), why({ recorded: false })]), ['load_unsupported', 'dispatch', 'not_saved']);
  const { runtime, events, peers, hooks } = await open(t);
  hooks.answer = ({ method }) => method === 'session/prompt' ? { hold: true } : null;
  const sent = events.wait(event => event.payload.status === 'delivered');
  await runtime.send({ text: 'work', clientMessageId: 'work' });
  await sent;
  assert.deepEqual([runtime.parkable().reason, await runtime.park(), peers.length], ['turn_active', false, 1]);
});

test('a wake that fails keeps the conversation freed, says why, and the next one brings it back', async t => {
  const { runtime, events, peers, hooks, turn } = await open(t);
  await runtime.park();
  const count = events.all.length;
  hooks.answer = ({ method }) => method === 'session/load' ? { error: { code: -32603, message: 'Backend is down' } } : null;
  await assert.rejects(runtime.wake(), { message: 'rpc_rejected', serverMessage: 'Backend is down' });
  hooks.answer = ({ method }, peer) => { if (method !== 'session/load') return null; peer.child.emit('exit'); return { hold: true }; };
  await assert.rejects(runtime.send({ text: 'lost', clientMessageId: 'lost' }), { code: 'process_exited' });
  assert.deepEqual([runtime.parked, runtime.snapshot().state, events.all.length, peers.length], [true, 'idle', count, 3]);
  hooks.answer = () => null;
  assert.deepEqual(await turn('again'), ['queued', 'completed']);
});

test('after a failed wake whose process does not stop no second one starts, and a close ends it', async t => {
  const { runtime, peers, hooks, turn } = await open(t);
  await runtime.park();
  let stuck = true;
  const ended = [];
  hooks.stop = async child => { if (stuck) throw new Error('process_stop_timeout'); ended.push(child.pid); };
  hooks.answer = ({ method }) => method === 'session/load' ? { error: { code: -32603, message: 'Backend is down' } } : null;
  await assert.rejects(runtime.wake(), { serverMessage: 'Backend is down' });
  hooks.answer = () => null;
  await assert.rejects(runtime.send({ text: 'lost', clientMessageId: 'lost' }), { message: 'process_stop_timeout' });
  assert.deepEqual([peers.length, runtime.parked, startupMessage(new Error('process_stop_timeout'), {})], [2, true, '旧会话没有按时退出']);
  stuck = false;
  assert.deepEqual([await turn('again'), peers.length, ended], [['queued', 'completed'], 3, [1001]]);
  await runtime.park();
  stuck = true;
  hooks.answer = ({ method }) => method === 'session/load' ? { error: { code: -32603, message: 'Backend is down' } } : null;
  await assert.rejects(runtime.wake());
  // A close that could not end it can be asked again, as the quit does.
  await assert.rejects(runtime.close(), /process_stop_timeout/);
  stuck = false;
  await runtime.close();
  assert.deepEqual([peers.length, ended], [4, [1001, 1002, 1003]]);
});

test('a conversation whose process did not stop is taken until that process has gone', async t => {
  const { runtime, peers, hooks, dir, factory } = await open(t);
  hooks.stop = async child => { if (child.pid === 1000) throw new Error('process_stop_timeout'); };
  await assert.rejects(runtime.close());
  const loads = () => peers.flatMap(peer => peer.written).filter(message => message.method === 'session/load').length;
  const again = async () => {
    const next = factory.create({ owner: 'gui', cwd: dir, geminiDir: dir, projectId: 'project', terminalId: 'terminal', runtimeSessionId: 'again', providerSessionId: SESSION }, () => {});
    try { return (await next.resume()).providerSessionId; } catch (error) { return error.message; } finally { await next.close(); }
  };
  assert.deepEqual([await again(), loads()], ['agy_session_in_use', 0]);
  peers[0].child.emit('exit');
  assert.deepEqual([await again(), loads()], [SESSION, 1]);
});

test('a stop takes back a message that waits for the wake, and a close ends the new process', async t => {
  const { runtime, peers, hooks } = await open(t);
  const stopped = [];
  let held = Promise.withResolvers();
  hooks.stop = async child => { stopped.push(child.pid); };
  hooks.answer = ({ method }) => { if (method === 'session/load') { held.resolve(); return { hold: true }; } return null; };
  await runtime.park();
  const sending = runtime.send({ text: 'later', clientMessageId: 'later' });
  await held.promise;
  await runtime.interrupt();
  peers[1].say({ id: peers[1].written.at(-1).id, result: { sessionId: SESSION, configOptions: [] } });
  assert.deepEqual(await sending, { clientMessageId: 'later', status: 'rejected', reason: UNSENT.stopped });
  await runtime.park();
  held = Promise.withResolvers();
  const waking = assert.rejects(runtime.wake());
  await held.promise;
  await runtime.close();
  await waking;
  assert.deepEqual(stopped, [1000, 1001, 1002]);
});

test('a process that does not stop ends the session instead of being lost', async t => {
  const { runtime, hooks } = await open(t);
  hooks.stop = async () => { throw new Error('process_stop_timeout'); };
  await assert.rejects(runtime.park(), /process_stop_timeout/);
  assert.deepEqual([runtime.parked, runtime.snapshot().state], [false, 'disconnected']);
});

// The same conversation behind the real router, which frees it when room is asked for.
async function routed(t) {
  const { peers, hooks, spawnProcess } = scripted(), dir = await temporary(t), events = recordEvents();
  let clock = Date.now(), free;
  await recordSession(dir, SESSION);
  const router = createRouter({ claude: { facts: () => [], usage: { summary: () => ({}) } }, agy: createAgyRuntime({ dataDir: dir, resolveExecutable: () => 'agy', spawnProcess, stopChild: async () => {} }),
    settings: { get: () => ({}) }, emit: events.emit, now: () => clock,
    processBudget: { setFreeIdle(run) { free = run; }, acquire: async () => () => {} },
    resolveSpec: id => ({ owner: 'gui', agent: 'agy', projectId: 'project', terminalId: id, cwd: dir, geminiDir: dir, model: NEON, permissions: 'ask' }) });
  t.after(() => router.close());
  const { runtimeSessionId } = await router.start('pane', { agent: 'agy' });
  const send = (text, more) => router.send('pane', runtimeSessionId, { clientMessageId: text, text, ...more }, 'owner');
  return { router, peers, hooks, events, send, free: () => { clock += 60_000; return free(); } };
}
const prompts = peer => peer.written.filter(({ method }) => method === 'session/prompt').map(({ params }) => params.prompt[0].text);

test('the router leaves a freed conversation freed for its own commands, and a message sent beside them wakes it once and in order', async t => {
  const { router, peers, hooks, events, send, free } = await routed(t);
  assert.equal(await free(), 1);
  for (const command of ['/status', '/usage', '/context']) assert.equal((await send(command)).local.command, command.slice(1));
  assert.deepEqual([router.isParked('pane'), peers.length], [true, 1]);
  const loading = Promise.withResolvers();
  hooks.answer = ({ method, id }) => { if (method !== 'session/load') return null; loading.resolve(id); return { hold: true }; };
  const first = send('/status'), one = send('one'), second = send('/usage'), two = send('two');
  const load = await loading.promise;
  assert.deepEqual((await Promise.all([first, second])).map(({ local }) => local.command), ['status', 'usage'], 'answered while the wake goes on');
  const ended = events.wait(event => event.type === 'turn.completed' && prompts(peers[1]).length === 2);
  peers[1].say({ id: load, result: { sessionId: SESSION, configOptions: [] } });
  await Promise.all([one, two, ended]);
  assert.deepEqual([peers.length, prompts(peers[1])], [2, ['one', 'two']]);
});

test('a command with a picture is a message: it wakes a freed conversation', async t => {
  const { peers, events, send, free } = await routed(t);
  await free();
  const ended = events.wait(event => event.type === 'turn.completed');
  assert.equal((await send('/status', { images: ['data:image/png;base64,AAAA'] })).local, undefined);
  await ended;
  assert.deepEqual([peers.length, prompts(peers[1])], [2, ['/status']]);
});

test("the router adds the account's quota windows it was last given to /usage and /status, also in a new conversation, and reads nothing", async t => {
  const { router, peers, hooks, events, send, free } = await routed(t), at = Date.now() - 60_000;
  const window = usedPercent => ({ gemini: { primary: { usedPercent, windowDurationMins: 300, resetsAtMs: at + 3_600_000 } } });
  const reading = (used, observedAtMs) => ({ limits: { agy: { scopeId: 'agy-account', billingRoute: 'subscription', state: 'ready', observedAtMs, limitsById: window(used) } } });
  const limits = async command => (await send(command)).local.limits;
  assert.equal(await limits('/usage'), null, 'nothing is held yet');
  router.usage(reading(25, at), 'project');
  router.usage(reading(90, at), 'other');
  router.usage({}, 'project');
  const written = peers[0].written.length;
  assert.deepEqual([await limits('/usage'), await limits('/status'), await limits('/context')], [...Array(2).fill({ limitsById: window(25), observedAtMs: at }), null]);
  assert.equal(peers[0].written.length, written);
  // The limit the conversation was refused for stays beside newer windows.
  hooks.answer = ({ method }) => method === 'session/prompt' ? { error: { code: -32603, message: 'Quota exceeded' } } : null;
  const ended = events.wait(event => event.type === 'turn.completed');
  await send('go');
  await ended;
  router.usage(reading(40, at + 1), 'project');
  await free();
  const { notice, limitsById, observedAtMs } = await limits('/usage');
  assert.deepEqual([notice.message, limitsById, observedAtMs, router.isParked('pane')], ['用量已达上限', window(40), at + 1, true]);
  router.forgetProject('project');
  assert.deepEqual((await limits('/usage')).limitsById, {});
});
