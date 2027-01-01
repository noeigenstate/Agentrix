// The team editor and the cards beside it say what is saved and what runs: a model, depth, speed or Ultracode never changes without a word.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const React = require('react');
const { rendererLoader } = require('./helpers/hook-harness.cjs');
const team = require('./fixtures/team-seats.json');
const { roleKind, roleLocks } = require('../electron/features/routing/role-rules.mjs');
const seats = require('../src/features/agents/routing-seats.ts');

const relative = /^\.{1,2}\/(?!.*\.(?:json|css|mjs|cjs)$)/;
const icons = new Proxy({}, { get: () => () => null });
const settle = async () => { for (let turn = 0; turn < 20; turn++) await null; };

// What each component on the page drew last.
const drawnOf = new WeakMap();
// Draws a component whose parts each keep their own state while they show; draw() answers every element.
function page(t, api, root) {
  const places = new Map(), heard = {};
  let place, cursor, seen, effects, nodes, dirty;
  const slot = make => place.slots[cursor++] ??= make();
  const same = (now, before) => now && before && now.length === before.length && now.every((value, index) => Object.is(value, before[index]));
  const useEffect = (run, deps) => { const held = slot(() => ({})); if (!deps || !same(deps, held.deps)) { held.deps = deps; effects.push(() => { held.off?.(); held.off = run(); }); } };
  const useMemo = (make, deps) => { const held = slot(() => ({})); if (!same(deps, held.deps)) Object.assign(held, { value: make(), deps }); return held.value; };
  const hooks = { ...React, useEffect, useLayoutEffect: useEffect, useMemo, useCallback: (run, deps) => useMemo(() => run, deps), useRef: initial => slot(() => ({ current: initial })),
    useId: () => 'id', useSyncExternalStore: (_subscribe, read) => read(), useContext: () => ({ terminal: { cliActive: true } }), useState(initial) {
      const held = slot(() => ({ value: typeof initial === 'function' ? initial() : initial }));
      return [held.value, next => { const value = typeof next === 'function' ? next(held.value) : next; if (!Object.is(value, held.value)) { held.value = value; dirty = true; } }];
    } };
  const visit = (node, where) => {
    if (Array.isArray(node)) return node.forEach((child, index) => visit(child, `${where}/${child?.key ?? index}`));
    if (!node?.props) return;
    const type = node.type?.type ?? node.type, key = `${where}/${type.name ?? String(type)}`;
    nodes.push(node);
    if (typeof type !== 'function') return visit(node.props.children, key);
    seen.add(key);
    if (!places.has(key)) places.set(key, { slots: [] });
    place = places.get(key); cursor = 0;
    drawnOf.set(node, type(node.props));
    visit(drawnOf.get(node), key);
  };
  const before = { window: globalThis.window, document: globalThis.document, raf: globalThis.requestAnimationFrame, caf: globalThis.cancelAnimationFrame };
  const listen = { addEventListener: (type, run) => { heard[type] = run; }, removeEventListener() {} };
  globalThis.window = { agentrix: api, innerWidth: 1280, innerHeight: 900, ...listen };
  globalThis.document = { activeElement: null, documentElement: { dataset: {}, lang: '' }, elementFromPoint: () => null, addEventListener() {}, removeEventListener() {} };
  Object.assign(globalThis, { requestAnimationFrame: () => 1, cancelAnimationFrame() {} });
  const load = rendererLoader({ react: hooks, 'react-dom': { createPortal: node => node }, '@phosphor-icons/react': icons,
    './useProjectReorder': { useReorder: () => ({}) }, './TeamMemoryTab': { TeamMemoryTab: () => null }, './feed-parts': {}, './RoomTalk': {} }, relative);
  load('src/shared/i18n.ts').applyLanguage('zh');
  const draw = () => {
    do {
      dirty = false; seen = new Set(); effects = []; nodes = [];
      visit(root(load), '');
      for (const key of places.keys()) if (!seen.has(key)) places.delete(key);
      effects.forEach(run => run());
    } while (dirty);
    return nodes;
  };
  t.after(() => {
    for (const { slots } of places.values()) slots.forEach(held => typeof held.off === 'function' && held.off());
    Object.assign(globalThis, { window: before.window, document: before.document, requestAnimationFrame: before.raf, cancelAnimationFrame: before.caf });
  });
  const find = (name, value) => draw().find(node => node.props[name] === value);
  return { heard, draw, find, text: (name, value) => textOf(find(name, value)) };
}
const textOf = node => Array.isArray(node) ? node.map(textOf).join('') : typeof node === 'string' || typeof node === 'number' ? String(node)
  : node?.props ? textOf(drawnOf.has(node) ? drawnOf.get(node) : node.props.children) : '';

