const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { createNativeHost } = require('../electron/features/native-session/host.cjs');
const { createRouter } = require('../electron/features/native-session/router.cjs');
const { createEventStream } = require('../electron/features/native-session/events.cjs');
const { CompletionWork } = require('../electron/completion-work.cjs');
const { createSwitchHost } = require('../electron/features/terminal/switch-host.cjs');
const { createTurnActivity } = require('../electron/features/terminal-events/turn-activity.cjs');
const { createRoleNotices } = require('../electron/features/terminal-events/role-notices.cjs');
const { bindRoleConversation, readLeadHandback, isNoticeText, leadRunRegistry, readLeadTurn } = require('../electron/features/agents/lead-runs.cjs');
const { createDispatchControl, requestControl } = require('../electron/features/agents/dispatch-control.cjs');
const { resolveRegistration } = require('../electron/features/agents/dispatch-registration.cjs');
const { createRoleTools } = require('../integration/role-tools.cjs');
const { readRoleResultFile } = require('../integration/role-artifacts.cjs');
const { openMemoryDb } = require('../electron/features/memory/db.cjs');
const { createMemoryWriter } = require('../electron/features/memory/write.cjs');
const { RoutingStore } = require('../electron/features/routing/store.cjs');
const { createTeamEdits } = require('../electron/features/routing/team-edit.cjs');
const { updateDispatchSeats } = require('../electron/features/terminal-events/bootstrap-file.cjs');
const { started, ended } = require('./helpers/dispatch-events.cjs');
const { waitFor } = require('../scripts/wait.mjs');

const risks = [{ kind: 'access', where: 'login', why: 'Changes permissions' }];
const write = (file, value) => fs.writeFileSync(file, JSON.stringify(value), { mode: 0o600 });
const seat = { model: 'sonnet', effort: 'high' };
const notice = text => text.startsWith('[Agentrix] Risk check ');
const reminders = h => h.sent.filter(text => text.includes('Risk check '));

// A real lead, signed launches, result files and durable delivery folder with a scripted provider and worker.
async function pane(t, readRoleReceipt) {
  const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-risk-')));
  const project = { id: 'project', kind: 'local', path: fs.mkdtempSync(path.join(directory, 'project-')) };
  let at = 10, stream, router, tools, s, file, sealing, fresh = ['inspect'];
  const sent = [], shown = [], arms = [], folders = new Map(), now = () => at;
  const resultFile = id => path.join(folders.get(id), 'result.json');
  function writeResult(id, value = risks) {
    if (folders.has(id)) write(resultFile(id), { format: 'agentrix.role-result', version: 1, runId: id,
      source: 'finish-role', at, calls: 1, answer: 'File answer', needsDecision: [], needsApproval: [], findings: [], ...(value && { risks: value }) });
  }
  const host = { directory, now, sessions: new Map(), randomUUID, report: assert.ifError, readRoleReceipt, runBatchCheck: async () => ({ command: 'npm test', exitCode: 0, ms: 1 }),
    store: { findTerminal: () => ({ project }), expectCompletion: (_, armed) => arms.push(armed) },
    routing: { seatsInfo: () => ({ conductor: true, fresh }) },
    readLeadHandback: (session, p, id) => readLeadHandback(session, p, id, {
      readStored: () => ({ state: 'ended', source: 'finish-role', answer: 'Saved answer', seat: 'build' }),
      readArtifact: readRoleResultFile,
    }),
    nativeSessions: { async send(id, runtime, message, source) {
      assert.equal(runtime, host.sessions.get(id).nativeRuntimeSessionId);
      assert.equal(source, 'system'); sent.push(message.text); return { status: 'consumed' };
    } },
  };
  const control = createDispatchControl({ async resolveRun(registration) {
    const result = await resolveRegistration({ ...host, locateTeam: async () => ({ status: 'outside_git' }) }, registration);
    if (result.lead) result.lead.waiveCheck = payload => host.waiveCheck(s, project, payload);
    return result;
  } });
  const { address } = await control.listen();
  t.after(async () => { control.close(); await router?.close(); s?.completionWork.reset(); host.discardRoleEnds('pane'); host.routing.close?.(); fs.rmSync(directory, { recursive: true, force: true }); });
  async function restart(thread = 'thread', source) {
    await router?.close();
    const bootstrapFile = path.join(fs.mkdtempSync(path.join(directory, 'runtime-')), 'pane.json');
    s = { terminalId: 'pane', sessionKey: randomUUID(), controlCapability: randomUUID(), agent: 'claude', nativeStructured: true, cliActive: true,
      projectId: project.id, leadScope: randomUUID(), promptQueue: {}, completionWork: new CompletionWork({ now }), calls: { calls: new Map() }, bootstrapFile };
    if (source) createSwitchHost(host).retainAgentState(s, source);
    write(bootstrapFile, { projectId: 'pane', projectPath: project.path, sessionKey: s.sessionKey, controlAddress: address, controlCapability: s.controlCapability });
    fs.writeFileSync(bootstrapFile + '.mode', 'conductor\n', { mode: 0o600 });
    write(bootstrapFile + '.seats', { build: seat, inspect: seat, other: seat, second: seat });
    const channel = bindRoleConversation(bootstrapFile, s.agent, thread, s.inheritedRoleDelivery);
    s.roleDeliveryId = channel.id;
    file = path.join(channel.root, 'risk-checks.json');
    host.sessions.set('pane', s);
    Object.assign(host, createRoleNotices(host), createNativeHost(host));
    tools = createRoleTools({ env: { AGENTRIX_BOOTSTRAP: bootstrapFile }, cwd: project.path, tempRoot: directory, now, projectFacts: () => '',
      async engine(args, { beforeLaunch, onEvent, onTiming, roleArtifacts }) {
        if (args[0] === 'wait') return args.slice(1, args.indexOf('--cwd')).forEach(id => { if (folders.has(id) && fs.existsSync(resultFile(id))) onEvent(ended(id)); });
        const id = randomUUID();
        folders.set(id, roleArtifacts.folder);
        await beforeLaunch(id); onTiming({ id, startedAt: ++at }); onEvent(started(id, 'claude'));
      } }).tools;
    router = createRouter({ settings: { get: () => ({}) }, now, codex: {}, emit: event => { if (event.itemId?.startsWith('notice:')) shown.push(event.payload.content.text); },
      resolveSpec: () => ({ terminalId: 'pane', projectId: project.id, agent: s.agent, owner: 'gui', cwd: project.path, bootstrapFile, sessionKey: s.sessionKey }),
      leadTurnEnded: (spec, id) => { sealing = host.leadTurnEnded(spec, id); },
      claude: { facts: () => [], usage: { summary: () => ({}) }, credentials: {}, create(spec, emit) {
        stream = createEventStream(spec, emit, now);
        return { async start() { stream.provider(thread); stream.publish('session.state', { state: 'idle' }); }, snapshot: stream.snapshot, async close() {},
          async send({ clientMessageId }) {
            stream.turn(randomUUID()); stream.publish('turn.started', { origin: 'user', clientMessageId }); return { status: 'consumed' };
          } };
      } } });
    s.nativeRuntimeSessionId = (await router.start('pane', { agent: s.agent })).runtimeSessionId;
    await host.resumeRoleBatches(s, project);
  }
  await restart();
  return { host, project, sent, shown, arms, restart, writeResult, resultFile, saveState: value => write(file, value),
    checkers: seats => { fresh = seats; }, get s() { return s; }, get tools() { return tools; }, state: () => JSON.parse(fs.readFileSync(file)),
    begin: (source = 'system') => router.send('pane', s.nativeRuntimeSessionId, { clientMessageId: randomUUID(), text: 'task' }, source),
    end(status = 'completed') { stream.publish('turn.completed', { status }); return sealing; },
    async launch(name = 'build', wakeAlone = true, { brief = 'Check all changes', readOnly = name === 'inspect', title = 'Task', allow = [randomUUID() + '.js'] } = {}) {
      return (await tools.start_role({ seat: name, title, brief, readOnly, wakeAlone, ...(!readOnly && { allow }) })).id;
    },
    finish(id, value, fields) {
      writeResult(id, value);
      return host.roleEnded(s, project, { type: 'dispatch-end', id, reason: 'exit', exitCode: 0, endedAt: ++at, ...fields });
    },
    async ownerRun() {
      const id = randomUUID();
      await leadRunRegistry(s.bootstrapFile, directory, new Map(), now).save([{ id, origin: 'owner', ownerMessageId: randomUUID(), cwd: project.path }]);
      return id;
    } };
}

