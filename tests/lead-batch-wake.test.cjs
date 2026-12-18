// The roles a native lead starts in one turn are a batch: once listed, an end of a member waits in main (native-session/role-batches.cjs)
// at most COALESCE_MS for the ends that come with it, then the ends go as one notice in the lead's order, naming the members still
// running. Decisions, approvals, refusals and a member waiting to start wake the lead at once; restarts, a replaced or switching lead
// and a lost batch never lose a wake.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { leadRunRegistry, leadTurnFile, roleEndText, writeLeadTurn } = require('../electron/features/agents/lead-runs.cjs');
const { createNativeHost } = require('../electron/features/native-session/host.cjs');
const { COALESCE_MS, HOLD_MS, UNSEALED_MS } = require('../electron/features/native-session/role-batches.cjs');
const { AgentCalls } = require('../electron/features/agents/agent-calls.cjs');
const { SILENCE_MS } = require('../electron/features/agents/member-stuck.cjs');

const AGENTS = ['claude', 'codex', 'agy'];
const end = (id, fields) => ({ type: 'dispatch-end', id, reason: 'exit', exitCode: 0, ...fields });

// A native lead whose host is the real one; `restart()` builds the host anew on the same notice journal, as an app restart does.
function nativeLead(t, agent, { kind = 'local' } = {}) {
  const folder = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-batch-wake-')));
  t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
  const projectPath = fs.mkdtempSync(path.join(folder, 'project-')), runtime = fs.mkdtempSync(path.join(folder, 'runtime-'));
  const project = { id: 'project', kind, path: projectPath }, sent = [], marked = new Set(), checks = new Set(), receipts = new Map();
  const s = { agent, terminalId: 'pane', nativeRuntimeSessionId: agent + '-runtime', nativeStructured: true, sessionKey: randomUUID(),
    bootstrapFile: path.join(runtime, 'pane.json') };
  fs.writeFileSync(s.bootstrapFile, JSON.stringify({ projectId: s.terminalId, projectPath, sessionKey: s.sessionKey }), { mode: 0o600 });
  const key = (id, notice) => `${id}:${notice.kind}:${notice.id}`;
  const state = { clock: 1000, phase: 'stable', status: 'consumed' };
  const deps = { sessions: new Map([[s.terminalId, s]]), randomUUID, report: assert.ifError, now: () => state.clock,
    routing: { seatsInfo: () => ({ conductor: true }) }, hasRoleNotice: (id, notice) => marked.has(key(id, notice)),
    markRoleNotice: (id, notice) => marked.add(key(id, notice)), readRoleReceipt: async (_cwd, id) => receipts.get(id) ?? null,
    everyRoleBatch: check => { checks.add(check); return () => checks.delete(check); },
    nativeSessions: { switchState: () => ({ phase: state.phase, fromAgent: state.phase === 'stable' ? null : 'codex' }),
      async send(_id, runtime, message, source) { sent.push({ ...message, runtime, source }); return { status: state.status }; } } };
  const host = () => Object.assign(deps, createNativeHost(deps));
  host();
  t.after(() => deps.discardRoleEnds(s.terminalId));
  const registry = leadRunRegistry(s.bootstrapFile, folder, new Map(), () => state.clock);
  return { s, project, deps, sent, state, receipts, folder,
    // The roles one turn of the lead started (role-tools.cjs start_role) while the router's turn file named it, listed as its batch
    // once the turn ended (router.cjs → host.cjs leadTurnEnded); `sealed: false` for a turn whose end never came, its file left on
    // disk with `running` (the end was lost before the router saw it) or cleared without it (the end reached no host).
    batch: async (ids, { sealed = true, running = false } = {}) => {
      const turn = randomUUID(), record = { spec: { sessionKey: s.sessionKey }, ownerInputs: new Map(), leadTurn: { id: turn, state: 'automatic', inputs: [] } };
      writeLeadTurn(s.bootstrapFile, record);
      await registry.save(ids.map(id => ({ id, cwd: projectPath, calledAt: 1, batch: { id: turn } })));
      if (!running) writeLeadTurn(s.bootstrapFile, { ...record, leadTurn: null });
      if (sealed) await deps.leadTurnEnded({ terminalId: s.terminalId, bootstrapFile: s.bootstrapFile, kind }, turn);
      return { id: turn, ...(sealed && { members: ids }) };
    },
    read: id => registry.save([{ id, cwd: projectPath, calledAt: 1, answerRead: true }]),
    // The lead's tools found the run's receipt lost (role-tools.cjs refreshGroup).
    lost: (id, batch) => registry.save([{ id, cwd: projectPath, calledAt: 1, batch, end: `lost: unknown run ${id}`, observedEndAt: 1, lost: true }]),
    ended: (id, fields, lead = s, release) => deps.roleEnded(lead, project, end(id, fields), release),
    restart: host,
    checks,
    async check() { for (const check of [...checks]) await check(); },
    texts: () => sent.map(message => message.text) };
}

