require('./fixtures/team-isolation.cjs');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { claudeUsageResult } = require('../electron/features/agents/claude-account-usage.cjs');
const { accountResult } = require('../electron/features/agents/codex-account-usage.cjs');
const { retainLimits } = require('../electron/features/agents/usage-observation.cjs');
const { rateLimits } = require('../electron/features/claude-sdk/limits.cjs');
const { createEventStream } = require('../electron/features/native-session/events.cjs');
const { createNativeSessions } = require('../electron/features/native-session/index.cjs');
const { createMemberAvailability } = require('../electron/features/native-session/member-availability.cjs');
const { fillUnmeasuredWindows, subscriptionLimits } = require('../electron/features/native-session/usage.cjs');
const { createUsageCache, sanitizeEntry } = require('../electron/features/native-session/usage-cache.cjs');

const BASE = Date.UTC(2026, 11, 20, 18), MINUTE = 60000, SOON = BASE + 60 * MINUTE, WEEK = BASE + 4 * 24 * 60 * MINUTE;
const cli = { claude: { status: 'ok' }, codex: { status: 'missing' } };
const connection = at => ({ kind: 'subscription', observedAt: at, scopeId: 'account-a', source: 'offline', active: false });
const window = (utilization, resetsAt) => ({ utilization, resets_at: new Date(resetsAt).toISOString() });
const both = { five_hour: window(30, SOON), seven_day: window(10, WEEK) }, weekly = { five_hour: null, seven_day: window(12, WEEK) };
const plan = (body, at) => subscriptionLimits({ ...claudeUsageResult(body, at), connection: connection(at) }, 'claude-account', 120000, at);
const event = (type, resetsAt, utilization, previous, at, status = 'allowed') => rateLimits({ type: 'rate_limit_event',
  rate_limit_info: { status, rateLimitType: type, resetsAt: resetsAt / 1000, utilization } }, previous, 'session', at, 'subscription');
const shown = limits => Object.fromEntries(Object.entries(limits.limitsById).map(([id, bucket]) => [id, bucket.primary.usedPercent]));

// The usage facade behind a fixed account reading, with a Claude session whose events are published by hand.
function facade(t, directory = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-plan-limits-'))) {
  const live = { directory, limits: null };
  const claude = { facts: () => [], route: () => ({ billing: 'subscription', refusal: null }), setBilling() {}, usage: { summary: () => ({}) }, create(spec, emit) {
    const stream = createEventStream(spec, emit); live.publish = payload => stream.publish('limits.updated', payload);
    return { start: async () => {}, close: async () => {}, snapshot: () => ({ state: 'idle' }) };
  } };
  live.native = createNativeSessions({ directory, claude, codex: {}, resolveSpec: () => ({ projectId: 'p', terminalId: 't' }), emit() {},
    connections: async () => ({ claude: connection(BASE) }), usageInputs: async () => ({ cli, limits: live.limits ? { claude: live.limits } : {} }) });
  live.read = async () => (await live.native.usage('p')).agents.claude.limits;
  t.after(async () => { await live.native.close(); fs.rmSync(directory, { recursive: true, force: true }); });
  return live;
}

test('a newer complete reading removes the windows it lacks from the last reading, the session’s events and the startup cache', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: BASE });
  const live = facade(t), cache = () => shown(createUsageCache(path.join(live.directory, 'usage-cache.json')).get('local:p').claude.limits);
  live.limits = plan(both, BASE);
  assert.deepEqual(shown(await live.read()), { five_hour: 30, seven_day: 10 });
  await live.native.start('t', { agent: 'claude' });
  const first = event('five_hour', SOON, 0.4, null, BASE + 1000);
  live.publish(first); t.mock.timers.tick(MINUTE);
  assert.deepEqual(shown(await live.read()), { five_hour: 40, seven_day: 10 }, 'one event tells one window and removes no other');
  live.limits = plan(weekly, Date.now());
  assert.deepEqual([shown(await live.read()), cache()], [{ seven_day: 12 }, { seven_day: 12 }]);
  t.mock.timers.tick(1000);
  live.publish(event('seven_day', WEEK, 0.2, first, Date.now()));
  assert.deepEqual(shown(await live.read()), { seven_day: 20 }, 'a later event of another window does not bring the old one back');
  live.limits = null;
  assert.deepEqual([shown(await live.read()), cache()], [{ seven_day: 20 }, { seven_day: 20 }], 'nor does a read that gives nothing');
  t.mock.timers.tick(61 * MINUTE);
  assert.deepEqual(shown(await live.read()), { seven_day: 20 }, 'the window that is gone does not come back as an expired one');
});

