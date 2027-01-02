const { test } = require('node:test');
const assert = require('node:assert/strict');
const { identifiers } = require('./helpers/source-structure.cjs');
const { readCss, assertRule } = require('./helpers/css-rules.cjs');
const fixture = require('./fixtures/team-seats.json');
const { callSeatRole, roleGroups, routeVerdict } = require('../src/features/agents/routing-seats.ts');

const row = (id, seat, model, item = {}, call = {}) => ({
  terminalId: 't1', item: { id, seat, ...item }, call: { model, effort: 'high', fast: false, ...call },
});

test('the Agent tab groups only occupied roles in chart order and keeps developer specialties in Developer', () => {
  const rows = [row('review', 'reviewer', 'opus'), row('frontend', 'developer', 'gpt-6.2-sol', { specialty: 'frontend' }),
    row('product', 'product', 'opus'), row('backend', 'developer', 'gpt-6.2-sol', { specialty: 'backend' })];
  const groups = roleGroups(fixture.roles, rows);
  assert.deepEqual(groups.map(group => [group.role.id, group.rows.map(entry => entry.item.id)]),
    [['product', ['product']], ['developer', ['frontend', 'backend']], ['reviewer', ['review']]]);
});

test('the routing verdict uses the call snapshot even after the live seat changes', () => {
  const info = { ...fixture, current: { ...fixture.defaults, developer: { model: 'sonnet' } } };
  const expected = { model: 'gpt-6.2-sol', effort: 'high', fast: false };
  const declared = { seatSource: 'declared', specialty: 'frontend', expected };
  assert.equal(routeVerdict(row('dev', 'developer', expected.model, declared), info), 'match');
  assert.equal(routeVerdict(row('dev', 'developer', 'sonnet', declared), info), 'mismatch');
  assert.equal(routeVerdict(row('dev', 'developer', expected.model, declared, { effort: 'low' }), info), 'mismatch');
  assert.equal(routeVerdict(row('dev', 'developer', expected.model, declared, { fast: true }), info), 'mismatch');
  assert.equal(routeVerdict(row('dev', 'developer', 'sonnet', declared, { modelUnconfirmed: true }), info), 'unknown');
  assert.equal(routeVerdict(row('dev', 'developer', 'sonnet', { ...declared, expected: null }), info), 'unknown');
  assert.equal(routeVerdict(row('dev', 'developer', 'gpt-6.2-sol', { declared: { model: 'gpt-6.2-sol', effort: 'high', fast: true } }), info), 'mismatch');
});

test('missing and unknown seats stay in Developer and the role lookup marks them inferred', () => {
  const rows = [row('missing', undefined, 'sonnet'), row('unknown', 'legacy-role', 'opus', { seatSource: 'declared' })];
  for (const roles of [fixture.roles, fixture.roles.filter(role => role.id !== 'developer')]) {
    const groups = roleGroups(roles, rows);
    assert.deepEqual(groups.map(group => [group.role.id, group.rows]), [['developer', rows]]);
    for (const { item } of rows) assert.deepEqual(callSeatRole(roles, item), { role: groups[0].role, inferred: true });
  }
});

test('inferred seats only check dispatch declarations against recorded model facts', () => {
  const info = { ...fixture, current: { ...fixture.defaults, researcher: { model: 'sonnet' } } };
  const lookup = { seatSource: 'inferred' };
  assert.equal(routeVerdict(row('lookup', 'researcher', 'haiku', lookup), info), 'unknown');
  assert.equal(routeVerdict(row('general', 'developer', 'sonnet'), info), 'unknown');
  assert.equal(routeVerdict(row('lookup', 'researcher', 'haiku', { ...lookup, declared: { model: 'haiku' } }), info), 'match');
  assert.equal(routeVerdict(row('lookup', 'researcher', 'haiku', { ...lookup, declared: { model: 'sonnet' } }), info), 'mismatch');
});

test('the subagent chip keeps no file call or tab scope of its own', () => {
  assert.deepEqual(identifiers('src/features/agents/SubagentChip.tsx', ['callFile', 'AgentTabScope']), []);
  // The row click and popover closure are exercised in subagent-pane.test.cjs.
});

// ---- the member directory (conductor mode) --------------------------------------------------------------------------------------------
// TeamDirectory and AgentSidebar are compiled here on small slot hooks (state kept by call order, effects run at once), so a click's state
// change shows on the next render without Electron. The window records the @ events and every bridge member the directory touches.
const React = require('react');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const ts = require('typescript');
const { renderToStaticMarkup } = require('react-dom/server');

const slots = [];
let cursor = 0;
const hooks = {
  ...React,
  useState: initial => {
    const at = cursor++;
    if (!(at in slots)) slots[at] = typeof initial === 'function' ? initial() : initial;
    return [slots[at], value => { slots[at] = typeof value === 'function' ? value(slots[at]) : value; }];
  },
  useSyncExternalStore: (_subscribe, snapshot) => snapshot(), useRef: current => ({ current }), useMemo: make => make(),
  useCallback: callback => callback, useEffect: run => { run(); }, useLayoutEffect() {},
};
const compiled = new Map();
const resolveFrom = (from, name) => [name, `${name}.ts`, `${name}.tsx`].map(candidate => path.resolve(path.dirname(from), candidate))
  .find(candidate => fs.existsSync(candidate) && fs.statSync(candidate).isFile());
function load(filename) {
  if (compiled.has(filename)) return compiled.get(filename).exports;
  const mod = new Module(filename, module);
  mod.filename = filename; mod.paths = Module._nodeModulePaths(path.dirname(filename));
  compiled.set(filename, mod);
  const original = mod.require.bind(mod);
  mod.require = name => {
    if (name === 'react') return hooks;
    if (name.endsWith('.css')) return {};
    if (name.endsWith('.json')) return original(name);
    if (name === '@phosphor-icons/react') return new Proxy({}, { get: (_, icon) => () => React.createElement('svg', { 'data-icon': icon }) });
    return name.startsWith('.') ? load(resolveFrom(filename, name)) : original(name);
  };
  const options = { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2022, esModuleInterop: true };
  mod._compile(ts.transpileModule(fs.readFileSync(filename, 'utf8'), { compilerOptions: options }).outputText, filename);
  return mod.exports;
}
const source = relative => load(path.join(__dirname, '../src', relative));
const deep = node => Array.isArray(node) ? node.flatMap(deep) : React.isValidElement(node)
  ? [node, ...(typeof node.type === 'function' ? deep(node.type(node.props)) : deep(node.props.children))] : [];
// Every promise the stubs hand out is kept; the code under test chains one step on each as it receives it, so awaiting them all
// after an action lets those steps (the routing read, the room's answer) land before the test looks.
const pending = [];
const handed = promise => { pending.push(promise); return promise; };
const settled = () => Promise.all(pending.splice(0));

