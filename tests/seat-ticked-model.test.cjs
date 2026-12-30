// The model list says whether a role follows its family's newest release or keeps one release, and the ticked row changes nothing.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const React = require('react');
const { rendererLoader } = require('./helpers/hook-harness.cjs');
const team = require('./fixtures/team-seats.json');
const { roleKind, roleLocks } = require('../electron/features/routing/role-rules.mjs');
const modelSeats = require('../electron/features/routing/model-seats.cjs');
const seats = require('../src/features/agents/routing-seats.ts');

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

const CLAUDE = { efforts: ['low', 'medium', 'high', 'max'], listed: true };
const catalog = modelSeats.catalog({ claude: true, codex: true }, [{ model: 'claude-opus-5-5', alias: 'opus', ...CLAUDE }, { model: 'claude-opus-5-1', ...CLAUDE },
  { model: 'claude-sonnet-5-5', alias: 'sonnet', ...CLAUDE }, { model: 'gpt-6.2-sol', efforts: ['low', 'high'], listed: true }]);
function open(t, roles) {
  const config = { conductor: true, roles }, saves = [];
  let info = { seats: team.seats, roles: team.roles.map(shipped), lead: 'orchestrator', authors: ['developer'], leadAgent: 'claude', leads: {}, fresh: [], defaults: team.defaults,
    template: { roles: {} }, config, effective: { ...team.defaults, ...roles }, current: null, currentRoles: null, catalog, installed: { claude: true, codex: true }, issues: [],
    routing: { layer: 'file', state: 'trusted', remote: false, path: '.agentrix/routing.json', digest: 'one', actions: [] } };
  const api = { routingSeats: async () => info, onRouting: () => () => {}, saveRouting: async (...args) => {
    saves.push(args[2].roles); info = { ...info, config: args[2], routing: { ...info.routing, digest: 'two' } }; return { ok: true, digest: 'two' };
  } };
  const { all, heard } = page(t, api, { info, projectId: 'p1', terminalId: 't1', onClose() {}, onError: assert.fail });
  const find = (name, value) => all().find(node => value === undefined ? node.props[name] !== undefined : node.props[name] === value);
  const press = (name, value) => find(name, value).props.onClick({ detail: 0 });
  return { saves, find, press, words: (name, value) => wordsOf(find(name, value)), clean: () => find('data-save').props.disabled,
    ticked: () => all().filter(node => node.props['data-assign'] && node.props['aria-checked']).map(node => node.props['data-assign']),
    listed: () => all().filter(node => node.props['data-assign']).map(node => node.props['data-assign']),
    type: text => { press('data-custom'); find('data-custom-input').props.onChange({ target: { value: text } }); press('data-custom-apply'); },
    drop: (model, slot) => {
      if (!find('data-chip', model)) press('data-palette-toggle');
      find('data-chip', model).props.onPointerDown({ button: 0, clientX: 0, clientY: 0 });
      heard.pointermove({ clientX: 50, clientY: 50 });
      globalThis.document.elementFromPoint = () => ({ closest: () => ({ dataset: { slot } }) });
      heard.pointerup({ clientX: 50, clientY: 50 });
    },
    save: async () => { press('data-save'); await settle(); } };
}

test('a role that follows the newest Opus has that row ticked, with today’s release in it; the fixed releases stand below', t => {
  const h = open(t, { qa: { model: 'opus', effort: 'high' } });
  h.press('data-pick', 'qa');
  assert.deepEqual(h.listed(), ['opus', 'claude-opus-5-5', 'sonnet', 'claude-sonnet-5-5', 'haiku', 'gpt-6.2-sol'], 'one more row per family, the older releases stay folded');
  assert.deepEqual(h.ticked(), ['opus']);
  assert.match(h.words('data-assign', 'opus'), /^Opus 最新版（现为 Opus 5\.5）当前$/);
  assert.equal(h.words('data-assign', 'claude-opus-5-5'), 'Opus 5.5');
  assert.equal(h.words('data-assign', 'haiku'), 'Haiku', 'no release of it is listed to name');
  assert.equal(h.find('data-assign', 'opus').props.tabIndex, 0, 'the keyboard starts on the ticked row');
});

test('the ticked row, pressed or dropped on the role, changes nothing', t => {
  const h = open(t, { qa: { model: 'opus', effort: 'high' }, architect: { model: 'claude-opus-5-5', effort: 'high' } });
  for (const [id, model] of [['qa', 'opus'], ['architect', 'claude-opus-5-5']]) {
    h.press('data-pick', id); h.press('data-assign', model);
    assert.deepEqual([h.clean(), h.ticked()], [true, [model]]);
    h.drop('claude-opus-5-5', id);
    assert.equal(h.clean(), true, `${id}: the release it shows already`);
  }
});

test('a fixed release keeps the role on it, the newest row lets it follow again, both with the depth it has now', async t => {
  const h = open(t, { qa: { model: 'opus', effort: 'high' } });
  h.press('data-pick', 'qa'); h.press('data-pop-effort', 'low'); h.press('data-assign', 'claude-opus-5-5');
  assert.deepEqual(h.ticked(), ['claude-opus-5-5']);
  await h.save();
  h.press('data-assign', 'opus');
  assert.match(h.words('className', 'seats-notice'), /换成 Opus 最新版（现为 Opus 5\.5）/);
  await h.save();
  assert.deepEqual(h.saves.map(({ qa }) => [qa.model, qa.effort]), [['claude-opus-5-5', 'low'], ['opus', 'low']]);
});

test('a typed release still keeps the role on it', async t => {
  const h = open(t, { qa: { model: 'opus', effort: 'high' } });
  h.press('data-pick', 'qa'); h.type('claude-opus-5-5'); await h.save();
  assert.equal(h.saves[0].qa.model, 'claude-opus-5-5');
});

test('the batch window offers both ways too, and its preview tells them apart', async t => {
  const h = open(t, { qa: { model: 'opus', effort: 'high' }, architect: { model: 'claude-opus-5-5', effort: 'high' } });
  const choose = model => { h.press('data-batch-model'); h.press('data-assign', model); };
  h.press('data-team-select');
  for (const id of ['qa', 'architect']) h.find('data-select-role', id).props.onChange({ nativeEvent: {} });
  choose('opus');
  assert.equal(h.find('data-batch-change', 'qa'), undefined, 'it follows already');
  assert.match(h.words('data-batch-change', 'architect'), /Opus 5\.5 · 高 → Opus 最新版（现为 Opus 5\.5） · 高$/);
  choose('claude-opus-5-5');
  assert.equal(h.find('data-batch-change', 'architect'), undefined);
  assert.match(h.words('data-batch-change', 'qa'), /Opus 最新版（现为 Opus 5\.5） · 高 → Opus 5\.5 · 高$/);
  h.press('data-batch-apply'); await h.save();
  assert.equal(h.saves[0].qa.model, 'claude-opus-5-5');
});

test('a list that shows a release for its alias leaves the alias alone when that release is picked again', () => {
  const map = { qa: { model: 'opus', effort: 'high' } };
  assert.deepEqual(seats.assignModel(map, 'qa', 'claude-opus-5-5', catalog), { ok: false, reason: 'same' });
  assert.equal(seats.assignModel(map, 'qa', 'claude-opus-5-1', catalog).map.qa.model, 'claude-opus-5-1');
});
