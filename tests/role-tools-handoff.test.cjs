const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { fork } = require('node:child_process');
const { createHmac, randomUUID } = require('node:crypto');
const { once } = require('node:events');
const { createRoleTools } = require('../integration/role-tools.cjs');
const { createDispatchControl, connectDispatchControl } = require('../electron/features/agents/dispatch-control.cjs');
const { started, running, ended, stopped } = require('./helpers/dispatch-events.cjs');
const { initMemoryTestGit } = require('./helpers/memory-test-repo.cjs');

const read = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const write = (file, value) => fs.writeFileSync(file, JSON.stringify(value), { mode: 0o600 });
const receipt = (root, id) => path.join(root, 'workers', `${id}.json`);
const assignment = title => ({ seat: 'developer', title, brief: 'Fixture work', allow: ['src/**'] });
const timeout = 15000 * (Number(process.env.AGENTRIX_TEST_TIMEOUT_SCALE) || 1);
const retainedMs = 30 * 60 * 1000;

function makePeer(bootstrap, root, clock, ssh) {
  const env = { AGENTRIX_BOOTSTRAP: bootstrap, ...(ssh === 'ssh' && { AGENTRIX_REMOTE_ROLE_TOOLS: '1' }) };
  let resumeWait;
  const engine = async (args, { onEvent, onTiming, roleArtifacts }) => {
    if (args.includes('--detach')) {
      const id = randomUUID(), out = args[args.indexOf('--out') + 1];
      const menu = args.includes('Menu') ? { id: randomUUID(), kind: 'question', title: 'Choose an option',
        options: [{ number: 1, label: 'Continue' }], answerable: true } : undefined;
      write(receipt(root, id), { id, out, artifacts: roleArtifacts, startedAt: Date.now(),
        ...(menu && { menu, ownerWait: 'waiting for a choice', ownerWaitSequence: 1 }) });
      onEvent(started(id, 'claude'));
      return;
    }
    // Run ids come before the first flag (stop carries `--reason` ahead of `--cwd`).
    const ids = args.slice(1, args.findIndex((arg, i) => i > 0 && arg.startsWith('--')));
    let statuses = ids.map(id => read(receipt(root, id)));
    if (args[0] === 'wait' && Number(args.at(-1)) > 1 && statuses.every(run => !run.endedAt && !run.ownerWait)) {
      const waiting = Promise.withResolvers();
      resumeWait = waiting.resolve;
      process.send({ waiting: true });
      if (await waiting.promise !== 'stale') statuses = ids.map(id => read(receipt(root, id)));
    }
    for (const run of statuses) {
      if (args[0] === 'stop') {
        write(receipt(root, run.id), { ...run, endedAt: Date.now(), reason: 'killed', stopReason: args[args.indexOf('--reason') + 1] });
        onEvent(stopped(run.id));
      } else {
        onTiming(run);
        onEvent(run.endedAt ? ended(run.id, run.reason) : running(run.id));
      }
    }
  };
  const { tools } = createRoleTools({ env, cwd: process.cwd(), engine, tempRoot: path.join(root, 'artifacts'), now: () => Number(clock) });
  process.on('message', async ({ id, tool, args, release }) => {
    if (release) { resumeWait(release); return; }
    try { process.send({ id, result: await tools[tool](args) }); }
    catch (error) { process.send({ id, error: error.message }); }
  });
  process.on('disconnect', () => resumeWait?.('stale'));
  process.send({ ready: true });
}