const told = (...ends) => ends.map(([id, fields]) => roleEndText(end(id, fields))).join('\n\n');
const still = (names, stuck = {}) => `[Agentrix] Still running in this batch: ${names.map(id => stuck[id] ? `${id} (stuck: ${stuck[id]})` : id).join(', ')}.`
  + ' Their ends come in a later notice.';

test('each native lead hears a whole batch once, in the order it started it, whatever ended it; a lone role still wakes it alone', async t => {
  for (const agent of AGENTS) {
    const h = nativeLead(t, agent), [a, b, c, alone] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
    await h.batch([a, b, c]);
    await h.ended(c, { reason: 'killed', exitCode: null, stoppedBy: 'owner' });
    await h.ended(a, { reason: 'timeout', exitCode: null });
    assert.deepEqual(h.sent, [], `${agent}: no wake before the whole batch has ended`);
    await h.ended(b, { reason: 'killed', exitCode: null });
    assert.deepEqual(h.texts(), [told([a, { reason: 'timeout', exitCode: null }], [b, { reason: 'killed', exitCode: null }],
      [c, { reason: 'killed', exitCode: null, stoppedBy: 'owner' }])], `${agent}: one notice in the lead's order`);
    assert.equal(h.sent[0].source, 'system');
    // Each end replayed later (its outbox after a restart) is already told.
    for (const id of [a, b, c]) await h.ended(id);
    await h.ended(alone);
    assert.deepEqual(h.texts().slice(1), [told([alone])], `${agent}: a role started on its own wakes the lead on its own`);
  }
});

test('a decision, an approval or a refused operation wakes the lead at once with the ends so far; the rest of the batch still goes once', async t => {
  const urgent = {
    decision: { event: { needsDecision: true } },
    approval: { result: { seat: 'backend', answer: 'Done, one approval left.', needsDecision: null, needsApproval: [{ action: 'Publish', reason: 'Release' }] } },
    refusal: { event: { refused: [{ action: 'Write', target: 'secrets.json', reason: 'scope' }] } },
  };
  for (const [name, { event, result }] of Object.entries(urgent)) {
    const h = nativeLead(t, 'claude'), [a, b, c] = [randomUUID(), randomUUID(), randomUUID()];
    h.deps.readLeadHandback = async (_s, _project, id) => id === b ? result ?? null : null;
    await h.batch([a, b, c]);
    await h.ended(a);
    assert.equal(h.sent.length, 0);
    await h.ended(b, event);
    assert.equal(h.sent.length, 1, `${name}: the lead is woken at once`);
    assert.equal(h.sent[0].text, [roleEndText(end(a)), roleEndText(end(b, event), result)].join('\n\n'), `${name}: with the batch's ends so far`);
    await h.ended(c);
    assert.deepEqual(h.texts().slice(1), [told([c])], `${name}: the rest of the batch goes on its own wake`);
  }
});