const row = (model, family, efforts, extra = {}) => ({ model, label: model, family, efforts, fast: false, fastReason: 'unsupported', rank: 3, available: true, listed: true, ...extra });
const CATALOG = [
  row('opus', 'claude', ['low', 'medium', 'high', 'max']), row('sonnet', 'claude', ['low', 'medium', 'high']),
  row('gpt-6.2-sol', 'codex', ['low', 'medium', 'high', 'xhigh'], { fast: true, ultrafast: true }), row('gpt-6.1-sol', 'codex', ['low', 'medium', 'high'], { fast: true }),
  row('gpt-5-old', 'codex', ['low', 'medium', 'high'], { listed: false, fast: true }),
];
const shipped = role => {
  const kind = roleKind(role.id, ['developer']);
  return { ...role, source: 'builtin', kind, enabled: true, fresh: false, defaultEnabled: true, defaultFresh: false, locked: roleLocks(kind, 'builtin') };
};
function teamInfo({ project = {}, template = {}, ...rest } = {}) {
  return { seats: team.seats, roles: team.roles.map(shipped), lead: 'orchestrator', authors: ['developer'], leadAgent: 'claude', leads: {}, fresh: [],
    defaults: team.defaults, template: { roles: template }, config: { roles: project }, effective: { ...team.defaults, ...project }, current: null, currentRoles: null,
    routing: { layer: 'file', state: 'trusted', remote: false, path: '.agentrix/routing.json', digest: 'one', actions: [] },
    catalog: CATALOG, installed: { claude: true, codex: true, agy: true }, issues: [], ...rest };
}
function dialog(t, info) {
  const saves = [];
  const api = { routingSeats: async () => info, onRouting: () => () => {}, saveRouting: async (...args) => { saves.push(args); return { ok: true, digest: 'two' }; } };
  const drawn = page(t, api, load => React.createElement(load('src/features/agents/SeatsDialog.tsx').SeatsDialog,
    { info, projectId: 'p1', terminalId: 't1', onClose() {}, onError: assert.fail }));
  const button = { getBoundingClientRect: () => ({ left: 100, top: 168, bottom: 200 }), focus() {} };
  const pick = (seat, model) => {
    drawn.find('data-pick', seat).props.onClick({ detail: 0, currentTarget: button });
    if (!drawn.find('data-assign', model)) drawn.find('data-picker-fold', 'codex').props.onClick();
    drawn.find('data-assign', model).props.onClick();
  };
  const drag = (from, model, onto) => {
    drawn.find('data-pick', from).props.onPointerDown({ button: 0, clientX: 0, clientY: 0 });
    drawn.heard.pointermove({ clientX: 50, clientY: 50 });
    globalThis.document.elementFromPoint = () => ({ closest: () => ({ dataset: { slot: onto } }) });
    drawn.heard.pointerup({ clientX: 50, clientY: 50 });
  };
  return { ...drawn, saves, pick, drag, button, notice: () => drawn.text('className', 'seats-notice'),
    mark: seat => { const card = drawn.find('data-seat', seat); return textOf(card).match(/不在最新列表|未安装|未登录|不支持/)?.[0] ?? ''; } };
}

