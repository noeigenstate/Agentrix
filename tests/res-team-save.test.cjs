// The team dialog beside a role that cannot run: what blocks a save, which speed is shown, and the room its model menu leaves the list;
// and the row names of the lab's score plots. Rendered without a DOM.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');
const { rendererLoader } = require('./helpers/hook-harness.cjs');
const { stubGlobals } = require('./helpers/renderer-fixtures.cjs');
const { readCss, assertRule } = require('./helpers/css-rules.cjs');
const team = require('./fixtures/team-seats.json');

const relative = /^\.{1,2}\/(?!.*\.(?:json|css|mjs|cjs)$)/;
const row = (model, efforts, fast) => ({ model, label: model, family: 'claude', efforts, fast, rank: 3, available: true, listed: true });
const CATALOG = [row('claude-opus-5-6', ['low', 'high'], true), row('claude-haiku-5-5', ['low'], false)];
const GOOD = { model: 'claude-opus-5-6', effort: 'high' }, BROKEN = { model: 'claude-haiku-5-5', effort: 'xhigh', fast: true };
const ISSUES = [{ slot: 'developer', code: 'effort-unsupported', family: 'claude', efforts: ['low'] }, { slot: 'developer', code: 'fast-unsupported', substitute: false }];

// The dialog with every inner component drawn into one flat list of elements; a handler's change shows in the next draw.
function open(t, own = {}, { language = 'en', issues = ISSUES } = {}) {
  const slots = [], sent = [], listeners = new Map(), page = { slot: null };
  let cursor = 0, effects = [];
  const useEffect = (run, deps) => {
    const index = cursor++, last = slots[index];
    if (!last || !deps?.every((value, at) => Object.is(value, last[at]))) { slots[index] = deps ?? []; effects.push(run); }
  };
  const hooks = { ...React, useEffect, useLayoutEffect: useEffect, useRef: value => slots[cursor++] ??= { current: value },
    useState(initial) {
      const index = cursor++;
      if (!(index in slots)) slots[index] = typeof initial === 'function' ? initial() : initial;
      return [slots[index], value => { slots[index] = typeof value === 'function' ? value(slots[index]) : value; }];
    } };
  const frames = { requestAnimationFrame: () => 1, cancelAnimationFrame() {} };
  stubGlobals(t, { ...frames, window: { innerWidth: 900, innerHeight: 860, addEventListener: (type, run) => listeners.set(type, run), removeEventListener() {},
    agentrix: { saveRouting: async (...args) => { sent.push(args[2].roles); return { ok: true }; } } },
  document: { documentElement: { dataset: {}, lang: '' }, activeElement: null, getElementById: () => null, addEventListener() {}, removeEventListener() {},
    elementFromPoint: () => ({ closest: () => ({ dataset: { slot: page.slot } }) }) } });
  const load = rendererLoader({ react: hooks, 'react-dom': { createPortal: node => node }, './TeamMemoryTab': { TeamMemoryTab: () => null },
    './motion': { motionReduced: () => true, observeMotion: () => () => {} },
    '@phosphor-icons/react': new Proxy({}, { get: () => () => null }) }, relative);
  load('src/shared/i18n.ts').applyLanguage(language);
  const { SeatsDialog } = load('src/features/agents/SeatsDialog.tsx');
  const seats = Object.fromEntries(team.seats.map(id => [id, GOOD])), config = { conductor: true, roles: { ...seats, developer: BROKEN, ...own } };
  const roles = team.roles.map(role => ({ ...role, source: 'builtin', kind: role.id === 'orchestrator' ? 'lead' : 'member', enabled: true, fresh: false,
    defaultEnabled: true, defaultFresh: false, locked: [] }));
  const props = { projectId: 'p', terminalId: 't', onClose() {}, onError() {}, info: { seats: team.seats, roles, lead: 'orchestrator', defaults: seats, template: { roles: {} },
    config, effective: seats, current: null, routing: { state: 'trusted', remote: false, digest: 'd', actions: [] }, catalog: CATALOG, installed: { claude: true }, issues } };
  const flat = node => Array.isArray(node) ? node.flatMap(flat) : !node?.props ? node == null || typeof node === 'boolean' ? [] : [String(node)]
    : typeof node.type === 'function' ? flat(node.type(node.props)) : [node, ...flat(node.props.children)];
  const draw = () => {
    cursor = 0; effects = [];
    const nodes = flat(SeatsDialog(props));
    for (const run of effects) run();
    return nodes;
  };
  const find = (name, value) => draw().find(node => node.props?.[name] !== undefined && (value === undefined || node.props[name] === value));
  const words = node => node && flat(node.props.children).filter(item => typeof item === 'string').join('');
  const press = (name, value) => find(name, value).props.onClick({ detail: 0, currentTarget: { focus() {}, getBoundingClientRect: () => ({ left: 300, top: 428, bottom: 464 }) } });
  // Drags one role's model onto another role: the two swap.
  const swap = (from, to) => {
    page.slot = to;
    find('data-pick', from).props.onPointerDown({ button: 0, clientX: 0, clientY: 0 });
    listeners.get('pointermove')({ clientX: 50, clientY: 50 }); listeners.get('pointerup')({ clientX: 50, clientY: 50 });
  };
  return { find, words, press, swap, sent, blocked: () => find('data-save').props.disabled, red: () => words(find('className', 'seats-banner is-bad')),
    mark: slot => { const nodes = flat(find('data-seat', slot)); return nodes.find(node => node.props?.className?.startsWith?.('seats-state'))?.props.title; } };
}