test('a risk already read with role_result wakes an idle lead once and waits for a busy lead or role', async t => {
  for (const busy of ['none', 'lead', 'role']) {
    const h = await pane(t);
    await h.begin('owner');
    const id = await h.launch();
    h.writeResult(id);
    assert.deepEqual((await h.tools.role_result({ id })).risks, risks);
    if (busy !== 'lead') await h.end();
    if (busy === 'role') h.s.calls.calls.set('other', { dispatch: true });
    await h.finish(id);
    if (busy !== 'none') {
      assert.deepEqual(h.sent, []);
      if (busy === 'role') { h.s.calls.calls.clear(); await h.begin(); }
      await h.end();
    }
    await h.finish(id);
    assert.deepEqual([h.sent.length, h.sent.filter(notice).length, h.shown], [1, 1, []], busy);
  }
});

test('the last already-read role releases a reminder held for it even when its own result has no risks', async t => {
  const h = await pane(t);
  await h.begin('owner');
  const first = await h.launch(), last = await h.launch('other');
  for (const id of [first, last]) {
    h.writeResult(id, id === first ? risks : []);
    await h.tools.role_result({ id });
  }
  h.s.calls.calls.set(last, { dispatch: true });
  await h.end(); await h.finish(first);
  assert.deepEqual(h.sent, []);
  h.s.calls.calls.clear();
  await h.finish(last, []); await h.finish(last, []);
  assert.deepEqual(h.sent.map(text => notice(text) && text.includes(first)), [true]);
});

for (const alone of [true, false]) {
  test(`a ${alone ? 'single handback' : 'batch with a risk'} read while the pane goes away reaches the returning conversation once`, async t => {
    const h = await pane(t), { host, s } = h, ids = [], released = [], refused = [];
    host.dispatchRefused = packet => refused.push(packet);
    write(s.bootstrapFile + '.seats', { build: seat, other: seat, second: seat, third: seat });
    await h.begin('owner');
    for (const name of alone ? ['build'] : ['build', 'other', 'second', 'third']) ids.push(await h.launch(name, alone));
    await h.end();
    const read = host.readLeadHandback, reading = Promise.withResolvers(), resume = Promise.withResolvers();
    let count = 0;
    host.readLeadHandback = async (...args) => {
      const result = await read(...args);
      if (++count === (alone ? 1 : ids.length + 1)) { reading.resolve(); await resume.promise; }
      return result;
    };
    const sending = Promise.all(ids.map((id, index) => {
      h.writeResult(id, index ? [] : risks);
      return host.roleEnded(s, h.project, { id, reason: 'exit', needsDecision: alone }, replay => released.push(replay));
    }));
    await reading.promise;
    host.sessions.delete('pane');
    resume.resolve();
    await sending;
    assert.deepEqual([refused, released, h.sent], [[], [], []]);
    host.sessions.set('pane', s);
    await host.flushRoleEnds('pane');
    await h.begin(); // The scripted send acknowledges the input but does not start the summary turn itself.
    await host.resumeRoleBatches(s, h.project);
    await host.flushRoleEnds('pane');
    assert.deepEqual([released, h.sent.map(text => ids.every(id => text.includes(id)) && text.includes('Risk check ' + ids[0])), h.arms],
      [ids.map(() => false), [true], []]);
  });
}

for (const path of ['rejection', 'restoration', 'cancelled switch', 'session replacement']) {
  test(`a whole batch with a decision and a risk stays together after ${path}`, async t => {
    const h = await pane(t), { host, s, project } = h, ids = [], sent = [], released = [];
    const queued = path === 'rejection' || path === 'session replacement';
    write(s.bootstrapFile + '.seats', { build: seat, other: seat, third: seat, fourth: seat });
    await h.begin('owner');
    for (const name of ['build', 'other', 'third', 'fourth']) ids.push(await h.launch(name, false));
    await h.end();
    const decision = ids[queued ? 3 : 1], read = host.readLeadHandback, gate = Promise.withResolvers();
    host.readLeadHandback = async (...args) => {
      await gate.promise;
      const result = await read(...args);
      if (args[2] === decision) result.needsDecision = [{ question: 'Ready?', options: [{ label: 'Yes', effect: 'Proceed' }], recommendation: 'Yes' }];
      return result;
    };
    host.nativeSessions.send = async (_, runtime, message) => {
      sent.push(message);
      return { status: queued && sent.length === 1 ? 'queued' : 'consumed' };
    };
    const finish = (id, lead = s) => host.roleEnded(lead, project, { id, reason: 'exit', needsDecision: id === decision }, () => released.push(id));
    ids.forEach((id, index) => h.writeResult(id, index ? [] : risks));
    if (path === 'restoration') {
      const reads = ids.map(id => finish(id));
      host.sessions.delete('pane');
      gate.resolve();
      await Promise.all(reads);
      host.sessions.set('pane', s);
    } else {
      gate.resolve();
      if (!queued) host.nativeSessions.switchState = () => ({ phase: 'preparing' });
      for (const id of ids) await finish(id);
      host.nativeSessions.switchState = () => ({ phase: 'stable' });
    }
    if (queued) {
      const { clientMessageId } = sent[0];
      const receipt = status => host.roleInputEvent(s, { type: 'input.receipt', payload: { status, clientMessageId } });
      host.roleInputEvent(s, { type: 'turn.started', turnId: 'summary', payload: { clientMessageId, origin: 'automatic' } });
      if (path === 'rejection') receipt('rejected');
      else host.sessions.set('pane', { ...s, nativeRuntimeSessionId: 'next' });
      await finish(ids[0], host.sessions.get('pane'));
      receipt('consumed');
    } else await host.resumeRoleBatches(s, project);
    await host.flushRoleEnds('pane');
    await host.flushRoleEnds('pane');
    assert.deepEqual([sent.length, released.length, host.pendingRoleEnds('pane')], [path === 'rejection' ? 2 : 1, queued ? 5 : 4, undefined]);
    assert.ok(sent.every(({ text }) => ids.every(id => text.includes(`(${id})`)) && text.includes('Risk check ' + ids[0]) && text.includes('Decision: Ready?')));
  });
}

test('a mixed batch sends its unread result before the next turn can remind the lead about the read one', async t => {
  const h = await pane(t);
  await h.begin('owner');
  const read = await h.launch('build', false), unread = await h.launch('other', false);
  await h.finish(read); await h.finish(unread, []);
  await h.tools.role_result({ id: read });
  await h.end();
  assert.deepEqual(h.sent.map(text => text.includes(unread) && !text.includes(read)), [true]);
  await h.begin(); await h.end();
  assert.deepEqual(h.sent.filter(notice).map(text => text.includes(read)), [true]);
});