test('a Codex role whose fast mode is off stays off on another Codex model', () => {
  const map = { developer: { model: 'gpt-6.2-sol', effort: 'high' } };
  assert.equal(seats.assignModel(map, 'developer', 'gpt-6.1-sol', CATALOG).map.developer.fast, false);
  assert.equal(seats.assignModel({ developer: { model: 'sonnet', effort: 'high' } }, 'developer', 'gpt-6.1-sol', CATALOG).map.developer.fast, true);
});

test('a model change says which depth, speed or Ultracode the new model did not take', t => {
  const h = dialog(t, teamInfo({ project: { orchestrator: { model: 'opus', effort: 'max', ultracode: true }, developer: { model: 'gpt-6.2-sol', effort: 'xhigh', fast: 'ultrafast' } } }));
  h.pick('developer', 'gpt-6.1-sol');
  assert.match(h.notice(), /不支持该强度：超高 → 高/);
  assert.match(h.notice(), /不能开极速：极速 → 快速/);
  h.pick('developer', 'sonnet');
  assert.match(h.notice(), /不支持快速：快速 → 普通/);
  h.pick('orchestrator', 'gpt-6.1-sol');
  assert.match(h.notice(), /最高 → 高.*Ultracode：开 → 关/);
  h.pick('architect', 'sonnet');
  assert.doesNotMatch(h.notice(), /→/, 'nothing was lost');
});

test('swapping the lead’s model away says its Ultracode is off', t => {
  const h = dialog(t, teamInfo({ project: { orchestrator: { model: 'opus', effort: 'high', ultracode: true }, developer: { model: 'gpt-6.1-sol', effort: 'high', fast: true } } }));
  h.drag('orchestrator', 'opus', 'developer');
  assert.match(h.notice(), /互换了模型.*Ultracode：开 → 关/);
});

test('the role editor says which depth and speed a picked model did not take', t => {
  const role = { ...shipped({ id: 'x-writer-1', name: '写手', duty: '写', detail: '', outputs: '' }), source: 'custom', locked: [], kind: 'member' };
  const drawn = page(t, {}, load => React.createElement(load('src/features/agents/RoleEditor.tsx').RoleEditor, { id: role.id, existing: role, roles: [...team.roles.map(shipped), role],
    taken: [role.id], catalog: CATALOG, models: team.defaults, close() {}, save() {},
    initial: { name: '写手', definition: { description: '写文档', access: 'read' }, model: 'gpt-6.2-sol', effort: 'xhigh', fast: true } }));
  drawn.find('label', '模型').props.onChange('sonnet');
  assert.match(drawn.text('data-role-adjusted', true), /超高 → 高.*快速 → 普通/);
});

test('the default template’s cards never carry the open project’s warnings', t => {
  const old = { model: 'gpt-5-old', effort: 'high' }, listed = { model: 'gpt-6.2-sol', effort: 'high' };
  const issues = [{ slot: 'developer', code: 'model-unlisted', family: 'codex', model: old.model }];
  const h = dialog(t, teamInfo({ project: { developer: old, qa: listed }, template: { developer: listed, qa: old }, issues }));
  assert.equal(h.mark('developer'), '不在最新列表');
  assert.equal(h.mark('qa'), '');
  h.find('data-scope', 'template').props.onClick();
  assert.equal(h.mark('developer'), '');
  assert.equal(h.mark('qa'), '不在最新列表');
});

test('a picked model its provider no longer lists says so on the card before it is saved', t => {
  const h = dialog(t, teamInfo());
  h.pick('developer', 'gpt-5-old');
  assert.equal(h.mark('developer'), '不在最新列表');
});

test('a save keeps what the window cannot show or read: a retired role of the template, a speed that is none', async t => {
  const researcher = { enabled: true, model: 'opus', effort: 'max' }, turbo = { model: 'gpt-6.2-sol', effort: 'high', fast: 'turbo' };
  const h = dialog(t, teamInfo({ project: { developer: turbo }, template: { researcher } }));
  h.pick('architect', 'sonnet');
  h.find('data-save', true).props.onClick(); await settle();
  assert.deepEqual(h.saves[0][2].roles.developer, turbo);
  h.find('data-scope', 'template').props.onClick();
  h.pick('architect', 'sonnet');
  h.find('data-save', true).props.onClick(); await settle();
  assert.equal(h.saves[1][0], 'template');
  assert.deepEqual(h.saves[1][2].roles.researcher, researcher);
});

