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
