const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const ts = require('typescript');
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');
const seatsLib = require('../src/features/agents/routing-seats.ts');
const definitionLib = require('../src/features/agents/role-definition.ts');
const { readCss, assertRule } = require('./helpers/css-rules.cjs');
const { normalizeRoleText, roleKind, roleLocks } = require('../electron/features/routing/role-rules.mjs');
const en = require('../electron/locales/en.json');
const team = require('./fixtures/team-seats.json');

// The role editor (one description and an access tier, .agentrix/mockups/role-simple), rendered without a DOM as in seats-ui.test.cjs.
const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
const catalog = [['opus', 'Opus'], ['sonnet', 'Sonnet']].map(([model, label]) => ({ model, label, family: 'claude', efforts: EFFORTS, fast: false, rank: 2, available: true }));
const shipped = (role, source = 'builtin') => {
  const kind = roleKind(role.id, ['developer']);
  const fresh = role.id === 'reviewer';
  return { ...role, source, kind, enabled: true, fresh, defaultEnabled: true, defaultFresh: fresh, locked: roleLocks(kind, source) };
};
const REVIEWER = { description: 'Review the change and give a verdict.\nDo not edit code.', access: 'read' };
const roles = () => team.roles.map(role => role.id === 'reviewer' ? { ...shipped(role), definition: REVIEWER } : shipped(role));

function compile(file, hooks, stubs = {}) {
  const filename = path.join(__dirname, '..', 'src/features/agents', file), mod = new Module(filename, module);
  mod.filename = filename; mod.paths = Module._nodeModulePaths(path.dirname(filename));
  const original = mod.require.bind(mod);
  mod.require = name => {
    if (name === 'react') return { ...React, ...hooks };
    if (name === 'react-dom') return { createPortal: node => node, flushSync: fn => fn() };
    if (name === '@phosphor-icons/react') return new Proxy({}, { get: () => () => null });
    if (name === '../../shared/i18n') return { currentLanguage: () => 'en', t: (text, values = {}) => (en[text] ?? text).replace(/\{(\w+)\}/g, (m, key) => values[key] ?? m) };
    if (name === '../../shared/Select') return { Select: function Select() { return null; } };
    if (name === './routing-seats') return seatsLib;
    if (name === './role-definition') return definitionLib;
    if (name === '../workspace/useProjectReorder') return compile('../workspace/useProjectReorder.ts', hooks, stubs);
    if (name === '../../shared/routing-role-icons.ts') return compile('../../shared/routing-role-icons.ts', hooks, stubs);
    if (name === '../../shared/motion') return { motionReduced: () => true, observeMotion: () => () => {} };
    if (['./RoleEditor', './RoutingReview'].includes(name)) return compile(name.slice(2) + '.tsx', hooks, stubs);
    if (name === '../../shared/routing-command.ts') return { OPEN_SEATS: 'agentrix:open-seats', routingModelName: require('../src/shared/routing-command.ts').routingModelName,
      modelLabel: require('../src/shared/model-name.ts').modelLabel, aliasTarget: require('../src/shared/model-name.ts').aliasTarget,
      routingRoleName: text => en['席位 · ' + text] ?? en[text] ?? text, openSeats: () => {} };
    if (name === '../../shared/model-name') return require('../src/shared/model-name.ts');
    if (name === '../../shared/lead-routing-notices.ts') return require('../src/shared/lead-routing-notices.ts');
    if (name === '../../shared/fast-mode.ts') return require('../src/shared/fast-mode.ts');
    if (name.endsWith('.css')) return {};
    if (name === '../../shared/agent-label.ts' || name === './AgentBrandIcon.ts' || name === '../native-session/native-bridge.ts'
      || name.endsWith('/seat-rules.mjs') || name.endsWith('/role-rules.mjs') || name.includes('/cli-adapters/')) return original(name);
    return name.startsWith('.') ? {} : original(name);
  };
  const compilerOptions = { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2022 };
  mod._compile(ts.transpileModule(fs.readFileSync(filename, 'utf8'), { compilerOptions }).outputText, filename);
  return mod.exports;
}