const events = [], touched = new Set();
let seats = null;
function stubWindow(t) {
  const previous = ['window', 'document'].map(name => [name, Object.getOwnPropertyDescriptor(globalThis, name)]);
  const bridge = { routingSeats: () => handed(Promise.resolve(seats)), onRouting: () => () => {}, stopAgent: () => Promise.resolve({ ok: true }) };
  const agentrix = new Proxy(bridge, { get: (target, name) => { touched.add(name); return target[name]; } });
  const listen = { addEventListener() {}, removeEventListener() {} };
  const dispatchEvent = event => { events.push(event); return true; };
  Object.defineProperty(globalThis, 'window', { configurable: true, value: { agentrix, ...listen, dispatchEvent } });
  Object.defineProperty(globalThis, 'document', { configurable: true, value: { documentElement: { dataset: {}, lang: '' }, ...listen } });
  t.after(() => { for (const [name, value] of previous) if (value) Object.defineProperty(globalThis, name, value); else delete globalThis[name]; });
  source('shared/i18n.ts').applyLanguage('zh');
}

const role = (id, name, enabled = true) => ({ id, name, source: 'custom', kind: 'member', enabled, duty: '', detail: '', outputs: '' });
const roster = [role('lead', '总指挥'), role('product', '产品'), role('frontend', '前端'), role('designer', '设计师'), role('backend', '后端'), role('qa', '测试')];
const team = (patch = {}) => ({
  conductor: true, lead: 'lead', currentRoles: null, catalog: [], effective: {}, routing: { state: 'trusted' }, roles: [...roster, role('off', '停用', false)],
  current: { product: { model: 'claude-sonnet-5-5', effort: 'high' }, frontend: { model: 'gpt-6.1-sol', effort: 'high', fast: true } }, ...patch,
});
const started = Date.now() - 60_000;
const task = (id, seat, patch = {}) => ({ id, state: 'running', role: '执行', title: `Task ${id}`, startedAt: started, endedAt: null, viewable: true,
  hidden: false, seat, seatSource: 'declared', expected: null, ...patch });
const modelCall = (model, items, agent = 'Claude Code') => ({ agent, provider: agent === 'Codex' ? 'OpenAI' : 'Anthropic', model, effort: 'high', fast: true,
  preparing: 0, running: 0, reviewing: 0, tasks: [], rate: { samples: 2, outputTokens: 1000, activeMs: 10_000 }, items });
const workTerminal = calls => ({ id: 't1', title: '终端 1', agent: 'claude', cliActive: false, prompts: [], agentUsage: { calls } });
const workCalls = (extra = []) => [
  modelCall('gpt-6.1-sol', [task('dispatch:f1', 'frontend', { title: '请选择成员行样式' })], 'Codex'),
  modelCall('claude-sonnet-5-5', [task('dispatch:d1', 'designer', { title: '绘制成员目录' }),
    task('dispatch:old', 'legacy', { offTeam: true, seatName: '旧角色', title: '旧任务' })]),
  modelCall('claude-sonnet-5-5', [task('dispatch:b1', 'backend', { state: 'done', endedAt: Date.now() - 150_000, title: '修复记录保存' }), ...extra]),
];

