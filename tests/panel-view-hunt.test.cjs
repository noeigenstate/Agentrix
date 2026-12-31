// What the owner typed or asked for stays theirs: the words of a team memory form, the settings behind a file picker, the answer of a stuck member's action.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const React = require('react');
const { rendererLoader } = require('./helpers/hook-harness.cjs');
const { stubGlobals } = require('./helpers/renderer-fixtures.cjs');
const { settingsView } = require('./helpers/settings-view.cjs');
const team = require('./fixtures/team-seats.json');

const relative = /^\.{1,2}\/(?!.*\.(?:json|css|mjs|cjs)$)/;
const NOW = 1_800_000_000_000;
const settle = async () => { for (let turn = 0; turn < 30; turn++) await null; };

// Draws a page whose components each keep their own state for as long as they are on it. draw() answers its elements.
function page(root, stands) {
  const places = new Map();
  let place, cursor, seen, effects, nodes;
  const slot = make => place.slots[cursor++] ??= make();
  const same = (now, before) => now && before && now.length === before.length && now.every((value, index) => Object.is(value, before[index]));
  const useEffect = (run, deps) => { const held = slot(() => ({})); if (!same(deps, held.deps)) { held.deps = deps ?? []; if (!deps) held.deps = [{}]; effects.push(() => { held.off?.(); held.off = run(); }); } };
  const useMemo = (make, deps) => { const held = slot(() => ({})); if (!same(deps, held.deps)) Object.assign(held, { value: make(), deps }); return held.value; };
  const hooks = { ...React, useEffect, useLayoutEffect: useEffect, useMemo, useCallback: (run, deps) => useMemo(() => run, deps), useRef: initial => slot(() => ({ current: initial })),
    useId: () => 'id', useSyncExternalStore: (_subscribe, read) => read(), useState(initial) {
      const held = slot(() => ({ value: typeof initial === 'function' ? initial() : initial }));
      return [held.value, next => { const value = typeof next === 'function' ? next(held.value) : next; if (!Object.is(value, held.value)) { held.value = value; dirty = true; } }];
    } };
  let dirty = false;
  const visit = (node, where) => {
    if (Array.isArray(node)) return node.forEach((child, index) => visit(child, `${where}/${child?.key ?? index}`));
    if (!node?.props) return;
    const type = node.type?.type ?? node.type, key = `${where}/${type.name ?? String(type)}`;
    nodes.push(node);
    if (typeof type !== 'function') return visit(node.props.children, key);
    seen.add(key);
    if (!places.has(key)) places.set(key, { slots: [] });
    place = places.get(key); cursor = 0;
    visit(type(node.props), key);
  };
  const leave = held => held.slots.forEach(each => typeof each.off === 'function' && each.off());
  const load = rendererLoader({ ...stands, react: hooks }, relative);
  const draw = () => {
    do {
      dirty = false; seen = new Set(); effects = []; nodes = [];
      visit(root(load), '');
      for (const [key, held] of places) if (!seen.has(key)) { places.delete(key); leave(held); }
      effects.forEach(run => run());
    } while (dirty);
    return nodes;
  };
  const find = (name, value) => draw().find(node => value === undefined ? node.props[name] !== undefined : node.props[name] === value);
  return { draw, find, press: (name, value) => find(name, value).props.onClick(), dispose: () => places.forEach(leave) };
}
const icons = new Proxy({}, { get: () => () => null });
const document = { documentElement: { dataset: {}, lang: '' }, activeElement: null, getElementById: () => null, addEventListener() {}, removeEventListener() {} };

test('giving up on a picture in the file picker leaves the settings open; Esc still closes them', t => {
  const { render } = settingsView(t), closed = [], dialog = {};
  const cancel = target => render({ settings: {}, initialSection: 'general', close: () => closed.push(target), update() {} }).find(node => node.type === 'dialog')
    .props.onCancel({ target, currentTarget: dialog, preventDefault() {} });
  cancel({ type: 'file' }); assert.equal(closed.length, 0);
  cancel(dialog); assert.equal(closed.length, 1);
});

