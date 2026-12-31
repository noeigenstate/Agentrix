// The right column of a project with two positions sets its team in place: one unsaved draft with the team window, saved once, never over a change from elsewhere.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const React = require('react');
const { rendererLoader } = require('./helpers/hook-harness.cjs');
const { stubGlobals } = require('./helpers/renderer-fixtures.cjs');
const { roleKind, roleLocks } = require('../electron/features/routing/role-rules.mjs');
const team = require('./fixtures/team-seats.json');

const relative = /^\.{1,2}\/(?!.*\.(?:json|css|mjs|cjs)$)/, noop = () => null;
const settle = async () => { for (let turn = 0; turn < 40; turn++) await null; };
const icons = new Proxy({}, { get: (cache, name) => cache[name] ??= () => null });
const same = (now, before) => now && before && now.length === before.length && now.every((value, index) => Object.is(value, before[index]));

// Column and window on one page without a DOM: each part keeps its own state while it shows, and is let go when it leaves.
function page(t, agentrix, root) {
  const places = new Map(), heard = new Map();
  let place, cursor, seen, effects, nodes, dirty;
  const slot = make => place[cursor++] ??= make();
  const useEffect = (run, deps) => { const held = slot(() => ({})); if (!same(deps, held.deps)) { held.deps = deps; effects.push(() => { held.off?.(); held.off = run(); }); } };
  const useMemo = (make, deps) => { const held = slot(() => ({})); if (!same(deps, held.deps)) Object.assign(held, { value: make(), deps }); return held.value; };
  const useState = initial => {
    const held = slot(() => ({ value: typeof initial === 'function' ? initial() : initial }));
    return [held.value, next => { const value = typeof next === 'function' ? next(held.value) : next; if (!Object.is(value, held.value)) { held.value = value; dirty = true; } }];
  };
  const hooks = { ...React, useEffect, useLayoutEffect: useEffect, useMemo, useState, useCallback: (run, deps) => useMemo(() => run, deps), useId: () => 'id',
    useRef: value => slot(() => ({ current: value })), useSyncExternalStore: (_follow, read) => read() };
  const visit = (node, where) => {
    if (Array.isArray(node)) return node.forEach((child, index) => visit(child, `${where}/${child?.key ?? index}`));
    if (['string', 'number'].includes(typeof node)) return nodes.push(String(node));
    if (!node?.props) return;
    const key = `${where}/${node.type.name ?? String(node.type)}`;
    nodes.push(node);
    if (typeof node.type !== 'function') return visit(node.props.children, key);
    seen.add(key);
    if (!places.has(key)) places.set(key, []);
    place = places.get(key); cursor = 0;
    visit(node.type(node.props), key);
  };
  const listen = { addEventListener: (name, run) => heard.set(name, (heard.get(name) ?? new Set()).add(run)), removeEventListener: (name, run) => heard.get(name)?.delete(run),
    dispatchEvent: event => { for (const run of [...heard.get(event.type) ?? []]) run(event); } };
  stubGlobals(t, { window: { agentrix, innerWidth: 1280, innerHeight: 900, ...listen }, requestAnimationFrame: () => 1, cancelAnimationFrame: noop,
    document: { activeElement: null, documentElement: { dataset: {}, lang: '' }, elementFromPoint: noop, ...listen } });
  const load = rendererLoader({ react: hooks, 'react-dom': { createPortal: node => node }, '@phosphor-icons/react': icons, './Select': { Select: noop },
    './active-terminal': { showPosition: noop }, './useProjectReorder': { useReorder: () => ({}) }, './TeamMemoryTab': { TeamMemoryTab: noop } }, relative);
  load('src/shared/i18n.ts').applyLanguage('zh');
  const draw = () => {
    do {
      dirty = false; seen = new Set(); effects = []; nodes = [];
      visit(root(load), '');
      for (const [key, slots] of places) if (!seen.has(key)) { places.delete(key); slots.forEach(held => typeof held.off === 'function' && held.off()); }
      effects.forEach(run => run());
    } while (dirty);
    return nodes;
  };
  return { load, draw };
}

