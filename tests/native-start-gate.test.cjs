const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createRouter } = require('../electron/features/native-session/router.cjs');
const { createStartGate } = require('../electron/features/native-session/start-gate.cjs');
const path = require('node:path');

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

test('cold starts share two slots per local CLI profile, including a failure and a pane closed in line', async t => {
  const opened = [], events = [], gates = new Map();
  const provider = { create(spec) {
    return { snapshot: () => ({ state: 'starting' }), close() {}, resume() {
      opened.push(spec.terminalId);
      return gates.get(spec.terminalId)?.promise;
    } };
  } };
  const homes = { b: 'one/', c: process.platform === 'win32' ? 'ONE\\dir/../' : 'one/dir/../', other: 'two' };
  const router = createRouter({ claude: {}, codex: provider, agy: provider, settings: { get: () => ({}) }, emit: e => events.push(e),
    resolveSpec: terminalId => ({ terminalId, projectId: 'p', owner: 'gui', providerSessionId: terminalId, env: { CODEX_HOME: homes[terminalId] ?? 'one' } }) });
  t.after(() => router.close());
  const start = (id, agent = 'codex') => router.start(id, { agent, resume: true });
  for (const id of ['a', 'b', 'c']) gates.set(id, Promise.withResolvers());
  const a = assert.rejects(start('a'), { code: 'codex_auth_required' }), b = start('b'), c = start('c');
  const closed = assert.rejects(start('d'), /session_closed/), e = start('e');
  await Promise.all([start('independent', 'agy'), start('other')]);
  assert.deepEqual(opened, ['a', 'b', 'independent', 'other']);
  assert.deepEqual(events.filter(e => e.terminalId === 'c').map(e => e.payload.state), ['starting']);
  await router.forget('d');
  gates.get('a').reject(Object.assign(new Error('missing'), { code: 'codex_auth_required' }));
  await a;
  assert.equal(opened.at(-1), 'c');
  gates.get('b').resolve();
  gates.get('c').resolve();
  await Promise.all([b, c, closed, e]);
  assert.deepEqual(opened.slice(4), ['c', 'e']);
});
