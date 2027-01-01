const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readCss, assertRule } = require('./helpers/css-rules.cjs');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');
const ts = require('typescript');
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');
const { timeoutScale } = require('../scripts/wait.mjs');
const { githubActions } = require('../scripts/clipboard-policy.cjs');
const { AntigravityLogo } = require('../src/features/agents/AgentBrandIcon.ts');
const seatModels = require('../electron/features/routing/model-seats.cjs');
const { RoutingStore } = require('../electron/features/routing/store.cjs');
const { registerRoutingIpc } = require('../electron/features/routing/ipc.cjs');
const { workerModelKey } = require('../electron/features/cli-adapters/workers.cjs');
const agyOptions = require('./fixtures/agy-acp/model-options.json');
const seatsLib = require('../src/features/agents/routing-seats.ts');
const { paletteGroups, lineOf, shortLabel, menuPlacement, withInstalled, canonicalModel, sameModel, assignModel, assignCustom,
  rowFor, issuesOf, ageOf, swapSlots, setEffort, setFast, baselineFor,
  startScope, saveSeats } = seatsLib;
const { firstRefusal } = seatsLib;

const en = require('../electron/locales/en.json');
const additions = path.join(__dirname, '../locale-additions-seats2.json');
if (fs.existsSync(additions)) Object.assign(en, JSON.parse(fs.readFileSync(additions, 'utf8')));

// ---- fixtures: the catalog and defaults main sends (model-seats.cjs: opus = sol = 3, sonnet 2, haiku 1) ----
const CLAUDE_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'], GPT_EFFORTS = ['low', 'medium', 'high', 'xhigh'];
const row = (model, label, family, rank, extra = {}) => ({ model, label, family, efforts: family === 'claude' ? CLAUDE_EFFORTS : GPT_EFFORTS, fast: family === 'codex', rank, available: true, ...extra });
const catalog = (overrides = {}) => [row('opus', 'Opus', 'claude', 3), row('sonnet', 'Sonnet', 'claude', 2), row('haiku', 'Haiku', 'claude', 1), row('gpt-6.2-sol', 'GPT-6.2-Sol', 'codex', 3)]
  .map(entry => ({ ...entry, ...overrides[entry.model] }));
const team = require('./fixtures/team-seats.json');
const DEFAULTS = team.defaults;
const { roleKind, roleLocks } = require('../electron/features/routing/role-rules.mjs');
const shipped = (role, source = 'builtin') => {
  const kind = roleKind(role.id, ['developer', 'frontend']);
  const defaultEnabled = source === 'builtin', defaultFresh = ['qa', 'reviewer'].includes(role.id);
  return { ...role, source, kind, enabled: defaultEnabled, fresh: defaultFresh, defaultEnabled, defaultFresh, locked: roleLocks(kind, source) };
};
const source = (patch = {}) => ({ layer: 'file', state: 'trusted', remote: false, path: '.agentrix/routing.json', digest: 'at-open', actions: [], ...patch });
const SEATS = team.seats;
const clone = value => JSON.parse(JSON.stringify(value));
function seatsInfo({ global = {}, project = null, ...overrides } = {}) {
  const template = { roles: global }, applied = project ? { roles: project } : null;
  return {
    seats: SEATS, roles: team.roles.map(role => shipped(role)), lead: 'orchestrator',
    authors: ['developer'], leadAgent: 'claude', leads: { claude: DEFAULTS.orchestrator, codex: DEFAULTS.developer },
    fresh: ['qa', 'reviewer'], defaults: clone(DEFAULTS), template, config: applied,
    effective: { ...clone(DEFAULTS), ...(applied ?? template).roles }, current: null, currentRoles: null, leadPending: null, routing: source(),
    catalog: catalog(), installed: { claude: true, codex: true }, ...overrides,
  };
}

test('the orchestrator accepts either family, with the model’s own effort and fast limits', () => {
  const map = clone(DEFAULTS);
  assert.equal(assignModel(map, 'orchestrator', 'gpt-6.2-sol', catalog()).map.orchestrator.model, 'gpt-6.2-sol');
  assert.equal(assignModel(map, 'developer', 'opus', catalog()).map.developer.model, 'opus');
  assert.deepEqual(setFast(map, 'designer', true, catalog()), { ok: false, reason: 'fast' });
  assert.deepEqual(setEffort(map, 'developer', 'max', catalog()), { ok: false, reason: 'effort' });
  assert.equal(firstRefusal({ ...map, designer: { model: 'sonnet', effort: 'high', fast: true } }, catalog()).code, 'fast-not-allowed');
});

test('assigning and swapping keep the settings a model can use and drop the ones it cannot', () => {
  const map = clone(DEFAULTS);
  const toClaude = assignModel(map, 'developer', 'sonnet', catalog());
  assert.deepEqual(toClaude.map.developer, { model: 'sonnet', effort: 'high' }, 'a Claude model takes no fast flag');
  const toGpt = assignModel({ ...map, designer: { model: 'sonnet', effort: 'max' } }, 'designer', 'gpt-6.2-sol', catalog());
  assert.deepEqual(toGpt.map.designer, { model: 'gpt-6.2-sol', effort: 'high', fast: true }, 'max is not a GPT effort; a new GPT seat starts fast');
  assert.deepEqual(assignModel(map, 'developer', 'gpt-6.2-sol', catalog()), { ok: false, reason: 'same' });
  assert.deepEqual(assignModel(map, 'developer', 'nope', catalog()), { ok: false, reason: 'unknown-model' });
  const swapped = swapSlots({ ...map, designer: { model: 'sonnet', effort: 'max' } }, 'developer', 'designer', catalog());
  assert.deepEqual(swapped.map.developer, { model: 'sonnet', effort: 'max' }, 'sonnet moves to developer with its own settings: no fast flag appears');
  assert.deepEqual(swapped.map.designer, { model: 'gpt-6.2-sol', effort: 'high', fast: true });
  assert.equal(map.developer.model, 'gpt-6.2-sol', 'the input map is not mutated');
  assert.deepEqual(swapSlots(map, 'architect', 'architect', catalog()), { ok: false, reason: 'same' });
});

test('an unavailable model cannot be placed and never falls back to another provider', t => {
  const off = catalog({ 'gpt-6.2-sol': { available: false, reason: 'Codex is not installed.' } });
  assert.deepEqual(assignModel(clone(DEFAULTS), 'designer', 'gpt-6.2-sol', off), { ok: false, reason: 'unavailable' });
  assert.equal(seatsLib.fallbackFor, undefined, 'no fallback helper exists');
  const info = seatsInfo({ catalog: off, installed: { claude: true, codex: false },
    defaults: { ...clone(DEFAULTS), developer: { model: 'opus', effort: 'high' } },
    project: { developer: { enabled: true, model: 'gpt-6.2-sol', effort: 'high', fast: true } } });
  const tree = dialogHarness(t, info, { language: 'zh' }).render();
  const card = byAttr(tree, 'data-seat', 'developer');
  assert.match(textOf(byAttr(card, 'data-pick', 'developer')), /GPT-6\.2-Sol/);
  const warn = find(card, node => node.props.className?.startsWith('seats-state'));
  assert.ok(warn);
  assert.doesNotMatch(textOf(warn) + ' ' + warn.props.title, /回退|实际使用|Opus/);
});

test('the applied project layer starts at built-in defaults and excludes template roles', () => {
  const project = { architect: { model: 'opus', effort: 'max' } };
  const info = seatsInfo({ global: { reviewer: { model: 'sonnet', effort: 'low' } }, project });
  const baseline = baselineFor(info, 'project');
  assert.equal(startScope(info, 'p1'), 'project');
  assert.deepEqual(baseline.architect, project.architect);
  assert.deepEqual(baseline.reviewer, DEFAULTS.reviewer);
  assert.deepEqual(seatsLib.cleanDraft(info, info.config), { roles: project });
});

test('routing saves send one scoped config and the on-disk base, and preserve structured refusals', async () => {
  const calls = [], config = { roles: { architect: { model: 'sonnet', effort: 'low' } } };
  const api = { saveRouting: async (...args) => { calls.push(args); return { ok: true }; } };
  assert.deepEqual(await saveSeats(api, 'project', 'p1', config, 'original'), { ok: true });
  assert.deepEqual(await saveSeats(api, 'template', 'p1', config, 'stored'), { ok: true });
  assert.deepEqual(calls, [['project', 'p1', config, 'original'], ['template', null, config, 'stored']]);
  const error = { ok: false, code: 'file-changed', message: 'Changed' };
  const refused = await saveSeats({ saveRouting: async () => error }, 'project', 'p1', config, 'original');
  assert.deepEqual(refused, { ok: false, message: error.message, error });
  assert.deepEqual(await saveSeats({ saveRouting: async () => { throw new Error('ipc closed'); } },
    'template', null, config, null), { ok: false, message: 'ipc closed' });
});

// ---- a component harness: the hooks the components use, run without a DOM; a test re-renders after each handler ----
const compiled = new Map();
function compile(file, hooks, stubs = {}) {
  const filename = path.join(__dirname, '..', 'src/features/agents', file), mod = new Module(filename, module);
  mod.filename = filename; mod.paths = Module._nodeModulePaths(path.dirname(filename));
  const original = mod.require.bind(mod);
  const icon = new Proxy({}, { get: () => () => null });
  mod.require = name => {
    if (name === 'react') return { ...React, ...hooks };
    if (name === 'react-dom') return { createPortal: node => node, flushSync: fn => fn() };
    if (name === '../workspace/useProjectReorder') return compile('../workspace/useProjectReorder.ts', hooks, stubs);
    if (name === '../../shared/routing-role-icons.ts') return compile('../../shared/routing-role-icons.ts', hooks, stubs);
    if (name === '../../shared/motion') return { motionReduced: () => true, observeMotion: () => () => {} };
    if (name === '@phosphor-icons/react') return icon;
    if (name === '../../shared/i18n') return {
      currentLanguage: () => stubs.language ?? 'en',
      t: (text, values = {}) => (stubs.language === 'zh' ? text : en[text] ?? text).replace(/\{(\w+)\}/g, (match, key) => values[key] ?? match),
    };
    if (name === './routing-seats') return seatsLib;
    if (['./routing-store.ts', './seats-batch.ts', './seats-batch-models.ts', './seats-draft.ts'].includes(name)) return original(name);
    if (name === './seats-batch') return original('./seats-batch.ts');
    if (name === './role-definition') return require('../src/features/agents/role-definition.ts');
    if (['./RoleEditor', './RoutingReview', './SeatsBatch', './SeatsBatchModels', './SeatsDetails', './SeatsList'].includes(name)) return compile(name.slice(2) + '.tsx', hooks, stubs);
    if (name === '../../shared/agent-label.ts' || name === './AgentBrandIcon.ts' || name === '../native-session/native-bridge.ts'
      || name.endsWith('/seat-rules.mjs') || name.endsWith('/role-rules.mjs')
      || name.includes('/cli-adapters/')) return original(name);
    if (name === '../../shared/routing-command.ts') return { OPEN_SEATS: 'agentrix:open-seats',
      routingModelName: require('../src/shared/routing-command.ts').routingModelName,
      modelLabel: require('../src/shared/model-name.ts').modelLabel, aliasTarget: require('../src/shared/model-name.ts').aliasTarget,
      routingRoleName: text => stubs.language === 'zh' ? text : en['席位 · ' + text] ?? en[text] ?? text,
      openSeats: detail => window.dispatchEvent(new CustomEvent('agentrix:open-seats', { detail })) };
    if (name === '../../shared/model-name') return require('../src/shared/model-name.ts');
    if (name === '../../shared/lead-routing-notices.ts') return require('../src/shared/lead-routing-notices.ts');
    if (name === '../../shared/fast-mode.ts') return require('../src/shared/fast-mode.ts');
    if (name.endsWith('.css')) return {};
    if (name in stubs) return stubs[name];
    return name.startsWith('.') ? {} : original(name);
  };
  if (!compiled.has(filename)) compiled.set(filename, ts.transpileModule(fs.readFileSync(filename, 'utf8'),
    { compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2022 } }).outputText);
  mod._compile(compiled.get(filename), filename);
  return mod.exports;
}
// An inline component that holds state of its own (the tray's search) keeps it in slots of its own, however often a test walks the tree.
let inlineScope = null;
function mount(t, file, name, props, stubs) {
  const slots = [], effects = [], previous = { window: globalThis.window, document: globalThis.document }, scopes = new Map();
  let cursor = 0;
  const hooks = {
    useState(initial) { const index = cursor++; if (!(index in slots)) slots[index] = typeof initial === 'function' ? initial() : initial; return [slots[index], value => { slots[index] = typeof value === 'function' ? value(slots[index]) : value; }]; },
    useRef(initial) { const index = cursor++; return slots[index] ??= { current: initial }; },
    useEffect(callback, deps) {
      const index = cursor++, last = slots[index];
      if (last && deps?.every((value, at) => Object.is(value, last.deps[at]))) return;
      effects.push(() => { last?.cleanup?.(); slots[index] = { deps, cleanup: callback() }; });
    },
  };
  hooks.useLayoutEffect = hooks.useEffect;
  const component = compile(file, hooks, stubs)[name];
  const scope = (id, run) => {
    if (!scopes.has(id)) scopes.set(id, 10_000 * (scopes.size + 1));
    const saved = cursor;
    cursor = scopes.get(id);
    try { return run(); } finally { cursor = saved; }
  };
  const handle = { props, unmount() { for (const slot of slots) slot?.cleanup?.(); }, render(commit) {
    inlineScope = scope; cursor = 0;
    const tree = component(handle.props);
    commit?.(tree);
    while (effects.length) effects.shift()();
    return tree;
  } };
  t.after(() => { handle.unmount(); globalThis.window = previous.window; globalThis.document = previous.document; });
  return handle;
}
const inlineComponents = new Set([
  'RoutingTabs', 'MenuHeader', 'DialogHeader', 'DialogFoot', 'RoutingStatus', 'DialogStrip', 'ConversationChoices', 'DialogMenu', 'DialogWork', 'PaneSwitches',
  'TeamRoster', 'RoleTile', 'TeamHead', 'RoleIcon', 'RoleActions', 'RoleLibrary', 'LibraryRow', 'StateMark', 'ChangedMark',
  'DetailsColumn', 'RoleDetails', 'SelectionDetails', 'ModelPalette', 'PickerSettings', 'TeamModelOptions', 'FastTiers', 'ProviderMark', 'ListNote', 'CustomModel',
  'RoutingReview', 'RoleTextFields', 'RoleModel', 'RoleFast', 'PathText',
]);
const childrenOf = node => !inlineComponents.has(node.type?.name) ? node.props.children
  : inlineScope ? inlineScope(`${node.type.name}:${node.key}`, () => node.type(node.props)) : node.type(node.props);
const walk = (node, visit) => {
  if (Array.isArray(node)) return node.forEach(child => walk(child, visit));
  if (!node || typeof node !== 'object' || !node.props) return;
  visit(node);
  walk(childrenOf(node), visit);
};
const findAll = (tree, test) => { const found = []; walk(tree, node => { if (test(node)) found.push(node); }); return found; };
const find = (tree, test) => findAll(tree, test)[0];
const byAttr = (tree, attr, value) => find(tree, node => value === undefined ? node.props[attr] !== undefined : node.props[attr] === value);
function textOf(node) {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(textOf).join('');
  return node?.props ? textOf(childrenOf(node)) : '';
}
const pickButton = (slot) => ({ detail: 0, currentTarget: { getBoundingClientRect: () => ({ left: 100, top: 168, bottom: 200 }), focus() {} }, slot });
// The models of the role shown in the details column.
const models = tree => byAttr(tree, 'data-details');
const settle = async () => { for (let turn = 0; turn < 6; turn++) await null; };

function dialogHarness(t, info, props = {}) {
  const calls = [], closed = [], refreshes = [];
  let current = info, changed;
  const api = {
    onRouting: listener => { changed = listener; return () => { changed = undefined; }; },
    routingSeats: async () => current,
    resolveRouting: props.resolveRouting,
    saveRouting: async (...args) => {
      calls.push(args);
      if (props.reply && !props.reply.ok) return props.reply;
      const [scope, , config] = args, key = scope === 'project' ? 'config' : 'template';
      current = { ...current, [key]: config, routing: source() };
      return { ok: true };
    },
    refreshRouting: async (...args) => { refreshes.push(args); if (props.refreshError) throw new Error(props.refreshError); return props.refreshed ?? null; },
    ...props.api };
  globalThis.window = { agentrix: api, innerWidth: 1280, innerHeight: 900, addEventListener() {}, removeEventListener() {} };
  const listeners = [];
  globalThis.document = { activeElement: null, elementFromPoint: () => null, addEventListener: (type, fn) => listeners.push([type, fn]), removeEventListener: (type, fn) => { const at = listeners.findIndex(entry => entry[0] === type && entry[1] === fn); if (at >= 0) listeners.splice(at, 1); } };
  const stubs = { language: props.language, ...props.stubs };
  const h = mount(t, 'SeatsDialog.tsx', 'SeatsDialog',
    { info, projectId: 'p1', terminalId: 't1', onClose: () => closed.push(true), ...props.dialog }, stubs);
  const outsideMouseDown = target => listeners.filter(entry => entry[0] === 'mousedown').forEach(entry => entry[1]({ target }));
  const fire = (type, event) => listeners.filter(entry => entry[0] === type).forEach(entry => entry[1](event));
  return Object.assign(h, { calls, closed, refreshes, speak: language => { stubs.language = language; }, deliver: next => { current = next; changed?.(); }, outsideMouseDown, fire });
}
const keyEvent = key => ({ key, stopPropagation() {}, preventDefault() {} });
// The frames a drag asks for: they run only when a test says so.
function animationFrames(t) {
  const frames = [], restore = { raf: globalThis.requestAnimationFrame, caf: globalThis.cancelAnimationFrame };
  Object.assign(globalThis, { requestAnimationFrame: fn => frames.push(fn), cancelAnimationFrame: id => { if (id) frames[id - 1] = null; } });
  t.after(() => Object.assign(globalThis, { requestAnimationFrame: restore.raf, cancelAnimationFrame: restore.caf }));
  return { run: () => frames.splice(0).forEach(frame => frame?.()) };
}

test('model menu bounds keep a margin at both window edges', () => {
  const view = { width: 1280, height: 800 };
  const nearTop = menuPlacement({ right: 1275, top: 8, bottom: 40 }, view, 29);
  const nearBottom = menuPlacement({ right: 1000, top: 760, bottom: 792 }, view, 29);
  for (const menu of [nearTop, nearBottom]) {
    const offset = menu.top ?? menu.bottom;
    assert.ok(offset >= 16 && offset + menu.maxHeight <= view.height - 16);
  }
  assert.deepEqual([nearTop.right, nearBottom.right], [16, 280], 'level with its button, inside the window');
  assert.equal(nearTop.top, 44);
  assert.equal(nearBottom.bottom, 44);
});

test('the dialog saves the chosen scope and the edited map; the keyboard 更换 menu assigns a model, effort and fast', async t => {
  const h = dialogHarness(t, seatsInfo({ project: null }));
  let tree = h.render();
  assert.ok(byAttr(tree, 'data-save').props.disabled, '保存 waits for a change');
  assert.equal(textOf(byAttr(tree, 'data-save')), 'Save');
  assert.doesNotMatch(byAttr(tree, 'data-save').props.className, /is-primary/);
  // 更换 on the architect seat shows every model beside the list; picking one assigns it.
  byAttr(tree, 'data-pick', 'architect').props.onClick(pickButton('architect'));
  tree = h.render();
  const menu = models(tree);
  assert.deepEqual(findAll(menu, node => node.props.role === 'menuitemradio').map(node => node.props['data-assign']), ['opus', 'sonnet', 'haiku', 'gpt-6.2-sol']);
  byAttr(menu, 'data-assign', 'gpt-6.2-sol').props.onClick();
  tree = h.render();
  assert.equal(byAttr(models(tree), 'data-assign', 'gpt-6.2-sol').props['aria-checked'], true, 'the details stay, for its depth and speed');
  assert.equal(byAttr(tree, 'data-fast', 'architect').props['aria-checked'], true, 'a GPT seat offers fast, on from the start');
  byAttr(tree, 'data-fast', 'architect').props.onClick();
  tree = h.render();
  byAttr(tree, 'data-pop-effort', 'xhigh').props.onClick();
  tree = h.render();
  assert.match(textOf(tree), /1 unsaved change/);
  const save = byAttr(tree, 'data-save');
  assert.equal(save.props.disabled, false);
  save.props.onClick();
  await settle();
  assert.deepEqual(h.calls, [['project', 'p1', { roles: { architect: { model: 'gpt-6.2-sol', effort: 'xhigh' } } }, 'at-open']], 'only the changed seat');
  tree = h.render();
  assert.match(textOf(byAttr(tree, 'data-routing-status')), /^✓Saved$/);
});

test('the scope select sends the project id, and 恢复默认 saves an empty map that clears the scope', async t => {
  const info = seatsInfo({ global: { qa: { model: 'sonnet', effort: 'low' } } });
  const h = dialogHarness(t, info);
  let tree = h.render();
  assert.equal(byAttr(tree, 'data-reset').props.disabled, false, 'a saved choice can be reset');
  byAttr(tree, 'data-reset').props.onClick();
  tree = h.render();
  assert.equal(byAttr(tree, 'data-save').props.disabled, false, 'resetting is a change to save');
  byAttr(tree, 'data-save').props.onClick();
  await settle();
  assert.deepEqual(h.calls, [['project', 'p1', { roles: {} }, 'at-open']], 'an empty map clears the global scope');
  const project = dialogHarness(t, seatsInfo());
  tree = project.render();
  byAttr(tree, 'data-scope', 'project').props.onClick();
  byAttr(project.render(), 'data-pick', 'qa').props.onClick(pickButton('qa'));
  byAttr(models(project.render()), 'data-assign', 'haiku').props.onClick();
  byAttr(project.render(), 'data-save').props.onClick();
  await settle();
  assert.deepEqual(project.calls, [['project', 'p1', { roles: { qa: { model: 'haiku', effort: 'high' } } }, 'at-open']]);
});

test('恢复默认 is one change that can be taken back: a role not saved yet, the order and the mode return, and what was set since stays', async t => {
  const roles = { qa: { model: 'sonnet', effort: 'low' }, architect: { model: 'opus', effort: 'low' } }, order = ['qa', 'architect', 'developer', 'designer'];
  const h = dialogHarness(t, seatsInfo({ config: { roles, conductor: true, order } }));
  byAttr(openRoleMenu(h, 'developer'), 'data-spawn-same-role').props.onClick();
  byAttr(openMenu(h, 'designer'), 'data-assign', 'haiku').props.onClick();
  const status = () => textOf(byAttr(h.render(), 'data-routing-status')), copies = () => findAll(h.render(), node => /^Developer 2$/.test(textOf(node)) && node.type === 'b').length;
  const before = status();
  assert.equal(copies(), 1);
  byAttr(h.render(), 'data-reset').props.onClick();
  assert.equal(copies(), 0);
  assert.equal(byAttr(h.render(), 'data-batch-notice'), undefined, 'told as a reset, not as a batch of named roles');
  byAttr(h.render(), 'data-reset-undo').props.onClick();
  assert.deepEqual([copies(), status(), byAttr(h.render(), 'data-reset-undo')], [1, before, undefined]);
  byAttr(h.render(), 'data-reset').props.onClick();
  byAttr(openMenu(h, 'qa'), 'data-assign', 'haiku').props.onClick();
  byAttr(h.render(), 'data-reset-undo').props.onClick();
  byAttr(h.render(), 'data-save').props.onClick();
  await settle();
  const saved = h.calls[0][2];
  assert.equal(saved.roles.qa.model, 'haiku', 'the model picked after the reset');
  assert.deepEqual([saved.roles.architect, saved.roles.designer.model, saved.conductor], [roles.architect, 'haiku', true]);
  assert.deepEqual(saved.order.filter(id => order.includes(id)), order);
  assert.equal(Object.keys(saved.roles).length, 4, 'with the role that was never saved');
});

test('unavailable models are greyed with their reason, cannot be picked, and this conversation’s seats are shown read-only', t => {
  const info = seatsInfo({ catalog: catalog({ 'gpt-6.2-sol': { available: false, reason: 'Codex is not installed.' } }),
    current: { ...clone(DEFAULTS), architect: { model: 'sonnet', effort: 'low' } } });
  const h = dialogHarness(t, info);
  let tree = openTray(h);
  const gems = findAll(tree, node => node.props.className?.includes('seats-chip') && node.props.className?.includes('is-off'));
  assert.ok(gems.length >= 1, 'the tray token is greyed');
  assert.match(gems[0].props.title, /Codex is not installed\./);
  byAttr(tree, 'data-now').props.onClick();
  tree = h.render();
  assert.match(textOf(tree), /This conversation \(read-only\)/);
  const current = byAttr(tree, 'aria-label', 'This conversation (read-only)');
  assert.match(textOf(byAttr(current, 'data-current-seat', 'architect')), /Architect\s*Opus · high/);
  assert.doesNotMatch(textOf(current), /Sonnet · low|after restart/i);
  byAttr(tree, 'data-pick', 'developer').props.onClick(pickButton('developer'));
  tree = h.render();
  const item = byAttr(models(tree), 'data-assign', 'gpt-6.2-sol');
  assert.equal(item.props.disabled, true);
  assert.match(textOf(item), /Codex is not installed\./);
  const orchestrator = byAttr(tree, 'data-seat', 'orchestrator');
  assert.ok(byAttr(orchestrator, 'data-pick', 'orchestrator'), 'the orchestrator has one model slot');
});

test('dragging a seat’s model onto another seat swaps them, and a tray model replaces the seat’s', t => {
  const h = dialogHarness(t, seatsInfo());
  animationFrames(t);
  const listeners = {};
  globalThis.window.addEventListener = (type, listener) => { listeners[type] = listener; };
  globalThis.window.removeEventListener = type => { delete listeners[type]; };
  let target = null;
  globalThis.document.elementFromPoint = () => target && { closest: () => ({ dataset: { slot: target } }) };
  let tree = h.render();
  const coreGem = byAttr(tree, 'data-pick', 'developer');
  coreGem.props.onPointerDown({ button: 0, clientX: 10, clientY: 10 });
  target = 'designer';
  listeners.pointermove({ clientX: 40, clientY: 40 });
  listeners.pointerup({ clientX: 40, clientY: 40 });
  tree = h.render();
  const modelOf = slot => textOf(find(byAttr(tree, 'data-slot', slot), node => node.props.className === 'seats-gem-name'));
  assert.equal(modelOf('developer'), 'Sonnet');
  assert.equal(modelOf('designer'), 'GPT-6.2-Sol');
  const haiku = byAttr(openTray(h), 'data-chip', 'haiku');
  haiku.props.onPointerDown({ button: 0, clientX: 0, clientY: 0 });
  target = 'qa';
  listeners.pointermove({ clientX: 80, clientY: 80 });
  listeners.pointerup({ clientX: 80, clientY: 80 });
  tree = h.render();
  assert.equal(modelOf('qa'), 'Haiku');
  assert.match(textOf(byAttr(tree, 'className', 'seats-notice')), /QA \/ Tester now uses Haiku/);
  // A click that never travels 5px is not a drag.
  haiku.props.onPointerDown({ button: 0, clientX: 0, clientY: 0 });
  target = 'architect';
  listeners.pointerup({ clientX: 2, clientY: 2 });
  assert.equal(modelOf('architect'), 'Opus', 'a press without travel changes nothing');
});

