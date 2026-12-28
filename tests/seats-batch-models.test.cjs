// One model setting for several picked roles: told before it is applied, one change of the draft, one save, one step back.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const team = require('./fixtures/team-seats.json');
const { roleKind, roleLocks } = require('../electron/features/routing/role-rules.mjs');
const { assignModel, cleanDraft, draftRoles, resolveDraftSeats } = require('../src/features/agents/routing-seats.ts');
const { batchOf, copyId, renamedBatch, roomFor, undoBatch, undoLosses } = require('../src/features/agents/seats-batch.ts');
const { maxSeatSnapshotBytes, resolveTeam } = require('../electron/features/routing/team-roles.cjs');
const { SEAT_BYTES } = require('../electron/features/agents/call-seat.cjs');
const { acceptFit, choicesFor, closestEffort, commonOf, offeredChoices, planModels, withChoice } = require('../src/features/agents/seats-batch-models.ts');

const DEEP = ['low', 'medium', 'high', 'xhigh', 'max'];
const row = (model, family, more) => ({ model, label: model, family, efforts: DEEP, fast: false, rank: 3, available: true, ...more });
const catalog = [row('opus', 'claude', { fast: true }), row('sonnet', 'claude'), row('gpt-6.2-sol', 'codex', { efforts: DEEP.slice(0, 4), fast: true, ultrafast: true }),
  row('gemini-4-neon', 'agy', { efforts: ['low', 'high'] })];
const shipped = (role, source = 'builtin') => {
  const kind = roleKind(role.id, ['developer', 'docs']), on = source === 'builtin';
  return { ...role, source, kind, enabled: on, fresh: false, defaultEnabled: on, defaultFresh: false, locked: roleLocks(kind, source), ...(!on && { inherits: 'developer' }) };
};
const own = (name, more) => ({ from: 'developer', name, definition: { description: 'Builds.', access: 'scoped' }, ...more });
const infoOf = config => ({ seats: team.seats, roles: [...team.roles.map(role => shipped(role)), shipped({ id: 'docs', name: '文档', duty: '', detail: '', outputs: '' }, 'library')],
  lead: 'orchestrator', authors: ['developer'], leadAgent: 'claude', leads: {}, fresh: [], defaults: team.defaults, template: { roles: {} }, config,
  effective: team.defaults, current: null, currentRoles: null, catalog, installed: { claude: true, codex: true, agy: true }, issues: [],
  routing: { layer: 'file', state: 'trusted', remote: false, path: '.agentrix/routing.json', digest: 'one', actions: [] } });
function draft(roles = {}) {
  const config = { conductor: true, roles }, info = infoOf(config), all = draftRoles(info, config);
  const value = { info, catalog, config, roles: all, working: resolveDraftSeats(info.defaults, all, config, catalog) };
  value.team = all.filter(role => role.enabled && role.kind !== 'lead').map(role => role.id);
  return { value, pick: (...ids) => ids.map(id => all.find(role => role.id === id)), plan: (ids, choices) => planModels(value, ids.map(id => all.find(role => role.id === id)), choices) };
}
const ids = items => items.map(item => (item.role ?? item).id);
// architect opus·high, designer sonnet·high, developer gpt-6.2-sol·high·fast.
const MIXED = ['architect', 'designer', 'developer'];

test('only a depth: each role is judged by its own model, and one that cannot take it is named and left as it is', () => {
  const d = draft({ docs: { enabled: false } }), plan = d.plan(MIXED, { effort: 'max' });
  assert.deepEqual([ids(plan.changed), ids(plan.skipped)], [['architect', 'designer'], ['developer']]);
  assert.deepEqual(plan.skipped[0].refusal, { code: 'effort', model: 'gpt-6.2-sol', effort: 'max', fit: { effort: 'xhigh' } });
  assert.deepEqual(plan.changed.map(({ before, after }) => [before.seat.model === after.seat.model, before.seat.effort, after.seat.effort]), [[true, 'high', 'max'], [true, 'high', 'max']]);
  assert.equal(plan.config.roles.developer, undefined, 'a skipped role is not written');
  assert.deepEqual(ids(d.plan(MIXED, { effort: 'high' }).same), MIXED, 'what is so already is no change');
});