const row = model => ({ model, label: model, family: 'claude', efforts: ['low', 'medium', 'high'], fast: false, fastReason: 'unsupported', rank: 3, available: true, listed: true });
const shipped = role => ({ ...role, source: 'builtin', kind: roleKind(role.id, ['developer']), enabled: true, defaultEnabled: true, locked: roleLocks(roleKind(role.id, ['developer']), 'builtin') });
const seat = { model: 'opus', effort: 'high' }, defaults = Object.fromEntries([...team.seats, 'research-lead'].map(id => [id, seat]));
const teamInfo = (split, patch = {}) => ({ seats: team.seats, roles: team.roles.map(shipped), lead: 'orchestrator', authors: ['developer'], leadAgent: 'claude', leads: {},
  defaults, template: { roles: {} }, config: { conductor: true, roles: split ? { 'research-lead': { enabled: true } } : {} }, effective: defaults, current: null, currentRoles: null,
  catalog: [row('opus'), row('sonnet')], installed: { claude: true, codex: true }, issues: [], ...(split && { positions: { researcher: 'research-lead', manager: 'orchestrator' } }),
  routing: { layer: 'file', state: 'trusted', remote: false, path: '.agentrix/routing.json', digest: 'one', actions: [] }, ...patch });

function workbench(t, { split = true, terminals = [] } = {}) {
  const f = { split, info: teamInfo(split), saves: [], dirty: [], answers: [], window: false }, routed = new Set();
  let ask;
  const api = { routingSeats: async () => f.info, onRouting: run => { routed.add(run); return () => routed.delete(run); },
    teamDirty: value => f.dirty.push(value), onTeamClose: run => { ask = run; return noop; }, editorCloseResult: (...answer) => f.answers.push(answer),
    saveRouting: (...args) => new Promise(done => { f.saves.push(args);
      f.finish = () => { f.info = { ...f.info, config: args[2], routing: { ...f.info.routing, digest: 'two' } }; done({ ok: true, digest: 'two' }); }; }) };
  const place = { projectId: 'p1', over: false, close: noop, onError: assert.fail };
  const { load, draw } = page(t, api, load => [
    f.split && React.createElement(load('src/features/agents/TeamColumn.tsx').ColumnBody, { key: 'column', info: f.info, place, terminals }),
    f.window && React.createElement(load('src/features/agents/SeatsDialog.tsx').SeatsDialog, { key: 'window', info: f.info, projectId: 'p1', onClose() { f.window = false; }, onError: assert.fail })]);
  const find = (name, value) => draw().find(node => node.props?.[name] === value);
  const event = { detail: 0, currentTarget: { focus() {}, getBoundingClientRect: () => ({ left: 0, top: 0, bottom: 0 }) } };
  const press = (name, value) => { find(name, value).props.onClick(event); draw(); };
  return Object.assign(f, { load, draw, press, find, quit: id => ask(id),
    pick(id, model) {
      if (!find('data-edit-seat', id).props['aria-expanded']) press('data-edit-seat', id);
      find('className', 'team-model-select').props.onChange(model); draw();
    },
    setting: id => find('data-edit-seat', id)?.props.title, text: () => draw().filter(node => typeof node === 'string').join(''),
    async elsewhere(roles) { f.info = { ...f.info, config: { ...f.info.config, roles: { ...f.info.config.roles, ...roles } }, routing: { ...f.info.routing, digest: `${f.info.routing.digest}+` } };
      routed.forEach(run => run()); await settle(); draw(); },
    // edit_team or another way joins the two leads, or splits the one: the column goes or comes, and then the settings are heard of.
    async positions(on) { f.split = on; f.info = { ...f.info, positions: on ? teamInfo(true).positions : null }; if (!on) draw(); await f.elsewhere({ 'research-lead': { enabled: on } }); } });
}