test('an unread check found in the batch receipts covers only the changes finished before it started', async t => {
  const receipts = new Map(), h = await pane(t, (_cwd, id) => receipts.get(id) ?? null);
  await h.begin('owner');
  const first = await h.launch('build', false);
  await h.finish(first);
  const check = await h.launch('inspect', false);
  h.writeResult(check, []);
  receipts.set(check, { startedAt: h.host.now(), endedAt: h.host.now(), ended: { agent: 'claude', reason: 'exit', exitCode: 0 } });
  const last = await h.launch('other', false);
  await h.finish(last); await h.end();
  assert.deepEqual(h.sent.map(text => [first, check, last].every(id => text.includes(id))), [true]);
  assert.deepEqual(h.sent[0].match(/Risk check [\w-]+/g), [`Risk check ${last}`]);
});

test('a reminder held until the lead can receive input expires when the change is waived', async t => {
  const h = await pane(t);
  await h.begin('owner');
  const id = await h.launch();
  await h.finish(id);
  h.host.nativeSessions.awaitingLeadInput = () => true;
  await h.end();
  await h.tools.waive_check({ runIds: [id], reason: 'Covered' });
  h.host.nativeSessions.awaitingLeadInput = () => false;
  await h.host.flushRoleEnds('pane');
  assert.deepEqual(h.sent.filter(notice), []);
});

for (const outcome of ['sent', 'failed']) {
  test(`a read result with a risk released after a hold never blocks later ends, its reminder ${outcome}`, async t => {
    const h = await pane(t), { host } = h, send = host.nativeSessions.send, reports = [];
    await h.begin('owner');
    const first = await h.launch(), second = await h.launch('other');
    h.writeResult(first);
    await h.tools.role_result({ id: first });
    await h.end();
    host.nativeSessions.awaitingLeadInput = () => true;
    await h.finish(first);
    assert.deepEqual([h.sent, host.pendingRoleEnds('pane').size], [[], 1]);
    host.nativeSessions.awaitingLeadInput = () => false;
    if (outcome === 'failed') {
      host.report = error => reports.push(error.message);
      host.nativeSessions.send = (...args) => { host.nativeSessions.send = send; throw new Error(args[2].text.slice(0, 21)); };
    }
    // Neither is awaited before the end arrives: both settle only with the flush, which used to wait for itself.
    const flushed = host.flushRoleEnds('pane');
    await waitFor(() => h.sent.some(notice) || reports.length);
    const told = h.finish(second, []);
    await waitFor(() => h.sent.some(text => text.includes(`(${second})`)));
    await Promise.all([flushed, told]);
    await host.flushRoleEnds('pane');
    // One that failed is reported and goes again with a later pass.
    assert.deepEqual([reminders(h).map(text => text.includes(first)), reports], [[true], outcome === 'sent' ? [] : ['[Agentrix] Risk check']]);
  });
}

test('a held reminder names the remaining risk after a partial waiver', async t => {
  const h = await pane(t);
  await h.begin('owner');
  const a = await h.launch(), b = await h.launch('other');
  await h.finish(a); await h.finish(b);
  h.host.nativeSessions.awaitingLeadInput = () => true;
  await h.end();
  await h.tools.waive_check({ runIds: [a], reason: 'Covered' });
  h.host.nativeSessions.awaitingLeadInput = () => false;
  await h.host.flushRoleEnds('pane');
  assert.deepEqual(h.sent.filter(notice).map(text => text.includes(b) && !text.includes(a)), [true]);
  await h.restart();
  await h.tools.waive_check({ runIds: [b], reason: 'Covered' });
  assert.deepEqual([h.sent.filter(notice).length, h.shown], [1, []]);
});

test('a held reminder follows a lead switch once and never goes to a new conversation in the pane', async t => {
  for (const same of [true, false]) {
    const h = await pane(t), { host, s } = h;
    await h.begin('owner');
    const id = await h.launch();
    await h.finish(id);
    host.nativeSessions.switchState = () => ({ phase: 'preparing', fromAgent: s.agent });
    await h.end();
    assert.deepEqual(h.sent.filter(notice), []);
    const next = { ...s, agent: 'codex', nativeRuntimeSessionId: randomUUID() };
    next.roleDeliveryId = bindRoleConversation(next.bootstrapFile, next.agent, 'next', same ? s.roleDeliveryId : undefined).id;
    host.sessions.set('pane', next);
    host.nativeSessions.switchState = () => ({ phase: 'stable' });
    await host.flushRoleEnds('pane'); await host.flushRoleEnds('pane');
    assert.deepEqual(h.sent.filter(notice).map(text => text.includes(id)), same ? [true] : []);
  }
});

test('a reminder refused during reconnect reaches the replacement session when it can take input', async t => {
  const h = await pane(t), { host, s } = h, send = host.nativeSessions.send;
  await h.begin('owner');
  const id = await h.launch();
  await h.finish(id);
  host.nativeSessions.send = async () => ({ status: 'rejected', reason: 'reconnecting' });
  await h.end();
  assert.deepEqual(h.sent.filter(notice), []);
  const { changed, settleLeadSwitch } = host.nativeRouterOptions();
  // Auto-reconnect replaces the session on the same launch, without rebinding the already open outbox.
  s.nativeSpec = { bootstrapFile: s.bootstrapFile, sessionKey: s.sessionKey };
  const next = { ...s, nativeRuntimeSessionId: randomUUID() };
  delete next.roleDeliveryId;
  host.structuredEvent = () => host.sessions.set('pane', next);
  changed('pane', { type: 'session.state', runtimeSessionId: next.nativeRuntimeSessionId, payload: { state: 'starting' } });
  // The router lifts the reconnect gate before it releases held notices.
  host.nativeSessions.send = send;
  await settleLeadSwitch('pane');
  assert.deepEqual(h.sent.filter(notice).map(text => text.includes(id)), [true]);
  await settleLeadSwitch('pane');
  assert.equal(h.sent.filter(notice).length, 1);
});

test('a new risk still pending when the warned change is covered gets one reminder and one warning of its own', async t => {
  for (const checking of [false, true]) {
    const h = await pane(t);
    await h.begin('owner');
    const a = await h.launch();
    await h.finish(a); await h.end(); await h.begin(); await h.end();
    await h.begin();
    const check = checking && await h.launch('inspect'), b = await h.launch('other');
    await h.finish(b);
    if (check) await h.finish(check, []);
    else await h.tools.waive_check({ runIds: [a], reason: 'Covered' });
    await h.end();
    assert.deepEqual([h.sent.filter(notice).map(text => text.includes(b)), h.shown.length], [[false, true], 1]);
    await h.begin(); await h.end(); await h.restart(); await h.begin(); await h.end();
    assert.deepEqual([h.sent.filter(notice).length, h.shown.length], [2, 2]);
  }
});

test('an unchecked notice followed by a successful check leaves a later change in that owner round due for its own check', async t => {
  const h = await pane(t);
  await h.begin('owner'); await h.finish(await h.launch()); await h.end();
  await h.begin(); await h.end();
  await h.begin(); await h.finish(await h.launch('inspect'), []);
  const later = await h.launch('other');
  await h.finish(later); await h.end(); await h.restart();
  assert.deepEqual([h.shown.length, h.sent.filter(notice).length, h.sent.at(-1).includes(later)], [1, 2, true]);
});

test('a check after an owner follow-up covers earlier changes in this conversation, including a late handback', async t => {
  for (const late of [false, true]) {
    const h = await pane(t);
    await h.begin('owner');
    const first = await h.launch(), endedAt = h.host.now();
    if (!late) await h.finish(first);
    await h.end(); await h.begin('owner');
    const check = await h.launch('inspect');
    await h.finish(check, []);
    if (late) await h.finish(first, risks, { endedAt });
    assert.deepEqual(h.state().rounds.flatMap(row => row.risks).map(item => item.checkedBy), [check]);
    const next = await h.launch('other');
    await h.finish(next); await h.end();
    assert.deepEqual([h.sent.filter(notice).at(-1)?.includes(next), h.shown, h.arms], [true, [], []]);
  }
});

