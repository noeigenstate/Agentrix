const { test } = require('node:test');
const assert = require('node:assert/strict');
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');
const { hookHarness } = require('./helpers/hook-harness.cjs');
const { elements, stubGlobals } = require('./helpers/renderer-fixtures.cjs');
const { askingPanes, decisionWait, DecisionWord, requestWait, taskMessages, TaskMessages, WAIT_WORDS } = require('../src/shared/wait-words.ts');
const { projectState } = require('../src/shared/project-state.ts');
const { managerState, positionWord } = require('../src/shared/position-state.ts');

// One wording for what waits for the owner: 待回答 a question, 待批准 something to allow, 待决定 a question of a task.
const noop = () => null, fill = (text, values = {}) => text.replace(/\{(\w+)\}/g, (_, name) => values[name]);
const pane = (id, patch = {}) => ({ id, sessionId: null, status: 'codex', cliActive: true, agent: 'claude', codexActivity: 'complete', mainTurn: { state: 'complete' }, needsInput: null,
  awaitingDecision: null, prompts: [], error: null, agentUsage: { calls: [] }, ...patch });
const project = (terminals, patch = {}) => ({ id: 'p', name: '商城', path: '/p', kind: 'local', unread: 0, status: 'codex', cliActive: true, agent: 'claude', codexActivity: 'complete',
  lastCompletedAt: null, error: null, terminals, awaitingDecision: terminals.find(item => item.awaitingDecision)?.awaitingDecision ?? null, ...patch });
const message = (id = 'native:s:m1') => ({ id, at: 1, excerpt: '选哪个？' });
const work = asks => ({ tasks: [{ no: 1, title: 'a', state: 'question', parts: [], asks }] });
const two = { positions: { researcher: 'r', manager: 'm' } };
const member = { calls: [{ agent: 'Codex', model: 'm', items: [{ id: 'x', seat: 'qa', state: 'running', endedAt: null, awaiting: 'owner' }] }] };
const held = { needsInput: '' }, sessions = kind => new Map([['t1', { model: { requests: [{ kind }] } }], ['r', {}]]);

test('a request is told by its kind, the newest first, and a message by whether its question belongs to a task', () => {
  const kinds = { question: 'question', elicitation: 'question', command: 'permission', 'file-change': 'permission', permissions: 'permission', tool: 'permission', plan: 'permission' };
  for (const [kind, wait] of Object.entries(kinds)) assert.equal(requestWait([{ kind: 'question' }, { kind: 'plan' }, { kind }]), wait, kind);
  assert.deepEqual([requestWait([{ kind: 'tool', questions: [{}] }]), requestWait([]), requestWait(undefined)], ['question', null, null]);
  assert.deepEqual([askingPanes([pane('t1'), pane('r')], sessions('question')), askingPanes([pane('t1')], sessions('plan'))], ['t1', '']);
  const messages = taskMessages(work('native:s:m1#2'));
  assert.deepEqual([messages, taskMessages(null), taskMessages(work(null))], ['native:s:m1', '', '']);
  assert.deepEqual(['native:s:m1', 'native:s:m10', 'terminal:team-change:c'].map(id => decisionWait({ id }, messages)), ['task', 'question', 'permission']);
});

test('a project tells a question, a permission and a task’s decision apart; a request that holds the round comes before a message', () => {
  const told = (item, asking) => { const { kind, asks } = projectState(item, asking); return [kind, WAIT_WORDS[asks]]; };
  const asked = pane('t1', { awaitingDecision: message() });
  assert.deepEqual(told(project([asked])), ['decide', '待回答']);
  assert.deepEqual(told(project([asked], { work: work('native:s:m1#0') })), ['decide', '待决定']);
  assert.deepEqual(told(project([pane('t1', held)])), ['decide', '待批准']);
  assert.deepEqual(told(project([pane('t1', held)]), 't1'), ['decide', '待回答']);
  assert.deepEqual(told(project([pane('t1', held)]), 't10'), ['decide', '待批准'], 'another terminal’s question');
  assert.deepEqual(told(project([{ ...asked, ...held }])), ['decide', '待批准']);
  assert.deepEqual(told(project([pane('t1', { agentUsage: member })])), ['awaiting', '待批准']);
  assert.deepEqual(told(project([pane('t1', { ...held, cliActive: false })])), ['complete', undefined], 'an ended session asks nothing');
});