test('a lifted model’s ghost follows the pointer by its transform, written once a frame at the last point', t => {
  const h = dialogHarness(t, seatsInfo()), frames = animationFrames(t), listeners = {};
  globalThis.window.addEventListener = (type, listener) => { listeners[type] = listener; };
  globalThis.window.removeEventListener = type => { delete listeners[type]; };
  let target = null;
  globalThis.document.elementFromPoint = () => target && { closest: () => ({ dataset: { slot: target } }) };
  byAttr(openTray(h), 'data-chip', 'haiku').props.onPointerDown({ button: 0, clientX: 0, clientY: 0 });
  listeners.pointermove({ clientX: 20, clientY: 30 });
  const ghost = byAttr(h.render(), 'className', 'seats-ghost'), box = { style: {} };
  assert.equal(ghost.props.style.transform, 'translate(20px, 30px)', 'it is drawn where it lifted');
  ghost.props.ref.current = box; frames.run();
  target = 'qa';
  for (const x of [40, 50, 60]) listeners.pointermove({ clientX: x, clientY: 30 });
  assert.equal(box.style.transform, 'translate(20px, 30px)', 'nothing moves between frames');
  frames.run();
  assert.equal(box.style.transform, 'translate(60px, 30px)');
  assert.match(byAttr(h.render(), 'data-slot', 'qa').props.className, /is-over/);
});

test('an edit made while a save runs is weighed against the settings main answered with, not those shown when the save began', async t => {
  let finish;
  const h = dialogHarness(t, seatsInfo(), { api: { saveRouting: () => new Promise(resolve => { finish = () => resolve({ ok: true }); }) } });
  const assign = (slot, model) => {
    byAttr(h.render(), 'data-pick', slot).props.onClick(pickButton(slot));
    byAttr(models(h.render()), 'data-assign', model).props.onClick();
  };
  assign('architect', 'sonnet');
  byAttr(h.render(), 'data-save').props.onClick();
  // Main's defaults move during the save: QA's is Haiku now, so Sonnet there becomes a change of its own.
  h.deliver(seatsInfo({ defaults: { ...clone(DEFAULTS), qa: { model: 'haiku', effort: 'high' } } }));
  await settle();
  assign('qa', 'sonnet');
  finish(); await settle();
  const tree = h.render();
  assert.equal(textOf(find(byAttr(tree, 'data-slot', 'qa'), node => node.props.className === 'seats-gem-name')), 'Sonnet', 'the edit is kept');
  assert.match(textOf(byAttr(tree, 'data-routing-status')), /1 unsaved change/);
});

test('team memory shows none of routing’s toolbar: this conversation, the model list’s age and its refresh', t => {
  const h = dialogHarness(t, seatsInfo());
  const routing = tree => ['data-now', 'data-catalog-at', 'data-refresh'].filter(attr => byAttr(tree, attr));
  assert.deepEqual(routing(h.render()), ['data-now', 'data-catalog-at', 'data-refresh']);
  byAttr(h.render(), 'data-now').props.onClick();
  byAttr(h.render(), 'data-routing-tab', 'memory').props.onClick();
  const tree = h.render();
  assert.deepEqual(routing(tree), []);
  assert.equal(byAttr(tree, 'aria-label', 'This conversation (read-only)'), undefined, 'the open box closes with them');
  byAttr(tree, 'data-routing-tab', 'library').props.onClick();
  assert.deepEqual(routing(h.render()), ['data-now', 'data-catalog-at', 'data-refresh']);
});

test('the role library keeps its own search: a key typed filters its cards', t => {
  const h = dialogHarness(t, seatsInfo());
  byAttr(h.render(), 'data-routing-tab', 'library').props.onClick();
  byAttr(h.render(), 'type', 'search').props.onChange({ target: { value: 'tester' } });
  assert.deepEqual(findAll(h.render(), node => node.props['data-library-role']).map(node => node.props['data-library-role']), ['qa']);
});

// The activity pane's usage card reads on a timer, on a revision and on coming back into view: those reads overlap.
test('a usage read answered after a newer one never replaces the newer numbers (nor the cache, written in the same step)', async t => {
  const answers = [], listeners = {};
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const h = mount(t, 'ApiUsage.tsx', 'ApiUsage', { terminal: { id: 't1', sessionId: null, cliActive: false }, projectId: 'p-order' },
    { '../native-session/native-store.ts': { useUsageRevision: () => 0 }, '../../shared/seen.ts': require('../src/shared/seen.ts') });
  globalThis.document = { visibilityState: 'visible', addEventListener: (type, fn) => { listeners[type] = fn; }, removeEventListener() {} };
  globalThis.window = { agentrix: { nativeSession: { usage: () => new Promise(resolve => answers.push(resolve)) } } };
  const usage = () => find(h.render(), node => 'installations' in node.props && 'usage' in node.props).props.usage;
  h.render();
  t.mock.timers.tick(0);
  // Out of view and back: the card reads again while its first read is still open.
  for (const state of ['hidden', 'visible']) { document.visibilityState = state; listeners.visibilitychange(); }
  assert.equal(answers.length, 2);
  answers[1]({ ok: true, value: { agents: {}, read: 'newer' } }); await settle();
  answers[0]({ ok: true, value: { agents: {}, read: 'older' } }); await settle();
  assert.equal(usage().read, 'newer');
});

// Settings › 运行方式 opened to deal with the connection: compiled on the same hooks, with the shared rules it reads.
test('a runtime page opened for the connection gives its focus once: saving a key afterwards never takes the owner’s focus again', async t => {
  const shared = name => require(`../src/shared/${name}.ts`), focused = [];
  const h = mount(t, '../settings/AgentRuntimeSettings.tsx', 'AgentRuntimeSettings', { focusOnOpen: true }, Object.fromEntries([
    ...['codex-permissions', 'agy-permissions', 'claude-permissions', 'claude-billing'].map(name => [`../../shared/${name}.ts`, shared(name)]),
    ['../native-session/native-store.ts', { useUsageRevision: () => 0, usageChanged() {} }], ['language', 'zh']]));
  let gate = null;
  const done = value => Promise.resolve({ ok: true, value });
  globalThis.window = { agentrix: { nativeSession: { keyStatus: () => gate ?? done({ saved: true }), getSettings: () => done({}), usage: () => done({ agents: {} }),
    keySave: () => done() } } };
  const refs = tree => {
    find(tree, node => node.props.type === 'password').props.ref.current = { focus: () => focused.push('key') };
    find(tree, node => node.props.type === 'button' && textOf(node) === '测试连接').props.ref.current = { focus: () => focused.push('test') };
  };
  h.render(refs); await settle(); h.render(refs);
  assert.deepEqual(focused, ['test'], 'a saved key: the test button');
  find(h.render(refs), node => node.props.type === 'password').props.onChange({ target: { value: 'sk-ant-new' } });
  let release;
  gate = new Promise(resolve => { release = () => resolve({ ok: true, value: { saved: true } }); });
  find(h.render(refs), node => node.props.type === 'button' && textOf(node) === '保存').props.onClick();
  await settle(); h.render(refs);
  release(); await settle(); h.render(refs);
  assert.deepEqual(focused, ['test'], 'the key read again moves nothing');
});

test('the dialog stands under the title bar, a lifted model moves by its transform alone, and every checkbox takes the app’s accent', () => {
  const css = readCss('src/features/agents/seats-dialog.css');
  assertRule(css, '.seats-overlay', { padding: '40px 16px 16px' });
  assertRule(css, '.seats-ghost', { top: '0', left: '0', 'will-change': 'transform' });
  assertRule(css, '.seats-dialog input[type="checkbox"]', { width: '16px', height: '16px', 'accent-color': 'var(--text-1)' });
});

test('Escape closes the open menu first and then the dialog; the X closes it too', t => {
  const h = dialogHarness(t, seatsInfo());
  let tree = h.render();
  const dialog = find(tree, node => node.props.role === 'dialog');
  assert.equal(dialog.props['aria-modal'], 'true');
  openRoleMenu(h, 'developer');
  tree = h.render();
  find(tree, node => node.props.role === 'dialog').props.onKeyDown(keyEvent('Escape'));
  tree = h.render();
  assert.equal(roleMenu(tree), undefined);
  assert.deepEqual(h.closed, [], 'the first Escape only closes the menu');
  find(tree, node => node.props.role === 'dialog').props.onKeyDown(keyEvent('Escape'));
  assert.equal(h.closed.length, 1);
  byAttr(tree, 'aria-label', 'Close').props.onClick();
  assert.equal(h.closed.length, 2);
});

test('the team is a table of one-line rows beside one details column, which goes under the list in a narrow window', () => {
  const css = readCss('src/features/agents/seats-dialog.css');
  assert.equal(css.rule('.seats-team-grid')['grid-template-columns'], undefined, 'one member a line');
  assertRule(css, '.seats-team-grid .seats-tile', { 'min-height': '48px' });
  assertRule(css, '.seats-work > .seats-column', { flex: 'none', width: '320px' });
  assert.equal(css.rule('.seats-work > .seats-column', '@media (width >= 1400px)').width, '360px');
  assert.equal(css.rule('.seats-work', '@media (width < 860px)')['flex-direction'], 'column');
  // The bar's room is kept whether or not the list scrolls, so no tile moves when a member joins.
  for (const list of ['.seats-chart', '.seats-library']) assertRule(css, list, { overflow: 'auto scroll' });
  // It opens as every other dialog and menu does, by the app's own animations and nothing else.
  const moves = ['.seats-overlay', '.seats-dialog', '.seats-menu'].map(selector => css.rule(selector).animation.split(' ')[0]);
  assert.deepEqual(moves, ['settings-fade-in', 'settings-dialog-in', 'dropdown-in']);
  assert.equal(css.declarations.filter(({ property }) => property === 'animation').length, 3);
});

// What a sheet gives a selector in a window of this size: its rules in order, those in a width or height query only where the query holds.
function inWindow(css, width, height) {
  const size = { width, height }, holds = query => query.replace('@media ', '').split(', ').some(one => one.split(' and ').every(part => {
    const [, side, sign, limit] = part.match(/^\((width|height) (<|>=) (\d+)px\)$/) ?? [];
    return side && (sign === '<' ? size[side] < limit : size[side] >= limit);
  }));
  return selector => Object.assign({}, ...css.blocks.filter(block => block.selectors.includes(selector) && block.context.every(holds)).map(block => block.properties));
}

test('the details go under the list only in a window both narrow and high; a low one keeps them side by side, so the list keeps its height', () => {
  const css = readCss('src/features/agents/seats-dialog.css');
  const beside = ['row', 'none', '320px'], under = ['column', '0 1 60%', '100%'];
  for (const [width, height, layout] of [[820, 560, beside], [859, 859, beside], [859, 860, under], [820, 1100, under], [860, 860, beside], [1200, 560, beside]]) {
    const rule = inWindow(css, width, height), side = { ...rule('.seats-work > .seats-column'), ...rule('.seats-work > :is(.seats-column, .seats-role-scrim)') };
    assert.deepEqual([rule('.seats-work')['flex-direction'] ?? 'row', side.flex, side.width], layout, `${width} by ${height}`);
  }
});

test('beside the details in a narrow window the lead has a line of its own under the owner, and its words wrap instead of being cut', () => {
  const css = readCss('src/features/agents/seats-dialog.css'), lead = '.seats-top > .seats-team-card ';
  const layout = (width, height) => {
    const rule = inWindow(css, width, height), lines = rule(`${lead}:is(.seats-tile-name, .seats-gem-words)`);
    const words = rule(`${lead}:is(.seats-tile-name > b, .seats-gem-name, .seats-gem-summary)`);
    return [rule('.seats-top')['flex-wrap'], rule('.seats-owner').flex, lines['flex-wrap'], words['white-space']];
  };
  for (const [width, height] of [[820, 560], [859, 859], [860, 860], [959, 1000]]) {
    assert.deepEqual(layout(width, height), ['wrap', '1 0 100%', 'wrap', 'normal'], `${width} by ${height}`);
  }
  // With the whole width for the list, or a wider window, the owner and the lead stand in one row.
  for (const [width, height] of [[820, 860], [960, 560], [1600, 1000]]) {
    assert.deepEqual(layout(width, height), [undefined, '0 100000 auto', undefined, undefined], `${width} by ${height}`);
  }
});

test('the details say the English name beside a Chinese one, the access (the lead’s only in conductor mode), then the duty whole; the English UI says no second name', t => {
  const details = (language, id, conductor = true) => openMenu(dialogHarness(t, seatsInfo({ config: { roles: {}, conductor } }), { language }), id), duty = box => textOf(byAttr(box, 'className', 'seats-side-duty'));
  const lead = details('zh', 'orchestrator');
  assert.equal(textOf(byAttr(lead, 'className', 'seats-role-english')), 'Orchestrator');
  assert.equal(duty(lead), '只看不改任务调度、依赖管理、状态追踪、冲突协调');
  assert.equal(duty(details('zh', 'orchestrator', false)), '任务调度、依赖管理、状态追踪、冲突协调', 'alone, the lead does the work itself');
  assert.match(duty(details('zh', 'developer')), /^可改指定范围/);
  assert.match(duty(details('en', 'developer')), /^Change given files/);
  assert.equal(byAttr(details('en', 'developer'), 'className', 'seats-role-english'), undefined);
  const css = readCss('src/features/agents/seats-dialog.css');
  for (const rule of ['.seats-side-duty', '.seats-library-row > p']) {
    const { overflow, 'text-overflow': ellipsis, '-webkit-line-clamp': clamp } = css.rule(rule);
    assert.deepEqual([overflow, ellipsis, clamp], [undefined, undefined, undefined], `${rule} cuts nothing`);
  }
});

test('a tile puts the settings beside the model, and the model’s name keeps its room first', t => {
  const gem = byAttr(dialogHarness(t, seatsInfo(), { language: 'zh' }).render(), 'data-pick', 'orchestrator');
  const words = byAttr(gem, 'className', 'seats-gem-words');
  assert.deepEqual(findAll(words, node => /^seats-gem-(name|summary)$/.test(node.props.className)).map(node => node.props.className), ['seats-gem-name', 'seats-gem-summary']);
  const css = readCss('src/features/agents/seats-dialog.css');
  assertRule(css, '.seats-gem-name', { flex: 'none', 'max-width': '100%' });
  assertRule(css, '.seats-gem-summary', { flex: '0 1 auto' }, 'the settings give way before the name');
});

test('the project and template retain independent unsaved drafts', async t => {
  const h = dialogHarness(t, seatsInfo({ project: { designer: { model: 'haiku', effort: 'low' } } }));
  assert.equal(byAttr(h.render(), 'data-scope', 'project').props['aria-pressed'], true);
  byAttr(openMenu(h, 'qa'), 'data-assign', 'haiku').props.onClick();
  byAttr(h.render(), 'data-scope', 'template').props.onClick();
  assert.equal(byAttr(h.render(), 'data-save').props.disabled, true);
  byAttr(openMenu(h, 'qa'), 'data-assign', 'opus').props.onClick();
  byAttr(h.render(), 'data-save').props.onClick();
  await settle();
  assert.deepEqual(h.calls, [['template', null, { roles: { qa: { model: 'opus', effort: 'high' } } }, null]]);
  byAttr(h.render(), 'data-scope', 'project').props.onClick();
  assert.match(textOf(byAttr(h.render(), 'data-pick', 'qa')), /Haiku/);
});

test('the template scope says new projects use it by default', t => {
  const h = dialogHarness(t, seatsInfo());
  const project = h.render();
  assert.equal(byAttr(project, 'data-scope', 'template').props.title, 'New projects use this template by default');
});

test('the status counts the unsaved changes of the scope shown, and each scope’s button marks its own draft', t => {
  const h = dialogHarness(t, seatsInfo(), { language: 'zh' });
  const status = () => textOf(byAttr(h.render(), 'data-routing-status')), marks = () => findAll(h.render(), node => node.props['data-scope-unsaved']);
  assert.deepEqual([status(), marks().length], ['✓已保存', 0]);
  byAttr(openMenu(h, 'qa'), 'data-assign', 'haiku').props.onClick();
  assert.deepEqual([status(), marks().map(node => node.props['data-scope-unsaved'])], ['●1 处改动未保存', ['project']]);
  byAttr(h.render(), 'data-scope', 'template').props.onClick();
  assert.equal(status(), '✓已保存', 'the template has nothing unsaved; the project keeps its mark');
  byAttr(openMenu(h, 'qa'), 'data-assign', 'opus').props.onClick();
  assert.deepEqual([status(), marks().length], ['●1 处改动未保存', 2]);
});

// The workspace state main pushes: one project's panes, each with the switch main reports for its session.
const paneState = (...terminals) => ({ projects: [{ id: 'p1', terminals }, { id: 'p2', terminals: [
  { id: 'other', nativeRuntimeSessionId: 'x', switchState: { changeId: 1, phase: 'stable', outcome: 'failed', requestId: 'rx' } }] }] });
const failedPane = { id: 't1', nativeRuntimeSessionId: 's1', switchState: { changeId: 3, phase: 'stable', outcome: 'failed', requestId: 'r1', reason: 'x' } };
const movingPane = { id: 't2', nativeRuntimeSessionId: 's2', switchState: { changeId: 2, phase: 'waiting-turn', requestId: null } };
const settledPane = { id: 't3', nativeRuntimeSessionId: 's3', switchState: { changeId: 1, phase: 'stable', outcome: 'switched', requestId: null } };

function switchHarness(t, reply = { ok: true, value: { accepted: true } }) {
  const answers = [];
  let push;
  const api = { getState: async () => ({ ok: true, value: paneState(failedPane, movingPane, settledPane) }), onState: listener => { push = listener; return () => {}; },
    nativeSession: { answer: async (...args) => { answers.push(args); return reply; } } };
  const h = dialogHarness(t, seatsInfo(), { language: 'zh', api });
  return Object.assign(h, { answers, push: state => push(state) });
}

test('a save says only that it is saved; the strip tells this project’s sessions still switching and the failed ones, and 重试切换 asks main again', async t => {
  const h = switchHarness(t);
  h.render(); await settle();
  const strip = () => [textOf(byAttr(h.render(), 'data-switching')), textOf(byAttr(h.render(), 'data-switch-failed'))];
  assert.deepEqual(strip(), ['1 个会话正在停止并切换到新配置', '1 个会话没切换成功，仍在用原配置重试切换'], 'another project and a finished switch are left out');
  byAttr(openMenu(h, 'qa'), 'data-assign', 'haiku').props.onClick();
  byAttr(h.render(), 'aria-label', '关闭').props.onClick();
  byAttr(h.render(), 'data-discard').props.onClick();
  assert.deepEqual([h.calls, h.answers], [[], []], 'an edit given up neither saves nor touches a session');
  byAttr(h.render(), 'data-retry-switch').props.onClick();
  await settle();
  assert.deepEqual(h.answers, [['t1', 's1', 'r1', { switch: { changeId: 3, requestId: 'r1', action: 'retry' } }]]);
  h.push(paneState({ ...failedPane, switchState: { changeId: 4, phase: 'switching', requestId: null } }, movingPane));
  assert.deepEqual(strip(), ['2 个会话正在停止并切换到新配置', '']);
});

test('a retry main refuses or no longer takes is said in words, and a failed switch without a request id offers none', async t => {
  const refused = switchHarness(t, { ok: false, error: 'gone' });
  refused.render(); await settle();
  byAttr(refused.render(), 'data-retry-switch').props.onClick();
  await settle();
  assert.match(textOf(refused.render()), /没能重试切换：gone/);
  const stale = switchHarness(t, { ok: true, value: { accepted: false } });
  stale.render(); await settle();
  byAttr(stale.render(), 'data-retry-switch').props.onClick();
  await settle();
  assert.match(textOf(stale.render()), /会话或路由已变化/);
  stale.push(paneState({ ...failedPane, switchState: { ...failedPane.switchState, requestId: null } }));
  assert.equal(byAttr(stale.render(), 'data-retry-switch'), undefined);
});

test('the routing key puts a saved lead setting the conversation does not run yet after what it runs, for an effort, fast or Antigravity change', async t => {
  const shown = async (current, effective) => {
    globalThis.window = { agentrix: { routingSeats: async () => seatsInfo({ current: { ...DEFAULTS, orchestrator: current },
      effective: { ...DEFAULTS, orchestrator: effective } }), onRouting: () => () => {} } };
    const key = mount(t, 'RoutingKeyCard.tsx', 'RoutingKeyCard', { projectId: 'p1', terminalId: 't1', sessionId: 's1' }, {});
    key.render(); await settle();
    const tree = key.render(), target = byAttr(tree, 'data-routing-target');
    return target && [textOf(target), target.props.title, tree.props['aria-description']];
  };
  assert.equal(await shown({ model: 'opus', effort: 'high' }, { model: 'opus', effort: 'high' }), undefined);
  assert.deepEqual(await shown({ model: 'opus', effort: 'high' }, { model: 'opus', effort: 'xhigh' }),
    [' → Opus · xhigh', 'Set to Opus · xhigh; this conversation still runs Opus · high', 'Set to Opus · xhigh; this conversation still runs Opus · high']);
  assert.equal((await shown({ model: 'gpt-6.2-sol', effort: 'high' }, { model: 'gpt-6.2-sol', effort: 'high', fast: true }))[0], ' → GPT-6.2-Sol · high · Fast');
  assert.equal((await shown({ model: 'agy:gemini-4-neon', effort: 'high' }, { model: 'agy:gemini-4-neon', effort: 'low' }))[0], ' → Gemini 4 Neon · low');
});

test('closing with an unsaved draft asks once, inline, before discarding', t => {
  const h = dialogHarness(t, seatsInfo());
  let tree = h.render();
  byAttr(tree, 'data-pick', 'qa').props.onClick(pickButton('qa'));
  byAttr(models(h.render()), 'data-assign', 'haiku').props.onClick();
  byAttr(h.render(), 'aria-label', 'Close').props.onClick();
  assert.deepEqual(h.closed, [], 'the first close only asks');
  tree = h.render();
  assert.ok(find(tree, node => node.props.role === 'alertdialog'));
  byAttr(tree, 'data-keep').props.onClick();
  assert.equal(find(h.render(), node => node.props.role === 'alertdialog'), undefined);
  byAttr(h.render(), 'aria-label', 'Close').props.onClick();
  byAttr(h.render(), 'data-discard').props.onClick();
  assert.equal(h.closed.length, 1);
});

test('a file-watch refresh does not replace a draft’s compare-and-swap digest', async t => {
  // A file that waits for the owner's word cannot be read into the draft: the draft keeps its base and waits for a reload.
  const info = seatsInfo({ project: { developer: { model: 'haiku', effort: 'low' } } });
  const h = dialogHarness(t, info);
  byAttr(openMenu(h, 'architect'), 'data-assign', 'sonnet').props.onClick();
  h.deliver({ ...info, routing: source({ state: 'rejected', digest: 'fresh', actions: ['overwrite'] }) });
  await settle();
  const save = byAttr(h.render(), 'data-save');
  assert.equal(save.props.disabled, true);
  save.props.onClick(); await settle();
  assert.deepEqual(h.calls, []);
  assert.match(textOf(h.render()), /changed on disk/i);
  h.deliver({ ...info, routing: source({ digest: 'fresh' }) }); await settle(); h.render();
  assert.ok(!byAttr(h.render(), 'data-reload-routing'), 'once it can be read, the edit goes on top of it');
  byAttr(h.render(), 'data-save').props.onClick(); await settle();
  assert.equal(h.calls[0][3], 'fresh');
});

test('another save under unsaved edits is taken over with the edits kept, and only a role both changed is asked about', async t => {
  const at = (project, digest) => seatsInfo({ project, routing: source({ digest }) }), seat = model => ({ model, effort: 'high' });
  for (const [answer, model] of [['data-clash-mine', 'haiku'], ['data-clash-theirs', 'opus']]) {
    const h = dialogHarness(t, at({}, 'one'));
    byAttr(openMenu(h, 'architect'), 'data-assign', 'sonnet').props.onClick();
    h.deliver(at({ designer: seat('haiku') }, 'two')); await settle(); h.render();
    assert.deepEqual([modelOn(h.render(), 'architect'), modelOn(h.render(), 'designer')], ['Sonnet', 'Haiku']);
    assert.equal(byAttr(h.render(), 'data-clash'), undefined, 'two different roles are no question');
    assert.match(textOf(byAttr(h.render(), 'data-routing-status')), /1 unsaved change/);
    byAttr(openMenu(h, 'qa'), 'data-assign', 'haiku').props.onClick();
    h.deliver(at({ designer: seat('haiku'), qa: seat('opus') }, 'three')); await settle(); h.render();
    assert.match(textOf(byAttr(h.render(), 'data-clash')), /QA/);
    assert.deepEqual([modelOn(h.render(), 'qa'), byAttr(h.render(), 'data-save').props.disabled], ['Haiku', true], 'nothing is lost or saved before the answer');
    byAttr(h.render(), answer).props.onClick(); h.render();
    assert.equal(byAttr(h.render(), 'data-clash'), undefined);
    byAttr(h.render(), 'data-save').props.onClick(); await settle();
    const [, , { roles }, base] = h.calls[0];
    assert.deepEqual([base, roles.architect.model, roles.designer.model, roles.qa.model], ['three', 'sonnet', 'haiku', model]);
  }
});

for (const [scope, start, routing] of [['template', null, {}], ['project', 'p1', { remote: true, digest: null }]]) {
  test(`a ${scope} draft without a file goes on top of what was saved elsewhere`, async t => {
    const at = digest => seatsInfo({ project: start && {}, routing: source(routing), savedDigests: { [scope]: digest } });
    const h = dialogHarness(t, at('at-open'), { dialog: { projectId: start } });
    byAttr(openMenu(h, 'architect'), 'data-assign', 'sonnet').props.onClick();
    h.deliver(at('elsewhere')); await settle(); h.render();
    byAttr(h.render(), 'data-save').props.onClick(); await settle();
    assert.deepEqual([h.calls[0][0], h.calls[0][3], h.calls[0][2].roles.architect.model], [scope, 'elsewhere', 'sonnet']);
  });
}