test('another model keeps each role’s own depth and speed, or leaves the role out; it never changes them unasked', () => {
  const d = draft({ designer: { model: 'sonnet', effort: 'max' } }), kept = d.plan(MIXED, { model: 'gpt-6.2-sol' });
  assert.deepEqual([ids(kept.changed), ids(kept.skipped), ids(kept.same)], [['architect'], ['designer'], ['developer']]);
  assert.deepEqual([kept.config.roles.architect.effort, kept.config.roles.architect.fast], ['high', false], 'a new Codex seat would start fast; off was to be kept');
  const set = d.plan(MIXED, { model: 'gpt-6.2-sol', effort: 'xhigh', fast: 'ultrafast' });
  assert.deepEqual(ids(set.changed), MIXED);
  for (const id of MIXED) assert.deepEqual(set.config.roles[id], { model: 'gpt-6.2-sol', effort: 'xhigh', fast: 'ultrafast', ultracode: false });
  assert.equal(d.plan(['developer'], { model: 'sonnet' }).skipped[0].refusal.code, 'fast');
  assert.deepEqual(d.plan(['developer'], { model: 'sonnet', fast: false }).config.roles.developer, { model: 'sonnet', effort: 'high', fast: false, ultracode: false });
});

test('a role whose model has no depths moves to another model and gets the depth its own menu would pick', () => {
  const flat = row('haiku', 'claude', { efforts: ['default'] }), mini = row('gpt-6.1-mini', 'codex', { efforts: ['low', 'medium'] });
  const d = draft({ designer: { model: 'haiku', effort: 'default' }, architect: { model: 'opus', effort: 'low' } });
  d.value.catalog = d.value.info.catalog = [...catalog, flat, mini, row('flat-2', 'claude', { efforts: ['default'] })];
  for (const model of ['gpt-6.2-sol', 'gpt-6.1-mini', 'sonnet', 'gemini-4-neon', 'flat-2']) {
    const plan = d.plan(['designer', 'architect'], { model }), menu = assignModel(d.value.working, 'designer', model, d.value.catalog).map.designer;
    assert.equal(plan.config.roles.designer.model, model);
    assert.equal(plan.config.roles.designer.effort, menu.effort, model);
    if (model !== 'flat-2') assert.equal(plan.config.roles.architect.effort, 'low', 'a depth both models have stays');
  }
  assert.equal(d.plan(['designer'], { model: 'sonnet', effort: 'max' }).config.roles.designer.effort, 'max', 'a depth picked for all is taken');
});

test('a skipped role is told the one change that would fit it, and takes it only when asked', () => {
  const d = draft({ designer: { model: 'opus', effort: 'max', fast: true }, qa: { model: 'gpt-6.2-sol', effort: 'high', fast: 'ultrafast' } }), choices = { model: 'sonnet' };
  const team = [...MIXED, 'qa'], first = d.plan(team, choices);
  assert.deepEqual(first.skipped.map(({ role, refusal }) => [role.id, refusal.code, refusal.fit]),
    [['designer', 'fast', { fast: false }], ['developer', 'fast', { fast: false }], ['qa', 'ultrafast', { fast: false }]]);
  const agreed = acceptFit(choices, ['designer', 'developer'], { fast: false }), plan = d.plan(team, agreed);
  assert.deepEqual([ids(plan.changed), ids(plan.skipped)], [first.changed.map(({ role }) => role.id).concat('designer', 'developer'), ['qa']]);
  assert.deepEqual(plan.config.roles.designer, { model: 'sonnet', effort: 'max', fast: false, ultracode: false }, 'the depth stays');
  const both = acceptFit({ model: 'gemini-4-neon' }, ['designer'], { effort: 'high' });
  assert.deepEqual(d.plan(['designer'], { model: 'gemini-4-neon' }).skipped[0].refusal.fit, { effort: 'high' });
  assert.deepEqual(d.plan(['designer'], both).skipped[0].refusal.fit, { fast: false }, 'the speed is a question of its own');
  assert.equal(d.plan(['designer'], acceptFit(both, ['designer'], { fast: false })).config.roles.designer.effort, 'high');
  assert.equal(withChoice(agreed, { model: 'gemini-4-neon' }).fits, undefined, 'another model asks again');
  assert.deepEqual(withChoice(agreed, { ultracode: true }).fits, agreed.fits);
  assert.equal(d.plan(['architect', 'reviewer'], { model: undefined, fast: 'ultrafast' }).skipped[0].refusal.fit, undefined, 'a speed picked for all is not turned down');
  assert.deepEqual([['medium', ['low', 'high']], ['ultra', DEEP], ['high', ['default']], ['adaptive', DEEP]].map(([effort, offered]) => closestEffort(effort, offered)),
    ['low', 'max', 'default', undefined]);
});

