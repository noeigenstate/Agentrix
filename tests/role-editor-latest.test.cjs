// The role editor offers the model list's own rows: a role can follow its family's newest release again, or keep one release.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const React = require('react');
const { rendererLoader } = require('./helpers/hook-harness.cjs');
const team = require('./fixtures/team-seats.json');
const { roleKind, roleLocks } = require('../electron/features/routing/role-rules.mjs');
const modelSeats = require('../electron/features/routing/model-seats.cjs');

const shipped = role => {
  const kind = roleKind(role.id, ['developer']);
  return { ...role, source: 'builtin', kind, enabled: true, fresh: false, locked: roleLocks(kind, 'builtin') };
};
const CLAUDE = { efforts: ['low', 'medium', 'high', 'max'], listed: true };
const catalog = modelSeats.catalog({ claude: true, codex: true }, [{ model: 'claude-opus-5-5', alias: 'opus', ...CLAUDE }, { model: 'claude-opus-5-1', ...CLAUDE },
  { model: 'claude-sonnet-5-5', alias: 'sonnet', ...CLAUDE }, { model: 'gpt-6.2-sol', efforts: ['low', 'high'], listed: true }]);

// Opens the editor on a role of the owner's; its state lives in one list of slots, as only the editor itself holds any.
function open(t, run, inherited = { model: 'opus', effort: 'high' }) {
  const slots = [], saves = [];
  let cursor;
  const hooks = { ...React, useEffect() { cursor++; }, useRef: initial => slots[cursor++] ??= { current: initial }, useState(initial) {
    const index = cursor++;
    if (!(index in slots)) slots[index] = typeof initial === 'function' ? initial() : initial;
    return [slots[index], next => { slots[index] = typeof next === 'function' ? next(slots[index]) : next; }];
  } };
  const load = rendererLoader({ react: hooks, '@phosphor-icons/react': new Proxy({}, { get: () => () => null }) }, /^\.{1,2}\/(?!.*\.(?:json|css|mjs|cjs)$)/);
  const before = globalThis.document;
  t.after(() => { globalThis.document = before; });
  globalThis.document = { documentElement: { dataset: {}, lang: '' } };
  load('src/shared/i18n.ts').applyLanguage('zh');
  const { RoleEditor } = load('src/features/agents/RoleEditor.tsx');
  const role = { id: 'x-writer-1', name: '写手', duty: '写', detail: '', outputs: '', source: 'custom', kind: 'member', locked: [], enabled: true };
  const props = { id: role.id, existing: role, roles: [...team.roles.map(shipped), role], taken: [role.id], catalog, models: { ...team.defaults, developer: inherited }, close() {},
    save: (_id, value) => saves.push(value), initial: { name: '写手', definition: { description: '写文档', access: 'read' }, ...run } };
  const parts = node => Array.isArray(node) ? node.flatMap(parts) : !node?.props ? []
    : [node, ...parts(['RunSettings', 'RoleModel', 'EditorFooter'].includes(node.type.name) ? node.type(node.props) : node.props.children)];
  const find = match => { cursor = 0; return parts(RoleEditor(props)).find(node => match(node.props)); };
  const menu = () => find(({ label, options }) => label === '模型' && options).props;
  return { menu, depth: value => find(({ label, options }) => label === '强度' && options).props.onChange(value),
    save: () => { find(node => node['data-save-role']).props.onClick(); return [saves.at(-1).model, saves.at(-1).effort]; } };
}

test('the inherited row stays first, then the model list’s rows: the newest release of a family above its fixed ones', t => {
  const { value, options } = open(t, { model: 'opus', effort: 'high' }).menu();
  assert.deepEqual(options.map(option => option.value),
    ['', 'opus', 'claude-opus-5-5', 'claude-opus-5-1', 'sonnet', 'claude-sonnet-5-5', 'haiku', 'gpt-6.2-sol']);
  assert.deepEqual(options.slice(0, 3).map(option => option.label), ['继承模型 · Opus 5.5', 'Opus 最新版（现为 Opus 5.5）', 'Opus 5.5']);
  assert.equal(value, 'opus', 'the row the role is on, not the release it runs today');
});

test('a role on a fixed release can follow the newest again, and the other way round, with the depth it has now', t => {
  for (const [from, to] of [['claude-opus-5-5', 'opus'], ['opus', 'claude-opus-5-5']]) {
    const h = open(t, { model: from, effort: 'high' });
    h.depth('low'); h.menu().onChange(to);
    assert.equal(h.menu().value, to);
    assert.deepEqual(h.save(), [to, 'low']);
  }
});

test('a role that inherits gets the very row picked, also the one its parent has or the release that runs', t => {
  for (const model of ['opus', 'claude-opus-5-5']) {
    const h = open(t, {});
    assert.equal(h.menu().value, '');
    h.menu().onChange(model);
    assert.deepEqual(h.save(), [model, 'high']);
  }
});

test('a model no list names keeps its own row, right after the inherited one', t => {
  const { value, options } = open(t, { model: 'claude-opus-4-1', effort: 'high' }).menu();
  assert.deepEqual([value, options[1].value, options[1].label], ['claude-opus-4-1', 'claude-opus-4-1', 'Opus 4.1']);
});