test('an unsupported effort and an unwritable file have distinct localized save messages', () => {
  const zh = compile('RoutingReview.tsx', {}, { language: 'zh' }).routingError;
  const english = compile('RoutingReview.tsx', {}).routingError;
  assert.equal(zh({ code: 'invalid-effort' }), '此模型不支持这个思考强度。');
  assert.equal(zh({ code: 'file-unwritable' }), '无法写入路由文件。');
  assert.equal(english({ code: 'invalid-effort' }), 'This model does not support this reasoning effort.');
  assert.equal(english({ code: 'file-unwritable' }), 'Kapelo could not write the routing file.');
});

for (const dismissal of ['Escape', 'Keep editing']) test(`${dismissal} preserves the draft and restores focus inside the dialog`, t => {
  const h = dialogHarness(t, seatsInfo());
  const panel = tree => byAttr(tree, 'role', 'dialog');
  const control = () => ({ matches: () => false, focus() { document.activeElement = this; } });
  const previous = control(), first = control(), keep = control();
  const attached = new Set([previous, first, keep]);
  const panelNode = { contains: item => attached.has(item), querySelector: () => first };
  openMenu(h, 'qa');
  byAttr(h.render(), 'data-assign', 'haiku').props.onClick();
  const before = h.render();
  panel(before).props.ref.current = panelNode;
  previous.focus();
  byAttr(before, 'aria-label', 'Close').props.onClick();
  // Attach the prompt button before the focus effect runs, as React does on commit.
  h.render(tree => { byAttr(tree, 'data-keep').props.ref.current = keep; });
  assert.equal(document.activeElement, keep);
  const prompt = h.render();
  if (dismissal === 'Escape') panel(prompt).props.onKeyDown(keyEvent('Escape'));
  else { attached.delete(previous); byAttr(prompt, 'data-keep').props.onClick(); }
  document.activeElement = null;
  const after = h.render();
  assert.equal(byAttr(after, 'role', 'alertdialog'), undefined);
  assert.equal(document.activeElement, dismissal === 'Escape' ? previous : first);
  assert.match(textOf(after), /1 unsaved change/);
  panel(after).props.onKeyDown(keyEvent('Escape'));
  assert.ok(byAttr(h.render(), 'role', 'alertdialog'), 'the next Escape still reaches the dialog');
  assert.deepEqual(h.closed, []);
});

// ---- catalog-driven dialog (round cat-r1): the menu follows each row, a typed-in id is accepted by the helper's syntax, the lists can be refreshed ----
const openMenu = (h, slot) => { byAttr(h.render(), 'data-pick', slot).props.onClick(pickButton(slot)); return liveMenu(h); };
const optionValues = select => findAll(select, node => node.type === 'option').map(node => node.props.value);
const assignable = menu => findAll(menu, node => node.props.role === 'menuitemradio').map(node => node.props['data-assign']);
const roleMenu = tree => find(tree, node => /^seats-menu( |$)/.test(node.props.className));
const liveMenu = h => { const tree = h.render(); return roleMenu(tree) ?? models(tree); };
const openRoleMenu = (h, slot) => { openMenu(h, slot); byAttr(h.render(), 'data-role-more', slot).props.onClick(pickButton(slot)); return liveMenu(h); };
const openTray = h => { byAttr(h.render(), 'data-palette-toggle').props.onClick(); return h.render(); };
const modelOn = (tree, slot) => textOf(byAttr(byAttr(tree, 'data-pick', slot), 'className', 'seats-gem-name'));
const typeCustom = (h, text) => byAttr(liveMenu(h), 'data-custom-input').props.onChange({ target: { value: text } });
const applyCustom = h => byAttr(liveMenu(h), 'data-custom-apply').props.onClick();

// A team grid for the shared reorder hook: cards in a 4-column grid of 100 px cells 10 px apart, inside a scrolling chart.
function teamGrid(h) {
  const ids = () => findAll(h.render(), node => node.props['data-role-slot']).map(node => node.props['data-role-slot']);
  const rect = (left, top, width = 100, height = 100) => ({ left, top, width, height, right: left + width, bottom: top + height });
  const animate = () => ({ finished: Promise.resolve(), cancel() {}, finish() {}, playState: 'finished' });
  const slot = id => ({ dataset: { roleSlot: id }, offsetWidth: 100, offsetHeight: 100,
    get offsetLeft() { return ids().indexOf(id) % 4 * 110; }, get offsetTop() { return Math.floor(ids().indexOf(id) / 4) * 110; },
    getBoundingClientRect() { return rect(this.offsetLeft, this.offsetTop); }, getClientRects() { return [this.getBoundingClientRect()]; }, animate });
  const card = id => ({ dataset: { seat: id }, style: { setProperty() {} }, getBoundingClientRect: () => slot(id).getBoundingClientRect(), animate });
  const area = { scrollTop: 0, getBoundingClientRect: () => rect(0, 0, 1000, 1000) };
  const grid = { scrollLeft: 0, scrollTop: 0, closest: () => area, querySelectorAll: () => ids().map(slot), getBoundingClientRect: () => rect(0, 0, 1000, 1000),
    setPointerCapture() {}, hasPointerCapture: () => false, releasePointerCapture() {}, addEventListener() {}, removeEventListener() {} };
  const press = (id, { x = 50, y = 50, control = null } = {}) => find(h.render(), node => node.props.className?.startsWith('seats-team-grid'))
    .props.onPointerDown({ button: 0, isPrimary: true, pointerId: 1, clientX: x, clientY: y, currentTarget: grid,
      target: { closest: selector => /^\[data-(model-drag|retire-role)\]$/.test(selector) ? control : card(id) } });
  const pointer = (type, x, y) => h.fire(type, { pointerId: 1, clientX: x, clientY: y, preventDefault() {}, stopPropagation() {} });
  return { ids, press, pointer };
}

test('a card picked up leaves its slot as high as it was', t => {
  const h = dialogHarness(t, seatsInfo()), set = [], slot = { offsetHeight: 158, style: { setProperty: (...args) => set.push(args) } };
  const target = { closest: selector => selector === '[data-role-slot]' ? slot : null };
  find(h.render(), node => node.props.className?.startsWith('seats-team-grid')).props.onPointerDown({ button: 0, target });
  assert.deepEqual(set, [['--slot-height', '158px']]);
  assertRule(readCss('src/features/agents/seats-dialog.css'), '.seats-team-slot.drag-placeholder', { 'min-height': 'var(--slot-height)' });
});

test('team cards reorder by drag and by the role menu, and the order is saved', async t => {
  const info = { ...seatsInfo(), template: { roles: {}, conductor: true }, config: { roles: {}, conductor: true } };
  const h = dialogHarness(t, info);
  const frames = [];
  Object.assign(globalThis.window, { setTimeout: () => 0, clearTimeout() {}, getSelection: () => ({ removeAllRanges() {} }) });
  const restore = { raf: globalThis.requestAnimationFrame, caf: globalThis.cancelAnimationFrame, style: globalThis.getComputedStyle };
  Object.assign(globalThis, { requestAnimationFrame: fn => frames.push(fn), cancelAnimationFrame() {}, getComputedStyle: () => ({ transform: 'none' }) });
  t.after(() => Object.assign(globalThis, { requestAnimationFrame: restore.raf, cancelAnimationFrame: restore.caf, getComputedStyle: restore.style }));
  const grid = teamGrid(h);
  const shipped = ['product', 'architect', 'designer', 'developer', 'reviewer', 'qa'];
  assert.deepEqual(grid.ids(), shipped, 'the lead is not a slot; the rest start in shipped order');
  // The role menu: 前移 is off for the first card, 后移 moves it one place and says where it went.
  openRoleMenu(h, 'product');
  assert.equal(byAttr(liveMenu(h), 'data-move-role', '-1').props.disabled, true);
  byAttr(liveMenu(h), 'data-move-role', '1').props.onClick();
  assert.deepEqual(grid.ids().slice(0, 3), ['architect', 'product', 'designer']);
  assert.match(textOf(byAttr(h.render(), 'className', 'seats-notice')), /Product moved to position 2/);
  openRoleMenu(h, 'qa');
  assert.equal(byAttr(liveMenu(h), 'data-move-role', '1').props.disabled, true, '后移 is off for the last card');
  byAttr(liveMenu(h), 'data-move-role', '-1').props.onClick();
  assert.deepEqual(grid.ids().slice(-2), ['qa', 'reviewer']);
  // A press on a card's model line never lifts the card; a press that travels under 6 px and Escape mid-drag leave it in place.
  const before = grid.ids();
  grid.press('architect', { control: {} });
  grid.pointer('pointermove', 300, 50);
  grid.pointer('pointerup', 300, 50);
  grid.press('architect');
  grid.pointer('pointerup', 53, 52);
  grid.press('architect');
  grid.pointer('pointermove', 300, 50);
  h.fire('keydown', { key: 'Escape', preventDefault() {}, stopPropagation() {} });
  while (frames.length) frames.shift()(0);
  await settle();
  assert.deepEqual(grid.ids(), before, 'nothing moved');
  // A drag past 6 px lands where the pointer is released, also when no move reached that cell first.
  grid.press('architect');
  grid.pointer('pointermove', 60, 50);
  grid.pointer('pointerup', 350, 50);
  while (frames.length) frames.shift()(0);
  await settle();
  assert.deepEqual(grid.ids().slice(0, 4), ['product', 'designer', 'developer', 'architect']);
  byAttr(h.render(), 'data-save').props.onClick();
  await settle();
  const order = ['product', 'designer', 'developer', 'architect', 'qa', 'reviewer'];
  assert.deepEqual(h.calls, [['project', 'p1', { roles: {}, order, conductor: true }, 'at-open']]);
  // The saved order comes back from main in the role list and the config, and a drag back to the shipped order drops it.
  h.deliver({ ...info, config: { roles: {}, conductor: true, order }, roles: order.map(id => info.roles.find(role => role.id === id)).concat(info.roles[0]),
    shippedOrder: info.roles.map(role => role.id) });
  await settle();
  assert.deepEqual(grid.ids(), order);
  assert.match(textOf(byAttr(h.render(), 'data-routing-status')), /Saved/);
  assert.equal(byAttr(h.render(), 'data-reset').props.disabled, false, 'a saved order can be reset');
  assert.deepEqual(seatsLib.cleanDraft(info, { roles: {}, order: shipped }), { roles: {} }, 'the shipped order is not written');
});

test('the dialog gives an unlisted model the shared fallback rank', () => {
  assert.equal(rowFor(catalog(), 'gpt-6.2-sol-mini').rank, 1, 'an id the catalog does not list ranks by the same rule');
});

test('a typed-in model the list does not know has no fast until a list says so, whatever its agent can set', () => {
  for (const model of ['gpt-6.2-sol-mini', 'claude-opus-9-9']) {
    const row = rowFor(catalog(), model);
    assert.equal(row.fast, false, model);
    assert.equal(row.fastReason, 'unknown', model);
  }
  const map = { designer: { model: 'gpt-6.2-sol-mini', effort: 'high' } };
  assert.deepEqual(setFast(map, 'designer', true, catalog()), { ok: false, reason: 'fast' }, 'the dialog refuses fast as main does');
});

test('effort and fast follow the model’s own row: listed efforts, fast only where the row says so, turning fast off always allowed', () => {
  const rows = catalog({ opus: { fast: true, efforts: ['low', 'high', 'ultra'] }, 'gpt-6.2-sol': { efforts: ['medium', 'high'] } });
  const map = clone(DEFAULTS);
  assert.equal(setEffort(map, 'architect', 'ultra', rows).map.architect.effort, 'ultra', 'a level only this row lists is accepted');
  assert.deepEqual(setEffort(map, 'architect', 'max', rows), { ok: false, reason: 'effort' }, 'a base level the row does not list is refused');
  assert.deepEqual(setEffort(map, 'developer', 'low', rows), { ok: false, reason: 'effort' });
  assert.equal(setFast(map, 'architect', true, rows).map.architect.fast, true, 'a Claude row that lists fast takes it');
  assert.deepEqual(setFast(map, 'designer', true, rows), { ok: false, reason: 'fast' });
  assert.equal(setFast({ ...map, designer: { model: 'sonnet', effort: 'high', fast: true } }, 'designer', false, rows).ok, true, 'a stale fast flag can still be turned off');
  assert.equal(firstRefusal({ ...map, architect: { model: 'opus', effort: 'ultra', fast: true } }, rows), null);
  assert.equal(firstRefusal({ ...map, architect: { model: 'opus', effort: 'max' } }, rows).code, 'invalid-effort');
  assert.equal(firstRefusal({ ...map, developer: { model: 'gpt-6.2-sol', effort: 'high', fast: true } }, catalog({ 'gpt-6.2-sol': { fast: false } })).code, 'fast-not-allowed', 'a GPT row without fast refuses it too');
  assert.equal(assignModel({ ...map, designer: { model: 'sonnet', effort: 'high', fast: true } }, 'designer', 'opus', rows).map.designer.fast, true, 'a Claude seat with fast keeps it into a fast-capable Claude row');
  assert.equal(assignModel(map, 'designer', 'opus', rows).map.designer.fast, false, 'fast does not start on for Claude');
  assert.deepEqual(assignModel({ ...map, designer: { model: 'sonnet', effort: 'max' } }, 'designer', 'opus', rows).map.designer, { model: 'opus', effort: 'high', fast: false }, 'an effort the row lacks falls to high');
});

test('a typed-in model id follows the helper’s syntax and the orchestrator can use either family', () => {
  const map = clone(DEFAULTS);
  assert.equal(assignCustom(map, 'orchestrator', 'gpt-new', catalog()).map.orchestrator.model, 'gpt-new');
  assert.equal(assignCustom(map, 'orchestrator', 'claude-new', catalog()).map.orchestrator.model, 'claude-new');
  assert.deepEqual(assignCustom(map, 'orchestrator', 'not valid!', catalog()), { ok: false, reason: 'invalid-id' });
});

test('the 更换 menu lists the row’s own efforts, switches fast only where the row has it, says why not, and notes Opus fast billing', t => {
  const rows = catalog({ 'gpt-6.2-sol': { efforts: ['low', 'high', 'ultra'] }, opus: { fast: true }, sonnet: { fastReason: 'unsupported' }, haiku: { fastReason: 'agent-tool' } });
  const h = dialogHarness(t, seatsInfo({ catalog: rows }));
  let menu = openMenu(h, 'developer');
  const choices = findAll(byAttr(menu, 'data-effort', 'developer'), node => node.props['data-pop-effort']);
  assert.deepEqual(choices.map(node => node.props['data-pop-effort']), ['low', 'high', 'ultra'], 'the effort menu is the row’s list');
  assert.deepEqual(choices.map(textOf), ['low', 'high', 'ultra'], 'English keeps each level’s own name');
  const chinese = openMenu(dialogHarness(t, seatsInfo({ catalog: catalog({ 'gpt-6.2-sol': { efforts: ['low', 'medium', 'high', 'xhigh', 'max'] } }) }), { language: 'zh' }), 'developer');
  const levels = findAll(byAttr(chinese, 'data-effort', 'developer'), node => node.props['data-pop-effort']);
  assert.deepEqual(levels.map(node => [node.props['data-pop-effort'], textOf(node)]),
    [['low', '低'], ['medium', '中'], ['high', '高'], ['xhigh', '超高'], ['max', '最高']], 'Chinese words on the buttons, the saved value unchanged');
  assert.equal(byAttr(menu, 'data-fast', 'developer').props.disabled, false);
  assert.equal(findAll(menu, node => node.props['data-fast-note'] !== undefined).length, 0, 'a GPT fast row has no billing note');
  menu = openMenu(h, 'architect');
  assert.equal(byAttr(menu, 'data-fast', 'architect').props.disabled, false, 'Opus lists fast');
  assert.match(textOf(byAttr(menu, 'data-fast-note')), /billed at a different price \(for example Opus fast\)/);
  byAttr(menu, 'data-fast', 'architect').props.onClick();
  assert.equal(byAttr(liveMenu(h), 'data-fast', 'architect').props['aria-checked'], true);
  menu = openMenu(h, 'designer');
  assert.equal(byAttr(menu, 'data-fast', 'designer').props.disabled, true, 'Sonnet has no fast');
  assert.match(textOf(byAttr(menu, 'data-fast-note')), /does not support fast mode/);
  const agentTool = dialogHarness(t, seatsInfo({ catalog: catalog({ sonnet: { fastReason: 'agent-tool' } }) }));
  assert.match(textOf(byAttr(openMenu(agentTool, 'qa'), 'data-fast-note')), /through the Agent tool/);
  const unknown = dialogHarness(t, seatsInfo({ catalog: catalog({ sonnet: { fastReason: 'unknown' } }) }));
  assert.match(textOf(byAttr(openMenu(unknown, 'designer'), 'data-fast-note')), /not known yet/);
});

// Ultrafast: a row with ultrafast: true offers 关 / 快速 / 极速; a model change keeps only what the new row has.
const ultraRows = () => [...catalog({ 'gpt-6.2-sol': { ultrafast: true }, opus: { fast: true } }), row('gpt-6.1-sol', 'GPT-6.1-Sol', 'codex', 3)];

test('ultrafast turns on only where the row offers it, never equals fast, and drops to fast or off on a model change', () => {
  const map = clone(DEFAULTS), rows = ultraRows();
  assert.equal(setFast(map, 'developer', 'ultrafast', rows).map.developer.fast, 'ultrafast');
  assert.deepEqual(setFast(map, 'developer', 'ultrafast', catalog()), { ok: false, reason: 'ultrafast' }, 'a fast-only row refuses ultrafast');
  assert.deepEqual(setFast(map, 'architect', 'ultrafast', rows), { ok: false, reason: 'ultrafast' }, 'Opus lists fast, not ultrafast');
  const ultra = { ...map, developer: { model: 'gpt-6.2-sol', effort: 'high', fast: 'ultrafast' } };
  assert.equal(firstRefusal(ultra, rows), null);
  assert.equal(firstRefusal(ultra, catalog()).code, 'fast-not-allowed', 'main’s refusal is shown before saving');
  assert.equal(seatsLib.sameSeat(ultra.developer, map.developer), false, 'fast and ultrafast are different settings');
  assert.deepEqual(assignModel(ultra, 'developer', 'gpt-6.1-sol', rows).map.developer, { model: 'gpt-6.1-sol', effort: 'high', fast: true }, 'ultrafast drops to fast');
  assert.deepEqual(assignModel(ultra, 'developer', 'sonnet', rows).map.developer, { model: 'sonnet', effort: 'high' }, 'and to off where there is no fast');
  assert.deepEqual(assignModel(ultra, 'developer', 'opus', rows).map.developer, { model: 'opus', effort: 'high', fast: false }, 'a Claude row never inherits it');
  const swapped = swapSlots({ ...ultra, architect: { model: 'gpt-6.1-sol', effort: 'high', fast: true } }, 'developer', 'architect', rows).map;
  assert.equal(swapped.architect.fast, 'ultrafast', 'a swap moves each model with its own setting');
  assert.equal(swapped.developer.fast, true);
  assert.equal(seatsLib.updateDraftSeats({ roles: {} }, map, ultra).roles.developer.fast, 'ultrafast', 'the draft keeps ultrafast');
});

test('the 更换 menu shows 关 / 快速 / 极速 for an ultrafast row, keeps the switch for a fast-only row, and saves 极速', async t => {
  const h = dialogHarness(t, seatsInfo({ catalog: ultraRows() }));
  let menu = openMenu(h, 'developer');
  assert.equal(byAttr(menu, 'data-fast', 'developer'), undefined, 'no on/off switch beside the three choices');
  const choices = () => findAll(byAttr(liveMenu(h), 'data-fast-tiers', 'developer'), node => node.props['data-pop-fast']);
  assert.deepEqual(choices().map(node => [node.props['data-pop-fast'], textOf(node), node.props['aria-pressed']]),
    [['false', 'Off', false], ['true', 'Fast', true], ['ultrafast', 'Ultrafast', false]]);
  assert.equal(byAttr(menu, 'data-fast-tiers', 'developer').props['aria-label'], 'Developer fast mode');
  choices()[2].props.onClick();
  assert.deepEqual(choices().map(node => node.props['aria-pressed']), [false, false, true]);
  assert.match(textOf(byAttr(h.render(), 'data-pick', 'developer')), /high · Ultrafast/);
  menu = openMenu(h, 'architect');
  assert.equal(byAttr(menu, 'data-fast-tiers', 'architect'), undefined, 'a fast-only row is unchanged');
  assert.equal(byAttr(menu, 'data-fast', 'architect').props.role, 'switch');
  menu = openMenu(h, 'designer');
  assert.equal(byAttr(menu, 'data-fast', 'designer').props.disabled, true, 'a row without fast keeps its disabled switch');
  assert.match(textOf(byAttr(menu, 'data-fast-note')), /does not support fast mode/);
  byAttr(h.render(), 'data-save').props.onClick();
  await settle();
  assert.deepEqual(h.calls.at(-1)[2].roles.developer, { model: 'gpt-6.2-sol', effort: 'high', fast: 'ultrafast' });
});

// A project's routing file behind main's own store and calls.
function routingFile(t, getModels) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-seat-effort-')));
  const project = { id: 'p1', path: path.join(root, 'project') };
  t.after(() => fs.promises.rm(root, { recursive: true, force: true }));
  fs.mkdirSync(project.path);
  const store = new RoutingStore({
    guideFile: path.join(__dirname, '../resources/routing/model-routing.md'), dataDir: path.join(root, 'profile'),
    getProjects: () => [project], getAgents: () => ({ claude: { installed: true }, codex: { installed: true }, agy: { installed: true } }), getModels,
  });
  t.after(() => store.close());
  const handlers = new Map();
  registerRoutingIpc({ handle: (name, fn) => handlers.set(name, fn), routing: store });
  return { store, project, handlers, read: () => handlers.get('routing:seats')(project.id),
    readDisk: () => JSON.parse(fs.readFileSync(path.join(project.path, '.agentrix', 'routing.json'), 'utf8')) };
}

test('every effort shown for Claude, Codex and Antigravity saves through the dialog and reads back from the project file', async t => {
  const cases = [
    ['orchestrator', 'claude-fable-5-2', CLAUDE_EFFORTS],
    ['backend', 'gpt-6.2-sol', [...GPT_EFFORTS, 'max', 'ultra']],
    ['architect', 'gemini-4-carbon', ['low', 'medium', 'high']],
    ['qa', 'gemini-4-neon', GPT_EFFORTS],
  ];
  const { store, project, handlers, read, readDisk } = routingFile(t, () => cases.map(([, model, efforts]) => ({ model, efforts, fast: model === 'gpt-6.2-sol' })));
  const roles = Object.fromEntries(cases.map(([slot, model]) => [slot, { model, effort: 'high' }]));
  // Only enabled members keep an order; with no team set up every role but the lead starts in the library.
  for (const slot of ['backend', 'qa', 'architect']) roles[slot].enabled = true;
  const seed = { roles, conductor: true, order: ['backend', 'qa', 'architect'] };
  assert.equal(store.setRouting('project', project.id, seed, null).ok, true);
  const order = readDisk().order;
  assert.deepEqual(order.slice(0, seed.order.length), seed.order);
  for (const [slot, model, efforts] of cases) {
    for (const effort of efforts) await t.test(`${model} · ${effort}`, async t => {
      let saved;
      const h = dialogHarness(t, read(), { api: {
        routingSeats: async () => read(),
        saveRouting: (...args) => { saved = handlers.get('routing:save')(...args); return saved; },
      } });
      const menu = openMenu(h, slot);
      const buttons = findAll(byAttr(menu, 'data-effort', slot), node => node.props['data-pop-effort']);
      assert.deepEqual(buttons.map(node => node.props['data-pop-effort']), efforts);
      byAttr(menu, 'data-pop-effort', effort).props.onClick();
      const save = byAttr(h.render(), 'data-save');
      assert.equal(save.props.disabled, false);
      save.props.onClick();
      assert.ok(saved, 'the dialog sent the draft to main');
      const answer = await saved, file = readDisk(), info = read();
      assert.deepEqual(answer, { ok: true, digest: info.routing.digest }, 'main answers with the file it wrote');
      assert.equal(file.roles[slot].effort, effort);
      assert.deepEqual(file.order, order);
      assert.equal(info.routing.state, 'trusted');
      assert.equal(info.effective[slot].effort, effort);
      if (slot === 'orchestrator') assert.equal(info.leads.claude.effort, effort);
    });
  }
  store.getModels = () => [];
  assert.equal(read().routing.state, 'trusted');
  assert.equal(read().config.roles.backend.effort, 'ultra', 'the saved Codex effort survives an empty model catalog');
});

test('其他模型… takes an id in the menu: a good id is assigned and saved, a refused one stays in the box with its reason', async t => {
  const h = dialogHarness(t, seatsInfo());
  byAttr(openMenu(h, 'developer'), 'data-custom').props.onClick();
  typeCustom(h, '-x'); applyCustom(h);
  assert.match(textOf(byAttr(liveMenu(h), 'data-custom-error')), /starts with a letter or digit/);
  assert.equal(h.calls.length, 0);
  typeCustom(h, 'gpt-6.3-sol');
  const enter = (isComposing, preventDefault) => byAttr(liveMenu(h), 'data-custom-input').props.onKeyDown({
    key: 'Enter', nativeEvent: { isComposing }, preventDefault,
  });
  enter(true, assert.fail);
  assert.ok(byAttr(liveMenu(h), 'data-custom-input'), 'IME confirmation leaves the box open');
  enter(false, () => {});
  assert.equal(byAttr(liveMenu(h), 'data-custom-input'), undefined, 'the box closes after an accepted id');
  const tree = h.render();
  assert.match(textOf(byAttr(tree, 'className', 'seats-notice')), /gpt-6\.3-sol/);
  byAttr(tree, 'data-save').props.onClick();
  await settle();
  // A typed-in model is not known to run fast, so the seat's fast is not carried over to it.
  assert.deepEqual(h.calls, [['project', 'p1', { roles: { developer: { model: 'gpt-6.3-sol', effort: 'high' } } }, 'at-open']]);
  // A custom model of the other family can be used by the orchestrator.
  const lead = dialogHarness(t, seatsInfo());
  byAttr(openMenu(lead, 'orchestrator'), 'data-custom').props.onClick();
  typeCustom(lead, 'claude-opus-9'); applyCustom(lead);
  assert.match(textOf(byAttr(lead.render(), 'data-seat', 'orchestrator')), /Opus 9/);
});

