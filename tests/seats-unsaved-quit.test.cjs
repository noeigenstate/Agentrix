// A quit or an install the owner asked for waits for one answer about unsaved team changes, given in the team dialog or in the role editor open over it.
// The real dialog on the real preload and main's real guard; only the page and the windows of the system are stand-ins.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const React = require('react');
const { rendererLoader } = require('./helpers/hook-harness.cjs');
const { loadPreload } = require('./helpers/load-with-stubs.cjs');
const { stubGlobals } = require('./helpers/renderer-fixtures.cjs');
const { createEditorGuard } = require('../electron/features/files/editor-guard.cjs');
const { createCloseGuards } = require('../electron/app/terminal-lifecycle.cjs');
const { registerUpdatesIpc } = require('../electron/features/updates/ipc.cjs');
const { roleKind, roleLocks } = require('../electron/features/routing/role-rules.mjs');
const team = require('./fixtures/team-seats.json');

const relative = /^\.{1,2}\/(?!.*\.(?:json|css|mjs|cjs)$)/;
const settle = async () => { for (let turn = 0; turn < 40; turn++) await null; };
const WORDS = '关闭会丢掉未保存的修改。';

// Draws `root` with each part keeping its own state while it shows; an effect is let go when its part leaves the page.
function page(t, api, root) {
  const places = new Map();
  let place, cursor, seen, effects, nodes, dirty;
  const same = (now, before) => now && before && now.length === before.length && now.every((value, index) => Object.is(value, before[index]));
  const slot = make => place.slots[cursor++] ??= make();
  const useEffect = (run, deps) => { const held = slot(() => ({})); if (!deps || !same(deps, held.deps)) { held.deps = deps; effects.push(() => { held.off?.(); held.off = run(); }); } };
  const useMemo = (make, deps) => { const held = slot(() => ({})); if (!same(deps, held.deps)) Object.assign(held, { value: make(), deps }); return held.value; };
  const hooks = { ...React, useEffect, useLayoutEffect: useEffect, useMemo, useCallback: (run, deps) => useMemo(() => run, deps), useRef: initial => slot(() => ({ current: initial })),
    useId: () => 'id', useSyncExternalStore: (_subscribe, read) => read(), useState(initial) {
      const held = slot(() => ({ value: typeof initial === 'function' ? initial() : initial }));
      return [held.value, next => { const value = typeof next === 'function' ? next(held.value) : next; if (!Object.is(value, held.value)) { held.value = value; dirty = true; } }];
    } };
  const visit = (node, where) => {
    if (Array.isArray(node)) return node.forEach((child, index) => visit(child, `${where}/${child?.key ?? index}`));
    if (typeof node === 'string') return nodes.push(node);
    if (!node?.props) return;
    const type = node.type?.type ?? node.type, key = `${where}/${type.name ?? String(type)}`;
    nodes.push(node);
    if (typeof type !== 'function') return visit(node.props.children, key);
    seen.add(key);
    if (!places.has(key)) places.set(key, { slots: [] });
    place = places.get(key); cursor = 0;
    visit(type(node.props), key);
  };
  const unload = new Set(), listen = { addEventListener: (name, run) => name === 'beforeunload' && unload.add(run), removeEventListener: (_name, run) => unload.delete(run) };
  stubGlobals(t, { window: { agentrix: api, innerWidth: 1280, innerHeight: 900, ...listen }, requestAnimationFrame: () => 1, cancelAnimationFrame() {},
    document: { activeElement: null, documentElement: { dataset: {}, lang: '' }, ...listen } });
  const load = rendererLoader({ react: hooks, 'react-dom': { createPortal: node => node }, '@phosphor-icons/react': new Proxy({}, { get: () => () => null }),
    './useProjectReorder': { useReorder: () => ({}) }, './TeamMemoryTab': { TeamMemoryTab: () => null }, './feed-parts': {}, './RoomTalk': {} }, relative);
  load('src/shared/i18n.ts').applyLanguage('zh');
  const draw = () => {
    do {
      dirty = false; seen = new Set(); effects = []; nodes = [];
      visit(root(load), '');
      for (const [key, { slots }] of places) if (!seen.has(key)) { places.delete(key); slots.forEach(held => typeof held.off === 'function' && held.off()); }
      effects.forEach(run => run());
    } while (dirty);
    return nodes;
  };
  // Whether the page lets its window go, as its own beforeunload has it.
  const unloads = () => { let held = false; unload.forEach(run => run({ preventDefault() { held = true; } })); return !held; };
  return { load, draw, unloads, find: (name, value) => draw().find(node => node.props?.[name] === value) };
}

