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
const { started, ended } = require('./helpers/dispatch-events.cjs');
const { waitFor } = require('../scripts/wait.mjs');

const risks = [{ kind: 'access', where: 'login', why: 'Changes permissions' }];
const write = (file, value) => fs.writeFileSync(file, JSON.stringify(value), { mode: 0o600 });
const seat = { model: 'sonnet', effort: 'high' };
const notice = text => text.startsWith('[Agentrix] Risk check ');
const reminders = h => h.sent.filter(text => text.includes('Risk check '));
const outward = [{ kind: 'outward', where: 'src/mail.js', why: 'Sends mail' }];
const lock = [{ kind: 'concurrency', where: 'src/lock.js', why: 'Adds a lock' }];
const exited = (count, state = count ? 'changed' : 'ok') => ({ agent: 'claude', reason: 'exit', exitCode: 0, scope: { state, count, files: [] } });
const passing = { ran: [{ command: 'node --test', result: 'pass', note: '' }], unverified: [] };

// A real lead, signed launches, result files and durable delivery folder with a scripted provider and worker.
async function pane(t, readRoleReceipt) {
  const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-risk-')));
  const project = { id: 'project', kind: 'local', path: fs.mkdtempSync(path.join(directory, 'project-')) };
  let at = 10, stream, router, tools, s, file, sealing;
  const tests = { exitCode: 0, runs: 0 }, sent = [], shown = [], arms = [], folders = new Map(), reported = new Map(), now = () => at;
  const resultFile = id => path.join(folders.get(id), 'result.json');
  function writeResult(id, value = risks, verification) {
    reported.set(id, verification);
    if (folders.has(id)) write(resultFile(id), { format: 'agentrix.role-result', version: 1, runId: id,
      source: 'finish-role', at, calls: 1, answer: 'File answer', needsDecision: [], needsApproval: [], findings: [], ...(value && { risks: value }), ...(verification && { verification }) });
  }
  const host = { directory, now, sessions: new Map(), randomUUID, report: assert.ifError, readRoleReceipt, runBatchCheck: async () => { tests.runs++; return tests.exitCode === undefined ? null : { command: 'npm test', exitCode: tests.exitCode, ms: 1 }; },
    store: { findTerminal: () => ({ project }), expectCompletion: (_, armed) => arms.push(armed) },
    routing: { seatsInfo: () => ({ conductor: true, fresh: tests.fresh ?? ['inspect'] }) },
    readLeadHandback: (session, p, id) => readLeadHandback(session, p, id, {
      readStored: (_, { id }) => ({ state: 'ended', source: 'finish-role', answer: 'Saved answer', seat: 'build', verification: reported.get(id), needsApproval: tests.approval }),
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
  t.after(async () => { control.close(); await router?.close(); s?.completionWork.reset(); host.discardRoleEnds('pane'); fs.rmSync(directory, { recursive: true, force: true }); });
  async function restart(thread = 'thread', source) {
    await router?.close();
    const bootstrapFile = path.join(fs.mkdtempSync(path.join(directory, 'runtime-')), 'pane.json');
    s = { terminalId: 'pane', sessionKey: randomUUID(), controlCapability: randomUUID(), agent: 'claude', nativeStructured: true, cliActive: true,
      projectId: project.id, leadScope: randomUUID(), promptQueue: {}, completionWork: new CompletionWork({ now }), calls: { calls: new Map() }, bootstrapFile };
    if (source) createSwitchHost(host).retainAgentState(s, source);
    write(bootstrapFile, { projectId: 'pane', projectPath: project.path, sessionKey: s.sessionKey, controlAddress: address, controlCapability: s.controlCapability });
    fs.writeFileSync(bootstrapFile + '.mode', 'conductor\n', { mode: 0o600 });
    write(bootstrapFile + '.seats', { build: seat, inspect: seat, other: seat });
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
        const task = args.indexOf('--task-id');
        await beforeLaunch(id);
        onTiming({ id, startedAt: ++at }); onEvent(started(id, 'claude', task > 0 ? { taskId: args[task + 1] } : {}));
      } }).tools;
    router = createRouter({ settings: { get: () => ({}) }, now, codex: {}, emit: event => { if (!event.replay) host.roleInputEvent(s, event); if (event.itemId?.startsWith('notice:')) shown.push(event.payload.content.text); },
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
  return { host, project, tests, sent, shown, arms, restart, writeResult, saveState: value => write(file, value), get s() { return s; }, get tools() { return tools; }, state: () => JSON.parse(fs.readFileSync(file)),
    begin: (source = 'system') => router.send('pane', s.nativeRuntimeSessionId, { clientMessageId: randomUUID(), text: 'task' }, source),
    // The lead confirms a notice only when the turn it started ends.
    confirmAtTurnEnd() {
      host.nativeSessions.send = async (_id, runtime, message) => {
        sent.push(message.text); await router.send('pane', runtime, message, 'system'); return { status: 'delivered' };
      };
    },
    end(status = 'completed') { stream.publish('turn.completed', { status }); return sealing; },
    async launch(name = 'build', wakeAlone = true, allow, fields) {
      return (await tools.start_role({ seat: name, title: 'Task', brief: 'Check', ...(allow ? { allow } : { readOnly: true }), wakeAlone, ...fields })).id;
    },
    check(...ids) { return this.launch('inspect', true, undefined, { brief: `Check runs ${ids.join(', ')}.` }); },
    finish(id, value, fields, verification) {
      writeResult(id, value, verification);
      return host.roleEnded(s, project, { type: 'dispatch-end', id, reason: 'exit', exitCode: 0, endedAt: ++at, ...fields });
    },
    async ownerRun() {
      const id = randomUUID();
      await leadRunRegistry(s.bootstrapFile, directory, new Map(), now).save([{ id, origin: 'owner', ownerMessageId: randomUUID(), cwd: project.path }]);
      return id;
    } };
}

test('a risk already read with role_result wakes an idle lead once, whatever else runs, and waits for a busy lead', async t => {
  for (const busy of ['none', 'lead', 'role']) {
    const h = await pane(t);
    await h.begin('owner');
    const id = await h.launch();
    h.writeResult(id);
    assert.deepEqual((await h.tools.role_result({ id })).risks, risks);
    if (busy !== 'lead') await h.end();
    if (busy === 'role') h.s.calls.calls.set('other', { dispatch: true });
    await h.finish(id);
    if (busy === 'lead') { assert.deepEqual(h.sent, []); await h.end(); }
    await h.finish(id);
    assert.deepEqual([h.sent.length, h.sent.filter(notice).length, h.shown], [1, 1, []], busy);
  }
});

test('an already-read role with a risk brings its reminder while another runs, and that one adds none', async t => {
  const h = await pane(t);
  await h.begin('owner');
  const first = await h.launch(), last = await h.launch('other');
  for (const id of [first, last]) {
    h.writeResult(id, id === first ? risks : []);
    await h.tools.role_result({ id });
  }
  h.s.calls.calls.set(last, { dispatch: true });
  await h.end(); await h.finish(first);
  assert.equal(h.sent.length, 1);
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

test('a mixed batch sends its unread result with the one reminder that names the read one', async t => {
  const h = await pane(t);
  await h.begin('owner');
  const read = await h.launch('build', false), unread = await h.launch('other', false);
  await h.finish(read); await h.finish(unread, []);
  await h.tools.role_result({ id: read });
  await h.end();
  assert.deepEqual(h.sent.map(text => text.includes(`(${unread})`) && text.includes(`Risk check ${read}`)), [true]);
  await h.begin(); await h.end(); await h.begin(); await h.end();
  assert.deepEqual([h.sent.length, h.shown.length], [1, 1]);
});

test('an unread check found in the batch receipts covers only the changes handed back before it started', async t => {
  const receipts = new Map(), h = await pane(t, (_cwd, id) => receipts.get(id) ?? null);
  await h.begin('owner');
  const first = await h.launch('build', false);
  h.writeResult(first); await h.tools.role_result({ id: first });
  await h.finish(first);
  const check = await h.launch('inspect', false, undefined, { brief: `Check run ${first}.` });
  h.writeResult(check, []);
  receipts.set(check, { startedAt: h.host.now(), endedAt: h.host.now(), ended: exited(0) });
  const last = await h.launch('other', false);
  await h.finish(last); await h.end();
  assert.deepEqual(h.sent.map(text => [check, last].every(id => text.includes(id)) && !text.includes(first)), [true]);
  assert.deepEqual(h.sent[0].match(/Risk check [\w-]+/g), [`Risk check ${last}`]);
});

test('a reminder held until the lead can receive input expires when the change is waived', async t => {
  const h = await pane(t);
  await h.begin('owner');
  const id = await h.launch();
  await h.finish(id);
  h.host.nativeSessions.awaitingLeadInput = () => true;
  await h.end();
  await h.tools.waive_check({ runIds: [id], basis: 'checked-elsewhere', reason: 'Covered' });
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

for (const change of ['closed', 'moved to a new conversation']) {
  test(`a reminder being prepared while held ends go out is not sent once the pane is ${change}`, async t => {
    const reading = Promise.withResolvers(), gate = Promise.withResolvers();
    let held = false;
    const h = await pane(t, async () => { if (held) { reading.resolve(); await gate.promise; } return null; }), { host, s } = h;
    await h.begin('owner');
    const first = await h.launch();
    await h.launch('other');
    h.writeResult(first);
    await h.tools.role_result({ id: first });
    await h.end();
    host.nativeSessions.awaitingLeadInput = () => true;
    await h.finish(first);
    host.nativeSessions.awaitingLeadInput = () => false;
    held = true;
    const flushed = host.flushRoleEnds('pane');
    await reading.promise;
    if (change === 'closed') { host.sessions.delete('pane'); host.discardRoleEnds('pane'); }
    else {
      const next = { ...s, nativeRuntimeSessionId: randomUUID() };
      next.roleDeliveryId = bindRoleConversation(next.bootstrapFile, next.agent, 'next').id;
      host.sessions.set('pane', next);
    }
    gate.resolve();
    await flushed;
    await host.flushRoleEnds('pane');
    assert.deepEqual(h.sent, []);
  });
}

test('a held reminder names the remaining risk after a partial waiver', async t => {
  const h = await pane(t);
  await h.begin('owner');
  const a = await h.launch(), b = await h.launch('other');
  await h.finish(a); await h.finish(b);
  h.host.nativeSessions.awaitingLeadInput = () => true;
  await h.end();
  await h.tools.waive_check({ runIds: [a], basis: 'checked-elsewhere', reason: 'Covered' });
  h.host.nativeSessions.awaitingLeadInput = () => false;
  await h.host.flushRoleEnds('pane');
  assert.deepEqual(h.sent.filter(notice).map(text => text.includes(b) && !text.includes(a)), [true]);
  await h.restart();
  await h.tools.waive_check({ runIds: [b], basis: 'checked-elsewhere', reason: 'Covered' });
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
    else await h.tools.waive_check({ runIds: [a], basis: 'checked-elsewhere', reason: 'Covered' });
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

test('a check after an owner follow-up covers a named earlier change of this conversation, also when its handback arrives late', async t => {
  for (const late of [false, true]) {
    const h = await pane(t);
    await h.begin('owner');
    const first = await h.launch(), endedAt = h.host.now();
    if (!late) await h.finish(first);
    await h.end(); await h.begin('owner');
    const check = await h.check(first);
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
  const check = await h.check(build);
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
    await h.begin(); await h.tools.waive_check({ runIds: [fix], basis: 'checked-elsewhere', reason: 'Covered by its own test' }); await h.end();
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
  await h.end('interrupted');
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
  assert.deepEqual(reminders(h).map(text => text.includes(id)), [true]);
  await h.restart('other');
  const entries = Array.from({ length: 512 }, (_, i) => ({ id: randomUUID(), cwd: project.path, calledAt: i + 1, origin: 'lead', seat: 'other' }));
  await leadRunRegistry(h.s.bootstrapFile, host.directory, new Map(), host.now).save(entries);
  for (const run of entries) await h.finish(run.id, []);
  await h.restart();
  await h.restart();
  assert.deepEqual([entries.every(run => host.hasRoleNotice('pane', { id: run.id, kind: 'finished' })), reminders(h).length], [true, 1]);
});

test('an early, failed or different-task check leaves one reminder, then one unchecked notice across restarts', async t => {
  const h = await pane(t);
  await h.begin('owner');
  const early = await h.launch('inspect'), build = await h.launch();
  await h.finish(build); await h.finish(early, []);
  h.s.calls.calls.set('running', { dispatch: true, done: false });
  await h.end(); await h.begin(); await h.end();
  assert.deepEqual([h.sent.filter(notice).length, h.shown], [1, []], 'only the warning waits for the round');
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
  await h.finish(id, lock); await h.finish(owner);
  const raw = payload => requestControl(h.s.bootstrapFile, { cwd: h.project.path, leadControl: true }, 'risk.waive', payload);
  for (const args of [{ runIds: [], reason }, { runIds: [id], reason: '  ' }, { runIds: [id], reason, extra: 1 }, { runIds: [id], reason, basis: 'covered' },
    { runIds: [id], reason: 'a'.repeat(1001) }, { runIds: Array(101).fill(id), reason }, { runIds: ['bad'], reason }]) {
    await assert.rejects(h.tools.waive_check(args), /Invalid waive_check/);
    await assert.rejects(raw(args), /unsupported_request/);
  }
  for (const other of [owner, randomUUID()]) assert.deepEqual(await raw({ runIds: [other], reason }), { available: false, reason: 'risk_check_not_pending' });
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
    const answer = () => check ? h.finish(check, []) : h.tools.waive_check({ runIds: [build], basis: 'checked-elsewhere', reason: 'Covered' });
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
  assert.deepEqual([h.sent.filter(notice).length, h.state().rounds[0].risks[0].asked], [1, true]);
});

test('a restart waits for the queued risk result to reach the lead before sending its reminder', async t => {
  const h = await pane(t), send = h.host.nativeSessions.send;
  await h.begin('owner');
  const id = await h.launch();
  h.host.nativeSessions.send = async () => ({ status: 'queued' });
  await h.finish(id); await h.end();
  h.host.nativeSessions.send = send;
  await h.restart();
  assert.deepEqual([h.sent, h.state().rounds[0].wake], [[], undefined]);
  await h.finish(id); await h.restart();
  assert.deepEqual([h.sent.map(text => text.includes(`Risk check ${id}`)), h.shown], [[true], []]);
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

test('an automatic check after restart settles a named change of the newest owner round whose handback arrives later', async t => {
  const h = await pane(t);
  await h.begin('owner'); await h.finish(await h.launch(), []); await h.end();
  await h.begin('owner');
  const build = await h.launch(), endedAt = h.host.now();
  await h.end('interrupted'); await h.restart(); await h.begin();
  const check = await h.check(build);
  await h.finish(check, []); await h.finish(build, risks, { endedAt });
  await h.end(); await h.begin(); await h.end();
  assert.deepEqual([h.state().rounds.flatMap(row => row.risks).map(risk => risk.checkedBy), h.sent.filter(notice), h.shown], [[check], [], []]);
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
    else await h.tools.waive_check({ runIds: [a], basis: 'owner-declined', reason });
    const c = await h.launch();
    await h.finish(c);
    const round = h.state().rounds[0];
    assert.deepEqual(round.risks.map(item => item.id), [a, b, c]);
    await h.tools.waive_check({ runIds: [b, c], basis: 'owner-declined', reason });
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

test('old results and SSH stay unchanged, and wait and risk notices are internal', async t => {
  const h = await pane(t);
  await h.begin('owner');
  await h.finish(await h.launch(), null); await h.finish(await h.launch(), null, { exitCode: 1 }); await h.end();
  h.project.kind = 'ssh';
  await h.finish(randomUUID());
  assert.equal(h.sent.some(text => text.includes('Risk check')), false);
  assert.equal(createRoleTools({ env: {}, ssh: true }).list().some(tool => tool.name === 'waive_check'), false);
  const text = `[Agentrix] Role wait ${randomUUID()}: no new output.\n[Agentrix] Risk check ${randomUUID()}: send a check role.`;
  assert.deepEqual([isNoticeText(text), isNoticeText('Question: ' + text), isNoticeText(text.slice(0, -1))], [true, false, false]);
});

test('a handback brings its reminder with its own end notice while another role runs, and the end of the round adds none', async t => {
  for (const [later, checking] of [[[], true], [outward, true], [outward, false]]) {
    const h = await pane(t);
    await h.begin('owner');
    const a = await h.launch('build', false), b = await h.launch('other', false), ids = later.length ? [a, b] : [a];
    await h.end();
    h.s.calls.calls.set(b, { id: b, key: b, dispatch: true });
    await h.finish(a);
    await h.host.flushRoleEnds('pane');
    assert.deepEqual(h.sent.map(text => [`(${a})`, `Risk check ${a}`, 'access (login)', b + '. Their ends'].every(part => text.includes(part))), [true]);
    assert.ok(!h.sent[0].includes(`run ${b}`));
    await h.begin(); await h.end();
    assert.deepEqual([h.sent.length, h.shown], [1, []], 'the warning waits for the round');
    h.s.calls.calls.get(b).done = true;
    await h.finish(b, later);
    assert.deepEqual([h.sent.length, reminders(h).length], [2, ids.length]);
    if (later.length) assert.deepEqual([a, b].map(id => reminders(h)[1].includes(`run ${id}`)), [false, true]);
    await h.begin();
    if (checking) await h.finish(await h.check(...ids), []);
    else assert.equal((await h.tools.waive_check({ runIds: ids, basis: 'checked-elsewhere', reason: 'Covered' })).available, true);
    await h.end(); await h.restart(); await idle(h);
    assert.deepEqual([reminders(h).length, h.shown], [ids.length, []]);
  }
});

test('a handback during a later turn of the lead brings its reminder with its notice, also while that waits in the queue', async t => {
  const h = await pane(t);
  await h.begin('owner');
  const a = await h.launch(), b = await h.launch('other');
  await h.end(); await h.finish(a);
  await h.begin();
  let taken;
  h.host.nativeSessions.send = async (_id, _runtime, message) => { h.sent.push(message.text); taken = message.clientMessageId; return { status: 'queued' }; };
  await h.finish(b, outward); await h.end();
  assert.deepEqual(reminders(h).map(text => [a, b].map(id => text.includes(`run ${id}`))), [[true, false], [false, true]]);
  h.host.roleInputEvent(h.s, { type: 'input.receipt', payload: { status: 'consumed', clientMessageId: taken } });
  await idle(h);
  assert.deepEqual([reminders(h).length, h.shown.length], [2, 1]);
});

test('an end notice sent while a reminder of its own is on its way does not repeat it', async t => {
  const h = await pane(t), taken = [];
  await h.begin('owner');
  const a = await h.launch(), b = await h.launch('other');
  await h.finish(a);
  h.host.nativeSessions.send = async (_id, _runtime, message) => { h.sent.push(message.text); taken.push(message.clientMessageId); return { status: 'queued' }; };
  await h.end(); await h.finish(b, outward);
  for (const clientMessageId of taken) h.host.roleInputEvent(h.s, { type: 'input.receipt', payload: { status: 'consumed', clientMessageId } });
  await idle(h);
  assert.deepEqual([a, b].map(id => reminders(h).filter(text => text.includes(`run ${id}`)).length), [1, 1]);
});

test('a last builder that has no risks, fails or is stopped leaves the one reminder of the others as it is', async t => {
  for (const fields of [{}, { reason: 'error', exitCode: 1 }, { reason: 'killed', exitCode: null, stoppedBy: 'owner' }]) {
    const h = await pane(t);
    await h.begin('owner');
    const a = await h.launch(), b = await h.launch('other');
    await h.end();
    await h.finish(a); await h.finish(b, [], fields);
    await h.restart(); await h.restart();
    assert.deepEqual(reminders(h).map(text => text.includes(`Risk check ${a}`)), [true], JSON.stringify(fields));
  }
});

test('a reminder waits for a check at work on its risk until that check waits for the owner, is stuck or is lost', async t => {
  for (const change of [{ awaiting: 'owner' }, { stuck: { reason: 'silent' } }, { reviewed: true }]) {
    const h = await pane(t), look = looksOf(h);
    await h.restart(); await h.begin('owner');
    const a = await h.launch(), b = await h.launch('other');
    await h.finish(a); await h.finish(b, outward);
    // The notice of both risks is still held when the lead starts a check of the first.
    h.host.nativeSessions.awaitingLeadInput = () => true;
    await h.end(); await h.begin();
    const check = await h.check(a), call = { dispatch: true, key: check };
    h.s.calls.calls.set(check, call);
    await h.end();
    h.host.nativeSessions.awaitingLeadInput = () => false;
    await h.host.flushRoleEnds('pane'); await look();
    assert.deepEqual(reminders(h).map(text => [a, b].map(id => text.includes(`run ${id}`))), [[false, true]], 'the other risk waits for nothing');
    Object.assign(call, change);
    await look(); await look();
    assert.deepEqual(reminders(h).map(text => text.includes(`run ${a}`)), [false, true]);
    call.done = true;
    await h.finish(check, []); await look();
    assert.deepEqual([reminders(h).length, all(h).map(risk => risk.checkedBy)], [2, [check, undefined]]);
  }
});

test('a check started before the handback, or naming another run, holds no reminder', async t => {
  const h = await pane(t);
  await h.begin('owner');
  const a = await h.launch(), b = await h.launch('other'), early = await h.check(a);
  await h.finish(b, outward);
  await h.check(b);
  await h.end(); await h.finish(a);
  assert.deepEqual(reminders(h).map(text => [a, b].map(id => text.includes(`run ${id}`))), [[true, false]]);
  await h.finish(early, []);
  assert.deepEqual(all(h).map(risk => [risk.id, risk.checkedBy]), [[b, undefined], [a, undefined]], 'the early check saw nothing of it');
});

test('after a restart a check still running holds the reminder of its risk, and one with no record holds nothing', async t => {
  for (const known of [true, false]) {
    const receipts = new Map(), h = await pane(t, (_cwd, id) => receipts.get(id) ?? null);
    await h.begin('owner');
    const a = await h.launch(); await h.finish(a);
    const check = await h.check(a);
    if (known) receipts.set(check, { started: true });
    await h.end();
    assert.deepEqual(reminders(h), []);
    await h.restart(); await h.restart();
    assert.deepEqual(reminders(h).map(text => text.includes(a)), known ? [] : [true]);
    await h.finish(check, []); await h.restart(); await idle(h);
    assert.deepEqual([reminders(h).length, all(h)[0].checkedBy], [known ? 0 : 1, check]);
  }
});

test('a role whose own tests of its risk pass still needs a check, a waiver that names its test, or a reminder', async t => {
  const tested = { kind: 'concurrency', where: 'src/lock.js', why: 'Adds a lock' };
  for (const kind of ['concurrency', 'crash-recovery', 'access']) {
    const h = await pane(t);
    await h.begin('owner');
    const id = await h.launch(); await h.finish(id, [{ ...tested, kind }], {}, passing); await h.end();
    assert.deepEqual(reminders(h).map(text => text.includes(`${kind} (src/lock.js)`)), [true], kind);
    const waivable = /Only for run [\w-]+ can waive_check with a named test replace it\./, always = /No named test replaces it\./;
    assert.deepEqual([waivable, always].map(rule => rule.test(reminders(h)[0])), kind === 'access' ? [false, true] : [true, false], kind);
    assert.match(reminders(h)[0], /Fix only blockers, under the checked run's task_id\. A risky fix needs its own check, or your review: waive_check both runs with checked-elsewhere and why\.$/);
    await h.begin();
    const { available } = await h.tools.waive_check({ runIds: [id], reason: 'tests/lock.test.js "two writers"' }); await h.end();
    assert.deepEqual([available, reminders(h).length, h.shown.length], kind === 'access' ? [false, 1, 1] : [true, 1, 0]);
  }
});

function looksOf(h) {
  const looks = new Set();
  h.host.everyRoleBatch = check => { looks.add(check); return () => looks.delete(check); };
  return async () => { for (const check of [...looks]) await check(); };
}

test('failing or unfinished whole tests never hold the reminder: it comes with the wake that tells of them, and nothing runs again', async t => {
  for (const exitCode of [1, null, 0]) {
    const h = await pane(t);
    h.tests.exitCode = exitCode;
    await h.begin('owner');
    const id = await h.launch('build', false, ['src/**']); await h.end();
    await h.finish(id, risks, { filesChangedCount: 1 });
    assert.deepEqual(h.sent.map(text => [text.includes(`Risk check ${id}`), /Auto-check/.test(text)]), [[true, true]], String(exitCode));
    await h.restart(); await h.begin(); await h.end(); await h.begin(); await h.end();
    assert.deepEqual([reminders(h).length, h.shown.length, h.tests.runs], [1, 1, 1], String(exitCode));
  }
});

test('a fix that declares a high risk is kept and asked about once, also under the checked task in the checked place', async t => {
  const waived = basis => (h, id) => h.tools.waive_check({ runIds: [id], basis, reason: 'Settled' });
  const cases = { 'checked and clean': [[]], 'handed back as not checked': [[{ ...outward[0], why: 'NOT CHECKED: ran out of time' }]],
    'waived by review': [outward, waived('checked-elsewhere')], 'declined by the owner': [outward, waived('owner-declined')] };
  for (const [name, [left, settle]] of Object.entries(cases)) {
    const h = await pane(t), fields = { task_id: randomUUID() }, id = await risky(h, outward, fields);
    await h.begin(); await h.finish(await h.check(id), left); await settle?.(h, id); await h.end();
    const before = reminders(h).length;
    await h.begin(); const fix = await h.launch('build', true, ['src/**'], fields); await h.end(); await h.finish(fix, outward);
    await idle(h); await h.restart();
    const open = !settle && left.length > 0, ids = open ? [id, fix] : [fix];
    assert.deepEqual([reminders(h).length, reminders(h).at(-1).includes(`run ${fix}: outward (src/mail.js)`)], [before + 1, true], name);
    assert.deepEqual(all(h).filter(risk => !risk.checkedBy && !risk.reason).map(risk => risk.id), ids, name);
    if (open) {
      await h.begin(); await h.tools.waive_check({ runIds: [id], basis: 'checked-elsewhere', reason: 'Fixed' }); await h.end();
      assert.deepEqual(all(h).map(risk => !!risk.reason), [true, false], 'settling the checked run leaves its fix due');
    }
    await h.begin(); assert.equal((await h.tools.waive_check({ runIds: [fix], basis: 'checked-elsewhere', reason: 'Read the fix' })).available, true); await h.end();
    await idle(h);
    assert.equal(reminders(h).length, before + 1, name);
  }
});

test('a check settles exactly the runs handed back before it started and named in its brief', async t => {
  const h = await pane(t);
  await h.begin('owner');
  const a = await h.launch(), b = await h.launch('other'), late = await h.launch();
  await h.finish(a); await h.finish(b, outward);
  const early = await h.check(a, late), failed = await h.check(b);
  await h.finish(late); await h.finish(failed, [], { reason: 'error', exitCode: 1 }); await h.finish(early, []);
  const checked = () => Object.fromEntries(h.state().rounds[0].risks.map(risk => [risk.id, risk.checkedBy]));
  assert.deepEqual(checked(), { [a]: early, [b]: undefined, [late]: undefined }, 'one unnamed, one still at work');
  await h.end();
  assert.deepEqual(reminders(h).map(text => [a, b, late].map(id => text.includes(`run ${id}`))), [[false, true, true]]);
  await h.begin();
  const next = await h.check(b, late);
  await h.finish(next, []); await h.end();
  assert.deepEqual([checked(), reminders(h).length, h.shown], [{ [a]: early, [b]: next, [late]: next }, 1, []]);
});

test('a check named by a lead that is still busy counts, whether it ends inside that turn or after it', async t => {
  for (const inside of [true, false]) {
    const h = await pane(t);
    await h.begin('owner');
    const a = await h.launch();
    await h.finish(a); await h.tools.role_result({ id: a });
    const check = await h.check(a);
    if (inside) await h.finish(check, []);
    await h.end();
    if (!inside) await h.finish(check, []);
    await h.begin(); await h.end(); await h.restart();
    assert.deepEqual([reminders(h), h.shown, h.state().rounds[0].risks[0].checkedBy], [[], [], check]);
  }
});

test('a check counts when the lead confirms its reminder only at the end of the turn, as Antigravity does', async t => {
  for (const inside of [true, false]) {
    const h = await pane(t);
    let taken;
    h.host.nativeSessions.send = async (_id, _runtime, message) => {
      h.sent.push(message.text); taken = message.clientMessageId;
      return { status: 'queued' };
    };
    await h.begin('owner');
    const a = await h.launch(); await h.end(); await h.finish(a);
    await h.begin();
    const confirm = clientMessageId => h.host.roleInputEvent(h.s, { type: 'input.receipt', payload: { status: 'consumed', clientMessageId } });
    const reminder = taken, check = await h.check(a);
    if (inside) await h.finish(check, []);
    confirm(reminder); await h.end();
    if (!inside) await h.finish(check, []);
    confirm(taken);
    await h.begin(); await h.end(); await h.begin(); await h.end();
    assert.deepEqual([reminders(h).length, h.shown, h.state().rounds[0].risks[0].checkedBy], [1, [], check]);
  }
});

test('a risk handed back before a crash or by a role that answers the owner is listed once', async t => {
  const crashed = await pane(t);
  await crashed.begin('owner');
  const id = await crashed.launch(); await crashed.end();
  await crashed.finish(id, risks, { reason: 'error', exitCode: 1 });
  assert.deepEqual(reminders(crashed).map(text => text.includes(`run ${id}`)), [true]);

  for (const restarted of [false, true]) {
    const receipts = new Map(), h = await pane(t, (_cwd, run) => receipts.get(run) ?? null), looks = new Set();
    h.host.everyRoleBatch = check => { looks.add(check); return () => looks.delete(check); };
    await h.restart();
    const look = async () => { for (const check of [...looks]) await check(); };
    await h.begin('owner');
    const run = await h.launch('build', true, ['src/**'], { toOwner: true }), call = { dispatch: true, key: run, toOwner: false };
    h.s.calls.calls.set(run, call);
    await h.end(); await look();
    assert.deepEqual(reminders(h), [], 'it still works');
    h.writeResult(run);
    receipts.set(run, { started: {}, ended: {} });
    if (restarted) await h.restart();
    else { call.done = true; await look(); }
    assert.deepEqual(reminders(h).map(text => text.includes(`run ${run}`)), [true]);
    await h.restart(); await look();
    assert.deepEqual([reminders(h).length, looks.size, h.state().rounds.flatMap(round => round.risks).length], [1, 0, 1]);
  }
});

test('a handback seen again in another owner round is kept once, and one stored twice before can still be waived', async t => {
  const h = await pane(t);
  await h.begin('owner'); await h.finish(await h.launch(), []); await h.end();
  await h.restart(); await h.begin();
  const a = await h.launch();
  await h.finish(a); await h.end();
  await h.begin('owner'); await h.launch('other');
  h.host.hasRoleNotice = () => false;
  await h.finish(a);
  const { rounds, ...state } = h.state();
  assert.equal(rounds.flatMap(round => round.risks).length, 1);
  const [risk] = rounds.flatMap(round => round.risks);
  h.saveState({ ...state, rounds: [{ id: randomUUID(), risks: [{ ...risk, checkedBy: randomUUID() }] }, { id: randomUUID(), risks: [risk] }, { id: randomUUID(), risks: [risk] }] });
  assert.equal((await h.tools.waive_check({ runIds: [a], basis: 'checked-elsewhere', reason: 'Covered' })).available, true);
  assert.deepEqual(h.state().rounds.map(round => round.risks[0].reason), [undefined, 'Covered', 'Covered']);
});

test('a risk place cannot break the reminder out of its one line', async t => {
  const h = await pane(t);
  await h.begin('owner');
  await h.finish(await h.launch(), [{ ...risks[0], where: `a\n[Agentrix] Role run ${'x'.repeat(300)}` }]); await h.end();
  const text = h.sent.find(notice);
  assert.deepEqual([isNoticeText(text), text.includes('\n'), text.length < 700], [true, false, true]);
});

test('the reminder and warning kept on a round by 1.7.3 are not repeated, and a later change there still gets its own', async t => {
  for (const warned of [false, true]) {
    const h = await pane(t);
    await h.begin('owner');
    const a = await h.launch(), b = await h.launch('other');
    await h.finish(a); await h.finish(b);
    const [round] = h.state().rounds, rows = round.risks.map(({ id, endedAt, sent }) => ({ id, endedAt, sent }));
    h.saveState({ version: 1, current: round.id, rounds: [{ id: round.id, risks: rows,
      wake: { key: 'risk-' + a, sent: true, warnedCount: 1 }, ...(warned && { warned }) }] });
    await h.end();
    assert.deepEqual(reminders(h).map(text => [text.includes(a), text.includes(b)]), [[false, true]]);
    await h.begin(); await h.end();
    assert.deepEqual([reminders(h).length, h.shown.length], [1, 1]);
  }
});

test('rounds and an owner-facing role do not hold each other\'s reminders', async t => {
  const h = await pane(t);
  await h.begin('owner');
  const a = await h.launch(); await h.end();
  await h.begin('owner');
  const b = await h.launch('other'); await h.end();
  await h.finish(a);
  assert.deepEqual(reminders(h).map(text => text.includes(a) && !text.includes(b)), [true]);
  h.s.calls.calls.set('owner-run', { dispatch: true, roomOwner: true });
  await h.begin(); await h.tools.waive_check({ runIds: [a], basis: 'checked-elsewhere', reason: 'Covered' }); await h.end();
  await h.finish(b);
  assert.deepEqual([reminders(h).length, reminders(h)[1].includes(b)], [2, true]);
});

test('a check that stopped short settles nothing and brings one more reminder with what it left unchecked', async t => {
  const left = { ran: [], unverified: ['Two writers\n at once', 'A full disk'] };
  const cases = {
    'has a question or request for you': [{ needsDecision: true }, left],
    'has a question or request for you ': [{}, left, [{ action: 'Publish', reason: 'Outside' }]],
    'did not end normally': [{ reason: 'error', exitCode: 1 }],
  };
  for (const [why, [fields, verification, approval]] of Object.entries(cases)) {
    const h = await pane(t);
    await h.begin('owner');
    const a = await h.launch(); await h.end(); await h.finish(a);
    assert.equal(reminders(h).length, 1);
    await h.begin();
    const check = await h.check(a); await h.end();
    h.tests.approval = approval;
    await h.finish(check, [], fields, verification); await h.finish(check, [], fields, verification);
    assert.equal(reminders(h).length, 2, why);
    const text = reminders(h)[1];
    assert.ok(text.includes(`Check ${check} ${why.trim()} and settles nothing.`), text);
    assert.ok(text.includes(verification ? 'It left unchecked: Two writers at once; A full disk.' : 'It did not say what it left unchecked.'), text);
    assert.match(text, /Check the rest or call waive_check with its basis and your reason\./);
    await h.restart(); await h.begin(); await h.end(); await h.begin(); await h.end();
    assert.deepEqual([reminders(h).length, h.shown.length, h.state().rounds[0].risks[0].checkedBy], [2, 1, undefined], why);
    await h.begin();
    const next = await h.check(a);
    h.tests.approval = undefined;
    await h.finish(next, []); await h.end();
    assert.deepEqual([reminders(h).length, h.state().rounds[0].risks[0].checkedBy], [2, next], why);
  }
});

test('the reminder names the seats whose check counts and says which runs a named test can clear', async t => {
  const h = await pane(t);
  h.tests.fresh = ['reviewer', 'inspect'];
  await h.begin('owner');
  const a = await h.launch(), b = await h.launch('other');
  await h.finish(a); await h.finish(b, [{ kind: 'crash-recovery', where: 'src/store.js', why: 'Recovers' }]); await h.end();
  const [text] = reminders(h);
  assert.match(text, /Only a check by these seats counts: reviewer, inspect\./);
  assert.match(text, /this round's changes need a check\. .* Start one readOnly check now, beside the tests\. Name every run id; it settles only those\./);
  assert.ok(text.includes(`Only for run ${b} can waive_check with a named test replace it.`), text);
  await h.begin();
  await h.finish(await h.launch('other', true, undefined, { brief: `Check runs ${a}, ${b}.` }), []);
  assert.deepEqual(h.state().rounds[0].risks.map(risk => risk.checkedBy), [undefined, undefined], 'a seat that does not count');
  const none = await pane(t);
  none.tests.fresh = [];
  await none.begin('owner'); await none.finish(await none.launch()); await none.end();
  assert.match(reminders(none)[0], /No seat of this team can make a check that counts: /);
});

test('after a finding the lead reviews the fix and settles both runs with one waiver, without another check', async t => {
  const h = await pane(t), fields = { task_id: randomUUID() }, id = await risky(h, risks, fields);
  await h.begin(); await h.finish(await h.check(id), risks); await h.end();
  const text = reminders(h)[1];
  assert.match(text, /: a check left risks open\. run .* Check what is unchecked, fix what is broken\. Start one readOnly check only for a risk left unchecked\./);
  assert.doesNotMatch(text, /changes need a check|needs no new check/);
  await h.begin(); const fix = await h.launch('build', true, ['src/**'], fields); await h.finish(fix);
  assert.equal((await h.tools.waive_check({ runIds: [id, fix], basis: 'checked-elsewhere', reason: 'Read the fix' })).available, true); await h.end();
  await idle(h);
  assert.deepEqual([reminders(h).length, h.shown.length], [2, 0]);
});

test('what a recheck finds belongs to the fix its brief names, also when that fix declared no risk', async t => {
  for (const declared of [risks, []]) {
    const h = await pane(t), fields = { task_id: randomUUID() }, id = await risky(h, risks, fields);
    await h.begin(); await h.finish(await h.check(id), risks);
    const fix = await h.launch('build', true, ['src/**'], fields); await h.finish(fix, declared);
    h.s.calls.calls.set(fix, { dispatch: true, done: true, finishedAt: h.host.now() });
    const recheck = await h.check(fix); await h.finish(recheck, risks); await h.finish(recheck, risks); await h.end();
    assert.deepEqual(all(h).map(risk => [risk.id, risk.checkedBy, risk.found?.length]), [[id, undefined, 1], [fix, undefined, 1]]);
    assert.ok(reminders(h).at(-1).includes(`run ${fix}: access (login)`) && !reminders(h).at(-1).includes(`run ${recheck}`), reminders(h).at(-1));
    await h.begin(); await h.finish(await h.check(id, fix), []); await h.end(); await idle(h);
    assert.deepEqual([reminders(h).length, h.shown.length, all(h).every(risk => risk.checkedBy)], [2, 0, true]);
  }
});

const all = h => h.state().rounds.flatMap(round => round.risks);
async function risky(h, value = risks, fields) {
  await h.begin('owner');
  const id = await h.launch('build', true, ['src/**'], fields); await h.finish(id, value); await h.end();
  return id;
}
async function idle(h, times = 2) { for (let i = 0; i < times; i++) { await h.begin(); await h.end(); } }

test('checks started together cover a round between them, each settling only the runs its own brief names', async t => {
  for (const short of [false, true]) {
    const h = await pane(t);
    await h.begin('owner');
    const ids = [];
    for (const name of ['build', 'other', 'build', 'other']) { ids.push(await h.launch(name)); await h.finish(ids.at(-1)); }
    await h.end();
    await h.begin();
    const first = await h.check(ids[0], ids[1]), second = await h.check(ids[2]), third = await h.check(ids[3]); await h.end();
    await h.finish(first, []); await h.finish(second, []);
    assert.deepEqual(all(h).map(risk => risk.checkedBy), [first, first, second, undefined]);
    assert.equal(reminders(h).length, 1, 'the check still running holds the next reminder');
    await h.finish(third, [], short ? { reason: 'error', exitCode: 1 } : {}); await idle(h);
    assert.deepEqual(all(h).map(risk => risk.checkedBy), [first, first, second, short ? undefined : third]);
    assert.deepEqual([reminders(h).length, h.shown.length], short ? [2, 1] : [1, 0]);
    if (short) assert.deepEqual(ids.map(id => reminders(h)[1].includes(`run ${id}`)), [false, false, false, true]);
  }
});

test('a check that ran beside another one never clears the risk that one found open, whichever ends first', async t => {
  for (const cleanFirst of [true, false]) {
    const h = await pane(t), id = await risky(h);
    await h.begin();
    const finding = await h.check(id), clean = await h.check(id); await h.end();
    const ends = [() => h.finish(clean, []), () => h.finish(finding, risks)];
    for (const end of cleanFirst ? ends : ends.reverse()) await end();
    assert.deepEqual(all(h).map(risk => risk.checkedBy), [undefined]);
    await h.begin(); const recheck = await h.check(id); await h.end(); await h.finish(recheck, []);
    assert.deepEqual(all(h).map(risk => risk.checkedBy), [recheck]);
  }
});

test('what one check found stays in the reminder until a check started later settles it, and one beside it asks for nothing again', async t => {
  const found = why => [{ ...risks[0], why }], names = (h, why) => reminders(h).at(-1).includes(why);
  for (const [fields, held] of [[{}, false], [{}, true], [{ reason: 'error', exitCode: 1 }, true]]) {
    const h = await pane(t), id = await risky(h);
    await h.begin();
    const finding = await h.check(id), beside = await h.check(id); await h.end();
    // A check that is stuck holds no reminder, so the finding is told before that check ends.
    if (held) h.s.calls.calls.set(beside, { stuck: true, cwd: h.project.path });
    await h.finish(finding, found('Still broken')); await idle(h);
    assert.equal(reminders(h).length, held ? 2 : 1);
    await h.finish(beside, [], fields); await idle(h);
    assert.deepEqual([reminders(h).length, names(h, 'Still broken'), all(h)[0].checkedBy], [2, true, undefined]);
    await h.begin(); const short = await h.check(id); await h.end();
    await h.finish(short, [], { reason: 'error', exitCode: 1 }); await idle(h);
    assert.deepEqual([reminders(h).length, names(h, 'Still broken'), names(h, `Check ${short} did not end normally`)], [3, true, true]);
    await h.begin(); const recheck = await h.check(id); await h.end(); await h.finish(recheck, []); await idle(h);
    assert.deepEqual([reminders(h).length, all(h)[0].checkedBy], [3, recheck]);
  }
  const h = await pane(t), id = await risky(h);
  await h.begin(); const first = await h.check(id), second = await h.check(id); await h.end();
  await h.finish(first, found('First gap')); await h.finish(second, found('Second gap')); await idle(h);
  assert.deepEqual([reminders(h).length, names(h, 'First gap'), names(h, 'Second gap')], [2, true, true]);
  await h.begin(); const again = await h.check(id); await h.end(); await h.finish(again, found('Third gap')); await idle(h);
  assert.deepEqual(['First gap', 'Second gap', 'Third gap'].map(why => names(h, why)), [false, false, true], 'a recheck says what is left');
});

test('a check that hands back normally with no named risk open settles its runs, asked back at ten minutes or not', async t => {
  for (const askedBack of [true, false]) {
    const h = await pane(t), id = await risky(h);
    await h.begin(); const check = await h.check(id);
    if (askedBack) h.host.markRoleNotice('pane', { id: `role-wait:${check}:review:role`, kind: 'system' });
    await h.finish(check, [], {}, { ran: [], unverified: ['A real server'] }); await h.end();
    await idle(h); await h.restart(); await idle(h, 1);
    assert.deepEqual([reminders(h).length, h.shown, all(h).map(risk => risk.checkedBy)], [1, [], [check]]);
  }
});

test('the named risks a check hands back keep only their own runs open, and are no change of the check itself', async t => {
  const cases = [['login', 'access', [false, true]], ['the login page', 'access', [false, true]], ['elsewhere', 'data-loss', [false, false]]];
  for (const [where, kind, settled] of cases) {
    const h = await pane(t);
    await h.begin('owner');
    const a = await h.launch(), b = await h.launch('other');
    await h.finish(a); await h.finish(b, outward); await h.end();
    await h.begin(); const check = await h.check(a, b); await h.end();
    await h.finish(check, [{ kind, where, why: 'No server here' }]);
    assert.deepEqual([all(h).map(risk => risk.id), all(h).map(risk => risk.checkedBy === check)], [[a, b], settled], where);
    const [, text] = reminders(h);
    assert.ok(text.includes(`Check ${check} left named risks unchecked or unresolved: ${kind} (${where}): No server here.`), text);
    assert.equal(text.includes(`run ${b}`), !settled[1]);
    await idle(h); await h.restart();
    assert.deepEqual([reminders(h).length, h.shown.length], [2, 1]);
    await h.begin(); await h.finish(await h.check(a, b), []); await idle(h, 1);
    assert.deepEqual([all(h).every(risk => risk.checkedBy), reminders(h).length, h.shown.length], [true, 2, 1]);
  }
});

test('a recheck that finds the settled risk still broken opens it again, and a fresh seat that checks nothing declares its own change', async t => {
  const h = await pane(t), fields = { task_id: randomUUID() }, id = await risky(h, risks, fields);
  await h.begin(); await h.finish(await h.check(id), []);
  const fix = await h.launch('build', true, ['src/**'], fields); await h.finish(fix);
  await h.finish(await h.check(id, fix), risks); await h.end();
  assert.deepEqual([reminders(h).length, all(h).map(risk => [risk.id, risk.checkedBy])], [2, [[id, undefined], [fix, undefined]]]);
  await h.begin(); await h.finish(await h.check(id, fix), []);
  const own = await h.launch('inspect'); await h.finish(own, outward); await h.end();
  assert.deepEqual([reminders(h).length, reminders(h)[2].includes(`run ${own}: outward`)], [3, true]);
});

test('waive_check refuses a named test or a bare reason for a risk only a check settles, names each such run and settles the others', async t => {
  const h = await pane(t);
  await h.begin('owner');
  const ids = [];
  for (const value of [lock, risks, outward, [{ ...risks[0], kind: 'data-loss' }], [...lock, ...risks], [{ ...lock[0], kind: 'crash-recovery' }]]) {
    ids.push(await h.launch()); await h.finish(ids.at(-1), value);
  }
  const [locked, access, sends, loses, mixed, crash] = ids, waive = (runIds, basis) => h.tools.waive_check({ runIds, basis, reason: 'Covered' });
  for (const basis of ['named-test', undefined]) {
    const { available, reason, refused } = await h.tools.waive_check({ runIds: [access, sends, loses, mixed], ...(basis && { basis }), reason: 'tests/a.test.cjs' });
    assert.deepEqual([available, reason, refused.map(row => row.runId)], [false, 'risk_check_required', [access, sends, loses, mixed]]);
    assert.ok(refused.every(row => /start one independent check whose brief names this run/.test(row.reason)));
    assert.equal(refused[1].risks, 'outward (src/mail.js)');
  }
  assert.ok(all(h).every(risk => !risk.reason));
  const partly = await waive([locked, access, crash], 'named-test');
  assert.deepEqual([partly.available, partly.runIds, partly.refused.map(row => row.runId)], [true, [locked, crash], [access]]);
  assert.deepEqual([await waive([access, sends], 'owner-declined'), await waive([loses, mixed], 'checked-elsewhere')].map(row => [row.available, row.refused]), [[true, undefined], [true, undefined]]);
  assert.deepEqual(all(h).map(risk => [risk.reason, risk.basis]), ['named-test', 'owner-declined', 'owner-declined', 'checked-elsewhere', 'checked-elsewhere', 'named-test'].map(basis => ['Covered', basis]));
  await assert.rejects(h.tools.waive_check({ runIds: [access], basis: 'owner-declined', reason: 'a'.repeat(1000) }), /Invalid waive_check/);
  await h.end(); await idle(h, 1);
  assert.deepEqual([reminders(h), h.shown], [[], []]);
});

test('waive_check settles the pending runs of a call and names the others, refusing only when none is pending', async t => {
  const h = await pane(t);
  await h.begin('owner');
  const ids = [];
  for (const value of [risks, outward, risks, lock]) { ids.push(await h.launch()); await h.finish(ids.at(-1), value); }
  const [a, b, checked, locked] = ids, check = await h.check(checked), unknown = randomUUID();
  await h.finish(check, []);
  const raw = (runIds, reason) => requestControl(h.s.bootstrapFile, { cwd: h.project.path, leadControl: true }, 'risk.waive', { runIds, reason });
  const owned = 'owner-declined\x1fNot wanted';
  for (let i = 0; i < 2; i++) assert.deepEqual(await raw([checked, a, unknown], owned), { available: true, runIds: [a], notPending: [checked, unknown] });
  assert.deepEqual(all(h).map(risk => risk.reason), ['Not wanted', undefined, undefined, undefined]);
  const mixed = await raw([a, b, locked], 'tests/lock.test.cjs');
  assert.deepEqual([mixed.available, mixed.runIds, mixed.refused.map(row => row.runId), mixed.notPending], [true, [locked], [b], [a]]);
  const refused = await raw([a, b], 'tests/mail.test.cjs');
  assert.deepEqual([refused.available, refused.reason, refused.runIds, refused.notPending], [false, 'risk_check_required', undefined, [a]]);
  assert.deepEqual(await raw([checked, unknown], owned), { available: false, reason: 'risk_check_not_pending' });
  assert.deepEqual(all(h).map(risk => [risk.reason, risk.checkedBy]), [['Not wanted', undefined], [undefined, undefined], [undefined, check], ['tests/lock.test.cjs', undefined]]);
});

test('two handbacks with a late receipt, or a waiver of one between them, name each pending run once', async t => {
  for (const waived of [false, true]) {
    const h = await pane(t), look = looksOf(h), gate = Promise.withResolvers(), { send } = h.host.nativeSessions;
    await h.restart(); await h.begin('owner');
    const a = await h.launch(), b = await h.launch('other');
    if (waived) {
      await h.finish(a);
      const waiting = h.finish(b, outward);
      await h.tools.waive_check({ runIds: [a], basis: 'owner-declined', reason: 'Not wanted' });
      await waiting; await h.end();
    } else {
      await h.end();
      for (const id of [a, b]) h.s.calls.calls.set(id, { dispatch: true, done: true });
      h.host.nativeSessions.send = async (...args) => { const sent = await send(...args); await gate.promise; return sent; };
      const both = Promise.all([h.finish(a), h.finish(b, outward)]);
      await look(); gate.resolve(); await both;
    }
    await look(); await idle(h, 1);
    assert.deepEqual([a, b].map(id => h.sent.filter(text => text.includes(`run ${id}`)).length), [waived ? 0 : 1, 1]);
  }
});

test('a run that may change files is no check on any seat: the runs its brief names stay as they were and its own risks are due', async t => {
  for (const checked of [true, false]) {
    for (const value of [outward, []]) {
      const h = await pane(t), id = await risky(h), label = `checked ${checked}, risks ${value.length}`;
      const check = checked && await (async () => { await h.begin(); const run = await h.check(id); await h.finish(run, []); await h.end(); return run; })();
      await h.begin();
      const fix = await h.launch('inspect', true, ['src/**'], { brief: `Fix what run ${id} got wrong.` });
      await h.finish(fix, value); await h.end(); await idle(h);
      assert.deepEqual(all(h).map(risk => [risk.id, risk.checkedBy]), [[id, check || undefined], ...(value.length ? [[fix, undefined]] : [])], label);
      assert.deepEqual([reminders(h).length, h.shown.length], [value.length ? 2 : 1, checked && !value.length ? 0 : 1], label);
      if (value.length) assert.ok(reminders(h)[1].includes(`run ${fix}: outward (src/mail.js)`), label);
      const again = await (async () => { await h.begin(); const run = await h.check(id, ...(value.length ? [fix] : [])); await h.finish(run, []); await h.end(); return run; })();
      assert.deepEqual(all(h).map(risk => risk.checkedBy), [check || again, ...(value.length ? [again] : [])], label);
    }
  }
});

test('a read-only check that changed project files itself settles nothing and its own risks are due', async t => {
  const h = await pane(t), id = await risky(h);
  await h.begin(); const check = await h.check(id);
  await h.finish(check, outward, { filesChangedCount: 1 }); await h.end(); await idle(h);
  assert.deepEqual(all(h).map(risk => [risk.id, risk.checkedBy]), [[id, undefined], [check, undefined]]);
  assert.equal(reminders(h).length, 2);
  assert.ok([`run ${id}: access`, `run ${check}: outward`, `Check ${check} changed project files and settles nothing.`].every(text => reminders(h)[1].includes(text)), reminders(h)[1]);
  assert.match(reminders(h)[0], /One that changes files settles nothing\./);
});

test('a check whose end message was lost settles by the change count of its receipt, and one without a count settles nothing', async t => {
  const receipt = ended => ({ started: {}, settled: true, startedAt: 1000, endedAt: 2000, ended });
  const routes = {
    // The batch rebuilds the end (role-batches.cjs).
    batch: async h => { h.s.calls.calls.clear(); await h.end(); await h.host.resumeRoleBatches(h.s, h.project); },
    'batch after a restart': async h => { await h.end(); await h.restart(); },
    // The pane's calls rebuild it, unsigned and without a count (dispatch-intake.cjs dispatchLost).
    'lost helper': async (h, id) => { await h.host.roleEnded(h.s, h.project, { type: 'dispatch-end', id, reason: 'exit', exitCode: 0, endedAt: 2000 }, undefined, false); await h.end(); },
  };
  for (const [name, lose] of Object.entries(routes)) {
    for (const [ended, why] of [[exited(0)], [exited(1), 'changed project files'], [exited(0, 'unchecked'), 'left no record of whether it changed project files']]) {
      const receipts = new Map(), h = await pane(t, async (_cwd, run) => receipts.get(run) ?? null), id = await risky(h), label = `${name}, ${why ?? 'clean'}`;
      await h.begin();
      const check = await h.launch('inspect', !name.startsWith('batch'), undefined, { brief: `Check runs ${id}.` });
      h.writeResult(check, why ? outward : []);
      receipts.set(check, receipt(ended));
      await lose(h, check);
      await waitFor(() => h.state().checks?.some(row => row.id === check), `${label}: the check is recorded`);
      await idle(h);
      assert.deepEqual(all(h).map(risk => [risk.id, risk.checkedBy]), why ? [[id, undefined], [check, undefined]] : [[id, check]], label);
      assert.equal(reminders(h).length, why ? 2 : 1, label);
      if (why) assert.ok(reminders(h)[1].includes(`Check ${check} ${why} and settles nothing.`), reminders(h)[1]);
    }
  }
});

test('files another role changed while a check ran are not held against the check', async t => {
  const folder = h => ({ dispatch: true, cwd: h.project.path, startedAt: 1 });
  const cases = {
    'a role of this lead still at work': async h => { await h.launch('other', true, ['docs/**']); },
    'a role of another pane that ended meanwhile': async h => {
      h.host.sessions.set('second', { calls: { calls: new Map([[randomUUID(), { ...folder(h), done: true, finishedAt: h.host.now() + 1 }]]) } });
    },
  };
  for (const [name, work] of Object.entries(cases)) {
    const h = await pane(t), id = await risky(h);
    await h.begin(); const check = await h.check(id);
    await work(h);
    await h.finish(check, [], { filesChangedCount: 2 });
    assert.deepEqual(all(h).map(risk => risk.checkedBy), [check], name);
  }
  for (const other of [{ done: true, finishedAt: 2 }, { cwd: path.join(os.tmpdir(), 'elsewhere') }]) {
    const h = await pane(t), id = await risky(h);
    h.host.sessions.set('second', { calls: { calls: new Map([[randomUUID(), { ...folder(h), ...other }]]) } });
    await h.begin(); await h.finish(await h.check(id), [], { filesChangedCount: 2 });
    assert.deepEqual(all(h).map(risk => risk.checkedBy), [undefined], 'ended before it, or in another folder');
  }
});

test('waive_check takes its basis from the argument only, never from the words of the reason', async t => {
  const h = await pane(t), id = await risky(h);
  for (const start of ['checked-elsewhere: ', ' owner-declined: ', 'owner-declined\x1f', '\x1fchecked-elsewhere\x1f']) {
    const { available, refused } = await h.tools.waive_check({ runIds: [id], reason: start + 'just a note' });
    assert.deepEqual([available, refused?.map(row => row.runId)], [false, [id]], JSON.stringify(start));
  }
  const posed = await h.tools.waive_check({ runIds: [id], basis: 'named-test', reason: 'owner-declined: a note' });
  assert.deepEqual([posed.available, all(h)[0].reason], [false, undefined]);
  await assert.rejects(h.tools.waive_check({ runIds: [id], basis: 'owner-declined', reason: '\x1f' }), /Invalid waive_check/);
  assert.equal((await h.tools.waive_check({ runIds: [id], basis: 'owner-declined', reason: 'checked-elsewhere: a note' })).available, true);
  assert.deepEqual([all(h)[0].basis, all(h)[0].reason], ['owner-declined', 'checked-elsewhere: a note']);
});

async function readInTurn(h, id, value) { h.writeResult(id, value); await h.tools.role_result({ id }); await h.finish(id, value); }
const listed = (h, ...ids) => reminders(h).map(text => ids.map(id => text.includes(`run ${id}`)));

test('a notice confirmed only when its turn ends is not repeated by the reminder of a risk read in that turn', async t => {
  const h = await pane(t);
  h.confirmAtTurnEnd();
  await h.begin('owner'); const a = await h.launch(); await h.end(); await h.finish(a);
  const b = await h.launch('other'); await readInTurn(h, b, outward);
  await h.end(); await h.end(); await idle(h);
  assert.deepEqual(listed(h, a, b), [[true, false], [false, true]]);
});

test('a reminder confirmed only when its turn ends never counts for a risk it left out', async t => {
  const h = await pane(t), look = looksOf(h);
  await h.restart(); h.confirmAtTurnEnd();
  const checkOf = async id => { const run = await h.check(id), call = { dispatch: true, key: run }; h.s.calls.calls.set(run, call); return call; };
  await h.begin('owner'); const old = await h.launch(); await readInTurn(h, old, risks);
  const first = await checkOf(old); await h.end();
  await h.begin('owner'); const a = await h.launch(), b = await h.launch('other');
  await readInTurn(h, a, risks); await readInTurn(h, b, outward);
  const second = await checkOf(b); await h.end();
  assert.deepEqual(listed(h, old, a, b), [[false, true, false]]);
  first.stuck = { reason: 'silent' }; await h.end();
  second.stuck = { reason: 'silent' }; await h.end(); await look(); await h.end(); await idle(h);
  assert.deepEqual(listed(h, old, a, b), [[false, true, false], [true, false, false], [false, false, true]]);
});

test('a notice confirmed after a check of its risk failed does not count as the reminder of that failure', async t => {
  for (const read of [true, false]) {
    const h = await pane(t);
    h.confirmAtTurnEnd();
    await h.begin('owner'); const id = await h.launch();
    if (read) { await readInTurn(h, id, risks); await h.end(); } else { await h.end(); await h.finish(id); }
    const check = await h.check(id);
    h.writeResult(check, []); await h.tools.role_result({ id: check }); await h.finish(check, [], { reason: 'error', exitCode: 1 });
    await h.end(); await h.end(); await idle(h);
    assert.deepEqual(reminders(h).map(text => text.includes(`Check ${check} did not end normally`)), [false, true], read ? 'a wake' : 'an end notice');
  }
});

test('a reminder confirmed only after a later turn counts for no risk it left out and for no check that failed since', async t => {
  for (const more of [false, true]) {
    const h = await pane(t), { send } = h.host.nativeSessions, sent = [];
    await h.begin('owner');
    const a = await h.launch(), b = more && await h.launch('other');
    await readInTurn(h, a, risks);
    if (b) h.s.calls.calls.set(b, { dispatch: true, key: b });
    h.host.nativeSessions.send = async (_id, _runtime, message) => { h.sent.push(message.text); sent.push(message.clientMessageId); return { status: 'queued' }; };
    await h.end(); await idle(h);
    await h.begin();
    const check = await h.check(a);
    h.writeResult(check, []); await h.tools.role_result({ id: check }); await h.finish(check, [], { reason: 'error', exitCode: 1 });
    if (b) await readInTurn(h, b, outward);
    await h.end(); await idle(h);
    h.host.roleInputEvent(h.s, { type: 'input.receipt', payload: { status: 'consumed', clientMessageId: sent[0] } });
    h.host.nativeSessions.send = send;
    await idle(h); await h.end(); await idle(h);
    const failed = reminders(h).map(text => text.includes(`Check ${check} did not end normally`));
    assert.deepEqual([failed, b && listed(h, a, b)], [[false, true], b && [[true, false], [true, true]]]);
  }
});

test('a builder that waits for the owner, is stuck or is lost releases the unchecked warning, also after a restart', async t => {
  for (const restarted of [false, true]) {
    for (const change of [{ awaiting: 'owner' }, { stuck: { reason: 'silent' } }, { reviewed: true }]) {
      const h = await pane(t), call = { dispatch: true };
      await h.begin('owner');
      const a = await h.launch(), b = await h.launch('other');
      h.s.calls.calls.set(b, call);
      await h.end(); await h.finish(a);
      if (restarted) { await h.restart(); h.s.calls.calls.set(b, call); }
      await idle(h);
      assert.deepEqual([reminders(h).length, h.shown], [1, []], 'it still works');
      Object.assign(call, change);
      await idle(h);
      assert.deepEqual([reminders(h).length, h.shown.length], [1, 1], JSON.stringify(change));
    }
  }
  const receipts = new Map(), h = await pane(t, (_cwd, id) => receipts.get(id) ?? null);
  await h.begin('owner');
  const a = await h.launch(), b = await h.launch('other');
  receipts.set(b, { started: true });
  await h.end(); await h.finish(a); await h.restart(); await idle(h);
  assert.deepEqual(h.shown, [], 'its receipt says it still runs');
  receipts.clear(); await h.restart(); await idle(h); await h.restart(); await idle(h);
  assert.deepEqual([reminders(h).length, h.shown.length], [1, 1], 'no record of it is left');
});

test('a waiver that also names a run of another conversation settles its own run and leaves that one as it is', async t => {
  const h = await pane(t), foreign = await risky(h, lock);
  const file = path.join(h.host.directory, 'role-delivery', h.s.roleDeliveryId, 'risk-checks.json'), before = fs.readFileSync(file, 'utf8');
  await h.restart('second');
  const own = await risky(h, lock), waive = runIds => h.tools.waive_check({ runIds, basis: 'owner-declined', reason: 'Not wanted' });
  const { available, runIds, notPending } = await waive([foreign, own]);
  assert.deepEqual([available, runIds, notPending], [true, [own], [foreign]]);
  assert.deepEqual([all(h).map(risk => risk.id), fs.readFileSync(file, 'utf8')], [[own], before]);
  await h.restart();
  assert.deepEqual((await waive([foreign])).runIds, [foreign], 'its own conversation still has it pending');
});