const effort = (h, seat, depth) => {
  h.find('data-pick', seat).props.onClick({ detail: 0, currentTarget: h.button });
  h.find('data-pop-effort', depth).props.onClick();
  h.find('data-pick', seat).props.onClick({ detail: 0, currentTarget: h.button });
};

test('saving the template keeps the place of a retired role the open project does not list, also after a reorder', async t => {
  const order = ['qa', 'researcher', 'developer', 'product', 'architect', 'designer', 'reviewer'];
  const info = teamInfo({ template: { researcher: { enabled: true, model: 'opus', effort: 'max' } } });
  info.template.order = order;
  const h = dialog(t, info);
  h.find('data-scope', 'template').props.onClick();
  effort(h, 'developer', 'low');
  h.find('data-save', true).props.onClick(); await settle();
  assert.deepEqual(h.saves[0][2].order, order);
  const cleaned = (patch, listed) => seats.cleanDraft(info, { roles: { ...info.template.roles, ...patch }, order: listed }).order;
  const moved = ['developer', 'qa', 'product', 'architect', 'designer', 'reviewer'];
  assert.deepEqual(cleaned({}, moved), ['developer', 'qa', 'researcher', ...moved.slice(2)], 'the cards’ own order names no hidden role');
  assert.deepEqual(cleaned({ qa: { enabled: false } }, order), order.slice(1), 'its neighbour left the team');
  assert.equal(cleaned({ researcher: { enabled: false, model: 'opus', effort: 'max' } }, order).includes('researcher'), false);
});

test('a speed that is none stays through a depth or Ultracode change, and the owner’s own speed replaces it', async t => {
  const turbo = { model: 'gpt-6.2-sol', effort: 'high', fast: 'turbo' }, lead = { model: 'opus', effort: 'high', fast: 'turbo' };
  const h = dialog(t, teamInfo({ project: { developer: turbo, orchestrator: lead, qa: turbo } }));
  effort(h, 'developer', 'low');
  h.find('data-pick', 'orchestrator').props.onClick({ detail: 0, currentTarget: h.button });
  h.find('data-ultracode', 'orchestrator').props.onClick();
  h.find('data-pick', 'qa').props.onClick({ detail: 0, currentTarget: h.button });
  h.find('data-pop-fast', 'false').props.onClick();
  h.find('data-save', true).props.onClick(); await settle();
  const { roles } = h.saves[0][2];
  assert.deepEqual(roles.developer, { ...turbo, effort: 'low' });
  assert.deepEqual(roles.orchestrator, { ...lead, ultracode: true });
  assert.deepEqual(roles.qa, { model: 'gpt-6.2-sol', effort: 'high' });
});

test('a speed that is none moves with a swapped model and holds the save until a speed or a model is chosen', t => {
  const h = dialog(t, teamInfo({ project: { developer: { model: 'gpt-6.2-sol', effort: 'high', fast: 'turbo' }, qa: { model: 'sonnet', effort: 'low' } } }));
  h.drag('developer', 'gpt-6.2-sol', 'qa');
  assert.doesNotMatch(h.notice(), /→/, 'the swap changed no speed');
  assert.equal(h.find('data-save', true).props.disabled, true, 'main refuses it with another model');
  h.pick('qa', 'gpt-6.1-sol');
  assert.match(h.notice(), /速度：turbo → 普通/);
  assert.equal(h.find('data-save', true).props.disabled, false);
  h.pick('qa', 'gpt-6.2-sol');
  assert.equal(h.find('data-save', true).props.disabled, false, 'going back brings no unreadable speed');
});

