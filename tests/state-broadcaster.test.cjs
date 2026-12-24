const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createStateBroadcaster } = require('../electron/app/public-state.cjs');
const { ts, syntax, nodes } = require('./helpers/source-syntax.cjs');

test('createStateBroadcaster catches flush errors through report and keeps broadcasting afterwards', async () => {
  const uncaught = [], reported = [], sent = [];
  const onUncaught = error => uncaught.push(error);
  process.prependListener('uncaughtException', onUncaught);
  let failSend = true, failState = false, version = 1;
  const broadcaster = createStateBroadcaster({
    send: (_ch, state) => {
      if (failSend) throw new Error('send-boom');
      sent.push(state.version);
      return true;
    },
    publicState: () => {
      if (failState) throw new Error('state-boom');
      return { version };
    },
    report: error => reported.push(error.message),
    coalesceMs: 0,
  });
  try {
    broadcaster.broadcast();
    await Promise.resolve();
    assert.deepEqual(uncaught, []);
    assert.deepEqual(reported, ['send-boom']);
    assert.deepEqual(sent, []);

    failSend = false;
    broadcaster.broadcast();
    await Promise.resolve();
    assert.deepEqual(sent, [1], 'failed send was not latched as already sent');

    failState = true;
    broadcaster.broadcast();
    await Promise.resolve();
    assert.deepEqual(reported, ['send-boom', 'state-boom']);

    failState = false;
    version = 2;
    broadcaster.broadcast();
    await Promise.resolve();
    assert.deepEqual(sent, [1, 2], 'broadcasting continues normally after a flush error');
    assert.deepEqual(uncaught, []);
  } finally {
    broadcaster.dispose();
    process.removeListener('uncaughtException', onUncaught);
  }
});

test('createStateBroadcaster uses a monotonic clock and never stalls when wall clock or injected clock rolls back', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let wall = 100_000, version = 1;
  t.mock.method(Date, 'now', () => wall);
  const sentDefault = [];
  const withDefaultClock = createStateBroadcaster({
    send: (_ch, state) => { sentDefault.push(state.version); return true; },
    publicState: () => ({ version }),
    coalesceMs: 16,
  });
  withDefaultClock.broadcast();
  await Promise.resolve();
  assert.deepEqual(sentDefault, [1]);

  wall = 10_000;
  version = 2;
  withDefaultClock.broadcast();
  t.mock.timers.tick(20);
  await Promise.resolve();
  assert.deepEqual(sentDefault, [1, 2], 'wall-clock rollback cannot stall the monotonic default clock');
  withDefaultClock.dispose();

  let clock = 100_000, n = 1;
  const sentInjected = [];
  const withInjectedClock = createStateBroadcaster({
    send: (_ch, state) => { sentInjected.push(state.n); return true; },
    publicState: () => ({ n }),
    now: () => clock,
    coalesceMs: 16,
  });
  withInjectedClock.broadcast();
  await Promise.resolve();
  assert.deepEqual(sentInjected, [1]);

  clock = 90_000;
  n = 2;
  withInjectedClock.broadcast();
  await Promise.resolve();
  assert.deepEqual(sentInjected, [1, 2], 'backward injected clock flushes immediately instead of stalling');
  withInjectedClock.dispose();
});

test('createStateBroadcaster records sent state only after delivery and always sends after reset', async () => {
  let windowReady = false;
  const sent = [];
  const state = { projects: [{ id: 'p1' }] };
  const broadcaster = createStateBroadcaster({
    send: (_ch, payload) => {
      if (!windowReady) return false;
      sent.push(payload);
      return true;
    },
    publicState: () => state,
    coalesceMs: 0,
  });

  broadcaster.broadcast();
  await Promise.resolve();
  assert.equal(sent.length, 0);

  windowReady = true;
  broadcaster.broadcast();
  await Promise.resolve();
  assert.equal(sent.length, 1, 'delivers once window is ready even with identical state');

  broadcaster.broadcast();
  await Promise.resolve();
  assert.equal(sent.length, 1, 'suppresses duplicate payload after delivery');

  broadcaster.reset();
  broadcaster.broadcast();
  await Promise.resolve();
  assert.equal(sent.length, 2, 'first broadcast after window reload always sends');
  broadcaster.dispose();
});

test('createStateBroadcaster latches projectKey only after syncWatchers succeeds and JSON keys avoid newline collisions', async () => {
  let routingReady = false, shouldThrow = false, syncCalls = 0;
  const reported = [];
  let projects = [{ id: 'p1', kind: 'local', path: '/a\np2\0local\0/b' }];
  const broadcaster = createStateBroadcaster({
    send: () => true,
    publicState: () => ({ projects }),
    projectKey: () => JSON.stringify(projects.map(p => [p.id, p.kind, p.path])),
    syncWatchers: () => {
      if (!routingReady) return false;
      if (shouldThrow) throw new Error('watcher-boom');
      syncCalls++;
      return true;
    },
    report: error => reported.push(error.message),
    coalesceMs: 0,
  });

  broadcaster.broadcast();
  await Promise.resolve();
  assert.equal(syncCalls, 0);

  routingReady = true;
  shouldThrow = true;
  broadcaster.broadcast();
  await Promise.resolve();
  assert.deepEqual([syncCalls, reported], [0, ['watcher-boom']]);

  shouldThrow = false;
  broadcaster.broadcast();
  await Promise.resolve();
  assert.equal(syncCalls, 1, 'retries syncWatchers after not-ready and throw');

  broadcaster.broadcast();
  await Promise.resolve();
  assert.equal(syncCalls, 1, 'skips syncWatchers once latched with unchanged projects');

  projects = [{ id: 'p1', kind: 'local', path: '/a' }, { id: 'p2', kind: 'local', path: '/b' }];
  broadcaster.broadcast();
  await Promise.resolve();
  assert.equal(syncCalls, 2, 'JSON projectKey distinguishes newline path from two projects');
  broadcaster.dispose();
});

test('main.cjs wires broadcaster report, JSON projectKey, send delivery check, routing readiness and reload reset', () => {
  const tree = syntax('electron/main.cjs');
  const [call] = nodes(tree, node => ts.isCallExpression(node) && ts.isIdentifier(node.expression)
    && node.expression.text === 'createStateBroadcaster');
  assert.ok(call, 'main creates stateBroadcaster');
  const props = Object.fromEntries(call.arguments[0].properties.map(p => [p.name.text, p.getText(tree)]));
  assert.ok(props.report, 'passes report to createStateBroadcaster');
  assert.match(props.projectKey, /JSON\.stringify/, 'projectKey compares projects with JSON');
  assert.doesNotMatch(props.projectKey, /join\(['"]\\n['"]\)/, 'projectKey does not join with newlines');
  assert.match(props.syncWatchers, /return false/, 'syncWatchers reports false when routing is not ready');

  const [sendFn] = nodes(tree, node => ts.isFunctionDeclaration(node) && node.name?.text === 'send');
  assert.ok(sendFn, 'main defines send');
  assert.match(sendFn.getText(tree), /return false/, 'send returns false when window cannot receive');
  assert.match(sendFn.getText(tree), /return true/, 'send returns true after webContents.send');

  const resets = nodes(tree, node => ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)
    && node.expression.expression.getText(tree) === 'stateBroadcaster' && node.expression.name.text === 'reset');
  assert.ok(resets.length >= 2, 'resets broadcaster on renderer reset and did-finish-load');
});