test('a later fresh seat checks the same owner task, while a further high-risk change and a new owner task each ask again', async t => {
  const h = await pane(t);
  await h.begin('owner');
  const build = await h.launch('build', false);
  await h.finish(build, risks, { filesChangedCount: 1 });
  await h.end();
  assert.equal(h.sent.length, 1);
  assert.match(h.sent[0], /Saved answer[\s\S]+Risk check [^\n]+\.\n\n\[Agentrix\] Auto-check/);
  await h.begin();
  const check = await h.launch('inspect');
  await h.end();
  await h.finish(check, []);
  await h.begin(); await h.finish(await h.launch(), []); await h.end();
  assert.deepEqual(h.sent.filter(notice), []);
  for (const source of ['system', 'system', 'owner']) {
    const before = h.sent.filter(notice).length;
    await h.begin(source);
    const fix = await h.launch('other');
    await h.finish(fix); await h.end();
    assert.deepEqual([h.sent.filter(notice).length, h.sent.at(-1).includes(fix)], [before + 1, true]);
    await h.begin(); await h.tools.waive_check({ runIds: [fix], reason: 'Covered by its own test' }); await h.end();
    assert.deepEqual([h.sent.filter(notice).length, h.shown], [before + 1, []]);
  }
});

test('an older thread with an unchecked risk can be opened after upgrading on another thread', async t => {
  const h = await pane(t), id = randomUUID(), projectPath = fs.realpathSync.native(h.project.path);
  const channel = createHash('sha256').update(JSON.stringify(['pane', projectPath, 'claude', 'older'])).digest('hex');
  const root = path.join(h.host.directory, 'role-delivery', channel);
  fs.mkdirSync(root, { mode: 0o700 });
  const key = randomUUID();
  fs.writeFileSync(path.join(root, 'key'), key, { mode: 0o600 });
  write(path.join(root, 'endpoint.json'), { id: channel, key, projectId: 'pane', projectPath, sessionKey: randomUUID() });
  write(path.join(root, 'risk-checks.json'), { version: 1, rounds: [{ id: randomUUID(), risks: [{ id, endedAt: 1 }] }] });
  h.host.markRoleNotice('pane', { kind: 'finished', id });
  await h.restart('older');
  await h.restart('older');
  assert.deepEqual([h.s.roleDeliveryId, h.sent.filter(notice).map(text => text.includes(id))], [channel, [true]]);
});

test('taking over a busy lead keeps both thread aliases for its later risk reminder', async t => {
  const h = await pane(t), { s, host } = h;
  await h.begin('owner');
  const id = await h.launch();
  await h.finish(id);
  s.calls.calls.set('busy', { dispatch: true });
  await h.end();
  const next = { ...s, agent: 'codex', nativeRuntimeSessionId: randomUUID() };
  createSwitchHost(host).retainAgentState(next, s);
  next.roleDeliveryId = bindRoleConversation(next.bootstrapFile, next.agent, 'next', next.inheritedRoleDelivery).id;
  host.sessions.set('pane', next);
  await h.restart('other');
  await h.restart();
  await h.restart();
  assert.deepEqual([next.roleDeliveryId, h.s.roleDeliveryId, h.sent.filter(notice).map(text => text.includes(id))], [s.roleDeliveryId, s.roleDeliveryId, [true]]);
});

test('a batch reminder stays delivered after 512 signed single handbacks on another thread', async t => {
  const h = await pane(t), { host, project } = h;
  await h.begin('owner');
  const id = await h.launch('build', false);
  await h.finish(id);
  await h.end();
  await h.restart();
  assert.deepEqual(h.sent.filter(notice).map(text => text.includes(id)), [true]);
  await h.restart('other');
  const entries = Array.from({ length: 512 }, (_, i) => ({ id: randomUUID(), cwd: project.path, calledAt: i + 1, origin: 'lead', seat: 'other' }));
  await leadRunRegistry(h.s.bootstrapFile, host.directory, new Map(), host.now).save(entries);
  for (const run of entries) await h.finish(run.id, []);
  await h.restart();
  await h.restart();
  assert.deepEqual([entries.every(run => host.hasRoleNotice('pane', { id: run.id, kind: 'finished' })), h.sent.filter(notice).length], [true, 1]);
});

test('an early, failed or different-task check leaves one reminder, then one unchecked notice across restarts', async t => {
  const h = await pane(t);
  await h.begin('owner');
  const early = await h.launch('inspect'), build = await h.launch();
  await h.finish(build); await h.finish(early, []);
  h.s.calls.calls.set('running', { dispatch: true, done: false });
  await h.end();
  assert.equal(h.sent.some(notice), false);
  h.s.calls.calls.clear();
  await h.restart('other');
  await h.begin('owner'); await h.finish(await h.launch('inspect'), []); await h.end('interrupted');
  await h.restart();
  await h.begin(); await h.finish(await h.launch('inspect'), [], { reason: 'error', exitCode: 1 }); await h.end();
  assert.equal(h.sent.filter(notice).length, 1);
  await h.restart(); await h.begin(); await h.end(); await h.restart(); await h.begin(); await h.end();
  assert.deepEqual([h.sent.filter(notice).length, h.shown, h.arms], [1, ['高风险改动未经独立检查。'], []]);
});

test('waive_check records a nonblank reason once, refuses a foreign or owner run and survives a restart', async t => {
  const h = await pane(t);
  await h.begin('owner');
  const id = await h.launch(), owner = await h.ownerRun(), reason = 'Covered by the previous review'.padEnd(1000, 'x');
  await h.finish(id); await h.finish(owner);
  const raw = payload => requestControl(h.s.bootstrapFile, { cwd: h.project.path, leadControl: true }, 'risk.waive', payload);
  for (const args of [{ runIds: [], reason }, { runIds: [id], reason: '  ' }, { runIds: [id], reason, extra: 1 },
    { runIds: [id], reason: 'a'.repeat(1001) }, { runIds: Array(101).fill(id), reason }, { runIds: ['bad'], reason }]) {
    await assert.rejects(h.tools.waive_check(args), /Invalid waive_check/);
    await assert.rejects(raw(args), /unsupported_request/);
  }
  for (const other of [owner, randomUUID()]) assert.equal((await raw({ runIds: [other], reason })).available, false);
  h.s.cliActive = false;
  await assert.rejects(raw({ runIds: [id], reason }), error => error.category === 'dispatch.session_mismatch');
  h.s.cliActive = true;
  assert.equal(h.state().rounds[0].risks[0].reason, undefined);
  for (const runIds of [Array(100).fill(id), [id]]) assert.equal((await h.tools.waive_check({ runIds, reason })).available, true);
  await h.end(); await h.restart(); await h.begin(); await h.finish(await h.launch(), []); await h.end();
  assert.deepEqual([h.state().rounds[0].risks.map(item => item.reason), h.sent.filter(notice)], [[reason], []]);
  await h.restart('other');
  assert.equal((await raw({ runIds: [id], reason })).available, false);
});

test('interruption and failure leave the risk for the next normal turn without blocking its completion', async t => {
  for (const status of ['interrupted', 'failed']) {
    const h = await pane(t);
    await h.begin('owner'); await h.finish(await h.launch()); await h.end(status);
    assert.deepEqual([h.s.completionWork.state({ state: 'interrupted' }), h.sent.filter(notice)], ['interrupted', []]);
    await h.begin(); await h.end();
    assert.deepEqual([h.s.completionWork.state({ state: 'complete' }), h.sent.filter(notice).length], ['complete', 1]);
  }
});