function mount(t, file, name, props) {
  const slots = [], effects = [], previous = { window: globalThis.window, document: globalThis.document };
  let cursor = 0;
  const hooks = {
    useState(initial) {
      const index = cursor++;
      if (!(index in slots)) slots[index] = typeof initial === 'function' ? initial() : initial;
      return [slots[index], value => { slots[index] = typeof value === 'function' ? value(slots[index]) : value; }];
    },
    useRef(initial) { const index = cursor++; return slots[index] ??= { current: initial }; },
    useEffect(callback, deps) {
      const index = cursor++, last = slots[index];
      if (last && deps?.every((value, at) => Object.is(value, last.deps[at]))) return;
      effects.push(() => { last?.cleanup?.(); slots[index] = { deps, cleanup: callback() }; });
    },
  };
  hooks.useLayoutEffect = hooks.useEffect;
  globalThis.document ??= { activeElement: null, elementFromPoint: () => null, addEventListener() {}, removeEventListener() {} };
  const component = compile(file, hooks)[name];
  t.after(() => { for (const slot of slots) slot?.cleanup?.(); globalThis.window = previous.window; globalThis.document = previous.document; });
  return { props, render() { cursor = 0; const tree = component(this.props); while (effects.length) effects.shift()(); return tree; } };
}

const inline = new Set(['Field', 'AccessChoice', 'SharedRules', 'RoleModel', 'RoleFast', 'RunSettings', 'Advanced',
  'EditorFooter', 'RoutingTabs', 'MenuHeader', 'DialogHeader', 'DialogToolbar', 'RoutingStatus', 'DialogStrip', 'ConversationChoices', 'TeamChart', 'PresetChoice', 'RetiredTag',
  'ModelPalette', 'DialogMenu', 'TeamCard', 'SeatPicker', 'PickerSettings', 'TeamModelOptions', 'RoleLibrary', 'RoleActions', 'ProviderMark', 'PathText']);
const childrenOf = node => inline.has(node.type?.name) ? node.type(node.props) : node.props.children;
const walk = (node, visit) => {
  if (Array.isArray(node)) return node.forEach(child => walk(child, visit));
  if (!node || typeof node !== 'object' || !node.props) return;
  visit(node);
  walk(childrenOf(node), visit);
};
const findAll = (tree, match) => { const found = []; walk(tree, node => { if (match(node)) found.push(node); }); return found; };
const find = (tree, match) => findAll(tree, match)[0];
const byAttr = (tree, attr, value) => find(tree, node => value === undefined ? node.props[attr] !== undefined : node.props[attr] === value);
const textOf = node => typeof node === 'string' || typeof node === 'number' ? String(node)
  : Array.isArray(node) ? node.map(textOf).join('') : node?.props ? textOf(childrenOf(node)) : '';
const type = (node, value) => node.props.onChange({ target: { value, checked: value } });
// One walk per render: SharedRules keeps its open state in a hook, which an inline walk reaches once per render.
const view = handle => {
  const nodes = findAll(handle.render(), () => true);
  const attr = (name, value) => nodes.find(node => value === undefined ? node.props[name] !== undefined : node.props[name] === value);
  return { nodes, attr };
};

function editor(t, props = {}) {
  const saves = [];
  const handle = mount(t, 'RoleEditor.tsx', 'RoleEditor', {
    id: 'x-role-1', initial: { name: '', definition: { description: '', access: 'read' }, enabled: true }, roles: roles(), catalog, models: team.defaults, taken: [],
    save: (...args) => saves.push(args), close: () => {}, ...props,
  });
  return Object.assign(handle, { saves });
}
const save = handle => view(handle).attr('data-save-role');
const note = handle => textOf(view(handle).attr('data-role-save-note'));

function fillValid(handle) {
  type(view(handle).attr('data-role-text', 'name'), 'Planner');
  type(view(handle).attr('data-role-text', 'description'), '  Writes the plan.\r\nHands it to the orchestrator.  ');
}