// The routing dialog on its 团队记忆 tab, with one rule and one waiting entry.
async function memoryTab(t, teamMemory = {}) {
  const rule = { id: 'r1', key: 'r1', version: 1, status: 'active', scopePaths: [], title: 'Rule', body: 'Body', createdAt: NOW, confirmedAt: NOW };
  const entry = { id: 'e1', key: 'e1', version: 1, kind: 'decision', state: 'verified', task_id: null, title: 'Entry', fields: { statement: 'S', reason: 'R' }, paths: [],
    author: { kind: 'role', seat: 'developer' }, created_at: NOW, anchors: [], events: [] };
  const routing = { state: 'trusted', remote: false, digest: 'd', actions: [] }, closed = [];
  const roles = team.roles.map(role => ({ ...role, source: 'builtin', kind: role.id === 'orchestrator' ? 'lead' : 'member', enabled: true, locked: [] }));
  const seats = Object.fromEntries(team.seats.map(id => [id, { model: 'claude-opus-5-6', effort: 'high' }]));
  const info = { seats: team.seats, roles, lead: 'orchestrator', conductor: true, defaults: seats, template: { roles: {} }, config: null, effective: seats, current: null, routing, catalog: [], installed: {}, issues: [] };
  const state = { info };
  stubGlobals(t, { document, window: { innerWidth: 900, innerHeight: 860, addEventListener() {}, removeEventListener() {}, agentrix: { teamMemory: {
    entries: async () => ({ available: true, entries: [entry] }), rules: async () => ({ available: true, rules: [rule] }), ...teamMemory } } } }, () => view.dispose());
  const view = page(load => React.createElement(load('src/features/agents/SeatsDialog.tsx').SeatsDialog, { info: state.info, projectId: 'p', terminalId: 't', onClose: () => closed.push(true), onError() {} }),
    { 'react-dom': { createPortal: node => node }, '@phosphor-icons/react': icons, './motion': { motionReduced: () => true, observeMotion: () => () => {} } });
  view.find('id', 'seats-memory-tab').props.onClick({}); await settle();
  const field = suffix => view.draw().find(node => node.props.id?.startsWith?.('tm-') && node.props.id.endsWith(suffix) && node.props.onChange);
  return { ...view, state, closed, field, type: (suffix, value) => field(suffix).props.onChange({ target: { value } }),
    scrim: () => { const overlay = view.find('className', 'seats-overlay'); overlay.props.onMouseDown({ target: overlay, currentTarget: overlay }); } };
}

test('closing the routing dialog asks before the words typed for a rule are lost, and not over an untouched form', async t => {
  const view = await memoryTab(t);
  view.press('data-new-rule'); view.scrim();
  assert.equal(view.closed.length, 1, 'nothing typed: it closes');
  view.type('new-title', 'Never push'); view.scrim();
  assert.equal(view.closed.length, 1);
  view.press('data-keep'); assert.equal(view.field('new-title').props.value, 'Never push');
  view.scrim(); view.press('data-discard'); assert.equal(view.closed.length, 2);
  view.press('data-cancel'); view.scrim(); assert.equal(view.closed.length, 3, 'given up in the form: nothing left to ask about');
});