test('resuming a conversation with a pending risk drops a legacy hold and leaves other pending inputs alone', async t => {
  const h = await pane(t);
  await h.begin('owner'); await h.finish(await h.launch()); await h.end();
  h.s.completionWork.notifications.add('agentrix-risk-check');
  h.s.completionWork.notifications.add('other');
  await h.restart('thread', h.s);
  assert.deepEqual([...h.s.completionWork.notifications], ['other']);
  h.s.completionWork.notifications.delete('other');
  await h.host.resumeRoleBatches(h.s, h.project);
  assert.deepEqual([h.s.completionWork.state({ state: 'complete' }), h.sent.filter(notice).length], ['complete', 1]);
});

test('an outstanding risk allows the card and its alert to complete at turn end, with no replay on waiver or check', async t => {
  for (const checking of [false, true]) {
    const h = await pane(t), { host, project, s } = h;
    await h.begin('owner');
    const build = await h.launch();
    await h.finish(build);
    const check = checking && await h.launch('inspect');
    await h.end();
    let alerts = 0;
    Object.assign(host.store, { complete: () => true, setRestore() {} });
    Object.assign(host, createTurnActivity(host), { notifyCompletion() { alerts++; }, summarizeTask: () => '', async scrubProjectSkills() {}, broadcast() {} });
    s.completionWork.changed = () => host.replayCompletion(project, s);
    host.applyActivity(project, s, { state: 'complete', updatedAt: host.now(), turnId: 'last', threadId: 'thread' });
    assert.deepEqual([s.codexActivity, alerts], ['complete', 1]);
    const answer = () => check ? h.finish(check, []) : h.tools.waive_check({ runIds: [build], reason: 'Covered' });
    await answer(); await answer();
    assert.deepEqual([s.codexActivity, alerts, h.arms], ['complete', 1, []]);
  }
});

test('a restart after a handback but before the turn ended sends the missing reminder once', async t => {
  const h = await pane(t);
  await h.begin('owner'); await h.finish(await h.launch());
  h.s.calls.calls.set('busy', { dispatch: true });
  await h.host.resumeRoleBatches(h.s, h.project);
  assert.equal(h.sent.some(notice), false);
  await h.restart(); await h.restart();
  assert.deepEqual([h.sent.filter(notice).length, h.state().rounds[0].risks[0].asked, h.state().wake], [1, true, undefined]);
});

test('a restart waits for the queued risk result to reach the lead before sending its reminder', async t => {
  const h = await pane(t), send = h.host.nativeSessions.send;
  await h.begin('owner');
  const id = await h.launch();
  h.host.nativeSessions.send = async () => ({ status: 'queued' });
  await h.finish(id); await h.end();
  h.host.nativeSessions.send = send;
  await h.restart();
  assert.deepEqual([h.sent, h.state().wake], [[], undefined]);
  await h.finish(id); await h.begin(); await h.end(); await h.restart();
  assert.deepEqual([h.sent.map(notice), h.sent.every(text => text.includes(id)), h.shown], [[false, true], true, []]);
});

test('the owner round of a turn without roles survives a restart, also over the empty record of 1.7.2', async t => {
  const h = await pane(t), rounds = [];
  for (const legacy of [true, false]) {
    if (legacy) h.saveState({ version: 1, rounds: [], current: randomUUID() });
    else await h.launch();
    await h.begin('owner');
    rounds.push(readLeadTurn(h.s.bootstrapFile).ownerRound);
    await h.end();
    await h.restart();
    assert.equal(h.state().current, rounds.at(-1), legacy ? 'an empty record' : 'a record with a role');
  }
  assert.notEqual(rounds[0], rounds[1]);
});

test('an automatic check after restart follows the newest signed owner round even before its handback arrives', async t => {
  const h = await pane(t);
  await h.begin('owner'); await h.finish(await h.launch(), []); await h.end();
  await h.begin('owner');
  const build = await h.launch(), endedAt = h.host.now();
  await h.end('interrupted'); await h.restart(); await h.begin();
  const check = await h.launch('inspect');
  await h.finish(check, []); await h.finish(build, risks, { endedAt });
  await h.end(); await h.begin(); await h.end();
  assert.deepEqual([h.state().rounds.flatMap(row => row.risks).map(risk => risk.checkedBy), h.sent.filter(notice), h.shown], [[check], [], []]);
});

test('one call waives the runs still open and names those settled before or unknown', async t => {
  const h = await pane(t), reason = 'Its own tests show it';
  await h.begin('owner');
  const settled = await h.launch(); await h.finish(settled);
  const check = await h.launch('inspect'); await h.finish(check, []);
  const open = await h.launch(); await h.finish(open);
  const raw = runIds => requestControl(h.s.bootstrapFile, { cwd: h.project.path, leadControl: true }, 'risk.waive', { runIds, reason });
  const unknown = randomUUID(), told = await raw([settled, unknown, open]);
  assert.deepEqual([told.available, told.runIds, told.notPending], [true, [open], [settled, unknown]]);
  assert.deepEqual(h.state().rounds.flatMap(round => round.risks).map(risk => [risk.id, risk.checkedBy, risk.reason]), [[settled, check, undefined], [open, undefined, reason]]);
  assert.equal((await raw([settled])).available, false);
});

test('a partial waiver or check cannot exempt a later high-risk handback in the same round', async t => {
  for (const checking of [false, true]) {
    const h = await pane(t), reason = 'Covered';
    await h.begin('owner');
    const a = await h.launch(), b = await h.launch('other');
    await h.finish(a);
    const check = checking && await h.launch('inspect');
    await h.finish(b);
    if (check) await h.finish(check, []);
    else await h.tools.waive_check({ runIds: [a], reason });
    const c = await h.launch();
    await h.finish(c);
    const round = h.state().rounds[0];
    assert.deepEqual(round.risks.map(item => item.id), [a, b, c]);
    await h.tools.waive_check({ runIds: [b, c], reason });
    await h.finish(await h.launch(), []); await h.end();
    assert.equal(h.state().rounds[0].risks.length, 3);
  }
});

test('a wake lost from the input queue at restart reaches the lead once', async t => {
  const h = await pane(t);
  await h.begin('owner'); await h.finish(await h.launch());
  const send = h.host.nativeSessions.send;
  h.host.nativeSessions.send = async () => ({ status: 'queued' });
  await h.end();
  h.host.nativeSessions.send = send;
  await h.restart(); await h.restart();
  assert.equal(h.sent.filter(notice).length, 1);
});

test('old results, nonzero exits and SSH stay unchanged, and wait and risk notices are internal', async t => {
  const h = await pane(t);
  await h.begin('owner');
  await h.finish(await h.launch(), null); await h.finish(await h.launch(), risks, { exitCode: 1 }); await h.end();
  h.project.kind = 'ssh';
  await h.finish(randomUUID());
  assert.equal(h.sent.some(text => text.includes('Risk check')), false);
  assert.equal(createRoleTools({ env: {}, ssh: true }).list().some(tool => tool.name === 'waive_check'), false);
  const text = `[Agentrix] Role wait ${randomUUID()}: no new output.\n[Agentrix] Risk check ${randomUUID()}: send a check role.`;
  assert.deepEqual([isNoticeText(text), isNoticeText('Question: ' + text), isNoticeText(text.slice(0, -1))], [true, false, false]);
});