test('a new role shows the copy choice, name, one description, the three access tiers, the rules line and run settings, nothing else', t => {
  const { nodes, attr } = view(editor(t));
  const fields = nodes.filter(node => node.props['data-role-field']).map(node => node.props['data-role-field']);
  assert.deepEqual(fields, ['copy', 'name', 'description', 'access']);
  for (const field of nodes.filter(node => node.props['data-role-field'] && node.type !== 'fieldset')) {
    assert.ok(find(field.props.children, node => node.props.className === 'seats-role-hint'), `${field.props['data-role-field']} has a how-to line`);
  }
  assert.deepEqual(nodes.filter(node => node.props['data-role-access']).map(node => [node.props['data-role-access'], node.props.checked]),
    [['read', true], ['scoped', false], ['all', false]], 'a new role starts read-only');
  assert.deepEqual(nodes.filter(node => node.props['data-role-section']).map(node => node.props['data-role-section']), ['run']);
  assert.equal(attr('data-role-text', 'description').props['aria-required'], 'true');
  assert.equal(attr('data-role-rules').props['aria-expanded'], false, 'the shared rules start folded');
  assert.equal(attr('data-role-rules-list'), undefined);
  assert.equal(attr('data-role-id'), undefined, 'the role ID stays inside 高级 until it is opened');
  assert.ok(attr('data-role-enabled'));
  for (const gone of ['data-role-fresh', 'data-role-preview', 'data-role-template', 'data-role-tool', 'data-role-peers', 'data-role-list']) assert.equal(attr(gone), undefined, gone);
});

test('save is pressable only with a name and a description, and the line beside it says what is missing', t => {
  const handle = editor(t);
  assert.equal(save(handle).props.disabled, true);
  assert.equal(note(handle), en['填好名称和说明后可以保存']);
  type(view(handle).attr('data-role-text', 'name'), 'Planner');
  assert.equal(note(handle), en['还差说明']);
  assert.equal(view(handle).attr('data-role-error', 'name'), undefined);
  type(view(handle).attr('data-role-text', 'description'), 'Writes the plan.');
  assert.equal(save(handle).props.disabled, false);
  assert.equal(note(handle), '');
  type(view(handle).attr('data-role-text', 'description'), '   ');
  assert.equal(textOf(view(handle).attr('data-role-error', 'description')), en['请写几句话说明这个角色是干什么的，这是唯一必须填的内容。'], 'a cleared description says so at once');
  assert.equal(view(handle).attr('data-role-text', 'description').props['aria-invalid'], true);
  assert.equal(note(handle), en['还差说明']);
  type(view(handle).attr('data-role-text', 'name'), '');
  assert.equal(note(handle), en['填好名称和说明后可以保存']);
  type(view(handle).attr('data-role-text', 'name'), 'Planner');
  type(view(handle).attr('data-role-text', 'description'), 'A'.repeat(20000));
  assert.equal(save(handle).props.disabled, false);
  assert.equal(textOf(find(view(handle).attr('data-role-field', 'description'), node => node.props.className === 'seats-role-counter')), '20000');
  type(view(handle).attr('data-role-text', 'description'), '说'.repeat(20000));
  assert.equal(save(handle).props.disabled, false);
  type(view(handle).attr('data-role-text', 'description'), 'A'.repeat(262145));
  assert.equal(save(handle).props.disabled, true);
  assert.equal(note(handle), en['角色说明超出 256 KB 上限']);
  assert.match(textOf(view(handle).attr('data-role-error', 'description')), /257 KB.*256 KB/);
  fillValid(handle);
  save(handle).props.onClick();
  const [id, value] = handle.saves[0];
  assert.equal(id, 'x-role-1');
  assert.equal(value.from, undefined);
  assert.deepEqual(value.definition, { description: 'Writes the plan.\nHands it to the orchestrator.', access: 'read' }, 'trimmed, line breaks kept');
});

