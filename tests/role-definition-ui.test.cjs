const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const ts = require('typescript');
const React = require('react');
const seatsLib = require('../src/features/agents/routing-seats.ts');
const definitionLib = require('../src/features/agents/role-definition.ts');
const { readCss, assertRule } = require('./helpers/css-rules.cjs');
const { roleKind, roleLocks } = require('../electron/features/routing/role-rules.mjs');
const en = require('../electron/locales/en.json');
const team = require('./fixtures/team-seats.json');

// The five-module role editor (.test-output/plans/role-definition-contract.md), rendered without a DOM as in seats-ui.test.cjs.
const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
const catalog = [['opus', 'Opus'], ['sonnet', 'Sonnet']].map(([model, label]) => ({ model, label, family: 'claude', efforts: EFFORTS, fast: false, rank: 2, available: true }));
const shipped = (role, source = 'builtin') => {
  const kind = roleKind(role.id, ['developer']);
  const fresh = role.id === 'reviewer';
  return { ...role, source, kind, enabled: true, fresh, defaultEnabled: true, defaultFresh: fresh, locked: roleLocks(kind, source) };
};
const REVIEWER = {
  objective: 'Review the change and give a verdict', upstream: ['developer'], downstream: ['orchestrator'], doNot: ['Do not edit code'],
  inputs: ['The task card'], workflow: ['Read the diff', 'Write the verdict'], output: '{ "status": "pass" }',
  tools: { write: 'none', commands: true }, doneWhen: 'A verdict is handed back', escalateWhen: ['Information is missing'],
};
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
    if (['./RoleEditor', './RoutingReview', './RoleTemplateBar'].includes(name)) return compile(name.slice(2) + '.tsx', hooks, stubs);
    if (name === './role-template') return require('../src/features/agents/role-template.ts');
    if (name === '../../shared/routing-command.ts') return { OPEN_SEATS: 'agentrix:open-seats', routingModelName: require('../src/shared/routing-command.ts').routingModelName,
      modelLabel: require('../src/shared/model-name.ts').modelLabel, aliasTarget: require('../src/shared/model-name.ts').aliasTarget,
      routingRoleName: text => en['席位 · ' + text] ?? en[text] ?? text, openSeats: () => {} };
    if (name === '../../shared/model-name') return require('../src/shared/model-name.ts');
    if (name === '../../shared/lead-routing-notices.ts') return require('../src/shared/lead-routing-notices.ts');
    if (name === '../cli-screens/index.ts') return require('../src/features/cli-screens/index.ts');
    if (name === '../terminal/terminal-screen.ts') return { useScreen: () => null };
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
      if (last && deps.every((value, at) => Object.is(value, last.deps[at]))) return;
      effects.push(() => { last?.cleanup?.(); slots[index] = { deps, cleanup: callback() }; });
    },
  };
  hooks.useLayoutEffect = hooks.useEffect;
  globalThis.document ??= { activeElement: null, elementFromPoint: () => null, addEventListener() {}, removeEventListener() {} };
  const component = compile(file, hooks)[name];
  t.after(() => { for (const slot of slots) slot?.cleanup?.(); globalThis.window = previous.window; globalThis.document = previous.document; });
  return { props, render() { cursor = 0; const tree = component(this.props); while (effects.length) effects.shift()(); return tree; } };
}