test('a model picked in the column is saved once, however often 保存 is pressed, and 放弃 takes it back', async t => {
  const f = workbench(t);
  f.pick('qa', 'sonnet');
  assert.match(f.setting('qa'), /^Sonnet/); assert.match(f.text(), /1 处改动未保存/);
  f.press('data-column-discard', true);
  assert.match(f.setting('qa'), /^Opus/); assert.doesNotMatch(f.text(), /未保存/);
  f.pick('qa', 'sonnet');
  const save = f.find('data-column-save', true).props.onClick;
  save(); f.draw(); f.find('data-column-save', true).props.onClick(); f.finish(); await settle();
  assert.deepEqual(f.saves.map(([scope, project, config, digest]) => [project ?? scope, config.roles.qa.model, digest]), [['p1', 'sonnet', 'one']]);
  assert.match(f.text(), /已保存/);
});

test('a change from elsewhere is taken over beside the unsaved ones, and a role both changed is asked about before a save', async t => {
  const f = workbench(t);
  f.pick('qa', 'sonnet');
  await f.elsewhere({ reviewer: { model: 'sonnet', effort: 'low' } });
  assert.match(f.setting('reviewer'), /^Sonnet/); assert.match(f.setting('qa'), /^Sonnet/);
  await f.elsewhere({ qa: { model: 'opus', effort: 'low' } });
  assert.match(f.text(), /你和别处同时改了：测试/);
  assert.deepEqual([f.find('data-column-save', true).props.disabled, f.saves.length], [true, 0]);
  f.press('data-clash-mine', true);
  assert.match(f.setting('qa'), /^Sonnet/); assert.equal(f.find('data-column-save', true).props.disabled, false);
});

test('a member switched off stays in its place with 撤回 until the save', t => {
  const f = workbench(t);
  f.press('data-edit-seat', 'qa'); f.press('data-seat-off', 'qa');
  assert.match(f.text(), /保存后停用/);
  f.press('data-undo-seat', 'qa');
  assert.match(f.setting('qa'), /^Opus/); assert.doesNotMatch(f.text(), /未保存/);
});

test('the window shows the column’s draft and leaves it there; with one lead it asks before it closes, as ever', t => {
  const f = workbench(t);
  f.load('src/features/agents/team-column.ts').placeColumn({ projectId: 'p1', over: false, close: noop, onError: noop });
  f.pick('developer', 'sonnet'); f.window = true;
  assert.match(f.find('data-pick', 'developer').props.title, /Sonnet/);
  f.press('aria-label', '关闭');
  assert.equal(f.window, false); assert.match(f.setting('developer'), /^Sonnet/);
  const one = workbench(t, { split: false });
  one.window = true;
  one.press('data-pick', 'developer'); one.press('data-assign', 'sonnet'); one.press('aria-label', '关闭');
  assert.equal(one.window, true); assert.match(one.text(), /有改动还没保存/);
});

test('main hears of a column’s unsaved draft; a quit opens the team window to ask, and passes with nothing unsaved', t => {
  const f = workbench(t), column = f.load('src/features/agents/team-column.ts'), drafts = f.load('src/features/agents/seats-draft.ts'), opened = [];
  window.addEventListener('agentrix:open-seats', event => opened.push(event.detail.projectId));
  const off = column.guardDrafts();
  f.quit('q1');
  assert.deepEqual([f.answers, opened], [[['q1', true]], []]);
  f.pick('qa', 'sonnet'); f.quit('q2');
  assert.deepEqual([f.dirty, f.answers.length, opened, column.takeQuit()], [[true], 1, ['p1'], 'q2']);
  drafts.keepDrafts(new Set());
  assert.deepEqual([drafts.unsavedOf('p1'), drafts.unsavedProjects()], [0, []]);
  off();
});

