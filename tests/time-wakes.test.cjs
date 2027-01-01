// Words that change by themselves with the time, drawn on a fake clock: the window has no clock that redraws every view, so each of
// these views wakes itself once at the moment its words change, holds no timer that repeats, and none when nothing will change.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { hookHarness, rendererLoader } = require('./helpers/hook-harness.cjs');
const { renderToStaticMarkup } = require('react-dom/server');
const { elements } = require('./helpers/renderer-fixtures.cjs');

const noop = () => null;
const fill = (text, values = {}) => text.replace(/\{(\w+)\}/g, (_, name) => values[name] ?? '');
const NOW = new Date(2030, 4, 5, 12).getTime();

// The fake clock, and every timer the code under test arms on it. The real globals come back before the test ends.
function fakeClock(t, now = NOW) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now });
  const { setTimeout: timeout, setInterval: interval } = globalThis, armed = { timeouts: [], intervals: 0 };
  globalThis.setTimeout = (run, delay, ...rest) => { armed.timeouts.push(delay); return timeout(run, delay, ...rest); };
  globalThis.setInterval = (...args) => { armed.intervals++; return interval(...args); };
  return { armed, restore() { globalThis.setTimeout = timeout; globalThis.setInterval = interval; } };
}

// The settings' usage on real hooks; `woken` counts the renders its own timer asks for.
function usageView(t, onWake) {
  const words = { './i18n': { t: fill }, './native-bridge.ts': { nativeBridge: () => ({}) }, './native-store.ts': { useUsageRevision: () => 0 },
    './cli-updates.ts': { subscribeCliUpdates: () => noop, cliUpdatesSnapshot: () => null, openAgentsSettings() {} } };
  const data = rendererLoader(words, /\/native-words$/)('src/features/agents/ApiUsage.tsx');
  const view = hookHarness('src/features/agents/SettingsUsage.tsx', { ...words, './native-billing-link.ts': { BillingLink: noop },
    './Metric': rendererLoader(words)('src/features/agents/Metric.tsx'), './ApiUsage': { ...data, useSeats: noop, useNewer: () => noop } }, {}, onWake);
  t.after(() => view.dispose());
  return limits => {
    const usage = { agents: { claude: { connection: { kind: 'subscription' }, limits } } };
    return elements(view.render('SettingsUsage', { terminal: { id: 't', cliActive: false, prompts: [] }, read: { usage, error: null } }).result);
  };
}
// The one window's figure and the words under it.
const limit = nodes => /<b[^>]*>(.*?)<\/b>(?: <small>(.*?)<\/small>)?/.exec(renderToStaticMarkup(nodes.find(node => node.type?.name === 'Figure'))).slice(1);
const window5h = resetsAtMs => ({ state: 'ready', observedAtMs: NOW, limitsById: { five: { primary: { usedPercent: 81, windowDurationMins: 300, resetsAtMs }, secondary: null } } });

test('a quota figure whose reset time passes says so and hides its old percentage by itself, with one timeout and no repeating timer', t => {
  const clock = fakeClock(t);
  try {
    let woken = 0;
    const draw = usageView(t, () => woken++), limits = window5h(NOW + 60_000);
    const [percent, reset] = limit(draw(limits));
    assert.equal(percent, '81%'); assert.match(reset, /重置$/);
    t.mock.timers.tick(59_999);
    assert.equal(woken, 0, 'nothing redraws before the reset');
    t.mock.timers.tick(1);
    assert.equal(woken, 1, 'the usage wakes itself at the reset, with no new reading from main');
    assert.deepEqual(limit(draw(limits)), ['未知', '已到重置时间，等待更新']);
    assert.deepEqual([clock.armed.timeouts.length, clock.armed.intervals], [1, 0], 'one timeout for the reset, then none: the time has passed');
  } finally { clock.restore(); }
});

test('a quota figure with no reset time arms no timer at all', t => {
  const clock = fakeClock(t);
  try {
    const draw = usageView(t);
    assert.deepEqual(limit(draw(window5h(null))), ['81%', undefined]);
    t.mock.timers.tick(3_600_000);
    draw(window5h(null));
    assert.deepEqual([clock.armed.timeouts.length, clock.armed.intervals], [0, 0]);
  } finally { clock.restore(); }
});

test('the provider’s limit notice in 运行方式与额度 goes when it said the limit recovers, without new data', t => {
  const clock = fakeClock(t);
  try {
    let woken = 0;
    const draw = usageView(t, () => woken++);
    const limits = { ...window5h(NOW + 3_600_000), notice: { code: 'rate_limited', message: '已达到使用上限。', resetsAtMs: NOW + 30_000 } };
    const notice = () => draw(limits).find(node => node.type === 'p' && node.props.role === 'status');
    assert.match(notice().props.children, /^已达到使用上限。 · 约 \d\d:\d\d 恢复$/);
    t.mock.timers.tick(30_000);
    assert.equal(woken, 1);
    assert.equal(notice(), undefined, 'recovered: the notice is gone');
  } finally { clock.restore(); }
});