// Five changes of five owner rounds that no reminder could follow while another member worked.
async function heldRounds(t) {
  const h = await pane(t), ids = [];
  h.s.calls.calls.set('busy', { dispatch: true });
  for (let i = 0; i < 5; i++) {
    await h.begin('owner');
    ids.push(await h.launch(i % 2 ? 'other' : 'build'));
    await h.finish(ids[i]); await h.end();
  }
  assert.deepEqual(h.sent.filter(notice), []);
  h.s.calls.calls.clear();
  return { h, ids };
}

test('reminders held back while members work go out as one that names every open run and who can check, then one warning', async t => {
  for (const path of ['turn end', 'resume']) for (const seats of [['inspect', 'other'], []]) {
    const { h, ids } = await heldRounds(t);
    h.checkers(seats);
    await h.tools.waive_check({ runIds: [ids[1]], reason: 'Covered' });
    if (path === 'resume') await h.host.resumeRoleBatches(h.s, h.project);
    else { await h.begin(); await h.end(); }
    const [text, ...rest] = h.sent.filter(notice);
    assert.deepEqual([rest, ids.map(id => text.includes(id)), isNoticeText(text)], [[], [true, false, true, true, true], true]);
    assert.match(text, seats.length ? /does not ask for, call waive_check .*Give the rest now, without waiting for other parts, to a readOnly check by inspect or other whose brief names their ids in full\./ : /no seat that checks: .*record another review with waive_check/);
    await h.host.resumeRoleBatches(h.s, h.project);
    assert.deepEqual([h.sent.filter(notice).length, h.shown], [1, []]);
    for (let i = 0; i < 3; i++) { await h.begin(); await h.end(); }
    await h.restart();
    assert.deepEqual([h.sent.filter(notice).length, h.shown.length], [1, 1], path);
  }
});

test('one check by a checking seat after the changes leaves no reminder, whatever freshness its launch recorded', async t => {
  const { h } = await heldRounds(t);
  write(h.s.bootstrapFile + '.seats', { build: seat, inspect: { ...seat, fresh: false }, other: seat });
  await h.begin(); await h.finish(await h.launch('inspect'), []); await h.end();
  await h.begin(); await h.end();
  assert.deepEqual([h.sent.filter(notice), h.shown], [[], []]);
});

test('a reminder confirms only the runs it named: one that joins while it is queued gets its own', async t => {
  const h = await pane(t), { host } = h, { send } = host.nativeSessions;
  await h.begin('owner');
  const first = await h.launch();
  await h.finish(first);
  let queued;
  host.nativeSessions.send = async (id, runtime, message) => { queued ??= message; return { status: 'queued' }; };
  await h.end();
  assert.ok(notice(queued.text) && queued.text.includes(first));
  host.nativeSessions.send = send;
  await h.begin();
  const second = await h.launch('other');
  await h.finish(second);
  host.roleInputEvent(h.s, { type: 'input.receipt', payload: { status: 'consumed', clientMessageId: queued.clientMessageId } });
  assert.deepEqual(h.state().rounds.flatMap(round => round.risks).map(risk => !!risk.asked), [true, false]);
  await h.end();
  assert.deepEqual([h.sent.filter(notice).map(text => text.includes(second)), h.shown], [[true], []]);
  await h.begin(); await h.end();
  assert.equal(h.shown.length, 1);
});

test('any successful run of a checking seat settles the earlier changes of others, never its own, and no other member of that team does', async t => {
  const h = await pane(t);
  await h.begin('owner');
  const first = await h.launch(), second = await h.launch('second');
  await h.finish(first); await h.finish(second);
  const rows = () => h.state().rounds.flatMap(round => round.risks).map(risk => [risk.id, risk.checkedBy]);
  await h.finish(await h.launch('other', true, { readOnly: true, brief: `Check ${first}` }), []);
  assert.deepEqual(rows(), [[first, undefined], [second, undefined]], 'the team has a seat that checks');
  const writer = await h.launch('inspect', true, { readOnly: false });
  await h.finish(writer);
  assert.deepEqual(rows(), [[first, writer], [second, writer], [writer, undefined]]);
  await h.end();
  assert.deepEqual(h.sent.filter(notice).map(text => [first, second, writer].map(id => text.includes(id))), [[false, false, true]]);
});

test('in a team without a checking seat a read-only run settles the runs its brief names in full', async t => {
  const h = await pane(t);
  h.checkers([]);
  await h.begin('owner');
  const early = await h.launch('other', true, { readOnly: true }), first = await h.launch(), second = await h.launch('second');
  await h.finish(first); await h.finish(second);
  const check = async (brief, fields, readOnly = true) => {
    await h.finish(await h.launch('other', true, { readOnly, brief }), [], fields);
    return h.state().rounds.flatMap(round => round.risks).map(risk => !!risk.checkedBy);
  };
  await h.finish(early, []);
  assert.deepEqual(await check(`Check ${first}`, {}, false), [false, false], 'a writer');
  assert.deepEqual(await check(`Check the login change ${first.slice(0, 8)}`), [false, false], 'no full id');
  assert.deepEqual(await check(`Check ${first}`, { reason: 'error', exitCode: 1 }), [false, false], 'failed');
  assert.deepEqual(await check(`Check ${first}`), [true, false], 'the named run only');
});

test('a read-only run that names a change settles it although that change hands back later, but not one that ended after its start', async t => {
  const h = await pane(t);
  h.checkers([]);
  await h.begin('owner');
  const late = await h.launch(), endedAt = h.host.now(), running = await h.launch('second');
  await h.finish(await h.launch('other', true, { readOnly: true, brief: `Check ${late} and ${running}` }), []);
  await h.finish(late, risks, { endedAt }); await h.finish(running);
  assert.deepEqual(h.state().rounds.flatMap(round => round.risks).map(risk => [risk.id, !!risk.checkedBy]), [[late, true], [running, false]]);
});

test('what a read-only run lists in risks opens no entry while a writer changes files, and the writer opens its own', async t => {
  for (const name of ['inspect', 'other']) for (const filesChangedCount of [undefined, 0, 2, null]) {
    const h = await pane(t), label = `${name} ${filesChangedCount}`;
    await h.begin('owner');
    const writer = await h.launch(), tester = await h.launch(name, true, { readOnly: true });
    await h.finish(tester, risks, { filesChangedCount });
    assert.deepEqual([h.sent.length, reminders(h)], [1, []], label);
    await h.finish(writer, risks, { filesChangedCount });
    await h.end();
    assert.deepEqual(h.state().rounds.flatMap(round => round.risks).map(risk => risk.id), [writer], label);
    assert.deepEqual(h.sent.filter(notice).map(text => [text.includes(writer), text.includes(tester)]), [[true, false]], label);
  }
});

test('a record of 1.7.3 counts every run of a reminded round as asked, a warned one as warned, and reminds of the others', async t => {
  for (const pending of [false, true]) {
    const h = await pane(t), ids = Array.from({ length: 5 }, () => randomUUID()), risk = id => ({ id, endedAt: 1, sent: true });
    await h.begin('owner'); await h.launch(); await h.end('interrupted');
    h.saveState({ version: 1, rounds: [
      { id: randomUUID(), risks: ids.slice(0, 2).map(risk), wake: { key: 'risk-' + ids[0], sent: true, warnedCount: 1 }, warned: true },
      { id: randomUUID(), risks: ids.slice(2, 4).map(risk), wake: { key: 'risk-' + ids[2], sent: true } },
      ...(pending ? [{ id: randomUUID(), risks: [risk(ids[4])], wake: { key: 'risk-' + ids[4] } }] : [])] });
    await h.host.resumeRoleBatches(h.s, h.project);
    assert.deepEqual(h.sent.map(text => ids.map(id => text.includes(id))), pending ? [[false, false, false, false, true]] : []);
    for (let i = 0; i < 3; i++) { await h.begin(); await h.end(); }
    const rows = h.state().rounds.flatMap(round => round.risks);
    assert.deepEqual([h.sent.length, h.shown.length, rows.every(row => row.asked && row.warned)], [pending ? 1 : 0, 1, true]);
  }
});