test('unsaved changes stay with the project over a join made elsewhere: a quit asks, the window shows them, and a split brings them back', async t => {
  const f = workbench(t), column = f.load('src/features/agents/team-column.ts'), drafts = f.load('src/features/agents/seats-draft.ts');
  window.addEventListener('agentrix:open-seats', () => { f.window = true; });
  t.after(column.guardDrafts());
  f.pick('qa', 'sonnet'); f.pick('research-lead', 'sonnet');
  await f.positions(false);
  assert.deepEqual(drafts.unsavedProjects(), ['p1']);
  f.quit('q1');
  assert.match(f.text(), /关闭会丢掉未保存的修改/); assert.deepEqual(f.answers, []);
  assert.match(f.find('data-pick', 'qa').props.title, /Sonnet/); assert.equal(f.find('data-pick', 'research-lead'), undefined);
  assert.match(f.text(), /1 处改动未保存/); assert.doesNotMatch(f.text(), /你和别处同时改了/);
  f.window = false; f.draw();
  await f.positions(true);
  assert.match(f.setting('qa'), /^Sonnet/); assert.match(f.setting('research-lead'), /^Opus/);
  assert.match(f.text(), /1 处改动未保存/); assert.equal(f.saves.length, 0);
});

test('after a join elsewhere a change of the Researcher alone keeps no quit, and one lead starts with no draft', async t => {
  const f = workbench(t), column = f.load('src/features/agents/team-column.ts'), drafts = f.load('src/features/agents/seats-draft.ts');
  window.addEventListener('agentrix:open-seats', () => { f.window = true; });
  t.after(column.guardDrafts());
  f.pick('research-lead', 'sonnet');
  await f.positions(false);
  f.quit('q1'); f.draw();
  assert.deepEqual([f.answers, drafts.unsavedProjects()], [[['q1', true]], []]);
  f.window = false; f.draw(); f.window = true;
  f.press('data-pick', 'qa'); f.press('data-assign', 'sonnet');
  assert.deepEqual([drafts.unsavedProjects(), f.saves], [[], []], 'its draft is the window’s own');
});

test('放弃 while a save runs takes back only what was changed since', t => {
  const { projectDraft } = workbench(t).load('src/features/agents/seats-draft.ts'), store = projectDraft('p9');
  const sent = { roles: { qa: seat } }, base = { config: { roles: {} }, digest: 'one' };
  store.set(() => ({ project: { config: { roles: { qa: seat, developer: seat } }, base } }));
  store.send({ scope: 'project', config: sent, result: new Promise(noop) });
  store.drop();
  assert.equal(store.drafts.project.config, sent);
  assert.equal(projectDraft('p9'), store);
});

test('with two positions a member is offline for the manager, and a column asked for takes the focus once', t => {
  const { load } = workbench(t), column = load('src/features/agents/team-column.ts'), asked = [];
  const away = { state: 'offline', reason: 'no_lead' }, { offlineWords } = load('src/shared/member-state.ts'), { t: words } = load('src/shared/i18n.ts');
  assert.equal(load('src/features/agents/TeamColumnSeat.tsx').offlineWork(away).title, '离线 · 工程经理没在运行');
  assert.deepEqual([offlineWords(away, words, true), offlineWords(away, words)], ['离线 · 工程经理没在运行', '离线 · 总指挥没在运行'], 'one lead keeps its name');
  window.addEventListener(column.TEAM_COLUMN, event => asked.push(event.detail.projectId));
  column.openTeamColumn('p1');
  assert.deepEqual([asked, column.takeFocus('p2'), column.takeFocus('p1'), column.takeFocus('p1')], [['p1'], false, true, false]);
});

