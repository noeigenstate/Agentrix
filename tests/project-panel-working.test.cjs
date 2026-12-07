const { test } = require('node:test');
const assert = require('node:assert/strict');
const { hookHarness } = require('./helpers/hook-harness.cjs');
const { elements, stubGlobals } = require('./helpers/renderer-fixtures.cjs');

// The small card's corner says who keeps a working project busy: the Orchestrator in its own round, the roles still at work, or background commands alone.
const noop = () => null;
const fill = (text, values = {}) => text.replace(/\{(\w+)\}/g, (_, name) => values[name]);
const icons = new Proxy({}, { get: (cache, name) => cache[name] ??= Object.defineProperty(() => null, 'name', { value: String(name) }) });

function card(t) {
  stubGlobals(t, { window: { agentrix: {} } });
  const view = hookHarness('src/features/workspace/ProjectPanel.tsx', {
    '@phosphor-icons/react': icons,
    './native-store.ts': { useNativeValue: select => select(new Map()), nativeTells: () => false }, './ProjectTerminals': { ProjectTerminals: noop },
    './terminal-visibility.ts': require('../src/features/terminal/terminal-visibility.ts'),
    './active-terminal': { useActiveTerminal: noop }, './ActivityPane': { ActivityPane: noop }, './SubagentChip': { SubagentChip: noop },
    './BackgroundBadge': { BackgroundBadge: noop }, './voice-input': { useVoice: () => ({}) },
    './i18n': { t: fill }, './time': { relativeTime: () => '', relativeTimeChange: () => null }, './shortcuts': { shortcut: noop }, './ProjectImageDialog': {}, './IconButton': { IconButton: noop },
  });
  t.after(() => view.dispose());
  return project => {
    const tree = elements(view.render('ProjectPanel', { project, hidden: false, focused: false, index: 0, onFocus: noop }).result);
    const badge = tree.find(node => typeof node.props.className === 'string' && node.props.className.startsWith('status-badge'));
    const parts = elements(badge.props.children);
    return { text: parts.find(node => node.type === 'span' && typeof node.props.children === 'string').props.children,
      icon: parts.find(node => typeof node.type === 'function')?.type.name ?? null, badge };
  };
}

const item = (id, patch = {}) => ({ id, state: 'running', role: '执行', title: id, startedAt: 1, endedAt: null, viewable: true, hidden: false, expected: null, ...patch });
const usage = (items = [], background = []) => ({ provider: 'Anthropic', context: null, round: null, total: null, limits: [], background,
  calls: [{ agent: 'Claude Code', provider: 'Anthropic', model: 'opus', effort: null, fast: null, preparing: 0, running: 0, reviewing: 0, tasks: [], items }] });
// The lead's own round as main publishes it: idle is a finished round, and a question to the owner (waiting) is asked inside a working one.
const terminal = (id, { lead, mainTurn = 'complete', items, background } = {}) => ({
  id, sessionId: `s-${id}`, status: 'running', cliActive: true, agent: 'claude', codexActivity: 'working', prompts: [],
  needsInput: lead === 'waiting' ? '允许运行命令？' : null,
  mainTurn: { state: lead ? (lead === 'idle' ? 'complete' : 'working') : mainTurn, updatedAt: 5, background: null }, agentUsage: usage(items, background),
});
const working = terminals => ({ id: 'p', name: 'p', kind: 'local', status: 'codex', cliActive: true, agent: 'claude', codexActivity: 'working', lastCompletedAt: null, terminals });
const runningTask = { id: 'b1', command: 'npm run dev', terminalId: 't1', startedAt: 1, state: 'running' };

test('the Orchestrator still in its own round keeps 正在处理 and its brand, even while roles and background work run', t => {
  const read = card(t);
  const busy = read(working([terminal('t1', { lead: 'idle', items: [item('a', { seatName: '开发' })] }), terminal('t2', { lead: 'working', background: [runningTask] })]));
  assert.equal(busy.text, '正在处理');
  assert.ok(!['UsersThree', 'Terminal'].includes(busy.icon), 'the Orchestrator keeps its own mark');
  assert.match(busy.badge.props.className, /is-working/);
  const waitingDialog = read(working([terminal('t1', { lead: 'waiting', items: [item('a', { seatName: '开发' })] })]));
  assert.equal(waitingDialog.text, '正在处理', 'a dialog in its round is still the Orchestrator’s');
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

test('with the Orchestrator idle and no role at work, background commands alone say 后台处理中', t => {
  const read = card(t);
  const background = read(working([terminal('t1', { lead: 'idle', items: [item('gone', { state: 'done' })], background: [runningTask, { ...runningTask, id: 'b2', state: 'done' }] })]));
  assert.deepEqual([background.text, background.icon], ['后台处理中', 'Terminal']);
});

test('a working state with nobody found at work stays 正在处理: the card never declares the round finished itself', t => {
  const read = card(t);
  const stale = read(working([terminal('t1', { lead: 'idle', background: [{ ...runningTask, state: 'done' }] })]));
  assert.equal(stale.text, '正在处理');
  assert.match(stale.badge.props.className, /is-working/);
  const rest = read({ ...working([terminal('t1', { lead: 'idle', items: [item('a', { seatName: '开发' })] })]), codexActivity: 'complete' });
  assert.equal(rest.text, '本轮已完成', 'a project that is not working ignores the roles: completion keeps its own words');
});
