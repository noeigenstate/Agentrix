// How researchers discuss, as the team's draft holds it: the numbers add up, a merge weighs it as one thing, and a save keeps it.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const D = require('../src/features/agents/discussion-setting.ts');
const { cleanDraft, mergeDraft } = require('../src/features/agents/routing-seats.ts');
const { readCss, assertRule } = require('./helpers/css-rules.cjs');

const reader = { id: 'reviewer', name: '审核', kind: 'member', enabled: true, defaultEnabled: true, locked: [] };
const info = { roles: [reader], shippedOrder: ['reviewer'], defaults: {}, template: { roles: {} }, config: { roles: {} }, catalog: [], lead: 'orchestrator' };

test('one model is everyone’s; a second takes one researcher of them, and the number stays when it goes again', () => {
  const one = D.addModel(undefined, 'opus');
  assert.deepEqual(one, { models: [{ model: 'opus' }] });
  const two = D.addModel(D.setPeople(one, 5), 'sonnet');
  assert.deepEqual(two, { models: [{ model: 'opus', count: 4 }, { model: 'sonnet', count: 1 }] });
  assert.equal(D.people(two), 5);
  assert.deepEqual(D.removeModel(D.setModel(two, 1, { count: 3 }), 0), { count: 7, models: [{ model: 'sonnet' }] });
});

test('members chosen without a number are the number; a number or shares set beside them hold and never leave one out', () => {
  const judge = setting => D.discussionProblem(setting, ['a', 'b', 'c', 'd'].map(id => ({ ...reader, id })), () => undefined, () => []), members = ['a', 'b', 'c', 'd'];
  assert.deepEqual([{ members }, { members: ['a', 'b'] }, { members: ['a'] }, { count: 5, members }].map(D.people), [4, 2, 3, 5]);
  assert.deepEqual(D.addModel({ members, models: [{ model: 'opus' }] }, 'sonnet').models.map(({ count }) => count), [3, 1]);
  assert.equal(judge({ members }), null);
  for (const setting of [{ count: 3, members }, { members, models: [{ model: 'opus', count: 2 }, { model: 'sonnet', count: 1 }] }]) {
    assert.deepEqual(judge(setting), { code: 'crowd' });
    assert.match(D.discussionRefusal(judge(setting)).message, /成员比人数多/);
  }
});

test('what is set back to nothing is the default again: 3, every read-only member, its own model', () => {
  assert.equal(D.people(undefined), 3);
  assert.equal(D.toggleMember(D.toggleMember(undefined, 'reviewer'), 'reviewer'), undefined);
  assert.equal(D.removeModel(D.addModel(undefined, 'opus'), 0), undefined);
  assert.deepEqual(D.setModel({ models: [{ model: 'opus', effort: 'high' }] }, 0, { effort: undefined }), { models: [{ model: 'opus' }] });
});

test('a number out of range and a depth the model lacks stand in the way of a save; a member or model that is away only says so', () => {
  const judge = (setting, readers = [reader]) => D.discussionProblem(setting, readers, model => model === 'gone' ? { available: false, reason: 'r' } : undefined, () => ['low']);
  const code = (...args) => judge(...args)?.code ?? null, blocks = setting => !!D.discussionRefusal(judge(setting));
  assert.equal(judge(undefined), null);
  for (const setting of [{ count: 1 }, { count: 13 }, { models: [{ model: 'a', count: 2 }, { model: 'b' }] }, { count: 5, models: [{ model: 'a', count: 4 }] }]) {
    assert.equal(code(setting), 'number'); assert.ok(blocks(setting));
  }
  assert.ok(blocks({ models: [{ model: 'a', effort: 'max' }] }));
  assert.deepEqual([code({ members: ['developer'] }), code({ models: [{ model: 'gone' }] }), code(undefined, [])], ['members', 'model', 'nobody']);
  assert.equal(blocks({ members: ['developer'] }) || blocks({ models: [{ model: 'gone' }] }), false);
});

test('a save keeps the setting and leaves out a member that was deleted', () => {
  const save = discussion => cleanDraft(info, { roles: {}, discussion }).discussion;
  assert.deepEqual(save({ count: 5, members: ['reviewer', 'x-gone-1'] }), { count: 5, members: ['reviewer'] });
  assert.equal(save({ members: ['x-gone-1'] }), undefined);
});

test('a merge takes the other side’s setting where this one left it alone, and asks where both changed it', () => {
  const config = count => ({ roles: {}, ...(count && { discussion: { count } }) });
  const merge = (base, mine, theirs, keep) => {
    const { config: { discussion }, clashes, taken } = mergeDraft(info, { base: config(base), mine: config(mine), theirs: config(theirs) }, keep);
    return [discussion?.count, clashes, taken];
  };
  assert.deepEqual(merge(4, 4, 5), [5, [], [D.DISCUSSION]]);
  assert.deepEqual(merge(4, 4, 0), [undefined, [], [D.DISCUSSION]], 'also where it went back to the defaults');
  assert.deepEqual(merge(4, 6, 4), [6, [], []]);
  assert.deepEqual(merge(4, 6, 5), [6, [D.DISCUSSION], []]);
  assert.deepEqual(merge(4, 6, 5, 'theirs'), [5, [D.DISCUSSION], []]);
});

test('the row’s words are shown whole: its summary and note wrap, and a share with no room beside the depth takes the next line', () => {
  const css = readCss('src/features/agents/team-column.css');
  assertRule(css, '.team-seat[data-team-discussion] > .team-seat-row', { height: 'auto' });
  assertRule(css, '[data-team-discussion] .team-seat-run > span', { 'white-space': 'normal' });
  assertRule(css, '.team-edit-row p', { 'line-height': 'var(--lh-ui)' });
  assertRule(css, '.team-discussion-model', { 'flex-wrap': 'wrap' });
  assertRule(css, '.team-discussion-model > .select-trigger', { flex: '1 0 auto' });
});