test('the Claude orchestrator can toggle Ultracode, show it on its card and include it in the save', async t => {
  const h = dialogHarness(t, seatsInfo());
  const toggle = () => byAttr(liveMenu(h), 'data-ultracode', 'orchestrator');
  const card = () => byAttr(h.render(), 'data-pick', 'orchestrator');
  assert.equal(byAttr(openMenu(h, 'designer'), 'data-ultracode'), undefined);
  openMenu(h, 'orchestrator');
  assert.equal(toggle().props['aria-checked'], false);
  assert.match(textOf(liveMenu(h)), /Uses multiple agents for every task, increasing usage/);
  toggle().props.onClick();
  assert.equal(toggle().props['aria-checked'], true);
  assert.match(textOf(card()), /high · Ultracode/);
  byAttr(h.render(), 'data-save').props.onClick();
  await settle();
  assert.deepEqual(h.calls, [['project', 'p1', { roles: { orchestrator: { ...DEFAULTS.orchestrator, ultracode: true } } }, 'at-open']]);
});

test('a Codex replacement clears the Claude orchestrator’s Ultracode switch and saved choice', async t => {
  const h = dialogHarness(t, seatsInfo({ project: { orchestrator: { ...DEFAULTS.orchestrator, ultracode: true } } }));
  byAttr(openMenu(h, 'orchestrator'), 'data-assign', 'gpt-6.2-sol').props.onClick();
  assert.doesNotMatch(textOf(byAttr(h.render(), 'data-pick', 'orchestrator')), /Ultracode/);
  assert.equal(byAttr(openMenu(h, 'orchestrator'), 'data-ultracode'), undefined);
  byAttr(h.render(), 'data-save').props.onClick();
  await settle();
  assert.deepEqual(h.calls[0][2], { roles: { orchestrator: { model: 'gpt-6.2-sol', effort: 'high', fast: true } } });
});

test('the refresh button asks main for the seats, shows the new catalog and when each list was read, and says when it fails', async t => {
  const now = Date.now(), at = { claude: now - 3 * 3600000 - 1000, codex: null };
  const refreshed = seatsInfo({ catalog: [...catalog(), row('gpt-6.2-sol', 'GPT-6.2-Sol', 'codex', 3)], catalogAt: { claude: now, codex: now - 120000 } });
  const h = dialogHarness(t, seatsInfo({ catalogAt: at }), { refreshed });
  let tree = h.render();
  assert.match(byAttr(tree, 'data-catalog-at').props.title, /Claude 3 h ago · Codex not refreshed$/);
  byAttr(tree, 'data-refresh').props.onClick();
  await settle();
  assert.deepEqual(h.refreshes, [['p1', 't1', 'dialog'], ['p1', 't1', 'manual']], 'once when the dialog opens (throttled in main), once for the button (always)');
  tree = h.render();
  assert.match(byAttr(tree, 'data-catalog-at').props.title, /Claude just now · Codex 2 min ago$/);
  assert.match(textOf(byAttr(tree, 'className', 'seats-notice')), /Model lists refreshed/);
  assert.ok(assignable(openMenu(h, 'architect')).includes('gpt-6.2-sol'), 'the new model is offered');
  const failing = dialogHarness(t, seatsInfo(), { refreshError: 'probe timed out' });
  byAttr(failing.render(), 'data-refresh').props.onClick();
  await settle();
  const after = failing.render();
  assert.match(textOf(byAttr(after, 'className', 'seats-notice')), /Not refreshed: probe timed out/);
  assert.equal(byAttr(after, 'data-refresh').props.disabled, false, 'the button is usable again');
  const none = dialogHarness(t, seatsInfo());
  byAttr(none.render(), 'data-refresh').props.onClick();
  await settle();
  assert.match(textOf(byAttr(none.render(), 'className', 'seats-notice')), /Not refreshed: no seats information/);
  assert.deepEqual([ageOf(null, now), ageOf(now - 30000, now), ageOf(now - 90 * 60000, now), ageOf(now - 3 * 86400000, now)].map(age => `${age.unit}:${age.count}`), ['never:0', 'now:0', 'hour:1', 'day:3']);
});

test('刷新 says at once that it reads and keeps the old lists meanwhile, also while the opening read still runs', async t => {
  const answers = [], h = dialogHarness(t, seatsInfo());
  window.agentrix.refreshRouting = (...args) => new Promise(resolve => answers.push({ mode: args[2], resolve }));
  openTray(h);
  byAttr(h.render(), 'data-refresh').props.onClick();
  const shown = () => { const tree = h.render(), button = byAttr(tree, 'data-refresh'); return [button.props['aria-busy'], button.props.disabled, textOf(byAttr(tree, 'className', 'seats-notice'))]; };
  assert.deepEqual([answers.map(({ mode }) => mode), shown()], [['dialog'], [true, true, 'Reading…']], 'the click waits its turn, and says so');
  assert.ok(byAttr(h.render(), 'data-chip', 'opus'), 'the lists stay');
  answers[0].resolve(seatsInfo()); await settle();
  assert.deepEqual([answers.map(({ mode }) => mode), shown()], [['dialog', 'manual'], [true, true, 'Reading…']]);
  answers[1].resolve(seatsInfo()); await settle();
  assert.deepEqual(shown(), [false, false, 'Model lists refreshed']);
});

test('issues show on their seat until it is edited, a moved default is said, and a row that left the list is marked', t => {
  const rows = catalog({ sonnet: { listed: false } });
  const issues = [{ slot: 'designer', code: 'effort-unsupported', family: 'claude', model: 'sonnet', effort: 'max', efforts: ['low', 'high'] },
    { slot: 'developer', code: 'fast-unsupported', substitute: false },
    { slot: 'orchestrator', code: 'model-unlisted', family: 'claude', model: 'opus', substitute: 'opus' },
    { slot: 'reviewer', code: 'fast-unsupported', substitute: true }];
  const zh = dialogHarness(t, seatsInfo({ catalog: rows, issues }), { language: 'zh' });
  const zhMarks = findAll(zh.render(), node => node.props.className?.startsWith('seats-state'));
  assert.match(zhMarks[0].props.title, /不在当前列表.*保留你的选择/);
  assert.match(zhMarks[1].props.title, /不支持当前强度.*低、高/);
  assert.deepEqual(zhMarks.map(node => textOf(node)).slice(0, 2), ['不在最新列表', '强度不支持']);
  const h = dialogHarness(t, seatsInfo({ catalog: rows, issues, defaultsMoved: [{ seat: 'developer', from: 'gpt-6.2-sol', to: 'gpt-6.3-sol' }] }));
  let tree = h.render();
  const marks = findAll(tree, node => node.props.className?.startsWith('seats-state'));
  assert.deepEqual(marks.slice(2).map(node => node.props.title), [
    'Adjusted: this model does not support fast mode, so it was turned off',
    'Adjusted: this model does not support ultrafast mode; it runs fast']);
  assert.deepEqual(marks.slice(2).map(node => textOf(node)), ['Adjusted · fast off', 'Adjusted · fast instead'], 'ultrafast run as fast is said as such');
  assert.equal(issuesOf(seatsInfo({ issues }), 'developer').length, 1);
  assert.match(textOf(byAttr(tree, 'data-moved')), /Defaults moved to Developer: GPT-6\.2-Sol → gpt-6\.3-sol/);
  assert.ok(findAll(tree, node => node.props['data-unlisted'] !== undefined).length >= 1, 'Sonnet is marked as no longer listed');
  assert.match(textOf(byAttr(openMenu(h, 'designer'), 'data-assign', 'sonnet')), /Not in the latest list/);
  // Editing the seat makes its saved issue stale: the mark goes.
  byAttr(liveMenu(h), 'data-pop-effort', 'low').props.onClick();
  assert.equal(findAll(h.render(), node => node.props.className?.startsWith('seats-state')).length, 3);
  // A record without the new fields still renders (an older main).
  assert.match(byAttr(dialogHarness(t, seatsInfo()).render(), 'data-catalog-at').props.title, /Claude not refreshed · Codex not refreshed/);
});

test('the dialog reads once when it opens, keeps the opened info until the answer, and shows a moved default from any answer', async t => {
  const moved = [{ seat: 'developer', from: 'gpt-6.2-sol', to: 'gpt-6.3-sol' }];
  const h = dialogHarness(t, seatsInfo(), { refreshed: seatsInfo({ defaultsMoved: moved }) });
  let tree = h.render();
  assert.deepEqual(h.refreshes, [['p1', 't1', 'dialog']], 'one read on open');
  assert.equal(byAttr(tree, 'data-moved'), undefined, 'the note waits for the answer');
  assert.equal(findAll(tree, node => node.props.className === 'seats-notice' && textOf(node)).length, 0, 'an opening read says nothing while it works');
  await settle();
  assert.match(textOf(byAttr(h.render(), 'data-moved')), /Defaults moved to Developer: GPT-6\.2-Sol → gpt-6\.3-sol/);
  const quiet = dialogHarness(t, seatsInfo(), { refreshError: 'offline' });
  quiet.render(); await settle();
  assert.match(textOf(byAttr(quiet.render(), 'className', 'seats-notice')), /Not refreshed: offline/, 'a failed opening read keeps the info and says so');
  assert.ok(byAttr(quiet.render(), 'data-save'), 'the dialog still shows the info it opened with');
});

test('a 刷新 click during the opening read runs right after it, and an answer after the dialog closed is dropped', async t => {
  const h = dialogHarness(t, seatsInfo(), { refreshed: seatsInfo({ defaultsMoved: [{ seat: 'developer', from: 'gpt-6.2-sol', to: 'gpt-6.3-sol' }] }) });
  const first = h.render();
  assert.equal(byAttr(first, 'data-refresh').props.disabled, false, 'the button is usable during the opening read');
  byAttr(first, 'data-refresh').props.onClick();
  await settle();
  assert.deepEqual(h.refreshes.map(args => args[2]), ['dialog', 'manual'], 'the click waited for the opening read, then ran');
  const closing = dialogHarness(t, seatsInfo(), { refreshed: seatsInfo({ defaultsMoved: [{ seat: 'developer', from: 'a', to: 'b' }] }) });
  closing.render();
  closing.unmount();
  await settle();
  assert.equal(byAttr(closing.render(), 'data-moved'), undefined, 'no state is set after the dialog closed');
});

// ---- UI acceptance fixes (round cat-r1): alias = resolved id, short banner, menu and stage inside the viewport, family colours, agents not installed ----
const withAliases = (extra = {}) => catalog(extra).concat([row('claude-opus-5-5', 'Opus', 'claude', 3), row('claude-opus-5-4', 'Opus 5.4', 'claude', 3), row('claude-sonnet-5-5', 'Sonnet', 'claude', 2)]);