// A directory for one project, rendered once so the routing read lands, then as the owner sees it.
async function directory(t, projectId, calls) {
  stubWindow(t);
  seats ??= team();
  slots.length = 0;
  const { TeamDirectory } = source('features/agents/TeamDirectory.tsx');
  const state = { terminals: [workTerminal(calls)], previewOpen: false, columnOpen: false, shown: 0, allow: true, heldWork: null };
  const element = () => React.createElement(TeamDirectory, { project: { id: projectId, name: 'Agentrix', terminals: state.terminals, heldWork: state.heldWork }, lead: state.terminals[0],
    previewOpen: state.previewOpen, columnOpen: state.columnOpen, onShowRoom: () => handed((async () => { state.shown++; return state.allow; })()) });
  const nodes = () => { cursor = 0; return deep(element()); };
  const html = () => { cursor = 0; return renderToStaticMarkup(element()); };
  nodes(); await settled();
  const button = label => nodes().find(node => node.type === 'button' && String(node.props['aria-label'] ?? '').startsWith(label));
  return { state, nodes, html, button };
}
const names = html => [...html.matchAll(/team-member-name">([^<]+)</g)].map(match => match[1]);
const mentions = () => events.filter(event => event.type === 'agentrix:room-mention').map(event => event.detail);
const windows = () => events.filter(event => event.type === 'agentrix:member-window').map(event => event.detail);

test('the directory leads with the Orchestrator and sorts every member by what needs the owner', async t => {
  const view = await directory(t, 'sort', workCalls()), html = view.html();
  assert.ok(html.startsWith('<div class="team-directory"><section class="team-directory-members"'), 'the members head the directory: no group-chat row above them');
  assert.doesNotMatch(html, /项目群聊<\/b>|team-room/, 'no group-chat row anywhere');
  assert.ok(html.includes('团队成员 (6)'), 'the Orchestrator and the five enabled members; the disabled role and the temporary one are not counted');
  assert.deepEqual(names(html), ['总指挥', '前端', '设计师', '产品', '后端', '测试', '旧角色']);
  assert.match(html, /旧角色<\/b><span class="team-member-tag soft-tag">临时</, 'a call outside the team is a temporary member at the end');

  const { directoryMembers } = source('features/agents/team-directory.ts');
  const row = (seat, item = {}) => ({ terminalId: 't1', number: 1, call: modelCall('claude-sonnet-5-5', []), item: task(`dispatch:${seat}`, seat, item) });
  const done = (seat, failure) => row(seat, { state: 'done', endedAt: 5, failure });
  const members = directoryMembers({ roles: ['a', 'b', 'c', 'd'].map(id => role(id, id.toUpperCase())), t: text => text,
    active: [row('b')], finished: [done('c', { reason: 'error', exitCode: 1 }), done('d', null)], unread: seat => seat !== 'a' });
  assert.deepEqual(members.map(member => [member.seat, member.status, member.unread]),
    [['b', 'working', false], ['c', 'failed', true], ['d', 'idle', true], ['a', 'idle', false]], 'working or failed, then unread, then idle in routing order');
});

test('a card shows avatar, name, one indicator and one line, with speed and settings only in its tooltip', async t => {
  const view = await directory(t, 'card', workCalls()), html = view.html();
  const face = html.replace(/<[^>]*>/g, '|');
  for (const hidden of ['token/s', 'high', '· 高', '快速', '普通', 'Ultracode', 'OpenAI', 'Anthropic']) assert.ok(!face.includes(hidden), `${hidden} is not on a card's face`);
  const frontend = view.nodes().find(node => node.type === 'li' && String(node.props.title).startsWith('前端'));
  assert.match(frontend.props.title, /GPT-6\.1-Sol · 高 · 快速 · OpenAI\n100 token\/s/, 'the tooltip keeps the model, effort, mode, service and speed');
  const cards = view.nodes().filter(node => node.type === 'button' && node.props.className === 'team-member-main');
  assert.equal(cards.length, 7, 'one card for the Orchestrator and each member');
  for (const card of cards) {
    assert.deepEqual(React.Children.toArray(card.props.children).map(child => child.props.className), ['team-member-avatar', 'team-member-line', 'team-member-preview']);
  }
  assert.match(html, /前端<\/b><span class="team-member-indicator"><time title="用时 ([\d:]+)">\1<\/time>/, 'working: how long it has run, said as time taken');
  assert.match(html, /产品<\/b><span class="team-member-indicator"><\/span><\/span><span class="team-member-preview">待命 · Sonnet 5\.5</, 'idle: its seat model');
  assert.match(html, /后端<\/b><span class="team-member-indicator"><time>2 分钟前<\/time>/, 'a past reply: when it came');
  assert.match(html, /设计师<\/b><span class="team-member-indicator"><time title="用时 ([\d:]+)">\1<\/time><\/span><\/span><span class="team-member-preview">绘制成员目录</);
  assert.match(html, /总指挥<\/b>[^]*?未启动/, 'the Orchestrator of a terminal with no CLI says so');
});

test('a member card opens its window, the hover @ asks for an @, and the Orchestrator’s card clears it', async t => {
  const splits = source('features/agents/subagent-splits.ts'), view = await directory(t, 'click', workCalls());
  events.length = 0;
  assert.equal(view.button('设计师').props['aria-haspopup'], 'dialog', 'a card says it opens a window');
  view.button('设计师').props.onClick({ currentTarget: 'designer-card' });
  view.button('产品').props.onClick({ currentTarget: 'product-card' }); await settled();
  assert.deepEqual(windows(), [{ projectId: 'click', seat: 'designer', trigger: 'designer-card' }, { projectId: 'click', seat: 'product', trigger: 'product-card' }],
    'a working member and an idle one each open their window, focus to return to the card');
  assert.deepEqual([splits.getSplits(), mentions()], [[], []], 'no split opens and no @ is asked for');
  assert.equal(view.nodes().some(node => node.props?.['aria-label']?.includes('工作分屏')), false, 'the split button is gone');
  view.button('在群聊里 @ 产品').props.onClick(); await settled();
  assert.deepEqual(mentions().at(-1), { projectId: 'click', action: 'toggle', seat: 'product' }, 'the hover @ toggles it');
  view.button('在群聊里 @ 总指挥').props.onClick(); await settled();
  assert.deepEqual(mentions().at(-1), { projectId: 'click', action: 'toggle', seat: 'lead' }, 'the Orchestrator’s hover @ toggles its mark by the lead seat');
  const leadCard = view.nodes().find(node => node.type === 'li' && String(node.props.title).startsWith('总指挥'));
  leadCard.props.onContextMenu({ preventDefault() {}, clientX: 4, clientY: 4, currentTarget: { getBoundingClientRect: () => ({}), querySelector: () => null } });
  const items = view.nodes().filter(node => node.props?.role === 'menuitem');
  assert.deepEqual(items.map(node => node.props.disabled), [false, true, undefined], 'its menu: @ it, no window of its own (its work is the room), configure its model');
  items[0].props.onClick(); await settled();
  assert.deepEqual(mentions().at(-1), { projectId: 'click', action: 'add', seat: 'lead' }, '在群聊里 @ 它 marks the Orchestrator');
  assert.equal(view.nodes().some(node => node.props?.role === 'menuitem'), false, 'the menu closes');
  const designer = view.nodes().find(node => node.type === 'li' && String(node.props.title).startsWith('设计师'));
  designer.props.onContextMenu({ preventDefault() {}, clientX: 4, clientY: 4, currentTarget: { getBoundingClientRect: () => ({}), querySelector: () => 'designer-card' } });
  const look = view.nodes().find(node => node.props?.role === 'menuitem' && [node.props.children].flat().includes('看它在做什么'));
  events.length = 0; look.props.onClick();
  assert.deepEqual(windows(), [{ projectId: 'click', seat: 'designer', trigger: 'designer-card' }], '看它在做什么 opens the member’s window');
  assert.equal(view.state.shown, 0, 'no preview open: the room is not asked for');
  view.button('总指挥').props.onClick({ currentTarget: 'lead-card' }); await settled();
  assert.deepEqual([splits.getSplits(), mentions().at(-1), view.state.shown], [[], { projectId: 'click', action: 'clear' }, 1],
    'the Orchestrator’s card brings the room back: the preview is asked to close, the splits close and the @ clears');

  view.state.previewOpen = true; view.state.allow = false; events.length = 0;
  view.button('在群聊里 @ 产品').props.onClick(); await settled();
  assert.deepEqual([view.state.shown, mentions()], [2, []], 'an open preview is closed first, and a refused close sends no @');
  view.state.allow = true;
  view.button('在群聊里 @ 产品').props.onClick(); await settled();
  assert.deepEqual(mentions(), [{ projectId: 'click', action: 'toggle', seat: 'product' }]);
});

test('parallel work counts on its card, and unread marks stay in the window', async t => {
  const splits = source('features/agents/subagent-splits.ts');
  const calls = workCalls([task('dispatch:d2', 'designer', { title: '核对键盘操作' })]);
  const view = await directory(t, 'unread', calls);
  assert.match(view.html(), /设计师<\/b><span class="team-member-count soft-tag">×2<\/span>/, 'two calls of one role: ×2');
  events.length = 0;
  view.button('设计师').props.onClick({ currentTarget: 'card' });
  assert.deepEqual(windows(), [{ projectId: 'unread', seat: 'designer', trigger: 'card' }], 'the window lists the two; the card unfolds nothing');
  assert.equal(view.nodes().some(node => node.props?.className === 'team-member-tasks'), false);

  // A reply finished after the directory first saw the project: no second dot, its card drawn stronger and sorted above idle members, plain once looked at.
  calls[2].items.push(task('dispatch:b2', 'backend', { state: 'done', endedAt: Date.now() + 1000, title: '已修复记录保存' }));
  assert.match(view.html(), /<li class="team-member is-idle is-unread"[^>]*>(?:(?!<\/li>).)*?后端<\/b><span class="team-member-indicator"><time>/);
  assert.doesNotMatch(view.html(), /team-member-unread/, 'no unread dot beside the avatar’s');
  assert.ok(names(view.html()).indexOf('后端') < names(view.html()).indexOf('产品'));
  view.button('后端').props.onClick({ currentTarget: 'card' });
  assert.deepEqual([windows().at(-1).seat, splits.getSplits()], ['backend', []], 'the reply’s member opens its window, no split');
  assert.doesNotMatch(view.html(), /is-unread/, 'opening the window counts as looking');
  assert.deepEqual([...touched].filter(name => !['routingSeats', 'onRouting'].includes(name)), [], 'no unread count or notice reaches the main process');
  for (const file of ['src/features/agents/TeamDirectory.tsx', 'src/features/agents/team-directory.ts']) {
    assert.deepEqual(identifiers(file, ['acknowledge', 'notifyDecision', 'markComplete', 'writeTerminal', 'sendToAgent']), [], file);
  }
});

// The right column lists the team at work, so while it stands open the left tab repeats nobody.
test('while the right column is open the directory lists nobody and keeps the 15-second notice, with its member’s name, and 团队与模型', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: Date.now() });
  const late = task('dispatch:late', 'backend', { state: 'starting', notice: 'unconfirmed', title: '修复记录保存' }), calls = workCalls([late]);
  const view = await directory(t, 'column', calls), closed = view.html(), stopped = [];
  window.agentrix.stopAgent = (...asked) => { stopped.push(asked); return handed(Promise.resolve({ ok: true })); };
  const notices = () => view.nodes().filter(node => node.props?.className === 'activity-call-notice');
  view.state.columnOpen = true;
  assert.deepEqual([names(view.html()), view.nodes().some(node => node.type === 'h3')], [[], false], 'no lead, member, sub-agent or heading');
  assert.match(view.html(), /role="status">[^]*?后端 · 修复记录保存：已等 15 秒仍未确认，可能没有启动。/, 'the notice names its member');
  assert.ok(view.button('团队与模型'), 'the foot stays');
  const press = word => view.nodes().find(node => node.type === 'button' && node.props.children === word).props.onClick();
  press('停止'); await settled();
  assert.deepEqual(stopped, [['t1', 'dispatch:late']], '停止 stops that run');
  press('再等等');
  assert.equal(notices().length, 0, '再等等 puts the notice away');

  // A reply that came meanwhile: closed, the list is the one of before, with that reply unread.
  calls[2].items.push(task('dispatch:b2', 'backend', { state: 'done', endedAt: Date.now() + 1000 }), task('dispatch:q1', 'qa', { state: 'done', endedAt: Date.now() + 1000, title: '跑用例' }));
  view.html(); view.state.columnOpen = false;
  assert.deepEqual(names(view.html()).sort(), names(closed).sort(), 'closed: everyone is back');
  assert.match(view.html(), /is-unread"[^>]*>(?:(?!<\/li>).)*?测试<\/b>/, 'the reply of meanwhile is unread');
});