test('an app restart loses no batch: the ends its outbox gives back wait again and the batch still wakes the lead once', async t => {
  for (const agent of AGENTS) {
    const h = nativeLead(t, agent), [a, b] = [randomUUID(), randomUUID()];
    await h.batch([a, b]);
    await h.ended(a);
    h.restart();
    await h.ended(a);
    assert.equal(h.sent.length, 0, `${agent}: still waiting after the restart`);
    await h.ended(b);
    assert.deepEqual(h.texts(), [told([a], [b])], `${agent}: one wake with both`);
  }
});

test('a restarted batch keeps the interruption reason from a receipt settled without a provider', async t => {
  const h = nativeLead(t, 'codex'), id = randomUUID();
  await h.batch([id]);
  h.restart();
  const end = { reason: 'restart-interrupted', exitCode: 1 };
  h.receipts.set(id, { ended: { ...end, agent: null }, settled: true, exitCode: 1 });
  await h.deps.resumeRoleBatches(h.s, h.project);
  await h.deps.resumeRoleBatches(h.s, h.project);
  assert.deepEqual(h.texts(), [told([id, end])]);
});

test('a lead restarted or switching while its batch runs is woken once, by its current session', async t => {
  for (const agent of AGENTS) {
    const h = nativeLead(t, agent), [a, b, c, d] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
    await h.batch([a, b]);
    await h.ended(a);
    const restarted = { ...h.s, nativeRuntimeSessionId: agent + '-restarted' };
    h.deps.sessions.set(h.s.terminalId, restarted);
    await h.ended(b, {}, restarted);
    assert.deepEqual(h.sent.map(message => [message.runtime, message.text]), [[agent + '-restarted', told([a], [b])]]);
    await h.batch([c, d]);
    await h.ended(c, {}, restarted);
    h.state.phase = 'staged';
    await h.ended(d, {}, restarted);
    assert.equal(h.sent.length, 1, `${agent}: the batch waits out the switch`);
    h.state.phase = 'stable';
    await h.deps.flushRoleEnds(h.s.terminalId);
    await h.deps.flushRoleEnds(h.s.terminalId);
    assert.deepEqual(h.texts().slice(1), [told([c], [d])], `${agent}: once the switch settles, once`);
  }
});

test('a handback read spanning a complete switch follows the same conversation only, once', async t => {
  for (const same of [true, false]) {
    const h = nativeLead(t, 'codex'), id = randomUUID(), result = Promise.withResolvers();
    h.s.roleDeliveryId = randomUUID();
    h.deps.readLeadHandback = () => result.promise;
    const reading = h.ended(id);
    const next = { ...h.s, nativeRuntimeSessionId: 'next', roleDeliveryId: same ? h.s.roleDeliveryId : randomUUID() };
    h.deps.sessions.set('pane', next);
    result.resolve({ answer: 'Needs a decision.' });
    await reading;
    await h.deps.flushRoleEnds('pane');
    assert.deepEqual(h.sent.map(message => message.runtime), same ? ['next'] : []);
  }
});

test('overlapping mode changes tell the final mode once, keeping the interrupted turn', async t => {
  const h = nativeLead(t, 'codex'), done = Promise.withResolvers();
  let first = true;
  h.deps.nativeSessions.applyMode = async () => { const stopped = first; first = false; return stopped; };
  h.deps.adapterOf = () => ({ notes: { message: send => ({ send }) } });
  h.deps.routing.modeNote = (project, session, agent, stopped) => stopped ? 'continue' : 'changed';
  h.deps.nativeSessions.send = async (id, runtime, message) => { h.sent.push(message); done.resolve(); };
  for (let i = 0; i < 3; i++) h.deps.tellMode(h.s, h.project);
  await done.promise;
  assert.deepEqual(h.texts(), ['continue']);
});