test('only what the picked model takes is offered; without one, what any of the roles can take', () => {
  const d = draft(), roles = d.pick(...MIXED), lead = d.pick('orchestrator');
  assert.deepEqual(choicesFor(d.value, roles, {}), { efforts: DEEP, speeds: [false, true, 'ultrafast'], ultracode: [] });
  assert.deepEqual(choicesFor(d.value, roles, { model: 'gpt-6.2-sol' }).efforts, DEEP.slice(0, 4));
  assert.deepEqual(choicesFor(d.value, roles, { model: 'sonnet' }).speeds, [false]);
  assert.deepEqual(choicesFor(d.value, roles, { model: 'gemini-4-neon' }).efforts, ['low', 'high']);
  assert.deepEqual([choicesFor(d.value, lead, {}).ultracode, choicesFor(d.value, lead, { model: 'gpt-6.2-sol' }).ultracode], [[true, false], []]);
  assert.equal(offeredChoices(d.value, roles, { model: 'gpt-6.2-sol', effort: 'max' }).effort, undefined, 'a depth the model lacks goes back to being kept');
  assert.deepEqual([commonOf(['a', 'a']), commonOf(['a', 'b'])], [{ mixed: false, value: 'a' }, { mixed: true }]);
});

test('Ultracode reaches the Orchestrator alone, and a role that runs with a changed one is told too', () => {
  const d = draft({ docs: { enabled: true } });
  const plan = d.plan(['orchestrator', 'developer'], { ultracode: true, effort: 'low' });
  assert.deepEqual([plan.config.roles.orchestrator.ultracode, plan.config.roles.developer.ultracode], [true, false]);
  assert.deepEqual([ids(plan.followers), plan.followers[0].after.seat.effort], [['docs'], 'low']);
  const ultra = draft({ orchestrator: { model: 'opus', effort: 'high', ultracode: true } });
  assert.equal(ultra.plan(['orchestrator'], { model: 'gpt-6.2-sol' }).skipped[0].refusal.code, 'ultracode');
});

test('one step takes the whole pick back and keeps a later change of another role', () => {
  const before = { designer: { model: 'opus', effort: 'low' } }, d = draft(before), plan = d.plan(MIXED, { effort: 'medium' });
  const batch = batchOf('set', [], d.value, plan.config);
  assert.deepEqual(undoBatch({ ...plan.config, roles: { ...plan.config.roles, qa: { enabled: false } } }, batch).roles, { ...before, qa: { enabled: false } });
});

test('copies past nine follow their number in main and in the window, and only an order of the owner’s own is saved', () => {
  const copies = Array.from({ length: 12 }, (_, index) => `x-developer-${index + 1}`), roles = Object.fromEntries([...copies].reverse().map((id, index) => [id, own(`乙${index}`)]));
  const mine = items => items.filter(id => id.startsWith('x-')), { value } = draft(roles);
  assert.deepEqual(mine(value.roles.map(role => role.id)), copies);
  assert.equal(cleanDraft(value.info, value.config).order, undefined, 'main has this order by itself');
  const entry = { seats: team.seats, roles: team.roles, authors: ['developer'], fresh: [] };
  assert.deepEqual(mine(resolveTeam(entry, { roles }, team.defaults).seats), copies);
  const order = [...copies].sort();
  assert.deepEqual(mine(cleanDraft(value.info, { roles, order }).order), order);
  assert.deepEqual(mine(resolveTeam(entry, { roles, order }, team.defaults).seats), order, 'the owner’s own order stays');
});

