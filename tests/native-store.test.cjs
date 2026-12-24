// What a refresh of a pane's session answers (src/features/native-session/native-store.ts): whether the session shows, once that is known.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const store = require('../src/features/native-session/native-store.ts');
const { workspaceShown } = require('../src/shared/workspace-gone.ts');
const { stubGlobals } = require('./helpers/renderer-fixtures.cjs');

const session = state => ({ ok: true, value: { runtimeSessionId: 'rs1', lastSequence: 1, events: [{ version: 1, eventId: 'e1', terminalId: 't1', runtimeSessionId: 'rs1',
  provider: 'claude', transport: 'claude-sdk', connectionEpoch: 1, sequence: 1, receivedAtMs: 1, type: 'session.state', payload: { state, reason: null } }] } });
// Every answer here is a promise already settled, so this many turns let each step that follows run.
const drained = async () => { for (let turn = 0; turn < 50; turn++) await null; };
function bridged(t, snapshot) {
  stubGlobals(t, { window: { agentrix: { nativeSession: snapshot && { onEvent: () => () => {}, snapshot } } } }, () => store.disposeNativeStore());
}

test('a refresh answers true once the session shows, and false when main has none or it is over already', async t => {
  let answer = session('idle');
  bridged(t, async () => answer);
  assert.equal(await store.refreshNativeSession('t1'), true);
  store.disposeNativeStore(); answer = { ok: true, value: null };
  assert.equal(await store.refreshNativeSession('t1'), false);
  store.ensureNativeSession('t1', null); answer = session('stopped');
  assert.equal(await store.refreshNativeSession('t1'), false, 'a CLI that exited at once');
});

test('a refresh asked while an older snapshot is on its way answers by the one read after it', async t => {
  const asked = [];
  bridged(t, () => new Promise(resolve => asked.push(resolve)));
  store.ensureNativeSession('t1');
  const answers = [], shown = store.refreshNativeSession('t1').then(value => answers.push(value));
  asked[0]({ ok: true, value: null }); await drained();
  assert.deepEqual([asked.length, answers], [2, []]);
  asked[1](session('idle')); await shown;
  assert.deepEqual(answers, [true]);
});

test('a refresh whose snapshots fail answers after the last retry; one of a terminal that closes, or with no bridge, answers false at once', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  bridged(t, async () => ({ ok: false, error: 'busy' }));
  const answers = [];
  void store.refreshNativeSession('t1').then(value => answers.push(value));
  for (const pause of [250, 500, 1000]) { await drained(); assert.deepEqual(answers, []); t.mock.timers.tick(pause); }
  await drained(); assert.deepEqual(answers, [false]);
  workspaceShown([{ id: 'p', terminals: [{ id: 't1' }] }]);
  const closed = store.refreshNativeSession('t1'); workspaceShown([]);
  assert.equal(await closed, false);
  window.agentrix.nativeSession = undefined;
  assert.equal(await store.refreshNativeSession('t1'), false);
});
