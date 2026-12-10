const { test } = require('node:test');
const assert = require('node:assert/strict');
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');
const { rendererLoader } = require('./helpers/hook-harness.cjs');
const en = require('../electron/locales/en.json');

function mainModel(language) {
  const t = (key, values = {}) => (language === 'en' ? en[key] ?? key : key).replace(/\{(\w+)\}/g, (_, name) => values[name] ?? '');
  const load = rendererLoader({
    './i18n': { currentLanguage: () => language, t },
    '@phosphor-icons/react': new Proxy({}, { get: () => () => null }),
    './AgentCalls': { CALL_STATES: { running: { icon: null } }, ModelHead: () => null, TaskList: ({ children }) => children, taskRow: () => null },
    './Metric': { resetTime: () => '' },
    './action-text': { actionText: () => '' },
    './native-store.ts': { useNativeEntries: () => new Map(), useNativeValue: select => select(new Map()), useNativeEntry: () => undefined },
    './model-name': require('../src/shared/model-name.ts'),
    './useNow': require('../src/shared/useNow.ts'),
  });
  return load('src/features/agents/MainModel.tsx');
}

const catalog = [{ model: 'gpt-6.2-sol', family: 'codex', label: 'GPT-6.2-Sol' }];
const leads = { claude: { model: 'opus', effort: 'high' }, codex: { model: 'gpt-6.2-sol', effort: 'high' } };
const terminal = { id: 'moved-lead', sessionId: 'pty', agent: 'claude', cliActive: true, prompts: [], agentUsage: { model: 'claude-fable-5-2' } };

function render(seats, language = 'zh', switchState) {
  const { MainModel, useMainTurn } = mainModel(language);
  return renderToStaticMarkup(React.createElement(() => React.createElement(MainModel, { turn: useMainTurn({ ...terminal, switchState }), seats })));
}

test('a lead seat moved to another CLI is named as it is, not as a switch to this CLI’s default, on SSH as locally', () => {
  const localSeats = { conductor: true, leadAgent: 'codex', leads, catalog, routing: { remote: false } };
  const pending = { fromAgent: 'claude', toAgent: 'codex', phase: 'waiting-turn' };
  const local = render(localSeats, 'zh', pending);
  assert.match(local, /总指挥已改为 Codex · GPT-6\.2-Sol，空闲后切换/);
  assert.doesNotMatch(local, /正在切换到/);
  // An SSH lead moves the same way: at idle, with a handoff.
  const sshSeats = { conductor: true, leadAgent: 'codex', leads, catalog, routing: { remote: true } };
  assert.match(render(sshSeats, 'zh', pending), /总指挥已改为 Codex · GPT-6\.2-Sol，空闲后切换/);
  assert.doesNotMatch(render(sshSeats), /总指挥已改为|新开会话时生效|正在切换到/);
  assert.match(render(localSeats, 'en', pending),
    /Orchestrator changed to Codex · GPT-6\.2-Sol; switches when this session is idle/);
  assert.doesNotMatch(render(localSeats), /空闲后切换|正在切换到/, 'a manually chosen CLI has no scheduled switch');
  assert.match(render({ conductor: true, leadAgent: 'claude', leads, catalog }), /正在切换到 Opus/, 'the same CLI still shows its own switch');
  assert.doesNotMatch(render({ conductor: false, leadAgent: 'codex', leads, catalog }), /总指挥已改为|正在切换到/, 'native mode names no seat');
});
