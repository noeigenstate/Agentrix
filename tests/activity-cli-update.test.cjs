const { test } = require('node:test');
const assert = require('node:assert/strict');
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');
const { rendererLoader } = require('./helpers/hook-harness.cjs');
const { elements } = require('./helpers/renderer-fixtures.cjs');

const fill = (text, values = {}) => text.replace(/\{(\w+)\}/g, (match, key) => (key in values ? String(values[key]) : match));
const entry = fields => ({ check: 'done', latest: null, checkedAt: 1, updating: false, error: null, command: null, message: null, ...fields });
const INSTALLED = { claude: { installed: true, version: '2.1.331' }, codex: { installed: true, version: '0.166.0' }, agy: { installed: false } };

// The activity pane's run-mode block over a stand-in store of published versions; opening settings is recorded.
function sections(updates) {
  const opened = [];
  // The sections are called as plain functions here: state is its first value and effects do not run.
  const hooks = { ...React, useState: initial => [typeof initial === 'function' ? initial() : initial, () => {}], useEffect: () => {} };
  const load = rendererLoader({ react: hooks,
    './i18n': { t: fill }, './native-bridge.ts': { nativeBridge: () => null }, './native-store.ts': { useUsageRevision: () => 0 },
    './native-billing-link.ts': { BillingLink: () => null }, './ResetQuota': { ResetQuota: () => null },
    './cli-updates.ts': { subscribeCliUpdates: () => () => {}, cliUpdatesSnapshot: () => updates, openAgentsSettings: () => opened.push('agents') } }, /\/(Metric|native-words)(\.tsx?)?$/);
  const { AgentSections } = load('src/features/agents/ApiUsage.tsx');
  const props = installations => ({ usage: null, installations, terminal: { id: 'terminal', cliActive: false, prompts: [] } });
  const html = installations => renderToStaticMarkup(React.createElement(AgentSections, props(installations)));
  // The agent's section rendered on its own (it has no hooks), for the mark's click.
  const section = (installations, agent) => {
    const node = elements(AgentSections(props(installations))).find(item => item.props.agent === agent);
    return { update: node.props.update, nodes: elements(node.type(node.props)) };
  };
  return { html, section, opened };
}
const head = (html, label) => new RegExp(`<section class="api-agent" aria-label="${label}">[\\s\\S]*?</h4>`).exec(html)[0];

test('a CLI with a newer release has a quiet mark beside its name that only opens the agents settings', () => {
  const view = sections({ claude: entry({ latest: '2.1.400' }), codex: entry({ latest: '0.166.0' }), agy: entry({ check: 'unsupported' }) });
  const html = view.html(INSTALLED);
  assert.match(head(html, 'Claude'), /<button type="button" class="api-agent-update" title="可更新到 2\.1\.400，点击前往设置">可更新<\/button>/);
  assert.doesNotMatch(head(html, 'Codex'), /api-agent-update/, 'a current CLI has no mark');
  const button = view.section(INSTALLED, 'claude').nodes.find(node => node.type === 'button');
  button.props.onClick();
  assert.deepEqual(view.opened, ['agents']);
});

test('without an answer from main or a known installed version there is no mark', () => {
  const view = sections({ claude: entry({ latest: '2.1.400' }), codex: entry({ latest: '0.167.0' }), agy: entry({ check: 'unsupported' }) });
  assert.equal(view.section({ ...INSTALLED, codex: { installed: true } }, 'codex').update, null, 'an unknown installed version claims nothing');
  assert.equal(view.section(INSTALLED, 'codex').update, '0.167.0');
  assert.doesNotMatch(sections(null).html(INSTALLED), /api-agent-update/);
  assert.doesNotMatch(sections({ claude: entry({ latest: '2.1.400' }) }).html({ claude: { installed: false } }), /api-agent-update/, 'not installed: nothing to update');
});