test('with the right column open and nothing in the tab one calm line stands there, and it goes with a notice or as the list comes back', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: Date.now() });
  const calls = workCalls(), view = await directory(t, 'quiet', calls), quiet = () => /team-directory-empty/.test(view.html());
  assert.equal(quiet(), false, 'never beside the member list');
  view.state.columnOpen = true;
  assert.match(view.html(), /team-directory-empty"><svg data-icon="\w+"><\/svg><p>暂无待回答的问题<\/p><small>有新问题时会显示在这里<\/small>/);
  calls[1].items.push(task('dispatch:late-2', 'backend', { state: 'starting', notice: 'unconfirmed', title: '修复记录保存' }));
  assert.deepEqual([quiet(), /activity-call-notice/.test(view.html())], [false, true], 'the 15-second notice stands alone');
});

test('work that waits to go on stands at the top of the tab in place of the calm line, and over the member list', async t => {
  const view = await directory(t, 'held', workCalls()), held = /class="held-work"><p[^>]*>这次没能自动接着做<\/p><button[^>]*>接着做</;
  view.state.heldWork = { at: 1, reason: 'late' };
  assert.match(view.html(), new RegExp(`${held.source}[^]*team-member-name`));
  view.state.columnOpen = true;
  assert.match(view.html(), held); assert.doesNotMatch(view.html(), /team-directory-empty/);
  view.state.heldWork = null;
  assert.match(view.html(), /team-directory-empty/); assert.doesNotMatch(view.html(), /held-work/);
});

test('the Orchestrator’s card says that another lead terminal waits for the owner, and which; its own wait comes first', async t => {
  const view = await directory(t, 'leads', workCalls()), [lead] = view.state.terminals;
  const other = more => ({ ...lead, id: 't2', title: '终端 2', cliActive: true, agentUsage: { calls: [] }, ...more });
  const face = /<li class="team-member is-(\w+)[^>]*>(?:(?!<\/li>).)*?总指挥<\/b>(?:(?!<\/li>).)*?team-member-indicator">(.*?)<\/span><\/span><span class="team-member-preview">([^<]*)/s;
  const card = () => view.html().match(face).slice(1).map(part => part.replace(/<[^>]*>/g, ''));
  view.state.terminals = [lead, other({ needsInput: '允许运行 npm test？' })];
  assert.deepEqual(card(), ['awaiting', '待批准', '终端 2 · 允许运行 npm test？']);
  view.state.terminals = [lead, other({ awaitingDecision: { id: 'd', at: 1, excerpt: '选哪个？' }, mainTurn: { state: 'complete' } })];
  assert.deepEqual(card(), ['awaiting', '待回答', '终端 2 · 选哪个？']);
  view.state.terminals = [{ ...lead, cliActive: true, needsInput: '自己的' }, other({ needsInput: '别的' })];
  assert.deepEqual(card(), ['awaiting', '待批准', '自己的']);
  for (const more of [{ needsInput: 'x', ownerShell: true }, { needsInput: 'x', cliActive: false }, {}]) {
    view.state.terminals = [lead, other(more)];
    assert.notEqual(card()[0], 'awaiting', JSON.stringify(more));
  }
});

// The roles' talk among themselves is private (their member windows draw it): the unread mark says only that a result waits for the owner.
test('the roles’ private talk lights no unread mark: the directory never reads the room', async t => {
  touched.clear();
  const view = await directory(t, 'talk', workCalls());
  const talk = { id: 's:room:talk:a1', at: Date.now() + 1000, speaker: { kind: 'agent', role: 'role', seatId: 'frontend', runId: 'f1' },
    blocks: [{ kind: 'role-talk', askId: 'a1', from: { seatId: 'frontend', runId: 'f1' }, to: { seatId: 'designer', runId: 'd1' }, question: '用哪种颜色？', answer: '主色' }] };
  globalThis.window.agentrix.room = { onEntries: listener => { listener({ projectId: 'talk', terminalId: 't1', entries: [talk] }); return () => {}; },
    entries: () => Promise.resolve({ ok: true, value: [talk] }) };
  const html = view.html(); await settled();
  assert.doesNotMatch(view.html() + html, /is-unread/, 'a question and its answer between two roles mark neither card unread');
  assert.ok(!touched.has('room'), 'the directory never reads the room’s entries');
});

test('finished work stays on the member cards, with no 最近完成 fold at the foot', async t => {
  const splits = source('features/agents/subagent-splits.ts'), calls = workCalls();
  const view = await directory(t, 'recent', calls);
  calls[2].items.push(task('dispatch:q1', 'qa', { state: 'done', endedAt: Date.now() + 1000, title: '跑键盘用例', failure: { reason: 'error', exitCode: 1 } }));
  const html = view.html();
  assert.doesNotMatch(html, /最近完成/, 'no 最近完成 fold');
  assert.ok(view.button('团队与模型'), '团队与模型 stays at the foot');
  assert.match(html, /后端<\/b><span class="team-member-indicator"><time>2 分钟前<\/time>/, 'a past handback keeps its time on the card');
  assert.match(html, /team-member is-failed[^]*?测试<\/b>[^]*?出错退出（代码 1） · 跑键盘用例/, 'a failure stays on its card');
  events.length = 0;
  view.button('测试').props.onClick({ currentTarget: 'card' });
  const asked = windows().map(({ last, ...request }) => ({ ...request, title: last?.item.title }));
  assert.deepEqual([asked, splits.getSplits()], [[{ projectId: 'recent', seat: 'qa', trigger: 'card', title: '跑键盘用例' }], []], 'the failed card opens its window on the failed task, not a split');
  assert.equal(view.button('打开 后端 的工作分屏'), undefined, 'no split button on a card');
});

