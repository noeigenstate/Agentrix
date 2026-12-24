const { test } = require('node:test');
const assert = require('node:assert/strict');
const { hookHarness } = require('./helpers/hook-harness.cjs');
const { elements, stubGlobals } = require('./helpers/renderer-fixtures.cjs');
const en = require('../electron/locales/en.json');

// The card's state tag while roles outlive the Orchestrator's round: main leaves the runs the owner started out of the round, so it publishes 'complete'.
const noop = () => null, asked = new Set();
const fill = (text, values = {}) => { asked.add(text); return text.replace(/\{(\w+)\}/g, (_, name) => values[name]); };
const icons = new Proxy({}, { get: (cache, name) => cache[name] ??= Object.defineProperty(() => null, 'name', { value: String(name) }) });

function reader(t) {
  stubGlobals(t, { window: { agentrix: {} } });
  const view = hookHarness('src/features/workspace/ProjectPanel.tsx', {
    '@phosphor-icons/react': icons, './native-store.ts': { useNativeValue: select => select(new Map()), nativeTells: () => false },
    './ProjectTerminals': { ProjectTerminals: noop }, './active-terminal': { useActiveTerminal: noop }, './ActivityPane': { ActivityPane: noop },
    './SubagentChip': { SubagentChip: noop }, './voice-input': { useVoice: () => ({}) }, './i18n': { t: fill }, './time': { relativeTime: () => '', relativeTimeChange: () => null },
    './shortcuts': { shortcut: noop }, './ProjectImageDialog': {}, './IconButton': { IconButton: noop },
  });
  t.after(() => view.dispose());
  return project => {
    const root = view.render('ProjectPanel', { project, hidden: false, focused: false, index: 0, onFocus: noop }).result, nodes = elements(root);
    const badge = nodes.find(node => typeof node.props.className === 'string' && node.props.className.startsWith('status-badge'));
    const parts = elements(badge.props.children);
    return { text: parts.at(-1).props.children, tone: badge.props.className.match(/is-\w+/)?.[0] ?? null, tag: badge.type, roles: parts.some(node => node.type?.name === 'UsersThree'),
      ago: nodes.some(node => node.type?.name === 'CompletedAgo'), glow: [root.props.className.includes('has-unread'), root.props['data-status']] };
  };
}

const item = (seat, seatName, patch = {}) => ({ id: `dispatch:${seat}`, state: 'running', role: '执行', title: seat, seat, seatName, startedAt: 1, endedAt: null, viewable: true, hidden: false, expected: null, ...patch });
const stuck = (seat, seatName) => item(seat, seatName, { stuck: { since: 1, reason: 'silent', runId: seat } });
const pane = (id, items = [], patch = {}) => ({ id, sessionId: null, status: 'codex', cliActive: true, agent: 'claude', codexActivity: 'complete', mainTurn: { state: 'complete' },
  needsInput: null, prompts: [], error: null, agentUsage: { calls: [{ agent: 'Codex', model: 'm', items }] }, ...patch });
const project = (terminals, patch = {}) => ({ id: 'p', name: 'p', path: '/p', kind: 'local', unread: 0, status: 'codex', cliActive: true, agent: 'claude', codexActivity: 'complete',
  lastCompletedAt: 5, error: null, terminals, ...patch });
const failed = { state: 'reviewing', endedAt: 9, failure: { reason: 'error', exitCode: 1 } };

test('a finished round with a member stuck, waiting or at work in any pane is not shown as complete, seen or not', t => {
  const read = reader(t), shown = card => [card.text, card.tone, card.tag, card.roles, card.ago];
  for (const unread of [0, 1]) {
    const at = (...panes) => shown(read(project(panes, { unread })));
    assert.deepEqual(at(pane('t1', [item('qa', '测试')])), ['测试处理中', 'is-working', 'span', true, false]);
    assert.deepEqual(at(pane('t1'), pane('t2', [stuck('qa', '测试'), item('backend', '后端')])), ['测试 卡住了', 'is-error', 'span', true, false]);
    assert.deepEqual(at(pane('t1', [stuck('qa', '测试')]), pane('t2', [stuck('backend', '后端')])), ['2 个角色卡住了', 'is-error', 'span', true, false]);
    assert.deepEqual(at(pane('t1', [stuck('qa', '测试')]), pane('t2', [item('backend', '后端', { awaiting: 'owner' })])), ['等你确认', 'is-decide', 'span', true, false]);
  }
});

test('members that ended, failed or are hidden leave the round complete, and only those at work are counted', t => {
  const read = reader(t), over = [item('a', 'A', { state: 'done' }), item('b', 'B', failed), item('c', 'C', { hidden: true })];
  assert.deepEqual([read(project([pane('t1', over)])).text, read(project([pane('t1', over)], { unread: 1 })).text], ['本轮已完成', '等待你查看']);
  assert.equal(read(project([pane('t1', [...over, item('qa', '测试')])], { codexActivity: 'working' })).text, '测试处理中', 'a failed role is not at work');
});

test('the owner’s decision comes first, a stuck member before the Orchestrator’s round, and a working member hides no error', t => {
  const read = reader(t), busy = { codexActivity: 'working' }, lead = items => pane('t1', items, { ...busy, mainTurn: { state: 'working' } });
  assert.equal(read(project([pane('t1', [stuck('qa', '测试')])], { awaitingDecision: { id: 'd', at: 1, excerpt: '?' } })).text, '需要你决定');
  assert.equal(read(project([lead([stuck('qa', '测试')])], busy)).text, '测试 卡住了');
  assert.equal(read(project([lead([item('qa', '测试')])], busy)).text, '正在处理');
  const crashed = read(project([pane('t1', [item('qa', '测试')], { cliActive: false, status: 'exited' })], { cliActive: false, status: 'exited', codexActivity: 'unknown', error: 'x' }));
  assert.deepEqual([crashed.text, crashed.tone], ['需要检查', 'is-error']);
});

test('members change neither the completion glow nor its status', t => {
  const read = reader(t);
  for (const patch of [{ unread: 1 }, {}]) for (const role of [stuck('qa', '测试'), item('qa', '测试')]) {
    assert.deepEqual(read(project([pane('t1', [role])], patch)).glow, read(project([pane('t1')], patch)).glow);
  }
});

test('every phrase of the tag has English', () => {
  assert.ok(asked.has('{count} 个角色卡住了'));
  assert.deepEqual([...asked].filter(key => /[一-鿿]/.test(key) && !key.startsWith('席位 · ') && typeof en[key] !== 'string'), []);
});