test('a stuck member’s row says so and opens the dialog that ends its task or waits; any other row opens the member’s window', async t => {
  const task = (id, more) => ({ id: `dispatch:${id}`, seat: id, state: 'running', title: `Task ${id}`, startedAt: 1, endedAt: null,
    viewable: true, hidden: false, seatSource: 'declared', expected: null, ...more });
  const items = [task('qa', { stuck: { since: Date.now() - 12.5 * 60_000, reason: 'silent', runId: 'r' } }), task('developer')];
  const calls = [{ agent: 'Claude Code', provider: 'Anthropic', model: 'opus', effort: 'high', fast: false, preparing: 0, running: 0, reviewing: 0, tasks: [], items }];
  const f = workbench(t, { terminals: [{ id: 't1', title: '终端 1', agent: 'claude', prompts: [], agentUsage: { calls } }] }), windows = [], waits = [];
  let answer = { ok: false, error: '停不下来' }, focused = 0;
  window.agentrix.waitStuckRole = async (...args) => { waits.push(args); return answer; };
  window.addEventListener('agentrix:member-window', event => windows.push(event.detail.seat));
  const row = id => { f.draw(); return f.find('data-team-seat', id).props.children[0].props.children[0]; };
  const open = id => { row(id).props.onClick({ currentTarget: { focus: () => focused++ } }); f.draw(); }, dialog = () => f.draw().find(node => node.type === 'dialog');
  const press = async word => { f.draw().find(node => node.type === 'button' && node.props.children === word).props.onClick(); f.draw(); await settle(); f.draw(); };
  assert.match(f.text(), /卡住了/); assert.equal(row('qa').props['aria-haspopup'], 'dialog');
  open('developer');
  assert.deepEqual([windows, dialog()], [['developer'], undefined]);
  open('qa');
  assert.match(f.text(), /测试 卡住了.*Task qa.*12 分钟.*再等等.*结束这次任务/); assert.equal(windows.length, 1);
  let kept = false;
  dialog().props.onKeyDown({ key: 'Escape', stopPropagation: () => { kept = true; } });
  assert.equal(kept, true, 'Esc closes the dialog, not the column under it');
  await press('再等等');
  assert.match(f.text(), /停不下来/);
  answer = { ok: true };
  await press('再等等');
  assert.deepEqual([waits, dialog(), focused], [[['p1', 'r'], ['p1', 'r']], undefined, 1]);
});

const DISCUSSION = '#discussion';
const choose = (f, label, value) => { f.draw().find(node => node.props?.label === label && node.props.options).props.onChange(value); f.draw(); };

test('how researchers discuss is one row: the defaults said as such, set in place and saved with the team', async t => {
  const f = workbench(t);
  assert.equal(f.setting(DISCUSSION), '默认 · 3 人 · 各用自己的模型');
  f.press('data-edit-seat', DISCUSSION);
  choose(f, '讨论人数', '5'); choose(f, '添加模型', 'opus'); choose(f, '添加模型', 'sonnet');
  f.press('data-discussion-member', 'reviewer');
  assert.match(f.setting(DISCUSSION), /^5 人 · .+ · Opus × 4、Sonnet × 1$/);
  assert.match(f.text(), /1 处改动未保存/, 'the setting is one change');
  f.press('data-column-save', true); f.finish(); await settle();
  assert.deepEqual(f.saves[0][2].discussion, { members: ['reviewer'], models: [{ model: 'opus', count: 4 }, { model: 'sonnet', count: 1 }] });
});

test('撤回 brings the saved discussion back, 恢复默认 empties it, and a change of it from elsewhere is asked about by name', async t => {
  const f = workbench(t);
  f.info = { ...f.info, config: { ...f.info.config, discussion: { count: 4 } } };
  f.press('data-edit-seat', DISCUSSION);
  choose(f, '讨论人数', '6'); f.press('data-discussion-undo', true);
  assert.match(f.setting(DISCUSSION), /^4 人/); assert.doesNotMatch(f.text(), /未保存/);
  f.press('data-discussion-default', true);
  assert.match(f.setting(DISCUSSION), /^默认/); assert.match(f.text(), /1 处改动未保存/);
  f.info = { ...f.info, config: { ...f.info.config, discussion: { count: 7 } } };
  await f.elsewhere({});
  assert.match(f.text(), /你和别处同时改了：讨论/);
  f.find('data-clash-theirs', true).props.onClick(); f.draw();
  assert.match(f.setting(DISCUSSION), /^7 人/);
});