test('a batch the run list no longer describes, or one never listed, lets its ends go one by one', async t => {
  const h = nativeLead(t, 'codex'), [a, b, c, d] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
  await h.batch([a, b]);
  await h.ended(a);
  assert.equal(h.sent.length, 0);
  for (const file of fs.readdirSync(path.dirname(h.s.bootstrapFile))) {
    if (file.startsWith('lead-runs-') && file.endsWith('.json')) fs.writeFileSync(path.join(path.dirname(h.s.bootstrapFile), file), '{}', { mode: 0o600 });
  }
  await h.check();
  assert.deepEqual(h.texts(), [told([a])], 'the held end goes on its own once the list is unreadable');
  await h.ended(b);
  assert.deepEqual(h.texts().slice(1), [told([b])]);
  await h.batch([c, d], { sealed: false });
  await h.ended(c);
  await h.check();
  assert.equal(h.sent.length, 2, 'an unlisted batch waits for its list while its starts may still settle');
  h.state.clock += 120_001;
  await h.check();
  assert.deepEqual(h.texts().slice(2), [told([c])], 'and lets its ends go one by one once that wait is over');
});

test('a batch whose turn end was lost while its turn file stays lets each end go alone once UNSEALED_MS passed, and never twice', async t => {
  assert.equal(UNSEALED_MS, HOLD_MS, 'no end waits longer for an unlisted batch than for a listed one');
  for (const agent of AGENTS) {
    const h = nativeLead(t, agent), [a, b] = [randomUUID(), randomUUID()];
    await h.batch([a, b], { sealed: false, running: true });
    assert.ok(fs.existsSync(leadTurnFile(h.s.bootstrapFile)), `${agent}: Agentrix still takes the turn for running`);
    await h.ended(a);
    h.state.clock += UNSEALED_MS - 1;
    await h.check();
    assert.deepEqual(h.sent, [], `${agent}: the end waits for its batch until then`);
    h.state.clock += 1;
    await h.check();
    assert.deepEqual(h.texts(), [told([a])], `${agent}: then it goes alone, by the single end's way`);
    await h.check();
    await h.ended(a);
    assert.equal(h.sent.length, 1, `${agent}: a later look or a replayed end tells it no second time`);
    await h.ended(b);
    h.state.clock += UNSEALED_MS;
    await h.check();
    assert.deepEqual(h.texts().slice(1), [told([b])], `${agent}: the next end of the batch waits anew, at most as long`);
    assert.equal(h.checks.size, 0);
  }
});

test('a result the lead read in the owner\'s turn is left out of the batch\'s notice; a member waiting to start, or ended unheard, wakes it', async t => {
  const h = nativeLead(t, 'claude'), [a, b, c] = [randomUUID(), randomUUID(), randomUUID()];
  await h.batch([a, b, c]);
  await h.ended(a);
  h.deps.roleInputEvent(h.s, { type: 'turn.started', payload: { origin: 'user', clientMessageId: 'owner-1' } });
  await h.read(a);
  await h.ended(b);
  await h.ended(c);
  assert.deepEqual(h.texts(), [told([b], [c])], 'only what the lead has not read');
  const [d, e, f] = [randomUUID(), randomUUID(), randomUUID()];
  await h.batch([d, e, f]);
  await h.ended(d);
  h.receipts.set(e, { waiting: { message: 'waiting for sandbox permissions' } });
  await h.check();
  assert.deepEqual(h.texts().slice(1), [told([d])], 'a member waiting to start wakes the lead with the ends so far');
  h.receipts.set(e, { ended: { agent: 'claude', reason: 'exit', exitCode: 0 } });
  await h.ended(f);
  await h.check();
  assert.deepEqual(h.texts().slice(2), [told([e], [f])], 'an end the app never heard is read from its receipt');
  await h.ended(e);
  assert.equal(h.sent.length, 3, 'and its late end is not told again');
});