test('a startup cache with a window the plan no longer has loses it with the first complete reading', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: BASE });
  const before = facade(t); before.limits = plan(both, BASE); await before.read(); await before.native.close();
  t.mock.timers.tick(2 * 60 * MINUTE);
  const after = facade(t, before.directory);
  assert.deepEqual(shown(await after.read()), { five_hour: null, seven_day: 10 }, 'without a newer reading the expired window stays unknown');
  after.limits = plan(weekly, Date.now());
  assert.deepEqual(shown(await after.read()), { seven_day: 12 });
});

test('complete readings replace each other whole, unread limits stay unknown, and one model’s limit never fills the general one', () => {
  const next = retainLimits(plan(both, BASE), plan(weekly, BASE + 1));
  assert.deepEqual([shown(next), next.completeAtMs], [{ seven_day: 12 }, BASE + 1]);
  const partly = plan({ ...weekly, seven_day_opus: { utilization: null, resets_at: null } }, BASE);
  assert.deepEqual(shown(partly), { seven_day: 12, seven_day_opus: null });
  assert.deepEqual(shown(sanitizeEntry({ connection: connection(BASE), limits: partly }).limits), { seven_day: 12, seven_day_opus: null });
  const scoped = { ...plan({ seven_day_opus: window(90, WEEK) }, BASE), completeAtMs: undefined };
  const filled = fillUnmeasuredWindows(event('seven_day', WEEK, undefined, null, BASE), [scoped], { now: BASE + 1, accountScopeId: 'account-a' });
  assert.deepEqual(shown(filled), { seven_day: null, seven_day_opus: 90 });
  const told = fillUnmeasuredWindows(event('seven_day', WEEK, undefined, null, BASE + 2), [plan({ seven_day: window(12, WEEK - 200), seven_day_opus: window(90, WEEK) }, BASE)],
    { now: BASE + 3, accountScopeId: 'account-a' });
  assert.deepEqual(shown(told), { seven_day: 12, seven_day_opus: 90 }, 'the same window although the event rounds its reset time');
  for (const type of ['overage', 'seven_day_overage_included']) assert.deepEqual(event(type, WEEK, undefined, null, BASE).limitsById, {}, `${type} is no window of the plan`);
});

test('Codex: the windows its server reports, each kept whatever its length', () => {
  const read = (primary, secondary) => subscriptionLimits(accountResult({ rateLimitsByLimitId: { codex: { primary, secondary } }, rateLimits: { secondary: { usedPercent: 99 } } }, BASE), 'codex', 60000, BASE);
  const of = (usedPercent, windowDurationMins) => ({ usedPercent, windowDurationMins, resetsAt: null });
  const windows = limits => Object.values(limits.limitsById.subscription).map(value => [value.windowDurationMins, value.usedPercent]);
  assert.deepEqual(windows(read(of(5, 10080), null)), [[10080, 5]]);
  assert.deepEqual(windows(read(of(5, 10080), of(6, 43200))), [[10080, 5], [43200, 6]]);
  assert.deepEqual(windows(read(of(5, 300), of(undefined, 10080))), [[300, 5], [10080, null]]);
});

test('a plan without a 5-hour window still pauses its roles and words its refusal', () => {
  const presence = limits => createMemberAvailability({ now: () => BASE, getInstallState: () => ({ installed: true }), getModelCatalog: () => null, getAccountState: () => ({ loggedIn: true }),
    getQuotaState: () => limits }).presence({ agent: 'claude', model: 'claude-opus-5-6', billingPath: 'subscription' });
  assert.equal(presence(plan(weekly, BASE)).state, 'online');
  assert.deepEqual(presence(plan({ seven_day: window(100, WEEK) }, BASE)), { state: 'offline', reason: 'quota_exhausted', resetsAt: WEEK });
  assert.equal(presence(plan({ ...weekly, seven_day_sonnet: window(100, WEEK) }, BASE)).state, 'online', 'another model’s limit does not');
  const refused = event('seven_day', WEEK, undefined, null, BASE, 'rejected');
  assert.deepEqual([refused.notice.message, refused.notice.resetsAtMs], ['Claude Code 的每周额度已用完，请等恢复后再发送。', WEEK]);
});