test('the moved-defaults note is a neutral banner and the discard question a warning one; only blocks are red', t => {
  const h = dialogHarness(t, seatsInfo({ defaultsMoved: [{ seat: 'developer', from: 'gpt-6.2-sol', to: 'gpt-6.3-sol' }] }));
  const tree = h.render();
  assert.equal(byAttr(tree, 'data-moved').props.className, 'seats-banner', 'no is-bad on the note');
  const css = readCss('src/features/agents/seats-dialog.css');
  assertRule(css, '.seats-banner', { border: '1px solid transparent', background: 'var(--bg-card)' }, 'the note is a card without a frame');
  assertRule(css, '.seats-banner.is-bad', { 'border-color': 'var(--danger)' });
  assertRule(css, '.seats-mk', { background: 'var(--agent-claude)' }, 'the family dots use the existing agent tokens');
  assertRule(css, '.seats-mk[data-family="codex"]', { background: 'var(--agent-codex)' });
  assertRule(css, '.seats-mk[data-family="agy"]', { background: 'var(--agent-agy)' });
  const themes = readCss('src/shared/styles/themes.css');
  assert.match(themes.rule(':root')['--agent-agy'] ?? '', /^#[0-9a-f]{6}$/i);
});

test('a default-move receipt survives a newer read and the first edit without collapsing the notice slot', async t => {
  const info = seatsInfo();
  const h = dialogHarness(t, info);
  let publish, finishOpening;
  window.agentrix.onRouting = listener => { publish = listener; return () => {}; };
  window.agentrix.routingSeats = async () => info;
  window.agentrix.refreshRouting = () => new Promise(resolve => { finishOpening = resolve; });
  h.render();
  publish();
  await settle();
  finishOpening({ ...info, defaultsMoved: [{ seat: 'developer', from: 'gpt-6.2-sol', to: 'gpt-6.3-sol' }] });
  await settle();
  assert.ok(byAttr(h.render(), 'data-moved'));
  byAttr(openMenu(h, 'architect'), 'data-assign', 'haiku').props.onClick();
  assert.equal(byAttr(h.render(), 'data-save').props.disabled, false);
  assert.match(textOf(byAttr(h.render(), 'data-moved')), /Defaults moved to Developer/);
  const css = readCss('src/features/agents/seats-dialog.css');
  assert.ok(css.rule('.seats-strip:not(:has(p, .seats-banner))'));
});

// ---- second acceptance round: no tile overlaps another, small-tile chips shorten and ellipsize, the one-click fix is chosen by rule ----

test('the card, banner, palette and menu name a Claude model by its release, and an alias by the release it runs', t => {
  assert.equal(shortLabel('Opus (follows latest)'), 'Opus (latest)');
  assert.equal(shortLabel('GPT-6.2-Sol'), 'GPT-6.2-Sol');
  const rows = catalog({ opus: { label: 'Opus (follows latest)' } });
  const h = dialogHarness(t, seatsInfo({ catalog: rows, defaultsMoved: [{ seat: 'architect', from: 'sonnet', to: 'opus' }] }));
  const tree = h.render();
  const slot = byAttr(tree, 'data-slot', 'architect');
  const gem = byAttr(slot, 'data-pick', 'architect');
  // No release of the line is listed: the alias is all there is to show, without "latest".
  assert.equal(textOf(find(gem, node => node.props.className === 'seats-gem-name')), 'Opus');
  assert.equal(gem.props.title, 'Opus · high');
  assert.equal(textOf(byAttr(openTray(h), 'data-chip', 'opus')), 'Opus');
  assert.match(textOf(byAttr(tree, 'data-moved')), /Opus/);
  assert.doesNotMatch(textOf(tree) + textOf(openMenu(h, 'architect')), /latest/);
  // With the release listed, the seat that holds the alias reads as that release and the alias chip is gone.
  const listed = [...rows, row('claude-opus-5-5', 'Opus', 'claude', 3), row('claude-opus-5', 'claude-opus-5', 'claude', 3)];
  const known = dialogHarness(t, seatsInfo({ catalog: listed }));
  const knownTree = openTray(known);
  assert.equal(textOf(find(byAttr(knownTree, 'data-slot', 'architect'), node => node.props.className === 'seats-gem-name')), 'Opus 5.5');
  assert.equal(textOf(byAttr(knownTree, 'data-chip', 'claude-opus-5-5')), 'Opus 5.5');
  assert.equal(findAll(knownTree, node => node.props['data-chip'] === 'opus').length, 0);
  const menu = openMenu(known, 'architect');
  assert.match(textOf(menu), /Opus 5\.5/);
  assert.equal(byAttr(menu, 'data-assign', 'opus').props['aria-checked'], true, 'the row that follows the latest release is ticked');
  assert.equal(byAttr(menu, 'data-assign', 'claude-opus-5-5').props['aria-checked'], false);
  const css = readCss('src/features/agents/seats-dialog.css');
  assertRule(css, '.seats-gem-name, .seats-gem-summary', { 'text-overflow': 'ellipsis' });
});

// Measured in the window: 当前 was 4.1:1 on its row's fill, the line over the settings 51 on 48, and a switch started 4px right of 强度.
test('the model menu’s 当前 reads on its filled row, its settings stand under a line one can see, and every setting’s name starts on one edge', () => {
  const css = readCss('src/features/agents/seats-dialog.css');
  assertRule(css, '.seats-menu-item[aria-checked="true"] small', { color: 'var(--text-2)' });
  assertRule(css, '.seats-menu-settings', { 'border-top': '1px solid var(--hairline)' });
  assertRule(css, '.seats-switch', { padding: '0' }, 'no padding before the name of a switch, as before 强度 and 速度');
});

// ---- layout A (round cat-r2): effort on the tile, menus that close, the grouped 模型盘 ----
// The owner's real catalog (28 models): three "follows latest" aliases, the bare-named rows, and the versioned ids of Claude and Codex.
const REAL = [
  row('opus', 'Opus (follows latest)', 'claude', 3, { source: 'alias', fast: true }), row('sonnet', 'Sonnet (follows latest)', 'claude', 2, { source: 'alias' }), row('haiku', 'Haiku (follows latest)', 'claude', 1, { source: 'alias' }),
  row('claude-opus-5[1m]', 'Opus', 'claude', 3), row('claude-fable-5-1[1m]', 'Fable', 'claude', 3), row('claude-sonnet-5[1m]', 'Sonnet', 'claude', 2), row('claude-haiku-4-5[1m]', 'Haiku', 'claude', 1),
  row('claude-fable-5-1', 'claude-fable-5-1', 'claude', 3), row('claude-opus-5', 'claude-opus-5', 'claude', 3), row('claude-sonnet-5', 'claude-sonnet-5', 'claude', 2), row('claude-fable-5', 'claude-fable-5', 'claude', 3),
  row('claude-opus-4-8', 'claude-opus-4-8', 'claude', 3), row('claude-opus-4-7', 'claude-opus-4-7', 'claude', 3), row('claude-sonnet-4-6', 'claude-sonnet-4-6', 'claude', 2), row('claude-opus-4-6', 'claude-opus-4-6', 'claude', 3),
  row('claude-opus-4-5-20251101', 'claude-opus-4-5-20251101', 'claude', 3), row('claude-haiku-4-5-20251001', 'claude-haiku-4-5-20251001', 'claude', 1),
  ...[['gpt-6.2-sol', 'GPT-6.2-Sol'], ['gpt-6.2-astra', 'GPT-6.2-Astra'], ['gpt-6.1-terra', 'GPT-6.1 Terra'], ['gpt-6.1-sol', 'GPT-6.1-Sol'], ['gpt-6-astra', 'GPT-6-Astra'], ['gpt-6-sol', 'GPT-6-Sol'],
    ['gpt-6-luna', 'GPT-6-Luna'], ['gpt-5.6-sol', 'GPT-5.6-Sol'], ['gpt-5.6-terra', 'GPT-5.6-Terra'], ['gpt-5.6-luna', 'GPT-5.6-Luna'], ['gpt-5.5', 'GPT-5.5']].map(([id, label]) => row(id, label, 'codex', 3)),
];
const lineNamed = (groups, family, name) => groups.find(group => group.family === family).lines.find(line => line.name === name);
const ids = rows => rows.map(entry => entry.model);

test('the 模型盘 groups the real 28-model catalog by family and line, aliases and the newest version first, older versions folded; a new line appears by itself', () => {
  const groups = paletteGroups(REAL);
  assert.deepEqual(groups.map(group => [group.family, group.shortLabel, group.total]), [['claude', 'Claude', 14], ['codex', 'Codex', 11]]);
  assert.deepEqual(groups[0].lines.map(line => line.name), ['Opus', 'Sonnet', 'Haiku', 'Fable'], 'Claude lines in catalog order');
  assert.deepEqual(groups[1].lines.map(line => line.name), ['Sol', 'Astra', 'Terra', 'Luna', ''], 'Codex lines, the unnamed one last');
  const opus = lineNamed(groups, 'claude', 'Opus');
  assert.deepEqual(ids(opus.shown), ['claude-opus-5[1m]', 'claude-opus-5'], 'the newest release; its alias reads the same and is not listed');
  assert.deepEqual(ids(opus.older), ['claude-opus-4-8', 'claude-opus-4-7', 'claude-opus-4-6', 'claude-opus-4-5-20251101'], 'older versions newest first, a date suffix is not a version');
  assert.deepEqual(ids(lineNamed(groups, 'claude', 'Fable').older), ['claude-fable-5'], 'Fable 5.1 is newer than 5');
  assert.equal(lineNamed(groups, 'claude', 'Haiku').older.length, 0, 'a line with nothing older has no fold');
  const sol = lineNamed(groups, 'codex', 'Sol');
  assert.deepEqual(ids(sol.shown), ['gpt-6.2-sol']);
  assert.deepEqual(ids(sol.older), ['gpt-6.1-sol', 'gpt-6-sol', 'gpt-5.6-sol']);
  assert.deepEqual(ids(lineNamed(groups, 'codex', '').shown), ['gpt-5.5']);
  const total = groups.flatMap(group => group.lines).reduce((n, line) => n + line.shown.length + line.older.length, 0);
  assert.equal(total, REAL.length - 3, 'every model but the three aliases is in exactly one place');
  const withNew = paletteGroups([...REAL, row('gpt-7-nova', 'GPT-7-Nova', 'codex', 3), row('gpt-6.9-nova', 'GPT-6.9-Nova', 'codex', 3), row('claude-quill-1', 'claude-quill-1', 'claude', 3)]);
  assert.deepEqual(ids(lineNamed(withNew, 'codex', 'Nova').shown), ['gpt-7-nova'], 'a new line is a new group, its newest first');
  assert.deepEqual(ids(lineNamed(withNew, 'codex', 'Nova').older), ['gpt-6.9-nova']);
  assert.deepEqual(ids(lineNamed(withNew, 'claude', 'Quill').shown), ['claude-quill-1']);
  assert.deepEqual(['Opus', 'Sol', ''].map((name, at) => lineOf(REAL.find(entry => entry.model === ['claude-opus-4-7', 'gpt-6-sol', 'gpt-5.5'][at]))), ['Opus', 'Sol', '']);
});

test('the search in the 模型盘 keeps only matching models, in their lines, and says when nothing matches', t => {
  const groups = paletteGroups(REAL, 'opus');
  assert.deepEqual(groups.map(group => group.family), ['claude'], 'a family with no match disappears');
  assert.deepEqual(groups[0].lines.map(line => line.name), ['Opus']);
  assert.equal(groups[0].lines[0].shown.length + groups[0].lines[0].older.length, 6, 'every Opus row matches, old ones too');
  assert.deepEqual(ids(lineNamed(paletteGroups(REAL, 'SOL'), 'codex', 'Sol').older), ['gpt-6.1-sol', 'gpt-6-sol', 'gpt-5.6-sol'], 'case does not matter');
  assert.deepEqual(paletteGroups(REAL, 'zzz'), []);
  const h = dialogHarness(t, seatsInfo({ catalog: REAL }));
  const tree = openTray(h);
  const chips = () => findAll(h.render(), node => node.props['data-chip'] !== undefined).map(node => node.props['data-chip']);
  assert.equal(chips().length, 13, 'the 12 older versions are folded away');
  byAttr(tree, 'data-palette-search').props.onChange({ target: { value: 'sol' } });
  assert.deepEqual(chips(), ['gpt-6.2-sol', 'gpt-6.1-sol', 'gpt-6-sol', 'gpt-5.6-sol'], 'search includes matching older versions');
  byAttr(h.render(), 'data-palette-search').props.onChange({ target: { value: 'zzz' } });
  assert.match(textOf(h.render()), /No matching models/);
});

test('the palette shows the newest of each line, folds earlier versions once per provider', t => {
  const h = dialogHarness(t, seatsInfo({ catalog: REAL }));
  const tree = openTray(h);
  const shown = () => findAll(h.render(), node => node.props['data-chip'] !== undefined).map(node => node.props['data-chip']);
  assert.ok(shown().includes('claude-opus-5') && !shown().includes('claude-opus-4-8'));
  const fold = byAttr(tree, 'data-fold', 'claude');
  assert.equal(textOf(fold), 'Earlier versions (6)');
  assert.equal(fold.props['aria-expanded'], false);
  fold.props.onClick();
  assert.ok(shown().includes('claude-opus-4-8') && shown().includes('claude-opus-4-5-20251101'), 'the Claude fold shows earlier Opus versions');
  assert.equal(byAttr(h.render(), 'data-fold', 'claude').props['aria-expanded'], true);
  byAttr(h.render(), 'data-fold', 'claude').props.onClick();
  assert.ok(!shown().includes('claude-opus-4-8'), 'and closes again');
  assert.equal(findAll(h.render(), node => node.props['data-fold'] !== undefined).length, 2, 'one fold per provider');
  const groups = findAll(h.render(), node => node.props['data-group'] !== undefined).map(node => node.props['data-group']);
  assert.deepEqual(groups, ['claude', 'codex']);
  const picker = openMenu(h, 'architect');
  assert.equal(byAttr(picker, 'data-assign', 'claude-opus-4-8'), undefined);
  byAttr(picker, 'data-picker-fold', 'claude').props.onClick();
  assert.ok(byAttr(liveMenu(h), 'data-assign', 'claude-opus-4-8'));
});

test('agy is grouped with an icon and its models can be assigned to the orchestrator and workers', t => {
  const model = 'gemini-4-neon', collision = 'agy:claude-opus-5-5';
  const installed = { claude: true, agy: true, codex: true };
  const models = seatModels.catalog(installed, [...catalog(), ...agyOptions.map(({ value, name }) => ({
    model: workerModelKey(value, 'agy'), label: name, efforts: ['low', 'high'], fast: false,
  }))]);
  assert.equal(rowFor(models, `agy:${model}`).model, model);
  assert.equal(sameModel(models, `agy:${model}`, model), true);
  assert.equal(sameModel(models, collision, 'claude-opus-5-5'), false);
  assert.equal(assignCustom(clone(DEFAULTS), 'architect', `agy:${model}`, models).map.architect.model, model);
  const h = dialogHarness(t, seatsInfo({ catalog: models, installed }));
  const group = byAttr(openTray(h), 'data-group', 'agy');
  assert.match(textOf(group), /Antigravity · 8/);
  assert.equal(textOf(byAttr(group, 'data-chip', model)), 'Gemini 4 Neon');
  assert.equal(textOf(byAttr(group, 'data-chip', collision)), 'claude-opus-5-5');
  assert.ok(find(group, node => node.type === AntigravityLogo));
  const lead = openMenu(h, 'orchestrator');
  assert.ok(byAttr(lead, 'aria-label', 'Antigravity'));
  byAttr(lead, 'data-assign', model).props.onClick();
  assert.equal(assignCustom(clone(DEFAULTS), 'orchestrator', model, models).map.orchestrator.model, model);
  const menu = openMenu(h, 'architect');
  assert.ok(byAttr(menu, 'aria-label', 'Antigravity'));
  assert.equal(byAttr(menu, 'data-assign', collision).props.title, 'claude-opus-5-5');
  byAttr(menu, 'data-assign', model).props.onClick();
  const controls = openMenu(h, 'architect');
  assert.ok(byAttr(controls, 'data-pop-effort', 'low'));
  assert.equal(byAttr(controls, 'data-tile-fast', 'architect'), undefined);
  assert.equal(byAttr(controls, 'data-ultracode', 'architect'), undefined);
});

test('an agy session is set in model routing as Codex is: the lead takes agy models and efforts and the routing key shows the running lead', async t => {
  const installed = { claude: true, agy: true, codex: true }, model = 'gemini-4-neon';
  const models = seatModels.catalog(installed, [...catalog(), ...agyOptions.map(({ value, name }) => ({
    model: workerModelKey(value, 'agy'), label: name, efforts: ['low', 'high'], fast: false,
  }))]);
  const info = seatsInfo({ catalog: models, installed, current: { ...DEFAULTS, orchestrator: { model, effort: 'high' } },
    currentRoles: team.roles.map(role => shipped(role)) });
  const h = dialogHarness(t, info);
  byAttr(openMenu(h, 'orchestrator'), 'data-assign', model).props.onClick();
  const lead = openMenu(h, 'orchestrator');
  assert.deepEqual(['low', 'high'].map(effort => !!byAttr(lead, 'data-pop-effort', effort)), [true, true], 'the lead offers the agy model’s own efforts');
  const key = mount(t, 'RoutingKeyCard.tsx', 'RoutingKeyCard', { projectId: 'p1', terminalId: 't1', sessionId: 's1' }, {});
  key.render();
  await settle();
  const tree = key.render();
  assert.match(textOf(byAttr(tree, 'data-seat', 'orchestrator')), /^Orchestratorhigh/);
  assert.match(textOf(byAttr(tree, 'className', 'activity-routing-group')), /^Gemini 4 NeonOrchestrator/, 'the key shows the agy lead the session runs');
  assert.equal(tree.type, 'section', 'the key is a read-only summary');
  assert.equal(tree.props.onClick, undefined, 'model routing opens from the bottom-left team entry, not the key');
});

test('an agy orchestration mode saved for a seat is shown as unlisted and keeps its ID', t => {
  const installed = { claude: true, agy: true, codex: true };
  const model = 'gemini-pro-orchestrator', project = { architect: { model, effort: 'default' } };
  const models = seatModels.catalog(installed, [...catalog(), { model }, { model: 'gemini-4-carbon' }]);
  const issues = seatModels.seatIssues(project, models);
  assert.deepEqual(issues, [{ slot: 'architect', code: 'model-unlisted', family: 'agy', model, substitute: model }]);
  assert.deepEqual(seatModels.resolveSeat(project.architect, DEFAULTS.architect, installed, models), project.architect);
  const h = dialogHarness(t, seatsInfo({ project, installed, catalog: models, issues }), { language: 'zh' });
  const seat = byAttr(h.render(), 'data-seat', 'architect');
  assert.match(textOf(byAttr(seat, 'data-pick', 'architect')), /gemini-pro-orchestrator/);
  const warning = find(seat, node => node.props.className?.startsWith('seats-state'));
  assert.match(warning.props.title, /不在当前列表.*保留你的选择/);
  assert.equal(byAttr(openMenu(h, 'architect'), 'data-assign', model), undefined);
});

test('Antigravity settings show the official instructions when missing and the version and path when installed', t => {
  const props = { agents: { npm: true, claude: { installed: true }, codex: { installed: false }, agy: { installed: false } }, visible: false };
  globalThis.window = { agentrix: {} };
  const h = mount(t, 'AgentsSettings.tsx', 'AgentsSettings', props, { '../../shared/platform': { isWindows: true } });
  const agyRow = () => find(h.render(), node => node.props.className === 'agent-setting' && textOf(node).includes('Antigravity CLI'));
  let row = agyRow();
  assert.match(textOf(row), /Not installed/);
  assert.match(textOf(row), /irm https:\/\/antigravity\.google\/cli\/install\.ps1 \| iex/);
  const link = find(row, node => node.type === 'a');
  assert.equal(link.props.href, 'https://antigravity.google/docs/getting-started?tab=cli');
  assert.equal(link.props.target, '_blank');
  assert.equal(find(row, node => node.type === 'button'), undefined);

  props.agents.agy = { installed: true, version: '1.5.18', fileShown: 'C:\\tools\\agy.exe' };
  row = agyRow();
  assert.match(textOf(row), /Installed · Version 1\.5\.18/);
  assert.equal(textOf(byAttr(row, 'className', 'agent-path')), 'C:\\tools\\agy.exe');
  assert.equal(find(row, node => node.type === 'a' || node.type === 'code'), undefined);
  props.agents.agy.version = '1.5.17';
  assert.match(textOf(agyRow()), /1\.5\.17.*too old.*1\.5\.18/i);
});

test('an installed agy whose models were never read explains the failure without an empty group or age tooltip', t => {
  const h = dialogHarness(t, seatsInfo({ installed: { claude: true, agy: true, codex: true }, catalogErrors: { agy: 'auth_required' } }));
  const tree = openTray(h);
  assert.equal(byAttr(tree, 'data-group', 'agy'), undefined);
  assert.doesNotMatch(byAttr(tree, 'data-catalog-at').props.title, /agy/);
  assert.match(textOf(byAttr(byAttr(tree, 'id', 'seats-model-tray'), 'role', 'status')), /Sign in to Antigravity to load models/);
  assert.match(textOf(byAttr(openMenu(h, 'architect'), 'data-picker-unread', 'agy')), /Sign in to Antigravity/, 'the role’s menu says it too');
});

// A failed read as main sends it: on SSH the family is refused and not installed, here a signed-out one is refused by its row alone.
function failedRead(family, model, { remote, error }) {
  const all = { claude: true, codex: true, agy: true }, why = remote ? 'link down' : 'not signed in';
  const refusals = remote || error === 'auth_required' ? { [family]: why } : {};
  return { installed: remote ? { ...all, [family]: false } : all, catalogErrors: { [family]: error },
    catalogAt: { claude: 1, codex: 1, agy: 1 }, catalog: seatModels.catalog(all, [...catalog(), { model, efforts: ['low', 'high'] }], refusals),
    ...(remote && { routing: source({ remote: true }), remoteRefusals: refusals, cliStates: { claude: 'ready', codex: 'ready', agy: 'ready', [family]: 'refused' } }) };
}
for (const [family, model, typed] of [['claude', 'claude-opus-5-5', 'claude-opus-9'], ['codex', 'gpt-6.4-sol', 'gpt-7-sol'], ['agy', 'gemini-4-carbon', 'gemini-4-neon']]) {
  for (const place of ['project', 'template', 'ssh']) for (const error of ['probe_failed', 'auth_required', 'no_models']) {
    // Claude Code on a server has no list read of its own.
    if (place === 'ssh' && family === 'claude') continue;
    test(`${family} · ${place} · ${error}: the last known models stay pickable, the menu says so with a refresh, and a typed name is taken`, async t => {
      const h = dialogHarness(t, seatsInfo(failedRead(family, model, { remote: place === 'ssh', error })),
        { language: 'zh', dialog: place === 'template' ? { projectId: undefined, terminalId: undefined } : {} });
      h.render();
      await settle();
      const menu = openMenu(h, 'architect'), note = byAttr(menu, 'data-list-note', family);
      assert.match(textOf(note), /可能不是最新/);
      byAttr(note, 'data-refresh-list').props.onClick();
      assert.equal(h.refreshes.at(-1)[2], 'manual', 'the note’s button reads again');
      assert.equal(byAttr(menu, 'data-assign', model).props.disabled, false);
      byAttr(menu, 'data-assign', model).props.onClick();
      assert.equal(find(openMenu(h, 'architect'), node => node.props['aria-checked'] === true && node.props['data-assign']).props['data-assign'], model);
      byAttr(liveMenu(h), 'data-custom').props.onClick();
      typeCustom(h, 'default'); applyCustom(h);
      assert.ok(byAttr(liveMenu(h), 'data-custom-error'), 'a word that is no model name is still refused');
      typeCustom(h, typed); applyCustom(h);
      assert.equal(byAttr(liveMenu(h), 'data-custom-input'), undefined, 'the typed name is taken');
      byAttr(h.render(), 'data-save').props.onClick();
      await settle();
      assert.equal(h.calls[0][2].roles.architect.model, typed);
    });
  }
}

test('a program that is missing or too old keeps its models greyed, and its typed names are still taken', t => {
  const info = seatsInfo({ installed: { claude: true, codex: true }, catalogErrors: { codex: 'cli_outdated' } });
  const h = dialogHarness(t, info);
  assert.equal(byAttr(openMenu(h, 'architect'), 'data-assign', 'gpt-6.2-sol').props.disabled, true);
  const off = catalog({ 'gpt-6.2-sol': { available: false } });
  assert.equal(assignCustom(clone(DEFAULTS), 'architect', 'gpt-6.2-sol', off).map.architect.model, 'gpt-6.2-sol');
});

test('the window and saving judge every depth alike, whatever the state of the list, and leave alone what a save does not change', () => {
  const all = { claude: true, codex: true, agy: true };
  const lists = [[], [{ model: 'gpt-6.4-sol', efforts: ['low', 'high'] }, { model: 'gemini-4-carbon', efforts: ['low', 'high'] }, { model: 'claude-opus-5-5', efforts: ['low', 'high'] }],
    [{ model: 'gpt-6.4-sol', efforts: ['low'], listed: false }, { model: 'gemini-4-carbon' }]];
  const main = (seat, rows, saved = null) => { try { seatModels.cleanSeat(seat, 'architect', rows, false, false, false, saved); return null; } catch (error) { return error.code; } };
  for (const list of lists) for (const refused of [{}, { codex: 'link down', agy: 'link down', claude: 'link down' }]) {
    const rows = seatModels.catalog(all, list, refused);
    for (const model of ['gpt-6.4-sol', 'gpt-6.1-sol', 'gemini-4-carbon', 'gemini-4-neon', 'opus', 'claude-opus-5-5']) {
      for (const effort of ['minimal', 'low', 'high', 'xhigh', 'max', 'ultra', 'Not a depth']) {
        const seat = { model, effort }, where = JSON.stringify([seat, list.length, refused]);
        assert.equal(firstRefusal({ architect: seat }, rows)?.code ?? null, main(seat, rows), where);
        assert.equal(firstRefusal({ architect: seat }, rows, { architect: seat }), null, where);
        assert.equal(main(seat, rows, seat), null, where);
      }
    }
  }
});

test('a depth is refused only when a list that was read rules it out for that model, also after a later failed read', async t => {
  const all = { claude: true, codex: true, agy: true }, depths = (h, slot) => findAll(byAttr(openMenu(h, slot), 'data-effort', slot),
    node => node.props['data-pop-effort']).map(node => node.props['data-pop-effort']);
  for (const [model, at, error] of [['gpt-6.1-sol', null, undefined], ['gpt-6.1-sol', null, 'probe_failed'], ['gemini-4-neon', null, 'probe_failed'], ['gpt-9', 1, undefined]]) {
    const h = dialogHarness(t, seatsInfo({ installed: all, catalog: seatModels.catalog(all, model === 'gpt-9' ? catalog() : []), catalogAt: { claude: at, codex: at, agy: at },
      catalogErrors: error && { codex: error, agy: error }, project: { architect: { model, effort: 'high' } } }));
    const shown = depths(h, 'architect');
    assert.deepEqual(['minimal', 'max', 'ultra'].filter(effort => !shown.includes(effort)), [], `${model}: nobody ruled these out`);
    byAttr(liveMenu(h), 'data-pop-effort', 'max').props.onClick();
    const save = byAttr(h.render(), 'data-save');
    assert.equal(save.props.disabled, false);
    save.props.onClick();
    await settle();
    assert.equal(h.calls[0][2].roles.architect.effort, 'max');
  }
  for (const error of [undefined, 'probe_failed', 'auth_required']) {
    const info = failedRead('agy', 'gemini-4-carbon', { remote: false, error });
    const h = dialogHarness(t, seatsInfo({ ...info, project: { architect: { model: 'gemini-4-carbon', effort: 'high' } } }));
    assert.deepEqual(depths(h, 'architect'), ['low', 'high'], `${error}: what the list confirmed stands`);
  }
});

test('the SSH model tray shows the list main read from the host and asks for no other', t => {
  const h = dialogHarness(t, seatsInfo({ routing: { ...source(), remote: true }, installed: { claude: true, codex: true, agy: true },
    catalog: [...catalog(), row('gemini-remote', 'Remote model', 'agy', 3, { available: true })] }));
  let asked = 0;
  window.agentrix.nativeSession = { remoteModels: async () => { asked++; return { ok: true, value: [] }; } };
  const chip = byAttr(openTray(h), 'data-chip', 'gemini-remote');
  assert.equal(chip.props['aria-disabled'], undefined);
  assert.equal(asked, 0);
});

test('beside an SSH project the template tab offers this computer’s models without the server’s refusals, and the project tab the server’s', t => {
  const why = 'server: no claude', all = { claude: true, codex: true, agy: true }, server = catalog({ opus: { available: false, reason: why }, sonnet: { available: false, reason: why } });
  const template = { conductor: true, roles: { architect: { model: 'opus', effort: 'high' } } }, custom = { 'x-mine': { from: 'developer', name: 'Mine', enabled: true } };
  const own = seatsInfo({ template, catalog: catalog(), installed: all });
  const h = dialogHarness(t, seatsInfo({ template, config: { conductor: true, roles: custom }, routing: source({ remote: true, layer: 'local' }), catalog: server,
    installed: { ...all, claude: false }, remoteRefusals: { claude: why }, thisComputer: own }));
  const offered = () => findAll(openMenu(h, 'architect'), node => node.props['data-assign']).filter(node => !node.props.disabled).map(node => node.props['data-assign']);
  assert.deepEqual(offered(), ['gpt-6.2-sol']);
  byAttr(h.render(), 'data-scope', 'template').props.onClick();
  const tree = h.render();
  assert.match(textOf(byAttr(tree, 'data-scope', 'project')), /SSH/, 'the project’s own button still says it is on a server');
  assert.equal(find(byAttr(tree, 'data-seat', 'architect'), node => /^seats-state/.test(node.props.className ?? '')), undefined, 'no server warning');
  assert.deepEqual(offered(), ['opus', 'sonnet', 'haiku', 'gpt-6.2-sol']);
  assert.deepEqual(findAll(h.render(), node => /seats-chip .*is-off/.test(node.props.className ?? '')), []);
  byAttr(h.render(), 'data-scope', 'project').props.onClick();
  assert.deepEqual(offered(), ['gpt-6.2-sol']);
});

test('every provider without models says why, Codex and Claude as well', t => {
  const h = dialogHarness(t, seatsInfo({ catalogErrors: { codex: 'auth_required', claude: 'no_models' } }));
  const reason = id => textOf(byAttr(h.render(), 'data-list-note', id));
  assert.match(reason('codex'), /Codex/);
  assert.match(reason('claude'), /Claude/);
  assert.notEqual(reason('codex').replace('Codex', ''), reason('claude').replace('Claude', ''));
});

test('an SSH host whose Antigravity models cannot be read keeps the group in the orchestrator’s picker, saying why', async t => {
  const why = 'Sign in to the Google Antigravity CLI (agy) on the remote host first.';
  const h = dialogHarness(t, seatsInfo({ routing: { ...source(), remote: true }, installed: { claude: true, codex: true, agy: false }, remoteRefusals: { agy: why } }));
  const group = byAttr(openMenu(h, 'orchestrator'), 'data-picker-unread', 'agy');
  assert.equal(group.props['aria-label'], 'Antigravity');
  assert.equal(textOf(byAttr(group, 'role', 'status')), why);
});

test('an SSH server without claude keeps the Claude group in the orchestrator’s picker, saying why, with no model to pick', t => {
  const why = 'Claude Code was not found on the server.';
  const h = dialogHarness(t, seatsInfo({ routing: { ...source(), remote: true }, installed: { claude: false, codex: true }, remoteRefusals: { claude: why } }));
  const menu = openMenu(h, 'orchestrator'), group = byAttr(menu, 'data-picker-unread', 'claude');
  assert.equal(textOf(byAttr(group, 'role', 'status')), why);
  assert.equal(byAttr(menu, 'data-group', 'claude'), undefined);
});

test('dragging a model from the 模型盘 onto a seat assigns it, and a model the agent cannot run is greyed there', t => {
  const h = dialogHarness(t, seatsInfo({ catalog: REAL, installed: { claude: true, codex: false } }));
  animationFrames(t);
  const listeners = {};
  globalThis.window.addEventListener = (type, listener) => { listeners[type] = listener; };
  globalThis.window.removeEventListener = type => { delete listeners[type]; };
  let target = null;
  globalThis.document.elementFromPoint = () => target && { closest: () => ({ dataset: { slot: target } }) };
  let tree = openTray(h);
  const sonnet = byAttr(tree, 'data-chip', 'claude-sonnet-5');
  sonnet.props.onPointerDown({ button: 0, clientX: 0, clientY: 0 });
  target = 'qa';
  listeners.pointermove({ clientX: 60, clientY: 60 });
  listeners.pointerup({ clientX: 60, clientY: 60 });
  tree = h.render();
  assert.equal(textOf(find(byAttr(tree, 'data-slot', 'qa'), node => node.props.className?.startsWith('seats-gem-name'))), 'Sonnet 5');
  const off = byAttr(tree, 'data-chip', 'gpt-6.2-sol');
  assert.match(off.props.className, /is-off/);
  assert.match(off.props.title, /Codex is not installed/);
  off.props.onPointerDown({ button: 0, clientX: 0, clientY: 0 });
  assert.equal(Object.keys(listeners).length, 0, 'a greyed chip cannot be dragged');
});

test('the picker footer changes effort and fast and explains unsupported fast mode', async t => {
  const rows = catalog({ opus: { fast: true, efforts: ['low', 'high', 'ultra'] }, 'gpt-6.2-sol': { efforts: ['low', 'high'] }, sonnet: { fastReason: 'unsupported' } });
  const h = dialogHarness(t, seatsInfo({ catalog: rows }));
  const efforts = menu => findAll(menu, node => node.props['data-pop-effort']).map(node => node.props['data-pop-effort']);
  const pop = openMenu(h, 'architect');
  assert.equal(byAttr(byAttr(pop, 'role', 'menu'), 'data-tile-effort'), undefined);
  assert.equal(byAttr(byAttr(pop, 'role', 'menu'), 'role', 'switch'), undefined);
  assert.deepEqual(efforts(pop), ['low', 'high', 'ultra']);
  assert.equal(byAttr(pop, 'data-tile-fast', 'architect').props.disabled, false);
  assert.match(textOf(byAttr(pop, 'data-fast-note')), /billed at a different price \(for example Opus fast\)/);
  byAttr(pop, 'data-pop-effort', 'ultra').props.onClick();
  assert.equal(byAttr(liveMenu(h), 'data-pop-effort', 'ultra').props['aria-pressed'], true);
  assert.match(textOf(byAttr(h.render(), 'data-pick', 'architect')), /ultra/);
  assert.match(textOf(h.render()), /1 unsaved change/);
  assert.match(byAttr(h.render(), 'data-save').props.className, /is-primary/);
  assert.deepEqual(efforts(openMenu(h, 'developer')), ['low', 'high']);
  byAttr(liveMenu(h), 'data-tile-fast', 'developer').props.onClick();
  assert.equal(byAttr(liveMenu(h), 'data-tile-fast', 'developer').props['aria-checked'], false);
  const designer = openMenu(h, 'designer');
  assert.equal(byAttr(designer, 'data-fresh'), undefined);
  const fast = byAttr(designer, 'data-tile-fast', 'designer');
  assert.equal(fast.props.disabled, true);
  assert.match(fast.props.title, /does not support fast mode/);
  byAttr(h.render(), 'data-save').props.onClick();
  await settle();
  assert.deepEqual(h.calls, [['project', 'p1', { roles: {
    architect: { model: 'opus', effort: 'ultra' }, developer: { model: 'gpt-6.2-sol', effort: 'high' },
  } }, 'at-open']]);
});

test('the Claude lead enables fast directly, with conductor mode on or off', async t => {
  for (const conductor of [true, false]) await t.test(String(conductor), t => {
    const info = seatsInfo({ catalog: catalog({ opus: { fast: true } }),
      project: { orchestrator: { model: 'opus', effort: 'high', fast: false } } });
    info.config.conductor = conductor;
    const h = dialogHarness(t, info, { dialog: { onError: message => assert.fail(message) } });
    const menu = openMenu(h, 'orchestrator');
    assert.match(textOf(byAttr(menu, 'data-fast-note')), /billed at a different price/);
    byAttr(menu, 'data-fast', 'orchestrator').props.onClick();
    assert.equal(byAttr(liveMenu(h), 'data-fast', 'orchestrator').props['aria-checked'], true);
  });
});

test('picker arrows reach provider folds and other models in both directions', t => {
  const h = dialogHarness(t, seatsInfo({ catalog: REAL }));
  const menu = byAttr(openMenu(h, 'architect'), 'role', 'menu');
  const rows = findAll(menu, node => ['menuitem', 'menuitemradio'].includes(node.props.role));
  const controls = rows.map(row => ({ row, focus() { document.activeElement = this; } }));
  const currentTarget = { querySelectorAll: selector => controls.filter(({ row }) =>
    selector.includes(`[role="${row.props.role}"]`) && !row.props.disabled) };
  for (const attr of ['data-picker-fold', 'data-custom']) {
    const index = controls.findIndex(({ row }) => row.props[attr] !== undefined);
    assert.ok(index > 0);
    const previous = currentTarget.querySelectorAll('[role="menuitemradio"], [role="menuitem"]').filter(item => controls.indexOf(item) < index).at(-1);
    previous.focus();
    menu.props.onKeyDown({ ...keyEvent('ArrowDown'), currentTarget });
    assert.equal(document.activeElement, controls[index]);
    menu.props.onKeyDown({ ...keyEvent('ArrowUp'), currentTarget });
    assert.equal(document.activeElement, previous);
  }
});

test('the role menu closes on an outside click, on a second click of its button, on ✕ and on Escape, and another member shows its own models', t => {
  const h = dialogHarness(t, seatsInfo()), closes = [], more = () => byAttr(h.render(), 'data-role-more', 'developer').props.onClick(pickButton('developer'));
  const shut = way => closes.push(`${way}: ${!roleMenu(h.render())}`);
  openMenu(h, 'developer');
  more(); assert.ok(roleMenu(h.render()));
  h.outsideMouseDown({ outside: true }); shut('outside');
  more(); more(); shut('second click');
  more();
  const cross = byAttr(liveMenu(h), 'data-menu-close');
  assert.deepEqual([cross.props.className, cross.props.children.props.size], ['seats-btn is-icon', 16], 'a 16 px cross in the 32 px button');
  cross.props.onClick(); shut('✕');
  more(); byAttr(h.render(), 'role', 'dialog').props.onKeyDown(keyEvent('Escape')); shut('Escape');
  assert.deepEqual([closes.filter(line => !line.endsWith('true')), h.closed.length], [[], 0], 'none of these closes the dialog itself');
  more();
  assert.equal(openMenu(h, 'architect').props['data-details'], 'architect');
  assert.equal(roleMenu(h.render()), undefined);
});

// ---- second acceptance of layout A: controls must be clickable, nothing that holds a control moves, tile text is 14px, the banner names what the fix prefers ----
test('org chart uses fixture order and gives each seat its own model, effort and fast controls', t => {
  const h = dialogHarness(t, seatsInfo({ catalog: team.catalog }));
  const tree = h.render();
  const owner = byAttr(tree, 'data-owner');
  assert.equal(textOf(find(owner, node => node.type === 'h3')), 'Owner');
  assert.equal(byAttr(owner, 'className', 'seats-role-english'), undefined, 'the English UI shows no second Owner');
  assert.equal(textOf(find(owner, node => node.type === 'p')), 'Goals, budget, major decisions, and final authorization');
  assert.deepEqual(findAll(tree, node => node.props['data-seat']).map(node => node.props['data-seat']), SEATS);
  // The owner and the lead stand over the members, whose caption adds one.
  const group = byAttr(tree, 'data-team-group');
  assert.equal(textOf(find(group, node => node.type === 'h4')), 'Team members6');
  assert.equal(byAttr(group, 'data-seat', 'orchestrator'), undefined, 'the lead stays outside the team box');
  assert.deepEqual(findAll(group, node => node.props['data-seat']).map(node => node.props['data-seat']), SEATS.filter(id => id !== 'orchestrator'));
  assert.equal(textOf(byAttr(group, 'data-add-role')), 'Add role');
  for (const id of SEATS) {
    const card = byAttr(tree, 'data-seat', id);
    assert.equal(byAttr(card, 'data-pick', id).type, 'button');
    assert.equal(byAttr(card, 'data-tile-effort', id), undefined);
    const picker = openMenu(h, id);
    assert.ok(byAttr(picker, 'data-tile-effort', id));
    assert.equal(byAttr(picker, 'data-tile-fast', id).type, 'button');
    assert.equal(byAttr(picker, 'data-role-more', id).type, 'button');
  }
});

// A save main has not answered yet: the test answers it.
function heldSave(t, info, props = {}) {
  const sent = [], save = (...args) => new Promise(resolve => { sent.push({ config: args[2], base: args[3], resolve }); });
  const h = dialogHarness(t, info, { ...props, api: { ...props.api, saveRouting: save } });
  const pick = (slot, model) => { byAttr(openMenu(h, slot), 'data-assign', model).props.onClick(); return h.render(); };
  const status = () => textOf(byAttr(h.render(), 'data-routing-status')), seat = slot => modelOn(h.render(), slot);
  return Object.assign(h, { sent, pick, status, seat, save: () => byAttr(h.render(), 'data-save').props.onClick() });
}

for (const concurrent of [true, false]) test(`a role opened during save uses the version it shows ${concurrent ? 'despite another writer' : 'after its own save'}`, async t => {
  const file = routingFile(t, () => []), id = 'x-ab';
  const role = description => ({ name: '旧', definition: { description, access: 'read' } });
  const write = (roles, base) => file.store.setRouting('project', 'p1', { roles, conductor: true }, base);
  write({ [id]: role('old') }, null);
  const h = heldSave(t, file.read(), { api: { routingSeats: async () => file.read() } });
  const action = key => {
    openRoleMenu(h, id);
    byAttr(h.render(), key, id).props.onClick();
  };
  action('data-spawn-same-role');
  h.save();
  const first = h.sent[0], written = write(first.config.roles, first.base);
  if (concurrent) {
    write({ ...first.config.roles, [id]: role('B') }, written.digest);
    h.deliver(file.read()); await settle();
  }
  action('data-edit-role');
  first.resolve(written); await settle();
  const editor = find(h.render(), node => node.type?.name === 'RoleEditor').props;
  editor.save(id, { ...editor.initial, name: '改名' });
  const conflict = !!byAttr(h.render(), 'data-clash');
  h.save();
  assert.equal(h.sent.length, concurrent ? 1 : 2, 'a role another writer changed too waits for the owner’s answer');
  if (!concurrent) assert.deepEqual([h.sent[1].base, write(h.sent[1].config.roles, h.sent[1].base).ok], [written.digest, true]);
  assert.equal(file.readDisk().roles[id].definition.description, concurrent ? 'B' : 'old');
  assert.equal(conflict, concurrent);
});

test('going back to a model brings back its depth, speed and Ultracode', t => {
  const lead = { model: 'opus', effort: 'max', fast: true, ultracode: true };
  const h = heldSave(t, seatsInfo({ catalog: catalog({ opus: { fast: true } }), project: { orchestrator: lead } }));
  h.pick('orchestrator', 'gpt-6.2-sol'); h.pick('orchestrator', 'opus');
  h.pick('designer', 'haiku'); h.save();
  assert.deepEqual(h.sent[0].config.roles.orchestrator, lead);
});

test('picking the model a role runs by default makes it the owner’s choice', t => {
  const h = heldSave(t, seatsInfo({ project: {} }));
  h.pick('architect', 'haiku'); h.pick('architect', 'opus'); h.save();
  assert.deepEqual(h.sent[0].config.roles.architect, DEFAULTS.architect);
});

test('undoing the last change releases the draft and the next edit includes intervening changes', async t => {
  const h = heldSave(t, seatsInfo({ project: { architect: { model: 'opus', effort: 'high' } } }));
  h.pick('architect', 'haiku'); h.pick('architect', 'opus');
  const qa = { model: 'haiku', effort: 'high' };
  h.deliver(seatsInfo({ project: { qa }, routing: source({ digest: 'new' }) })); await settle();
  h.pick('designer', 'haiku'); h.save();
  assert.deepEqual([h.sent[0].base, h.sent[0].config.roles.qa], ['new', qa]);
});

test('a digestless read after saving keeps the written version for a fresh edit unless the file was deleted', async t => {
  for (const deleted of [false, true]) {
    const h = heldSave(t, seatsInfo({ project: {} }));
    h.pick('architect', 'haiku'); h.save();
    const routing = source({ digest: null, ...(deleted && { layer: 'template', state: 'absent', notice: 'file-deleted' }) });
    h.deliver(seatsInfo({ project: deleted ? null : h.sent[0].config.roles, routing }));
    h.sent[0].resolve({ ok: true, digest: 'written' }); await settle();
    h.pick('designer', 'haiku'); h.save();
    assert.deepEqual([h.sent[1].base, h.sent[1].config.roles.architect?.model], deleted ? [null, undefined] : ['written', 'haiku']);
  }
});

test('保存 says it is saving in the click’s own render, and a pick made meanwhile stays a draft on top of what was saved', async t => {
  const h = heldSave(t, seatsInfo({ project: {} }), { language: 'zh' });
  h.pick('architect', 'haiku');
  byAttr(h.render(), 'data-save').props.onClick();
  const tree = h.render(), save = byAttr(tree, 'data-save');
  assert.equal(textOf(byAttr(tree, 'data-routing-status')), '正在保存…');
  assert.deepEqual([save.props.disabled, save.props['aria-busy']], [true, true]);
  assert.equal(find(tree, node => node.props['aria-label'] === '关闭').props.disabled, false, 'a save that takes long never holds the dialog');
  assert.match(modelOn(h.pick('designer', 'haiku'), 'designer'), /^Haiku/, 'the pick shows at once');
  const applied = seatsInfo({ project: h.sent[0].config.roles, routing: source({ digest: 'saved' }) });
  h.deliver(applied);
  h.sent[0].resolve({ ok: true, digest: 'saved' });
  await settle();
  assert.equal(h.status(), '●1 处改动未保存');
  assert.deepEqual([h.seat('architect'), h.seat('designer')].map(name => name.slice(0, 5)), ['Haiku', 'Haiku']);
  byAttr(h.render(), 'data-save').props.onClick();
  assert.deepEqual([h.sent[0].base, h.sent[1].base], ['at-open', 'saved'], 'the next save is based on the file the first one wrote');
  assert.deepEqual(Object.keys(h.sent[1].config.roles).sort(), ['architect', 'designer']);
  h.sent[1].resolve({ ok: false, code: 'file-changed', message: 'changed' });
  await settle();
  assert.equal(h.status(), '●1 处改动未保存', 'a refused save gives the draft back');
  assert.match(textOf(h.render()), /没有保存：/);
});

test('another window’s change between a save and its read back is taken over: the next save never writes over it', async t => {
  const { store, project, handlers, read, readDisk } = routingFile(t, () => [{ model: 'claude-haiku-5-5', efforts: ['low', 'high'] }, { model: 'claude-sonnet-5-5', efforts: ['low', 'high'] }]);
  const seat = model => ({ enabled: true, model, effort: 'high' }), team = { architect: seat('claude-sonnet-5-5'), designer: seat('claude-sonnet-5-5'), qa: seat('claude-sonnet-5-5') };
  store.setRouting('project', project.id, { conductor: true, roles: team }, null);
  const answered = Promise.withResolvers();
  let written;
  const h = dialogHarness(t, read(), { language: 'zh', api: { routingSeats: async () => read(),
    saveRouting: async (...args) => { const result = await (written = handlers.get('routing:save')(...args)); await answered.promise; return result; } } });
  const pick = slot => { byAttr(openMenu(h, slot), 'data-assign', 'claude-haiku-5-5').props.onClick(); h.render(); };
  const save = async () => { byAttr(h.render(), 'data-save').props.onClick(); await written; await settle(); h.render(); };
  const model = slot => readDisk().roles[slot].model;
  pick('architect'); await save();
  pick('designer');
  const { config, routing } = read();
  assert.equal(store.setRouting('project', project.id, { ...config, roles: { ...config.roles, qa: seat('claude-haiku-5-5') } }, routing.digest).ok, true);
  answered.resolve(); await settle();
  assert.deepEqual([modelOn(h.render(), 'designer'), modelOn(h.render(), 'qa')], ['Haiku 5.5', 'Haiku 5.5'], 'the draft stays, on top of the other change');
  assert.deepEqual(['architect', 'designer', 'qa'].map(model), ['claude-haiku-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5']);
  await save();
  assert.deepEqual(['architect', 'designer', 'qa'].map(model), Array(3).fill('claude-haiku-5-5'));
});

test('a save that cannot be read back, or reads back without a digest, leaves the next one based on the file it wrote', async t => {
  for (const back of [null, seatsInfo({ project: { architect: { model: 'haiku', effort: 'high' } }, routing: source({ digest: null }) })]) {
    const h = heldSave(t, seatsInfo({ project: {} }), { api: { routingSeats: async () => back } }), save = () => byAttr(h.render(), 'data-save').props.onClick();
    h.pick('architect', 'haiku'); save(); h.pick('designer', 'haiku');
    h.sent[0].resolve({ ok: true, digest: 'written' }); await settle();
    h.render(); save();
    assert.deepEqual([h.sent[1].base, Object.keys(h.sent[1].config.roles).sort()], ['written', ['architect', 'designer']]);
  }
  const h = heldSave(t, seatsInfo({ project: {} }), { api: { routingSeats: async () => null } });
  h.pick('architect', 'haiku'); byAttr(h.render(), 'data-save').props.onClick();
  h.sent[0].resolve({ ok: true, digest: 'written' }); await settle();
  assert.match(h.seat('architect'), /^Haiku/, 'what was saved stays on screen');
  h.pick('designer', 'haiku'); byAttr(h.render(), 'data-save').props.onClick();
  assert.deepEqual([h.sent[1].base, Object.keys(h.sent[1].config.roles).sort()], ['written', ['architect', 'designer']]);
});

const closings = {
  Esc: h => byAttr(h.render(), 'aria-labelledby', 'seats-title').props.onKeyDown(keyEvent('Escape')),
  'the X': h => byAttr(h.render(), 'aria-label', '关闭').props.onClick(),
  'the backdrop': h => { const overlay = byAttr(h.render(), 'className', 'seats-overlay'), node = {}; overlay.props.onMouseDown({ target: node, currentTarget: node }); },
};
for (const stage of ['save', 'read']) test(`a stalled ${stage} lets the owner wait or close and still reports the answer`, async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const messages = [], read = Promise.withResolvers();
  const h = heldSave(t, seatsInfo({ project: {} }), { language: 'zh', api: { routingSeats: () => read.promise },
    dialog: { onError: message => messages.push(message), onSaved: () => messages.push('saved') } });
  h.pick('architect', 'haiku'); h.save();
  if (stage === 'read') { h.sent[0].resolve({ ok: true, digest: 'one' }); await settle(); }
  closings.Esc(h);
  t.mock.timers.tick(8000);
  assert.equal(h.status(), '保存还没有结果');
  for (const close of Object.values(closings)) {
    close(h);
    const prompt = byAttr(h.render(), 'role', 'alertdialog');
    assert.match(textOf(prompt), /这次改动可能还没存上，结果出来后会另行提示。/);
    byAttr(prompt, 'data-keep').props.onClick();
  }
  assert.deepEqual([h.closed, h.sent.length], [[], 1]);
  closings.Esc(h);
  byAttr(h.render(), 'data-discard').props.onClick();
  assert.deepEqual(h.closed, [true]);
  h.unmount();
  if (stage === 'read') read.resolve(seatsInfo({ project: h.sent[0].config.roles, routing: source({ digest: 'one' }) }));
  else h.sent[0].resolve({ ok: false, message: 'disk full' });
  await settle();
  assert.deepEqual(messages, stage === 'read' ? ['saved'] : ['没有保存：disk full']);
});

