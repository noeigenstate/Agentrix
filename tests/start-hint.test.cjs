// The first start of an owner's task asks the lead once for parts it held back, while a place for a writer is free.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { createRoleTools } = require('../integration/role-tools.cjs');
const { dispatchEvent } = require('../integration/dispatch.cjs');
const { bindRoleConversation, writeLeadTurn } = require('../electron/features/agents/lead-runs.cjs');
const { started, ended } = require('./helpers/dispatch-events.cjs');

const write = (file, value) => fs.writeFileSync(file, JSON.stringify(value), { mode: 0o600 });
const seat = access => ({ model: 'sonnet', effort: 'high', access });
const SEATS = { orchestrator: seat('all'), build: seat('scoped'), check: seat('read') };
const role = fields => ({ seat: 'build', title: 'Part', brief: 'Build it', allow: [randomUUID() + '.js'], ...fields });
const roomWait = id => ({ id, waiting: dispatchEvent('waiting', id, { kind: 'resources', message: 'waiting for system resources.' }) });

// A lead with a scripted worker engine; `native` leads have the turn file their router writes.
function lead(t, { native = true, ssh = false, seats = SEATS } = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-start-hint-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const project = fs.mkdtempSync(path.join(root, 'project-')), bootstrap = path.join(fs.mkdtempSync(path.join(root, 'runtime-')), 'pane.json');
  const sessionKey = randomUUID(), state = { waits: false, ends: false, fails: false };
  write(bootstrap, { projectId: 'pane', projectPath: project, sessionKey });
  fs.writeFileSync(bootstrap + '.mode', 'conductor\n', { mode: 0o600 });
  write(bootstrap + '.seats', seats);
  if (!ssh) bindRoleConversation(bootstrap, 'claude', 'thread');
  async function engine(args, { beforeLaunch, onEvent, onTiming }) {
    if (args[0] === 'wait') {
      for (const id of args.slice(1, args.indexOf('--cwd'))) {
        if (state.waits) onTiming(roomWait(id));
        if (state.ends) onEvent(ended(id));
      }
      return;
    }
    if (state.fails) throw new Error('No worker');
    const id = randomUUID();
    await beforeLaunch(id);
    onTiming(state.waits ? roomWait(id) : { id, startedAt: 1 });
    onEvent(state.waits ? dispatchEvent('detached', id) : started(id, 'claude'));
  }
  const open = () => createRoleTools({ env: { AGENTRIX_BOOTSTRAP: bootstrap, ...(ssh && { AGENTRIX_REMOTE_ROLE_TOOLS: '1' }) }, cwd: project, tempRoot: root,
    projectFacts: () => '', openMemory: () => null, engine }).tools;
  let ownerRound;
  function turn(source = 'owner') {
    const id = randomUUID(), inputs = source === 'owner' ? ['input'] : [];
    if (source === 'owner') ownerRound = id;
    if (native) writeLeadTurn(bootstrap, { spec: { sessionKey }, ownerRound, leadTurn: { id, state: source, inputs }, ownerInputs: new Map([['input', { text: 'Task', images: [] }]]) });
  }
  turn();
  return { state, turn, open, tools: open() };
}
const asks = reply => /not started yet that needs no earlier result\? .*start it now against its written interface/.test(reply.question);

test('a native lead is asked once per owner task, by start_role or start_roles, never on a wake or in a new tool process', async t => {
  const h = lead(t), { tools } = h;
  assert.deepEqual([asks(await tools.start_role(role())), asks(await tools.start_role(role()))], [true, false]);
  assert.equal(asks(await h.open().start_role(role())), false);
  h.turn('automatic');
  assert.equal(asks(await tools.start_role(role())), false, 'a repair after a wake');
  h.state.ends = true;
  h.turn();
  const reply = await tools.start_roles({ roles: [role({ seat: 'nobody' }), role()] });
  assert.deepEqual([reply.started.length, reply.failed.length, asks(reply)], [1, 1, true]);
  assert.equal(asks(await tools.start_roles({ roles: [role()] })), false);
});

test('starts made at once are asked in one reply, and one that failed leaves the question to the next', async t => {
  const h = lead(t);
  h.state.fails = true;
  await assert.rejects(h.tools.start_role(role()));
  h.state.fails = false;
  const replies = await Promise.all([1, 2, 3].map(() => h.tools.start_role(role())));
  assert.equal(replies.filter(asks).length, 1);
});

for (const options of [{ native: false }, { native: false, ssh: true }]) {
  test(`${options.ssh ? 'an SSH' : 'a terminal'} lead, whose turns are not known, is asked at the first start of its conversation only`, async t => {
    const { tools } = lead(t, options);
    assert.deepEqual([asks(await tools.start_role(role())), asks(await tools.start_role(role())), asks(await tools.start_roles({ roles: [role()] }))], [true, false, false]);
  });
}

test('no question for a read-only, small, owner-facing or dependent start, nor a later writer of that task', async t => {
  for (const fields of [{ readOnly: true, allow: undefined }, { seat: 'check' }, { small: true }, { toOwner: true }, { depends_on: [randomUUID()] }]) {
    const { tools } = lead(t), label = JSON.stringify(fields);
    assert.deepEqual([asks(await tools.start_role(role(fields))), asks(await tools.start_role(role()))], [false, false], label);
  }
  const { tools } = lead(t);
  assert.equal(asks(await tools.start_roles({ roles: [role({ readOnly: true }), role({ small: true })] })), false);
});

test('no question for a repair of a task that already had a role, also in a new owner turn', async t => {
  const h = lead(t), task_id = randomUUID();
  assert.equal(asks(await h.tools.start_role(role({ task_id }))), true);
  h.state.ends = true;
  h.turn();
  assert.equal(asks(await h.tools.start_role(role({ task_id }))), false);
});

test('no question while no writable place is free: every copy busy, the other seats read-only or unavailable', async t => {
  const seats = { ...SEATS, away: { ...seat('scoped'), unavailable: { reason: 'signed-out' } } };
  for (const count of [3, 4]) {
    const reply = await lead(t, { seats }).tools.start_roles({ roles: Array.from({ length: count }, () => role()) });
    assert.deepEqual([reply.started.length, asks(reply)], [count, count === 3]);
  }
});

test('no question while a role waits for system resources, the one just started or an earlier one', async t => {
  const h = lead(t, { native: false });
  h.state.waits = true;
  assert.equal(asks(await h.tools.start_role(role())), false);
  const later = lead(t);
  await later.tools.start_role(role());
  later.state.waits = true;
  later.turn();
  assert.equal(asks(await later.tools.start_role(role())), false);
  later.state.waits = false;
  later.state.ends = true;
  later.turn();
  assert.equal(asks(await later.tools.start_role(role())), true);
});
