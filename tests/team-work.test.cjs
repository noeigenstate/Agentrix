// The right column: who works on what and since when, who waits for the owner or is stuck, who stands by, and how full each account is.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');
const { rendererLoader } = require('./helpers/hook-harness.cjs');
const { readCss, assertRule } = require('./helpers/css-rules.cjs');

const relative = /^\.{1,2}\/(?!.*\.(?:json|css|mjs|cjs)$)/, icons = new Proxy({}, { get: (_, name) => () => React.createElement('svg', { 'data-icon': name }) });
const t = (text, values = {}) => text.replace(/\{(\w+)\}/g, (_, name) => values[name]);
const load = rendererLoader({ '@phosphor-icons/react': icons, './i18n': { t, currentLanguage: () => 'zh', subscribeLanguage: () => () => {} } }, relative);
const W = load('src/features/agents/team-work.ts'), { directoryMembers } = load('src/features/agents/team-directory.ts');
const { MARK_WORDS } = load('src/shared/member-state.ts'), { POSITION_WORDS } = load('src/shared/position-state.ts'), { WAIT_WORDS } = load('src/shared/wait-words.ts');

const role = (id, name, more) => ({ id, name, kind: 'member', source: 'builtin', enabled: true, ...more });
const info = { lead: 'orchestrator', conductor: true, roles: [role('orchestrator', '总指挥', { kind: 'lead' }), role('developer', '开发'), role('qa', '测试'), role('designer', '设计师')] };
const pane = (id, more) => ({ id, cliActive: true, agent: 'claude', prompts: [], codexActivity: 'complete', needsInput: null, error: null, ...more });
const prompt = (summary, at) => ({ id: summary, summary, text: summary, state: 'working', at });
const item = (seat, more) => ({ id: `dispatch:${seat}`, seat, state: 'running', title: `任务 ${seat}`, startedAt: 1000, endedAt: null, ...more });
const calls = (...items) => ({ calls: [{ agent: 'Claude Code', model: 'opus', items }] });
const people = (terminals, { panes = null, team = info, ...asked } = {}) => {
  const rows = terminals.flatMap(({ id, agentUsage }) => (agentUsage?.calls ?? []).flatMap(call => call.items.map(one => ({ item: one, call, terminalId: id, number: 1 }))));
  const members = directoryMembers({ roles: team.roles.slice(1), active: rows, finished: [], t, unread: () => false });
  return W.teamWork([...W.leadPeople({ info: team, terminal: terminals[0], terminals, panes, t, ...asked }), ...W.memberPeople(members, { split: !!panes, t })]);
};
const names = list => list.map(({ name }) => name);

test('one lead at its own round and a member at a task: each with its work and since when; the rest stand by', () => {
  const work = people([pane('a', { codexActivity: 'working', prompts: [prompt('改结算页', 5000)], agentUsage: calls(item('qa', { startedAt: 7000 })) })]);
  assert.deepEqual(work.working.map(({ name, task, since, lead }) => [name, task, since, lead]), [['总指挥', '改结算页', 5000, 'only'], ['测试', '任务 qa', 7000, null]]);
  assert.deepEqual([names(work.pressing), names(work.standby)], [[], ['开发', '设计师']]);
  const waits = people([pane('a', { agentUsage: calls(item('qa')) })]);
  assert.deepEqual([names(waits.working), waits.standby[0].name], [['测试'], '总指挥'], 'its round over, one lead stands by while a member works');
});

test('the two positions stand as the row above their conversations says them; a manager waiting for its members counts from their start', () => {
  const panes = { researcher: 'r', manager: 'm' };
  const work = people([pane('r'), pane('m', { agentUsage: calls(item('qa', { startedAt: 9000 }), item('developer', { startedAt: 8000 })) })], { panes });
  assert.deepEqual(work.working.map(({ name, since, task }) => [name, since, task]), [['工程经理', 8000, null], ['开发', 8000, '任务 developer'], ['测试', 9000, '任务 qa']]);
  assert.deepEqual(names(work.standby), ['研究员', '设计师']);
});

