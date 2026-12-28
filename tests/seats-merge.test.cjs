// The team changed by someone else while the dialog holds unsaved edits: what is taken over, what stays and what is asked.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mergeDraft, roleChanges } = require('../src/features/agents/routing-seats.ts');
const team = require('./fixtures/team-seats.json');
const { roleKind, roleLocks } = require('../electron/features/routing/role-rules.mjs');

const roles = team.roles.map(role => {
  const kind = roleKind(role.id, ['developer']);
  return { ...role, source: 'builtin', kind, enabled: true, fresh: false, defaultEnabled: true, defaultFresh: false, locked: roleLocks(kind, 'builtin') };
});
const info = { roles, defaults: team.defaults, template: { roles: {} }, config: { roles: {} }, catalog: [], routing: { state: 'trusted' } };
const seat = (model, effort = 'high') => ({ model, effort }), copy = name => ({ from: 'developer', name, definition: { description: 'Builds.', access: 'scoped' } });
const merge = (base, mine, theirs, keep) => mergeDraft(info, { base, mine, theirs }, keep);

test('another save’s roles are taken over, the draft’s own edits stay, and what both made alike is no question', () => {
  const base = { roles: { qa: seat('haiku') } };
  const mine = { roles: { qa: seat('haiku'), architect: seat('sonnet'), designer: seat('opus') } };
  const theirs = { roles: { qa: seat('opus'), designer: seat('opus'), 'x-a': copy('甲') }, conductor: true };
  const { config, clashes, taken } = merge(base, mine, theirs);
  assert.deepEqual(config, { roles: { qa: seat('opus'), designer: seat('opus'), 'x-a': copy('甲'), architect: seat('sonnet') }, conductor: true });
  assert.deepEqual([clashes, taken.sort()], [[], ['qa', 'x-a']]);
});

test('a role both changed is asked about, and either answer keeps every other edit; a removal counts as a change', () => {
  const base = { roles: { qa: seat('haiku'), 'x-a': copy('甲') } };
  const mine = { roles: { qa: seat('sonnet'), architect: seat('sonnet') } }, theirs = { roles: { qa: seat('opus'), 'x-a': copy('甲改名') } };
  assert.deepEqual(merge(base, mine, theirs).clashes.sort(), ['qa', 'x-a']);
  assert.deepEqual(merge(base, mine, theirs, 'mine').config.roles, { qa: seat('sonnet'), architect: seat('sonnet') });
  assert.deepEqual(merge(base, mine, theirs, 'theirs').config.roles, { ...theirs.roles, architect: seat('sonnet') });
});

test('two different roles made under one ID both stay: the draft’s takes the next free ID and name, and its place', () => {
  const base = { roles: {} }, order = ['x-developer-1', 'product', 'architect', 'designer', 'developer', 'reviewer', 'qa'];
  const mine = { roles: { 'x-developer-1': { ...copy('开发 2'), ...seat('opus') } }, order };
  const { config, clashes, renamed } = merge(base, mine, { roles: { 'x-developer-1': copy('开发 2') } });
  assert.deepEqual(clashes, []);
  assert.deepEqual(config.roles, { 'x-developer-1': copy('开发 2'), 'x-developer-2': { ...copy('开发 3'), ...seat('opus') } });
  assert.deepEqual([renamed, config.order[0]], [[['x-developer-1', 'x-developer-2']], 'x-developer-2']);
});

test('the mode and the order stay as the draft set them, else follow the other save', () => {
  const order = ['qa', 'product', 'architect', 'designer', 'developer', 'reviewer'], other = [...order].reverse();
  const set = merge({ roles: {} }, { roles: {}, order, conductor: true }, { roles: {}, order: other }).config;
  assert.deepEqual([set.order, set.conductor], [order, true]);
  const followed = merge({ roles: {}, conductor: true }, { roles: {}, conductor: true }, { roles: {}, order: other }).config;
  assert.deepEqual([followed.order, followed.conductor], [other, undefined]);
  const off = merge({ roles: {}, order }, { roles: { developer: { enabled: false } }, order }, { roles: {}, order: other }).config;
  assert.deepEqual(off.order, other, 'a role switched off is no order of the owner’s own');
});

test('what another save did to a role: gone, off or on, its access, then the rest', () => {
  const as = value => ({ roles: { 'x-a': { ...copy('甲'), ...value } } }), access = tier => ({ definition: { description: 'Builds.', access: tier } });
  const told = (base, theirs, id = 'x-a') => roleChanges(info, id, base, theirs);
  assert.deepEqual(told(as(), { roles: {} }), [{ code: 'removed' }]);
  assert.deepEqual(told(as(), as({ enabled: false, ...access('all'), ...seat('opus') })), [{ code: 'disabled' }, { code: 'access', access: 'all' }, { code: 'model' }]);
  assert.deepEqual(told(as({ enabled: false }), as({ name: '乙' })), [{ code: 'enabled' }, { code: 'name' }]);
  assert.deepEqual(told(as(), as({ definition: { description: 'Tests.', access: 'scoped' } })), [{ code: 'text' }]);
  assert.deepEqual(told({ roles: {} }, { roles: { qa: { enabled: false } } }, 'qa'), [{ code: 'disabled' }]);
});
