// start_roles: one call starts a batch of roles at once through start_role's own path, answers each item in order, and records
// the batch in the lead's signed run list, where the desktop reads it to wake the lead once (lead-runs.cjs leadBatch).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { createRoleTools } = require('../integration/role-tools.cjs');
const { leadBatch, writeLeadTurn, readLeadRolesSync } = require('../electron/features/agents/lead-runs.cjs');
const { started, ended } = require('./helpers/dispatch-events.cjs');

const write = (file, value) => fs.writeFileSync(file, JSON.stringify(value), { mode: 0o600 });

// A pane as main writes it: a private runtime folder beside the project, its bootstrap, mode and seats.
function pane(t, { ssh = false } = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-start-roles-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const runtime = fs.mkdtempSync(path.join(root, 'runtime-')), projectPath = path.join(root, 'project'), artifacts = path.join(root, 'artifacts');
  for (const folder of [projectPath, artifacts]) fs.mkdirSync(folder, { mode: 0o700 });
  const projectId = randomUUID(), sessionKey = randomUUID(), bootstrap = path.join(runtime, `${projectId}.json`);
  write(bootstrap, { format: 'agentrix.bootstrap', version: 1, projectId, projectPath, sessionKey, pipeName: 'fixture' });
  fs.writeFileSync(bootstrap + '.mode', 'conductor\n', { mode: 0o600 });
  write(bootstrap + '.seats', { orchestrator: { model: 'opus', effort: 'high' }, developer: { model: 'sonnet', effort: 'high' },
    reviewer: { model: 'sonnet', effort: 'high' } });
  const launches = [], gates = new Map();
  let open = Promise.withResolvers(), expected = Infinity;
  // Each launch waits until every launch of the call has begun: a batch that started its items one after another never gets here.
  // A launch whose title has a gate stays starting, already listed, until the gate opens. A wait for runs finds them running.
  const engine = async (args, { onEvent, beforeLaunch }) => {
    if (args[0] === 'wait') return;
    const id = randomUUID();
    launches.push({ id, title: args[args.indexOf('--title') + 1], brief: fs.readFileSync(args[args.indexOf('--brief') + 1], 'utf8') });
    if (launches.length >= expected) open.resolve();
    await open.promise;
    await beforeLaunch?.(id);
    onEvent(started(id, 'claude'));
    await gates.get(launches.find(launch => launch.id === id).title);
  };
  const env = { AGENTRIX_BOOTSTRAP: bootstrap, ...(ssh && { AGENTRIX_REMOTE_ROLE_TOOLS: '1' }) };
  const roles = createRoleTools({ env, cwd: projectPath, engine, tempRoot: artifacts });
  const turn = (state, text) => writeLeadTurn(bootstrap, { spec: { sessionKey }, ownerInputs: new Map([['m1', { text, images: [] }]]),
    leadTurn: { id: randomUUID(), state, inputs: state === 'owner' ? ['m1'] : [] } });
  // The run id of the item titled `title` once its own start_role call, the one start_roles makes, has settled and saved it.
  const starts = new Map(), startRole = roles.tools.start_role;
  const settled = title => (starts.get(title) ?? starts.set(title, Promise.withResolvers()).get(title)).promise;
  roles.tools.start_role = async (item, ...rest) => {
    const result = await startRole(item, ...rest);
    settled(item.title);
    starts.get(item.title).resolve(result.id);
    return result;
  };
  return { ...roles, env, projectPath, artifacts, bootstrap, launches, gates, turn, settled,
    expect(count) { expected = count; open = Promise.withResolvers(); if (count <= launches.length) open.resolve(); } };
}

const role = (title, fields) => ({ seat: 'developer', title, brief: `Part ${title}`, allow: ['src/shared/**'], ...fields });

test('start_roles is listed beside start_role, always loaded, with start_role fields per role and ownerMessage once for the batch', t => {
  const tools = pane(t).list(), single = tools.find(tool => tool.name === 'start_role'), batch = tools.find(tool => tool.name === 'start_roles');
  assert.equal(batch._meta['anthropic/alwaysLoad'], true);
  assert.equal(tools.indexOf(batch), tools.indexOf(single) + 1);
  assert.deepEqual(batch.inputSchema.required, ['roles']);
  assert.equal(batch.inputSchema.properties.ownerMessage.type, 'boolean');
  const { roles } = batch.inputSchema.properties, fields = Object.keys(roles.items.properties);
  assert.deepEqual([roles.minItems, roles.maxItems], [1, 16]);
  assert.deepEqual(fields, Object.keys(single.inputSchema.properties).filter(key => !['toOwner', 'worktree', 'from', 'ownerMessage'].includes(key)));
  for (const key of ['seat', 'title', 'brief', 'allow', 'readOnly', 'small', 'task_id', 'parent_task_id', 'depends_on']) assert.ok(fields.includes(key), key);
});