test('waiting for a slow save still accepts a late success and clears the warning', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const h = heldSave(t, seatsInfo({ project: {} }), { language: 'zh' });
  h.pick('architect', 'haiku'); h.save();
  t.mock.timers.tick(8000);
  closings.Esc(h);
  byAttr(h.render(), 'data-keep').props.onClick();
  h.deliver(seatsInfo({ project: h.sent[0].config.roles, routing: source({ digest: 'done' }) }));
  h.sent[0].resolve({ ok: true, digest: 'done' }); await settle();
  assert.deepEqual([h.closed, h.status(), h.seat('architect').slice(0, 5)], [[], '✓已保存', 'Haiku']);
});

for (const [name, close] of Object.entries(closings)) test(`${name} while a save runs closes the dialog once it is saved; a save that fails keeps it, with the draft and the reason`, async t => {
  const started = () => { const h = heldSave(t, seatsInfo({ project: {} }), { language: 'zh' }); h.pick('architect', 'haiku'); byAttr(h.render(), 'data-save').props.onClick(); close(h); return h; };
  const saved = started();
  assert.deepEqual([saved.closed, saved.status()], [[], '正在保存…'], 'it waits for main’s answer');
  saved.sent[0].resolve({ ok: true, digest: 'written' }); await settle();
  assert.deepEqual(saved.closed, [true]);
  for (const [answer, reason] of [[{ ok: false, message: 'disk full' }, /没有保存：disk full/], [{ ok: false, code: 'file-changed', message: '' }, /没有保存：文件已在磁盘上更改/]]) {
    const h = started();
    h.sent[0].resolve(answer); await settle();
    assert.deepEqual([h.closed, h.status()], [[], '●1 处改动未保存']);
    assert.match(textOf(h.render()), reason);
    assert.match(h.seat('architect'), /^Haiku/);
    assert.equal(!!byAttr(h.render(), 'data-reload-routing'), answer.code === 'file-changed');
  }
});

test('closing while a save runs asks only about what that save does not carry, and an edit after it takes the close back', async t => {
  const start = () => { const h = heldSave(t, seatsInfo({ project: {} }), { language: 'zh' }); h.pick('architect', 'haiku'); byAttr(h.render(), 'data-save').props.onClick(); return h; };
  const asked = h => { closings.Esc(h); return !!byAttr(h.render(), 'role', 'alertdialog'); };
  const back = start();
  back.pick('architect', 'opus');
  assert.equal(asked(back), true, 'the old model picked again is a change of what is being saved');
  byAttr(back.render(), 'data-discard').props.onClick();
  assert.deepEqual(back.closed, [], 'the save still decides');
  back.sent[0].resolve({ ok: true, digest: 'written' }); await settle();
  assert.deepEqual(back.closed, [true]);
  const same = start();
  same.pick('architect', 'sonnet'); same.pick('architect', 'haiku');
  assert.equal(asked(same), false, 'back at what was sent');
  same.pick('designer', 'haiku');
  same.deliver(seatsInfo({ project: same.sent[0].config.roles, routing: source({ digest: 'written' }) }));
  same.sent[0].resolve({ ok: true, digest: 'written' }); await settle();
  assert.deepEqual([same.closed, same.status()], [[], '●1 处改动未保存']);
});

test('a save that fails after the dialog is gone is told by the app', async t => {
  const errors = [], h = heldSave(t, seatsInfo({ project: {} }), { language: 'zh', dialog: { onError: message => errors.push(message) } });
  h.pick('architect', 'haiku');
  byAttr(h.render(), 'data-save').props.onClick();
  h.unmount();
  h.sent[0].resolve({ ok: false, message: 'disk full' });
  await settle();
  assert.deepEqual(errors, ['没有保存：disk full']);
});

test('a routing answer asked for earlier never puts the old model back, and a save overtaken by a change never shows it', async t => {
  const old = seatsInfo({ project: {} }), next = seatsInfo({ project: { architect: { model: 'haiku', effort: 'high' } } }), reads = [];
  const h = dialogHarness(t, old, { api: { routingSeats: () => new Promise(resolve => { reads.push(resolve); }) } });
  const seat = () => modelOn(h.render(), 'architect');
  h.render();
  h.deliver(old); h.deliver(next);
  reads[1](next); await settle();
  assert.match(seat(), /^Haiku/);
  reads[0](old); await settle();
  assert.match(seat(), /^Haiku/, 'the late answer is dropped');
  byAttr(openMenu(h, 'architect'), 'data-assign', 'sonnet').props.onClick();
  byAttr(h.render(), 'data-save').props.onClick();
  await settle();
  h.deliver(next);
  const saved = seatsInfo({ project: { architect: { model: 'sonnet', effort: 'high' } } });
  reads[2](saved); await settle();
  assert.match(seat(), /^Sonnet/, 'the draft goes only once the saved seats are on screen');
});

test('focus stays in the dialog when the button it is on is disabled by its own click', t => {
  const h = dialogHarness(t, seatsInfo({ project: {} })), focused = [];
  byAttr(openMenu(h, 'architect'), 'data-assign', 'haiku').props.onClick();
  h.render(tree => { byAttr(tree, 'aria-labelledby', 'seats-title').props.ref.current = { focus() { focused.push('dialog'); document.activeElement = this; }, contains: () => true, matches: () => false }; });
  byAttr(h.render(), 'data-save').props.onClick();
  document.activeElement = { matches: selector => selector === ':disabled' };
  h.render();
  assert.deepEqual(focused, ['dialog'], 'Esc and Tab still reach the dialog');
});

test('the app seats host opens only when main supplies routing info', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const window = new EventTarget();
  let answer = null;
  window.agentrix = { routingSeats: async () => answer };
  globalThis.window = window;
  globalThis.document = { activeElement: null };
  const HTMLElement = globalThis.HTMLElement;
  globalThis.HTMLElement = class {};
  t.after(() => { globalThis.HTMLElement = HTMLElement; });
  const errors = [], h = mount(t, 'SeatsHost.tsx', 'SeatsHost', { onError: message => errors.push(message) });
  const show = () => window.dispatchEvent(new CustomEvent('agentrix:open-seats', { detail: { projectId: 'p1', terminalId: 't1' } }));
  assert.equal(h.render(), null);
  show(); await settle(); assert.equal(h.render(), null, 'routing is disabled');
  assert.deepEqual(errors, [en['无法读取模型路由状态']], 'a click that opens nothing says why');
  answer = seatsInfo(); show(); await settle();
  assert.equal(errors.length, 1);
  const dialog = find(h.render(), node => node.props.info).props;
  assert.equal(dialog.info, answer);
  assert.deepEqual([dialog.projectId, dialog.terminalId], ['p1', 't1']);
  dialog.onClose(); dialog.onSaved();
  assert.equal(textOf(byAttr(h.render(), 'role', 'status')), en['团队设置已保存。'] ?? '团队设置已保存。');
  t.mock.timers.runAll();
  assert.equal(h.render(), null);
  dialog.onSaved(); h.render(); t.mock.timers.tick(9999);
  const first = byAttr(h.render(), 'role', 'status').key;
  dialog.onSaved(); h.render(); t.mock.timers.tick(1);
  const second = byAttr(h.render(), 'role', 'status');
  assert.notEqual(second.key, first, 'a second save is told anew, not merged into the first notice');
  t.mock.timers.tick(9998);
  assert.ok(byAttr(h.render(), 'role', 'status'), 'and stays for its own full time');
  t.mock.timers.tick(1);
  assert.equal(h.render(), null);
  assertRule(readCss('src/features/agents/seats-dialog.css'), 'body:has(.seats-overlay) .notice-toast', { 'z-index': '401' }, 'a late notice shows above a reopened dialog');
});

test('settings opened for a member show that member; an unknown or removed one, or none, shows the Orchestrator', async t => {
  const window = new EventTarget(), HTMLElement = globalThis.HTMLElement;
  window.agentrix = { routingSeats: async () => seatsInfo() };
  globalThis.window = window; globalThis.document = { activeElement: null }; globalThis.HTMLElement = class {};
  t.after(() => { globalThis.HTMLElement = HTMLElement; });
  const host = mount(t, 'SeatsHost.tsx', 'SeatsHost', { onError: assert.fail });
  host.render();
  window.dispatchEvent(new CustomEvent('agentrix:open-seats', { detail: { projectId: 'p1', seat: 'qa' } })); await settle();
  const { seat } = find(host.render(), node => node.props.info).props;
  assert.equal(seat, 'qa'); host.unmount();
  const shown = (seat, patch) => {
    const h = dialogHarness(t, seatsInfo({ config: { conductor: true, roles: {} }, ...patch }), { dialog: { seat } });
    h.render(); return models(h.render()).props['data-details'];
  };
  assert.equal(shown(seat), 'qa');
  const removed = team.roles.map(role => shipped(role)).filter(role => role.id !== 'qa');
  assert.deepEqual([shown('nobody'), shown('qa', { roles: removed }), shown(undefined)], Array(3).fill('orchestrator'));
});

test('the activity key is a read-only summary with a row for each role, its model and setting', async t => {
  const window = new EventTarget();
  window.agentrix = { routingSeats: async () => seatsInfo() };
  globalThis.window = window;
  const props = { projectId: 'p1', terminalId: 't1', sessionId: 's1' };
  const h = mount(t, 'RoutingKeyCard.tsx', 'RoutingKeyCard', props);
  assert.equal(h.render(), null);
  await settle();
  const tree = h.render();
  assert.equal(tree.type, 'section');
  assert.equal(tree.props.onClick, undefined, 'the team settings open from the bottom-left entry');
  assert.equal(findAll(tree, node => node.type === 'button').length, 0);
  assert.match(tree.props['aria-label'], /Model routing/i);
  const heading = byAttr(tree, 'className', 'activity-card-title activity-routing-title');
  assert.match(textOf(heading), /Model routing/i);
  assert.deepEqual(findAll(tree, node => node.props['data-seat']).map(node => node.props['data-seat']).sort(), [...SEATS].sort());
  assert.deepEqual(findAll(tree, node => node.props.className === 'activity-routing-model').map(textOf), ['Opus', 'Sonnet', 'GPT-6.2-Sol'], 'each model once, in the order the team first uses it');
  assert.equal(findAll(tree, node => /^activity-routing-row( |$)/.test(node.props.className)).length, SEATS.length);
  assert.equal(findAll(tree, node => /^activity-routing-row is-unavailable/.test(node.props.className)).length, SEATS.length, 'native mode greys every role, the lead too');
  const developer = byAttr(tree, 'data-seat', 'developer');
  assert.deepEqual(developer.props.children.slice(0, 2).map(textOf), ['Developer', 'high · Fast']);
});

test('the activity key shows the Orchestrator’s one row without a routing file, and 待确认 only for a file waiting for review', async t => {
  const roles = team.roles.map(role => shipped(role, role.id === 'orchestrator' ? 'builtin' : 'library'));
  for (const state of ['absent', 'pending']) {
    const window = new EventTarget();
    window.agentrix = { routingSeats: async () => seatsInfo({ roles, routing: source({ state, layer: state === 'absent' ? 'default' : 'file' }) }) };
    globalThis.window = window;
    const h = mount(t, 'RoutingKeyCard.tsx', 'RoutingKeyCard', { projectId: 'p1', terminalId: 't1', sessionId: 's1' });
    h.render(); await settle();
    const tree = h.render();
    assert.deepEqual(findAll(tree, node => node.props['data-seat']).map(node => node.props['data-seat']), ['orchestrator'], `${state}: the lead alone`);
    assert.equal(!!byAttr(tree, 'data-routing-pending'), state === 'pending', `${state}: 待确认 only for a file waiting for review`);
    assert.equal(tree.props['aria-label'], state === 'pending' ? 'Model routing · Routing file needs review' : 'Model routing');
  }
});

test('the activity key names ultrafast apart from fast', async t => {
  const window = new EventTarget();
  const info = seatsInfo({ catalog: ultraRows() });
  info.effective.developer = { ...info.effective.developer, fast: 'ultrafast' };
  window.agentrix = { routingSeats: async () => info };
  globalThis.window = window;
  const h = mount(t, 'RoutingKeyCard.tsx', 'RoutingKeyCard', { projectId: 'p1', terminalId: 't1', sessionId: 's1' });
  h.render();
  await settle();
  const tree = h.render();
  assert.equal(textOf(byAttr(tree, 'data-seat', 'developer').props.children[1]), 'high · Ultrafast');
  assert.equal(textOf(byAttr(tree, 'data-seat', 'architect').props.children[1]), 'high', 'a seat with fast off shows no mark');
});

test('the routing list gives up the air between models, then row height, and takes them back as usage shrinks', async t => {
  let resize, singleHeight = 668;
  const attributes = new Set();
  const observed = new Set(), usage = {}, button = {};
  const pane = {
    children: [usage, button], clientHeight: 708,
    get scrollHeight() {
      const saved = attributes.has('data-compact') ? 100 : attributes.has('data-dense') ? 40 : 0;
      return Math.max(this.clientHeight, singleHeight - saved);
    },
  };
  const rows = {
    closest: selector => selector === '.activity-pane' ? pane : null,
    removeAttribute: name => { attributes.delete(name); },
    toggleAttribute: (name, value) => {
      if (value) attributes.add(name);
      else attributes.delete(name);
      return value;
    },
  };
  const observers = { ResizeObserver: globalThis.ResizeObserver, MutationObserver: globalThis.MutationObserver };
  t.after(() => Object.assign(globalThis, observers));
  globalThis.ResizeObserver = class {
    constructor(callback) { resize = callback; }
    observe(node) { observed.add(node); }
    disconnect() { observed.clear(); }
  };
  globalThis.MutationObserver = class { observe() {} disconnect() {} };
  const h = mount(t, 'RoutingKeyCard.tsx', 'RoutingKeyCard', { terminalId: 't1' });
  // Stubbed after mount, so the unmount that cancels the card's frame runs before the stub is put back.
  const frames = animationFrames(t), report = () => { resize(); frames.run(); };
  window = { agentrix: { routingSeats: async () => seatsInfo() } };
  h.render();
  await settle();
  h.render(tree => { byAttr(tree, 'className', 'activity-routing-rows').props.ref.current = rows; });
  assert.deepEqual([...observed], [pane, usage, button]);
  assert.deepEqual([...attributes], []);
  singleHeight = 748;
  resize();
  assert.deepEqual([...attributes], [], 'a size report only asks for the next frame');
  frames.run();
  assert.deepEqual([...attributes], ['data-dense'], '24px rows still fit');
  singleHeight = 749;
  report();
  assert.deepEqual([...attributes], ['data-dense', 'data-compact']);
  report();
  assert.deepEqual([...attributes], ['data-dense', 'data-compact'], 'a layout that fits must stay put');
  singleHeight = 748;
  report();
  assert.deepEqual([...attributes], ['data-dense']);
  singleHeight = 708;
  report();
  assert.deepEqual([...attributes], []);
});

test('role drafts follow their sources', () => {
  const info = seatsInfo({ roles: [
    ...team.roles.map(role => shipped(role)),
    { ...shipped({ id: 'frontend', name: 'Frontend', detail: 'Frontend implementation', duty: 'UI', outputs: 'Code' }, 'library'), inherits: 'developer' },
  ] });
  const project = { roles: {
    frontend: { enabled: true },
    'x-ui': { from: 'frontend', name: 'UI specialist', duty: 'UI design' },
    'x-review': { from: 'reviewer', name: 'Review copy', duty: 'Review code' },
    reviewer: { enabled: false },
    developer: { model: 'opus', effort: 'max' },
  } };
  const roles = seatsLib.draftRoles(info, project);
  const models = seatsLib.resolveDraftSeats(info.defaults, roles, project);
  assert.equal(roles.find(role => role.id === 'x-review').kind, 'reviewer');
  assert.equal(roles.find(role => role.id === 'x-review').fresh, true);
  assert.deepEqual(models['x-ui'], { model: 'opus', effort: 'max' });
});

test('a custom role reads as main saves it: a fresh reader reviews, another reader is a member, a writer is an author', () => {
  const info = seatsInfo({ roles: team.roles.map(role => shipped(role)) });
  const custom = (from, access, extra) => ({ from, name: 'Custom', definition: { description: 'Do the work.', access }, ...extra });
  const roles = seatsLib.draftRoles(info, { roles: {
    'x-read': custom('architect', 'read'), 'x-fresh': custom('architect', 'read', { fresh: true }),
    'x-copy': custom('reviewer', 'read'), 'x-scoped': custom('architect', 'scoped'), 'x-all': custom('reviewer', 'all'),
  } });
  const kinds = Object.fromEntries(roles.filter(role => role.id.startsWith('x-')).map(role => [role.id, role.kind]));
  assert.deepEqual(kinds, { 'x-read': 'member', 'x-fresh': 'reviewer', 'x-copy': 'reviewer', 'x-scoped': 'author', 'x-all': 'author' });
});