test('who waits for the owner, is stuck or waits for room stands apart with the shared word and no clock; an offline one is headed as offline and says why', () => {
  const team = { ...info, roles: info.roles.map(one => one.id === 'designer' ? { ...one, presence: { state: 'offline', reason: 'no_lead' } } : one) };
  const stuck = { since: Date.now() - 600_000, reason: 'silent', runId: 'r' };
  const work = people([pane('a', { needsInput: '允许吗？', waitingFor: null, agentUsage: calls(item('qa', { stuck }), item('developer', { awaiting: 'x' })) })], { team });
  assert.deepEqual(work.pressing.map(({ name, state, word, since }) => [name, state, word, since]),
    [['总指挥', 'waiting', t(WAIT_WORDS.permission), null], ['开发', 'waiting', t(MARK_WORDS.awaiting), null], ['测试', 'bad', t(MARK_WORDS.stuck), null]]);
  assert.deepEqual([work.working, work.standby, work.offline.map(({ title }) => title)], [[], [], ['离线 · 总指挥没在运行']]);
  const held = people([pane('a', { agentUsage: calls(item('qa', { waitingFor: { reason: 'memory', freePercent: 5 } })) })]);
  assert.deepEqual(held.pressing.map(({ state, word }) => [state, word]), [['held', t(POSITION_WORDS.memory)]]);
});

test('a lead that waits says what it is asked: a permission, a question of its session, or one that belongs to a task', () => {
  const word = (more, asked) => people([pane('a', more)], asked).pressing[0].word, message = { awaitingDecision: { id: 'm1', excerpt: '?' } };
  const work = { tasks: [{ asks: 'm1#1', parts: [] }] };
  assert.deepEqual([word({ needsInput: 'x' }), word({ needsInput: 'x' }, { asking: 'a' }), word(message), word(message, { work })],
    [WAIT_WORDS.permission, WAIT_WORDS.question, WAIT_WORDS.question, WAIT_WORDS.task]);
});

test('a member of no seat of the team shows only while it works; parallel tasks are counted', () => {
  const work = people([pane('a', { agentUsage: calls(item('qa'), item('qa', { id: 'dispatch:2' }), item('x-own', { seatName: '外援' })) })]);
  assert.deepEqual(work.working.map(({ name, count, temporary }) => [name, count, temporary]), [['测试', 2, false], ['外援', 1, true]]);
});

test('a call of a role off the team says a built-in name in the language shown and the owner’s own as written', () => {
  const english = text => ({ '席位 · 开发': 'Developer', 写手: 'Writer' })[text] ?? text, off = (seat, seatName) => ({ item: item(seat, { seatName, offTeam: true }), call: {}, terminalId: 'a', number: 1 });
  const named = directoryMembers({ roles: [], active: [off('developer', '开发'), off('x-role-1', '写手')], finished: [], t: english, unread: () => false });
  assert.deepEqual(named.map(({ name, temporary }) => [name, temporary]), [['Developer', true], ['写手', true]]);
});