test('an SSH lead, whose run list stays on the server, is woken by each end as before', async t => {
  const h = nativeLead(t, 'claude', { kind: 'ssh' }), [a, b] = [randomUUID(), randomUUID()];
  await h.batch([a, b]);
  await h.ended(a);
  await h.ended(b);
  assert.deepEqual(h.texts(), [told([a]), told([b])]);
});

test('an SSH role still reaches its lead while a mode save is pending and after it takes effect', async t => {
  const h = nativeLead(t, 'claude', { kind: 'ssh' });
  h.deps.routing.seatsInfo = () => ({ conductor: false });
  h.s.remoteConnection = { appliedRouting: { conductor: true } };
  const before = randomUUID(), after = randomUUID();
  await h.ended(before, { needsDecision: true });
  h.s.remoteConnection.appliedRouting.conductor = false;
  await h.ended(after, { needsDecision: true });
  assert.deepEqual(h.sent.map(item => item.clientMessageId), [before, after]);
});

test('an SSH role held through a cancelled switch reaches the same conversation once without a local run list', async t => {
  const h = nativeLead(t, 'claude', { kind: 'ssh' }), id = randomUUID();
  delete h.s.bootstrapFile;
  h.state.phase = 'waiting-turn';
  await h.ended(id, { needsDecision: true });
  h.state.phase = 'stable';
  await h.deps.flushRoleEnds('pane');
  await h.deps.flushRoleEnds('pane');
  assert.deepEqual(h.sent.map(item => item.clientMessageId), [id]);
  await h.ended(id);
  h.state.phase = 'waiting-turn';
  const late = randomUUID(), discarded = [];
  h.deps.dispatchRefused = value => discarded.push(value.id);
  await h.ended(late);
  h.state.phase = 'stable';
  h.deps.sessions.set('pane', { ...h.s, nativeSpec: { leadScope: randomUUID() } });
  await h.deps.flushRoleEnds('pane');
  assert.equal(h.sent.length, 1, 'a new conversation cannot inherit a previous role');
  assert.deepEqual(discarded, [late]);
});

test('an SSH lead keeps every held end across the local outbox limit and a refused delivery', async t => {
  const h = nativeLead(t, 'claude', { kind: 'ssh' }), ids = Array.from({ length: 129 }, () => randomUUID());
  h.state.phase = 'waiting-turn';
  for (const id of ids) await h.ended(id);
  h.state.phase = 'stable';
  h.state.status = 'rejected';
  await h.deps.flushRoleEnds('pane');
  h.state.status = 'consumed';
  h.sent.length = 0;
  await h.deps.flushRoleEnds('pane');
  await h.deps.flushRoleEnds('pane');
  assert.deepEqual(h.sent.map(message => message.clientMessageId), ids);
});

test('an SSH reconnect delivers both a role end and a system notice received during replacement startup', async t => {
  const { createRouter } = require('../electron/features/native-session/router.cjs');
  const { createEventStream } = require('../electron/features/native-session/events.cjs');
  const h = nativeLead(t, 'codex', { kind: 'ssh' }), id = randomUUID(), streams = [];
  delete h.s.bootstrapFile;
  const provider = { create(spec, emit) {
    const stream = createEventStream(spec, emit);
    streams.push(stream);
    return { start() {
      stream.publish('session.state', { state: 'starting', reason: null });
      stream.publish('session.state', { state: 'idle', reason: null });
    }, snapshot: stream.snapshot, close() {}, send(input) { h.sent.push(input); return { status: 'consumed' }; } };
  } };
  const router = createRouter({ codex: provider, claude: {}, settings: { get: () => ({}) }, reconnectOptions: { delays: [0] },
    resolveSpec: () => ({ owner: 'gui', kind: 'ssh', projectId: h.project.id, terminalId: 'pane', sessionKey: h.s.sessionKey }),
    settleLeadSwitch: h.deps.nativeRouterOptions(null, provider, provider).settleLeadSwitch,
    emit(event) {
      if (event.type !== 'session.state' || event.payload.state !== 'starting' || streams.length !== 2) return;
      const next = { ...h.s, nativeRuntimeSessionId: event.runtimeSessionId };
      h.deps.sessions.set('pane', next);
      void h.ended(id, { needsDecision: true }, next);
      void h.deps.deliverSystemNotice(next, h.project, { key: 'watch', text: 'check done' });
    } });
  t.after(() => router.close());
  h.deps.nativeSessions = router;
  await router.start('pane', { agent: 'codex' });
  streams[0].publish('session.state', { state: 'disconnected', reason: 'connection_lost' });
  await router.settled();
  assert.deepEqual(h.texts().sort(), [told([id, { needsDecision: true }]), 'check done'].sort());
});

