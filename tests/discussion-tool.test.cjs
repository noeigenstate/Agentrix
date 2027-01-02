const { test } = require('node:test');
const assert = require('node:assert/strict');
const { validInput } = require('../integration/role-artifacts.cjs');
const { discussTool, ROUTE } = require('../electron/features/team/discuss-tool.cjs');
const { editTeamTool } = require('../electron/features/team/edit-team.cjs');

const definition = (name, description, properties, required = []) => ({ name, description, inputSchema: { type: 'object', properties, required, additionalProperties: false } });
const people = [{ seat: 'reviewer', agent: 'claude', model: 'opus', effort: 'max' }, { seat: 'reviewer', agent: 'codex', model: 'gpt-6.1-sol', effort: 'low' }];

// Main and start_roles as stand-ins: what each was asked, and the answers they give.
function setup({ answer = { people }, start = ({ roles }) => ({ started: roles.map(({ seat, title }, index) => ({ id: `run-${index}`, seat, title })), failed: [] }) } = {}) {
  const f = { asked: [], calls: [] };
  Object.assign(f, discussTool({ definition, validInput,
    async ask(...args) { f.asked.push(args); if (answer instanceof Error) throw answer; return answer; },
    async startRoles(...args) { f.calls.push(args); return start(...args); } }));
  return f;
}

test('a discussion asks main for its people and starts one read-only role for each, on the route main gave', async () => {
  const f = setup(), { signal } = new AbortController(), question = 'Should the list be\n  paged or scrolled? ' + 'x'.repeat(200);
  const answer = await f.run({ question, count: 2, models: [{ model: 'opus' }] }, signal);
  assert.deepEqual(f.asked, [['discussion.plan', { count: 2, models: [{ model: 'opus' }] }]], 'main gets no question');
  const [[{ roles }, passed]] = f.calls;
  assert.equal(passed, signal);
  assert.equal(ROUTE, Symbol.for('route'));
  const { discussion } = roles[0][ROUTE];
  assert.match(discussion?.id ?? '', /^[\da-f-]{36}$/, 'the page knows by it which runs belong together');
  assert.deepEqual([discussion.of, [...discussion.question].length <= 200, discussion.question.startsWith('Should the list be paged or scrolled?')], [2, true, true]);
  assert.deepEqual(roles.map(role => [role.seat, role.readOnly, role[ROUTE], Object.keys(role)]), people.map(({ seat, ...route }) => [seat, true, { ...route, discussion }, ['seat', 'title', 'brief', 'readOnly']]));
  assert.equal(roles[1].title, roles[0].title);
  assert.ok(roles[1].title.startsWith('Should the list be paged or scrolled?'), 'the topic alone, in the owner’s language');
  assert.ok(roles[1].title.length <= 80);
  assert.ok(roles[0].brief.endsWith(question));
  for (const words of [/on their own/, /recommendation first/i, /file and line/, /could not check/,
    /as a researcher, whatever your role/, /Read the project yourself, also by commands that only read/, /Change nothing/, /cannot open something, name it.*do not ask/]) assert.match(roles[0].brief, words);
  assert.deepEqual(answer, { started: [{ id: 'run-0', seat: 'reviewer', title: roles[0].title }, { id: 'run-1', seat: 'reviewer', title: roles[1].title }], failed: [],
    researchers: [{ id: 'run-0', seat: 'reviewer', model: 'opus', effort: 'max' }, { id: 'run-1', seat: 'reviewer', model: 'gpt-6.1-sol', effort: 'low' }] });
});

test('a researcher that did not start is not named as one, and the others keep their own model', async () => {
  const f = setup({ start: ({ roles }) => ({ started: [{ id: 'run-1', seat: 'reviewer#2' }], failed: [{ index: 0, seat: roles[0].seat, error: 'No room.' }] }) });
  const { researchers, failed } = await f.run({ question: 'Why?' });
  assert.deepEqual([researchers, failed.length], [[{ id: 'run-1', seat: 'reviewer#2', model: 'gpt-6.1-sol', effort: 'low' }], 1]);
});

test('what of the setting was not used stands in the answer, and only then', async () => {
  const note = 'Not used from the setting: the model shares.';
  assert.equal((await setup({ answer: { people, note } }).run({ question: 'Why?' })).note, note);
  assert.equal('note' in await setup().run({ question: 'Why?' }), false);
  assert.match(setup().tool.description, /tell the owner so in one line, with what a note in the answer says/);
});

test('a refusal, no answer or a wrong call starts nothing and says why in a sentence', async () => {
  const failed = category => Object.assign(new Error('control_refused'), { category });
  for (const [answer, words] of [[{ refused: 'There is no model "x" here.' }, /^There is no model "x" here\.$/],
    [{ available: false, reason: 'discussion_failed' }, /did not answer.*Nothing was started/],
    [failed('dispatch.conductor_off'), /Conductor mode is off/], [failed('control.connect'), /did not answer.*Nothing was started/]]) {
    const f = setup({ answer });
    await assert.rejects(f.run({ question: 'Why?' }), error => words.test(error.message));
    assert.equal(f.calls.length, 0);
  }
  const f = setup();
  for (const args of [{}, { question: '  ' }, { question: 'x'.repeat(20001) }, { question: 'Why?', count: 1 }, { question: 'Why?', count: 13 }, { question: 'Why?', models: [{ effort: 'low' }] },
    { question: 'Why?', seat: 'qa' }, { question: 'Why?', members: [] }]) await assert.rejects(f.run(args), /discuss takes a question of 1 to 20,000 characters.*Nothing was started/);
  await assert.rejects(f.run({ question: 'Why?' }, AbortSignal.abort()), { name: 'AbortError' });
  assert.deepEqual([f.asked.length, f.calls.length], [0, 0]);
});

test('the description says when to use it, to end the turn and to write one summary; edit_team takes the same fields, null to clear one', async () => {
  const { tool } = setup(), edit = editTeamTool(definition, validInput), fields = ['count', 'members', 'models'];
  assert.match(tool.description, /asks for several researchers, or names a number or models/);
  assert.match(tool.description, /tell the owner.*end your turn.*one summary.*agreed.*disputed.*recommendation.*gaps.*Credit a point only to/i);
  assert.match(edit.tool.description, /discussion.*null clears/);
  for (const words of [tool.description, edit.tool.description]) assert.match(words, /members named without a number all take part/);
  for (const field of fields) assert.deepEqual(edit.tool.inputSchema.properties[field], tool.inputSchema.properties[field]);
  const sent = [], run = args => edit.run(args, () => true, async (...call) => { sent.push(call[3]); return { state: 'done' }; }, 'boot', '/');
  await run({ action: 'discussion', count: null, models: [{ model: 'opus', count: 2 }] });
  assert.deepEqual(sent, [{ action: 'discussion', count: null, models: [{ model: 'opus', count: 2 }] }]);
  for (const args of [{ action: 'discussion', count: 'five' }, { action: 'discussion', role: null }]) await assert.rejects(run(args), /Invalid edit_team arguments/);
});