test('a refused reminder never silences the open changes after it, across a restart and a waiver', async t => {
  for (const between of ['nothing', 'restart', 'waiver']) {
    const h = await pane(t), { host } = h, { send } = host.nativeSessions;
    let answered;
    const answer = status => {
      host.nativeSessions.send = async (...args) => { host.nativeSessions.send = send; answered = args[2]; return { status }; };
    };
    await h.begin('owner');
    const a = await h.launch();
    await h.finish(a);
    answer('rejected'); await h.end();
    await h.begin();
    const b = await h.launch('other');
    h.s.calls.calls.set(b, { dispatch: true });
    await h.end();
    h.s.calls.calls.clear();
    answer('queued'); await h.finish(b);
    const handback = answered;
    if (between === 'waiver') await h.tools.waive_check({ runIds: [a], reason: 'Covered' });
    await h.begin('owner');
    const c = await h.launch('second');
    await h.finish(c); await h.end();
    const open = between === 'waiver' ? [b, c] : [a, b, c], asked = () => h.state().rounds.flatMap(round => round.risks).filter(risk => risk.asked).map(risk => risk.id);
    // The round of A and B waits for B's handback, so the text names C alone and only C counts as asked.
    assert.deepEqual([h.sent.filter(notice).map(text => [a, b, c].filter(id => text.includes(id))), asked()], [[[c]], [c]], between);
    if (between === 'restart') { await h.restart(); await h.finish(b); }
    else host.roleInputEvent(h.s, { type: 'input.receipt', payload: { status: 'consumed', clientMessageId: handback.clientMessageId } });
    for (let i = 0; i < 4; i++) { await h.begin(i % 2 ? 'owner' : 'system'); await h.end(); }
    await h.restart(); await h.begin(); await h.end();
    assert.deepEqual([h.sent.filter(notice).slice(1).map(text => [a, b, c].filter(id => text.includes(id))), asked(), h.shown.length], [[open.slice(0, -1)], open, 1], between);
    const d = await h.launch();
    await h.finish(d);
    for (let i = 0; i < 3; i++) { await h.begin(); await h.end(); }
    assert.deepEqual([h.sent.filter(notice).length, h.sent.filter(notice).at(-1).includes(d), h.shown.length], [3, true, 2], between);
  }
});

// Three parts handed back with a risk, and what one check with this brief settles of them.
const PARTS = { store: ['Store: atomic commit', ['src/store/**', 'test/store.test.js']], engine: ['Engine: dispatch', ['src/hub.js', 'src/delivery/**', 'test/engine.test.js']],
  breaker: ['端点保护：状态机', ['src/delivery/breaker.js', 'test/breaker.test.js']] };
async function parts(t) {
  const h = await pane(t), ids = {};
  await h.begin('owner');
  for (const [i, [name, [title, allow]]] of Object.entries(PARTS).entries()) {
    await h.finish(ids[name] = await h.launch(['build', 'other', 'second'][i], true, { title, allow }));
  }
  const open = () => Object.keys(ids).filter(name => !h.state().rounds.flatMap(round => round.risks).find(risk => risk.id === ids[name]).checkedBy);
  return { h, ids, open, check: async brief => { await h.finish(await h.launch('inspect', true, { brief }), []); return open(); } };
}

test('a check settles only the changes its brief ties it to, and none when it does not say', async t => {
  for (const [brief, left] of [
    [ids => `Check run ${ids.store} for data loss. The engine is in src/hub.js.`, ['engine', 'breaker']],
    [ids => `Check the login. Run ${ids.store} was already checked, skip it.`, ['store', 'engine', 'breaker']],
    ['Check only src/store/** and test/store.test.js. Do not review other files.', ['engine', 'breaker']],
    ['只审 src/store/** 这次改动，不做全量重跑，不看仍在并行改写的 src/hub.js 与 src/delivery/**。只报阻断问题。', ['engine', 'breaker']],
    ['Audit only src/hub.js, src/delivery/** (except breaker.js, already checked), src/intake/accept.js. Report blocking problems only.', ['store', 'breaker']],
    ['Audit src/{hub,index}.js: hub order. src/store/file.js is mid-rewrite by a peer: do not review it.', ['store', 'breaker']],
    ['Check only the Store part.', ['engine', 'breaker']],
    ['只检查端点保护的状态切换。', ['store', 'engine']],
    ['Check everything except src/store/**.', ['store']],
    ['审查全部改动。引擎在 src/hub.js。', []],
    ['Check all changes except src/store/**.', ['store']],
    ['Check the rewrite for lost data. Settings are read in src/hub.js.', ['store', 'engine', 'breaker']],
    ['Check only src/http/** and docs/notes.md.', ['store', 'engine', 'breaker']],
    ['Check everything in src/http/**.', ['store', 'engine', 'breaker']],
    ['Check that accept/runDue keep their order.', ['store', 'engine', 'breaker']],
  ]) {
    const { ids, check } = await parts(t);
    assert.deepEqual(await check(typeof brief === 'string' ? brief : brief(ids)), left, String(brief));
  }
});

test('checks side by side add up, one that repeats a part settles no other, and what none was asked about gets the one reminder', async t => {
  const { h, ids, open, check } = await parts(t);
  const store = await h.launch('inspect', true, { brief: 'Check only src/store/**.' }), again = await h.launch('inspect', true, { brief: `Check run ${ids.store} for crashes.` });
  const breaker = await h.launch('inspect', true, { brief: '只检查端点保护的状态切换。' });
  await h.finish(breaker, []);
  assert.deepEqual(open(), ['store', 'engine']);
  await h.finish(store, []); await h.finish(again, []);
  // A second notice of the same check whose folder is gone does not widen what it was asked.
  fs.rmSync(path.join(path.dirname(h.resultFile(again)), 'brief.md'));
  await h.finish(again, []);
  assert.deepEqual(open(), ['engine']);
  await h.end();
  assert.deepEqual(h.sent.filter(notice).map(text => Object.keys(ids).filter(name => text.includes(ids[name]))), [['engine']]);
  await h.restart(); await h.begin();
  assert.deepEqual(await check('Check all changes'), []);
  await h.end();
  assert.deepEqual([h.sent.filter(notice).length, h.shown], [1, []]);
});

test('a check settles a change it was asked about that hands back later, but not one from a record that kept no files', async t => {
  const { h, ids, open, check } = await parts(t);
  const late = await h.launch('build', true, { allow: ['src/http/**'] }), endedAt = h.host.now(), old = randomUUID();
  const state = h.state();
  state.rounds[0].risks.push({ id: old, endedAt: 1, sent: true });
  h.saveState(state);
  assert.deepEqual(await check('Check only src/http/**.'), ['store', 'engine', 'breaker']);
  await h.finish(late, risks, { endedAt });
  assert.deepEqual(h.state().rounds.flatMap(round => round.risks).filter(risk => risk.checkedBy).map(risk => risk.id), [late]);
  await h.tools.waive_check({ runIds: [...Object.values(ids), old], reason: 'Covered' });
  assert.deepEqual(open().length, 3);
  await h.end();
  assert.deepEqual(h.sent.filter(notice), []);
});