test('picking a tier marks only that row and saves it', t => {
  const handle = editor(t);
  fillValid(handle);
  for (const access of ['all', 'scoped']) {
    view(handle).attr('data-role-access', access).props.onChange();
    assert.deepEqual(view(handle).nodes.filter(node => node.props['data-role-access'] && node.props.checked).map(node => node.props['data-role-access']), [access]);
  }
  const radio = view(handle).attr('data-role-access', 'scoped');
  assert.equal(radio.type, 'input');
  assert.equal(radio.props.type, 'radio');
  assert.equal(radio.props['aria-describedby'], 'role-access-scoped');
  save(handle).props.onClick();
  assert.equal(handle.saves[0][1].definition.access, 'scoped');
});

test('the shared rules open and fold from their line and are read-only', t => {
  const handle = editor(t);
  view(handle).attr('data-role-rules').props.onClick();
  let { attr } = view(handle);
  assert.equal(attr('data-role-rules').props['aria-expanded'], true);
  assert.equal(attr('data-role-rules').props['aria-controls'], 'role-shared-rules');
  const list = attr('data-role-rules-list');
  assert.equal(list.props.id, 'role-shared-rules');
  assert.equal(findAll(list, node => node.type === 'li').length, definitionLib.SHARED_RULES.length);
  assert.equal(findAll(list, node => ['input', 'textarea', 'button'].includes(node.type)).length, 0);
  attr('data-role-rules').props.onClick();
  ({ attr } = view(handle));
  assert.equal(attr('data-role-rules').props['aria-expanded'], false);
  assert.equal(attr('data-role-rules-list'), undefined);
});

test('a saved custom role saves only after a change; a built-in role is read-only with no copy button', t => {
  const custom = { ...shipped({ id: 'x-plan', name: 'Planner', duty: '', detail: '', outputs: '' }, 'custom'), from: 'developer', definition: REVIEWER };
  const handle = editor(t, { id: 'x-plan', existing: custom, idLocked: true, initial: { from: 'developer', name: 'Planner', definition: REVIEWER } });
  assert.equal(save(handle).props.disabled, true);
  assert.equal(note(handle), en['还没有改动']);
  assert.equal(find(handle.render(), node => node.type?.name === 'Select' && node.props.className === 'seats-role-copy'), undefined, 'a saved role has no copy choice');
  view(handle).attr('data-role-access', 'all').props.onChange();
  assert.equal(save(handle).props.disabled, false);
  view(handle).attr('data-role-access', 'read').props.onChange();
  assert.equal(note(handle), en['还没有改动'], 'changing back is no change');

  const reviewer = roles().find(role => role.id === 'reviewer');
  const builtin = view(editor(t, { id: 'reviewer', existing: reviewer, initial: { name: 'Reviewer', definition: REVIEWER } }));
  assert.equal(builtin.attr('data-role-text', 'description').props.readOnly, true);
  assert.equal(builtin.attr('data-role-text', 'description').props.value, REVIEWER.description);
  assert.ok(builtin.nodes.filter(node => node.props['data-role-access']).every(node => node.props.disabled));
  assert.ok(builtin.attr('data-role-locked'));
  assert.equal(builtin.attr('data-save-role'), undefined);
  assert.equal(builtin.attr('data-role-section', 'run'), undefined);
  assert.deepEqual(builtin.nodes.filter(node => node.type === 'button' && /copy/i.test(textOf(node))), [], '派遣同角色 replaces the copy buttons');
});