const row = model => ({ model, label: model, family: 'claude', efforts: ['low', 'medium', 'high'], fast: false, fastReason: 'unsupported', rank: 3, available: true, listed: true });
const shipped = role => {
  const kind = roleKind(role.id, ['developer']);
  return { ...role, source: 'builtin', kind, enabled: true, fresh: false, defaultEnabled: true, defaultFresh: false, locked: roleLocks(kind, 'builtin') };
};
const own = { id: 'x-writer-1', name: '写手', duty: '写', detail: '', outputs: '', source: 'custom', locked: [], kind: 'member', enabled: true, fresh: false,
  defaultEnabled: true, defaultFresh: false };
const seat = { model: 'opus', effort: 'high' }, seats = Object.fromEntries(team.seats.map(id => [id, seat]));
const roles = { ...seats, 'x-writer-1': { name: '写手', definition: { description: '写文档', access: 'read' }, enabled: true, ...seat } };
const info = { seats: [...team.seats, own.id], roles: [...team.roles.map(shipped), own], lead: 'orchestrator', authors: ['developer'], leadAgent: 'claude', leads: {}, fresh: [],
  defaults: seats, template: { roles: {} }, config: { conductor: true, roles }, effective: seats, current: null, currentRoles: null,
  routing: { layer: 'file', state: 'trusted', remote: false, path: '.agentrix/routing.json', digest: 'one', actions: [] },
  catalog: [row('opus'), row('sonnet')], installed: { claude: true, codex: true, agy: true }, issues: [] };

// The app with its team dialog open. `file`: a file with unsaved edits is open too, and how its question is answered. `boxes`: a terminal runs, and which button
// each question about it gets.
function open(t, { file, boxes, getState } = {}) {
  const f = { open: true, asked: [], shown: 0, quits: 0, installs: 0 }, live = boxes ? [['t1', { status: 'running' }]] : [], main = new Map(), handlers = new Map(), heard = {};
  let seq = 0, bridge;
  const guard = createEditorGuard({ getWindow: () => ({ isDestroyed: () => false }), showWindow: () => { f.shown++; }, randomUUID: () => `id-${++seq}`, dialog: {}, t: text => text,
    send(channel, id) {
      if (id !== null) f.asked.push(channel);
      if (channel === 'editor:request-close') main.get('editor:close-result')(id, file.answer); else heard[channel]?.({}, id);
    } });
  guard.registerEditorIpc({ handle() {}, listen: (channel, run) => main.set(channel, run) });
  if (file) main.get('editor:dirty')(true, 'p1', 'a.txt');
  loadPreload('electron/preload.cjs', { webUtils: {}, contextBridge: { exposeInMainWorld: (_name, value) => { bridge = value; } }, ipcRenderer: { invoke: () => new Promise(() => {}),
    on: (channel, run) => { heard[channel] = run; }, removeListener: channel => { delete heard[channel]; }, send: (channel, ...args) => main.get(channel)?.(...args) } });
  const api = { ...bridge, routingSeats: async () => info, onRouting: () => () => {}, saveRouting: async () => ({ ok: true, digest: 'two' }), ...(getState && { getState }) };
  const drawn = page(t, api, load => f.open && React.createElement(load('src/features/agents/SeatsDialog.tsx').SeatsDialog,
    { info, projectId: 'p1', terminalId: 't1', onClose() { f.open = false; }, onError: assert.fail }));
  const window = Object.assign(new EventEmitter(), { webContents: new EventEmitter(), isDestroyed: () => false,
    close() { if (drawn.unloads()) window.emit('closed'); else window.webContents.emit('will-prevent-unload'); } });
  const dialog = { showMessageBox: async () => ({ response: boxes.shift() }) };
  const wired = { getWindow: () => window, allowEditorClose: guard.allowEditorClose, allowTeamClose: guard.allowTeamClose, dialog, t: text => text, setQuitting() {} };
  const { requestQuit } = createCloseGuards({ ...wired, app: { quit: () => { f.quits++; } }, sessions: new Map(live), findProject() {} });
  registerUpdatesIpc({ ...wired, handle: (name, run) => handlers.set(name, run), liveTerminalCount: () => live.length,
    updateManager: { assertCanInstall() {}, cancelInstall() {}, install: async ready => { f.installs++; ready(); } } });
  const press = (name, value) => drawn.find(name, value).props.onClick({ detail: 0, currentTarget: { focus() {}, getBoundingClientRect: () => ({ left: 0, top: 0, bottom: 0 }) } });
  const said = text => drawn.draw().find(node => node.props?.onClick && node.props.children === text);
  return Object.assign(f, { ...drawn, drafts: () => drawn.load('src/features/agents/seats-draft.ts'), press, said, guard, main, requestQuit, install: () => handlers.get('updates:install')(),
    asks: () => drawn.draw().filter(node => node === WORDS).length,
    changeModel() { press('data-pick', 'developer'); press('data-assign', 'sonnet'); drawn.draw(); },
    model: () => drawn.find('data-pick', 'developer').props.title,
    editRole() {
      press('data-routing-tab', 'library'); press('data-edit-role', own.id);
      drawn.find('data-role-text', 'name').props.onChange({ target: { value: '写手二号' } }); drawn.draw();
    } });
}