// The owner's screen after a restart: the directory said 498944 小时前, because main sends a round's time as 0 before the Orchestrator's first round.
test('the cards show no time when main gives none or gives 0, and a real time when it has one', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: 2_000_000_000_000 });
  const leadTime = html => html.match(/总指挥<\/b><span class="team-member-indicator">(.*?)<\/span><\/span>/)[1];
  const view = await directory(t, 'no-time', []), lead = view.state.terminals[0];
  Object.assign(lead, { cliActive: true, mainTurn: { state: 'unknown', updatedAt: 0, background: null }, lastCompletedAt: null });
  assert.equal(leadTime(view.html()), '', 'a round time of 0 is no time: nothing counted from 1970');
  lead.lastCompletedAt = Date.now() - 3 * 3_600_000;
  assert.equal(leadTime(view.html()), '<time>3 小时前</time>', 'a 0 round time does not hide the last completion behind it');
  Object.assign(lead, { mainTurn: null, lastCompletedAt: -5 });
  assert.equal(leadTime(view.html()), '', 'a negative time is no time either');
  lead.mainTurn = { state: 'complete', updatedAt: Date.now() - 2 * 86_400_000, background: null };
  assert.match(leadTime(view.html()), /^<time>\d{4}\/\d{1,2}\/\d{1,2}<\/time>$/, 'long ago: its date');
});

// The owner's screen: three front-end calls, the newest just handed out and listed last by main (its model not reported yet), and a back-end
// call a few seconds into its start. The card follows the real state, and its time runs with the clock only while something runs.
test('a member card speaks for its most pressing call, says 未确认 only after main’s notice, and its time runs while it works', async t => {
  // The directory's wake-ups are mocked with the clock: a real timeout armed against the mocked time would hold the test process open.
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: 2_000_000_000_000 });
  const { subscribeClock } = source('features/agents/subagent-splits.ts'), subscribed = [], original = hooks.useSyncExternalStore;
  hooks.useSyncExternalStore = (subscribe, snapshot) => { subscribed.push(subscribe); return snapshot(); };
  t.after(() => { hooks.useSyncExternalStore = original; });
  const at = Date.now(), done = { state: 'done', startedAt: at - 200_000, endedAt: at - 150_000 };
  await directory(t, 'idle-clock', [modelCall('claude-sonnet-5-5', [task('dispatch:rest', 'backend', { ...done, title: '整理记录' })])]);
  assert.ok(!subscribed.includes(subscribeClock), 'nothing runs: the directory holds no clock');
  const calls = [
    modelCall('gpt-6.1-sol', [task('dispatch:f2', 'frontend', { startedAt: at - 30_000, title: '新的任务' }),
      task('dispatch:f1', 'frontend', { startedAt: at - 113_000, title: '旧的任务' })], 'Codex'),
    { ...modelCall('gpt-6.1-sol', [task('dispatch:f3', 'frontend', { state: 'starting', startedAt: at - 2_000, title: '刚派出的任务' })], 'Codex'), modelUnconfirmed: true },
    modelCall('claude-sonnet-5-5', [task('dispatch:b1', 'backend', { state: 'starting', startedAt: at - 5_000, title: '修复记录保存' })]),
  ];
  subscribed.length = 0;
  const view = await directory(t, 'real-state', calls);
  const card = name => view.html().match(new RegExp(`${name}</b>(?:<span class="team-member-count soft-tag">×\\d+</span>)?<span class="team-member-indicator">(.*?)</span></span><span class="team-member-preview">([^<]*)<`)).slice(1);
  assert.ok(subscribed.includes(subscribeClock), 'something runs: the directory follows the clock');
  assert.deepEqual(card('前端'), ['<time title="用时 0:30">0:30</time>', '新的任务'], 'the newest running call and its own time, not the starting one listed last nor the oldest start');
  assert.deepEqual(card('后端'), ['<time title="用时 0:05">0:05</time>', '正在启动 · 修复记录保存'], 'a start in its first seconds is not called unconfirmed');
  t.mock.timers.tick(1000);
  assert.deepEqual(card('后端')[0], '<time title="用时 0:06">0:06</time>', 'the time moves on with the clock');
  calls[2].items[0].notice = 'unconfirmed';
  assert.equal(card('后端')[1], '启动中 · 未确认 · 修复记录保存', 'once main says the start went unconfirmed, the card says so');
  calls[0].items.push(task('dispatch:f4', 'frontend', { state: 'reviewing', startedAt: at - 9_000, endedAt: at, title: '修复菜单',
    failure: { reason: 'unconfirmed', exitCode: null, detail: '角色进程在启动确认前意外退出。' } }));
  assert.match(view.html(), /team-member is-failed[^]*?前端<\/b><span class="team-member-count soft-tag">×3<\/span>/, 'a failure beside parallel work marks the card failed');
  assert.equal(card('前端')[1], '未能启动 · 角色进程在启动确认前意外退出。 · 修复菜单', 'the failure and its reason come first');
});

// The window has no clock that redraws views: at rest the directory names the next moment its words change and is woken then, once.
test('at rest the directory wakes itself when an age it shows moves on, and finished work leaves its card after thirty minutes', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: 2_000_000_000_000 });
  const { setTimeout: timeout, setInterval: interval } = globalThis, armed = [];
  let ticking = 0;
  globalThis.setTimeout = (run, delay, ...rest) => { armed.push(delay); return timeout(run, delay, ...rest); };
  globalThis.setInterval = (...args) => { ticking++; return interval(...args); };
  try {
    const ended = Date.now() - 150_000;
    const view = await directory(t, 'rest', [modelCall('claude-sonnet-5-5', [task('dispatch:rest', 'backend', { state: 'done', startedAt: ended - 60_000, endedAt: ended, title: '整理记录' })])]);
    assert.match(view.html(), /后端<\/b><span class="team-member-indicator"><time>2 分钟前<\/time>/);
    assert.ok(armed.includes(30_000), 'woken when 2 分钟前 becomes 3 分钟前');
    t.mock.timers.tick(30_000);
    assert.match(view.html(), /后端<\/b><span class="team-member-indicator"><time>3 分钟前<\/time>/);
    t.mock.timers.tick(30 * 60_000);
    assert.doesNotMatch(view.html(), /整理记录/, 'thirty minutes after it finished the work has left the card and the group chat');
    assert.equal(ticking, 0, 'nothing ticks every second at rest');
  } finally { globalThis.setTimeout = timeout; globalThis.setInterval = interval; }
});