test('a skipped role that follows a changed one keeps what it runs with, written on itself, and one step takes that back too', () => {
  const roles = { 'x-qa-1': own('测试 2', { from: 'qa', model: 'opus', effort: 'high', fast: true }), 'x-qa-2': own('测试 3', { from: 'qa' }) }, d = draft(roles);
  const plan = d.plan(['qa', 'x-qa-1'], { model: 'sonnet', effort: 'low' });
  assert.deepEqual([ids(plan.changed), ids(plan.skipped), ids(plan.followers)], [['qa'], ['x-qa-1'], ['x-qa-2']]);
  assert.deepEqual(plan.config.roles['x-qa-1'], roles['x-qa-1']);
  const entry = { seats: team.seats, roles: team.roles, authors: ['developer'], fresh: [] };
  const inMain = config => { const { team: rows } = resolveTeam(entry, config, team.defaults), { row, seat } = rows.find(item => item.row.id === 'x-qa-1'); return { seat, fresh: row.fresh, kind: row.kind }; };
  assert.deepEqual(inMain(cleanDraft(d.value.info, plan.config)), inMain({ roles }));
  assert.deepEqual(undoBatch(plan.config, batchOf('set', [], d.value, plan.config)).roles, roles);
});

test('a skipped role without a model of its own keeps the one it ran with', () => {
  const d = draft({ 'x-qa-1': own('测试 2', { from: 'qa' }), qa: { model: 'opus', effort: 'high', fast: true } });
  const plan = d.plan(['qa', 'x-qa-1'], acceptFit({ model: 'sonnet' }, ['qa'], { fast: false }));
  assert.deepEqual([ids(plan.changed), ids(plan.skipped)], [['qa'], ['x-qa-1']]);
  const { model, effort, fast } = plan.config.roles['x-qa-1']; assert.deepEqual([model, effort, fast], ['opus', 'high', true]);
});

test('the room the library tells is the most main saves, on this computer and over SSH', () => {
  const entry = { seats: team.seats, roles: team.roles, authors: ['developer'], fresh: [] };
  for (const remote of [false, true]) for (const id of ['qa', 'developer']) {
    const { value, pick } = draft({ qa: { model: 'claude-opus-4', effort: 'high' } }), [role] = pick(id), taken = [];
    const room = roomFor([{ role, count: 500 }], { ...value, enabled: value.roles.filter(item => item.enabled), taken, remote });
    const bytes = count => {
      const roles = { ...value.config.roles }, used = [];
      for (let left = count; left > 0; left--) { const copy = copyId(role, used); used.push(copy); roles[copy] = own('乙' + left, { from: id }); }
      const resolved = resolveTeam(entry, { roles }, team.defaults);
      return maxSeatSnapshotBytes(resolved.effective, catalog, resolved.roles, { remote });
    };
    assert.ok(bytes(room) <= SEAT_BYTES && bytes(room + 1) > SEAT_BYTES, `${id} ${remote} ${room}: ${bytes(room)}, ${bytes(room + 1)}`);
  }
});

test('an added role given another id still goes with its batch; a shipped one that joined keeps what was set on it since', () => {
  const d = draft(), added = { roles: { docs: { enabled: true }, 'x-qa-1': own('测试 2', { from: 'qa' }) } }, batch = renamedBatch(batchOf('add', [], d.value, added), 'x-qa-1', 'x-check');
  const later = { roles: { docs: { enabled: true, model: 'opus', effort: 'low' }, 'x-check': { ...added.roles['x-qa-1'], enabled: false } }, order: ['x-check', 'qa'] };
  assert.deepEqual(undoLosses(later, batch), [{ name: '测试 2', fields: ['enabled'] }]);
  assert.deepEqual(undoBatch(later, batch), { roles: { docs: { model: 'opus', effort: 'low' } }, order: ['qa'] });
});