test('with nothing changed in the team dialog a quit and an install ask nothing', async t => {
  const f = open(t); f.draw();
  assert.deepEqual([await f.requestQuit(), await f.install(), f.quits, f.installs, f.asked, f.shown], [true, true, 1, 1, [], 0]);
});

for (const [name, go, done] of [['a quit', f => f.requestQuit(), f => f.quits], ['an install', f => f.install(), f => f.installs]]) {
  test(`${name} waits for the answer about an unsaved model, once and in the dialog’s words`, async t => {
    const f = open(t); f.changeModel();
    const kept = go(f); await settle();
    assert.deepEqual([f.asks(), f.asked, f.shown, done(f)], [1, ['team:request-close'], 1, 0]);
    assert.equal(f.find('data-save-close', true), undefined, 'the two answers of the question only');
    f.said('继续编辑').props.onClick(); f.draw();
    assert.deepEqual([await kept, done(f), f.open, f.asks()], [false, 0, true, 0]);
    assert.match(f.model(), /Sonnet/);
    const left = go(f); await settle(); f.said('放弃修改').props.onClick(); f.draw();
    assert.deepEqual([await left, done(f), f.open, f.asks()], [true, 1, true, 0], 'the dialog goes with the page, not before it');
  });

  test(`${name} the owner takes back at the terminal question leaves the dialog, its role editor and the changes, and the next one asks again`, async t => {
    for (const [edit, holds] of [[f => f.changeModel(), f => assert.match(f.model(), /Sonnet/)],
      [f => f.editRole(), f => assert.equal(f.find('data-role-text', 'name').props.value, '写手二号')]]) {
      const f = open(t, { boxes: [0, 1] }); edit(f);
      for (const [turn, goes] of [false, true].entries()) {
        const answer = go(f); await settle();
        assert.deepEqual([f.asks(), f.asked.length], [1, turn + 1]);
        f.said('放弃修改').props.onClick(); f.draw();
        assert.deepEqual([await answer, done(f), f.open, f.asks(), f.asked.length], [goes, Number(goes), true, 0, turn + 1]);
        holds(f);
      }
    }
  });
}

test('the question names every project with unsaved changes, and its discard says it drops them all', async t => {
  const names = { p1: '商店', p2: '官网', p3: '没改过' }, getState = async () => ({ ok: true, value: { projects: Object.entries(names).map(([id, name]) => ({ id, name, terminals: [] })) } });
  const asks = async (f, lost, word) => {
    const kept = f.requestQuit(); await settle(); f.draw(); await settle();
    assert.equal(f.find('className', 'seats-lost')?.props.children, lost); assert.ok(f.said(word), word);
    f.said('继续编辑').props.onClick(); f.draw(); assert.equal(await kept, false);
  };
  const f = open(t, { getState }); f.changeModel();
  await asks(f, '未保存的修改在：商店。', '放弃修改');
  f.drafts().projectDraft('p2').count(1);
  await asks(f, '未保存的修改在：商店、官网。', '放弃全部修改');
  f.press('data-scope', 'template'); f.changeModel();
  await asks(f, '未保存的修改在：商店、官网、我的默认模板。', '放弃全部修改');
  const other = open(t, { getState }); other.editRole(); other.drafts().projectDraft('p2').count(1);
  await asks(other, '未保存的修改在：商店、官网。', '放弃全部修改');
  const unread = open(t, { getState: async () => ({ ok: false }) }); unread.changeModel(); unread.drafts().projectDraft('p2').count(1);
  await asks(unread, undefined, '放弃全部修改');
});

