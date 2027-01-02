// The settings beside the right column set a project's team in place: one unsaved draft with the team window, saved once, never over a change from elsewhere. And the column that opens them.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const React = require('react');
const { rendererLoader } = require('./helpers/hook-harness.cjs');
const { stubGlobals } = require('./helpers/renderer-fixtures.cjs');
const { roleKind, roleLocks } = require('../electron/features/routing/role-rules.mjs');
const team = require('./fixtures/team-seats.json');

const relative = /^\.{1,2}\/(?!.*\.(?:json|css|mjs|cjs)$)/, noop = () => null;
const active = { shown: [], showPosition: (...at) => active.shown.push(at), setActiveTerminal: (...at) => active.shown.push(at) };
const settle = async () => { for (let turn = 0; turn < 40; turn++) await null; };
const icons = new Proxy({}, { get: (cache, name) => cache[name] ??= () => null });
const same = (now, before) => now && before && now.length === before.length && now.every((value, index) => Object.is(value, before[index]));

// Column and window on one page without a DOM: each part keeps its own state while it shows, and is let go when it leaves.
function page(t, agentrix, root, parts) {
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
    const type = node.type.type ?? node.type, key = `${where}/${type.name ?? String(type)}`;
    nodes.push(node);
    if (typeof type !== 'function') return visit(node.props.children, key);
    seen.add(key);
    if (!places.has(key)) places.set(key, []);
    place = places.get(key); cursor = 0;
    visit(type(node.props), key);
  };
  const listen = { addEventListener: (name, run) => heard.set(name, (heard.get(name) ?? new Set()).add(run)), removeEventListener: (name, run) => heard.get(name)?.delete(run),
    dispatchEvent: event => { for (const run of [...heard.get(event.type) ?? []]) run(event); } };
  stubGlobals(t, { window: { agentrix, innerWidth: 1280, innerHeight: 900, ...listen }, requestAnimationFrame: () => 1, cancelAnimationFrame: noop,
    document: { activeElement: null, documentElement: { dataset: {}, lang: '' }, elementFromPoint: noop, ...listen } });
  const load = rendererLoader({ react: hooks, 'react-dom': { createPortal: node => node }, '@phosphor-icons/react': icons, './Select': { Select: noop },
    './active-terminal': active, './native-store.ts': { ...require('../src/features/native-session/native-store.ts'), useUsageRevision: () => 0, useNativeValue: read => read(new Map()) }, './useProjectReorder': { useReorder: () => ({}) }, './TeamMemoryTab': { TeamMemoryTab: noop }, ...parts }, relative);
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
  // Where a part stands on the page: React keeps its elements only as long as that stays the same.
  return { load, draw, place: name => [...places.keys()].find(key => key.endsWith(`/${name}`)) };
}

const row = model => ({ model, label: model, family: 'claude', efforts: ['low', 'medium', 'high'], fast: false, fastReason: 'unsupported', rank: 3, available: true, listed: true });
const shipped = role => ({ ...role, source: 'builtin', kind: roleKind(role.id, ['developer']), enabled: true, defaultEnabled: true, locked: roleLocks(roleKind(role.id, ['developer']), 'builtin') });
const seat = { model: 'opus', effort: 'high' }, defaults = Object.fromEntries([...team.seats, 'research-lead'].map(id => [id, seat]));
const teamInfo = (split, patch = {}) => ({ seats: team.seats, roles: team.roles.map(shipped), lead: 'orchestrator', authors: ['developer'], leadAgent: 'claude', leads: {},
  defaults, template: { roles: {} }, config: { conductor: true, roles: split ? { 'research-lead': { enabled: true } } : {} }, effective: defaults, current: null, currentRoles: null,
  catalog: [row('opus'), row('sonnet')], installed: { claude: true, codex: true }, issues: [], ...(split && { positions: { researcher: 'research-lead', manager: 'orchestrator' } }),
  routing: { layer: 'file', state: 'trusted', remote: false, path: '.agentrix/routing.json', digest: 'one', actions: [] }, ...patch });