test('a member the pane\'s own check finds stuck lets the held ends go at once, naming it; its own end comes later on its own', async t => {
  const h = nativeLead(t, 'claude'), [a, b] = [randomUUID(), randomUUID()];
  await h.batch([a, b]);
  await h.ended(a);
  const calls = new AgentCalls({ local: true, now: () => h.state.clock, workerAlive: () => true });
  t.after(() => calls.dispose());
  const call = { id: `dispatch:${b}`, key: b, dispatch: true };
  calls.calls.set(call.id, call);
  h.s.calls = calls;
  const activity = { createdAt: 0, activity: { confirmedAt: 900, lastMessageAt: h.state.clock, commandRunning: false, workerPid: 4242 } };
  calls.observeDispatchActivity(call, activity, true);
  await h.check();
  assert.equal(h.sent.length, 0, 'a member still talking is not stuck');
  h.state.clock += SILENCE_MS;
  calls.observeDispatchActivity(call, activity, true);
  assert.equal(call.stuck?.reason, 'silent');
  await h.check();
  assert.deepEqual(h.texts(), [`${told([a])}\n\n${still([b], { [b]: 'silent' })}`]);
  call.done = true;
  await h.ended(b);
  assert.deepEqual(h.texts().slice(1), [told([b])]);
});

test('a listed end wakes the lead once COALESCE_MS passed, naming the members still running; the rest still go together, and a flush lets a wait go', async t => {
  const h = nativeLead(t, 'codex'), [a, b, c, d] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
  assert.deepEqual([COALESCE_MS, HOLD_MS], [1500, 5 * 60_000]);
  await h.batch([a, b, c, d]);
  await h.ended(a);
  h.state.clock += COALESCE_MS - 1;
  await h.check();
  assert.equal(h.sent.length, 0);
  h.state.clock += 1;
  await h.check();
  assert.deepEqual(h.texts(), [`${told([a])}\n\n${still([b, c, d])}`]);
  await h.ended(b);
  await h.ended(c);
  assert.equal(h.sent.length, 1);
  await h.ended(d);
  assert.deepEqual(h.texts().slice(1), [told([b], [c], [d])], 'the later ends wait anew and go together');
  const [e, f] = [randomUUID(), randomUUID()];
  await h.batch([e, f]);
  await h.ended(e);
  await h.deps.flushRoleEnds(h.s.terminalId);
  assert.deepEqual(h.texts().slice(2), [`${told([e])}\n\n${still([f])}`]);
  assert.equal(h.checks.size, 0);
});

