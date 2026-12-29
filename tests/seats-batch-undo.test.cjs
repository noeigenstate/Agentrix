// Taking a batch back leaves a model chosen afterwards whole, and the batch form says when a save stops the lead's reply.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { hookHarness } = require('./helpers/hook-harness.cjs');
const team = require('./fixtures/team-seats.json');
const { roleKind, roleLocks } = require('../electron/features/routing/role-rules.mjs');
const seats = require('../src/features/agents/routing-seats.ts');
const { batchOf, busyRoles, undoBatch } = require('../src/features/agents/seats-batch.ts');
const { planModels } = require('../src/features/agents/seats-batch-models.ts');

const DEEP = ['low', 'medium', 'high', 'xhigh', 'max'];
const row = (model, family, more) => ({ model, label: model, family, efforts: DEEP, fast: false, rank: 3, available: true, ...more });
const catalog = [row('opus', 'claude', { fast: true }), row('gpt-6.2-sol', 'codex', { efforts: DEEP.slice(0, 4), fast: true }), row('gemini-4-neon', 'agy', { efforts: ['low', 'high'] })];
const FAST = { developer: { model: 'gpt-6.2-sol', effort: 'high', fast: true }, qa: { model: 'opus', effort: 'high', fast: true } };
const shipped = role => { const kind = roleKind(role.id, ['developer']); return { ...role, source: 'builtin', kind, enabled: true, defaultEnabled: true, locked: roleLocks(kind, 'builtin') }; };
function draft(config) {
  const info = { seats: team.seats, roles: team.roles.map(shipped), lead: 'orchestrator', authors: ['developer'], defaults: team.defaults,
    template: { roles: {} }, config, effective: team.defaults, catalog };
  const roles = seats.draftRoles(info, config), working = seats.resolveDraftSeats(info.defaults, roles, config, catalog);
  return { info, catalog, config, roles, working, team: roles.filter(role => role.kind !== 'lead').map(role => role.id) };
}
// Developer and QA set together, then one edit of Developer alone, then the batch taken back.
function undone(choices, edit) {
  const start = draft({ conductor: true, roles: FAST }), plan = planModels(start, start.roles.filter(role => FAST[role.id]), choices);
  assert.ok(plan.changed.some(({ role }) => role.id === 'developer'));
  const after = draft(plan.config), edited = edit(after.working);
  assert.equal(edited.ok, true);
  const config = seats.updateDraftSeats(after.config, after.working, edited.map, 'developer'), last = draft(undoBatch(config, batchOf('set', {}, start, plan.config)));
  return { set: config.roles.developer, roles: last.config.roles, refusal: seats.firstRefusal(last.working, catalog, FAST) };
}

test('a model chosen after the batch keeps its own depth and speed when the batch is taken back, and can be saved', () => {
  for (const choices of [{ fast: false }, { effort: 'xhigh', fast: false }, { model: 'opus', effort: 'max', fast: false }]) {
    const { set, roles, refusal } = undone(choices, map => seats.assignModel(map, 'developer', 'gemini-4-neon', catalog));
    assert.equal(set.model, 'gemini-4-neon');
    assert.deepEqual([roles.developer, roles.qa, refusal], [set, FAST.qa, null], JSON.stringify(choices));
  }
});

test('the model held before the batch, chosen again by hand, stays as it was chosen', () => {
  const { set, roles } = undone({ model: 'opus', effort: 'low', fast: false }, map => seats.assignModel(map, 'developer', 'gpt-6.2-sol', catalog));
  assert.deepEqual(roles.developer, set);
});

test('a depth set later on the batch’s model never lands on the model before, which may not have it', () => {
  const { set, roles, refusal } = undone({ model: 'opus' }, map => seats.setEffort(map, 'developer', 'max', catalog));
  assert.deepEqual([roles.developer, refusal], [set, null]);
});

test('on the same model a later depth stays and only the batch’s speed goes back', () => {
  const { roles } = undone({ fast: false }, map => seats.setEffort(map, 'developer', 'low', catalog));
  assert.deepEqual([roles.developer.model, roles.developer.effort, roles.developer.fast], ['gpt-6.2-sol', 'low', true]);
});

const pane = more => ({ id: 't1', cliActive: true, nativeMode: 'codex-app-server', needsInput: null, codexActivity: 'idle', mainTurn: { state: 'working' }, ...more });
test('the lead counts as working in a turn of its own, one that waits for the owner too, and only where it is asked about', () => {
  const working = { orchestrator: 'working' }, ids = ['orchestrator', 'qa'];
  assert.deepEqual([busyRoles([pane()], ids), busyRoles([pane({ mainTurn: null, needsInput: '' })], ids)], [working, working]);
  for (const more of [{ mainTurn: { state: 'complete' } }, { cliActive: false }, { nativeMode: null }]) assert.deepEqual(busyRoles([pane(more)], ids), {});
  assert.deepEqual(busyRoles([pane()], ['qa']), {});
});

const wordsOf = node => Array.isArray(node) ? node.map(wordsOf).join('') : ['string', 'number'].includes(typeof node) ? String(node) : wordsOf(node?.props?.children ?? []);
const findIn = (node, name) => Array.isArray(node) ? node.map(child => findIn(child, name)).find(Boolean) : node?.props && (node.props[name] !== undefined ? node : findIn(node.props.children, name));
function form(t, terminals, live = true) {
  const value = draft({ conductor: true, roles: FAST }), role = id => value.roles.find(item => item.id === id);
  const h = hookHarness('src/features/agents/SeatsBatchModels.tsx', { '@phosphor-icons/react': new Proxy({}, { get: () => () => null }), './routing-seats': seats,
    './i18n': { t: (text, values = {}) => text.replace(/\{(\w+)\}/g, (_, key) => values[key]) }, './RoleEditor': { roleName: item => item.name, roleColon: () => '：', FAST_REASONS: {} },
    './SeatsBatch': { listed: names => names.join('、'), useBusyRoles: (projectId, ids) => projectId ? busyRoles(terminals, ids) : {} } });
  t.after(h.dispose);
  const props = { roles: [role('qa')], lead: role('orchestrator'), team: value, label: model => model, projectId: live ? 'p1' : undefined, live, picked: { effort: 'low' } };
  const find = name => findIn(h.render('BatchModels', props).result, name);
  return { find, words: name => wordsOf(find(name)), tick: () => find('data-batch-lead').props.onChange({ target: { checked: true } }) };
}

test('with the working lead among the picked, the form says its reply stops at once and keeps the members’ assurance', t => {
  const calls = [{ items: [{ id: 'c', state: 'running', seat: 'qa', endedAt: null }] }], h = form(t, [pane({ agentUsage: { calls } })]);
  assert.equal(h.find('data-batch-lead-stop'), undefined, 'the lead is not picked');
  h.tick();
  assert.equal(h.words('data-batch-lead-stop'), '总指挥正在工作：保存对它的改动后，它现在的回复会立即停下。');
  assert.doesNotMatch(h.words('data-batch-lead-note'), /这一轮结束后/);
  assert.match(h.words('data-batch-effect'), /照常做完手上的任务，新设置从下一次派活起生效。现在正在工作：测试/);
});

test('an idle lead and the template carry no word of a stopped reply', t => {
  for (const h of [form(t, [pane({ mainTurn: { state: 'complete' } })]), form(t, [pane()], false)]) { h.tick(); assert.ok(!h.find('data-batch-lead-stop')); }
});
