const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { hookHarness, rendererLoader } = require('./helpers/hook-harness.cjs');
const { elements } = require('./helpers/renderer-fixtures.cjs');

// Every plan has limits of its own: the card and the /usage panels show the ones the account reports, and none it does not.
const load = rendererLoader({}, /^\.(?!.*\.(?:json|css|mjs)$)/);
const { claudePanel } = load('src/features/native-session/panel-claude.ts');
const { codexPanel } = load('src/features/native-session/panel-codex.ts');
const { applyLanguage } = load('src/shared/i18n.ts');
const page = Object.getOwnPropertyDescriptor(globalThis, 'document');
before(() => { Object.defineProperty(globalThis, 'document', { configurable: true, value: { documentElement: {} } }); applyLanguage('zh'); });
after(() => { if (page) Object.defineProperty(globalThis, 'document', page); else delete globalThis.document; });

const noop = () => null, NOW = Date.now(), LATER = NOW + 86400000;
const fill = (text, values = {}) => text.replace(/\{(\w+)\}/g, (_, name) => values[name] ?? '');
const limit = (usedPercent, windowDurationMins, limitName) => ({ ...(limitName && { limitName }), primary: { usedPercent, windowDurationMins, resetsAtMs: LATER } });

function card(t, limitsById, agentUsage) {
  const metric = rendererLoader({ './i18n': { t: fill } })('src/features/agents/Metric.tsx');
  const view = hookHarness('src/features/agents/ApiUsage.tsx', {
    './i18n': { t: fill }, './native-bridge.ts': { nativeBridge: noop }, './native-store.ts': { useUsageRevision: () => 0 },
    './native-billing-link.ts': { BillingLink: noop }, './Metric': metric,
    './cli-updates.ts': { subscribeCliUpdates: () => noop, cliUpdatesSnapshot: noop, openAgentsSettings() {} },
  }, {}, noop);
  t.after(() => view.dispose());
  const usage = { agents: { claude: { connection: { kind: 'subscription' }, limits: { state: 'ready', observedAtMs: NOW, limitsById } } } };
  const terminal = { id: 't', cliActive: !!agentUsage, agent: 'claude', agentUsage, prompts: [] };
  const section = elements(view.render('AgentSection', { agent: 'claude', usage, terminal }).result);
  const metrics = section.find(node => node.type?.name === 'QuotaMetrics');
  return elements(metrics.type(metrics.props)).filter(node => node.type?.name === 'Metric');
}
const bars = nodes => nodes.map(({ props }) => [props.label, props.value]);

test('the card draws one bar per reported limit, of any length, and no other', t => {
  assert.deepEqual(bars(card(t, { seven_day: limit(40, 10080) })), [['每周额度', '40%']], 'weekly only');
  assert.deepEqual(bars(card(t, { seven_day: limit(40, 10080), five_hour: limit(10, 300) })), [['5 小时额度', '10%'], ['每周额度', '40%']]);
  assert.deepEqual(bars(card(t, { credits: limit(1, null), other: limit(2, null), monthly: limit(3, null), window_43200: limit(3, 43200), window_4320: limit(4, 4320) })),
    [['3 天额度', '4%'], ['每月额度', '3%'], ['额度', '1%'], ['额度', '2%']], 'unknown lengths stay apart, last');
  const [none] = card(t, {});
  assert.deepEqual([none.props.label, none.props.note, none.props.percent], ['额度', '未知', undefined], 'nothing read: the quota as a whole');
});

test('a weekly limit of one model is a bar of its own named by the model, its whole name on hover', t => {
  const scoped = { seven_day_fable: limit(90, 10080, 'Fable 5.2'), seven_day: limit(40, 10080) }, found = card(t, scoped);
  assert.deepEqual(bars(found), [['每周额度', '40%'], ['Fable 5.2', '90%']]);
  assert.deepEqual([found[0].props.labelTitle, found[1].props.labelTitle, found[1].props.meterLabel], [undefined, '每周额度 · Fable 5.2', '每周额度 · Fable 5.2已用 90%']);
  const both = { short: { limitName: 'Spark', primary: limit(5, 300).primary, secondary: limit(6, 10080).primary } };
  assert.deepEqual(bars(card(t, both)), [['5 小时 · Spark', '5%'], ['每周 · Spark', '6%']], 'two lengths for one model stay apart');
  const screen = { limits: [{ minutes: 10080, percent: 41, resetsAt: LATER }], limitsAt: NOW + 1000 };
  assert.deepEqual(bars(card(t, scoped, screen)), [['每周额度', '41%'], ['Fable 5.2', '90%']], 'a newer screen, which tells no model limits, takes none away');
});

test('/usage of Claude and Codex lists only the reported limits; none is told apart from not read', () => {
  const account = { kind: 'subscription' };
  const panels = facts => [claudePanel, codexPanel].map(build => build({ command: 'usage', account, tokens: {}, ...facts }, NOW));
  const row = (id, usedPercent, name) => ({ id, usedPercent, resetsAtMs: LATER, ...(name && { name }) });
  const quotas = panel => panel.groups[0].quotas.map(({ name, used }) => [name, used]);
  for (const panel of panels({ complete: true, limits: [row('seven_day', 40)] })) assert.deepEqual(quotas(panel), [['每周', '40%']]);
  for (const panel of panels({ complete: true, limits: [row('seven_day', 40), row('seven_day_fable', 100, 'Fable 5.2'), row('monthly', 3), row('window_4320', 4), row('x', null), row('y', 6)] })) {
    assert.deepEqual(quotas(panel), [['每周 · Fable 5.2', '100%'], ['每周', '40%'], ['每月', '3%'], ['3 天', '4%'], ['套餐', '未知'], ['套餐 2', '6%']]);
    assert.equal(panel.alert.strong, '每周 · Fable 5.2额度已用完');
  }
  for (const panel of panels({ complete: true, limits: [] })) assert.deepEqual(quotas(panel), [['套餐', '没有报告额度限制']]);
  for (const panel of panels({ limits: [] })) assert.deepEqual(quotas(panel), [['套餐', '未知']]);
});