test('a speed that is none can be set in the 更换 menu, also on a model or CLI without fast mode', async t => {
  const agy = row('gemini-3-pro', 'agy', ['low', 'high']), turbo = (model, fast = 'turbo') => ({ model, effort: 'high', fast });
  const h = dialog(t, teamInfo({ catalog: [...CATALOG, agy], project: { developer: turbo('sonnet'), qa: turbo('gpt-6.1-sol'), designer: turbo('gemini-3-pro'), architect: turbo('sonnet', false) } }));
  const open = seat => h.find('data-pick', seat).props.onClick({ detail: 0, currentTarget: h.button });
  const speeds = () => h.draw().filter(node => node.props['data-pop-fast']).map(node => [node.props['data-pop-fast'], node.props['aria-pressed']]);
  for (const seat of ['developer', 'designer']) {
    open(seat);
    assert.deepEqual(speeds(), [['false', false]], 'only off, and not chosen yet');
    h.find('data-pop-fast', 'false').props.onClick();
    assert.deepEqual(speeds(), [['false', true]], 'the pressed button stays, and the focus with it');
  }
  open('qa');
  assert.deepEqual(speeds(), [['false', false], ['true', false]]);
  h.find('data-pop-fast', 'true').props.onClick();
  open('architect');
  assert.deepEqual(speeds(), []);
  assert.equal(h.find('data-fast', 'architect').props.disabled, true, 'a readable speed keeps the switch');
  h.find('data-save', true).props.onClick(); await settle();
  const { roles } = h.saves[0][2];
  assert.deepEqual([roles.developer, roles.designer, roles.qa],
    [{ model: 'sonnet', effort: 'high' }, { model: 'gemini-3-pro', effort: 'high' }, turbo('gpt-6.1-sol', true)]);
});

test('a refused speed that is none is named, and only a real speed is called one the model lacks', t => {
  const h = dialog(t, teamInfo({ project: { developer: { model: 'gpt-6.2-sol', effort: 'high', fast: 'turbo' }, qa: { model: 'gpt-6.1-sol', effort: 'low' } } }));
  h.drag('developer', 'gpt-6.2-sol', 'qa');
  const said = h.text('role', 'alert');
  assert.match(said, /保存的速度“turbo”读不出来，请选择一个速度。/);
  assert.doesNotMatch(said, /不支持快速/);
  const map = { qa: { model: 'sonnet', effort: 'high', fast: true } };
  assert.equal(seats.firstRefusal(map, CATALOG).speed, undefined);
});

test('the role editor keeps a speed that is none through a depth change and lists it until another is chosen', t => {
  const role = { ...shipped({ id: 'x-writer-1', name: '写手', duty: '写', detail: '', outputs: '' }), source: 'custom', locked: [], kind: 'member' };
  const drawn = page(t, {}, load => React.createElement(load('src/features/agents/RoleEditor.tsx').RoleEditor, { id: role.id, existing: role, roles: [...team.roles.map(shipped), role],
    taken: [role.id], catalog: CATALOG, models: team.defaults, close() {}, save() {},
    initial: { name: '写手', definition: { description: '写文档', access: 'read' }, model: 'sonnet', effort: 'high', fast: 'turbo' } }));
  drawn.find('label', '强度').props.onChange('low');
  assert.equal(drawn.find('label', '快速').props.value, 'turbo');
  drawn.find('label', '快速').props.onChange('false');
  assert.equal(drawn.find('label', '快速'), undefined, 'the plain switch is back');
});

