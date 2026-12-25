const { test } = require('node:test');
const assert = require('node:assert/strict');
const { hookHarness } = require('./helpers/hook-harness.cjs');
const { elements, stubGlobals } = require('./helpers/renderer-fixtures.cjs');

// The small card's corner says who keeps a working project busy: the Orchestrator in its own round, or the roles still at work.
const noop = () => null;
const fill = (text, values = {}) => text.replace(/\{(\w+)\}/g, (_, name) => values[name]);
const icons = new Proxy({}, { get: (cache, name) => cache[name] ??= Object.defineProperty(() => null, 'name', { value: String(name) }) });

function panel(t) {
  stubGlobals(t, { window: { agentrix: {} } });
  const view = hookHarness('src/features/workspace/ProjectPanel.tsx', {
    '@phosphor-icons/react': icons,
    './native-store.ts': { useNativeValue: select => select(new Map()), nativeTells: () => false }, './ProjectTerminals': { ProjectTerminals: noop },
    './terminal-visibility.ts': require('../src/features/terminal/terminal-visibility.ts'),
    './active-terminal': { useActiveTerminal: noop }, './ActivityPane': { ActivityPane: noop }, './SubagentChip': { SubagentChip: noop },
    './voice-input': { useVoice: () => ({}) },
    './i18n': { t: fill }, './time': { relativeTime: () => '', relativeTimeChange: () => null }, './shortcuts': { shortcut: noop }, './ProjectImageDialog': {}, './IconButton': { IconButton: noop },
  });
  t.after(() => view.dispose());
  return project => elements(view.render('ProjectPanel', { project, hidden: false, focused: false, index: 0, onFocus: noop }).result);
}

function card(t) {
  const draw = panel(t);
  return project => {
    const tree = draw(project);
    const badge = tree.find(node => typeof node.props.className === 'string' && node.props.className.startsWith('status-badge'));
    const parts = elements(badge.props.children);
    return { text: parts.find(node => node.type === 'span' && typeof node.props.children === 'string').props.children,
      icon: parts.find(node => typeof node.type === 'function')?.type.name ?? null, badge };
  };
}

const item = (id, patch = {}) => ({ id, state: 'running', role: '执行', title: id, startedAt: 1, endedAt: null, viewable: true, hidden: false, expected: null, ...patch });
const usage = (items = []) => ({ provider: 'Anthropic', context: null, round: null, total: null, limits: [],
  calls: [{ agent: 'Claude Code', provider: 'Anthropic', model: 'opus', effort: null, fast: null, preparing: 0, running: 0, reviewing: 0, tasks: [], items }] });
// The lead's own round as main publishes it: idle is a finished round, and a question to the owner (waiting) is asked inside a working one.
const terminal = (id, { lead, mainTurn = 'complete', items } = {}) => ({
  id, sessionId: `s-${id}`, status: 'running', cliActive: true, agent: 'claude', codexActivity: 'working', prompts: [],
  needsInput: lead === 'waiting' ? '允许运行命令？' : null,
  mainTurn: { state: lead ? (lead === 'idle' ? 'complete' : 'working') : mainTurn, updatedAt: 5, background: null }, agentUsage: usage(items),
});
const working = terminals => ({ id: 'p', name: 'p', kind: 'local', status: 'codex', cliActive: true, agent: 'claude', codexActivity: 'working', lastCompletedAt: null, terminals });

test('the Orchestrator still in its own round keeps 正在处理 and its brand, even while roles work', t => {
  const read = card(t);
  const busy = read(working([terminal('t1', { lead: 'idle', items: [item('a', { seatName: '开发' })] }), terminal('t2', { lead: 'working' })]));
  assert.equal(busy.text, '正在处理');
  assert.notEqual(busy.icon, 'UsersThree', 'the Orchestrator keeps its own mark');
  assert.match(busy.badge.props.className, /is-working/);
  const waitingDialog = read(working([terminal('t1', { lead: 'waiting', items: [item('a', { seatName: '开发' })] })]));
  assert.equal(waitingDialog.text, '需要你决定', 'an open question holds the round until the owner answers');
  assert.match(waitingDialog.badge.props.className, /is-decide/);
  const noSignal = read(working([terminal('t1', { mainTurn: 'working', items: [item('a', { seatName: '开发' })] })]));
  assert.equal(noSignal.text, '正在处理', 'its published main round decides');
});

test('with the Orchestrator idle, one working role is named by its seat and several are counted, with a neutral mark', t => {
  const read = card(t);
  const one = read(working([terminal('t1', { lead: 'idle', items: [item('a', { seatName: '开发' }), item('gone', { state: 'done', seatName: '审查' }), item('quiet', { hidden: true, seatName: '测试' })] })]));
  assert.deepEqual([one.text, one.icon], ['开发处理中', 'UsersThree'], 'finished and hidden calls are not at work');
  assert.match(one.badge.props.className, /is-working/);
  const several = read(working([terminal('t1', { lead: 'idle', items: [item('a', { state: 'starting', seatName: '开发' })] }),
    terminal('t2', { mainTurn: 'complete', items: [item('b', { state: 'reviewing', seatName: '审查' }), item('c', { state: 'preparing' })] })]));
  assert.deepEqual([several.text, several.icon], ['3 个角色处理中', 'UsersThree']);
  const unnamed = read(working([terminal('t1', { lead: 'idle', items: [item('a')] })]));
  assert.equal(unnamed.text, '1 个角色处理中', 'a role without a recorded seat name is counted, never given another name');
});

test('a working state with nobody found at work stays 正在处理: the card never declares the round finished itself', t => {
  const read = card(t);
  const stale = read(working([terminal('t1', { lead: 'idle', items: [item('gone', { state: 'done' })] })]));
  assert.equal(stale.text, '正在处理');
  assert.match(stale.badge.props.className, /is-working/);
  const finished = extra => read({ ...working([terminal('t1', { lead: 'idle', items: [item('a', { seatName: '开发', ...extra })] })]), codexActivity: 'complete' });
  assert.equal(finished({}).text, '本轮已完成', 'a call that is no member (it has no seat) leaves a finished round its own words');
  assert.equal(finished({ seat: 'developer' }).text, '开发处理中', 'a member still at work is told even when the round is finished');
});

test('project images opened from the card menu leave the focus on the menu button, which gets it back on closing', t => {
  stubGlobals(t, { document: { addEventListener() {}, removeEventListener() {} } });
  const draw = panel(t), project = { ...working([terminal('t1')]), path: '/p' };
  const anchor = () => draw(project).find(node => node.props.className === 'panel-menu-anchor');
  const rows = () => elements(anchor().props.children).filter(node => node.props.role === 'menuitem');
  let focused = 0;
  anchor().props.ref.current = { contains: () => true, querySelector: name => name === 'button' ? { focus() { focused++; } } : null };
  elements(anchor().props.children).find(node => node.props.label === '{name} 的更多操作'.replace('{name}', 'p')).props.onClick();
  rows().find(node => [node.props.children].flat().includes('项目图片…')).props.onClick();
  assert.equal(focused, 1);
  assert.equal(rows().length, 0, 'the menu itself is closed');
});