const html = work => renderToStaticMarkup(React.createElement(load('src/features/agents/TeamWork.tsx').TeamWorkList, { work, onShow() {}, language: 'zh' }));
test('the list: 工作中 with the moving hammer and a clock, 待命 in one line with the names, and 全员待命 with nobody at work', () => {
  const busy = html(people([pane('a', { codexActivity: 'working', prompts: [prompt('改结算页', Date.now() - 104_000)] })]));
  assert.match(busy, /aria-expanded="true"><b>工作中<\/b><span class="team-fold-count">1<\/span>/);
  assert.match(busy, /data-person="orchestrator"[\s\S]*class="activity-routing-hammer"[\s\S]*<time title="用时 1:4\d">1:4\d<\/time>[\s\S]*改结算页/);
  assert.match(busy, /aria-expanded="false"><b>待命<\/b><span class="team-fold-count">3<\/span><span class="team-fold-names">开发、测试、设计师<\/span>/);
  const offline = { ...info, roles: info.roles.map(one => one.kind === 'lead' ? one : { ...one, presence: { state: 'offline', reason: 'no_lead' } }) };
  const away = html(people([pane('a', { needsInput: 'x' })], { team: offline }));
  assert.match(away, /aria-expanded="false"><b>离线<\/b><span class="team-fold-count">3<\/span>/); assert.doesNotMatch(away, /待命/);
  const none = html(people([pane('a')], { team: offline }));
  assert.match(none, /<h4>待命<\/h4>[\s\S]*orchestrator[\s\S]*<h4>离线<\/h4>[\s\S]*developer/); assert.doesNotMatch(none, /全员待命/);
  const rest = html(people([pane('a')]));
  assert.match(rest, /<h4>全员待命<\/h4>/); assert.equal(rest.match(/data-person=/g).length, 4); assert.doesNotMatch(rest, /<time|Hammer|aria-expanded/);
});

test('the foot tells each account by its fullest window, rounded; one that started over counts no more and the next to do so is known', () => {
  const { fullestWindows } = load('src/features/agents/ApiUsage.tsx'), now = 1_000_000, window = (usedPercent, windowDurationMins, resetsAtMs) => ({ usedPercent, windowDurationMins, resetsAtMs });
  const plan = (primary, secondary) => ({ connection: { kind: 'subscription', active: true }, limits: { state: 'ready', limitsById: { main: { primary, secondary } } } });
  const told = agents => fullestWindows({ usage: { agents }, terminal: pane('a'), models: {}, now });
  const { accounts, reset } = told({ claude: plan(window(38, 300, now + 50), window(84.6, 10080, now + 900)), codex: plan(window(97, 300, now - 1), window(42, 10080, now + 70)) });
  assert.deepEqual(accounts.map(({ name, percent }) => [name, percent]), [['Claude', 85], ['Codex', 42]]);
  assert.deepEqual([accounts[0].windows.length, reset], [2, now + 50]);
  assert.deepEqual(told({ claude: { connection: { kind: 'api', active: true } } }).accounts, [], 'an API account has no window');
  const split = { connection: { kind: 'subscription', active: true }, limits: { state: 'ready', limitsById: { gemini: { primary: window(12, 300, now + 50) }, '3p': { primary: window(97, 300, now + 50) } } } };
  const lines = told({ agy: split }).accounts[0].windows;
  assert.deepEqual(['Gemini', '第三方'].map(group => lines.filter(line => line.includes(group)).length), [1, 1], 'two groups of one account are told apart');
});

test('what main says again is the same list, so nothing of it is drawn again', () => {
  const { keepUnchanged } = load('src/shared/keep-unchanged.ts'), terminals = () => [pane('a', { codexActivity: 'working', prompts: [prompt('x', 5)] })], first = people(terminals());
  assert.equal(keepUnchanged(first, people(terminals())), first);
});

test('the settings stand left of the column over the conversation, above the message box and growing upward, and over the column where there is no room', () => {
  const css = readCss('src/features/agents/team-column.css');
  assertRule(css, '.team-settings', { position: 'absolute', right: 'calc(100% + var(--space-3))', bottom: '96px', 'max-height': 'calc(100% - 144px)' });
  assert.equal(css.rule('.team-settings', '@container project-slot (max-width: 751px)').right, 'var(--space-2)');
  assertRule(css, '.team-pane ul', { 'grid-template-columns': 'minmax(0, 1fr)' }, 'one long model name widens no row');
  assert.equal(readCss('src/features/agents/activity-pane.css').rule('.activity-pane').overflow, undefined, 'the column clips nothing beside it');
});