test('a batch starts every role at once and answers each in order, a failed item beside the started ones; the list records the batch', async t => {
  const lead = pane(t);
  lead.expect(3);
  const results = await lead.tools.start_roles({ roles: [role('A'), role('B', { seat: 'nobody' }), role('C'),
    role('D', { toOwner: true }), role('E', { seat: 'reviewer', allow: ['src/shared/**'] })] });
  assert.deepEqual(results.map(result => result.title ?? null), ['A', null, 'C', null, 'E']);
  assert.match(results[1].error, /Seat nobody is not an enabled role/);
  assert.match(results[3].error, /without toOwner, worktree, from or ownerMessage/);
  // Overlapping allow and the same seat twice start as two start_role calls in a row would: both run.
  assert.deepEqual(lead.launches.map(launch => launch.title).sort(), ['A', 'C', 'E']);
  const ids = [results[0].id, results[2].id, results[4].id], batch = await leadBatch(lead.bootstrap, ids[1]);
  assert.deepEqual(batch.members.map(member => member.id), ids, 'the members, in the order the lead gave them');
  assert.ok(batch.members.every(member => !member.read && !member.gone && member.cwd));
  for (const id of ids) assert.equal((await leadBatch(lead.bootstrap, id)).id, batch.id);
  lead.expect(lead.launches.length + 1);
  const single = await lead.tools.start_role(role('F'));
  assert.equal(await leadBatch(lead.bootstrap, single.id), null, 'a role started on its own belongs to no batch');
  await assert.rejects(lead.tools.start_roles({ roles: [] }), /roles must hold 1 to 16 roles/);
});

test('ownerMessage gives every role of the batch the owner\'s words, and is refused for each in a turn Agentrix started or over SSH', async t => {
  const lead = pane(t);
  lead.turn('owner', 'Build the parser and its tests');
  lead.expect(2);
  const results = await lead.tools.start_roles({ roles: [{ seat: 'developer', title: 'Parser', brief: 'Only the parser.', allow: ['src/**'] },
    { seat: 'reviewer', title: 'Tests', allow: ['tests/**'] }], ownerMessage: true });
  assert.ok(results.every(result => result.id), JSON.stringify(results));
  const briefs = Object.fromEntries(lead.launches.map(launch => [launch.title, launch.brief]));
  assert.match(briefs.Parser, /^Only the parser\.\n\n## The owner's message\n\nBuild the parser and its tests$/);
  assert.equal(briefs.Tests, 'Build the parser and its tests');
  lead.turn('automatic', '');
  const automatic = await lead.tools.start_roles({ roles: [role('A'), role('B')], ownerMessage: true });
  assert.ok(automatic.every(result => /Agentrix, not the owner, started this turn/.test(result.error)));
  const remote = pane(t, { ssh: true });
  remote.turn('owner', 'Owner words');
  const refused = await remote.tools.start_roles({ roles: [role('A')], ownerMessage: true });
  assert.match(refused[0].error, /the owner's message of this turn is not available here/);
  assert.equal(remote.launches.length, 0);
});

test('the batch is listed whatever happened to its runs while it started: a reload by another tool, a member ended in another tool process', async t => {
  for (const meanwhile of ['reload', 'ended elsewhere']) {
    const lead = pane(t), gate = Promise.withResolvers();
    lead.gates.set('B', gate.promise);
    lead.expect(2);
    const pending = lead.tools.start_roles({ roles: [role('A'), role('B')] });
    const first = await lead.settled('A');
    if (meanwhile === 'reload') await lead.tools.roles_status();
    else {
      const other = createRoleTools({ env: lead.env, cwd: lead.projectPath, tempRoot: lead.artifacts,
        engine: async (args, { onEvent }) => { if (args[0] === 'wait' && args.includes(first)) onEvent(ended(first)); } });
      await other.tools.roles_status();
      assert.ok(readLeadRolesSync(lead.bootstrap, { recovery: true, terminalId: JSON.parse(fs.readFileSync(lead.bootstrap, 'utf8')).projectId })
        .find(run => run.id === first).end, 'the other process recorded the end first');
    }
    gate.resolve();
    const ids = (await pending).map(result => result.id);
    assert.ok(ids.every(Boolean), meanwhile);
    for (const id of ids) assert.deepEqual((await leadBatch(lead.bootstrap, id))?.members?.map(member => member.id), ids, `${meanwhile}: ${id}`);
  }
});