test('a form left for another keeps its words until it is given up or its target is settled', async t => {
  const revoked = [], view = await memoryTab(t, { revokeRule: async (_project, input) => { revoked.push(input); return { available: true }; } });
  view.press('data-toggle');
  view.press('data-new-rule'); view.type('new-title', 'Never push');
  view.press('data-action', 'invalidate'); view.type('e1', 'Outdated');
  view.press('data-new-rule'); assert.equal(view.field('new-title').props.value, 'Never push');
  view.press('data-cancel');
  view.press('data-action', 'invalidate'); assert.equal(view.field('e1').props.value, 'Outdated');
  view.press('data-cancel'); view.press('data-action', 'invalidate'); assert.equal(view.field('e1').props.value, '');
  view.press('data-cancel'); view.press('data-action', 'edit'); view.type('r1-title', 'New title');
  view.press('data-action', 'invalidate'); view.press('data-action', 'revoke'); view.type('reason-r1', 'Old');
  view.find('data-form', 'revoke').props.onSubmit({ preventDefault() {} }); await settle();
  assert.equal(revoked.length, 1);
  view.scrim(); assert.equal(view.closed.length, 1, 'the edit of a rule that is gone is not asked about');
});

test('a routing file that waits for review takes the place of the memory tab without its typed words', async t => {
  const view = await memoryTab(t), { info } = view.state, review = state => { view.state.info = { ...info, routing: { ...info.routing, state } }; view.draw(); };
  view.press('data-new-rule'); view.type('new-title', 'Never push');
  review('pending'); assert.equal(view.field('new-title'), undefined);
  review('trusted'); assert.equal(view.field('new-title').props.value, 'Never push');
});

// The member list with one member whose run is stuck until `unstick`.
function stuckMember(t, stopAndResume) {
  const item = { id: 'dispatch:r', title: 'Task', seat: 'x-qa', state: 'running', startedAt: NOW - 900_000, endedAt: null };
  const state = { stuck: { since: NOW - 600_000, reason: 'silent', runId: 'r' } };
  const info = { roles: [{ id: 'lead', name: 'Lead' }, { id: 'x-qa', name: 'QA', source: 'custom' }], lead: 'lead', catalog: [], routing: {} };
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout', 'Date'], now: NOW });
  stubGlobals(t, { document, window: { innerWidth: 900, innerHeight: 860, addEventListener() {}, removeEventListener() {},
    agentrix: { routingSeats: async () => info, onRouting: () => () => {}, room: { stopAndResume } } } }, () => view.dispose());
  const project = () => ({ id: 'p', name: 'P', terminals: [{ id: 't', agent: 'claude', prompts: [], agentUsage: {
    calls: [{ agent: 'claude', model: 'claude-opus-5-6', items: [{ ...item, ...state.stuck && { stuck: state.stuck } }] }] } }] });
  const view = page(load => { const work = project(); return React.createElement(load('src/features/agents/TeamDirectory.tsx').TeamDirectory, { project: work, lead: work.terminals[0], previewOpen: false, onShowRoom: async () => true }); },
    { '@phosphor-icons/react': icons, './held-turns.ts': { showModalHeld() {} }, './useRunView.ts': { useRunView: () => ({ view: null }) } });
  const dialog = () => view.find('className', 'settings-dialog stuck-dialog');
  const open = () => view.draw().find(node => node.props.className === 'team-member-main' && node.props.onClick && /卡住了|Stuck/.test(node.props['aria-label'])).props.onClick({ currentTarget: { focus() {} } });
  return { ...view, state, dialog, open };
}

test('a stuck member’s dialog stays for the answer of its own action, which had stopped the run before it failed', async t => {
  const answer = Promise.withResolvers(), view = stuckMember(t, () => answer.promise);
  view.draw(); await settle(); view.open();
  view.find('className', 'button primary').props.onClick();
  view.state.stuck = null; view.draw();
  answer.resolve({ ok: false, error: 'no conversation to resume' }); await settle();
  assert.equal(view.find('className', 'form-error')?.props.children, 'no conversation to resume');
});

test('a dialog that went as its member was no longer stuck does not come back by itself', async t => {
  const view = stuckMember(t, async () => ({ ok: true })), { stuck } = view.state;
  view.draw(); await settle(); view.open(); assert.ok(view.dialog());
  view.state.stuck = null; assert.equal(view.dialog(), undefined);
  view.state.stuck = stuck; assert.equal(view.dialog(), undefined);
});