const inline = new Set(['RoleTemplateBar', 'RoleTemplateReport', 'Field', 'Section', 'TextField', 'ListField', 'PeerTags', 'ToolSwitch', 'CommandLimits',
  'DefinitionSections', 'RoleModel', 'RunSettings', 'Advanced',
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

function editor(t, props = {}) {
  const saves = [];
  const handle = mount(t, 'RoleEditor.tsx', 'RoleEditor', {
    id: 'x-role-1', initial: { name: '', enabled: true }, roles: roles(), catalog, models: team.defaults, taken: [],
    save: (...args) => saves.push(args), close: () => {}, copy: () => {}, ...props,
  });
  return Object.assign(handle, { saves });
}

function fillValid(handle) {
  const tree = handle.render();
  type(byAttr(tree, 'data-role-text', 'name'), 'Planner');
  type(byAttr(handle.render(), 'data-role-text', 'objective'), ' Write the plan ');
  type(byAttr(handle.render(), 'data-role-list', 'doNot'), 'Do not write code\n\n  Do not run commands ');
  type(byAttr(handle.render(), 'data-role-list', 'workflow'), 'Read the brief\nWrite the plan\n');
  type(byAttr(handle.render(), 'data-role-text', 'output'), '## Plan\n## Risks');
  type(byAttr(handle.render(), 'data-role-text', 'doneWhen'), 'The plan is handed\nback');
  type(byAttr(handle.render(), 'data-role-list', 'escalateWhen'), 'Information is missing');
}

test('a new role shows the owner’s template sections in order, a how-to line on every field, then model and switches, the hidden ID and the preview', t => {
  const tree = editor(t).render();
  const sections = findAll(tree, node => node.props['data-role-section']).map(node => node.props['data-role-section']);
  assert.deepEqual(sections, ['mission', 'boundaries', 'workflow', 'output', 'tools', 'exit', 'run'], 'the owner’s template order, then the run settings');
  for (const field of findAll(tree, node => node.props['data-role-field'])) {
    assert.ok(find(field.props.children, node => node.props.className === 'seats-role-hint'), `${field.props['data-role-field']} has a how-to line`);
  }
  const fields = findAll(tree, node => node.props['data-role-field']).map(node => node.props.id ?? node.props['data-role-field']);
  assert.deepEqual(fields, ['copy', 'name', 'objective', 'upstream', 'inputs', 'downstream', 'doNot', 'workflow', 'output', 'write', 'commands', 'doneWhen', 'escalateWhen']);
  assert.doesNotMatch(textOf(tree), /Based on|基于/);
  assert.equal(byAttr(tree, 'data-role-id'), undefined, 'the role ID stays inside 高级 until it is opened');
  assert.ok(byAttr(tree, 'data-role-enabled') && byAttr(tree, 'data-role-fresh'));
  assert.ok(byAttr(tree, 'data-role-preview'));
});

test('copying from an existing role is optional, fills that role’s content once and leaves no tie but the inherited model', t => {
  const handle = editor(t);
  const copySelect = () => find(handle.render(), node => node.type?.name === 'Select' && node.props.className === 'seats-role-copy');
  assert.equal(copySelect().props.value, '');
  assert.equal(copySelect().props.options[0].value, '');
  assert.ok(!copySelect().props.options.some(option => option.value === 'orchestrator'), 'the locked orchestrator is not offered');
  copySelect().props.onChange('reviewer');
  let tree = handle.render();
  assert.equal(byAttr(tree, 'data-role-text', 'objective').props.value, REVIEWER.objective);
  assert.match(byAttr(tree, 'data-role-text', 'name').props.value, /^Reviewe? copy$/, 'the copy name fits the 12-character limit');
  assert.equal(byAttr(tree, 'data-role-fresh').props.checked, true);
  type(byAttr(tree, 'data-role-text', 'objective'), 'Review the docs and give a verdict');
  assert.equal(roles().find(role => role.id === 'reviewer').definition.objective, REVIEWER.objective, 'the source role is not changed');
  byAttr(handle.render(), 'data-save-role').props.onClick();
  const [id, value] = handle.saves[0];
  assert.equal(id, 'x-reviewer-1');
  assert.equal(value.from, 'reviewer');
  assert.equal(value.definition.objective, 'Review the docs and give a verdict');
  assert.ok(!('duty' in value) && !('outputs' in value));
  copySelect().props.onChange('');
  tree = handle.render();
  assert.equal(byAttr(tree, 'data-role-text', 'objective').props.value, 'Review the docs and give a verdict', 'choosing none keeps the text');
});

test('saving checks each field and says what is wrong beside it in plain words; a fixed form saves trimmed lists', t => {
  const handle = editor(t);
  assert.equal(byAttr(handle.render(), 'data-role-error'), undefined, 'no problems are shown before a save');
  byAttr(handle.render(), 'data-save-role').props.onClick();
  let tree = handle.render();
  assert.equal(handle.saves.length, 0);
  const errors = Object.fromEntries(findAll(tree, node => node.props['data-role-error']).map(node => [node.props['data-role-error'], textOf(node)]));
  assert.deepEqual(Object.keys(errors).sort(), ['doNot', 'doneWhen', 'escalateWhen', 'name', 'objective', 'output', 'workflow']);
  assert.equal(errors.objective, en['请用一句话写清它唯一要交出的东西。']);
  assert.equal(errors.doNot, en['至少写 {min} 条。'].replace('{min}', 1));
  assert.equal(byAttr(tree, 'data-role-text', 'objective').props['aria-invalid'], true);
  fillValid(handle);
  type(byAttr(handle.render(), 'data-role-list', 'doNot'), 'A'.repeat(81));
  assert.match(textOf(byAttr(handle.render(), 'data-role-error', 'doNot')), /81/);
  type(byAttr(handle.render(), 'data-role-list', 'doNot'), 'Do not write code\n\n  Do not run commands ');
  byAttr(handle.render(), 'data-save-role').props.onClick();
  const [, value] = handle.saves[0];
  assert.equal(value.from, undefined);
  assert.deepEqual(value.definition, {
    objective: 'Write the plan', upstream: [], downstream: [], doNot: ['Do not write code', 'Do not run commands'], inputs: [],
    workflow: ['Read the brief', 'Write the plan'], output: '## Plan\n## Risks', tools: { write: 'none', commands: false },
    doneWhen: 'The plan is handed back', escalateWhen: ['Information is missing'],
  });
});

test('a role pasted from the template fills the form, keeps only members of this team as peers, and a built-in role offers no paste', t => {
  const handle = editor(t);
  const markdown = [
    '# Role: Planner', '## 1. Mission & Position', '- Objective: Write the plan', '- Upstream: owner, nobody-here', '- Downstream: developer',
    '## 2. Strict Boundaries', '- DO NOT write code', '## 3. Workflow', '1. Read the brief', '2. Write the plan',
    '## 4. Output Contract', '## Plan', '## Completion', 'Done when: The plan is handed back', 'Escalate when:', '- Information is missing',
  ].join('\n');
  byAttr(handle.render(), 'data-role-template', 'paste').props.onClick();
  const box = find(handle.render(), node => node.type === 'textarea' && node.props['aria-label'] === (en['AI 写好的角色'] ?? 'AI 写好的角色'));
  type(box, markdown);
  byAttr(handle.render(), 'data-role-template', 'fill').props.onClick();
  const tree = handle.render();
  assert.equal(byAttr(tree, 'data-role-text', 'name').props.value, 'Planner');
  assert.equal(byAttr(tree, 'data-role-text', 'objective').props.value, 'Write the plan');
  assert.deepEqual(findAll(byAttr(tree, 'data-role-peers', 'upstream'), node => node.props.checked).map(node => node.props['data-peer']), ['owner'],
    'a peer the team does not have is left out');
  assert.match(byAttr(tree, 'data-role-preview').props.children[1].props.children, /Write the plan/);
  const builtin = editor(t, { existing: roles().find(role => role.id === 'reviewer'), initial: { enabled: true } }).render();
  assert.equal(byAttr(builtin, 'data-role-template', 'paste'), undefined, 'a built-in role is read-only: copy it first');
});

test('a wrong or taken ID opens 高级 and is named there', t => {
  const handle = editor(t, { taken: ['x-role-2'] });
  fillValid(handle);
  byAttr(handle.render(), 'data-role-advanced').props.onClick();
  type(byAttr(handle.render(), 'data-role-id'), 'x-role-2');
  byAttr(handle.render(), 'data-role-advanced').props.onClick();
  byAttr(handle.render(), 'data-save-role').props.onClick();
  const tree = handle.render();
  assert.equal(handle.saves.length, 0);
  assert.equal(byAttr(tree, 'data-role-advanced').props['aria-expanded'], true);
  assert.equal(textOf(byAttr(tree, 'data-role-error', 'id')), en['这个 ID 已被别的角色使用，换一个。']);
});

test('the two permission switches set the tools and each says what follows from its state', t => {
  const handle = editor(t);
  const hint = id => textOf(find(handle.render(), node => node.props.id === 'role-hint-' + id));
  assert.match(hint('write'), /^Off: /);
  assert.match(hint('commands'), /^Off: /);
  type(byAttr(handle.render(), 'data-role-tool', 'write'), true);
  type(byAttr(handle.render(), 'data-role-tool', 'commands'), true);
  assert.match(hint('write'), /^On: .*outside/);
  assert.match(hint('commands'), /^On: /);
  fillValid(handle);
  byAttr(handle.render(), 'data-save-role').props.onClick();
  assert.deepEqual(handle.saves[0][1].definition.tools, { write: 'scoped', commands: true });
});

test('the command switch says what turning it off really does on each CLI and marks the CLI this seat runs', t => {
  const limits = handle => findAll(byAttr(handle.render(), 'data-role-cli-limits'), node => node.props['data-cli']);
  const current = handle => limits(handle).filter(node => node.props.className === 'is-current').map(node => node.props['data-cli']);
  const handle = editor(t);
  assert.equal(textOf(find(handle.render(), node => node.props.id === 'role-hint-commands')),
    en['关：它不能运行测试、构建和 git diff 这类命令，只能读文件和搜索。']);
  assert.deepEqual(limits(handle).map(node => node.props['data-cli']), ['claude', 'codex', 'agy']);
  assert.deepEqual(current(handle), ['codex'], 'a new role inherits the developer seat, which runs on Codex');
  assert.match(textOf(byAttr(handle.render(), 'id', 'role-notes-commands')), /review/);
  assert.match(textOf(limits(handle)[1]), /not a hard block/);
  assert.equal(byAttr(handle.render(), 'data-role-tool', 'commands').props['aria-describedby'], 'role-hint-commands role-notes-commands');
  find(handle.render(), node => node.type?.name === 'Select' && node.props.label === (en['模型'] ?? '模型')).props.onChange('opus');
  assert.deepEqual(current(handle), ['claude'], 'the role’s own model choice decides which line is marked');
  const reviewer = roles().find(role => role.id === 'reviewer');
  const builtin = editor(t, { id: 'reviewer', existing: reviewer, initial: { name: 'Reviewer', definition: REVIEWER } });
  assert.deepEqual(current(builtin), ['claude'], 'a saved role marks the seat it runs now (the reviewer runs Opus)');
});

test('upstream and downstream are multi-select member tags with the owner first, up to six each', t => {
  const handle = editor(t);
  const tags = field => findAll(byAttr(handle.render(), 'data-role-peers', field), node => node.props['data-peer']);
  const toggle = (field, id) => tags(field).find(tag => tag.props['data-peer'] === id).props.onChange();
  assert.equal(tags('upstream')[0].props['data-peer'], 'owner');
  assert.ok(tags('upstream').every(tag => tag.type === 'input' && tag.props.type === 'checkbox'));
  const members = tags('upstream').map(tag => tag.props['data-peer']);
  assert.ok(members.includes('developer') && members.includes('orchestrator'));
  for (const id of members.slice(0, 6)) toggle('upstream', id);
  assert.equal(tags('upstream')[0].props.checked, true);
  assert.equal(tags('upstream').filter(tag => !tag.props.checked).every(tag => tag.props.disabled), true, 'a seventh cannot be picked');
  toggle('upstream', 'owner');
  assert.equal(tags('upstream')[0].props.checked, false);
  assert.equal(tags('downstream')[0].props.checked, false, 'the lists are separate');
});

test('a built-in role opens read-only with its copy button; a custom role is all editable; an old custom role shows its duty and output', t => {
  const reviewer = roles().find(role => role.id === 'reviewer');
  const builtin = editor(t, { id: 'reviewer', existing: reviewer, initial: { name: 'Reviewer', definition: REVIEWER } }).render();
  assert.equal(byAttr(builtin, 'data-role-text', 'objective').props.readOnly, true);
  assert.equal(byAttr(builtin, 'data-role-tool', 'write').props.disabled, true);
  assert.ok(byAttr(builtin, 'data-role-locked'));
  assert.equal(byAttr(builtin, 'data-save-role'), undefined);
  assert.ok(find(builtin, node => node.type === 'button' && textOf(node) === en['复制后自定义']));
  const lead = roles().find(role => role.id === 'orchestrator');
  const leadTree = editor(t, { id: 'orchestrator', existing: lead, initial: { name: lead.name } }).render();
  assert.equal(find(leadTree, node => node.type === 'button' && textOf(node) === en['复制后自定义']), undefined);
  const old = { ...shipped({ id: 'x-old', name: 'Old', duty: 'Build pages', detail: '', outputs: 'Pages' }, 'custom'), from: 'developer' };
  const custom = editor(t, { id: 'x-old', existing: old, idLocked: true, initial: { from: 'developer', name: 'Old', duty: 'Build pages', outputs: 'Pages' } });
  const tree = custom.render();
  assert.equal(byAttr(tree, 'data-role-text', 'objective').props.value, 'Build pages');
  assert.match(byAttr(tree, 'data-role-text', 'output').props.value, /\nPages$/, 'its old output joins the parent’s output format');
  assert.equal(find(tree, node => node.type?.name === 'Select' && node.props.className === 'seats-role-copy'), undefined, 'a saved role has no copy choice');
  const copied = editor(t, { id: 'x-reviewer-1', initial: { from: 'reviewer', name: 'Reviewer copy', definition: REVIEWER, enabled: true } }).render();
  assert.equal(find(copied, node => node.type?.name === 'Select' && node.props.className === 'seats-role-copy').props.value, 'reviewer',
    'a copy opened from 复制后自定义 names its source');
  assert.equal(byAttr(tree, 'data-role-text', 'objective').props.readOnly, false);
  assert.equal(byAttr(tree, 'data-role-tool', 'commands').props.disabled, false);
});

test('closing after a typed change asks before discarding; Escape keeps the draft; an untouched old role closes at once', t => {
  let closed = 0;
  const keyEvent = key => ({ key, stopPropagation() {}, preventDefault() {} });
  const handle = editor(t, { close: () => { closed++; } });
  const scrim = tree => tree.props.onMouseDown({ target: 1, currentTarget: 1, preventDefault() {} });
  type(byAttr(handle.render(), 'data-role-list', 'doNot'), 'Do not edit code');
  scrim(handle.render());
  let tree = handle.render();
  assert.equal(closed, 0);
  assert.equal(byAttr(tree, 'role', 'alertdialog').props['aria-label'], en['放弃未保存的修改？']);
  byAttr(tree, 'aria-labelledby', 'role-editor-title').props.onKeyDown(keyEvent('Escape'));
  tree = handle.render();
  assert.equal(byAttr(tree, 'role', 'alertdialog'), undefined);
  assert.equal(byAttr(tree, 'data-role-list', 'doNot').props.value, 'Do not edit code');
  const old = editor(t, { id: 'x-old', idLocked: true, close: () => { closed++; }, initial: { from: 'developer', name: 'Old', duty: 'Build pages' },
    existing: { ...shipped({ id: 'x-old', name: 'Old', duty: 'Build pages', detail: '', outputs: '' }, 'custom'), from: 'developer' } });
  scrim(old.render());
  assert.equal(closed, 1, 'filling an old role’s definition for display is not an edit');
});

test('the preview is the self-description in the template order, with the fixed output sentence and member names', () => {
  const words = (text, values = {}) => text.replace(/\{(\w+)\}/g, (m, key) => values[key] ?? m);
  const brief = definitionLib.selfBrief('审查员', { ...REVIEWER, upstream: ['owner', 'developer'] }, id => ({ owner: '主人', developer: '开发' })[id] ?? id, words);
  const headings = brief.split('\n').filter(line => line.startsWith('#'));
  assert.deepEqual(headings, ['# 角色：审查员', '## 1. 核心使命与协作位置', '## 2. 职责红线（严禁越界）', '## 3. 标准执行步骤', '## 4. 输出契约', '## 工具权限', '## 完工与上报']);
  assert.match(brief, /- 上游输入：主人、开发\n- 下游交接：orchestrator/, 'an id the caller cannot name stays as it is');
  assert.match(brief, /- 只信任的输入：\n {2}- The task card/);
  assert.match(brief, /严格按以下格式输出，禁止输出任何开场白、客套话或总结性废话：\n\n\{ "status": "pass" \}/);
  assert.match(brief, /## 工具权限\n以只读方式运行，任何情况下都不修改文件。\n可以执行终端命令。/);
  assert.match(brief, /1\. Read the diff\n2\. Write the verdict/);
  assert.match(brief, /A verdict is handed back\n\n遇到以下情况必须停下来上报：\n- Information is missing$/);
  const empty = definitionLib.selfBrief('X', { ...REVIEWER, upstream: [], inputs: [] }, id => id, words);
  assert.match(empty, /- 上游输入：—/);
  assert.doesNotMatch(empty, /只信任/);
});

test('every new editor and preview phrase has an English entry, and no entry is only placeholders', () => {
  const sources = ['RoleEditor.tsx', 'role-definition.ts'].map(file => fs.readFileSync(path.join(__dirname, '../src/features/agents', file), 'utf8')).join('\n');
  const phrases = [...sources.matchAll(/(?:\bt\(|label="|hint=")'?([^'"\n]*[一-鿿][^'"\n]*)['"]/g)].map(match => match[1]);
  assert.ok(phrases.length > 60);
  assert.deepEqual(phrases.filter(phrase => !Object.hasOwn(en, phrase)), []);
  assert.deepEqual(Object.keys(en).filter(key => /\{\w+\}/.test(key) && !key.replace(/\{\w+\}/g, '').trim()), []);
});

test('definition checks follow the contract limits', () => {
  const blank = { objective: '', upstream: [], downstream: [], doNot: [], inputs: [], workflow: [], output: '', tools: { write: 'none', commands: false }, doneWhen: '', escalateWhen: [] };
  assert.deepEqual(definitionLib.definitionIssues(REVIEWER), {});
  const issues = definitionLib.definitionIssues({ ...blank, objective: 'A'.repeat(121), upstream: Array(7).fill('x'), inputs: ['', ''], doNot: Array(9).fill('x') });
  assert.deepEqual(issues.objective, { code: 'long', max: 120, count: 121 });
  assert.deepEqual(issues.upstream, { code: 'many', min: 0, max: 6, count: 7 });
  assert.deepEqual(issues.doNot, { code: 'many', min: 1, max: 8, count: 9 });
  assert.equal(issues.inputs, undefined, 'blank lines do not count');
  assert.deepEqual(definitionLib.definitionIssues({ ...REVIEWER, workflow: ['ok', 'B'.repeat(101)] }).workflow, { code: 'item-long', index: 2, max: 100, count: 101 });
});

test('draft roles keep a role made without copying, take its kind from the file permission and keep it in the saved file', () => {
  const definition = { ...REVIEWER, tools: { write: 'scoped', commands: true } };
  const info = { roles: team.roles.map(role => shipped(role)), defaults: team.defaults, template: { roles: {} } };
  const config = { roles: { 'x-role-1': { name: 'Planner', definition }, 'x-old': { from: 'reviewer', name: 'Old', duty: 'Review' } } };
  const draft = seatsLib.draftRoles(info, config);
  const fresh = draft.find(role => role.id === 'x-role-1'), old = draft.find(role => role.id === 'x-old');
  assert.equal(fresh.kind, 'author');
  assert.equal(fresh.duty, definition.objective);
  assert.equal(fresh.source, 'custom');
  assert.equal(old.kind, 'reviewer', 'an old role without a definition keeps its parent’s kind');
  assert.deepEqual(seatsLib.resolveDraftSeats(info.defaults, draft, config)['x-role-1'], team.defaults.developer);
  assert.ok(seatsLib.cleanDraft(info, config).roles['x-role-1']);
});

test('the dialog’s 新建角色 opens a blank editor and a defined role’s card shows its permissions in place of its output', t => {
  const definition = { ...REVIEWER, tools: { write: 'scoped', commands: false } };
  const config = { roles: { 'x-role-1': { name: 'Planner', definition } } };
  const info = { seats: team.seats, roles: team.roles.map(role => shipped(role)), lead: 'orchestrator', authors: ['developer'], leadAgent: 'claude',
    leads: { claude: team.defaults.orchestrator }, fresh: [], defaults: team.defaults, template: config, config, effective: team.defaults, current: null,
    currentRoles: null, routing: { layer: 'file', state: 'trusted', remote: false, path: '.agentrix/routing.json', digest: 'at-open', actions: [] },
    catalog, installed: { claude: true, codex: true } };
  globalThis.window = { agentrix: { onRouting: () => () => {}, routingSeats: async () => info, saveRouting: async () => ({ ok: true }) },
    innerWidth: 1280, innerHeight: 900, addEventListener() {}, removeEventListener() {} };
  globalThis.document = { activeElement: null, elementFromPoint: () => null, addEventListener() {}, removeEventListener() {} };
  const dialog = mount(t, 'SeatsDialog.tsx', 'SeatsDialog', { info, projectId: 'p1', terminalId: 't1', onClose() {}, onError() {} });
  const card = byAttr(dialog.render(), 'data-seat', 'x-role-1');
  assert.match(textOf(card), new RegExp(en['可改文件'] + ' · ' + en['不执行命令']));
  assert.match(textOf(card), /Review the change/);
  byAttr(dialog.render(), 'data-routing-tab', 'library').props.onClick();
  byAttr(dialog.render(), 'data-new-role').props.onClick();
  const opened = find(dialog.render(), node => node.type?.name === 'RoleEditor');
  assert.equal(opened.props.initial.from, undefined);
  assert.equal(opened.props.initial.definition.objective, '');
  assert.equal(opened.props.id, 'x-role-2');
});

test('the editor sections, hints, tags and preview use theme tokens and stay inside the scrolling body', () => {
  const css = readCss('src/features/agents/seats-dialog.css');
  assertRule(css, '.seats-role-editor-body', { overflow: 'auto', 'min-height': '0' });
  assertRule(css, '.seats-role-hint', { color: 'var(--text-2)', 'font-size': '12px' });
  assertRule(css, '.seats-role-chip', { height: '32px', 'border-radius': '999px' });
  assertRule(css, '.seats-role-chip:has(input:checked)', { background: 'var(--bg-selected)' });
  assertRule(css, '.seats-role-chip:has(input:focus-visible)', { outline: '2px solid var(--focus-ring)' });
  assertRule(css, '.seats-role-preview pre', { 'white-space': 'pre-wrap', 'overflow-wrap': 'anywhere' });
});