test('a copy made in the template takes the shipped text or the template’s own, never the project’s', async t => {
  const text = description => ({ description, access: 'read' }), own = { definition: text('ONLY-P'), definitionEnglish: text('ONLY-P') };
  const info = teamInfo({ project: { qa: { definition: text('ONLY-P') }, reviewer: { definition: text('ONLY-P') } }, template: { reviewer: { definition: text('模板') } } });
  // What main sends beside a definition the project replaced.
  const shippedText = { definition: text('出厂'), definitionEnglish: text('Shipped') };
  info.roles = info.roles.map(role => ['qa', 'reviewer'].includes(role.id) ? { ...role, ...own, shipped: shippedText } : role);
  const h = dialog(t, info);
  h.find('data-scope', 'template').props.onClick();
  h.find('data-routing-tab', 'library').props.onClick();
  for (const id of ['qa', 'reviewer']) {
    h.find('data-role-more', id).props.onClick({ detail: 0, currentTarget: h.button });
    h.find('data-spawn-same-role', id).props.onClick();
  }
  h.find('data-save', true).props.onClick(); await settle();
  const { roles } = h.saves[0][2];
  assert.deepEqual([roles['x-qa-1'].definition.description, roles['x-reviewer-1'].definition.description], ['出厂', '模板']);
  assert.equal(seats.draftRoles(info, info.config).find(role => role.id === 'qa').definition.description, 'ONLY-P', 'the project keeps its own');
});

test('going back to a model says which depth and Ultracode came back', t => {
  const h = dialog(t, teamInfo({ project: { orchestrator: { model: 'opus', effort: 'high', ultracode: true }, developer: { model: 'opus', effort: 'high' } } }));
  h.pick('developer', 'sonnet');
  effort(h, 'developer', 'low');
  h.pick('developer', 'opus');
  assert.match(h.notice(), /强度：低 → 高/);
  h.pick('orchestrator', 'sonnet'); h.pick('orchestrator', 'gpt-6.1-sol'); h.pick('orchestrator', 'opus');
  assert.match(h.notice(), /Ultracode：关 → 开/);
});

test('the settings beside the column say the lead’s Ultracode, ultrafast apart from fast, and no role a speed its model does not run', t => {
  const gpt = { model: 'gpt-6.2-sol', effort: 'high' };
  const info = teamInfo({ project: { orchestrator: { model: 'opus', effort: 'high', ultracode: true }, architect: { model: 'sonnet', effort: 'high', fast: true },
    developer: { ...gpt, fast: 'ultrafast' }, qa: { ...gpt, fast: true }, reviewer: { model: 'opus', effort: 'high', ultracode: true } } });
  info.config.conductor = true;
  const drawn = page(t, { routingSeats: async () => info }, load => React.createElement(load('src/features/agents/TeamSettings.tsx').TeamBody,
    { projectId: 'p1', info, busy: [], onError: assert.fail }));
  const settings = ['orchestrator', 'architect', 'developer', 'qa', 'reviewer'].map(id => drawn.find('data-edit-seat', id).props.title.split(' · ').slice(1).join(' · '));
  assert.deepEqual(settings, ['高 · Ultracode', '高', '高 · 极速', '高 · 快速', '高']);
});

test('a run’s window says when it runs at another speed, and an alias’s older release is no mismatch', t => {
  let runSettings;
  page(t, {}, load => { ({ runSettings } = load('src/features/agents/MemberWindow.tsx')); return null; }).draw();
  const run = (expected, call) => ({ item: { id: 'dispatch:1', state: 'done', expected }, call: { agent: 'Codex', effort: 'high', fast: false, ...call } });
  const info = teamInfo({ catalog: [...CATALOG, row('claude-opus-5-5', 'claude', ['high'])] });
  assert.match(runSettings(run({ model: 'gpt-6.2-sol', effort: 'high', fast: true }, { model: 'gpt-6.2-sol' }), info).gap, /快速.*普通/);
  assert.equal(runSettings(run({ model: 'gpt-6.2-sol', effort: 'high', fast: false }, { model: 'gpt-6.2-sol' }), info).gap, null);
  const older = run({ model: 'opus', effort: 'high', fast: false }, { agent: 'Claude Code', model: 'claude-opus-5-1' });
  assert.equal(runSettings(older, info).gap, null);
  assert.equal(seats.routeVerdict(older, info), 'match');
  assert.equal(seats.routeVerdict(run({ model: 'claude-opus-5-5', effort: 'high', fast: false }, { model: 'claude-opus-5-1' }), info), 'mismatch');
});