test('copying from an existing role is optional, brings its description and access once and leaves no tie but the inherited model', t => {
  const handle = editor(t);
  const copySelect = () => find(handle.render(), node => node.type?.name === 'Select' && node.props.className === 'seats-role-copy');
  assert.equal(copySelect().props.value, '');
  assert.ok(!copySelect().props.options.some(option => option.value === 'orchestrator'), 'the locked orchestrator is not offered');
  copySelect().props.onChange('reviewer');
  const { attr } = view(handle);
  assert.equal(attr('data-role-text', 'description').props.value, REVIEWER.description);
  assert.match(attr('data-role-text', 'name').props.value, /^Reviewe? copy$/, 'the copy name fits the 12-character limit');
  assert.equal(save(handle).props.disabled, false, 'a copy can be saved as it is');
  type(attr('data-role-text', 'description'), 'Review the docs.');
  assert.equal(roles().find(role => role.id === 'reviewer').definition.description, REVIEWER.description, 'the source role is not changed');
  save(handle).props.onClick();
  const [id, value] = handle.saves[0];
  assert.equal(id, 'x-reviewer-1');
  assert.equal(value.from, 'reviewer');
  assert.deepEqual(value.definition, { description: 'Review the docs.', access: 'read' });
  assert.ok(!('duty' in value) && !('outputs' in value) && !('fresh' in value));
  const copied = editor(t, { id: 'x-reviewer-1', initial: { from: 'reviewer', name: 'Reviewer copy', definition: REVIEWER, enabled: true } }).render();
  assert.equal(find(copied, node => node.type?.name === 'Select' && node.props.className === 'seats-role-copy').props.value, 'reviewer',
    'a copy started from another role names its source');
});

test('run settings offer 关 / 快速 / 极速 for an ultrafast model and keep the fast check box for any other', t => {
  const codex = (model, extra) => ({ model, label: model, family: 'codex', efforts: ['high'], fast: true, rank: 3, available: true, ...extra });
  const rows = [...catalog, codex('gpt-6.2-sol', { ultrafast: true }), codex('gpt-6.1-sol')];
  const handle = editor(t, { catalog: rows, initial: { name: '', definition: { description: '', access: 'read' }, enabled: true, model: 'gpt-6.2-sol', effort: 'high', fast: true } });
  fillValid(handle);
  const fastSelect = () => find(handle.render(), node => node.type?.name === 'Select' && node.props.label === en['快速']);
  assert.deepEqual(fastSelect().props.options.map(option => [option.value, option.label]), [['false', 'Off'], ['true', 'Fast'], ['ultrafast', 'Ultrafast']]);
  assert.equal(fastSelect().props.value, 'true');
  fastSelect().props.onChange('ultrafast');
  assert.equal(fastSelect().props.value, 'ultrafast');
  const modelSelect = () => find(handle.render(), node => node.type?.name === 'Select' && node.props.label === en['模型']);
  modelSelect().props.onChange('gpt-6.1-sol');
  assert.equal(fastSelect(), undefined, 'a fast-only model shows the check box');
  assert.equal(view(handle).attr('type', 'checkbox').props.checked, true, 'ultrafast drops to fast on a model without it');
  modelSelect().props.onChange('gpt-6.2-sol');
  fastSelect().props.onChange('ultrafast');
  save(handle).props.onClick();
  assert.equal(handle.saves.at(-1)[1].fast, 'ultrafast');
});

const run = (model, effort, fast) => ({ name: 'Planner', definition: { description: 'Plan', access: 'read' }, enabled: true, model, effort, fast });
const select = (handle, label) => find(handle.render(), node => node.type?.name === 'Select' && node.props.label === en[label]);
const gpt = { model: 'gpt-6.2-sol', label: 'GPT-6.2-Sol', family: 'codex', efforts: ['low', 'high', 'xhigh'], fast: true, rank: 3, available: true };

test('the editor shows a model saved without a depth, and a chosen depth the model’s list lacks', t => {
  assert.equal(select(editor(t, { initial: run('opus') }), '强度').props.value, 'high');
  const handle = editor(t, { initial: run('gemini-4-neon', 'xhigh'), catalog: [...catalog, { ...gpt, model: 'gemini-4-neon', family: 'agy', efforts: ['low', 'high'] }] });
  assert.equal(select(handle, '模型').props.value, 'gemini-4-neon');
  assert.deepEqual([select(handle, '强度').props.value, select(handle, '强度').props.options.map(option => option.value)], ['xhigh', ['low', 'high', 'xhigh']]);
  assert.ok(view(handle).attr('data-role-effort-note'));
});

