const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { createNativeHost } = require('../electron/features/native-session/host.cjs');
const { createRouter } = require('../electron/features/native-session/router.cjs');
const { createEventStream } = require('../electron/features/native-session/events.cjs');
const { CompletionWork } = require('../electron/completion-work.cjs');
const { createSwitchHost } = require('../electron/features/terminal/switch-host.cjs');
const { createTurnActivity } = require('../electron/features/terminal-events/turn-activity.cjs');
const { createRoleNotices } = require('../electron/features/terminal-events/role-notices.cjs');
const { bindRoleConversation, readLeadHandback, isNoticeText, leadRunRegistry } = require('../electron/features/agents/lead-runs.cjs');
const { createDispatchControl, requestControl } = require('../electron/features/agents/dispatch-control.cjs');
const { resolveRegistration } = require('../electron/features/agents/dispatch-registration.cjs');
const { createRoleTools } = require('../integration/role-tools.cjs');
const { readRoleResultFile } = require('../integration/role-artifacts.cjs');
const { started, ended } = require('./helpers/dispatch-events.cjs');

const risks = [{ kind: 'access', where: 'login', why: 'Changes permissions' }];
const write = (file, value) => fs.writeFileSync(file, JSON.stringify(value), { mode: 0o600 });
const seat = { model: 'sonnet', effort: 'high' };
const notice = text => text.startsWith('[Agentrix] Risk check ');

// A real lead, signed launches, result files and durable delivery folder with a scripted provider and worker.
async function pane(t) {
  const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-risk-')));
  const project = { id: 'project', kind: 'local', path: fs.mkdtempSync(path.join(directory, 'project-')) };
  let at = 10, stream, router, tools, s, file, sealing;
  const sent = [], shown = [], arms = [], folders = new Map(), now = () => at;
  const resultFile = id => path.join(folders.get(id), 'result.json');
  function writeResult(id, value = risks) {
    if (folders.has(id)) write(resultFile(id), { format: 'agentrix.role-result', version: 1, runId: id,
      source: 'finish-role', at, calls: 1, answer: 'File answer', needsDecision: [], needsApproval: [], findings: [], ...(value && { risks: value }) });
  }
  const host = { directory, now, sessions: new Map(), randomUUID, report: assert.ifError, runBatchCheck: async () => ({ command: 'npm test', exitCode: 0, ms: 1 }),
    store: { findTerminal: () => ({ project }), expectCompletion: (_, armed) => arms.push(armed) },
    routing: { seatsInfo: () => ({ conductor: true, fresh: ['inspect'] }) },
    readLeadHandback: (session, p, id) => readLeadHandback(session, p, id, {
      readStored: () => ({ state: 'ended', source: 'finish-role', answer: 'Saved answer', seat: 'build' }),
      readArtifact: readRoleResultFile,
    }),
    nativeSessions: { async send(_id, _runtime, message, source) {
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
  return { host, project, sent, shown, arms, restart, writeResult, get s() { return s; }, get tools() { return tools; }, state: () => JSON.parse(fs.readFileSync(file)),
    begin: (source = 'system') => router.send('pane', s.nativeRuntimeSessionId, { clientMessageId: randomUUID(), text: 'task' }, source),
    end(status = 'completed') { stream.publish('turn.completed', { status }); return sealing; },
    async launch(name = 'build', wakeAlone = true) {
      return (await tools.start_role({ seat: name, title: 'Task', brief: 'Check', readOnly: true, wakeAlone })).id;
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
    assert.deepEqual([h.state().rounds.flatMap(row => row.risks).map(item => item.checkedBy), h.s.completionWork.notifications.size], [[check], 0]);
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
  assert.deepEqual([h.sent.filter(notice), h.s.completionWork.notifications.size], [[], 0]);
  await h.begin(); await h.finish(await h.launch(), []); await h.end();
  assert.deepEqual([h.sent.filter(notice), h.s.completionWork.notifications.size], [[], 0]);
  for (const source of ['system', 'system', 'owner']) {
    const before = h.sent.filter(notice).length;
    await h.begin(source);
    const fix = await h.launch('other');
    await h.finish(fix); await h.end();
    assert.deepEqual([h.sent.filter(notice).length, h.sent.at(-1).includes(fix)], [before + 1, true]);
    await h.begin(); await h.tools.waive_check({ runIds: [fix], reason: 'Covered by its own test' }); await h.end();
    assert.deepEqual([h.sent.filter(notice).length, h.shown, h.s.completionWork.notifications.size], [before + 1, [], 0]);
  }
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
  assert.deepEqual([h.sent.filter(notice).length, h.shown, h.arms], [1, ['高风险改动未经独立检查。'], [false]]);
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
  for (const other of [owner, randomUUID()]) assert.equal((await raw({ runIds: [id, other], reason })).available, false);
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

test('interruption and failure release completion but the next normal turn still asks for the check', async t => {
  for (const status of ['interrupted', 'failed']) {
    const h = await pane(t);
    await h.begin('owner'); await h.finish(await h.launch()); await h.end(status);
    assert.deepEqual([h.s.completionWork.state({ state: 'interrupted' }), h.sent.filter(notice)], ['interrupted', []]);
    await h.begin(); await h.end();
    assert.deepEqual([h.s.completionWork.state({ state: 'complete' }), h.sent.filter(notice).length], ['working', 1]);
  }
});

test('switching conversations restores only the current risk hold and leaves other pending inputs alone', async t => {
  const h = await pane(t);
  await h.begin('owner'); await h.finish(await h.launch()); await h.end();
  h.s.completionWork.notifications.add('other');
  await h.restart('new', h.s);
  assert.deepEqual([...h.s.completionWork.notifications], ['other']);
  await h.restart('thread', h.s);
  assert.deepEqual([h.s.completionWork.notifications.size, h.sent.filter(notice).length], [2, 1]);
});

test('a waiver or later check releases an idle completion once without arming another', async t => {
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
    assert.equal(s.codexActivity, 'working');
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
  assert.deepEqual([h.sent.filter(notice).length, !!h.state().rounds[0].wake], [1, true]);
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
    assert.deepEqual([h.state().rounds[0].risks.length, h.s.completionWork.notifications.size], [3, 0]);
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
