// A save that stops the reply the lead is at says so before it, however the lead's settings were changed.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const React = require('react');
const { rendererLoader } = require('./helpers/hook-harness.cjs');
const team = require('./fixtures/team-seats.json');
const { roleKind, roleLocks } = require('../electron/features/routing/role-rules.mjs');

const relative = /^\.{1,2}\/(?!.*\.(?:json|css|mjs|cjs)$)/;
const settle = async () => { for (let turn = 0; turn < 20; turn++) await null; };
// Draws the dialog with every part's own state kept while it shows; answers each element drawn. heard: the window's own listeners.
function page(t, api, props) {
  const places = new Map(), heard = {}, before = { window: globalThis.window, document: globalThis.document, requestAnimationFrame: globalThis.requestAnimationFrame, cancelAnimationFrame: globalThis.cancelAnimationFrame };
  let place, cursor, seen, effects, nodes, dirty;
  const slot = make => place.slots[cursor++] ??= make();
  const useEffect = (run, deps) => {
    const held = slot(() => ({}));
    if (deps && held.deps?.every((value, index) => Object.is(value, deps[index]))) return;
    held.deps = deps; effects.push(() => { held.off?.(); held.off = run(); });
  };
  const hooks = { ...React, useEffect, useLayoutEffect: useEffect, useId: () => 'id', useRef: initial => slot(() => ({ current: initial })), useState(initial) {
    const held = slot(() => ({ value: typeof initial === 'function' ? initial() : initial }));
    return [held.value, next => { const value = typeof next === 'function' ? next(held.value) : next; if (!Object.is(value, held.value)) { held.value = value; dirty = true; } }];
  } };
  const visit = (node, where) => {
    if (Array.isArray(node)) return node.forEach((child, index) => visit(child, `${where}/${child?.key ?? index}`));
    if (!node?.props) return;
    nodes.push(node);
    const key = `${where}/${node.type.name ?? String(node.type)}`;
    if (typeof node.type !== 'function') return visit(node.props.children, key);
    seen.add(key);
    if (!places.has(key)) places.set(key, { slots: [] });
    place = places.get(key); cursor = 0;
    visit(node.type(node.props), key);
  };
  const listen = { addEventListener: (type, run) => { heard[type] = run; }, removeEventListener() {} };
  globalThis.window = { agentrix: api, innerWidth: 1280, innerHeight: 900, ...listen };
  globalThis.document = { activeElement: null, documentElement: { dataset: {}, lang: '' }, elementFromPoint: () => null, addEventListener() {}, removeEventListener() {} };
  Object.assign(globalThis, { requestAnimationFrame: () => 1, cancelAnimationFrame() {} });
  const load = rendererLoader({ react: hooks, 'react-dom': { createPortal: node => node }, '@phosphor-icons/react': new Proxy({}, { get: () => () => null }),
    './useProjectReorder': { useReorder: () => ({}) }, './TeamMemoryTab': { TeamMemoryTab: () => null } }, relative);
  load('src/shared/i18n.ts').applyLanguage('zh');
  const { SeatsDialog } = load('src/features/agents/SeatsDialog.tsx');
  const all = () => {
    do {
      dirty = false; seen = new Set(); effects = []; nodes = [];
      visit(React.createElement(SeatsDialog, props), '');
      for (const [key, { slots }] of places) if (!seen.has(key)) { places.delete(key); slots.forEach(held => held.off?.()); }
      effects.forEach(run => run());
    } while (dirty);
    return nodes;
  };
  t.after(() => { for (const { slots } of places.values()) slots.forEach(held => held.off?.()); Object.assign(globalThis, before); });
  return { all, heard };
}
const wordsOf = node => Array.isArray(node) ? node.map(wordsOf).join('') : ['string', 'number'].includes(typeof node) ? String(node) : wordsOf(node?.props?.children ?? []);
const shipped = role => {
  const kind = roleKind(role.id, ['developer']);
  return { ...role, source: 'builtin', kind, enabled: true, fresh: false, defaultEnabled: true, defaultFresh: false, locked: roleLocks(kind, 'builtin') };
};

const row = (model, family, more) => ({ model, label: model, family, efforts: ['low', 'medium', 'high'], fast: true, rank: 3, available: true, ...more });
const catalog = [row('opus', 'claude'), row('sonnet', 'claude'), row('gpt-6.2-sol', 'codex')];
const STOPS = '总指挥正在工作：保存对它的改动后，它现在的回复会立即停下。';
const workspace = state => ({ projects: [{ id: 'p1', terminals: [{ id: 't1', cliActive: true, nativeMode: 'claude-sdk', needsInput: null, mainTurn: { state } }] }] });

