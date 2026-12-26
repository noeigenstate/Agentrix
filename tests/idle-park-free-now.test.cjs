'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { IDLE_PARK_MS, createIdleParker } = require('../electron/features/native-session/idle-park.cjs');
const { createRouter } = require('../electron/features/native-session/router.cjs');
const { createEventStream } = require('../electron/features/native-session/events.cjs');

test('freeNow leaves out what was used in the last minute, counts only what was freed, and does nothing once closed', async () => {
  const at = 10 * 60_000, records = new Map([
    ['old', { idleSince: at - 60_000 }], ['recent', { idleSince: at - 59_999 }], ['working', { idleSince: null }],
    ['refused', { idleSince: 0 }], ['failing', { idleSince: 0 }], ['kept', { idleSince: 0 }]]);
  const asked = [];
  const parker = createIdleParker({ entries: () => records, isCandidate: () => true, canPark: id => id !== 'kept', now: () => at,
    dueAt: record => record.idleSince === null ? null : record.idleSince + IDLE_PARK_MS.idle,
    async park(id) { asked.push(id); if (id === 'failing') throw new Error('x'); return id === 'old'; } });
  assert.equal(await parker.freeNow(), 1);
  assert.deepEqual(asked, ['old', 'refused', 'failing']);
  parker.clear();
  assert.equal(await parker.freeNow(), 0);
});

test('room on demand frees only conversations the idle rules allow, silently', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });
  const events = [], parked = [], held = { focus: 'viewed', draft: 'draft', role: 'role', refused: 'refused' };
  let freeIdle;
  const provider = { create(spec, emit) {
    const stream = createEventStream(spec, emit), id = spec.terminalId;
    return { get parked() { return parked.includes(id); }, snapshot: () => ({ state: 'idle', events: [], requests: [] }), async close() {},
      async start() { stream.publish('session.state', { state: 'idle', reason: null }); return { providerSessionId: id }; },
      parkable: () => ({ ok: id !== held.refused }), async park() { parked.push(id); return true; }, async wake() {} };
  } };
  const router = createRouter({ claude: provider, codex: provider, agy: provider, settings: { get: () => ({}) }, emit: event => events.push(event),
    processBudget: { setFreeIdle(fn) { freeIdle = fn; }, acquire: async () => () => {} },
    isFocused: id => id === held.focus, hasDraft: id => id === held.draft, hasOpenDispatch: id => id === held.role,
    resolveSpec: (id, agent) => ({ owner: 'gui', kind: id === 'remote' ? 'ssh' : 'local', projectId: 'p', terminalId: id, agent, cwd: '/repo' }) });
  t.after(() => router.close());
  for (const id of ['free', 'other', 'remote', ...Object.values(held)]) await router.start(id, { agent: 'codex' });
  t.mock.timers.tick(IDLE_PARK_MS.recentUse);
  await router.start('recent', { agent: 'codex' });
  const before = events.length;
  assert.equal(await freeIdle(), 2);
  assert.deepEqual([parked, events.length], [['free', 'other'], before]);
  assert.equal(await freeIdle(), 0, 'nothing is freed twice');
});
