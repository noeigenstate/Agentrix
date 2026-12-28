const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const os = require('node:os');
const { CodexAccountUsage } = require('../electron/features/agents/codex-account-usage.cjs');
const flush = () => new Promise(resolve => setImmediate(resolve));
const options = { cwd: os.tmpdir(), codexHome: path.join(os.tmpdir(), 'synthetic-native-home'), env: {}, provider: 'openai', accountLaunch: 'model-only-v1' };

test('same-scope native and terminal watchers use one native read with the existing throttle', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 100000 });
  let nativeReads = 0, legacyReads = 0;
  const service = new CodexAccountUsage({ scope: async () => null, read: async () => { legacyReads++; return { resets: null, resetQuery: { state: 'unavailable' } }; } });
  t.after(() => service.dispose());
  const binding = service.attachRuntime(options, { readLimits: async () => { nativeReads++; return { resetCredits: { availableCount: 2 },
    limitsById: { codex: { primary: { usedPercent: 50, windowDurationMins: 300, resetsAtMs: 200000 } } }, observedAtMs: Date.now() }; } });
  const a = [], b = [], first = service.watch(options, value => a.push(value)), second = service.watch({ ...options, env: {} }, value => b.push(value));
  await flush(); assert.equal(nativeReads, 1); assert.equal(legacyReads, 0); assert.equal(a.at(-1).resets.left, 2); assert.equal(b.at(-1).limits[0].resetsAt, 200000);
  first.refresh(); second.refresh(); t.mock.timers.tick(4999); await flush(); assert.equal(nativeReads, 1);
  t.mock.timers.tick(1); await flush(); assert.equal(nativeReads, 2);
  binding.dispose(); first.dispose(); second.dispose();
});

test('native quota windows prefer the codex bucket regardless of order and fall back when it is absent', async t => {
  const extra = { primary: { usedPercent: 99, windowDurationMins: 300, resetsAtMs: 123000 } };
  const codex = { primary: { usedPercent: 0, windowDurationMins: 300, resetsAtMs: 200000 },
    secondary: { usedPercent: 42, windowDurationMins: 10080, resetsAtMs: null } };
  for (const [limitsById, expected] of [
    [{ extra, codex }, [{ minutes: 300, percent: 0, resetsAt: 200000 }, { minutes: 10080, percent: 42, resetsAt: null }]],
    [{ extra }, [{ minutes: 300, percent: 99, resetsAt: 123000 }]],
    [{}, undefined],
  ]) {
    const service = new CodexAccountUsage({ scope: async () => null });
    t.after(() => service.dispose());
    service.attachRuntime(options, { readLimits: async () => ({ limitsById, resetCredits: { availableCount: 0 }, observedAtMs: Date.now() }) });
    const values = [];
    service.watch(options, value => values.push(value)); await flush();
    assert.deepEqual(values.at(-1).limits, expected);
  }
});

test('native scope bindings isolate accounts and closed watchers drop late native replies', async t => {
  let resolveNative, nativeReads = 0, legacyReads = 0;
  const service = new CodexAccountUsage({ scope: async () => null, read: async () => { legacyReads++; return { resets: null, resetQuery: { state: 'unavailable' } }; } });
  t.after(() => service.dispose());
  const binding = service.attachRuntime(options, { readLimits: () => { nativeReads++; return new Promise(resolve => { resolveNative = resolve; }); } });
  const values = [], watcher = service.watch(options, value => values.push(value)); await flush(); watcher.dispose();
  resolveNative({ resetCredits: { availableCount: 3 }, limitsById: {}, observedAtMs: Date.now() }); await flush();
  assert.equal(values.length, 1); assert.equal(values[0].resetQuery.state, 'loading');
  service.watch({ ...options, codexHome: options.codexHome + '-other' }, () => {}); await flush();
  assert.equal(nativeReads, 1); assert.equal(legacyReads, 1); binding.dispose();
});