test('a kept choice that cannot run blocks no other role’s save, on the role itself or on a copy that follows it', async t => {
  const copy = { from: 'developer', name: 'Second', definition: { description: 'Codes.', access: 'read' } };
  for (const own of [{}, { 'x-second': copy }, { 'x-second': { ...copy, ...BROKEN } }]) {
    const d = open(t, own);
    assert.equal(d.red(), undefined);
    d.press('data-pick', 'designer'); d.press('data-pop-effort', 'low');
    assert.deepEqual([d.red(), d.blocked()], [undefined, false]);
    assert.match(d.mark('developer'), /Cannot run: this model does not support the chosen effort/, 'its own card still warns');
    await d.find('data-save').props.onClick();
    assert.deepEqual([d.sent[0].designer.effort, d.sent[0].developer], ['low', BROKEN], 'the kept choice is saved as it was');
  }
});

test('a choice changed now that cannot run blocks the save, and the red line names its role', t => {
  for (const [language, line] of [['en', 'Designer: This model does not support this reasoning effort.'], ['zh', '设计师：此模型不支持这个思考强度。']]) {
    const d = open(t, {}, { language });
    d.swap('developer', 'designer');
    assert.deepEqual([d.red(), d.blocked()], [line, true]);
    d.press('data-pick', 'designer'); d.press('data-pop-effort', 'low');
    assert.deepEqual([d.red(), d.blocked()], [undefined, false], 'the depth was all there was to choose: a speed shown as off never blocks');
  }
});

test('the card, the switch and the tooltip agree on the speed that runs', t => {
  const d = open(t);
  assert.match(d.mark('developer'), /does not support fast mode, so it was turned off/);
  assert.equal(d.find('data-pick', 'developer').props.title, 'Haiku 5.5 · xhigh');
  d.press('data-pick', 'developer');
  const fast = () => { const { props } = d.find('data-fast', 'developer'); return [props['aria-checked'], props.disabled]; };
  assert.deepEqual(fast(), [false, true]);
  d.press('data-pop-effort', 'low');
  assert.deepEqual([fast(), d.find('data-pick', 'developer').props.title], [[false, true], 'Haiku 5.5 · low'], 'also once the role is edited');
  const on = open(t, { designer: { ...GOOD, fast: true } });
  assert.equal(on.find('data-pick', 'designer').props.title, 'Opus 5.6 · high · Fast');
});

test('long settings scroll in the model menu before its list falls under several rows', t => {
  const d = open(t);
  d.press('data-pick', 'orchestrator');
  const menu = d.find('data-model-picker-menu'), { maxHeight } = menu.props.style;
  assert.equal(menu.props.style['--menu-room'], `${maxHeight}px`);
  assert.equal(d.find('className', 'seats-menu-list seats-menu-settings') !== undefined, true, 'a scroller with the menu’s own ground');
  const css = readCss('src/features/agents/seats-dialog.css');
  assertRule(css, '.seats-menu-list', { 'overflow-y': 'auto' });
  assertRule(css, '.seats-menu-settings', { 'flex-flow': 'row wrap', 'max-height': 'max(var(--menu-room) * .45, var(--menu-room) - 202px)' });
});

test('every row name of the score plots has room, also in the narrowest plot, and so has the number at its right', t => {
  stubGlobals(t, { document: { documentElement: { dataset: {}, lang: '' }, getElementById: () => null } });
  const load = rendererLoader({ '@phosphor-icons/react': new Proxy({}, { get: () => () => null }) }, relative);
  const { DotPlots } = load('src/features/lab/DotPlots.tsx'), arms = ['orchestrated', 'opus', 'sol', 'sonnet'];
  const runs = arms.map(arm => ({ id: arm, taskId: 't', source: 'history', arm, repeat: 1, state: 'passed', testsPassed: 1, testsTotal: 1, score: 1 }));
  const experiment = { id: 'e', arms, repeats: 1, runs, sources: ['history'], lanes: [{ source: 'history', metric: 'hidden-tests' }], tasks: [{ id: 't', source: 'history', kind: 'core' }] };
  // Above what the interface fonts take at 12px: 6.5px a letter, 12px a Chinese character.
  const wide = text => [...text].reduce((sum, letter) => sum + (letter > '\u2e80' ? 12 : 6.5), 0);
  const narrowest = Number(/minmax\((\d+)px, 1fr\)/.exec(readCss('src/features/lab/lab.css').rule('.small-multiples')['grid-template-columns'])[1]);
  for (const [language, name] of [['en', 'Orchestration'], ['zh', '编排']]) {
    load('src/shared/i18n.ts').applyLanguage(language);
    const html = renderToStaticMarkup(React.createElement(DotPlots, { experiment })), width = Number(/class="chart" width="(\d+)"/.exec(html)[1]);
    const rows = [...html.matchAll(/<text x="([\d.]+)" y="[\d.]+" text-anchor="end" class="row">([^<]+)/g)].map(match => [Number(match[1]), match[2]]);
    assert.deepEqual([rows.length, rows[0][1], width], [4, name, narrowest]);
    for (const [end, text] of rows) assert.ok(end >= wide(text), `${text} needs ${wide(text)}px and has ${end}px`);
    const [, start, value] = /class="value" x="([\d.]+)" y="[\d.]+">([^<]+)/.exec(html);
    assert.ok(width - start >= wide(value), `${value} ends inside the plot`);
  }
});