test('the editor follows the dialog’s model rules: one row per release, a new GPT choice starts fast, going back restores a choice', t => {
  const rows = [...catalog, { ...catalog[0], model: 'claude-opus-5-5', label: 'Opus 5.5' }, gpt];
  const handle = editor(t, { catalog: rows, initial: run('opus', 'max', false) });
  const values = select(handle, '模型').props.options.map(option => option.value);
  assert.ok(values.includes('claude-opus-5-5') && !values.includes('opus'));
  assert.equal(select(handle, '模型').props.value, 'claude-opus-5-5');
  select(handle, '模型').props.onChange('gpt-6.2-sol');
  assert.equal(view(handle).attr('type', 'checkbox').props.checked, true);
  select(handle, '模型').props.onChange('claude-opus-5-5');
  assert.equal(select(handle, '强度').props.value, 'max');
  save(handle).props.onClick();
  assert.equal(handle.saves[0][1].ultracode, undefined);
});

test('a copy of a role that runs its own model keeps that model and depth', () => {
  const { copyRole } = compile('RoleEditor.tsx', React);
  const from = { ...roles().find(role => role.id === 'designer'), id: 'x-one', source: 'custom', from: 'designer', name: 'One', definition: REVIEWER };
  const models = { ...team.defaults, 'x-one': { model: 'gemini-4-neon', effort: 'xhigh' } };
  assert.partialDeepStrictEqual(copyRole('x-two', { from, roles: roles(), models }), { from: 'designer', model: 'gemini-4-neon', effort: 'xhigh' });
  assert.equal(copyRole('x-two', { from, roles: roles(), models: { ...models, 'x-one': models.designer } }).model, undefined, 'an inherited model stays inherited');
});

test('a wrong or taken ID opens 高级 and is named there', t => {
  const handle = editor(t, { taken: ['x-role-2'] });
  fillValid(handle);
  view(handle).attr('data-role-advanced').props.onClick();
  type(view(handle).attr('data-role-id'), 'x-role-2');
  view(handle).attr('data-role-advanced').props.onClick();
  save(handle).props.onClick();
  const { attr } = view(handle);
  assert.equal(handle.saves.length, 0);
  assert.equal(attr('data-role-advanced').props['aria-expanded'], true);
  assert.equal(textOf(attr('data-role-error', 'id')), en['这个 ID 已被别的角色使用，换一个。']);
});

test('closing after a typed change asks before discarding; Escape keeps the draft; an untouched saved role closes at once', t => {
  let closed = 0;
  const keyEvent = key => ({ key, stopPropagation() {}, preventDefault() {} });
  const handle = editor(t, { close: () => { closed++; } });
  const scrim = tree => tree.props.onMouseDown({ target: 1, currentTarget: 1, preventDefault() {} });
  type(view(handle).attr('data-role-text', 'description'), 'Edits docs.');
  scrim(handle.render());
  assert.equal(closed, 0);
  assert.equal(view(handle).attr('role', 'alertdialog').props['aria-label'], en['放弃未保存的修改？']);
  view(handle).attr('aria-labelledby', 'role-editor-title').props.onKeyDown(keyEvent('Escape'));
  assert.equal(view(handle).attr('role', 'alertdialog'), undefined);
  assert.equal(view(handle).attr('data-role-text', 'description').props.value, 'Edits docs.');
  const old = editor(t, { id: 'x-old', idLocked: true, close: () => { closed++; }, initial: { from: 'developer', name: 'Old' },
    existing: { ...shipped({ id: 'x-old', name: 'Old', duty: 'Build pages', detail: '', outputs: '' }, 'custom'), from: 'developer' } });
  scrim(old.render());
  assert.equal(closed, 1, 'filling a role’s inherited definition for display is not an edit');
});