test('a single model keeps the detailed view, and 团队与模型 opens the routing dialog', async t => {
  stubWindow(t);
  const { AgentSidebar } = source('features/agents/AgentSidebar.tsx'), { MainModelGroup } = source('features/agents/MainModel.tsx');
  const { CallsCard } = source('features/agents/AgentCalls.tsx'), { HeldWork } = source('features/manager-work/HeldWork.tsx');
  const panel = project => { let given; cursor = 0; slots.length = 0; AgentSidebar({ project, children: agent => { given = agent; return null; } }); return given.panel; };
  const single = { id: 'single', name: 'Agentrix', terminals: [workTerminal(workCalls())] }, conductor = { ...single, id: 'team' };
  seats = team({ conductor: false });
  panel(single); await settled();
  assert.deepEqual(panel(single).props.children.map(node => node.type), [HeldWork, MainModelGroup, CallsCard], 'no team: what waits for the owner, the Orchestrator block and the calls by model');
  seats = team({ routing: { state: 'pending' } });
  panel(conductor); await settled();
  assert.equal(panel(conductor).type, React.Suspense, 'a team: the member directory, loaded on first use');
  assert.deepEqual(identifiers('src/features/agents/SubagentChip.tsx', ['TeamDirectory']), [], 'the narrow chip keeps its own list');

  const view = await directory(t, 'team', workCalls());
  events.length = 0;
  const button = view.button('团队与模型');
  assert.equal(button.props['aria-label'], '团队与模型 · 路由文件待确认', 'a routing file waiting for confirmation is marked');
  assert.ok(deep(button).some(node => node.props?.className === 'team-config-dot'));
  button.props.onClick();
  assert.deepEqual(events.map(event => [event.type, event.detail]), [['agentrix:open-seats', { projectId: 'team', terminalId: 't1' }]]);
  seats = team();
});

test('with the owner’s split shell focused, the lead card, 主模型 and the member window still describe the lead pane, local and SSH alike', async t => {
  stubWindow(t);
  const { AgentSidebar } = source('features/agents/AgentSidebar.tsx'), { setActiveTerminal } = source('features/terminal/active-terminal.ts');
  const { leadInUse } = source('features/terminal/terminal-visibility.ts');
  const lead = { ...workTerminal([]), id: 'lead', cliActive: true, agent: 'claude', status: 'codex', nativeMode: 'claude-sdk', nativeRuntimeSessionId: 'rs' };
  const shell = { ...workTerminal([]), id: 'shell', title: '终端 2', cliActive: false, agent: null, status: 'shell', ownerShell: true };
  for (const kind of ['local', 'ssh']) {
    const project = { id: `split-${kind}`, kind, name: 'Agentrix', terminals: [lead, shell] };
    setActiveTerminal(project.id, 'shell');
    seats = team();
    slots.length = 0; cursor = 0;
    let given; AgentSidebar({ project, children: agent => { given = agent; return null; } });
    await settled(); slots.length = 0; cursor = 0;
    AgentSidebar({ project, children: agent => { given = agent; return null; } });
    assert.equal(given.panel.props.children.props.lead.id, 'lead', `${kind}: the team directory is given the lead pane`);
    seats = team({ conductor: false });
    slots.length = 0; cursor = 0;
    AgentSidebar({ project, children: agent => { given = agent; return null; } });
    await settled(); slots.length = 0; cursor = 0;
    AgentSidebar({ project, children: agent => { given = agent; return null; } });
    assert.equal(given.panel.props.children[1].props.terminal.id, 'lead', `${kind}: 主模型 describes the lead pane`);
  }
  const second = { ...lead, id: 'lead-2' };
  assert.equal(leadInUse([lead, second, shell], 'shell', 'lead-2').id, 'lead-2', 'the lead pane picked before the shell stays');
  assert.equal(leadInUse([lead, second, shell], 'lead-2', 'lead').id, 'lead-2', 'a picked lead pane is followed');
  assert.equal(leadInUse([shell], 'shell').id, 'shell', 'a project with only the shell keeps it');
  seats = team();
});

// The Agent tab without a team, as App gives it (inside the tab's project scope), or as the narrow window's chip (no scope).
async function soloTab(projectId, routing) {
  seats = team({ conductor: false, routing });
  slots.length = 0;
  const { AgentSidebar } = source('features/agents/AgentSidebar.tsx'), { CallsCard, AgentTabScope } = source('features/agents/AgentCalls.tsx');
  let given;
  AgentSidebar({ project: { id: projectId, name: 'Agentrix', terminals: [workTerminal([])] }, children: agent => { given = agent; return null; } });
  const calls = given.panel.props.children.find(node => node.type === CallsCard);
  // deep, with the tab's scope handed to its consumers.
  const walk = scope => node => Array.isArray(node) ? node.flatMap(walk(scope)) : React.isValidElement(node) ? [node, ...walk(scope)(
    node.type === AgentTabScope.Consumer ? node.props.children(scope) : typeof node.type === 'function' ? node.type(node.props) : node.props.children)] : [];
  const nodes = (scope = projectId) => { cursor = 0; return walk(scope)(CallsCard(calls.props)); };
  nodes(); await settled();
  const button = (scope = projectId) => nodes(scope).find(node => node.type === 'button' && node.props.className === 'team-config');
  return { nodes, button };
}

test('without a team the Agent tab keeps 团队与模型 at its foot, and an unconfirmed routing file is marked there', async t => {
  stubWindow(t);
  const trusted = await soloTab('solo', { state: 'trusted' });
  assert.ok(trusted.nodes().some(node => node.props?.className === 'activity-empty'), 'the empty line stays');
  assert.equal(trusted.button().props['aria-label'], '团队与模型', 'conductor mode off: the button is still there');
  assert.equal(deep(trusted.button()).some(node => node.props?.className === 'team-config-dot'), false, 'a trusted routing file: no dot');
  assert.equal(trusted.button(null), undefined, 'the narrow window\'s chip keeps only its list');

  // No routing file (a project nobody set a team up for): nothing to confirm, so neither the dot nor the words.
  const absent = await soloTab('solo-absent', { state: 'absent' });
  assert.equal(absent.button().props['aria-label'], '团队与模型');
  assert.equal(deep(absent.button()).some(node => node.props?.className === 'team-config-dot'), false, 'no routing file: no dot');
  assert.equal(absent.nodes().some(node => node.props?.className === 'team-config-hint'), false, 'no routing file: no 待确认 words');

  for (const state of ['pending', 'invalid']) {
    const view = await soloTab(`solo-${state}`, { state }), button = view.button();
    assert.equal(button.props['aria-label'], '团队与模型 · 路由文件待确认', `${state}: the button is marked`);
    assert.ok(deep(button).some(node => node.props?.className === 'team-config-dot'), `${state}: the amber dot`);
    const hint = view.nodes().find(node => node.props?.id === button.props['aria-describedby']);
    assert.equal(hint.props.children, '路由文件待确认：点「团队与模型」查看并确认。', `${state}: the reason in words, tied to the button`);
    events.length = 0;
    button.props.onClick();
    assert.deepEqual(events.map(event => [event.type, event.detail]), [['agentrix:open-seats', { projectId: `solo-${state}`, terminalId: 't1' }]]);
  }
  seats = team();
  const css = readCss('src/features/agents/team-directory.css');
  assertRule(css, '.agent-team-foot', { position: 'sticky', bottom: '0', flex: 'none' });
});

