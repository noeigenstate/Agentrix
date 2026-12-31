// Several team roles added or removed at once: one change of the draft, one save, one step back.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const React = require('react');
const { rendererLoader } = require('./helpers/hook-harness.cjs');
const { readCss, assertRule } = require('./helpers/css-rules.cjs');
const team = require('./fixtures/team-seats.json');
const { roleKind, roleLocks } = require('../electron/features/routing/role-rules.mjs');

const relative = /^\.{1,2}\/(?!.*\.(?:json|css|mjs|cjs)$)/;
const settle = async () => { for (let turn = 0; turn < 20; turn++) await null; };

// Draws the dialog with every part's own state kept while it shows; all() answers each element drawn.
function page(t, api, props, language) {
  const places = new Map(), before = { window: globalThis.window, document: globalThis.document };
  let place, cursor, seen, effects, nodes, dirty;
  const slot = make => place.slots[cursor++] ??= make();
  const useEffect = (run, deps) => {
    const held = slot(() => ({}));
    if (deps && held.deps?.every((value, index) => Object.is(value, deps[index]))) return;
    held.deps = deps; effects.push(() => { held.off?.(); held.off = run(); });
  };
  const hooks = { ...React, useEffect, useLayoutEffect: useEffect, useId: () => slot(() => String(places.size)), useRef: initial => slot(() => ({ current: initial })), useState(initial) {
    const held = slot(() => ({ value: typeof initial === 'function' ? initial() : initial }));
    return [held.value, next => {
      const value = typeof next === 'function' ? next(held.value) : next;
      if (!Object.is(value, held.value)) { held.value = value; dirty = true; }
    }];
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
  const listen = { addEventListener() {}, removeEventListener() {} };
  globalThis.window = { agentrix: api, innerWidth: 1280, innerHeight: 900, ...listen };
  globalThis.document = { activeElement: null, documentElement: { dataset: {}, lang: '' }, elementFromPoint: () => null, ...listen };
  const load = rendererLoader({ react: hooks, 'react-dom': { createPortal: node => node }, '@phosphor-icons/react': new Proxy({}, { get: () => () => null }),
    './useProjectReorder': { useReorder: () => ({}) }, './TeamMemoryTab': { TeamMemoryTab: () => null } }, relative);
  load('src/shared/i18n.ts').applyLanguage(language);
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
  return all;
}
const wordsOf = node => Array.isArray(node) ? node.map(wordsOf).join('') : ['string', 'number'].includes(typeof node) ? String(node) : wordsOf(node?.props?.children ?? []);

const shipped = (role, source = 'builtin') => {
  const kind = roleKind(role.id, ['developer']), on = source === 'builtin';
  return { ...role, source, kind, enabled: on, fresh: false, defaultEnabled: on, defaultFresh: false, locked: roleLocks(kind, source) };
};
const own = name => ({ from: 'developer', name, definition: { description: 'Builds.', access: 'scoped' } });

function open(t, { roles = {}, order, calls = [], reply, catalog = [], language = 'zh' } = {}) {
  const config = { conductor: true, roles, ...(order && { order }) }, saves = [], closed = [];
  let listener;
  let info = { seats: team.seats, roles: [...team.roles.map(role => shipped(role)), shipped({ id: 'docs', name: '文档', duty: '写文档', detail: '写文档', outputs: '' }, 'library')],
    lead: 'orchestrator', authors: ['developer'], leadAgent: 'claude', leads: {}, fresh: [], defaults: { ...team.defaults, docs: team.defaults.developer },
    template: { roles: {} }, config, effective: team.defaults, current: null, currentRoles: null, catalog, installed: { claude: true, codex: true }, issues: [],
    routing: { layer: 'file', state: 'trusted', remote: false, path: '.agentrix/routing.json', digest: 'one', actions: [] } };
  const workspace = { projects: [{ id: 'p1', terminals: [{ id: 't1', agentUsage: { calls: [{ items: calls }] } }] }] };
  const api = { routingSeats: async () => info, onRouting: run => { listener = run; return () => {}; }, getState: async () => ({ ok: true, value: workspace }), onState: () => () => {},
    saveRouting: async (...args) => {
      saves.push(args);
      if (reply) return reply;
      info = { ...info, config: args[2], routing: { ...info.routing, digest: 'two' } };
      return { ok: true, digest: 'two' };
    } };
  const all = page(t, api, { info, projectId: 'p1', terminalId: 't1', onClose: () => closed.push(true), onError: assert.fail }, language);
  const find = (name, value) => all().find(node => value === undefined ? node.props[name] !== undefined : node.props[name] === value);
  const press = (name, value) => find(name, value).props.onClick({ detail: 1 });
  const check = (name, id, shiftKey = false) => find(name, id).props.onChange({ nativeEvent: { shiftKey } });
  // The first node after one setting's own, so one of its parts.
  const within = (setting, name, value) => {
    const nodes = all();
    return nodes.slice(nodes.findIndex(node => node.props['data-batch-setting'] === setting)).find(node => value === undefined ? node.props[name] !== undefined : node.props[name] === value);
  };
  return { saves, closed, within, find, press, check, words: (name, value) => wordsOf(find(name, value)),
    cards: () => all().filter(node => node.type === 'article' && node.props['data-seat']).map(node => node.props['data-seat']),
    selected: () => all().filter(node => node.props['data-select-role'] && node.props.checked).map(node => node.props['data-select-role']),
    escape: () => find('className', 'seats-dialog').props.onKeyDown({ key: 'Escape', stopPropagation() {}, preventDefault() {} }),
    save: async () => { press('data-save'); await settle(); },
    // The team saved from elsewhere while the dialog is open.
    elsewhere: async (roles, digest = 'elsewhere') => { info = { ...info, config: { ...config, roles }, routing: { ...info.routing, digest } }; listener(); await settle(); all(); } };
}
const menuOf = (h, name, value) => h.find(name, value).props.onClick({ detail: 0, currentTarget: { focus() {}, getBoundingClientRect: () => ({ left: 0, top: 0, bottom: 0 }) } });
// One choice of a role's ⋯ menu.
const inMenu = (h, id, name, value = id) => { menuOf(h, 'data-role-more', id); h.press(name, value); };
const START = ['orchestrator', ...team.seats.filter(id => id !== 'orchestrator')];

test('ticked roles join in one change with their numbers, named in turn, and one save writes them all', async t => {
  const h = open(t, { order: ['qa', 'product', 'architect', 'developer', 'designer', 'reviewer'] });
  h.press('data-routing-tab', 'library');
  assert.equal(h.find('data-tick-role', 'orchestrator'), undefined);
  h.check('data-tick-role', 'developer'); h.check('data-tick-role', 'docs');
  h.find('data-count-role', 'developer').props.onChange({ target: { value: '3' } });
  h.find('data-count-role', 'docs').props.onChange({ target: { value: '2' } });
  assert.match(h.words('data-add-picked'), /^添加所选角色（5）$/);
  h.press('data-add-picked');
  assert.equal(h.find('data-tick-role', 'developer').props.checked, false);
  assert.match(h.words('data-batch-notice'), /已加入 5 个角色：开发 2、开发 3、开发 4、文档、文档 2/);
  assert.equal(h.saves.length, 0);
  await h.save();
  assert.equal(h.saves.length, 1, 'one save, so main tells the Orchestrator once');
  const [, , saved] = h.saves[0];
  assert.deepEqual(Object.keys(saved.roles).sort(), ['docs', 'x-developer-1', 'x-developer-2', 'x-developer-3', 'x-docs-1']);
  assert.deepEqual(saved.order.slice(3, 8), ['developer', 'x-developer-1', 'x-developer-2', 'x-developer-3', 'designer']);
  assert.equal(h.find('data-batch-notice'), undefined, 'what is saved is no draft to take back');
});

test('the library has no row for adding: the filter row’s counts give way to one button while roles are ticked, and it is read out', t => {
  const h = open(t), counts = /自定义 0 · 已启用 7/;
  h.press('data-routing-tab', 'library');
  const idle = () => { assert.equal(h.find('data-add-picked'), undefined); assert.match(h.words('data-library-add'), counts); };
  idle();
  assert.deepEqual(h.find('id', 'seats-library-panel').props.children.filter(Boolean).map(node => node.props.className), ['seats-library-tools', 'seats-library-grid']);
  assert.match(h.find('className', 'seats-batch-tick').props.title, /勾选角色并填份数/);
  h.check('data-tick-role', 'qa'); h.check('data-tick-role', 'docs');
  assert.equal(h.find('data-library-add').props.role, 'status');
  assert.equal(h.words('data-library-add'), '添加所选角色（2）', 'in place of the counts');
  h.check('data-tick-role', 'qa'); h.check('data-tick-role', 'docs'); idle();
  h.check('data-tick-role', 'qa'); h.press('data-add-picked');
  assert.equal(h.find('data-add-picked'), undefined, 'gone once the batch is added');
  assert.match(h.words('data-library-add'), /已启用 8/);
});

test('the filter row stays in view while a role is ticked, one the search hides too, and takes the same room either way', t => {
  const h = open(t), kept = () => h.find('className', 'seats-library-tools').props['data-kept'];
  h.press('data-routing-tab', 'library');
  assert.equal(kept(), undefined);
  h.check('data-tick-role', 'qa');
  h.find('type', 'search').props.onChange({ target: { value: '写文档' } });
  assert.equal(h.find('data-tick-role', 'qa'), undefined);
  assert.equal(kept(), true);
  h.press('data-add-picked');
  assert.equal(kept(), undefined);
  // The dialog's own library: 12px 14px 16px 20px inside, 8px under the row.
  assertRule(readCss('src/features/agents/seats-batch.css'), '.seats-library-tools[data-kept]',
    { position: 'sticky', background: 'var(--bg-app)', margin: '-12px -14px -8px -20px', padding: '12px 14px 8px 20px' });
});

test('a team file that still says fresh opens with nothing unsaved or marked, and the next save leaves it out', async t => {
  const h = open(t, { roles: { qa: { fresh: true }, docs: { enabled: true, fresh: true }, 'x-qa-1': { ...own('测试 2'), from: 'qa', fresh: false }, 'x-qa-2': { ...own('测试 3'), from: 'qa' } } });
  const page = () => h.words('className', 'seats-dialog');
  assert.match(h.words('data-routing-status'), /已保存/);
  assert.equal(h.find('data-save').props.disabled, true);
  assert.doesNotMatch(page(), /实例|已改/);
  const button = { getBoundingClientRect: () => ({ left: 0, top: 0, bottom: 0 }), focus() {} };
  h.find('data-pick', 'qa').props.onClick({ detail: 0, currentTarget: button });
  assert.ok(h.find('data-effort', 'qa')); assert.equal(h.find('data-fresh'), undefined);
  h.press('data-pick', 'x-qa-1'); inMenu(h, 'x-qa-1', 'data-spawn-same-role');
  h.press('data-routing-tab', 'library'); h.check('data-tick-role', 'qa'); h.press('data-add-picked');
  await h.save();
  assert.deepEqual(Object.keys(h.saves[0][2].roles).sort(), ['docs', 'x-qa-1', 'x-qa-2', 'x-qa-3', 'x-qa-4']);
  assert.doesNotMatch(JSON.stringify(h.saves[0][2]), /fresh/);
});

test('the number box stays in 1 to 20, and Escape lets go of the ticks before it closes the dialog', t => {
  const h = open(t);
  h.press('data-routing-tab', 'library');
  h.check('data-tick-role', 'qa');
  for (const [typed, count] of [['', 1], ['0', 1], ['2.7', 2], ['500', 20]]) {
    h.find('data-count-role', 'qa').props.onChange({ target: { value: typed } });
    assert.match(h.words('data-add-picked'), new RegExp(`（${count}）$`), typed);
  }
  let stopped = false;
  h.find('id', 'seats-library-panel').props.onKeyDown({ key: 'Escape', stopPropagation() { stopped = true; } });
  assert.deepEqual([stopped, h.find('data-tick-role', 'qa').props.checked], [true, false]);
});

test('members are picked by press, Shift and 全选, never the Orchestrator, and go only after one question that names them', async t => {
  const h = open(t, { roles: { 'x-a': own('甲'), 'x-b': own('乙') } });
  assert.equal(h.find('data-select-role'), undefined);
  h.press('data-team-select');
  assert.equal(h.find('data-select-role', 'orchestrator'), undefined);
  assert.equal(h.find('data-seat', 'qa').props.inert, true, 'a press on a card can only select it');
  h.check('data-select-role', 'product'); h.check('data-select-role', 'designer', true);
  assert.deepEqual(h.selected(), ['product', 'architect', 'designer']);
  h.press('data-select-all');
  assert.deepEqual(h.selected(), h.cards().filter(id => id !== 'orchestrator'));
  h.press('data-select-none');
  for (const id of ['x-a', 'x-b', 'qa']) h.check('data-select-role', id);
  h.press('data-batch-remove');
  assert.match(h.words('data-batch-deleted'), /甲、乙/); assert.match(h.words('data-batch-stopped'), /测试/);
  h.press('data-batch-cancel');
  assert.deepEqual([h.cards().length, h.selected().length], [START.length + 2, 3], 'given up: nothing goes, the selection stays');
  h.press('data-batch-remove'); h.press('data-batch-confirmed');
  assert.deepEqual(h.cards(), START.filter(id => id !== 'qa'));
  assert.equal(h.find('data-select-role'), undefined, 'the selection is over');
  await h.save();
  assert.deepEqual(h.saves.map(([, , config]) => config.roles), [{ qa: { enabled: false } }], 'own roles are deleted, a shipped one is only off');
});

test('Escape gives up the question, then the selection, then the dialog', t => {
  const h = open(t);
  h.press('data-team-select'); h.check('data-select-role', 'qa'); h.press('data-batch-remove');
  h.escape(); assert.equal(h.find('data-batch-confirm'), undefined); assert.deepEqual(h.selected(), ['qa']);
  h.escape(); assert.equal(h.find('data-select-role'), undefined); assert.equal(h.closed.length, 0);
  h.escape(); assert.equal(h.closed.length, 1);
});

test('the question names the roles at work and those with work not handed back, a copy’s run and all', async t => {
  const call = (seat, extra) => ({ id: seat, state: 'running', seat, endedAt: null, ...extra });
  const h = open(t, { roles: { 'x-a': own('甲') }, calls: [call('x-a#2', { baseSeat: 'x-a', replica: 2 }), call('qa', { awaiting: true }), call('product', { state: 'done', endedAt: 5 })] });
  h.press('data-team-select'); h.press('data-select-all'); h.press('data-batch-remove');
  h.find('data-batch-confirm'); await settle();
  assert.match(h.words('data-batch-busy'), /^(甲（正在工作）、测试（有任务还没交回）|测试（有任务还没交回）、甲（正在工作）)。/);
  h.press('data-batch-confirmed');
  assert.deepEqual(h.cards(), ['orchestrator'], 'as with a single removal, work in hand does not keep a role');
});

test('one step takes a whole batch back and keeps the changes made after it', async t => {
  const roles = { 'x-a': own('甲'), 'x-b': own('乙') }, order = ['x-b', 'product', 'architect', 'designer', 'developer', 'reviewer', 'qa', 'x-a'];
  const h = open(t, { roles, order }), before = h.cards();
  h.press('data-team-select'); h.press('data-select-all'); h.press('data-batch-remove'); h.press('data-batch-confirmed');
  h.press('data-batch-undo');
  assert.deepEqual(h.cards(), before);
  assert.equal(h.find('data-save').props.disabled, true, 'nothing is left to save');
  h.press('data-routing-tab', 'library');
  h.check('data-tick-role', 'developer'); h.check('data-tick-role', 'docs'); h.press('data-add-picked');
  inMenu(h, 'qa', 'data-toggle-role');
  h.press('data-batch-undo');
  await h.save();
  assert.deepEqual(h.saves[0][2].roles, { ...roles, qa: { enabled: false } });
});

test('a save main refuses keeps the whole batch in the draft with the reason, and it can still be taken back', async t => {
  const h = open(t, { reply: { ok: false, code: 'unwritable', message: 'disk full' } }), before = h.cards();
  h.press('data-team-select'); h.check('data-select-role', 'qa'); h.check('data-select-role', 'product'); h.press('data-batch-remove'); h.press('data-batch-confirmed');
  await h.save();
  assert.equal(h.saves.length, 1);
  assert.match(h.words('className', 'seats-notice'), /没有保存：./);
  assert.equal(h.cards().length, before.length - 2);
  assert.equal(h.find('data-save').props.disabled, false);
  h.press('data-batch-undo');
  assert.deepEqual(h.cards(), before);
});

const deep = ['low', 'medium', 'high', 'xhigh', 'max'], row = (model, family, more) => ({ model, label: model, family, efforts: deep, fast: false, rank: 3, available: true, ...more });
const catalog = [row('opus', 'claude', { fast: true }), row('sonnet', 'claude'), row('gpt-6.2-sol', 'codex', { efforts: deep.slice(0, 4), fast: true })];
const setting = (h, ...ids) => { h.press('data-team-select'); for (const id of ids) h.check('data-select-role', id); h.press('data-batch-models'); };

test('设置模型 tells who changes from what to what and who is skipped, and is one draft change, one step back and one save', async t => {
  const h = open(t, { catalog });
  h.press('data-team-select');
  assert.match(h.words('data-batch-hint'), /它们共用的模型设置/); assert.equal(h.find('data-batch-models').props.disabled, true);
  h.press('data-team-select'); setting(h, 'architect', 'designer', 'developer');
  assert.match(wordsOf(h.within('model', 'data-batch-now')), /不一致/); assert.match(wordsOf(h.within('effort', 'data-batch-now')), /现在：高/);
  assert.equal(h.find('data-batch-apply').props.disabled, true, 'every setting starts as kept');
  h.within('effort', 'data-batch-choice', 'max').props.onClick();
  assert.match(h.words('data-batch-skipped'), /开发（GPT-6\.2-Sol 不支持强度「最高」）/i);
  assert.match(h.words('data-batch-change', 'architect'), /^架构师Opus · 高 → Opus · 最高$/);
  assert.equal(h.find('data-batch-change', 'developer'), undefined);
  assert.match(h.words('data-batch-effect'), /照常做完手上的任务，新设置从下一次派活起生效/);
  h.press('data-batch-apply');
  assert.equal(h.find('data-batch-models-box'), undefined);
  assert.match(h.words('data-batch-notice'), /已改 2 个角色的模型设置：架构师、设计师/);
  h.press('data-batch-undo'); assert.equal(h.find('data-save').props.disabled, true);
  setting(h, 'architect', 'designer');
  h.press('data-batch-model'); h.press('data-assign', 'gpt-6.2-sol'); h.within('fast', 'data-batch-choice', 'true').props.onClick(); h.press('data-batch-apply');
  h.press('data-routing-tab', 'library'); inMenu(h, 'qa', 'data-toggle-role');
  assert.equal(h.saves.length, 0);
  await h.save();
  const seat = { model: 'gpt-6.2-sol', effort: 'high', fast: true };
  assert.deepEqual(h.saves.map(([, , config]) => config.roles), [{ architect: seat, designer: seat, qa: { enabled: false } }]);
});

test('a model whose fast mode is not known yet is said to be so in both places, never to have none', async t => {
  const h = open(t, { catalog: catalog.map(item => item.model === 'sonnet' ? { ...item, fastReason: 'unknown' } : item) });
  setting(h, 'architect', 'developer');
  h.press('data-batch-model'); h.press('data-assign', 'sonnet');
  assert.match(h.words('data-batch-skipped'), /开发（还不确定 Sonnet 是否支持快速）也关掉它们的快速/);
});

test('a skipped group has a button that says what it changes; pressed, only those roles change and the preview follows', async t => {
  const h = open(t, { catalog });
  setting(h, 'architect', 'designer', 'developer');
  h.press('data-batch-model'); h.press('data-assign', 'sonnet');
  assert.match(h.words('data-batch-skipped'), /开发（Sonnet 不能开快速）也关掉它们的快速/);
  assert.equal(h.find('data-batch-change', 'developer'), undefined);
  h.press('data-batch-fit', 'fast');
  assert.equal(h.find('data-batch-skipped'), undefined);
  assert.match(h.words('data-batch-change', 'developer'), /GPT-6\.2-Sol · 高 · 快速 → Sonnet · 高$/i);
  h.within('effort', 'data-batch-choice', 'max').props.onClick();
  assert.ok(h.find('data-batch-fit', 'fast'), 'another choice asks again');
  h.press('data-batch-model'); h.within('model', 'data-batch-keep').props.onClick();
  assert.match(h.words('data-batch-fit', 'effort'), /^改用该模型支持的最接近强度：最高 → 超高$/);
  h.press('data-batch-fit', 'effort'); h.press('data-batch-apply'); await h.save();
  assert.deepEqual(h.saves[0][2].roles.developer, { model: 'gpt-6.2-sol', effort: 'xhigh', fast: true });
});

test('the Orchestrator changes only when ticked by itself, with what it does to this conversation; Escape closes the list, then the selection', t => {
  const h = open(t, { catalog });
  setting(h, 'product');
  assert.equal(h.find('data-batch-lead').props.checked, false); assert.equal(h.find('data-batch-lead-note'), undefined);
  h.within('effort', 'data-batch-choice', 'low').props.onClick();
  assert.equal(h.find('data-batch-change', 'orchestrator'), undefined);
  h.find('data-batch-lead').props.onChange({ target: { checked: true } });
  assert.match(h.words('data-batch-lead-note'), /会影响这个对话/);
  h.within('ultracode', 'data-batch-choice', 'true').props.onClick();
  assert.match(h.words('data-batch-change', 'orchestrator'), /Opus · 高 → Opus · 低 · Ultracode/);
  const escape = () => h.find('data-batch-models-box').props.onKeyDown({ key: 'Escape', stopPropagation() {} });
  h.press('data-batch-model'); escape(); assert.equal(h.find('data-custom'), undefined); assert.ok(h.find('data-batch-models-box'));
  escape(); assert.deepEqual(h.selected(), ['product'], 'the form only hands the focus back to the bar'); h.escape(); assert.equal(h.find('data-batch-models-box'), undefined);
});

test('a typed-in model is refused or taken as in a single role’s menu, and the box reads in English', t => {
  const h = open(t, { catalog, language: 'en' });
  setting(h, 'architect', 'developer');
  h.press('data-batch-model'); h.press('data-custom');
  const type = text => { h.find('data-custom-input').props.onChange({ target: { value: text } }); h.press('data-custom-apply'); };
  type('bad name'); assert.match(h.words('data-custom-error'), /./);
  type('claude-new-9'); assert.equal(h.find('data-custom-input'), undefined);
  h.within('fast', 'data-batch-choice', 'false').props.onClick();
  assert.match(h.words('data-batch-change', 'developer'), /GPT-6\.2-Sol · high · Fast → claude-new-9 · high/i);
  h.within('model', 'data-batch-keep'); h.press('data-batch-model'); h.within('model', 'data-batch-keep').props.onClick();
  assert.doesNotMatch(h.words('data-batch-models-box'), /[\u4e00-\u9fff]/u);
});

test('roles at work are named beside when the new settings start', async t => {
  const h = open(t, { catalog, calls: [{ id: 'c', state: 'running', seat: 'architect', endedAt: null }] });
  setting(h, 'architect', 'qa'); h.within('effort', 'data-batch-choice', 'low').props.onClick(); await settle();
  assert.match(h.words('data-batch-effect'), /现在正在工作：架构师/);
});

const rename = (h, id, name) => { h.press('data-edit-role', id); const { initial, save } = h.find('initial').props; save(id, { ...initial, name }); };
const lone = (h, id, name, value) => { menuOf(h, 'data-pick', id); h.press(name, value); };

test('taking a batch back keeps a later rename, and a later value of the very setting it changed', async t => {
  const h = open(t, { catalog, roles: { 'x-a': own('甲'), 'x-b': own('乙') } });
  setting(h, 'x-a', 'x-b', 'architect'); h.within('effort', 'data-batch-choice', 'low').props.onClick(); h.press('data-batch-apply');
  h.press('data-routing-tab', 'library'); rename(h, 'x-a', '甲改名');
  h.press('data-routing-tab', 'team'); lone(h, 'x-b', 'data-pop-effort', 'xhigh');
  h.press('data-batch-undo'); assert.equal(h.find('data-undo-losses'), undefined);
  await h.save();
  const { roles } = h.saves[0][2];
  assert.deepEqual([roles['x-a'].name, roles['x-a'].model, roles['x-a'].effort], ['甲改名', undefined, undefined]);
  assert.deepEqual([roles['x-b'].model, roles['x-b'].effort, roles['x-b'].fast], ['gpt-6.2-sol', 'xhigh', true], 'the depth set later, on the model held before');
  assert.equal(roles.architect, undefined);
});

test('removed roles come back as they were and in their place, also after the rest was moved', t => {
  const roles = { 'x-a': own('甲'), 'x-b': own('乙') }, order = ['x-b', 'product', 'architect', 'x-a', 'designer', 'developer', 'reviewer', 'qa'], h = open(t, { roles, order });
  h.press('data-team-select'); for (const id of ['x-a', 'product']) h.check('data-select-role', id);
  h.press('data-batch-remove'); h.press('data-batch-confirmed');
  h.press('data-pick', 'qa'); inMenu(h, 'qa', 'data-move-role', '-1');
  h.press('data-batch-undo');
  assert.deepEqual(h.cards(), ['orchestrator', 'x-b', 'product', 'architect', 'x-a', 'designer', 'developer', 'qa', 'reviewer']);
});

test('taking added roles back asks first when it loses later changes, and names them', async t => {
  const h = open(t, { catalog });
  h.press('data-routing-tab', 'library'); h.check('data-tick-role', 'qa');
  h.find('data-count-role', 'qa').props.onChange({ target: { value: '2' } }); h.press('data-add-picked');
  rename(h, 'x-qa-1', '验收'); h.press('data-routing-tab', 'team'); lone(h, 'x-qa-1', 'data-pop-effort', 'low');
  h.press('data-batch-undo');
  assert.match(h.words('data-undo-losses'), /验收（名称、模型设置）/); assert.doesNotMatch(h.words('data-undo-losses'), /测试/);
  h.press('data-undo-keep');
  assert.ok(h.cards().includes('x-qa-1')); assert.equal(h.find('data-undo-losses'), undefined);
  h.press('data-batch-undo'); h.press('data-undo-confirmed');
  assert.deepEqual(h.cards(), START); assert.equal(h.find('data-save').props.disabled, true);
});

test('the question counts the deleted and those leaving the team apart, in its title and on its button', t => {
  const h = open(t, { roles: { 'x-a': own('甲'), 'x-b': own('乙'), 'x-c': own('丙') } });
  h.press('data-team-select'); for (const id of ['x-a', 'x-b', 'x-c', 'qa', 'product']) h.check('data-select-role', id);
  h.press('data-batch-remove');
  assert.equal(h.words('data-batch-confirmed'), '删除 3 个，移出团队 2 个'); assert.equal(h.words('id', 'seats-batch-title'), '删除 3 个，移出团队 2 个？');
});

test('more copies than the team holds are refused in the library, with how many still fit', t => {
  const h = open(t);
  h.press('data-routing-tab', 'library');
  for (const id of START.slice(1)) { h.check('data-tick-role', id); h.find('data-count-role', id).props.onChange({ target: { value: '20' } }); }
  const [, room] = /最多还能加 (\d+) 个/.exec(h.words('data-over-limit'));
  assert.equal(h.find('data-add-picked').props.disabled, true); assert.ok(room > 20 && room < 120, room);
  for (const id of START.slice(2)) h.check('data-tick-role', id);
  assert.equal(h.find('data-over-limit'), undefined); assert.equal(h.find('data-add-picked').props.disabled, false);
});

const claude = ['opus', 'sonnet', 'haiku'].map(model => ({ model, label: model, family: 'claude', efforts: ['low', 'high', 'max'], fast: false, rank: 3, available: true }));
const sonnetFor = (h, ...ids) => { setting(h, ...ids); h.press('data-batch-model'); h.press('data-assign', 'sonnet'); h.press('data-batch-apply'); };

test('once the version from elsewhere is taken, taking the batch back leaves that role alone, and the notice no longer names it', async t => {
  const opus = { model: 'opus', effort: 'max' }, theirs = { model: 'sonnet', effort: 'low' }, h = open(t, { catalog: claude, roles: { qa: opus, architect: opus } });
  sonnetFor(h, 'qa', 'architect');
  await h.elsewhere({ qa: theirs, architect: opus }); h.press('data-clash-theirs');
  assert.match(h.words('data-batch-notice'), /已改 1 个角色的模型设置：架构师/);
  h.press('data-batch-undo');
  assert.equal(h.find('data-save').props.disabled, true, 'nothing of the owner’s is left to save');
  // Set back by hand before the other save: no question then, and still not the batch's to change.
  sonnetFor(h, 'qa', 'architect'); lone(h, 'qa', 'data-pop-effort', 'high'); lone(h, 'qa', 'data-pop-effort', 'low');
  await h.elsewhere({ qa: { model: 'haiku', effort: 'low' }, architect: theirs }, 'later'); h.press('data-clash-theirs');
  assert.equal(h.find('data-batch-notice'), undefined, 'none of the batch is left to take back');
  assert.equal(h.find('data-save').props.disabled, true);
});

test('a model held before the version from elsewhere was taken no longer brings its old depth back', async t => {
  const h = open(t, { catalog: claude, roles: { qa: { model: 'opus', effort: 'max' } } });
  lone(h, 'qa', 'data-assign', 'sonnet');
  await h.elsewhere({ qa: { model: 'haiku', effort: 'low' } }); h.press('data-clash-theirs');
  lone(h, 'qa', 'data-assign', 'opus'); await h.save();
  assert.deepEqual([h.saves[0][2].roles.qa.model, h.saves[0][2].roles.qa.effort], ['opus', 'low']);
});

const COPY = 'x-developer-1', RENAMED = 'x-developer-2', leads = { [COPY]: { ...own('开发 2'), definition: { description: 'Leads.', access: 'read' }, model: 'opus', effort: 'high' } };
const withCopy = t => { const h = open(t, { catalog: claude }); h.press('data-pick', 'developer'); inMenu(h, 'developer', 'data-spawn-same-role'); return h; };

test('an own new role renamed by a merge stays the one shown, with its menu and the models it held', async t => {
  const h = withCopy(t);
  lone(h, COPY, 'data-assign', 'opus'); h.press('data-pop-effort', 'max'); h.press('data-assign', 'haiku');
  menuOf(h, 'data-role-more', COPY);
  await h.elsewhere(leads);
  assert.equal(h.find('data-details').props['data-details'], RENAMED);
  assert.match(h.find('className', 'seats-menu is-role').props['aria-label'], /开发 3/);
  h.press('data-assign', 'opus'); await h.save();
  const { roles } = h.saves[0][2];
  assert.deepEqual([roles[COPY], roles[RENAMED].model, roles[RENAMED].effort], [leads[COPY], 'opus', 'max']);
});

test('the question before a removal and the library’s ticks follow an own new role that a merge renames', async t => {
  const h = withCopy(t);
  h.press('data-team-select'); h.check('data-select-role', COPY); h.press('data-batch-remove');
  await h.elsewhere(leads);
  assert.match(h.words('data-batch-deleted'), /：开发 3$/); assert.deepEqual(h.selected(), [RENAMED]);
  h.press('data-batch-confirmed'); h.press('data-pick', 'qa'); lone(h, 'qa', 'data-assign', 'haiku'); await h.save();
  assert.deepEqual(Object.keys(h.saves[0][2].roles).sort(), ['qa', COPY]); assert.deepEqual(h.saves[0][2].roles[COPY], leads[COPY]);
  const library = withCopy(t);
  library.press('data-routing-tab', 'library'); library.check('data-tick-role', COPY);
  await library.elsewhere(leads);
  assert.deepEqual([library.find('data-tick-role', COPY).props.checked, library.find('data-tick-role', RENAMED).props.checked], [false, true]);
});

test('the notice of added roles names one that a merge renamed by its new name, and takes back only that one', async t => {
  const h = open(t);
  h.press('data-routing-tab', 'library'); h.check('data-tick-role', 'developer'); h.press('data-add-picked');
  await h.elsewhere(leads);
  assert.match(h.words('data-batch-notice'), /已加入 1 个角色：开发 3/);
  h.press('data-batch-undo'); h.press('data-routing-tab', 'team');
  assert.deepEqual([h.cards().includes(COPY), h.cards().includes(RENAMED)], [true, false]);
});

test('the question says what the other save did to each role: off, removed, its access, or its settings', async t => {
  const definition = access => ({ description: 'Builds.', access }), roles = { 'x-a': own('甲'), 'x-b': own('乙'), 'x-c': own('丙') };
  const theirs = { qa: { enabled: false }, 'x-b': { ...own('乙'), definition: definition('read') }, 'x-c': { ...own('丙'), model: 'opus', effort: 'low' } };
  const h = open(t, { catalog: claude, roles });
  for (const id of ['qa', 'x-a', 'x-b', 'x-c']) lone(h, id, 'data-assign', 'sonnet');
  await h.elsewhere(theirs);
  const asked = h.words('data-clash');
  for (const words of ['测试（别处：已停用）', '甲（别处：已移除）', '乙（别处：权限改为只看不改）', '丙（别处：模型设置已改）']) assert.ok(asked.includes(words), `${words} in ${asked}`);
});