function startPeer(bootstrap, root, clock, ssh) {
  const cwd = path.join(root, 'project');
  const child = fork(__filename, ['peer', bootstrap, root, String(clock), ssh ? 'ssh' : 'local'],
    { cwd, execArgv: [], stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
  const pending = new Map(), ready = Promise.withResolvers();
  const exited = once(child, 'exit');
  let serial = 0;
  child.on('message', message => {
    if (message.ready) { ready.resolve(); return; }
    const request = pending.get(message.id);
    if (!request) return;
    pending.delete(message.id);
    if (message.error) request.reject(new Error(message.error));
    else request.resolve(message.result);
  });
  const failed = error => {
    ready.reject(error);
    for (const request of pending.values()) request.reject(error);
  };
  child.on('error', failed);
  child.on('exit', (code, signal) => failed(new Error(`Role tools process exited (${code ?? signal})`)));
  return { ready: ready.promise, exited, child, async close() {
    if (child.connected) child.disconnect();
    assert.deepEqual(await exited, [0, null]);
  }, call(tool, args) {
    const id = ++serial, request = Promise.withResolvers();
    pending.set(id, request);
    child.send({ id, tool, args }, error => { if (error) request.reject(error); });
    return request.promise;
  } };
}

function setup(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'role-tools-handoff-')));
  const runtime = fs.mkdtempSync(path.join(root, 'runtime-'));
  for (const name of ['project', 'workers', 'artifacts']) fs.mkdirSync(path.join(root, name));
  const peers = [], projectPath = path.join(root, 'project');
  initMemoryTestGit(projectPath);
  t.after(async () => {
    for (const peer of peers) if (peer.child.exitCode === null && peer.child.signalCode === null) peer.child.kill();
    await Promise.all(peers.map(peer => peer.exited));
    fs.rmSync(root, { recursive: true, force: true });
  });
  function pane({ projectId = randomUUID(), sessionKey = randomUUID(), controlAddress } = {}) {
    const bootstrap = path.join(runtime, `${projectId}.json`);
    const file = path.join(runtime, `lead-runs-${projectId}.json`);
    const controlCapability = randomUUID();
    write(bootstrap, { format: 'agentrix.bootstrap', version: 1, projectId, projectPath, sessionKey, controlAddress, controlCapability, pipeName: 'fixture' });
    fs.writeFileSync(bootstrap + '.mode', 'conductor\n', { mode: 0o600 });
    write(bootstrap + '.seats', { developer: { model: 'sonnet', effort: 'high' } });
    return { bootstrap, file, projectId, sessionKey, controlCapability };
  }
  async function peer({ bootstrap }, clock = Date.now(), ssh = false) {
    const process = startPeer(bootstrap, root, clock, ssh);
    peers.push(process);
    await process.ready;
    return process;
  }
  function finish(id, answer, endedAt = Date.now()) {
    const file = receipt(root, id), run = read(file);
    fs.writeFileSync(run.out, answer, { mode: 0o600 });
    write(file, { ...run, endedAt });
  }
  return { pane, peer, finish, root, projectPath };
}

async function toolIds(peer) {
  return (await peer.call('roles_status')).roles.map(run => run.id).sort();
}

function resign(file, sessionKey, edit) {
  const { mac, ...body } = read(file);
  edit(body);
  write(file, { ...body, mac: createHmac('sha256', sessionKey).update(JSON.stringify(body)).digest('hex') });
}

async function hiddenMenu(t, fx) {
  let registration;
  const control = createDispatchControl({ resolveRun: request => {
    const { address, ...expected } = registration;
    assert.deepEqual(request, expected);
    return { ...request, local: true, leadMode: 'terminal' };
  } });
  const { address } = await control.listen();
  t.after(() => control.close());
  const pane = fx.pane({ controlAddress: address });
  async function attach(id) {
    registration = { address, runId: id, projectId: pane.projectId, sessionKey: pane.sessionKey, capability: pane.controlCapability,
      agent: 'claude', cwd: fx.projectPath, allow: ['src/**'], readOnly: false };
    const ready = Promise.withResolvers(), finish = Promise.withResolvers(), answers = [];
    control.onRequest('terminal.run', async (_run, _payload, stream) => {
      stream.onControl(answer => { answers.push(answer); return { status: 'delivered' }; });
      ready.resolve();
      await finish.promise;
    });
    const worker = await connectDispatchControl(registration);
    t.after(() => { finish.resolve(); worker.close(); });
    void worker.request('terminal.run', {}).catch(() => {});
    await ready.promise;
    return answers;
  }
  return { pane, attach };
}