async function open(t, { state = 'working', project = true } = {}) {
  const roles = { orchestrator: { model: 'opus', effort: 'high' } }, listeners = new Set();
  let info = { seats: team.seats, roles: team.roles.map(shipped), lead: 'orchestrator', authors: ['developer'], leadAgent: 'claude', leads: {}, fresh: [], defaults: team.defaults,
    template: { conductor: true, roles }, config: project ? { conductor: true, roles } : null, effective: { ...team.defaults, ...roles }, current: null, currentRoles: null, catalog,
    installed: { claude: true, codex: true }, issues: [], savedDigests: { template: 'zero' },
    routing: { layer: 'file', state: 'trusted', remote: false, path: '.agentrix/routing.json', digest: 'one', actions: [] } };
  const api = { routingSeats: async () => info, onRouting: () => () => {}, getState: async () => ({ ok: true, value: workspace(state) }),
    onState: run => { listeners.add(run); return () => listeners.delete(run); },
    saveRouting: async (...args) => { info = { ...info, config: args[2], routing: { ...info.routing, digest: 'two' } }; return { ok: true, digest: 'two' }; } };
  const { all } = page(t, api, { info, projectId: 'p1', terminalId: 't1', onClose() {}, onError: assert.fail });
  const find = (name, value) => all().find(node => value === undefined ? node.props[name] !== undefined : node.props[name] === value);
  all(); await settle();
  return { find, press: (name, value) => find(name, value).props.onClick({ detail: 0 }), turn: next => listeners.forEach(run => run(workspace(next))),
    check: (name, value) => find(name, value).props.onChange({ target: { checked: true }, nativeEvent: {} }),
    notices: async () => { all(); await settle(); return all().filter(node => node.props['data-batch-lead-stop'] !== undefined).map(wordsOf); } };
}

test('another model, depth or speed of the working lead is told in its own panel until it is saved or taken back', async t => {
  for (const [name, value, back] of [['data-assign', 'sonnet', 'opus'], ['data-pop-effort', 'low', 'high'], ['data-fast', 'orchestrator', 'orchestrator']]) {
    const h = await open(t);
    assert.deepEqual(await h.notices(), []);
    h.press(name, value); assert.deepEqual(await h.notices(), [STOPS], name);
    h.press(name, back); assert.deepEqual(await h.notices(), [], `${name}: as it was`);
    h.press(name, value); h.press('data-save'); await settle();
    assert.deepEqual(await h.notices(), [], `${name}: saved`);
  }
});

test('the notice comes and goes with the lead’s work while the panel is open, and another role’s change has none', async t => {
  const h = await open(t, { state: 'complete' });
  h.press('data-pop-effort', 'low'); assert.deepEqual(await h.notices(), []);
  h.turn('working'); assert.deepEqual(await h.notices(), [STOPS]);
  h.press('data-pick', 'qa'); assert.deepEqual(await h.notices(), [STOPS], 'the save still changes the lead');
  h.turn('complete'); assert.deepEqual(await h.notices(), []);
  const other = await open(t);
  other.press('data-pick', 'qa'); other.press('data-assign', 'sonnet');
  assert.deepEqual(await other.notices(), []);
});

test('the batch window’s notice stays after Apply, until Save, and is said once', async t => {
  const h = await open(t);
  h.press('data-team-select'); h.check('data-select-role', 'qa'); h.check('data-batch-lead');
  assert.deepEqual(await h.notices(), [STOPS]);
  const low = () => h.find('data-batch-choice', 'low').props.onClick();
  low(); h.press('data-batch-apply');
  assert.equal(h.find('data-batch-models-box'), undefined);
  assert.deepEqual(await h.notices(), [STOPS]);
  h.turn('complete'); assert.deepEqual(await h.notices(), []);
  h.turn('working'); assert.deepEqual(await h.notices(), [STOPS]);
  h.press('data-team-select'); h.check('data-select-role', 'qa'); h.check('data-batch-lead');
  assert.deepEqual(await h.notices(), [STOPS]);
  h.press('data-save'); await settle();
  assert.deepEqual(await h.notices(), [STOPS], 'saved, and the lead is still among the picked');
  h.press('data-team-select'); assert.deepEqual(await h.notices(), []);
});

test('the template tells it only while the project runs with the template', async t => {
  for (const [project, told] of [[true, []], [false, [STOPS]]]) {
    const h = await open(t, { project });
    h.press('data-scope', 'template'); h.press('data-pop-effort', 'low');
    assert.deepEqual(await h.notices(), told);
  }
});