test('派遣同角色 adds numbered, enabled copies after their source with its definition and model; the orchestrator has none', async t => {
  const check = { from: 'reviewer', name: '校对员1', definition: { description: 'Check.', access: 'read' }, model: 'sonnet', effort: 'high' };
  const order = ['product', 'architect', 'designer', 'developer', 'reviewer', 'qa', 'x-check'];
  const h = dialogHarness(t, seatsInfo({ config: { roles: { developer: { model: 'opus', effort: 'max' }, 'x-check': check }, order } }), { language: 'zh' });
  byAttr(h.render(), 'data-routing-tab', 'library').props.onClick();
  // The ⋯ of a row holds what a member's own menu does.
  const more = id => { byAttr(h.render(), 'data-role-more', id).props.onClick(pickButton(id)); return liveMenu(h); }, spawn = id => byAttr(more(id), 'data-spawn-same-role', id).props.onClick();
  assert.equal(byAttr(more('orchestrator'), 'data-spawn-same-role', 'orchestrator'), undefined);
  assert.equal(byAttr(liveMenu(h), 'data-toggle-role', 'orchestrator').props['aria-disabled'], true);
  spawn('developer');
  assert.equal(find(h.render(), node => node.type?.name === 'RoleEditor'), undefined, 'no editor opens');
  assert.match(textOf(byAttr(h.render(), 'className', 'seats-notice')), /草稿 · 已派遣 开发 2/);
  spawn('developer');
  spawn('x-check');
  byAttr(h.render(), 'data-save').props.onClick();
  await settle();
  const saved = h.calls[0][2], definition = { description: team.roles.find(role => role.id === 'developer').detail, access: 'scoped' };
  assert.deepEqual(saved.roles['x-developer-1'], { from: 'developer', name: '开发 2', definition }, 'the developer model it inherits is not repeated');
  assert.equal(saved.roles['x-developer-2'].name, '开发 3');
  assert.deepEqual(saved.roles['x-reviewer-1'], { ...check, name: '校对员2' }, 'a project role passes on its own model');
  assert.deepEqual(saved.order, ['product', 'architect', 'designer', 'developer', 'x-developer-2', 'x-developer-1', 'reviewer', 'qa', 'x-check', 'x-reviewer-1']);
});

test('添加角色 hands the focus to the library tab, and any other control that goes away with its click leaves it in the dialog', t => {
  const h = dialogHarness(t, seatsInfo()), focused = [], body = { matches: () => false };
  Object.assign(document, { body });
  const target = name => ({ focus() { focused.push(name); document.activeElement = this; }, contains: () => true, matches: () => false });
  const tab = target('library tab'), panel = Object.assign(target('dialog'), {
    querySelector: selector => { assert.equal(selector, '[data-routing-tab="library"]'); return tab; } });
  const tree = h.render(drawn => { byAttr(drawn, 'aria-labelledby', 'seats-title').props.ref.current = panel; });
  focused.length = 0;
  byAttr(tree, 'data-add-role').props.onClick();
  h.render();
  assert.deepEqual(focused, ['library tab']);
  // The browser gives the focus of an element taken off the page to the body, whichever button it was.
  h.render(() => { document.activeElement = body; });
  assert.deepEqual(focused, ['library tab', 'dialog']);
  byAttr(h.render(), 'aria-labelledby', 'seats-title').props.onKeyDown(keyEvent('Escape'));
  assert.equal(h.closed.length, 1);
});

test('派遣同角色 stays usable past 16 enabled roles and 8 project roles', t => {
  const customs = Object.fromEntries(Array.from({ length: 12 }, (_, i) => ['x-dev-' + i, { from: 'developer', name: 'Extra ' + i, duty: 'Develop', enabled: true }]));
  const library = Array.from({ length: 10 }, (_, i) => shipped({ id: 'lib-' + i, name: 'Lib ' + i, duty: '', detail: '', outputs: '' }, 'library'));
  const joined = Object.fromEntries(library.map(role => [role.id, { enabled: true }]));
  const h = dialogHarness(t, seatsInfo({ roles: [...team.roles.map(role => shipped(role)), ...library], config: { roles: { ...customs, ...joined } } }));
  const beforeCount = findAll(h.render(), node => node.props['data-seat']).length;
  assert.ok(beforeCount > 16);
  openRoleMenu(h, 'reviewer');
  const item = byAttr(liveMenu(h), 'data-spawn-same-role', 'reviewer');
  assert.equal(item.props['aria-disabled'], undefined);
  item.props.onClick();
  assert.equal(findAll(h.render(), node => node.props['data-seat']).length, beforeCount + 1);
  byAttr(h.render(), 'data-routing-tab', 'library').props.onClick();
  byAttr(h.render(), 'data-role-more', 'reviewer').props.onClick(pickButton('reviewer'));
  assert.equal(byAttr(liveMenu(h), 'data-spawn-same-role', 'reviewer').props.disabled, undefined);
});

for (const action of ['disable', 'delete']) test(`role menu ${action} keeps Escape and the Tab trap after removing the card`, t => {
  const custom = action === 'delete' ? { 'x-build': { from: 'developer', name: 'Builder', duty: 'Build features' } } : null;
  const id = custom ? 'x-build' : 'designer';
  const h = dialogHarness(t, seatsInfo({ project: custom }));
  const focusable = () => ({ isConnected: true, getClientRects: () => [true], matches: () => false, focus() {
    document.activeElement = this.isConnected ? this : document.body;
  } });
  document.body = {};
  const first = focusable(), teamTab = focusable(), opener = { ...focusable(), ...pickButton(id).currentTarget, focus: focusable().focus };
  const panel = { ...focusable(), contains: node => [first, teamTab, opener].includes(node), querySelectorAll: () => [first, teamTab],
    querySelector: () => teamTab };
  const dialog = tree => byAttr(tree, 'aria-labelledby', 'seats-title');
  openMenu(h, id);
  const initial = h.render(tree => { dialog(tree).props.ref.current = panel; });
  byAttr(initial, 'data-role-more', id).props.onClick({ currentTarget: opener });
  const menu = liveMenu(h);
  if (action === 'delete') {
    find(menu, node => node.type === 'button' && textOf(node) === 'Delete role').props.onClick();
  } else byAttr(menu, 'data-toggle-role', id).props.onClick();
  const next = h.render(() => {
    opener.isConnected = false;
    if (document.activeElement === opener) document.activeElement = document.body;
  });
  assert.equal(byAttr(next, 'data-seat', id), undefined);
  assert.equal(document.activeElement, teamTab);
  teamTab.focus();
  dialog(next).props.onKeyDown(keyEvent('Tab'));
  assert.equal(document.activeElement, first);
  dialog(next).props.onKeyDown(keyEvent('Escape'));
  assert.ok(byAttr(h.render(), 'role', 'alertdialog'));
});

test('frozen role groups retain a row name and put off-team calls last after terminal reuse', () => {
  const dev = { ...team.roles.find(role => role.id === 'developer'), name: 'Developer' };
  const selected = [{ ...dev, id: 'x-ui', name: 'Selected name' }, dev];
  const row = (id, seat, seatName, startedAt, offTeam) => ({
    item: { id, seat, seatName, startedAt, offTeam, seatSource: 'declared' },
    call: { model: 'opus' },
  });
  const rows = [
    row('off', 'x-ui', 'Old name', 5, true),
    row('dev', 'developer', 'Developer', 4),
    row('old', 'x-other', 'Previous name', 1),
    row('new', 'x-other', 'Newest name', 9),
    row('ui', 'x-ui', 'Original name', 2),
  ];
  const groups = seatsLib.roleGroups(selected, rows);
  assert.deepEqual(groups.map(({ role, offTeam }) => [role.id, role.name, offTeam]), [
    ['x-ui', 'Selected name', false], ['developer', 'Developer', false], ['x-other', 'Newest name', false], ['x-ui', 'Selected name', true],
  ]);
  assert.equal(seatsLib.callSeatRole(selected, groups[0].rows[0].item).role.name, 'Original name');
  assert.equal(seatsLib.routeVerdict(rows[0], { current: { 'x-ui': { model: 'opus' } } }), 'unknown');
});

test('the concept artist has its own palette mark and a custom role keeps the person', () => {
  const filename = path.join(__dirname, '../src/shared/routing-role-icons.ts'), mod = new Module(filename, module);
  mod.filename = filename;
  mod.require = name => name === '@phosphor-icons/react' ? new Proxy({}, { get: (target, icon) => icon }) : require(name);
  mod._compile(ts.transpileModule(fs.readFileSync(filename, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText, filename);
  assert.equal(mod.exports.roleIconOf('concept-art'), 'Palette');
  assert.equal(mod.exports.roleIconOf('x-custom'), 'User');
});

test('the first project file is an explicit save with a null base and frozen choices survive a watch event', async t => {
  const info = seatsInfo({
    routing: source({ layer: 'template', state: 'absent', digest: null }),
    current: DEFAULTS, currentRoles: team.roles.map(role => shipped(role)),
  });
  const h = dialogHarness(t, info);
  const checkCreate = tree => {
    const button = byAttr(tree, 'data-save');
    assert.equal(textOf(button), 'Save');
    assert.match(textOf(byAttr(tree, 'id', button.props['aria-describedby'])), /Creates \.agentrix\/routing\.json/);
  };
  checkCreate(h.render());
  byAttr(h.render(), 'data-save').props.onClick();
  await settle();
  assert.deepEqual(h.calls, [['project', 'p1', { roles: {} }, null]]);
  h.deliver({ ...info, routing: source({ digest: 'other', state: 'pending', actions: ['keep'] }) });
  await settle();
  assert.ok(byAttr(h.render(), 'data-routing-review', 'pending'));
  byAttr(h.render(), 'data-now').props.onClick();
  assert.match(textOf(byAttr(h.render(), 'aria-label', 'This conversation (read-only)')), /Orchestrator/);
});

test('a dirty first project draft still creates a file and SSH explains its local scope in the header', t => {
  const h = dialogHarness(t, seatsInfo({ routing: source({ layer: 'template', state: 'absent', digest: null }) }));
  byAttr(openMenu(h, 'designer'), 'data-assign', 'haiku').props.onClick();
  const dirty = h.render(), save = byAttr(dirty, 'data-save');
  assert.equal(textOf(save), 'Save');
  assert.match(textOf(byAttr(dirty, 'id', save.props['aria-describedby'])), /Creates \.agentrix\/routing\.json/);
  const remote = dialogHarness(t, seatsInfo({ routing: source({ layer: 'local', state: 'absent', remote: true, digest: null }) }));
  assert.match(textOf(byAttr(remote.render(), 'data-scope', 'project')), /SSH \(local settings\)/);
});

test('the routing key refreshes accepted roles and shows the lead the conversation runs now', async t => {
  const lead = shipped(team.roles.find(role => role.id === 'orchestrator'));
  const roles = [lead, ...Array.from({ length: 15 }, (_, index) => ({
    id: 'x-role-' + index, name: 'Saved ' + index, enabled: true, source: 'custom',
  }))];
  const saved = { model: 'gpt-6.2-sol', effort: 'medium', fast: true };
  const effective = Object.fromEntries(roles.map(role => [role.id, saved]));
  const initial = seatsInfo({ current: DEFAULTS, currentRoles: team.roles.map(role => shipped(role)) });
  let info = initial, notify;
  globalThis.window = { agentrix: { routingSeats: async () => info, onRouting: listener => { notify = listener; } } };
  const handle = mount(t, 'RoutingKeyCard.tsx', 'RoutingKeyCard', { projectId: 'p1', terminalId: 't1' }, {});
  handle.render();
  await settle();
  assert.equal(byAttr(handle.render(), 'data-seat', 'x-role-0'), undefined);
  assert.doesNotMatch(textOf(handle.render()), /after restart/i);
  info = { ...initial, effective, roles: [...roles, { id: 'x-off', enabled: false }],
    routing: source({ state: 'pending' }) };
  notify();
  await settle();
  const tree = handle.render();
  assert.equal(findAll(tree, node => node.props['data-seat']).length, 16);
  assert.equal(byAttr(tree, 'data-seat', 'x-off'), undefined);
  assert.match(textOf(byAttr(tree, 'data-seat', 'x-role-0')), /^Saved 0medium · Fast/i);
  assert.match(textOf(byAttr(tree, 'data-seat', 'orchestrator')), /^Orchestratorhigh/i);
  assert.doesNotMatch(textOf(tree), /after restart/i);
  assert.match(tree.props['aria-label'], /needs review/);
  const ultracodeSeat = { ...DEFAULTS.orchestrator, ultracode: true };
  info = { ...info, effective: { ...effective, orchestrator: ultracodeSeat, 'x-role-0': ultracodeSeat } };
  notify();
  await settle();
  const withUltracode = handle.render();
  assert.match(textOf(byAttr(withUltracode, 'data-seat', 'orchestrator')), /high · Ultracode/);
  assert.doesNotMatch(textOf(byAttr(withUltracode, 'data-seat', 'x-role-0')), /Ultracode/);
});

test('the conversation box uses accepted settings across drafts and never asks for a restart', async t => {
  const info = seatsInfo({ project: { orchestrator: { model: 'gpt-6.2-sol', effort: 'medium', fast: true }, architect: { model: 'sonnet', effort: 'medium' } },
    current: DEFAULTS, currentRoles: team.roles.map(role => shipped(role)) });
  const h = dialogHarness(t, info, { language: 'zh' });
  byAttr(openMenu(h, 'architect'), 'data-assign', 'haiku').props.onClick();
  byAttr(h.render(), 'data-now').props.onClick();
  const choices = byAttr(h.render(), 'aria-label', '本次对话（只读）');
  assert.match(textOf(byAttr(choices, 'data-current-seat', 'architect')), /Sonnet · 中/);
  assert.doesNotMatch(textOf(choices), /Haiku|→/);
  assert.match(textOf(byAttr(choices, 'data-current-seat', 'orchestrator')), /Opus · 高/);
  assert.doesNotMatch(textOf(h.render()), /重启后生效/);
  byAttr(h.render(), 'data-save').props.onClick();
  await settle();
  const notice = byAttr(h.render(), 'data-routing-status');
  assert.equal(textOf(notice), '✓已保存');
});

test('a project has a 团队记忆 tab that counts once its panel has read, shows the panel in place of the chart and the model tray; the template alone has none', t => {
  const h = dialogHarness(t, seatsInfo({ conductor: true }), { language: 'zh' });
  const panel = tree => find(tree, node => typeof node.props.onCount === 'function');
  let tree = h.render();
  assert.equal(textOf(byAttr(tree, 'data-routing-tab', 'memory')), '团队记忆', 'no number before the memory has been read');
  assert.deepEqual([panel(tree).props.projectId, panel(tree).props.shown, panel(tree).props.conductor], ['p1', false, true]);
  assert.equal(panel(tree).props.seatName('developer'), '开发', 'the panel names a seat as the dialog does');
  panel(tree).props.onCount(7);
  assert.equal(textOf(byAttr(h.render(), 'data-routing-tab', 'memory')), '团队记忆7');
  byAttr(h.render(), 'data-routing-tab', 'memory').props.onClick();
  tree = h.render();
  assert.equal(panel(tree).props.shown, true);
  assert.equal(byAttr(tree, 'aria-controls', 'seats-memory-panel').props['aria-selected'], true);
  assert.deepEqual([byAttr(tree, 'data-owner'), byAttr(tree, 'data-palette-toggle'), byAttr(tree, 'id', 'seats-model-tray')], [undefined, undefined, undefined]);
  const template = dialogHarness(t, seatsInfo(), { language: 'zh', dialog: { projectId: undefined } }).render();
  assert.deepEqual(findAll(template, node => node.props.role === 'tab').map(node => node.props['data-routing-tab']), ['team', 'library']);
  assert.equal(panel(template), undefined);
});

test('the role library and Developer specialties use the supplied labels and duties', t => {
  const roles = [...team.roles.map(role => shipped(role)),
    { ...shipped({ id: 'ai', name: '人工智能', duty: '模型接入', detail: '主进程提供的模型职责', outputs: '' }, 'library'), kind: 'author', inherits: 'developer' },
    shipped({ id: 'a11y', name: '无障碍', duty: '无障碍验证', detail: '主进程提供的无障碍职责', outputs: '' }, 'library'),
  ];
  const h = dialogHarness(t, seatsInfo({ roles }), { language: 'zh' });
  const chart = h.render();
  assert.deepEqual(findAll(chart, node => node.props.role === 'tab').map(node => node.props['data-routing-tab']), ['team', 'library', 'memory']);
  const owner = byAttr(chart, 'data-owner');
  assert.equal(textOf(find(owner, node => node.type === 'h3')), '主人');
  assert.equal(textOf(byAttr(owner, 'className', 'seats-role-english')), 'Owner', 'the Chinese UI adds Owner beside 主人 like a role card');
  const developer = openMenu(h, 'developer');
  const specialty = byAttr(developer, 'className', 'seats-tag');
  assert.match(specialty.props['aria-label'], /人工智能/);
  assert.equal(specialty.props.tabIndex, 0);
  assert.doesNotMatch(textOf(developer), /\bAI\b/);
  byAttr(h.render(), 'data-routing-tab', 'library').props.onClick();
  const library = h.render();
  assert.match(textOf(byAttr(library, 'data-library-role', 'ai')), /人工智能.*主进程提供的模型职责/);
  assert.match(textOf(byAttr(library, 'data-library-role', 'a11y')), /无障碍.*主进程提供的无障碍职责/);
});

test('English counts one specialty and multiple specialties with the right inflection', t => {
  const specialist = id => ({ ...shipped({ id, name: id, duty: '', detail: '', outputs: '' }, 'library'), kind: 'author', inherits: 'developer' });
  const defaults = team.roles.map(role => shipped(role));
  for (const count of [1, 2]) {
    const roles = [...defaults, ...['frontend', 'backend'].slice(0, count).map(specialist)];
    const h = dialogHarness(t, seatsInfo({ roles }));
    assert.equal(textOf(byAttr(openMenu(h, 'developer'), 'className', 'seats-tag')), count === 1 ? '1 specialty' : '2 specialties');
  }
});

// With no team set up the general roles sit in the library: Developer is a library writer too, and only the roles main derives from it are its specialties.
test('Developer in the library is not its own specialty, and 内置角色 lists every role Agentrix ships', t => {
  const roles = team.roles.map(role => shipped(role, role.id === 'orchestrator' ? 'builtin' : 'library'))
    .map(role => role.id === 'developer' ? { ...role, kind: 'author' } : role);
  roles.push({ ...shipped({ id: 'frontend', name: '前端', duty: '界面', detail: '', outputs: '' }, 'library'), kind: 'author', inherits: 'developer' },
    { ...shipped({ id: 'ops', name: '运维', duty: '部署', detail: '', outputs: '' }, 'library'), kind: 'author' });
  const h = dialogHarness(t, seatsInfo({ roles, project: { developer: { enabled: true } } }), { language: 'zh' });
  const developer = openMenu(h, 'developer');
  const tag = find(developer, node => node.props.className === 'seats-tag' && /专长/.test(node.props['aria-label'] ?? ''));
  assert.equal(tag.props['aria-label'], '专长 1 · 前端', 'only the writer derived from Developer, not Developer itself nor another library writer');
  byAttr(h.render(), 'data-routing-tab', 'library').props.onClick();
  const filter = title => find(h.render(), node => node.type === 'button' && node.props['aria-pressed'] !== undefined && textOf(node) === title);
  filter('内置角色').props.onClick();
  const shown = () => findAll(h.render(), node => node.props['data-library-role']).map(node => node.props['data-library-role']);
  assert.deepEqual(shown(), roles.map(role => role.id), 'the Orchestrator and every library role, not the lead alone');
  filter('专业方向').props.onClick();
  assert.deepEqual(shown(), roles.filter(role => role.source === 'library').map(role => role.id));
});

test('with the Orchestrator alone the team box says how to add members, and 添加角色 opens the library in either mode', t => {
  const roles = team.roles.map(role => shipped(role, role.id === 'orchestrator' ? 'builtin' : 'library'));
  for (const conductor of [false, true]) {
    const config = { roles: {}, ...(conductor && { conductor: true }) };
    const h = dialogHarness(t, seatsInfo({ roles, template: config, config }), { language: 'zh' });
    const tree = h.render(), group = byAttr(tree, 'data-team-group'), mode = conductor ? 'on' : 'off';
    assert.deepEqual(findAll(tree, node => node.props['data-seat']).map(node => node.props['data-seat']), ['orchestrator'], `${mode}: the lead alone`);
    assert.equal(textOf(byAttr(group, 'data-team-empty')), '团队里还没有成员。点「添加角色」从角色库挑选。', `${mode}: the empty team says where members come from`);
    assert.equal(find(group, node => String(node.props.className).startsWith('seats-team-grid')), undefined, `${mode}: no empty grid`);
    const note = byAttr(group, 'className', 'seats-mode-note');
    if (conductor) assert.equal(note, undefined);
    else assert.equal(textOf(note), '指挥家模式已关闭：总指挥自己完成所有任务。', 'off: the note names no other role');
    const add = byAttr(tree, 'data-add-role');
    assert.equal(add.props.className, 'seats-btn', `${mode}: 添加角色 is never greyed out`);
    assert.equal(add.props.disabled, undefined);
    add.props.onClick();
    assert.equal(byAttr(h.render(), 'data-routing-tab', 'library').props['aria-selected'], true, `${mode}: it opens the role library`);
  }
  const full = dialogHarness(t, seatsInfo(), { language: 'zh' }).render();
  assert.equal(textOf(byAttr(full, 'className', 'seats-mode-note')), '指挥家模式已关闭：总指挥自己完成所有任务，其余角色不可用。', 'a set-up team reads as before');
  assert.equal(byAttr(full, 'data-team-empty'), undefined);
  assert.match(find(full, node => String(node.props.className).startsWith('seats-team-grid')).props.className, /is-unavailable/);
  const css = readCss('src/features/agents/seats-dialog.css');
  assertRule(css, '.seats-team-grid.is-unavailable', { opacity: '0.45', 'pointer-events': 'none' }, 'the members grey out with conductor mode off');
});

test('the team chart offers no team preset, and a role no longer shipped reads like any member and leaves in one click', async t => {
  const retired = { ...shipped({ id: 'researcher', name: '研究', duty: '技术研究', detail: '', outputs: '' }, 'library'), enabled: true, deprecated: { replacement: 'architect' } };
  const info = seatsInfo({ roles: [...team.roles.map(role => shipped(role)), retired],
    template: { roles: {}, conductor: true }, config: { roles: { researcher: { enabled: true } }, conductor: true } });
  const h = dialogHarness(t, info);
  let tree = h.render();
  const text = textOf(tree);
  for (const words of ['团队预设', '普通软件', '游戏开发', 'Team preset', 'Game development']) assert.ok(!text.includes(words), 'no preset words: ' + words);
  assert.equal(byAttr(tree, 'data-preset'), undefined);
  assert.equal(byAttr(tree, 'data-preset-choice'), undefined);
  assert.ok(!text.includes('Retired'), 'no label that reads like a lost connection');
  assert.equal(textOf(byAttr(tree, 'data-retire-role', 'researcher')), 'Remove');
  byAttr(tree, 'data-retire-role', 'researcher').props.onClick();
  tree = h.render();
  assert.equal(byAttr(tree, 'data-retire-role', 'researcher'), undefined, 'a stopped role leaves the team');
  byAttr(tree, 'data-save').props.onClick();
  await settle();
  assert.deepEqual(h.calls, [['project', 'p1', { roles: {}, conductor: true }, 'at-open']]);
});

test('English localizes every shipped role library field and the copy suffix', () => {
  const { guideMetadata } = require('../electron/features/routing/guide-format.cjs');
  const guide = fs.readFileSync(path.join(__dirname, '../resources/routing/model-routing.md'), 'utf8');
  const { library, roles } = guideMetadata(guide, 'model-routing');
  for (const { name, duty, detail, outputs } of roles.filter(role => library.includes(role.id))) {
    for (const key of ['席位 · ' + name, name, duty, detail, outputs]) {
      assert.ok(en[key], 'missing translation for ' + key);
    }
  }
  assert.equal(en['副本'], ' copy');
});

test('the library shows plain counts with no limit notes, keeps add buttons usable, and keeps the orchestrator lock', t => {
  const custom = Object.fromEntries(Array.from({ length: 10 }, (_, i) => [
    'x-dev-' + i, { from: 'developer', name: 'Extra ' + i, duty: 'Develop', enabled: true },
  ]));
  const joined = Array.from({ length: 10 }, (_, i) => shipped({ id: 'lib-' + i, name: 'Lib ' + i, duty: '', detail: '', outputs: '' }, 'library'));
  for (const role of joined) custom[role.id] = { enabled: true };
  const libraryRole = shipped({ id: 'a11y', name: '无障碍', duty: '无障碍验证', detail: '', outputs: '' }, 'library');
  const info = seatsInfo({ roles: [...team.roles.map(role => shipped(role)), ...joined, libraryRole], config: { roles: custom } });
  const h = dialogHarness(t, info, { language: 'zh' });
  const teamChart = h.render();
  const totalEnabled = SEATS.length + 10 + 10;
  assert.equal(textOf(byAttr(teamChart, 'data-routing-tab', 'team')), `团队${totalEnabled}`);
  assert.equal(byAttr(openMenu(h, 'reviewer'), 'data-role-lock', 'fresh'), undefined);
  assert.match(byAttr(teamChart, 'data-scope', 'project').props.title, /\.agentrix\/routing\.json/);
  byAttr(teamChart, 'data-routing-tab', 'library').props.onClick();
  const library = h.render();
  assert.match(textOf(library), new RegExp(`自定义 10 · 已启用 ${totalEnabled}`));
  assert.equal(byAttr(library, 'data-role-limit', 'enabled'), undefined);
  assert.equal(byAttr(library, 'data-role-limit', 'custom'), undefined);
  assert.equal(byAttr(library, 'data-new-role').props.disabled, undefined);
  const join = byAttr(library, 'data-toggle-role', 'a11y');
  assert.equal(textOf(join), '加入团队');
  assert.match(textOf(byAttr(library, 'data-library-role', 'developer')), /已加入/);
  const more = id => { byAttr(h.render(), 'data-role-more', id).props.onClick(pickButton(id)); return liveMenu(h); };
  assert.equal(textOf(byAttr(more('developer'), 'data-toggle-role', 'developer')), '移出团队');
  const lead = more('orchestrator'), toggle = byAttr(lead, 'data-toggle-role', 'orchestrator');
  assert.ok(byAttr(lead, 'data-edit-role', 'orchestrator'));
  assert.equal(toggle.props['aria-disabled'], true);
  assert.match(textOf(byAttr(lead, 'id', toggle.props['aria-describedby'])), /总指挥必须保留/);
  assert.match(textOf(byAttr(library, 'data-library-role', 'x-dev-0')), /项目角色/);
});

test('drafts use the main process role defaults and preserve its library order', t => {
  const mainRoles = team.roles.map(role => shipped(role));
  const developer = mainRoles.find(role => role.id === 'developer');
  const a11y = { ...shipped({ ...developer, id: 'a11y', name: '无障碍' }, 'library'),
    enabled: false, fresh: false, defaultEnabled: true, defaultFresh: true, defaultSeat: { model: 'gpt-6.2-sol', effort: 'low' } };
  const frontend = { ...shipped({ ...developer, id: 'frontend', name: '前端' }, 'library'), inherits: 'architect' };
  const info = seatsInfo({ roles: [...mainRoles, a11y, frontend] });
  const config = { roles: { a11y: { fresh: false }, frontend: { enabled: true } } };
  const roles = seatsLib.draftRoles(info, config);
  const seats = seatsLib.resolveDraftSeats(info.defaults, roles, config);
  assert.deepEqual(roles.slice(-2).map(role => role.id), ['a11y', 'frontend']);
  assert.deepEqual(roles.find(role => role.id === 'a11y'), { ...a11y, enabled: true });
  assert.deepEqual(seats.a11y, a11y.defaultSeat);
  assert.deepEqual(seats.frontend, seats.architect);
  const picked = { ...config, roles: { ...config.roles, a11y: { fresh: false, ...seats.a11y } } };
  assert.deepEqual(seatsLib.cleanDraft(info, { roles: { ...picked.roles, a11y: { enabled: true, ...picked.roles.a11y } } }), picked, 'a choice equal to the default stays');

  const h = dialogHarness(t, { ...info, config });
  const chart = h.render();
  assert.equal(find(byAttr(chart, 'data-seat', 'orchestrator'), node => node.props.type === 'checkbox'), undefined);
  assert.doesNotMatch(textOf(byAttr(chart, 'data-seat', 'a11y')), /instance/i, 'an old fresh setting marks no card');
});

test('invalid editor fields override the normal border and keep the visible focus outline', () => {
  const css = readCss('src/features/agents/seats-dialog.css');
  assertRule(css, '.seats-role-fields :is(input, textarea, select)[aria-invalid="true"]', { 'border-color': 'var(--danger)' });
  assertRule(css, '.seats-dialog :focus-visible', { outline: '2px solid var(--focus-ring)', 'outline-offset': '2px' });
});

test('pending and invalid project files replace the saved status and show the template label once', async t => {
  const info = seatsInfo({ routing: source({ layer: 'template', state: 'pending', actions: ['apply', 'keep'] }) });
  const h = dialogHarness(t, info, { language: 'zh' });
  const check = (tree, status) => {
    const row = find(tree, node => node.props.className === 'seats-head');
    assert.equal(textOf(find(row, node => node.props.className === 'seats-effective')), status);
    assert.doesNotMatch(textOf(row), /下一次对话生效|没有改动/);
    assert.equal(find(row, node => node.props.className?.includes('seats-dot')), undefined);
  };
  const pending = h.render();
  check(pending, '等你确认');
  const header = find(pending, node => node.props.className === 'seats-head');
  assert.equal((textOf(header).match(/我的默认模板/g) ?? []).length, 1);
  h.deliver({ ...info, routing: { ...info.routing, state: 'invalid', actions: ['keep'], error: { code: 'bad-json' } } });
  await settle();
  check(h.render(), '文件未应用');
});

test('a changed review digest temporarily disables every action and sends only the latest digest', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const pending = digest => source({ state: 'pending', digest, actions: ['apply', 'keep', 'overwrite'] });
  const info = seatsInfo({ routing: pending('old'), current: DEFAULTS }), calls = [];
  const accepted = seatsInfo({ current: DEFAULTS, project: { architect: { model: 'sonnet', effort: 'medium' } } });
  const h = dialogHarness(t, info, { resolveRouting: async (...args) => {
    calls.push(args);
    h.deliver(accepted);
    return { ok: true };
  } });
  const action = (tree, id = 'apply') => byAttr(tree, 'data-routing-action', id);
  assert.equal(action(h.render()).props.disabled, false);
  h.deliver({ ...info, routing: pending('new') });
  await settle();
  const changed = h.render();
  assert.match(textOf(byAttr(changed, 'data-review-refreshed')), /Review refreshed/);
  for (const id of ['apply', 'keep', 'overwrite']) {
    assert.equal(action(changed, id).props.disabled, true);
    action(changed, id).props.onClick();
  }
  assert.deepEqual(calls, []);
  t.mock.timers.tick(1000);
  const ready = h.render();
  assert.equal(action(ready).props.disabled, false);
  action(ready).props.onClick();
  await settle();
  assert.deepEqual(calls, [['p1', 'apply', 'new']]);
  assert.equal(byAttr(h.render(), 'data-routing-review'), undefined);
  const notice = byAttr(h.render(), 'data-routing-status');
  assert.equal(textOf(notice), '✓Saved');
  byAttr(h.render(), 'data-now').props.onClick();
  assert.match(textOf(byAttr(h.render(), 'data-current-seat', 'architect')), /Sonnet · medium/);
});

const headOf = tree => find(tree, node => node.props.className === 'seats-head');
test('the dialog’s status and buttons move to a second row together when the header is full, and close keeps the corner', t => {
  const head = headOf(dialogHarness(t, seatsInfo()).render()), actions = find(head, node => node.props.className === 'seats-head-actions');
  for (const attr of ['data-routing-status', 'data-reset', 'data-save']) assert.ok(byAttr(actions, attr), attr);
  assert.equal(byAttr(actions, 'aria-label', 'Close'), undefined); assert.ok(byAttr(head, 'aria-label', 'Close'));
  const css = readCss('src/features/agents/seats-dialog.css');
  assertRule(css, '.seats-head', { 'flex-wrap': 'wrap', padding: '11px 64px 12px 20px' }, 'by its content at every width, with room above and below');
  assertRule(css, '.seats-head-actions .seats-btn', { flex: 'none' });
  assertRule(css, '.seats-head > .is-icon', { position: 'absolute', right: '20px' });
});

// ---- the real layout, drawn by headless Chromium -----------------------------------------------------------------------------------------
const browserPath = [
  process.env['ProgramFiles(x86)'] && path.join(process.env['ProgramFiles(x86)'], 'Microsoft/Edge/Application/msedge.exe'),
  process.env.ProgramFiles && path.join(process.env.ProgramFiles, 'Google/Chrome/Application/chrome.exe'),
  '/usr/bin/chromium', '/usr/bin/google-chrome', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
].find(filename => filename && fs.existsSync(filename));
const browserTest = { skip: !githubActions(process.env) ? 'Browser tests run only in GitHub Actions.' : !browserPath, timeout: 60000 * timeoutScale };
async function drawnPage(t, body, sheets) {
  const browser = await require('playwright-core').chromium.launch({ executablePath: browserPath, headless: true, timeout: 30000 * timeoutScale });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1600, height: 900 } });
  await page.setContent(`<!doctype html><html data-motion="off"><head><meta charset="utf-8"></head><body>${body}</body></html>`);
  for (const sheet of ['shared/styles/themes.css', 'shared/styles/typography.css', 'shared/styles/styles.css', ...sheets]) await page.addStyleTag({ path: path.join(__dirname, '../src', sheet) });
  return page;
}

