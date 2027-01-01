const { test } = require('node:test');
const assert = require('node:assert/strict');
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');
const { rendererLoader } = require('./helpers/hook-harness.cjs');
const { elements } = require('./helpers/renderer-fixtures.cjs');

const fill = (text, values = {}) => text.replace(/\{(\w+)\}/g, (match, key) => (key in values ? String(values[key]) : match));
const entry = fields => ({ check: 'done', latest: null, checkedAt: 1, updating: false, error: null, command: null, message: null, ...fields });
const INSTALLED = { claude: { installed: true, version: '2.1.331' }, codex: { installed: true, version: '0.166.0' }, agy: { installed: false } };

// The settings' usage over a stand-in store of published versions; opening settings is recorded.
function usage(updates) {
  const opened = [];
  // The view is called as a plain function here: state is its first value and effects do not run.
  const hooks = { ...React, useState: initial => [typeof initial === 'function' ? initial() : initial, () => {}], useEffect: () => {} };
  const load = rendererLoader({ react: hooks,
    './i18n': { t: fill }, './native-bridge.ts': { nativeBridge: () => ({}) }, './native-store.ts': { useUsageRevision: () => 0 },
    './native-billing-link.ts': { BillingLink: () => null },
    './cli-updates.ts': { subscribeCliUpdates: () => () => {}, cliUpdatesSnapshot: () => updates, openAgentsSettings: () => opened.push('agents') } }, /\/(Metric|ApiUsage|native-words)(\.tsx?)?$/);
  const { SettingsUsage } = load('src/features/agents/SettingsUsage.tsx');
  const view = (installations, agents) => SettingsUsage({ installations, read: { usage: agents && { agents }, error: null }, terminal: { id: 'terminal', cliActive: false, prompts: [] } });
  return { opened, html: (installations, agents) => renderToStaticMarkup(view(installations, agents)), nodes: installations => elements(view(installations)) };
}
// Each agent's name with what stands beside it, in every place it is named.
const names = (html, label) => [...html.matchAll(/<span class="usage-name">.*?<\/svg><span>([^<]+)<\/span>(.*?)<\/span>/g)].filter(([, name]) => name === label).map(([, , beside]) => beside);
const MARK = version => `<button type="button" class="api-agent-update" title="可更新到 ${version}，点击前往设置">可更新</button>`;

test('a CLI with a newer release has a quiet mark beside its name that only opens the agents settings', () => {
  const view = usage({ claude: entry({ latest: '2.1.400' }), codex: entry({ latest: '0.166.0' }), agy: entry({ check: 'unsupported' }) });
  const html = view.html(INSTALLED);
  assert.deepEqual(names(html, 'Claude'), [MARK('2.1.400')]);
  assert.deepEqual(names(html, 'Codex'), [''], 'a current CLI has no mark');
  view.nodes(INSTALLED).find(node => node.type === 'button').props.onClick();
  assert.deepEqual(view.opened, ['agents']);
  const window = (usedPercent, windowDurationMins) => ({ usedPercent, windowDurationMins, resetsAtMs: null });
  const limitsById = { five: { primary: window(1, 300) }, model: { limitName: 'Fable 5.2', primary: window(2, 10080) }, month: { primary: window(3, 43200) } };
  const rows = names(view.html(INSTALLED, { claude: { connection: { kind: 'subscription' }, limits: { state: 'ready', limitsById } } }), 'Claude');
  assert.deepEqual(rows, [MARK('2.1.400'), '', ''], 'named in two rows of the table and under it, it has the mark once');
});

test('without an answer from main or a known installed version there is no mark', () => {
  const view = usage({ claude: entry({ latest: '2.1.400' }), codex: entry({ latest: '0.167.0' }), agy: entry({ check: 'unsupported' }) });
  assert.deepEqual(names(view.html({ ...INSTALLED, codex: { installed: true } }), 'Codex'), [''], 'an unknown installed version claims nothing');
  assert.deepEqual(names(view.html(INSTALLED), 'Codex'), [MARK('0.167.0')]);
  assert.doesNotMatch(usage(null).html(INSTALLED), /api-agent-update/);
  assert.doesNotMatch(usage({ claude: entry({ latest: '2.1.400' }) }).html({ claude: { installed: false } }), /api-agent-update/, 'not installed: nothing to update');
});