function workbench(t, { split = true, settings = split, busy = [] } = {}) {
  const f = { settings, info: teamInfo(split), saves: [], dirty: [], answers: [], window: false }, routed = new Set();
  let ask;
  const api = { routingSeats: async () => f.info, onRouting: run => { routed.add(run); return () => routed.delete(run); },
    teamDirty: value => f.dirty.push(value), onTeamClose: run => { ask = run; return noop; }, editorCloseResult: (...answer) => f.answers.push(answer),
    saveRouting: (...args) => new Promise(done => { f.saves.push(args);
      f.finish = () => { f.info = { ...f.info, config: args[2], routing: { ...f.info.routing, digest: 'two' } }; done({ ok: true, digest: 'two' }); }; }) };
  const { load, draw } = page(t, api, load => [
    f.settings && React.createElement(load('src/features/agents/TeamSettings.tsx').TeamBody, { key: 'settings', info: f.info, projectId: 'p1', onError: assert.fail, busy, end: {} }),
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
    async positions(on) { f.settings = on; f.info = { ...f.info, positions: on ? teamInfo(true).positions : null }; if (!on) draw(); await f.elsewhere({ 'research-lead': { enabled: on } }); } });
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

test('with one lead the settings edit the project’s draft too: it stays as they close, and without conductor mode the lead stands alone in them', async t => {
  const f = workbench(t, { split: false, settings: true }), { unsavedOf } = f.load('src/features/agents/seats-draft.ts');
  f.pick('orchestrator', 'sonnet'); f.settings = false; f.draw();
  assert.equal(unsavedOf('p1'), 1);
  f.settings = true;
  assert.match(f.setting('orchestrator'), /^Sonnet/); assert.match(f.text(), /1 处改动未保存/);
  const alone = workbench(t, { split: false, settings: true });
  alone.info = { ...alone.info, config: { conductor: false, roles: {} } };
  assert.ok(alone.find('data-edit-seat', 'orchestrator')); assert.equal(alone.find('data-edit-seat', 'qa'), undefined);
});

test('a member at work is told when its new settings take effect', t => {
  const f = workbench(t, { busy: ['qa'] });
  f.pick('qa', 'sonnet');
  assert.match(f.text(), /新设置从下一次派活起生效/);
});

// The column itself, its settings played by a part that only says what it was given.
function column(t, { info = teamInfo(true), ...more } = {}) {
  const asked = [], f = { terminals: [{ id: 't1', title: '终端 1', agent: 'claude', cliActive: true, prompts: [], ...more }] };
  const api = { routingSeats: async () => info && { conductor: true, ...info }, onRouting: () => noop, onTeamClose: () => noop };
  const { load, draw } = page(t, api, load => React.createElement(load('src/features/agents/TeamColumn.tsx').TeamColumn,
    { projectId: 'p1', terminal: f.terminals[0], terminals: f.terminals, onError: assert.fail }), { './TeamSettings': { TeamSettings: props => { asked.push(props); return 'SETTINGS'; } } });
  const button = name => draw().find(node => node.props?.className === name), text = () => draw().filter(node => typeof node === 'string').join('');
  const person = id => draw().find(node => node.props?.['data-person'] === id), target = { focused: 0, focus() { target.focused++; } };
  const click = async node => { node.props.onClick({ currentTarget: target }); draw(); await settle(); draw(); };
  return Object.assign(f, { load, draw, asked, button, text, person, target, click, async ready() { draw(); await settle(); draw(); return f; } });
}

test('设置 opens the settings and closes them; the last line opens them at the usage; Esc gives the focus back and goes no further', async t => {
  const f = await column(t, { info: teamInfo(false) }).ready(), button = () => f.button('team-settings-button');
  assert.deepEqual([button().props['aria-haspopup'], button().props['aria-expanded'], f.text().includes('SETTINGS')], ['dialog', false, false]);
  await f.click(button());
  assert.deepEqual([button().props['aria-expanded'], f.text().includes('SETTINGS'), f.asked.at(-1).focus.usage], [true, true, false]);
  await f.click(f.button('team-foot'));
  assert.equal(f.asked.at(-1).focus.usage, true);
  let kept = 0;
  const esc = () => f.button('team-column').props.onKeyDown({ key: 'Escape', stopPropagation: () => kept++ });
  esc(); f.draw();
  assert.deepEqual([kept, f.target.focused, f.text().includes('SETTINGS')], [1, 1, false]);
  esc();
  assert.equal(kept, 1, 'with no settings open the key is the column’s');
});

test('unsaved changes and a routing file to review show as a dot on the button', async t => {
  const f = await column(t, { info: { ...teamInfo(false), routing: { state: 'pending' } } }).ready();
  f.load('src/features/agents/seats-draft.ts').projectDraft('p1').count(2);
  assert.equal(f.button('team-settings-button').props['aria-label'], '设置 · 2 处改动未保存 · 路由文件待确认'); assert.ok(f.button('team-settings-dot'));
});

// The settings as the column opens them, their team not yet read.
function opened(t, terminal = { cliActive: true }) {
  let answer;
  const { load, draw, place } = page(t, { routingSeats: () => new Promise(done => { answer = done; }), onRouting: () => noop }, load => React.createElement(load('src/features/agents/TeamSettings.tsx').TeamSettings,
    { projectId: 'p1', onError: assert.fail, busy: [], language: 'zh', focus: { usage: true }, onClose: noop, usage: { terminal, projectId: 'p1', read: { usage: null, error: null } } }));
  return { load, draw, place, text: () => draw().filter(node => typeof node === 'string').join(''), async read() { answer(teamInfo(true)); await settle(); draw(); } };
}

test('the usage that has the focus stays where it is as the team has been read, so Esc is still heard', async t => {
  const f = opened(t); f.draw();
  const before = f.place('SettingsUsage');
  assert.ok(before); assert.equal(f.draw().some(node => node.props?.className === 'team-pane'), false);
  await f.read();
  assert.equal(f.draw().some(node => node.props?.className === 'team-pane'), true); assert.equal(f.place('SettingsUsage'), before);
});

test('the cross stands with the title in a head of its own, outside what scrolls', t => {
  const nodes = opened(t).draw(), inside = name => { const all = []; const walk = node => Array.isArray(node) ? node.forEach(walk) : node?.props && (all.push(node), walk(node.props.children)); walk(nodes.find(node => node.props?.className === name)); return all; };
  assert.deepEqual(inside('team-settings-head').map(node => node.props.children).filter(text => typeof text === 'string'), ['运行方式与额度']);
  assert.ok(inside('team-settings-head').some(node => node.props.label === '关闭')); assert.ok(inside('team-pane-list').every(node => node.props.label !== '关闭'));
});

test('a click leads to a lead’s conversation, a member’s window, or for a stuck one the dialog that ends its task or waits', async t => {
  const task = (id, more) => ({ id: `dispatch:${id}`, seat: id, state: 'running', title: `Task ${id}`, startedAt: 1, endedAt: null, viewable: true, hidden: false, ...more });
  const items = [task('qa', { stuck: { since: Date.now() - 12.5 * 60_000, reason: 'silent', runId: 'r' } }), task('developer')];
  const f = await column(t, { info: teamInfo(false), agentUsage: { calls: [{ agent: 'Claude Code', provider: 'Anthropic', model: 'opus', items }] } }).ready();
  const windows = [], waits = [], dialog = () => f.draw().find(node => node.type === 'dialog');
  const press = async word => f.click(f.draw().find(node => node.type === 'button' && node.props.children === word));
  let answer = { ok: false, error: '停不下来' }, kept = false;
  window.agentrix.waitStuckRole = async (...args) => { waits.push(args); return answer; };
  window.addEventListener('agentrix:member-window', event => windows.push(event.detail.seat));
  await f.click(f.button('team-fold') && f.draw().find(node => node.props?.['aria-expanded'] === false && node.props.className === 'team-fold'));
  active.shown.length = 0;
  await f.click(f.person('orchestrator')); await f.click(f.person('developer'));
  assert.deepEqual([active.shown, windows, dialog()], [[['p1', 't1']], ['developer'], undefined]);
  assert.equal(f.person('qa').props['aria-haspopup'], 'dialog');
  await f.click(f.person('qa'));
  assert.match(f.text(), /测试 卡住了.*Task qa.*12 分钟.*再等等.*结束这次任务/); assert.equal(windows.length, 1);
  dialog().props.onKeyDown({ key: 'Escape', stopPropagation: () => { kept = true; } });
  assert.equal(kept, true, 'Esc closes the dialog, not the column under it');
  await press('再等等');
  assert.match(f.text(), /停不下来/);
  answer = { ok: true };
  await press('再等等');
  assert.deepEqual([waits, dialog(), f.target.focused], [[['p1', 'r'], ['p1', 'r']], undefined, 1]);
});

const call = (...items) => ({ calls: [{ agent: 'Claude Code', provider: 'Anthropic', model: 'claude-opus-5-5', items }] });
const doing = (seat, state, more) => ({ id: `dispatch:${seat}:${state}`, seat, state, title: `Task ${seat}`, startedAt: 1, endedAt: null, ...more });
test('at work is who has an unfinished task in any conversation of the project, a copy under its own role, and the lead of the conversation in use alone', async t => {
  const f = await column(t, { info: teamInfo(false) }).ready(), ended = { endedAt: Date.now() };
  const working = (...items) => { f.terminals[1] = { id: 't2', cliActive: true, prompts: [], mainTurn: { state: 'working' }, agentUsage: call(...items) };
    return f.draw().filter(node => node.props?.person?.state === 'working').map(node => node.props.person.id).sort(); };
  assert.deepEqual(working(doing('developer', 'running'), doing('developer', 'starting'), doing('reviewer', 'reviewing', ended)), ['developer'], 'the other conversation’s lead is not this one');
  assert.deepEqual(working(doing('developer', 'done', ended), doing('reviewer', 'reviewing', ended)), []);
  assert.deepEqual(working(doing('developer/mobile#2', 'running', { baseSeat: 'developer', replica: 2 }),
    doing('developer/designer#2', 'running', { baseSeat: 'designer', replica: 2 })), ['designer', 'developer']);
  assert.deepEqual(working(doing('qa', 'running', { stuck: { since: 1, reason: 'silent', runId: 'r' } }),
    doing('designer', 'running', { awaiting: 'x' })), [], 'stuck or waiting for the owner is not at work');
  f.terminals[0] = { ...f.terminals[0], mainTurn: { state: 'working' }, codexActivity: 'working' };
  assert.deepEqual(working(), ['orchestrator']);
});

test('what main sends again draws neither the list nor the last line again; a new task draws the list alone', async t => {
  const f = await column(t, { info: teamInfo(false) }).ready();
  const draw = title => { f.terminals[0] = { ...structuredClone(f.terminals[0]), agentUsage: call(doing('qa', 'running', { title })) };
    const nodes = f.draw(); return ['TeamWorkList', 'FootLine'].map(name => nodes.find(node => node.type?.type?.name === name).props); };
  const changed = (now, before) => now.map((props, index) => Object.keys(props).filter(name => !Object.is(props[name], before[index][name])));
  const first = draw('a'), again = draw('a');
  assert.deepEqual(changed(again, first), [[], []]);
  assert.deepEqual(changed(draw('b'), again), [['work'], []]);
});

test('the column has no copy of the lead’s model, its prompts or the called models', async t => {
  const f = await column(t, { info: teamInfo(false), agentUsage: { model: 'claude-opus-5-5', ...call(doing('qa', 'running')) } }).ready();
  assert.doesNotMatch(f.text(), /Opus|调用的模型/);
  assert.ok(f.draw().every(node => !/activity-(main|calls|call-)/.test(node.props?.className ?? '')));
});

test('before the lead starts the settings say what their usage will show, and with which programs', t => {
  assert.doesNotMatch(opened(t).text(), /总指挥启动后/);
  const text = opened(t, { cliActive: false }).text();
  for (const name of ['总指挥启动后', 'Claude Code', 'Codex', 'Antigravity']) assert.ok(text.includes(name), name);
});

test('without conductor mode the lead stands alone in the column; a team that cannot be read is said so', async t => {
  const alone = await column(t, { info: { ...teamInfo(false), conductor: false } }).ready();
  assert.deepEqual(alone.draw().filter(node => node.props?.['data-person']).map(node => node.props['data-person']), ['orchestrator']);
  assert.match((await column(t, { info: null }).ready()).text(), /无法读取模型路由状态/);
});

// Both columns of one project on one page: the left tab, told whether the right column is open, and the column.
function columns(t, routingSeats) {
  const f = { open: true, terminals: [{ id: 't1', title: '终端 1', agent: 'claude', cliActive: true, prompts: [] }] };
  const { load, draw } = page(t, { routingSeats, onRouting: () => noop, onTeamClose: () => noop }, load => [
    React.createElement(load('src/features/agents/TeamDirectory.tsx').TeamDirectory, { key: 'left', project: { id: 'p1', terminals: f.terminals }, lead: f.terminals[0], previewOpen: false,
      columnOpen: f.open, onShowRoom: async () => true }),
    f.open && React.createElement(load('src/features/agents/TeamColumn.tsx').TeamColumn, { key: 'right', projectId: 'p1', terminal: f.terminals[0], terminals: f.terminals, onError: assert.fail })],
    { './MainModel': { useLeadSwitch: noop, useLeadWait: noop, useMainTurn: noop } });
  const find = test => draw().find(node => node.props && test(node.props)), press = node => { node.props.onClick({ currentTarget: {} }); draw(); };
  return Object.assign(f, { draw, press, row: id => find(props => props['data-person'] === id), fold: () => find(props => props.className === 'team-fold' && props['aria-expanded'] === false),
    card: name => find(props => props.className === 'team-member-main' && props['aria-label'].startsWith(name)), text: () => draw().filter(node => typeof node === 'string').join(''),
    cards: () => draw().filter(node => node.props?.className === 'team-member-main').length, ready: async () => { draw(); await settle(); draw(); } });
}

test('opening a member with a fresh handback, from either column, marks it read in both; its row keeps its place until another is opened', async t => {
  const f = columns(t, async () => ({ ...teamInfo(false), conductor: true })), ended = Date.now() + 1000;
  await f.ready();
  f.terminals[0] = { ...f.terminals[0], agentUsage: call(doing('developer', 'running'), doing('qa', 'done', { endedAt: ended }), doing('reviewer', 'done', { endedAt: ended })) };
  const unread = id => f.row(id)?.props.className.includes('is-unread');
  assert.deepEqual(['qa', 'reviewer', 'designer'].map(unread), [true, true, undefined]); assert.match(f.text(), /已交回：Task qa/);
  f.press(f.row('qa'));
  assert.deepEqual([unread('qa'), unread('reviewer')], [false, true], 'read, its row stays where it was pressed'); assert.doesNotMatch(f.text(), /已交回：Task qa/);
  f.press(f.row('developer'));
  assert.equal(f.row('qa'), undefined, 'then it stands by with the others');
  f.open = false;
  assert.doesNotMatch(f.card('测试').props['aria-label'], /有新回复/); assert.match(f.card('审查').props['aria-label'], /有新回复/);
  f.press(f.card('审查')); f.open = true;
  assert.equal(unread('reviewer'), undefined); assert.doesNotMatch(f.text(), /已交回/);
});

test('while the right column has only the line that the team cannot be read, the left lists the members; one of the two lists them, before and after', async t => {
  let answer = null, routed;
  const f = columns(t, async () => { if (!answer) throw new Error('unreadable'); return answer; });
  window.agentrix.onRouting = run => { routed = run; return noop; };
  f.draw();
  assert.deepEqual([f.cards(), f.row('orchestrator')], [0, undefined], 'not yet read: no list that goes again');
  await f.ready();
  assert.match(f.text(), /无法读取模型路由状态/); assert.equal(f.cards(), 1, 'whom it knows of: the lead, and nobody is hidden');
  answer = { ...teamInfo(false), conductor: true }; routed(); await f.ready();
  assert.equal(f.cards(), 0); assert.ok(f.row('orchestrator'));
  answer = null; routed(); await f.ready();
  assert.equal(f.cards(), 0, 'a later read that fails leaves the right column its list'); assert.ok(f.row('orchestrator'));
  f.open = false; f.draw(); f.open = true; await f.ready();
  assert.match(f.text(), /无法读取模型路由状态/); assert.ok(f.cards() > 1, 'opened anew it has none: the left has the team last read');
  f.terminals = [{ ...f.terminals[0], id: 't2' }]; await f.ready();
  assert.match(f.text(), /无法读取模型路由状态/); assert.ok(f.cards() > 1, 'of another conversation, the team last read');
});