test('drawn: in English the dialog’s header cuts no button and touches no edge from 1024 to 1500 px, for the project and the template', browserTest, async t => {
  const h = dialogHarness(t, seatsInfo()), heads = [renderToStaticMarkup(headOf(h.render()))];
  byAttr(h.render(), 'data-scope', 'template').props.onClick();
  heads.push(renderToStaticMarkup(headOf(h.render())));
  assert.match(heads[1], /New projects use this template by default/);
  const page = await drawnPage(t, heads.map(head => `<div class="seats-dialog" style="height:200px">${head}</div>`).join(''), ['features/agents/seats-dialog.css']);
  for (const window of [1024, 1100, 1200, 1280, 1500]) {
    const drawn = await page.evaluate(width => [...document.querySelectorAll('.seats-dialog')].map(dialog => {
      dialog.style.width = `${width}px`;
      const head = dialog.querySelector('.seats-head').getBoundingClientRect(), parts = [...dialog.querySelectorAll('h2, button, [data-routing-status]')], boxes = parts.map(part => part.getBoundingClientRect());
      return { spilt: parts.filter(part => part.scrollWidth > part.clientWidth + 1 || part.scrollHeight > part.clientHeight + 1).map(part => part.textContent),
        room: boxes.every(box => box.top >= head.top + 8 && box.bottom <= head.bottom - 8 && box.left >= head.left + 8 && box.right <= head.right - 8),
        apart: boxes.every((a, i) => boxes.slice(i + 1).every(b => a.right <= b.left || b.right <= a.left || a.bottom <= b.top || b.bottom <= a.top)), status: dialog.querySelector('[data-routing-status]').clientHeight };
    }), window - 32);
    assert.deepEqual(drawn, drawn.map(() => ({ spilt: [], room: true, apart: true, status: 20 })), `${window}px`);
  }
});

// Every size the app's window takes, at 100% and at 125% (a zoomed window lays out on 1/1.25 of its pixels).
test('drawn: with 10 roles the dialog stays under the title bar and 16px inside every window, and its chart scrolls to the last row’s model buttons', browserTest, async t => {
  const extra = Object.fromEntries(['后端', '安全', '前端'].map((name, at) => [`x-more-${at}`, { from: 'developer', name, definition: { description: '按任务单实现并自测', access: 'scoped' } }]));
  const h = dialogHarness(t, seatsInfo({ project: extra, config: { roles: extra, conductor: true } }), { language: 'zh', stubs: { '../team-memory/TeamMemoryTab': { TeamMemoryTab: () => null } } });
  const markup = renderToStaticMarkup(h.render());
  assert.equal(markup.match(/data-pick="/g).length, 10);
  const page = await drawnPage(t, markup, ['features/agents/seats-dialog.css', 'features/agents/seats-batch.css']);
  for (const [width, height] of [[1024, 700], [1100, 720], [1400, 900], [1700, 1000], [1900, 1040]]) for (const zoom of [1, 1.25]) {
    await page.setViewportSize({ width: Math.round(width / zoom), height: Math.round(height / zoom) });
    const drawn = await page.evaluate(() => {
      const chart = document.querySelector('.seats-chart'), box = document.querySelector('.seats-dialog').getBoundingClientRect();
      chart.scrollTop = chart.scrollHeight;
      const row = [...chart.querySelectorAll('[data-pick]')].slice(-3).map(button => ({ button, at: button.getBoundingClientRect() }));
      return { inside: box.top >= 40 && box.left >= 16 && box.bottom <= innerHeight - 16 && box.right <= innerWidth - 16, tall: Math.round(box.height) === Math.min(1000, innerHeight - 56),
        reached: row.map(({ button, at }) => at.bottom <= box.bottom && button.contains(document.elementFromPoint(at.x + at.width / 2, at.y + at.height / 2))) };
    });
    assert.deepEqual(drawn, { inside: true, tall: true, reached: [true, true, true] }, `${width}×${height} at ${zoom * 100}%`);
  }
});

// The app's smallest windows on a small screen, then the usual ones, as the page sees them at each zoom.
test('drawn: three whole models show in every window and zoom under one scroller, the depths can be reached, and no word of the owner covers another', browserTest, async t => {
  for (const language of ['zh', 'en']) {
    const info = seatsInfo({ config: { roles: {}, conductor: true }, defaultsMoved: [{ seat: 'developer', from: 'gpt-6.2-sol', to: 'gpt-6.3-sol' }] });
    const h = dialogHarness(t, info, { language, stubs: { '../team-memory/TeamMemoryTab': { TeamMemoryTab: () => null } } });
    const page = await drawnPage(t, renderToStaticMarkup(h.render()), ['features/agents/seats-dialog.css', 'features/agents/seats-batch.css']);
    for (const [width, height] of [[1024, 720], [1024, 768], [1230, 840], [1500, 940]]) for (const zoom of [1, 1.25, 1.5]) for (const banner of [true, false]) {
      await page.setViewportSize({ width: Math.round(width / zoom), height: Math.round(height / zoom) });
      const drawn = await page.evaluate(banner => {
        document.querySelector('.seats-strip').style.display = banner ? '' : 'none';
        const column = document.querySelector('.seats-column') ?? document.querySelector('.seats-side'), rows = [...column.querySelectorAll('[data-assign]')];
        const scrolls = node => /auto|scroll/.test(getComputedStyle(node).overflowY) && node.scrollHeight > node.clientHeight + 1;
        const seen = node => { const box = node.getBoundingClientRect(); return [box.top + 1, box.bottom - 1].every(y => node.contains(document.elementFromPoint(box.x + box.width / 2, y))); };
        const around = [];
        for (let node = rows[0].parentElement; node; node = node.parentElement) if (scrolls(node)) around.push(node.className);
        rows[0].scrollIntoView({ block: 'nearest' }); rows[2].scrollIntoView({ block: 'nearest' });
        const shown = rows.filter(seen).length, last = [...column.querySelectorAll('[data-pop-effort]')].at(-1);
        last.scrollIntoView({ block: 'nearest' });
        const range = document.createRange(), textBox = tag => { range.selectNodeContents(document.querySelector(`.seats-owner ${tag}`)); return range.getBoundingClientRect(); };
        const name = textBox('h3'), words = textBox('p');
        return { rows: shown >= 3 || shown, scrollers: around.length <= 1 || around, depths: seen(last), apart: name.right <= words.left || name.bottom <= words.top };
      }, banner);
      assert.deepEqual(drawn, { rows: true, scrollers: true, depths: true, apart: true }, `${language}, ${width}×${height} at ${zoom * 100}%${banner ? ' with a notice' : ''}`);
    }
  }
});

test('the owner’s name and words take the height their font draws, and no less than the rows beside them', () => {
  const css = readCss('src/features/agents/seats-dialog.css');
  assertRule(css, '.seats-owner h3', { 'min-height': '20px', 'line-height': 'normal' });
  assertRule(css, '.seats-owner p', { 'min-height': '16px', 'line-height': 'normal' });
  const fixed = css.blocks.filter(({ selector, properties }) => /\.seats-owner\b.*(h3|p)\b/.test(selector) && /\d/.test(properties['line-height'] ?? ''));
  assert.deepEqual(fixed, [], 'no window size sets a fixed line again');
});

// A font far wider and taller than any system's, the same one on every platform.
test('drawn: in a wide and tall font the owner’s name and words stay apart in every window', browserTest, async t => {
  const font = fs.readFileSync(path.join(__dirname, '../node_modules/katex/dist/fonts/KaTeX_Main-Regular.woff2'), 'base64');
  for (const language of ['zh', 'en']) {
    const h = dialogHarness(t, seatsInfo(), { language, stubs: { '../team-memory/TeamMemoryTab': { TeamMemoryTab: () => null } } });
    const page = await drawnPage(t, renderToStaticMarkup(h.render()), ['features/agents/seats-dialog.css', 'features/agents/seats-batch.css']);
    await page.addStyleTag({ content: `@font-face { font-family: Tall; src: url(data:font/woff2;base64,${font}); size-adjust: 130%; ascent-override: 120%; descent-override: 50%; }
      :root { --font-ui: Tall, sans-serif; }` });
    await page.evaluate(() => document.fonts.load('14px Tall'));
    for (const [width, height] of [[1024, 720], [900, 900], [819, 576], [683, 480], [1500, 940]]) {
      await page.setViewportSize({ width, height });
      const drawn = await page.evaluate(() => {
        const range = document.createRange();
        const [name, words] = ['h3', 'p'].map(tag => { range.selectNodeContents(document.querySelector(`.seats-owner ${tag}`)); return range.getBoundingClientRect(); });
        return { tall: name.height > 20 && words.height > 16, apart: name.right <= words.left || name.bottom <= words.top };
      });
      assert.deepEqual(drawn, { tall: true, apart: true }, `${language}, ${width}×${height}`);
    }
  }
});

// The expanded project's views of one bridge, each on its own hooks: they meet only in the shared store.
function routingViews(t, answer) {
  const { followTeamMode, teamMode } = require('../src/features/agents/team-mode.ts');
  const reads = [], routing = new Set(), stops = [];
  const agentrix = { onRouting: listener => { routing.add(listener); return () => routing.delete(listener); },
    routingSeats: (...ids) => { reads.push(ids); return answer(...ids); } };
  const props = (terminalId, sessionId) => [{ terminal: { id: terminalId, sessionId, cliActive: true } }, { projectId: 'shared', terminalId, sessionId },
    { projectId: 'shared', terminal: { id: terminalId, sessionId, cliActive: false } }];
  const views = [['MainModel.tsx', 'MainModelGroup', { './lead-state.ts': { leadState: () => ({}) } }], ['RoutingKeyCard.tsx', 'RoutingKeyCard', {}],
    ['ApiUsage.tsx', 'ApiUsage', { '../native-session/native-store.ts': { useUsageRevision: () => 0 },
      '../native-session/native-bridge.ts': { nativeBridge: () => null } }]]
    .map(([file, name, stubs], index) => mount(t, file, name, props('shared-1', 's1')[index], stubs));
  globalThis.window = { agentrix };
  stops.push(followTeamMode('shared'));
  // Like React: a commit ends every old effect before it starts a new one.
  const draw = (terminalId, sessionId) => {
    views.forEach((view, index) => { view.props = props(terminalId, sessionId)[index]; });
    return views.map(view => view.render());
  };
  return { reads, routing, draw, teamMode, change: () => routing.forEach(listener => listener()),
    leave: () => { views.forEach(view => view.unmount()); stops.forEach(stop => stop()); } };
}

test('the expanded project’s views share one routing read and one listener, and leave nothing behind', async t => {
  let info = seatsInfo({ current: DEFAULTS, conductor: false });
  const h = routingViews(t, async () => clone(info));
  h.draw('shared-1', 's1'); await settle();
  assert.deepEqual(h.reads.splice(0), [['shared', null], [null, 'shared-1']], 'the heading, the key and the usage card ask once between them');
  assert.equal(h.routing.size, 1);
  const [heading, key] = h.draw('shared-1', 's1');
  assert.ok(heading.props.seats && key, 'and all of them show the answer');
  info = { ...info, conductor: true };
  h.change(); await settle();
  assert.deepEqual(h.reads.splice(0), [['shared', null], ['shared', 'shared-1']], 'a change asks once for the project and once for its terminal');
  assert.equal(h.teamMode('shared'), true);
  const changed = h.draw('shared-1', 's1')[0].props.seats;
  assert.equal(changed.conductor, true);
  h.change(); await settle();
  assert.equal(h.draw('shared-1', 's1')[0].props.seats, changed, 'an answer that says the same is the same object: no view draws again');
  h.leave();
  assert.equal(h.routing.size, 0);
});

test('a followed terminal is read again for each commit, never from an entry or a bridge that was left', async t => {
  const { followSeats } = require('../src/features/agents/routing-store.ts');
  const waiting = [], seen = [], asked = [], api = { routingSeats: (...ids) => { asked.push(ids); return new Promise((resolve, reject) => waiting.push({ resolve, reject })); } };
  const saved = globalThis.window;
  t.after(() => { globalThis.window = saved; });
  globalThis.window = { agentrix: api };
  const see = name => (info, ok) => seen.push([name, info?.id ?? null, ok]);
  const first = followSeats('p', 't', see('first')), running = { current: {} };
  waiting[0].resolve({ id: 1, ...running }); await settle();
  const second = followSeats('p', 't', see('second'));
  assert.deepEqual(seen.splice(0), [['first', 1, true], ['second', 1, true]], 'a later view has the last answer at once');
  assert.equal(asked.length, 2, 'and asks for a new one');
  waiting[1].reject(new Error('no answer')); await settle();
  assert.deepEqual(seen.splice(0), [['first', null, false], ['second', null, false]]);
  first(); second();
  const late = followSeats('p', 't', see('late')); late();
  waiting[2].resolve({ id: 2, ...running }); await settle();
  globalThis.window = { agentrix: { ...api } };
  const other = followSeats('p', 't', see('other'));
  assert.deepEqual(seen, [], 'neither a left view nor another bridge gets an old answer');
  other();
});

test('a terminal read before its project was known is read again only when main found no running lead', async t => {
  const { followSeats } = require('../src/features/agents/routing-store.ts'), saved = globalThis.window;
  t.after(() => { globalThis.window = saved; });
  for (const [current, expected] of [[{}, [[null, 't']]], [null, [[null, 't'], ['p', 't']]]]) {
    const asked = [], seen = [];
    globalThis.window = { agentrix: { routingSeats: async (...ids) => { asked.push(ids); return { asked: ids[0], current }; } } };
    const stops = [null, 'p'].map(projectId => followSeats(projectId, 't', info => seen.push(info.asked)));
    await settle();
    assert.deepEqual(asked, expected);
    assert.deepEqual(seen, Array(2).fill(expected.at(-1)[0]), 'both views get the one answer that holds');
    stops.forEach(stop => stop());
  }
});

test('what the window says of a change is in the language of the moment, also when it was said before the language changed', async t => {
  const h = dialogHarness(t, seatsInfo(), { language: 'zh' });
  const said = tree => textOf(find(tree, node => node.props.className === 'seats-notice'));
  const both = (view = h) => ['zh', 'en', 'zh'].map(language => { view.speak(language); return said(view.render()); });
  h.render(); await settle();
  byAttr(openMenu(h, 'designer'), 'data-assign', 'haiku').props.onClick();
  const [picked, pickedEnglish, pickedAgain] = both();
  assert.match(picked, /^草稿 · 设计.* 换成 Haiku/); assert.doesNotMatch(pickedEnglish, /[一-鿿]/); assert.equal(pickedAgain, picked);
  h.deliver(seatsInfo({ project: { qa: { model: 'opus', effort: 'high' } }, routing: source({ digest: 'elsewhere' }) })); await settle(); h.render();
  const [merged, mergedEnglish, mergedAgain] = both();
  assert.match(merged, /^团队刚在别处改过，已并入：.*；你的改动还在，尚未保存$/);
  assert.match(mergedEnglish, /^The team was just changed elsewhere\. Taken over: /); assert.doesNotMatch(mergedEnglish, /[一-鿿]/);
  assert.equal(mergedAgain, merged);
  const read = dialogHarness(t, seatsInfo(), { language: 'zh', refreshed: seatsInfo() });
  read.render(); await settle(); byAttr(read.render(), 'data-refresh').props.onClick(); await settle();
  assert.deepEqual(both(read), ['模型列表已刷新', en['模型列表已刷新'], '模型列表已刷新']);
});

// The team window of a project on this computer. panes: its terminals as main tells them; events: what an open conversation holds.
function positionsHarness(t, { config = { roles: {} }, panes = [], events = [], saved } = {}) {
  const project = { id: 'p1', terminals: panes }, nativeSession = { snapshot: async () => ({ ok: true, value: { events, state: 'idle' } }) };
  const api = { getState: async () => ({ ok: true, value: { projects: [project] } }), nativeSession, leadPositions: { split: async () => ({ ok: true }), join: async () => ({ ok: true }) } };
  const h = dialogHarness(t, seatsInfo({ config, routing: source(), ...saved }), { language: 'zh', api });
  const on = () => { const tree = h.render(); return [byAttr(tree, 'data-positions').props['aria-checked'], byAttr(tree, 'data-conductor').props['aria-pressed']]; };
  const line = key => { const node = byAttr(h.render(), ...key); return node ? textOf(node) : null; };
  return Object.assign(h, { on, press: key => byAttr(h.render(), key).props.onClick({}), told: () => line(['id', 'seats-mode-turned-on']), note: () => line(['className', 'seats-position-note']) });
}

test('两个岗位 shows with conductor mode off, turns it on with a line that says so, and goes with it', async t => {
  const h = positionsHarness(t);
  assert.deepEqual([h.on(), h.told()], [[false, false], null]);
  h.press('data-positions');
  assert.deepEqual([h.on(), h.told()], [[true, true], '已一并打开指挥家模式']);
  h.press('data-positions');
  assert.deepEqual([h.on(), h.told()], [[false, true], null], 'conductor mode stays as it is');
  h.press('data-positions'); h.press('data-conductor');
  assert.deepEqual(h.on(), [false, false]);
  assert.ok(byAttr(h.render(), 'data-save').props.disabled, 'the draft is back at what is saved');
  h.press('data-conductor');
  assert.deepEqual(h.on(), [false, true], 'the two do not come back by themselves');
  h.press('data-positions'); h.press('data-reset');
  assert.deepEqual(h.on(), [false, false]);
  h.press('data-reset-undo');
  assert.deepEqual(h.on(), [true, true], 'undoing 恢复默认 brings both back');
  byAttr(h.render(), 'data-save').props.onClick();
  await settle(); await settle();
  assert.deepEqual([h.calls.length, h.calls[0][2]], [1, { roles: { 'research-lead': { enabled: true } }, conductor: true }]);
});

test('two positions keep conductor mode on when the member that had turned it on leaves again', t => {
  const roles = team.roles.map(role => shipped(role, role.id === 'orchestrator' ? 'builtin' : 'library')), h = positionsHarness(t, { saved: { roles } });
  const tab = id => byAttr(h.render(), 'data-routing-tab', id).props.onClick();
  tab('library');
  byAttr(h.render(), 'data-toggle-role', 'architect').props.onClick({ currentTarget: undefined });
  tab('team');
  assert.deepEqual([h.on(), h.told()], [[false, true], '加了成员，已自动打开']);
  h.press('data-positions');
  byAttr(h.render(), 'data-role-more', 'architect').props.onClick(pickButton('architect'));
  byAttr(liveMenu(h), 'data-toggle-role', 'architect').props.onClick();
  assert.deepEqual([h.on(), !!byAttr(h.render(), 'data-team-empty')], [[true, true], true]);
});

test('the line on a split speaks of the present conversation only where something was said in one', async t => {
  const live = { id: 'p1', nativeRuntimeSessionId: 'r1', savedConversation: true, cliActive: true }, said = { type: 'item.upsert', payload: { kind: 'user-message', content: { text: 'hi' } } };
  const letter = { type: 'item.upsert', payload: { kind: 'letter', content: {} } }, state = { type: 'session.state', payload: { state: 'idle' } };
  const fresh = '研究员和工程经理各开一个新的对话。', goesOn = /^现在的对话会成为工程经理/;
  for (const [name, options, words] of [
    ['none open', {}, fresh], ['open, numbered, nothing said', { panes: [live], events: [state, letter] }, fresh],
    ['an owner’s shell', { panes: [{ id: 's', ownerShell: true, cliActive: true }] }, fresh],
    ['something said', { panes: [live], events: [state, said] }, goesOn], ['closed, saved', { panes: [{ id: 'p1', savedConversation: true, cliActive: false }] }, goesOn],
  ]) {
    const h = positionsHarness(t, options);
    h.press('data-positions'); h.render();
    await settle(); await settle();
    if (typeof words === 'string') assert.equal(h.note(), words, name); else assert.match(h.note(), words, name);
  }
});