if (process.argv[2] === 'peer') makePeer(...process.argv.slice(3));
else {
  test('a live helper reloads the restored conversation endpoint and its end reaches the replacement inbox', async t => {
    const fx = setup(t), first = fx.pane(), thread = randomUUID(), id = randomUUID();
    const { bindRoleConversation } = require('../electron/features/agents/lead-runs.cjs');
    const { DispatchInbox } = require('../electron/features/agents/dispatch-inbox.cjs');
    const { eventSink } = require('../integration/dispatch-outbox.cjs');
    const open = (channel, apply) => new DispatchInbox({ directory: path.join(channel.root, 'events'), projectId: channel.projectId,
      sessionKey: channel.key, recover: true, apply });
    const old = bindRoleConversation(first.bootstrap, 'claude', thread), inbox = open(old, () => {});
    const send = eventSink(first.bootstrap, () => {}, 100, true);
    send({ type: 'dispatch-declared', id, helperPid: process.pid, agent: 'claude', role: '执行', title: 'Live',
      cwd: fx.projectPath, worktree: fx.projectPath, requested: { model: 'opus', effort: null, fast: false }, source: 'dispatch', at: Date.now() });
    await inbox.sweep();
    inbox.dispose();
    const replacement = path.join(fs.mkdtempSync(path.join(fx.root, 'runtime-')), path.basename(first.bootstrap));
    write(replacement, { ...read(first.bootstrap), sessionKey: randomUUID() });
    fs.rmSync(path.dirname(first.bootstrap), { recursive: true });
    const restored = bindRoleConversation(replacement, 'claude', thread), received = [], next = open(restored, event => received.push(event.type));
    t.after(() => next.dispose());
    await next.sweep();
    fs.rmSync(path.join(old.root, 'events', id), { recursive: true });
    send({ type: 'dispatch-end', id, model: 'opus', effort: null, fast: false, reason: 'exit', exitCode: 0,
      endedAt: Date.now(), outputTokens: null, activeMs: null });
    assert.equal(send.bootstrap.sessionKey, restored.sessionKey);
    await next.sweep();
    await next.sweep();
    assert.deepEqual(received, ['dispatch-declared', 'dispatch-end']);
  });

  test('a restarted lead reads its own durable handback without a manifest or artifacts', async t => {
    const fx = setup(t), first = fx.pane(), thread = randomUUID(), id = randomUUID();
    const { bindRoleConversation } = require('../electron/features/agents/lead-runs.cjs');
    const { openDispatchMemory } = require('../integration/dispatch.cjs');
    const channel = bindRoleConversation(first.bootstrap, 'codex', thread);
    const memory = openDispatchMemory(fx.projectPath);
    const runningId = randomUUID();
    try {
      memory.writer.createRun({ run_id: id, lead_id: channel.id, title: 'Long report', seat: 'developer', agent: 'codex' });
      memory.writer.finalizeRun({ run_id: id, end_reason: 'killed', stopped_by: 'owner', end_detail: 'Last message',
        answer_text: '全文\n' + 'x'.repeat(70000), answer_source: 'finish-role', needs_approval: [{ action: 'Publish', reason: 'Signed' }] });
      const run = memory.writer.createRun({ run_id: runningId, lead_id: channel.id, title: 'Finishing', seat: 'developer', agent: 'codex' });
      memory.writer.saveRunHandback({ run_id: runningId, task_id: run.task_id, calls: 1, answer: 'Saved while the helper is alive' });
    } finally { memory.close(); }
    const directory = fs.mkdtempSync(path.join(fx.root, 'runtime-')), file = path.join(directory, path.basename(first.bootstrap));
    write(file, { ...read(first.bootstrap), sessionKey: randomUUID() });
    const resumed = bindRoleConversation(file, 'codex', thread);
    assert.equal(resumed.id, channel.id);
    const tools = () => createRoleTools({ env: { AGENTRIX_BOOTSTRAP: file }, cwd: fx.projectPath, engine: assert.fail }).tools;
    const result = await tools().role_result({ id });
    const active = await tools().role_result({ id: runningId });
    assert.deepEqual([active.state, active.answer], ['running', 'Saved while the helper is alive']);
    assert.equal(result.answer, '全文\n' + 'x'.repeat(70000));
    assert.equal(result.stoppedBy, 'owner');
    assert.deepEqual(result.needsApproval, [{ action: 'Publish', reason: 'Signed' }]);
    bindRoleConversation(file, 'codex', randomUUID());
    await assert.rejects(tools().role_result({ id }), /No role run/);
    const other = fx.pane();
    bindRoleConversation(other.bootstrap, 'codex', thread);
    await assert.rejects(createRoleTools({ env: { AGENTRIX_BOOTSTRAP: other.bootstrap }, cwd: fx.projectPath, engine: assert.fail }).tools.role_result({ id }), /No role run/);
  });
  test('a replacement process can status, wait, read, answer and stop the old lead’s independent roles', { timeout }, async t => {
    const fx = setup(t), hidden = await hiddenMenu(t, fx), first = await fx.peer(hidden.pane);
    const { id } = await first.call('start_role', assignment('Build'));
    const menuRun = await first.call('start_role', assignment('Menu'));
    const answers = await hidden.attach(menuRun.id);
    await first.close();

    const second = await fx.peer(hidden.pane);
    const { roles } = await second.call('roles_status');
    assert.deepEqual(roles.map(run => run.id).sort(), [id, menuRun.id].sort());
    const { menu } = roles.find(run => run.id === menuRun.id);
    assert.equal((await second.call('answer_role', { id: menuRun.id, wait: menu.id, choice: 1 })).status, 'delivered');
    assert.deepEqual(answers, [{ type: 'answer-role', wait: menu.id, choice: 1 }]);

    const waiting = once(second.child, 'message'), result = second.call('wait_roles', { ids: [id], seconds: 60 });
    assert.deepEqual((await waiting)[0], { waiting: true });
    fx.finish(id, 'Answer from the detached role');
    second.child.send({ release: 'fresh' });
    assert.equal((await result)[0].state, 'ended');
    assert.equal((await second.call('role_result', { id })).answer, 'Answer from the detached role');
    assert.equal((await second.call('stop_role', { id: menuRun.id })).reason, 'killed');
    assert.equal(read(receipt(fx.root, menuRun.id)).stopReason, 'lead', 'the stop call carries the lead as its reason');
    await second.close();

    fs.unlinkSync(receipt(fx.root, id));
    const third = await fx.peer(hidden.pane);
    assert.equal((await third.call('role_result', { id })).answer, 'Answer from the detached role');
    if (process.platform !== 'win32') assert.equal(fs.statSync(hidden.pane.file).mode & 0o777, 0o600);
  });

  test('another pane and a fresh bootstrap session on the same pane cannot take over a role', { timeout }, async t => {
    const fx = setup(t), pane = fx.pane(), first = await fx.peer(pane);
    const { id } = await first.call('start_role', assignment('Private'));
    const other = fx.pane({ sessionKey: pane.sessionKey });
    fs.copyFileSync(pane.file, other.file);
    assert.deepEqual(await toolIds(await fx.peer(other)), []);

    const fresh = fx.pane({ projectId: pane.projectId }), second = await fx.peer(fresh);
    await assert.rejects(second.call('role_result', { id }), /No role run/);
    const replacement = await second.call('start_role', assignment('New conversation'));
    fx.finish(id, 'Old answer');
    await first.call('roles_status');
    assert.deepEqual(await toolIds(await fx.peer(fresh)), [replacement.id]);
  });

  test('damaged, unsupported and altered manifests are ignored and new launches can replace them', { timeout }, async t => {
    const fx = setup(t), pane = fx.pane(), first = await fx.peer(pane);
    const { id } = await first.call('start_role', assignment('Signed'));
    await first.close();
    const original = read(pane.file);
    for (const damage of [() => fs.writeFileSync(pane.file, '{'), () => resign(pane.file, pane.sessionKey, body => { body.version = 2; }),
      () => write(pane.file, { ...original, runs: original.runs.map(run => ({ ...run, title: 'Forged' })) })]) {
      write(pane.file, original);
      damage();
      const replacement = await fx.peer(pane);
      assert.deepEqual(await toolIds(replacement), []);
      await assert.rejects(replacement.call('stop_role', { id }), /No role run/);
      const next = await replacement.call('start_role', assignment('New role'));
      await replacement.close();
      assert.deepEqual(await toolIds(await fx.peer(pane)), [next.id]);
    }
  });

  test('a signed entry still needs a UUID, its own marker, and an answer path inside the isolated folder', { timeout }, async t => {
    const fx = setup(t), pane = fx.pane(), first = await fx.peer(pane);
    const roles = await Promise.all(['Valid', 'Wrong marker', 'Wrong path', 'Wrong id'].map(title => first.call('start_role', assignment(title))));
    await first.close();
    resign(pane.file, pane.sessionKey, ({ runs }) => {
      runs.find(run => run.id === roles[1].id).artifacts.token = randomUUID();
      runs.find(run => run.id === roles[2].id).out = pane.bootstrap;
      runs.find(run => run.id === roles[3].id).id = '../outside';
    });
    assert.deepEqual(await toolIds(await fx.peer(pane)), [roles[0].id]);
  });

  test('overlapping processes retain both launches and a delayed running observation cannot revive an ended role', { timeout }, async t => {
    const fx = setup(t), pane = fx.pane();
    const [first, second] = await Promise.all([fx.peer(pane), fx.peer(pane)]);
    const [a, b] = await Promise.all([first.call('start_role', assignment('First')), second.call('start_role', assignment('Second'))]);
    assert.deepEqual(await toolIds(second), [a.id, b.id].sort());
    const waiting = once(first.child, 'message'), stale = first.call('wait_roles', { ids: [a.id], seconds: 60 });
    assert.deepEqual((await waiting)[0], { waiting: true });
    fx.finish(a.id, 'Complete');
    assert.equal((await second.call('role_result', { id: a.id })).state, 'ended');
    fs.unlinkSync(receipt(fx.root, a.id));
    first.child.send({ release: 'stale' });
    await stale;
    const third = await fx.peer(pane);
    assert.deepEqual(await toolIds(third), [a.id, b.id].sort());
    assert.equal((await third.call('role_result', { id: a.id })).answer, 'Complete');
  });

  test('startup removes read results over 30 minutes old and retains unread and running roles', { timeout }, async t => {
    const fx = setup(t), pane = fx.pane(), now = Date.now(), first = await fx.peer(pane, now - retainedMs);
    const roles = await Promise.all(['Expired', 'Boundary', 'Running', 'Unread'].map(title => first.call('start_role', assignment(title))));
    fx.finish(roles[0].id, 'Expired result', now - retainedMs - 1);
    fx.finish(roles[1].id, 'Recent result', now - retainedMs);
    fx.finish(roles[3].id, 'Old unread result', now - retainedMs - 1);
    await first.call('roles_status');
    assert.equal((await first.call('role_result', { id: roles[0].id })).answer, 'Expired result');
    await first.close();
    const second = await fx.peer(pane, now);
    assert.deepEqual(await toolIds(second), [roles[1].id, roles[2].id, roles[3].id].sort());
    await assert.rejects(second.call('role_result', { id: roles[0].id }), /No role run/);
    assert.equal((await second.call('role_result', { id: roles[1].id })).answer, 'Recent result');
    assert.equal((await second.call('role_result', { id: roles[3].id })).answer, 'Old unread result');
    assert.deepEqual(read(pane.file).runs.map(run => run.id).sort(), [roles[1].id, roles[2].id].sort());
  });

  test('SSH processes keep their own in-memory roles and leave a local manifest alone', { timeout }, async t => {
    const fx = setup(t), pane = fx.pane(), local = await fx.peer(pane);
    const a = await local.call('start_role', assignment('Local'));
    const manifest = fs.readFileSync(pane.file, 'utf8');
    const remote = await fx.peer(pane, Date.now(), true);
    assert.deepEqual(await toolIds(remote), []);
    const b = await remote.call('start_role', assignment('SSH'));
    assert.deepEqual(await toolIds(remote), [b.id]);
    assert.equal(fs.readFileSync(pane.file, 'utf8'), manifest);
    assert.deepEqual(await toolIds(await fx.peer(pane)), [a.id]);
  });
}
