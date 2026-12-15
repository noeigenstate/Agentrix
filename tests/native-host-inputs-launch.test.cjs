const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createHostInputs } = require('../electron/features/native-session/host-inputs.cjs');

// The app shell around nativeSpec: a local project, a routing store that records the launches it froze and ended.
function shell({ writeBootstrap = () => null } = {}) {
  let next = 0;
  const launched = [], ended = [];
  const deps = {
    findProject: () => ({ id: 'p1', path: '/work/p1' }), sessions: new Map(), nativeSpecs: new Map(), runtimeDir: '/runtime',
    store: { findTerminal: () => ({ record: {} }), settings: {} }, randomUUID: () => 'id-' + ++next,
    routing: { launch: (project, remote, sessionId) => { launched.push(sessionId); return null; }, endSession: (projectId, sessionId) => ended.push(sessionId) },
    disposeTerminal: () => {}, writeBootstrap, createTerminalEnvironment: () => ({}), withoutAppImage: env => env, startupNote: () => '', handoffFile: () => '', integrationDir: '/integration',
  };
  Object.assign(deps, createHostInputs(deps));
  return { deps, launched, ended };
}

test('a native spec that fails to be made ends the launch it froze', () => {
  const { deps, launched, ended } = shell({ writeBootstrap: () => { throw new Error('disk full'); } });
  assert.throws(() => deps.nativeSpec('t1', 'codex', false), /disk full/);
  assert.deepEqual([launched.length, ended], [1, launched]);
  assert.equal(deps.nativeSpecs.has('t1'), false);
});

test('a new spec ends the launch of the pane’s earlier spec that no session took up', () => {
  const { deps, launched, ended } = shell();
  const first = deps.nativeSpec('t1', 'codex', false);
  assert.deepEqual([launched, ended], [[first.sessionId], []]);
  const second = deps.nativeSpec('t1', 'codex', false);
  assert.deepEqual(ended, [first.sessionId]);
  // A pane that took the spec up ends its own session when it is disposed: the spec does not end it twice.
  deps.sessions.set('t1', { sessionId: second.sessionId, status: 'exited' });
  deps.nativeSpec('t1', 'codex', false);
  assert.deepEqual(ended, [first.sessionId]);
});