test('with the Orchestrator alone the directory says to add members in 团队与模型, and offers no @ that would reach nobody', async t => {
  seats = team({ roles: [role('lead', '总指挥'), role('off', '停用', false)], routing: { state: 'absent' } });
  const view = await directory(t, 'alone', []), html = view.html();
  seats = team();
  assert.ok(html.includes('团队成员 (1)'), 'the Orchestrator alone is counted');
  assert.deepEqual(names(html), ['总指挥']);
  const hint = view.nodes().find(node => node.props?.['data-team-hint'] !== undefined);
  assert.equal(hint.props.children, '现在只有总指挥。点「团队与模型」添加成员。');
  assert.match(html, /<\/ul><p class="team-config-hint" data-team-hint="true">/, 'the hint sits under the member list');
  assert.equal(view.button('在群聊里 @ 总指挥'), undefined, 'no hover @: main lists nobody to address');
  const button = view.button('团队与模型');
  assert.equal(button.props['aria-label'], '团队与模型', 'no routing file: nothing waits for confirmation');
  assert.equal(deep(button).some(node => node.props?.className === 'team-config-dot'), false);
  const staffed = await directory(t, 'staffed', []);
  assert.equal(staffed.nodes().some(node => node.props?.['data-team-hint'] !== undefined), false, 'a set-up team shows no hint');
  assert.ok(staffed.button('在群聊里 @ 总指挥'), 'and keeps the Orchestrator’s @');
});

test('a card’s one mark: green online, blue working, amber waiting for the owner, red stuck or failed, and no unread dot', () => {
  const css = readCss('src/features/agents/team-directory.css');
  const dot = state => css.rule(`.team-member.is-${state} .team-member-dot`)?.background ?? css.rule(`.team-member:is(.is-failed, .is-stuck) .team-member-dot`)?.background;
  assertRule(css, '.team-member-dot', { background: 'var(--success)' }, 'idle and handed-back members show green');
  assert.deepEqual(['working', 'awaiting', 'failed', 'stuck'].map(dot), ['var(--running)', 'var(--warning)', 'var(--danger)', 'var(--danger)']);
  assert.equal(css.rule('.team-member-unread'), undefined, 'the second (unread) dot is gone');
  const red = css.declarations.filter(({ value }) => /var\(--danger\)/.test(value)).filter(({ selectors }) => selectors.some(selector => !/\.is-(failed|stuck|bad)/.test(selector)));
  assert.deepEqual(red.map(({ selector }) => selector), [], 'red appears only on a stuck or failed member');
});

test('an offline member fades and wears a clock where its dot was, says why on its line, and a stuck one reads red above it', async t => {
  seats = team({ roles: [...roster.map(entry => entry.id === 'qa' ? { ...entry, presence: { state: 'offline', reason: 'not_logged_in' } }
    : entry.id === 'product' ? { ...entry, presence: { state: 'online' } } : entry), role('off', '停用', false)] });
  const stuck = { since: Date.now() - 3 * 60_000, reason: 'not_ending', runId: 'b9' };
  const view = await directory(t, 'offline', [modelCall('claude-sonnet-5-5', [task('dispatch:b9', 'backend', { stuck, title: '修复记录保存' })])]);
  seats = team();
  const item = name => view.nodes().find(node => node.type === 'li' && String(node.props.title).startsWith(name));
  const marks = node => deep(node).filter(child => /team-member-(dot|clock)/.test(child.props?.className ?? '')).map(child => child.props.className);
  assert.equal(item('测试').props.className, 'team-member is-offline');
  assert.deepEqual(marks(item('测试')), ['team-member-clock'], 'offline: the clock alone, no dot');
  const avatar = '<span class="team-member-avatar" aria-hidden="true"><svg data-icon="[^"]+"></svg><svg data-icon="Clock"></svg></span>';
  assert.match(view.html(), new RegExp(`${avatar}<span class="team-member-line"><b class="team-member-name">测试`), 'the clock sits where the dot was');
  assert.match(view.html(), /测试<\/b><span class="team-member-indicator"><\/span><\/span><span class="team-member-preview">离线 · 它用的命令行工具没登录</);
  assert.deepEqual(marks(item('产品')), ['team-member-dot'], 'an online member keeps its green dot');
  assert.equal(item('后端').props.className, 'team-member is-stuck');
  assert.deepEqual(marks(item('后端')), ['team-member-dot']);
  assert.match(view.html(), /后端<\/b>[^]*?<span class="team-member-preview">任务已经停下，但没能正常结束<\/span>/, 'the card says the reason alone');
  assert.match(item('后端').props.title, /\n卡在：修复记录保存\n?/, 'the task it is stuck on is in the tooltip');
  assert.ok(names(view.html()).indexOf('后端') < names(view.html()).indexOf('产品'), 'a stuck member sorts with the working ones');
  const css = readCss('src/features/agents/team-directory.css');
  assertRule(css, '.team-member.is-offline .team-member-avatar > svg:not(.team-member-clock)', { opacity: '.45' }, 'the avatar fades');
  assertRule(css, '.team-member-clock', { color: 'var(--text-2)', background: 'var(--row)' }, 'a grey clock on its row’s own colour');
  assertRule(css, '.team-member:is(.is-stuck, .is-offline) .team-member-preview', { 'white-space': 'normal' }, 'a stuck or offline reason wraps instead of being cut');
});

test('the Orchestrator’s card wears the members’ clock and why while main says it is offline, and a round or its return shows as before', async t => {
  const withLead = presence => team({ roles: [...roster.map(entry => ['lead', 'qa'].includes(entry.id) ? { ...entry, presence } : entry), role('off', '停用', false)] });
  seats = withLead({ state: 'offline', reason: 'ssh' });
  const view = await directory(t, 'lead-offline', []);
  const idle = { ...workTerminal([]), cliActive: true, agent: 'claude', agentSettings: { model: 'claude-opus-5-5' }, mainTurn: { state: 'complete' } };
  const card = () => view.nodes().find(node => node.type === 'li' && String(node.props.title).startsWith('总指挥'));
  const marks = node => deep(node).filter(child => /team-member-(dot|clock)/.test(child.props?.className ?? '')).map(child => child.props.className);
  const line = name => view.html().match(new RegExp(`${name}</b>[^]*?<span class="team-member-preview">([^<]*)<`))[1];
  for (const terminal of [idle, workTerminal([])]) {
    view.state.terminals = [terminal];
    assert.equal(card().props.className, 'team-member is-offline', 'offline, not the green dot of an idle lead');
    assert.deepEqual(marks(card()), ['team-member-clock'], 'the clock alone, where the dot was');
    assert.equal(line('总指挥'), '离线 · 远程电脑连不上', 'why, in the words a member’s card uses');
    assert.equal(line('总指挥'), line('测试'), 'the same line as an offline member');
    assert.ok(deep(card()).find(node => node.type === 'button').props['aria-label'].startsWith('总指挥，离线，离线 · 远程电脑连不上'));
  }
  view.state.terminals = [{ ...idle, mainTurn: { state: 'working' } }];
  assert.equal(card().props.className, 'team-member is-working', 'a round in progress shows as before');
  view.state.terminals = [{ ...idle, needsInput: '允许写文件？' }];
  assert.equal(card().props.className, 'team-member is-awaiting', 'waiting for the owner shows as before');
  assert.equal(line('总指挥'), '允许写文件？');
  seats = withLead({ state: 'online' });
  view.nodes(); await settled();
  view.state.terminals = [idle];
  assert.equal(card().props.className, 'team-member is-idle', 'back online: the green dot again');
  assert.deepEqual(marks(card()), ['team-member-dot']);
  assert.equal(line('总指挥'), '待命 · Opus 5.5');
  seats = team();
});