test('closing the pane clears its waits; a lead away while restarting loses nothing and is told once it is back', async t => {
  const h = nativeLead(t, 'claude'), [a, b] = [randomUUID(), randomUUID()], released = [];
  await h.batch([a, b]);
  await h.ended(a, {}, h.s, replay => released.push(replay));
  assert.equal(h.checks.size, 1);
  h.deps.discardRoleEnds(h.s.terminalId);
  assert.equal(h.checks.size, 0, 'no check runs on for a closed pane');
  assert.deepEqual(released, [false]);
  const reopened = { ...h.s, nativeRuntimeSessionId: 'reopened' };
  h.deps.sessions.set(h.s.terminalId, reopened);
  await h.ended(b, {}, reopened);
  assert.deepEqual(h.sent, [], 'the reopened pane hears nothing of the closed one\'s wait');

  const g = nativeLead(t, 'codex'), [c, d] = [randomUUID(), randomUUID()];
  await g.batch([c, d]);
  await g.ended(c);
  g.deps.sessions.delete(g.s.terminalId);
  g.state.clock += HOLD_MS;
  await g.check();
  assert.deepEqual(g.sent, [], 'nothing goes while the pane has no session');
  const back = { ...g.s, nativeRuntimeSessionId: 'back' };
  g.deps.sessions.set(g.s.terminalId, back);
  await g.check();
  assert.deepEqual(g.sent.map(message => [message.runtime, message.text]), [['back', `${told([c])}\n\n${still([d])}`]]);
});

test('a held end of the previous conversation does not wake the lead\'s new conversation', async t => {
  const h = nativeLead(t, 'claude'), [a, b] = [randomUUID(), randomUUID()];
  h.deps.readLeadHandback = async (s, _project, id) => s.nativeSpec?.leadScope ? null : { seat: 'backend', answer: `Answer of ${id}.` };
  await h.batch([a, b]);
  await h.ended(a);
  assert.equal(h.sent.length, 0);
  const leadScope = randomUUID(), saved = JSON.parse(fs.readFileSync(h.s.bootstrapFile, 'utf8'));
  fs.writeFileSync(h.s.bootstrapFile, JSON.stringify({ ...saved, leadScope }), { mode: 0o600 });
  h.s.nativeSpec = { leadScope };
  await h.check();
  await h.ended(b);
  assert.deepEqual(h.sent, [], 'neither the held end nor the batch\'s later one reaches the new conversation');
});

test('a batch let go twice while the lead cannot take it is told once with both parts, and every hold is freed', async t => {
  const h = nativeLead(t, 'claude'), ids = [randomUUID(), randomUUID(), randomUUID(), randomUUID(), randomUUID()], released = new Map();
  const [a, b, c, d, e] = ids, ended = id => h.ended(id, {}, h.s, replay => released.set(id, replay));
  await h.batch(ids);
  await ended(a);
  await ended(b);
  h.state.phase = 'staged';
  h.receipts.set(c, { waiting: { message: 'waiting for sandbox permissions' } });
  await h.check();
  h.state.phase = 'stable';
  h.receipts.delete(c);
  await ended(c);
  h.state.phase = 'staged';
  for (const id of [d, e]) h.receipts.set(id, { ended: { agent: 'claude', reason: 'exit', exitCode: 0 } });
  await h.check();
  assert.equal(h.sent.length, 0, 'both parts wait out the switch');
  h.state.phase = 'stable';
  await h.deps.flushRoleEnds(h.s.terminalId);
  assert.deepEqual(h.texts(), [told([a], [b], [c], [d], [e])]);
  assert.deepEqual([a, b, c].map(id => released.get(id)), [false, false, false]);
});

test('an end of a listed batch wakes the lead once COALESCE_MS passed, and ends that come within it wake it together', async t => {
  for (const agent of AGENTS) {
    const h = nativeLead(t, agent), [a, b, c] = [randomUUID(), randomUUID(), randomUUID()];
    await h.batch([a, b, c]);
    await h.ended(a);
    assert.equal(h.checks.size, 1, `${agent}: one look while the end waits`);
    h.state.clock += COALESCE_MS;
    await h.check();
    assert.deepEqual(h.texts(), [`${told([a])}\n\n${still([b, c])}`], `${agent}: an idle role is told at once, the running ones named`);
    await h.ended(b);
    h.state.clock += COALESCE_MS - 1;
    await h.ended(c);
    assert.deepEqual(h.texts().slice(1), [told([b], [c])], `${agent}: two ends within the window wake the lead once`);
    assert.equal(h.checks.size, 0);
  }
});

