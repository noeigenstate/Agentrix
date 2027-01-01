const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { createElement } = require('react');
const { renderToStaticMarkup } = require('react-dom/server');
const { rendererLoader } = require('./helpers/hook-harness.cjs');
const { stubGlobals } = require('./helpers/renderer-fixtures.cjs');

// Every plan has limits of its own: the settings' usage and the /usage panels show the ones the account reports, and none it does not.
const load = rendererLoader({}, /^\.(?!.*\.(?:json|css|mjs)$)/);
const { claudePanel } = load('src/features/native-session/panel-claude.ts');
const { codexPanel } = load('src/features/native-session/panel-codex.ts');
const { SettingsUsage } = load('src/features/agents/SettingsUsage.tsx');
const { applyLanguage } = load('src/shared/i18n.ts');
const page = Object.getOwnPropertyDescriptor(globalThis, 'document');
before(() => { Object.defineProperty(globalThis, 'document', { configurable: true, value: { documentElement: {} } }); applyLanguage('zh'); });
after(() => { if (page) Object.defineProperty(globalThis, 'document', page); else delete globalThis.document; });

const NOW = Date.now(), LATER = NOW + 86400000;
const limit = (usedPercent, windowDurationMins, limitName) => ({ ...(limitName && { limitName }), primary: { usedPercent, windowDurationMins, resetsAtMs: LATER } });

// Claude's rows of the table, [pool, 5 hours, week], and its short rows under it, [name, figure or words]; no reset times.
function usageOf(t, limitsById, agentUsage) {
  stubGlobals(t, { window: { agentrix: { nativeSession: {} } } });
  const usage = { agents: { claude: { connection: { kind: 'subscription' }, limits: { state: 'ready', observedAtMs: NOW, limitsById } } } };
  const terminal = { id: 't', cliActive: !!agentUsage, agent: 'claude', agentUsage, prompts: [] };
  const html = renderToStaticMarkup(createElement(SettingsUsage, { terminal, read: { usage, error: null } })), claude = html.match(/<dt>(?:(?!<\/dt>).)*Claude<\/span>.*?<\/dd>/)?.[0] ?? '';
  const words = text => text.replace(/<svg.*?<\/svg>|<small>[^<]*重置<\/small>|<[^>]*>/g, '').trim();
  return { rows: [...html.matchAll(/<tr><th scope="row">(.*?)<\/th><td>(.*?)<\/td><td>(.*?)<\/td>/g)].map(([, name, ...cells]) => [words(name), ...cells.map(words)]),
    more: [...claude.matchAll(/<p>(.*?) <span>(.*?)<\/span><\/p>/g)].map(([, name, text]) => [name, words(text)]) };
}

test('the usage shows each reported limit once, of any length, and no other', t => {
  assert.deepEqual(usageOf(t, { seven_day: limit(40, 10080) }), { rows: [['Claude', '—', '40%']], more: [] }, 'weekly only');
  assert.deepEqual(usageOf(t, { seven_day: limit(40, 10080), five_hour: limit(10, 300) }), { rows: [['Claude', '10%', '40%']], more: [] });
  assert.deepEqual(usageOf(t, { credits: limit(1, null), other: limit(2, null), monthly: limit(3, null), window_43200: limit(3, 43200), window_4320: limit(4, 4320) }),
    { rows: [], more: [['3 天额度', '4%'], ['每月额度', '3%'], ['额度', '1%'], ['额度', '2%']] }, 'unknown lengths stay apart, last');
  assert.deepEqual(usageOf(t, {}), { rows: [], more: [['额度', '未知']] }, 'nothing read: the quota as a whole');
});

test('the limits of one model are a row of their own named by the model', t => {
  const scoped = { seven_day_fable: limit(90, 10080, 'Fable 5.2'), seven_day: limit(40, 10080) };
  assert.deepEqual(usageOf(t, scoped).rows, [['Claude', '—', '40%'], ['Claude Fable 5.2', '—', '90%']]);
  const both = { short: { limitName: 'Spark', primary: limit(5, 300).primary, secondary: limit(6, 10080).primary } };
  assert.deepEqual(usageOf(t, both).rows, [['Claude Spark', '5%', '6%']], 'two lengths for one model stay apart');
  assert.deepEqual(usageOf(t, { month: limit(7, 43200, 'Spark') }).more, [['每月额度 · Spark', '7%']], 'one no column holds has its whole name');
  const screen = { limits: [{ minutes: 10080, percent: 41, resetsAt: LATER }], limitsAt: NOW + 1000 };
  assert.deepEqual(usageOf(t, scoped, screen).rows, [['Claude', '—', '41%'], ['Claude Fable 5.2', '—', '90%']], 'a newer screen, which tells no model limits, takes none away');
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
