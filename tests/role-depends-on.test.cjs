// depends_on is checked before a role starts: unfinished work refuses the start at once with what to do, and a run id names its task.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
require('./fixtures/team-isolation.cjs');
const { createRoleTools, TOOLS } = require('../integration/role-tools.cjs');
const { fixture, handBack, startRole } = require('./helpers/team-memory.cjs');
const { started } = require('./helpers/dispatch-events.cjs');

// The lead's tools over an engine that only notes what it would launch.
function lead(t, options = {}) {
  const f = fixture(t), tempRoot = path.join(f.root, 'roles'), launches = [];
  fs.mkdirSync(tempRoot, { mode: 0o700 });
  const { tools } = createRoleTools({ cwd: f.cwd, env: f.env, tempRoot, ...options, engine: async (args, { onEvent }) => {
    if (args[0] === 'wait') return;
    const id = randomUUID(), at = args.indexOf('--depends-on');
    launches.push({ id, title: args[args.indexOf('--title') + 1], dependsOn: at < 0 ? null : args[at + 1] });
    onEvent(started(id, 'claude'));
  } });
  const part = (title, fields) => ({ seat: 'developer', title, brief: title, readOnly: true, ...fields });
  return { ...f, tools, launches, part, files: () => fs.readdirSync(tempRoot) };
}

test('a start on a running role is refused before anything starts, and its run id counts as its task once it handed back', async t => {
  const f = lead(t), first = startRole(f, { title: 'First part' });
  for (const id of [first.runId, first.taskId]) {
    await assert.rejects(f.tools.start_role(f.part('Second part', { depends_on: [id] })),
      { code: 'memory.unmet_dependency', message: `Not started: "First part" (${first.taskId}) is still running. Start this role when that one hands back.` });
  }
  assert.deepEqual([f.launches, f.files()], [[], []]);
  handBack(f.memory, first);
  await f.tools.start_role(f.part('Second part', { depends_on: [first.runId] }));
  assert.equal(f.launches[0].dependsOn, first.runId);
  const next = startRole(f, { title: 'Second part', dependsOn: [first.runId, first.taskId] });
  assert.deepEqual(f.memory.db.prepare('SELECT depends_on_task_id AS id FROM task_deps WHERE task_id=?').all(next.taskId).map(row => row.id), [first.taskId]);
});

test('a refused role of start_roles does not stop the others', async t => {
  const f = lead(t), first = startRole(f, { title: 'First part' });
  const result = await f.tools.start_roles({ roles: [f.part('Waits', { depends_on: [first.runId] }), f.part('Goes on')] });
  assert.deepEqual(result.started.map(role => role.title), ['Goes on']);
  assert.deepEqual(result.failed.map(({ index, title }) => [index, title]), [[0, 'Waits']]);
  assert.match(result.failed[0].error, /still running\. Start this role when that one hands back/);
  assert.deepEqual(f.launches.map(role => role.title), ['Goes on']);
});

test('each other refusal says what to do: an unknown id, work not started, a circle, and the dependencies a task was planned with', async t => {
  const f = lead(t), unknown = randomUUID(), { planTask } = f.memory.writer;
  const base = planTask({ title: 'Base', description: 'Not started' }).task_id;
  const top = planTask({ title: 'Top', description: 'After base', depends_on: [base] }).task_id;
  const refused = (fields, code, message) => assert.rejects(f.tools.start_role(f.part('Next', fields)), { code, message });
  await refused({ depends_on: [unknown] }, 'memory.unknown_record', new RegExp(`${unknown} is no task or run of this project`));
  await refused({ depends_on: [base] }, 'memory.unmet_dependency', /"Base" \(.+\) has not handed back \(planned\)\. Start that work first/);
  await refused({ task_id: top }, 'memory.unmet_dependency', /"Base" \(.+\) has not handed back/);
  await refused({ task_id: base, depends_on: [top] }, 'memory.task_dependency_cycle', /"Top" \(.+\) itself depends on this task/);
  assert.deepEqual(f.launches, []);
});

test('a role whose record is not stored yet counts as running, on this computer and over SSH', async t => {
  for (const ssh of [false, true]) {
    const f = lead(t, { ssh, ...(ssh && { openMemory: () => ({ available: false, reason: 'ssh_memory_on_desktop' }) }) });
    const { id } = await f.tools.start_role(f.part('Just started'));
    await assert.rejects(f.tools.start_role(f.part('Next', { depends_on: [id] })), /"Just started" \(.+\) is still running/);
    assert.equal(f.launches.length, 1);
  }
});

test('records that cannot be read leave the check to the admission of the role', async t => {
  const f = lead(t, { openMemory: () => { throw new Error('locked'); } });
  await f.tools.start_role(f.part('Next', { depends_on: [randomUUID()] }));
  assert.equal(f.launches.length, 1);
});

test('the depends_on field says what it takes', () => {
  const { description } = TOOLS.find(tool => tool.name === 'start_role').inputSchema.properties.depends_on;
  assert.match(description, /handed back/);
  assert.ok(description.length <= 120, description);
});