test('changes in an open role editor are asked about in the editor, and stay when the owner goes on editing', async t => {
  const f = open(t); f.editRole();
  const kept = f.requestQuit(); await settle();
  assert.equal(f.asks(), 1);
  f.said('继续编辑').props.onClick(); f.draw();
  assert.deepEqual([await kept, f.asks(), f.find('data-role-text', 'name').props.value], [false, 0, '写手二号']);
  const left = f.requestQuit(); await settle(); f.said('放弃修改').props.onClick(); f.draw();
  assert.deepEqual([await left, f.quits, f.open], [true, 1, true]);
});

test('the role editor’s own question, open as the quit asks, goes with the answer; closing by hand still drops the changes', async t => {
  const f = open(t, { boxes: [0] }); f.editRole();
  f.said('取消').props.onClick();
  const kept = f.requestQuit(); await settle(); f.said('放弃修改').props.onClick(); f.draw();
  assert.deepEqual([await kept, f.asks(), f.find('data-role-text', 'name').props.value], [false, 0, '写手二号']);
  f.said('取消').props.onClick(); f.said('放弃修改').props.onClick();
  assert.equal(f.find('data-role-text', 'name'), undefined);
  f.press('data-routing-tab', 'team'); f.changeModel(); f.press('aria-label', '关闭'); f.press('data-discard', true); f.draw();
  assert.equal(f.open, false);
});

test('Escape and the cross answer the question with staying, and never drop the changes', async t => {
  const f = open(t); f.changeModel();
  const target = {}, escape = () => f.find('className', 'seats-dialog').props.onKeyDown({ key: 'Escape', stopPropagation() {} });
  const beside = () => f.find('className', 'seats-overlay').props.onMouseDown({ target, currentTarget: target });
  for (const stay of [escape, beside, () => f.press('aria-label', '关闭')]) {
    const kept = f.requestQuit(); await settle(); f.draw(); stay(); f.draw();
    assert.deepEqual([await kept, f.open, f.asks()], [false, true, 0]);
  }
});

test('an unsaved file is asked about first, then the team; a file kept open asks nothing more', async t => {
  const both = open(t, { file: { answer: true } }); both.changeModel();
  const left = both.requestQuit(); await settle(); both.said('放弃修改').props.onClick(); both.draw();
  assert.deepEqual([await left, both.asked], [true, ['editor:request-close', 'team:request-close']]);
  const stays = open(t, { file: { answer: false } }); stays.changeModel();
  assert.deepEqual([await stays.requestQuit(), stays.asked, stays.asks()], [false, ['editor:request-close'], 0]);
});

test('renaming, removing or a Git change, which ask about the open file, never ask about the team', async t => {
  const f = open(t); f.changeModel();
  assert.deepEqual([await f.guard.allowEditorClose(), f.asked], [true, []]);
});

test('the question gives up after the editor’s 60 seconds and goes from the window; the changes stay', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = open(t); f.changeModel();
  const pending = f.requestQuit(); await settle();
  t.mock.timers.tick(59_999); assert.equal(f.asks(), 1);
  t.mock.timers.tick(1);
  assert.deepEqual([await pending, f.asks(), f.open, f.quits], [false, 0, true, 0]);
  assert.match(f.model(), /Sonnet/);
});

test('a page that crashed or was loaded anew holds no quit, asked already or not', async t => {
  const f = open(t); f.changeModel();
  const pending = f.requestQuit(); await settle(); f.guard.resetEditor();
  assert.deepEqual([await pending, await f.requestQuit(), f.asked.length], [true, true, 1]);
});
