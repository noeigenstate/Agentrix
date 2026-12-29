// A model that names no depths still takes one: a change in an open session asks agy as a start does, and believes only its reply.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { PassThrough } = require('node:stream');
const { session, recordEvents } = require('./helpers/agy-runtime.cjs');
const { createAgyRuntime } = require('../electron/features/agy-acp/index.cjs');
const { createRouter } = require('../electron/features/native-session/router.cjs');

const SESSION = '670f1895-da18-4940-b596-4e80e0c3c387';
const NEON = 'gemini-4-neon', CARBON = 'gemini-4-carbon';
const REFUSED = { error: { code: -32602, message: 'not accepted' } };

// NEON names no depths, CARBON lists its own. `takes` is what agy does with a depth for NEON: 'accept', 'refuse', or 'ignore',
// an answer that keeps the old depth. `row: false` leaves the depth setting out while NEON is on its default.
function fakeAgy({ takes = 'accept', row = true, holdPrompt = false } = {}) {
  const peer = { model: NEON, effort: 'default', methods: [], sets: [], prompt: Promise.withResolvers(), cancel: Promise.withResolvers() };
  const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new EventEmitter(), stderr: new PassThrough(), pid: 1 });
  peer.say = message => child.stdout.emit('data', Buffer.from(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n'));
  const select = (id, currentValue, values) => ({ id, currentValue, options: values.map(value => ({ value, name: value })) });
  const configOptions = () => [select('model', peer.model, [NEON, CARBON]),
    ...(row || peer.model === CARBON || peer.effort !== 'default' ? [select('thought_level', peer.effort, peer.model === CARBON ? ['low', 'high'] : [])] : []),
    select('mode', 'default', ['default'])];
  function set({ configId, value }) {
    peer.sets.push(value);
    if (configId === 'model') Object.assign(peer, { model: value, effort: value === CARBON ? 'high' : 'default' });
    else if (peer.model === CARBON || takes === 'accept') peer.effort = value;
    else if (takes === 'refuse') return REFUSED;
    return { result: { configOptions: configOptions() } };
  }
  child.stdin.on('data', chunk => {
    for (const line of String(chunk).split('\n').filter(Boolean)) {
      const { id, method, params } = JSON.parse(line);
      peer.methods.push(method);
      if (method === 'session/cancel') peer.cancel.resolve();
      if (id == null) continue;
      if (method === 'session/prompt' && holdPrompt) { peer.prompt.resolve(id); continue; }
      peer.say({ id, ...(method === 'initialize' ? { result: { protocolVersion: 1 } } : method === 'session/set_config_option' ? set(params)
        : method === 'session/prompt' ? { result: { stopReason: 'end_turn', usage: { outputTokens: 1 } } }
        : { result: { sessionId: SESSION, configOptions: configOptions() } }) });
    }
  });
  return Object.assign(peer, { child });
}

function setup(t, agy) {
  const dir = fs.mkdtempSync(path.join(tmpdir(), 'agy-live-depth-')), peer = fakeAgy(agy);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const starts = [];
  return { dir, peer, starts, options: { resolveExecutable: () => 'agy', spawnProcess: () => { starts.push(1); return peer.child; }, stopChild() {} } };
}

async function open(t, { owner = 'gui', chosen = { model: NEON, effort: 'default' }, ...agy } = {}) {
  const { dir, peer, options } = setup(t, agy);
  const { runtime, events } = session(dir, { owner, ...chosen, geminiDir: dir }, options);
  t.after(() => runtime.close());
  await runtime.start();
  const routing = () => events.all.findLast(event => event.type === 'routing.updated').payload;
  const inUse = () => { const { model, effort } = runtime.modelOptions(); return [model, effort]; };
  return { runtime, events, peer, routing, inUse };
}

for (const owner of ['gui', 'dispatch']) for (const row of [true, false]) {
  test(`${owner}: a depth agy names no list for is asked for at once and shown as its reply says (depth setting ${row ? 'empty' : 'absent'})`, async t => {
    const chosen = { model: NEON, effort: 'high' };
    const live = await open(t, { owner, row });
    await live.runtime.applyRouting(chosen);
    const started = await open(t, { owner, row, chosen });
    for (const f of [live, started]) {
      assert.deepEqual([f.peer.sets, f.inUse()], [['high'], [NEON, 'high']]);
      assert.partialDeepStrictEqual(f.routing(), { declared: chosen, effective: chosen });
      await f.runtime.applyRouting(chosen);
      assert.deepEqual(f.peer.sets, ['high'], 'the depth in use is not asked for again');
      await f.runtime.applyRouting({ model: NEON, effort: 'default' });
      assert.deepEqual([f.peer.effort, f.inUse()], ['default', [NEON, null]], 'choosing the default again takes the depth back');
    }
  });
}

for (const takes of ['refuse', 'ignore']) {
  test(`a depth agy does not take (${takes}) leaves the settings in use, shown and working`, async t => {
    const f = await open(t, { takes }), before = f.events.all.length;
    await assert.rejects(f.runtime.applyRouting({ model: NEON, effort: 'high' }), { code: 'agy_invalid_effort' });
    assert.equal(f.peer.sets[0], 'high', 'agy itself was asked');
    assert.deepEqual([f.peer.effort, f.inUse()], ['default', [NEON, null]]);
    assert.equal(f.events.all.slice(before).some(event => event.type === 'routing.updated'), false);
    assert.equal((await f.runtime.send({ clientMessageId: 'next', text: 'work' })).status === 'rejected', false);

    const moved = await open(t, { takes, chosen: { model: CARBON, effort: 'low' } });
    await assert.rejects(moved.runtime.applyRouting({ model: NEON, effort: 'high' }), { code: 'agy_invalid_effort' });
    assert.deepEqual([moved.peer.model, moved.peer.effort, moved.inUse()], [CARBON, 'low', [CARBON, 'low']], 'the model goes back with it');
  });
}

test('a running turn is stopped and over before the depth is asked for', async t => {
  const f = await open(t, { holdPrompt: true });
  await f.runtime.send({ clientMessageId: 'long', text: 'work' });
  const id = await f.peer.prompt.promise;
  const changed = f.runtime.applyRouting({ model: NEON, effort: 'high' });
  await f.peer.cancel.promise;
  assert.equal(f.peer.methods.at(-1), 'session/cancel');
  assert.deepEqual(f.peer.sets, []);
  f.peer.say({ id, result: { stopReason: 'cancelled' } });
  await changed;
  assert.deepEqual([f.peer.sets, f.inUse()], [['high'], [NEON, 'high']]);
});

test('the pane keeps its conversation and its real depth when agy refuses the chosen one, and remembers no wish', async t => {
  const { dir, starts, options } = setup(t, { takes: 'refuse' }), saved = [], events = recordEvents(), id = 'terminal';
  const router = createRouter({ settings: { get: () => ({}) }, agy: createAgyRuntime(options), claude: { usage: { summary: () => ({}) } }, emit: events.emit,
    resolveSpec: () => ({ owner: 'gui', agent: 'agy', projectId: id, terminalId: id, cwd: dir, geminiDir: dir, model: NEON, effort: 'default' }),
    saveSession() {}, saveModelOptions: (_, value) => saved.push(value) });
  t.after(() => router.close());
  const { runtimeSessionId } = await router.start(id, { agent: 'agy' });
  await assert.rejects(router.applyRouting(id, { model: NEON, effort: 'high' }), { code: 'agy_invalid_effort' });
  const shown = router.snapshot(id);
  assert.deepEqual([shown.runtimeSessionId, starts.length], [runtimeSessionId, 1], 'the open session was not started again');
  assert.deepEqual(shown.events.findLast(event => event.type === 'routing.updated').payload.effective, { model: NEON, effort: null, fast: false });
  assert.equal(saved.some(value => value.effort === 'high'), false);
});
