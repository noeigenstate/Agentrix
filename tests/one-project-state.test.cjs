const { test } = require('node:test');
const assert = require('node:assert/strict');
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');
const { hookHarness, rendererLoader } = require('./helpers/hook-harness.cjs');
const { elements, stubGlobals } = require('./helpers/renderer-fixtures.cjs');

const noop = () => null, words = { t: (text, values = {}) => text.replace(/\{(\w+)\}/g, (_, name) => values[name]), currentLanguage: () => 'zh' };
const question = { id: 'q', at: 1, excerpt: '现在合并吗？' };

// The Agent tab's words on one lead.
function lead(patch) {
  const icons = new Proxy({}, { get: (_, icon) => () => React.createElement('svg', { 'data-icon': String(icon) }) });
  const { MainModel, useMainTurn } = rendererLoader({ '@phosphor-icons/react': icons, './i18n': words,
    './native-store.ts': { useNativeEntry: noop }, './AgentCalls': { CALL_STATES: { running: { icon: null } }, ModelHead: noop, effortWord: noop,
      TaskList: ({ rows, children }) => React.createElement('ul', null, rows, children), taskRow: ({ key, className, word }) => React.createElement('li', { key, className }, word) },
    './Metric': { resetTime: String }, './action-text': {}, './routing-store.ts': {} }, /^\.(?!.*\.(mjs|json)$)/)('src/features/agents/MainModel.tsx');
  const terminal = { id: 't', sessionId: null, agent: 'claude', cliActive: true, codexActivity: 'complete', needsInput: null, prompts: [], ...patch };
  return renderToStaticMarkup(React.createElement(() => React.createElement(MainModel, { turn: useMainTurn(terminal) })));
}

test('one lead: a question that waits for the owner is said in the place of a finished or interrupted round', () => {
  assert.match(lead({}), /本轮已完成/);
  for (const codexActivity of ['complete', 'interrupted']) {
    const asked = lead({ codexActivity, awaitingDecision: question });
    assert.match(asked, /需要你决定[\s\S]*现在合并吗？/);
    assert.doesNotMatch(asked, /本轮已完成|已中断|CheckCircle/);
  }
  const working = lead({ codexActivity: 'working', awaitingDecision: question });
  assert.match(working, /is-working/, 'a lead at work is still shown at work');
});

function card(t) {
  stubGlobals(t, { window: { agentrix: {} } });
  const view = hookHarness('src/features/workspace/ProjectPanel.tsx', {
    '@phosphor-icons/react': new Proxy({}, { get: () => noop }), './native-store.ts': { useNativeValue: select => select(new Map()), nativeTells: () => false },
    './ProjectTerminals': { ProjectTerminals: noop }, './active-terminal': { useActiveTerminal: noop, setActiveTerminal: noop, showPosition: noop }, './ActivityPane': {},
    './SubagentChip': {}, './voice-input': { useVoice: () => ({}) }, './i18n': words, './time': { relativeTime: () => '', relativeTimeChange: noop },
    './shortcuts': { shortcut: noop }, './ProjectImageDialog': {}, './IconButton': { IconButton: noop }, './owner-mention.ts': { decisionTerminal: noop, revealDecision: noop },
  });
  t.after(() => view.dispose());
  return (project, onFocus = noop) => {
    const nodes = elements(view.render('ProjectPanel', { project, hidden: false, focused: false, index: 0, onFocus }).result);
    const badge = nodes.find(node => String(node.props.className).startsWith('status-badge'));
    return { badge, said: [elements(badge.props.children).at(-1).props.children, nodes.some(node => node.type?.name === 'CompletedAgo')] };
  };
}
const pane = (id, patch = {}) => ({ id, sessionId: null, status: 'codex', cliActive: true, agent: 'claude', codexActivity: 'complete', needsInput: null, prompts: [], error: null, ...patch });
const project = (patch = {}, terminals = [pane('t')]) => ({ id: 'p', name: 'p', path: '/p', kind: 'local', unread: 0, status: 'codex', cliActive: true, agent: 'claude',
  codexActivity: 'complete', lastCompletedAt: 5, error: null, terminals, ...patch });

test('the overview says one state: the time a round finished stands only beside a finished round', t => {
  const read = card(t), said = (...args) => read(project(...args)).said;
  assert.deepEqual(said(), ['本轮已完成', true]);
  assert.deepEqual(said({ unread: 1 }), ['等待你查看', true]);
  assert.deepEqual(said({ awaitingDecision: question }), ['需要你决定', false]);
  assert.deepEqual(said({ codexActivity: 'interrupted' }), ['已中断', false]);
  assert.deepEqual(said({ error: 'x', codexActivity: 'unknown' }), ['需要检查', false]);
  const two = { positions: { researcher: 'r', manager: 'm' } }, stopped = { codexActivity: 'interrupted', mainTurn: { state: 'interrupted' } };
  assert.deepEqual(said({ ...two }, [pane('r'), pane('m', stopped)]), ['已停止', false]);
});

test('the card’s badge asks for the conversation, its name for the project as it was left', t => {
  const read = card(t), asked = [], focus = (...args) => asked.push(args);
  read(project({ awaitingDecision: question }), focus).badge.props.onClick();
  read(project({ unread: 1 }), focus).badge.props.onClick();
  assert.deepEqual(asked, [['p', null], ['p', null]]);
});