for (const [how, leave] of [
  ['closes', newest => newest.binding.dispose()],
  ['is released before its binding is gone', newest => { newest.runtime.parked = true; }],
  ['closes during its read', newest => { newest.hang = () => newest.binding.dispose(); }],
]) {
  test(`usage comes from a fresh sign-in read, not an older conversation, after the newest ${how}`, async t => {
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 100000 });
    const limits = usedPercent => ({ limitsById: { codex: { primary: { usedPercent, windowDurationMins: 300 } } }, observedAtMs: Date.now() });
    const service = new CodexAccountUsage({ scope: async () => null,
      read: async () => ({ resets: null, resetQuery: { state: 'unavailable' }, limits: [{ minutes: 300, percent: 30, resetsAt: null }], at: Date.now() }) });
    t.after(() => service.dispose());
    const attach = percent => {
      const item = { hang: null, runtime: { readLimits: () => { if (!item.hang) return Promise.resolve(limits(percent)); item.hang(); return new Promise(() => {}); } } };
      item.binding = service.attachRuntime(options, item.runtime);
      return item;
    };
    const older = attach(10), newest = attach(20), values = [];
    const watcher = service.watch(options, value => values.push(value)), entry = service.entries.get(watcher.key);
    const next = async () => { t.mock.timers.tick(30000); await entry.readPromise; return values.at(-1).limits[0].percent; };
    await entry.readPromise;
    assert.equal(values.at(-1).limits[0].percent, 20);
    leave(newest);
    assert.equal(await next(), 30);
    const later = attach(40);
    older.binding.dispose();
    assert.equal(await next(), 40, 'a new conversation answers again, whatever an older one does');
    later.binding.dispose(); watcher.dispose();
  });
}

// A watched scope on a mocked clock. `started` counts the fallback reads, each of which starts an app-server.
function polled(t, attach, answer = async () => ({ resets: null, resetQuery: { state: 'unavailable' }, limits: [{ minutes: 300, percent: 30, resetsAt: null }] })) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 100000 });
  const f = { started: 0, percent: () => f.value.limits?.[0].percent };
  f.service = new CodexAccountUsage({ scope: async () => null, read: () => { f.started++; return answer(); } });
  t.after(() => f.service.dispose());
  attach(f.service);
  f.watcher = f.service.watch(options, value => { f.value = value; });
  f.entry = f.service.entries.get(f.watcher.key);
  f.pass = async ms => { t.mock.timers.tick(ms); await f.entry.readPromise; };
  return f;
}
const conversation = (kind = 'subscription', failures = 0) => ({ readAccount: async () => ({ kind, observedAt: Date.now() }), readLimits: async () => {
  if (failures-- > 0) throw new Error('busy');
  return { limitsById: { codex: { primary: { usedPercent: 10, windowDurationMins: 300 } } }, observedAtMs: Date.now() };
} });
const signedOut = service => service.attachRuntime(options, conversation('api'));

for (const [name, attach, started] of [
  ['one signed in with an API key', signedOut, 13],
  ['an older one left after the newest closed', service => { service.attachRuntime(options, conversation()); service.attachRuntime(options, conversation()).dispose(); }, 13],
  ['one that answers itself', service => service.attachRuntime(options, conversation()), 0],
]) {
  test(`an idle hour with ${name} starts ${started} app-servers`, async t => {
    const f = polled(t, attach);
    await f.entry.readPromise;
    for (let seconds = 0; seconds < 3600; seconds += 5) await f.pass(5000);
    assert.equal(f.started, started);
  });
}

test('a conversation that failed to answer once is asked again after 30 seconds', async t => {
  const f = polled(t, service => service.attachRuntime(options, conversation('subscription', 1)));
  await f.entry.readPromise;
  await f.pass(29999);
  assert.deepEqual([f.started, f.percent()], [1, 30]);
  await f.pass(1);
  assert.deepEqual([f.started, f.percent()], [1, 10]);
});

test('a new conversation brings the 30-second reads back', async t => {
  const f = polled(t, signedOut), asked = [], start = Date.now(), newer = conversation();
  await f.entry.readPromise;
  await f.pass(10000);
  f.service.attachRuntime(options, { ...newer, readLimits: () => { asked.push(Date.now() - start); return newer.readLimits(); } });
  for (let seconds = 10; seconds < 90; seconds += 5) await f.pass(5000);
  assert.deepEqual([f.started, asked], [1, [30000, 60000, 90000]]);
});

for (const [what, close] of [['the watcher', f => f.watcher.dispose()], ['the service', f => f.service.dispose()]]) {
  test(`closing ${what} during a read leaves no timer`, async t => {
    const reading = Promise.withResolvers(), answer = Promise.withResolvers();
    const f = polled(t, signedOut, () => { reading.resolve(); return answer.promise; });
    await reading.promise;
    close(f);
    answer.resolve({ resets: null, resetQuery: { state: 'unavailable' } });
    await f.entry.readPromise;
    signedOut(f.service);
    assert.equal(f.entry.timer, null);
    await f.pass(3600000);
    assert.equal(f.started, 1);
  });
}