test('a check that cannot be tied to the open changes brings one more reminder, never a third; one told of other files brings none', async t => {
  for (const [brief, more] of [['Check', 1], ['Check only src/http/**.', 0]]) {
    const { h, ids, open, check } = await parts(t), turn = async () => { await h.begin(); await h.end(); };
    await h.end();
    await turn(); await turn();
    assert.deepEqual([h.sent.filter(notice).length, h.shown.length], [1, 1], brief);
    for (let i = 0; i < 3; i++) {
      await h.begin();
      assert.equal((await check(brief)).length, 3, brief);
      await h.end(); await turn();
      await h.restart();
      assert.deepEqual([h.sent.filter(notice).length, h.shown.length], [1 + more, 1], `${brief} ${i}`);
    }
    assert.ok(Object.values(ids).every(id => h.sent.filter(notice).at(-1).includes(id)));
    await h.begin();
    assert.deepEqual(await check(`Check ${Object.values(ids).join(', ')}`), [], 'open until a check names them');
    assert.deepEqual(open(), []);
  }
});

test('a record of 1.7.6 still reads: what its checks settled stays settled, and its check of no named runs settles nothing more', async t => {
  const { h, ids } = await parts(t), state = h.state(), [round] = state.rounds, done = randomUUID();
  round.risks.push({ id: done, endedAt: 1, sent: true, checkedBy: 'old' });
  round.check = { id: 'old', startedAt: h.host.now() + 100, endedAt: h.host.now() + 100 };
  h.saveState(state);
  await h.finish(await h.launch('inspect', true, { brief: 'Check only src/store/**.' }), []);
  assert.deepEqual(h.state().rounds[0].risks.map(risk => [risk.id, risk.checkedBy === 'old', !!risk.checkedBy]),
    [[ids.store, false, true], [ids.engine, false, false], [ids.breaker, false, false], [done, true, true]]);
});

test('a check started with depends_on settles the runs of those tasks', async t => {
  const { h, ids, open } = await parts(t), dir = path.join(h.project.path, '.agentrix');
  fs.mkdirSync(dir);
  const check = await h.launch('inspect', true, { brief: 'Check for lost data.' }), db = openMemoryDb(path.join(dir, 'memory.db'));
  assert.equal(db.available, true, db.reason);
  const writer = createMemoryWriter(db), run = (id, depends_on) => writer.createRun({ run_id: id, title: 'Task', brief_text: 'Task', seat: 'build', agent: 'claude', depends_on });
  run(ids.store);
  writer.finalizeRun({ run_id: ids.store, reason: 'exit', exit_code: 0, answer_text: 'Done', answer_source: 'finish-role' });
  run(check, [ids.store]);
  db.close();
  await h.finish(check, []);
  assert.deepEqual(open(), ['engine', 'breaker']);
});

test('a damaged round or named check of the record is skipped and the other changes are still reminded about', async t => {
  for (const damaged of [{ id: 'x' }, null, { id: 'x', risks: [null] }]) {
    const h = await pane(t);
    await h.begin('owner');
    const id = await h.launch();
    await h.finish(id);
    h.saveState({ ...h.state(), named: [null], rounds: [damaged, ...h.state().rounds] });
    await h.end();
    assert.deepEqual([h.sent.filter(notice).map(text => text.includes(id)), h.state().rounds.at(-1).risks[0].asked], [[true], true]);
    await h.begin(); await h.end();
    assert.equal(h.shown.length, 1);
  }
});

// The pane's lead with a real team and edit_team behind it, whose pending checks come from the conversation's own record.
async function team(t) {
  const h = await pane(t), { host, project } = h, dataDir = path.join(host.directory, 'profile'), errors = [];
  const store = host.routing = new RoutingStore({ dataDir, guideFile: require.resolve('../resources/routing/model-routing.md'), getProjects: () => [project],
    getAgents: () => ({ claude: { installed: true }, codex: { installed: true } }), report: assert.ifError, changed() {} });
  const roles = { developer: { ...seat, enabled: true }, qa: { ...seat, enabled: true },
    'x-role-1': { ...seat, name: '翻译', definition: { description: 'Translate.', access: 'scoped' }, enabled: true } };
  assert.equal(store.setRouting('project', project.id, { conductor: true, roles }, store.seatsInfo(project.id).routing.digest).ok, true);
  const seats = () => updateDispatchSeats(h.s.bootstrapFile, store.dispatchSeats(project.id));
  const edits = createTeamEdits({ dataDir, routing: () => store, calls: () => [], pendingChecks: id => host.pendingChecks(id), report: error => errors.push(error),
    decisions: { stand() {}, clear() {} }, sessionOf: id => host.sessions.get(id), wakeLead() {},
    rooms: { teamOrigin: () => ({ segmentId: 's', speaker: { kind: 'agent', role: 'lead' } }), teamHolds: () => true, teamChange: async () => true } });
  seats();
  await h.begin('owner');
  return { h, errors, edit: (action, role) => edits.edit(h.s, project, { action, role }),
    async restart() { await h.restart(); seats(); },
    async run(name, value, options) {
      const id = await h.launch(name, true, options);
      await h.finish(id, value);
      await h.tools.role_result({ id });
      return id;
    } };
}

test('a member whose handback waits for its risk check is neither switched off nor removed; its check or a waiver frees it, also after a restart', async t => {
  for (const settled of ['check', 'waiver']) for (const again of [false, true]) {
    const { h, edit, restart, run } = await team(t), first = await h.launch('x-role-1'), id = await run('x-role-1');
    assert.equal(h.state().rounds[0].risks[0].seat, 'x-role-1#2', 'a copy at work beside the first');
    await h.finish(first, []);
    await h.tools.role_result({ id: first });
    if (again) await restart();
    for (const action of ['disable', 'remove']) assert.match((await edit(action, 'x-role-1')).refused, new RegExp(`risk check of what x-role-1 .*${id}.*waive_check`));
    assert.match((await edit('disable', 'qa')).refused, /last role that checks/);
    if (settled === 'check') await run('qa', [], { readOnly: true });
    else assert.equal((await h.tools.waive_check({ runIds: [id], reason: 'Covered' })).available, true);
    if (again) await restart();
    for (const [action, role] of [['disable', 'x-role-1'], ['remove', 'x-role-1'], ['disable', 'qa']]) assert.equal((await edit(action, role)).state, 'done', `${settled} ${action}`);
  }
});

test('a pending check of a record without seats holds back every member until it is waived, and one of another project none', async t => {
  const { h, edit, run } = await team(t), id = await run('x-role-1'), state = h.state();
  delete state.rounds[0].risks[0].seat;
  h.saveState(state);
  assert.deepEqual([h.host.pendingChecks('project'), h.host.pendingChecks('other')], [[{ id, seat: null }], []]);
  assert.match((await edit('disable', 'developer')).refused, new RegExp(id));
  await h.tools.waive_check({ runIds: [id], reason: 'Covered' });
  assert.equal((await edit('disable', 'developer')).state, 'done');
});

test('a damaged or unreadable risk record refuses to switch off or remove in words and is left as it is', async t => {
  const { h, errors, edit, run } = await team(t);
  await run('x-role-1');
  const good = h.state();
  for (const damaged of ['text', { version: 1 }, { ...good, rounds: [{ id: 'x' }, ...good.rounds] }]) {
    h.saveState(damaged);
    for (const action of ['disable', 'remove']) assert.match((await edit(action, 'x-role-1')).refused, /risk checks cannot be read now\. Nothing was changed/);
    assert.deepEqual(h.state(), damaged);
  }
  h.saveState(good);
  const { readFileSync } = fs;
  t.mock.method(fs, 'readFileSync', (file, ...rest) => {
    if (String(file).endsWith('risk-checks.json')) throw Object.assign(new Error('locked'), { code: 'EACCES' });
    return readFileSync(file, ...rest);
  });
  assert.match((await edit('disable', 'x-role-1')).refused, /risk checks cannot be read now/);
  assert.equal(errors.length, 7);
});