test('the Orchestrator’s finished round is redrawn at midnight, when its time needs its date', t => {
  const clock = fakeClock(t, new Date(2030, 4, 5, 23, 59).getTime());
  try {
    let woken = 0;
    const view = hookHarness('src/features/agents/MainModel.tsx', {
      './i18n': { currentLanguage: () => 'zh', t: fill }, '@phosphor-icons/react': new Proxy({}, { get: () => noop }),
      './AgentCalls': { CALL_STATES: { running: { icon: null } }, ModelHead: noop, TaskList: ({ children }) => children, taskRow: props => props },
      './Metric': rendererLoader({})('src/features/agents/Metric.tsx'), './action-text': { actionText: () => '' },
      './native-store.ts': { useNativeEntries: () => new Map(), useNativeValue: select => select(new Map()), useNativeEntry: () => undefined }, './model-name': require('../src/shared/model-name.ts'),
    }, {}, () => woken++);
    t.after(() => view.dispose());
    const endedAt = Date.now() - 60_000;
    const turn = { terminal: { id: 't', agent: 'claude', cliActive: true, prompts: [], lastCompletedAt: endedAt }, cli: {}, activity: 'complete',
      prompts: [], working: null, background: null, summary: '', ended: { summary: '修好了', text: '修好了' } };
    const time = () => JSON.stringify(view.render('MainModel', { turn }).result).match(/"time":"([^"]*)"/)[1];
    assert.equal(time(), '23:58');
    t.mock.timers.tick(59_999);
    assert.equal(woken, 0);
    t.mock.timers.tick(1);
    assert.equal(woken, 1, 'one redraw at midnight');
    assert.notEqual(time(), '23:58', 'yesterday’s time now carries its date');
    assert.equal(clock.armed.intervals, 0, 'an idle Orchestrator still holds no ticking clock');
  } finally { clock.restore(); }
});

test('the routing dialog’s 模型列表 N 分钟前 moves on while the dialog stays open, one timeout per change', t => {
  const clock = fakeClock(t);
  try {
    let woken = 0;
    const icons = new Proxy({}, { get: () => noop });
    const view = hookHarness('src/features/agents/SeatsDialog.tsx', {
      '@phosphor-icons/react': icons, 'react-dom': { createPortal: node => node }, './i18n': { t: fill, currentLanguage: () => 'zh' },
      './routing-command.ts': {}, './lead-routing-notices.ts': {}, './index.ts': {}, './terminal-screen.ts': {}, './useProjectReorder': {},
      './native-bridge.ts': {}, './routing-role-icons.ts': {}, './RoleEditor': {}, './RoutingReview': {}, './SeatsDetails': {}, './SeatsList': {}, './SeatsBatch': {}, './SeatsBatchModels': {}, './seats-batch': {}, './TeamMemoryTab': {},
      './routing-seats': require('../src/features/agents/routing-seats.ts'),
    }, {}, () => woken++);
    t.after(() => view.dispose());
    const catalogAt = { claude: NOW - 150_000, codex: null, agy: null };
    view.render('useListAge', catalogAt);
    t.mock.timers.tick(29_999);
    assert.equal(woken, 0, '2 分钟前 holds until the third minute');
    t.mock.timers.tick(1);
    assert.equal(woken, 1, 'woken when it becomes 3 分钟前');
    view.render('useListAge', catalogAt);
    assert.deepEqual(clock.armed.timeouts, [30_000, 60_000], 'then the next minute; never a repeating timer');
    assert.equal(clock.armed.intervals, 0);
    view.render('useListAge', { claude: null, codex: null, agy: null });
    t.mock.timers.tick(3_600_000);
    assert.equal(woken, 1, 'a list never read has nothing to wait for');
  } finally { clock.restore(); }
});

test('the next-change moments are the moments the words change', () => {
  const { ageOf, ageChange } = require('../src/features/agents/routing-seats.ts');
  const words = (now, at) => JSON.stringify(ageOf(at, now));
  for (const age of [0, 59_999, 60_000, 3_599_999, 3_600_000, 172_799_999, 172_800_000, 400_000_000]) {
    const at = 1_000_000_000, now = at + age, next = ageChange(at, now);
    assert.ok(next > now);
    assert.equal(words(next - 1, at), words(now, at), `age ${age}: no change before`);
    assert.notEqual(words(next, at), words(now, at), `age ${age}: a change at it`);
  }
  assert.equal(ageChange(null, 5), null);
  const { nextOf } = require('../src/shared/useNow.ts');
  assert.equal(nextOf(10, [null, 5, 30, undefined, 20]), 20, 'the first moment still ahead');
  assert.equal(nextOf(10, [10, 3]), null, 'none ahead: nothing to wake for');
});