test('the Orchestrator’s card says the switch it is on its way to, under the model it still runs', async t => {
  const leads = { claude: { model: 'sonnet', effort: 'high' }, codex: { model: 'gpt-6.2-sol', effort: 'high' } };
  const chosen = leadAgent => team({ leadAgent, leads, catalog: [{ model: 'gpt-6.2-sol', family: 'codex', label: 'GPT-6.2-Sol' }] });
  const lead = { ...workTerminal([]), cliActive: true, agent: 'claude', agentUsage: { model: 'claude-fable-5-2', calls: [] }, mainTurn: { state: 'complete' } };
  seats = chosen('claude');
  const view = await directory(t, 'lead-switch', []);
  const line = () => view.html().match(/<p class="team-member-notice" role="status">([^<]*)</)?.[1];
  const label = () => view.nodes().find(node => node.type === 'button' && String(node.props['aria-label']).startsWith('总指挥，')).props['aria-label'];
  view.state.terminals = [lead];
  assert.match(view.html(), /待命 · Fable 5\.2</, 'the model it runs now');
  assert.equal(line(), '正在切换到 Sonnet');
  assert.ok(label().endsWith('，正在切换到 Sonnet'), 'a screen reader hears it with the card');
  view.state.terminals = [{ ...lead, agentUsage: { model: 'claude-sonnet-5-5', calls: [] } }];
  assert.equal(line(), undefined, 'arrived');
  seats = chosen('codex');
  view.nodes(); await settled();
  view.state.terminals = [{ ...lead, switchState: { changeId: 1, phase: 'waiting-turn', fromAgent: 'claude', toAgent: 'codex' } }];
  assert.equal(line(), '正在停止并切换到 Codex · GPT-6.2-Sol');
  seats = team();
});

// A temporary replica (seat-rules.mjs, <seat>#2..#4) is its base seat's extra instance: it counts on that member and sits in its role group.
test('a temporary replica joins its base member’s card: its ×N, its amber dot, and no temporary or ghost card', async t => {
  const replica = task('dispatch:d2', 'designer#2', { title: '核对键盘操作', awaiting: true, baseSeat: 'designer', replica: 2 });
  const calls = workCalls([replica]);
  const html = (await directory(t, 'replica', calls)).html();
  assert.match(html, /设计师<\/b><span class="team-member-count soft-tag">×2<\/span>/, 'the replica counts on 设计师’s card');
  assert.deepEqual(names(html).filter(name => name.includes('设计师') || name.includes('#')), ['设计师'], 'no card of its own');
  const { directoryMembers } = source('features/agents/team-directory.ts');
  const rows = calls.flatMap(call => call.items.map(item => ({ terminalId: 't1', number: 1, call, item }))).filter(row => row.item.endedAt == null);
  const members = directoryMembers({ roles: roster.slice(1), active: rows, finished: [], unread: () => false, t: text => text });
  assert.deepEqual(members.filter(member => member.seat.includes('designer')).map(member => [member.seat, member.temporary, member.status, member.active.length]),
    [['designer', false, 'awaiting', 2]], 'its waiting state leads the base member’s dot');
});

test('in the Agent tab a temporary replica sits in its base role’s group, its line marked #2', async t => {
  stubWindow(t);
  seats = team();
  const { CallsCard, AgentTabScope } = source('features/agents/AgentCalls.tsx');
  const calls = [modelCall('claude-sonnet-5-5', [task('dispatch:d1', 'designer'), task('dispatch:d2', 'designer#2', { baseSeat: 'designer', replica: 2 })])];
  const props = { calls, terminalId: 't1', terminals: [workTerminal(calls)] };
  const walk = node => Array.isArray(node) ? node.flatMap(walk) : React.isValidElement(node) ? [node, ...walk(node.type === AgentTabScope.Consumer
    ? node.props.children('replica') : typeof node.type === 'function' ? node.type(node.props) : node.props.children)] : [];
  const nodes = () => { cursor = 0; return walk(CallsCard(props)); };
  // The routing read lands over two draws: the first asks for it, the second draws the team it gave.
  slots.length = 0; nodes(); await settled(); nodes(); await settled();
  const shown = nodes();
  assert.deepEqual(shown.filter(node => node.props?.className === 'agent-team-group').map(node => node.props['data-role']), ['designer']);
  assert.equal(shown.filter(node => node.type === 'svg' && node.props['data-icon'] === 'PencilSimple').length, 1, 'one group, under the base role’s mark');
  assert.deepEqual(shown.filter(node => node.props?.className === 'activity-call-note').map(node => node.props.title), ['#2']);
  assert.ok(shown.some(node => String(node.props?.['aria-label']).startsWith('设计师 #2 ')), 'its row names it 设计师 #2');
});

// A replica with a specialty (developer/frontend#2) belongs to the seat main launched it as: frontend when the team has it, else developer.
test('a specialty replica joins the seat it launched as, with no ghost card or group of its own', () => {
  const { callSeatRole, roleGroups } = source('features/agents/routing-seats.ts');
  const roles = [...roster.slice(1), role('developer', '开发')];
  const seatOf = item => callSeatRole(roles, item).role.id;
  assert.deepEqual([seatOf(task('a', 'developer/frontend#2', { baseSeat: 'frontend', replica: 2 })), seatOf(task('b', 'developer/frontend#2')),
    seatOf(task('c', 'developer/mobile#2', { baseSeat: 'developer', replica: 2 })), seatOf(task('d', 'developer/mobile#2'))], ['frontend', 'frontend', 'developer', 'developer']);
  const rows = ['frontend', 'developer/frontend#2'].map((seat, index) => ({ terminalId: 't1', number: 1, call: modelCall('claude-sonnet-5-5', []), item: task(`r${index}`, seat) }));
  assert.deepEqual(roleGroups(roles, rows).map(group => [group.role.id, group.rows.length]), [['frontend', 2]], 'one group under 前端');
  const { directoryMembers } = source('features/agents/team-directory.ts');
  const members = directoryMembers({ roles, active: rows, finished: [], unread: () => false, t: text => text });
  assert.deepEqual(members.filter(member => member.active.length).map(member => [member.seat, member.temporary, member.active.length]), [['frontend', false, 2]]);
});