test('in a batch of five, one early wake leaves the others to wake the lead once together', async t => {
  const h = nativeLead(t, 'codex'), ids = [randomUUID(), randomUUID(), randomUUID(), randomUUID(), randomUUID()], [a, b, c, d, e] = ids;
  await h.batch(ids);
  await h.ended(a);
  await h.ended(b, { needsDecision: true });
  await h.ended(c);
  await h.ended(d);
  assert.equal(h.sent.length, 1);
  await h.ended(e);
  assert.deepEqual(h.texts(), [told([a], [b, { needsDecision: true }]), told([c], [d], [e])]);
});

test('a member that failed to start after it was starting, or was found lost, counts as ended; a receipt end the lead must act on goes at once', async t => {
  const h = nativeLead(t, 'claude'), [a, b] = [randomUUID(), randomUUID()];
  await h.batch([a, b]);
  await h.ended(a);
  h.receipts.set(b, { settled: true, exitCode: 1, startFailed: { type: 'dispatch.start-failed', id: b, code: 'spawn', message: 'spawn failed' } });
  await h.check();
  assert.deepEqual(h.texts(), [told([a], [b, { reason: 'error', exitCode: 1 }])]);

  const [c, d] = [randomUUID(), randomUUID()], batch = await h.batch([c, d]);
  await h.ended(c);
  await h.lost(d, batch);
  await h.check();
  assert.deepEqual(h.texts().slice(1), [told([c])], 'a lost member is not waited for');

  const [e, f, g] = [randomUUID(), randomUUID(), randomUUID()];
  await h.batch([e, f, g]);
  await h.ended(e);
  h.receipts.set(f, { ended: { agent: 'claude', reason: 'exit', exitCode: 0, needsDecision: true } });
  await h.check();
  assert.deepEqual(h.texts().slice(2), [told([e], [f, { needsDecision: true }])], 'a decision read from a receipt wakes the lead at once');

  const [i, j] = [randomUUID(), randomUUID()];
  await h.batch([i, j]);
  h.receipts.set(j, { waiting: { message: 'waiting for sandbox permissions' } });
  await h.ended(i);
  assert.deepEqual(h.texts().slice(3), [told([i])], 'the first wait looks at once for a member waiting to start');
});

test('a batch of six or more is told whole; past the input limit each handback is cut to its share and points to role_result', async t => {
  const h = nativeLead(t, 'codex'), ids = Array.from({ length: 7 }, () => randomUUID()), answers = new Map();
  h.deps.readLeadHandback = async (_s, _project, id) => answers.has(id) ? { seat: 'backend', answer: answers.get(id) } : null;
  for (const id of ids) answers.set(id, `Answer of ${id}.`);
  await h.batch(ids);
  for (const id of ids) await h.ended(id);
  assert.deepEqual(h.texts(), [ids.map(id => roleEndText(end(id), { seat: 'backend', answer: answers.get(id) })).join('\n\n')]);

  const large = Array.from({ length: 6 }, () => randomUUID());
  answers.set(large[0], 'short answer');
  for (const id of large.slice(1)) answers.set(id, '结果'.repeat(100_000));
  await h.batch(large);
  for (const id of large) await h.ended(id);
  const text = h.texts()[1];
  assert.ok(Buffer.byteLength(text) <= 960 * 1024, `${Buffer.byteLength(text)} bytes`);
  assert.ok(text.includes(roleEndText(end(large[0]), { seat: 'backend', answer: 'short answer' })), 'a short handback stays whole');
  for (const id of large.slice(1)) {
    assert.ok(text.includes(`[Agentrix] backend (${id})`), id);
    assert.ok(text.includes(`其余用 role_result 读取（${id}）`), id);
  }
  const at = large.map(id => text.indexOf(`(${id})`));
  assert.deepEqual(at.toSorted((x, y) => x - y), at, 'in the lead\'s order');
});
