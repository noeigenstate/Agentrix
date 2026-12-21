const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createRouter } = require('../electron/features/native-session/router.cjs');
const { createStartGate } = require('../electron/features/native-session/start-gate.cjs');
const { createNativeHost } = require('../electron/features/native-session/host.cjs');
const { createModelProbes } = require('../electron/features/agents/usage-host.cjs');
const path = require('node:path');

test('an already cancelled start neither takes a slot nor waits behind a full queue', t => {
  const enter = createStartGate(), spec = { agent: 'codex' };
  const cancelled = AbortSignal.abort(), active = new AbortController();
  t.after(() => active.abort());
  enter(spec, cancelled);
  const first = enter(spec, active.signal), second = enter(spec, active.signal);
  assert.deepEqual([first.wait, second.wait, !!enter(spec, cancelled)?.wait], [null, null, false]);
});

test('profile paths are relative to their launch folder and distinct Unicode names keep separate slots', t => {
  const enter = createStartGate(), root = require('node:os').tmpdir();
  const start = (cwd, home) => {
    const slot = enter({ agent: 'codex', cwd, env: { CODEX_HOME: home } }, new AbortController().signal);
    t.after(slot.release);
    return !!slot.wait;
  };
  for (const [first, second] of [['one', 'two'], ['\u0130', 'i\u0307']]) {
    const folder = path.join(root, first), other = path.join(root, second);
    start(folder, 'profile');
    start(folder, './profile');
    assert.deepEqual([start(root, path.join(folder, 'profile')), start(root, path.join(other, 'profile')), start(other, 'profile')], [true, false, false]);
  }
});

test('a catalog probe shares the pane slots through failure and reuses a runtime that opened in line', async t => {
  const seatModelRuntimes = { codex: new Set() }, home = require('node:os').tmpdir(), env = { CODEX_HOME: home };
  createNativeHost({ seatModelRuntimes });
  const started = Promise.withResolvers(), result = Promise.withResolvers();
  const probes = createModelProbes({ seatModelRuntimes, app: { getPath: () => home }, path, fs: { mkdirSync() {} }, process: { env },
    adapters: () => [{ manifest: { id: 'codex', install: {} }, modelProbe() { started.resolve(); return result.promise; } }] });
  const probe = assert.rejects(probes.codex(), /failed/);
  await started.promise;
  const enter = createStartGate(), pane = () => enter({ agent: 'codex', env });
  const first = pane(), second = pane();
  t.after(first.release); t.after(second.release);
  assert.deepEqual([first.wait, !!second.wait], [null, true]);
  result.reject(new Error('failed'));
  await Promise.all([probe, second.wait]);
  const waiting = Promise.withResolvers(), gate = seatModelRuntimes.codex.probeGate;
  t.mock.method(gate, 'enter', spec => { const slot = enter(spec); waiting.resolve(!!slot.wait); return slot; });
  const queued = probes.codex();
  assert.equal(await waiting.promise, true);
  seatModelRuntimes.codex.add({ models: () => [] });
  first.release();
  assert.equal(await queued, null);
});

test('cold starts and their history lookups share two slots per local CLI profile, including a failure and a pane closed in line', async t => {
  const opened = [], events = [], gates = new Map();
  const provider = { create(spec) {
    function open(id) {
      opened.push(id);
      return gates.get(spec.terminalId)?.promise;
    }
    return { snapshot: () => ({ state: 'starting' }), close() {}, start: () => open(spec.terminalId), resume: () => open(spec.providerSessionId) };
  } };
  const homes = { b: 'one/', c: process.platform === 'win32' ? 'ONE\\dir/../' : 'one/dir/../', other: 'two' };
  const router = createRouter({ claude: {}, codex: provider, agy: provider, settings: { get: () => ({}) }, emit: e => events.push(e),
    readHistory(id) { opened.push(`lookup-${id}`); return { codex: { id: `thread-${id}` } }; },
    resolveSpec: terminalId => ({ terminalId, projectId: 'p', owner: 'gui', env: { CODEX_HOME: homes[terminalId] ?? 'one' } }) });
  t.after(() => router.close());
  const start = (id, resume = false) => router.start(id, { agent: 'codex', resume });
  for (const id of ['a', 'b']) gates.set(id, Promise.withResolvers());
  const a = assert.rejects(start('a'), { code: 'codex_auth_required' }), b = start('b'), c = start('c', true);
  const closed = assert.rejects(start('d', true), /session_closed/), e = start('e');
  await Promise.all([router.start('independent', { agent: 'agy' }), start('other', true)]);
  const beforeRelease = opened.slice();
  assert.deepEqual(events.filter(e => e.terminalId === 'e').map(e => e.payload.state), ['starting']);
  await router.forget('d');
  gates.get('a').reject(Object.assign(new Error('missing'), { code: 'codex_auth_required' }));
  await Promise.all([a, c, closed, e]);
  gates.get('b').resolve();
  await b;
  assert.deepEqual(beforeRelease, ['a', 'b', 'independent', 'lookup-other', 'thread-other']);
  assert.deepEqual(opened.slice(beforeRelease.length), ['lookup-c', 'thread-c', 'e']);
});