test('a position has the word of what it asks, and that of a member that waits', () => {
  const word = (manager, asking) => { const item = project([pane('r'), pane('m', manager)], two); return positionWord(managerState(item), item, item.terminals[1], asking); };
  assert.deepEqual([word(held), word(held, 'm'), word({ awaitingDecision: message() }), word({ agentUsage: member }), word({})], ['待批准', '待回答', '待回答', '待批准', '本轮已完成']);
});

function card(t, item, { focused = false, opens = true, kind = 'command' } = {}) {
  const calls = [], note = name => (...args) => { calls.push([name, ...args]); };
  stubGlobals(t, { window: { agentrix: {} } });
  const view = hookHarness('src/features/workspace/ProjectPanel.tsx', {
    '@phosphor-icons/react': new Proxy({}, { get: () => noop }), './native-store.ts': { useNativeValue: select => select(sessions(kind)), nativeShown: () => false, nativeTells: () => false },
    './ProjectTerminals': { ProjectTerminals: noop }, './active-terminal': { useActiveTerminal: noop, setActiveTerminal: note('pane'), showPosition: note('position') },
    './ActivityPane': { ActivityPane: noop }, './SubagentChip': { SubagentChip: noop }, './voice-input': { useVoice: noop }, './i18n': { t: fill }, './ProjectImageDialog': {},
    './time': { relativeTime: () => '', relativeTimeChange: noop }, './shortcuts': { shortcut: noop }, './IconButton': { IconButton: noop },
    './question-list.ts': { askQuestion: note('ask') }, './owner-mention.ts': { ...require('../src/shared/owner-mention.ts'), revealDecision: id => calls.push(['reveal', id]) },
  });
  t.after(() => view.dispose());
  const onFocus = async id => { calls.push(['open', id]); await null; calls.push(['opened']); return opens; };
  const nodes = elements(view.render('ProjectPanel', { project: item, hidden: false, focused, activityOpen: true, index: 0, onFocus }).result);
  const found = nodes.find(node => String(node.props.className).startsWith('status-badge')), badge = typeof found.type === 'function' ? found.type(found.props) : found;
  return { badge, calls, said: elements(badge.props.children).at(-1).props.children, messages: nodes.find(node => node.type === TaskMessages.Provider).props.value,
    async press() { badge.props.onClick(); for (let turn = 0; turn < 9; turn++) await null; return calls; } };
}

test('a badge that waits opens its project and then asks for its question; in the open project it asks alone', async t => {
  const asking = project([pane('t1', { awaitingDecision: message() })], { work: work('native:s:m1#0') }), small = card(t, asking);
  assert.deepEqual([small.said, small.badge.type, small.badge.props['aria-label'], small.badge.props.title, small.messages], ['待决定', 'button', '商城，待决定', '选哪个？', 'native:s:m1']);
  assert.deepEqual(small.calls, [], 'drawing it opens nothing');
  assert.deepEqual(await small.press(), [['open', 'p'], ['pane', 'p', 't1'], ['opened'], ['ask', 'p']]);
  assert.deepEqual(await card(t, asking, { focused: true }).press(), [['ask', 'p'], ['pane', 'p', 't1']]);
  assert.ok(!(await card(t, asking, { opens: false }).press()).some(([name]) => name === 'ask'), 'the owner kept what was open');
});

test('a badge is the way to a request too, by its kind; a team change, which has no card, is gone to in the conversation', async t => {
  const request = project([pane('t1', held)]), plan = card(t, request, { kind: 'plan' });
  assert.deepEqual([plan.said, card(t, request, { kind: 'question' }).said, plan.badge.type], ['待批准', '待回答', 'button']);
  assert.deepEqual((await plan.press()).at(-1), ['ask', 'p']);
  const change = card(t, project([pane('t1', { awaitingDecision: message('terminal:team-change:c') })]), { focused: true });
  assert.equal(change.said, '待批准');
  assert.deepEqual(await change.press(), [['reveal', 'p'], ['pane', 'p', 't1']]);
  const manager = card(t, project([pane('r'), pane('m', held)], two));
  assert.equal(manager.badge.props['aria-label'], '商城，工程经理，待批准');
  assert.deepEqual(await manager.press(), [['open', 'p'], ['position', 'p', 'manager'], ['opened'], ['ask', 'p']]);
});

test('the conversation says the word the badge has', () => {
  const said = messages => renderToStaticMarkup(React.createElement(TaskMessages.Provider, { value: messages }, React.createElement(DecisionWord, { decision: message(), t: fill })));
  assert.deepEqual([said(''), said('native:s:m1')], ['待回答', '待决定']);
});