test('every editor phrase, tier and shared rule has an English entry, and no entry is only placeholders', () => {
  const sources = ['RoleEditor.tsx', 'role-definition.ts'].map(file => fs.readFileSync(path.join(__dirname, '../src/features/agents', file), 'utf8')).join('\n');
  const phrases = [...sources.matchAll(/\bt\('([^'\n]*[一-鿿][^'\n]*)'/g)].map(match => match[1]);
  const listed = [...definitionLib.SHARED_RULES, ...definitionLib.ACCESS_TIERS.flatMap(tier => [tier.label, tier.detail])];
  assert.ok(phrases.length > 30);
  assert.deepEqual([...phrases, ...listed].filter(phrase => !Object.hasOwn(en, phrase)), []);
  assert.deepEqual(Object.keys(en).filter(key => /\{\w+\}/.test(key) && !key.replace(/\{\w+\}/g, '').trim()), []);
});

test('派遣同角色 and copying name the role with only allowed characters, at most 12, past a number that outgrows the name', () => {
  const { spawnRole, copyRole } = compile('RoleEditor.tsx', {});
  const custom = name => ({ ...shipped({ id: 'x-n', name, duty: '', detail: '', outputs: '' }), source: 'custom', from: 'developer', kind: 'member', locked: [] });
  const qa = roles().find(role => role.id === 'qa'), digits = custom('999999999999');
  const name = (from, team) => spawnRole('x-new', from, team).name;
  const names = [name(qa, roles()), name(qa, [...roles(), custom('QA Tester 2')]), name(digits, [...roles(), digits]),
    name(custom('199999999999'), roles()), copyRole('x-new', { from: qa, roles: roles() }).name];
  assert.deepEqual(names, ['QA Tester 2', 'QA Tester 3', '9999999999 2', '200000000000', 'QA Test copy']);
  assert.deepEqual(names.filter(text => normalizeRoleText('name', text) !== text || [...text].length > 12), []);
});

test('description checks follow the contract: non-empty, up to 256 KiB role card, no control characters, trimmed with line breaks kept', () => {
  assert.deepEqual(definitionLib.descriptionIssue('  \n '), { code: 'empty' });
  assert.equal(definitionLib.descriptionIssue('A'.repeat(20000)), undefined);
  assert.equal(definitionLib.descriptionIssue('文'.repeat(20000)), undefined);
  const big = definitionLib.descriptionIssue('A'.repeat(262145), 'Planner', 'scoped');
  assert.equal(big?.code, 'too-large');
  assert.ok(big.bytes > definitionLib.ROLE_CARD_MAX_BYTES && big.limit === definitionLib.ROLE_CARD_MAX_BYTES);
  assert.deepEqual(definitionLib.descriptionIssue('ok\u0007'), { code: 'control' });
  assert.equal(definitionLib.descriptionIssue('line one\nline two'), undefined);
  assert.deepEqual(definitionLib.normalizeDefinition({ description: ' a\r\nb ', access: 'all' }), { description: 'a\nb', access: 'all' });
  assert.deepEqual(definitionLib.ACCESS_TIERS.map(tier => tier.id), ['read', 'scoped', 'all']);
});

test('the review of a changed file names no role that differs in the old fresh setting alone', () => {
  const { RoutingReview } = compile('RoutingReview.tsx', {}), state = { enabled: true, fresh: false, fast: false, model: 'opus', effort: 'high' };
  const html = (...changed) => renderToStaticMarkup(React.createElement(RoutingReview, { busy: false, act() {}, rawOpen: false, toggleRaw() {},
    source: { layer: 'file', state: 'pending', remote: false, path: '.agentrix/routing.json', digest: 'one', actions: [], review: { digest: 'one', reason: 'changed', config: { roles: {} },
      changes: [], flags: [], ignored: [], roleChanges: changed.map(([role, after]) => ({ role, source: 'builtin', status: 'changed', before: state, after: { ...state, ...after } })) } } }));
  const both = html(['qa', { fresh: true }], ['designer', { fresh: true, effort: 'max' }]);
  assert.deepEqual(both.match(/data-review-role="[^"]+"/g), ['data-review-role="designer"']);
  assert.doesNotMatch(both, /instance/i);
  assert.doesNotMatch(html(['qa', { fresh: true }]), /<table/, 'no empty table is left');
});

test('draft roles keep a role made without copying, take its kind from its access and keep it in the saved file', () => {
  const definition = { description: 'Writes the plan.', access: 'scoped' };
  const info = { roles: team.roles.map(role => shipped(role)), defaults: team.defaults, template: { roles: {} } };
  const config = { roles: { 'x-role-1': { name: 'Planner', definition }, 'x-old': { from: 'reviewer', name: 'Old', duty: 'Review' } } };
  const draft = seatsLib.draftRoles(info, config);
  const fresh = draft.find(role => role.id === 'x-role-1'), old = draft.find(role => role.id === 'x-old');
  assert.equal(fresh.kind, 'author');
  assert.equal(fresh.duty, definition.description);
  assert.equal(fresh.source, 'custom');
  assert.equal(old.kind, 'reviewer', 'an old role without a definition keeps its parent’s kind');
  assert.deepEqual(seatsLib.resolveDraftSeats(info.defaults, draft, config)['x-role-1'], team.defaults.developer);
  assert.ok(seatsLib.cleanDraft(info, config).roles['x-role-1']);
});

test('the dialog’s 新建角色 opens a blank editor and a defined role’s card shows its access tier in place of its output', t => {
  const config = { roles: { 'x-role-1': { name: 'Planner', definition: { ...REVIEWER, access: 'scoped' } } } };
  const info = { seats: team.seats, roles: team.roles.map(role => shipped(role)), lead: 'orchestrator', authors: ['developer'], leadAgent: 'claude',
    leads: { claude: team.defaults.orchestrator }, fresh: [], defaults: team.defaults, template: config, config, effective: team.defaults, current: null,
    currentRoles: null, routing: { layer: 'file', state: 'trusted', remote: false, path: '.agentrix/routing.json', digest: 'at-open', actions: [] },
    catalog, installed: { claude: true, codex: true } };
  globalThis.window = { agentrix: { onRouting: () => () => {}, routingSeats: async () => info, saveRouting: async () => ({ ok: true }) },
    innerWidth: 1280, innerHeight: 900, addEventListener() {}, removeEventListener() {} };
  globalThis.document = { activeElement: null, elementFromPoint: () => null, addEventListener() {}, removeEventListener() {} };
  const dialog = mount(t, 'SeatsDialog.tsx', 'SeatsDialog', { info, projectId: 'p1', terminalId: 't1', onClose() {}, onError() {} });
  const card = byAttr(dialog.render(), 'data-seat', 'x-role-1');
  assert.match(textOf(card), new RegExp(en['可改指定范围']));
  assert.match(textOf(card), /Review the change/);
  byAttr(dialog.render(), 'data-routing-tab', 'library').props.onClick();
  byAttr(dialog.render(), 'data-new-role').props.onClick();
  const opened = find(dialog.render(), node => node.type?.name === 'RoleEditor');
  assert.equal(opened.props.initial.from, undefined);
  assert.deepEqual(opened.props.initial.definition, { description: '', access: 'read' });
  assert.equal(opened.props.id, 'x-role-2');
});

test('the editor’s tiers, rules line and save note use theme tokens and stay inside the scrolling body', () => {
  const css = readCss('src/features/agents/seats-dialog.css');
  assertRule(css, '.seats-role-editor-body', { overflow: 'auto', 'min-height': '0' });
  assertRule(css, '.seats-role-hint', { color: 'var(--text-2)', 'font-size': '12px' });
  assertRule(css, '.seats-role-access-option:has(input:checked)', { background: 'var(--bg-selected)' });
  assertRule(css, '.seats-role-access-option:has(input:checked) .seats-role-access-dot', { border: '5px solid var(--text-1)' });
  assertRule(css, '.seats-role-access-option:has(input:focus-visible)', { outline: '2px solid var(--focus-ring)' });
  assertRule(css, '.seats-role-rules-toggle', { 'min-height': '32px', color: 'var(--text-2)' });
  assertRule(css, '.seats-role-save-note', { color: 'var(--text-3)', 'text-overflow': 'ellipsis' });
});
