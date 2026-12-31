const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { createNativeHost } = require('../electron/features/native-session/host.cjs');
const { createHostInputs, roleInputDirectory } = require('../electron/features/native-session/host-inputs.cjs');
const { createRouter } = require('../electron/features/native-session/router.cjs');
const { registerIpc } = require('../electron/features/native-session/ipc.cjs');
const { createRoleNotices } = require('../electron/features/terminal-events/role-notices.cjs');
const { createDispatchIntake } = require('../electron/features/agents/dispatch-intake.cjs');
const { ownerDecisionsOf } = require('../electron/app/owner-decisions.cjs');
const { createRoomObservations } = require('../electron/app/room-host.cjs');
const { AgentCalls } = require('../electron/features/agents/agent-calls.cjs');
const { dispatchFrame, verifyDispatchFrame } = require('../electron/features/agents/dispatch-events.cjs');

function remote(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-remote-end-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const project = { kind: 'ssh', id: 'project', path: '/remote/repo' }, record = {}, threadId = randomUUID();
  const sent = [], refused = [], root = path.join(directory, 'native-session');
  const h = { directory, sessions: new Map(), nativeSpecs: new Map(), randomUUID, findProject: () => project,
    store: { settings: {}, findTerminal: () => ({ project, record }) }, report: assert.ifError, dispatchRefused: e => refused.push(e.id),
    nativeSessions: { switchState: () => ({ phase: h.phase ?? 'stable' }), async send(_, runtime, message) {
      sent.push(message.clientMessageId);
      return { status: h.status ?? 'consumed' };
    } } };
  function restart(thread = threadId, agent = 'agy') {
    record.restore = { agent, threadId: thread };
    h.sessions.clear();
    Object.assign(h, createRoleNotices(h), createNativeHost(h));
    const spec = createHostInputs(h).nativeSpec('pane', agent, true);
    h.s = { ...spec, nativeSpec: spec, nativeRuntimeSessionId: randomUUID(), nativeStructured: true };
    h.sessions.set('pane', h.s);
  }
  restart();
  // SSH binds the inbox as soon as the pane returns. Observe its delivery without initiating another sweep.
  async function bind() {
    const done = Promise.withResolvers();
    const intake = createDispatchIntake({ ...h, flushRoleEnds: id => h.flushRoleEnds(id).then(done.resolve, done.reject) });
    intake.bindDispatchInbox(h.s, project);
    try { await done.promise; } finally { intake.disposeDispatchInbox(); }
  }
  const flush = () => h.flushRoleEnds('pane');
  const end = (id, release) => h.roleEnded(h.s, project, { type: 'dispatch-end', id, reason: 'exit', exitCode: 0 }, release);
  const marked = id => h.hasRoleNotice('pane', { id, kind: 'finished' });
  return { h, project, root, sent, refused, restart, bind, flush, end, marked };
}

test('resuming explicit SSH history binds both the pane and the runtime before the inbox can wake it', async t => {
  for (const choice of ['default', 'same', 'other']) {
    const { h, bind, sent, refused, end } = remote(t), id = randomUUID(), original = h.s.nativeSpec.providerSessionId;
    h.phase = 'preparing';
    await end(id);
    h.sessions.clear();
    h.phase = 'stable';
    Object.assign(h, createHostInputs(h), createNativeHost(h));
    const { resolveSpec, conversationChanged } = h.nativeRouterOptions(), handlers = {};
    const thread = choice === 'other' ? randomUUID() : original;
    const provider = { create(runtime) {
      const spec = h.nativeSpecs.get('pane');
      h.s = { ...spec, nativeSpec: spec, nativeRuntimeSessionId: runtime.runtimeSessionId, nativeStructured: true };
      h.sessions.set('pane', h.s);
      return { async resume() {
        assert.deepEqual([runtime.providerSessionId, spec.providerSessionId, runtime.leadScope], [thread, thread, spec.leadScope]);
        await bind();
        return { providerSessionId: thread };
      }, snapshot: () => ({ state: 'idle' }), close() {} };
    } };
    const router = createRouter({ resolveSpec, conversationChanged, agy: provider, claude: provider, codex: provider, settings: { get: () => ({}) }, emit() {} });
    registerIpc({ router, handle: (name, fn) => { handlers[name] = fn; } });
    try { await handlers['native:resume']('pane', { agent: 'agy', ...(choice !== 'default' && { sessionId: thread }) }); }
    finally { await router.close(); }
    assert.deepEqual([sent, refused], choice === 'other' ? [[], [id]] : [[id], []]);
  }
});

test('an SSH takeover uses the original binding for legacy ends and ends received while verification is pending', async t => {
  for (const timing of ['legacy', 'live', 'before', 'after']) {
    const legacy = timing === 'legacy';
    const { h, bind, sent, refused, end, restart, project } = remote(t), old = randomUUID(), fresh = randomUUID();
    const dir = roleInputDirectory(h, 'pane'), key = path.join(dir, 'lead-scope');
    h.phase = 'preparing';
    const { agent, providerSessionId, leadScope } = h.s.nativeSpec;
    if (legacy) {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      fs.writeFileSync(key, JSON.stringify(leadScope), { mode: 0o600 });
      const scope = createHash('sha256').update(JSON.stringify([project.id, 'pane', agent, providerSessionId, null, leadScope])).digest('hex');
      fs.writeFileSync(path.join(dir, old + '.json'), JSON.stringify({ projectId: project.id, scope, event: { id: old, reason: 'exit' } }), { mode: 0o600 });
    } else {
      await end(old);
      fs.renameSync(key, key + '.saved');
    }
    restart();
    await bind();
    if (!legacy) await end(fresh);
    h.phase = 'stable';
    const next = { ...h.s.nativeSpec, agent: 'codex', providerSessionId: randomUUID() };
    h.s = { ...h.s, ...next, nativeSpec: next, nativeRuntimeSessionId: randomUUID() };
    h.sessions.set('pane', h.s);
    await bind();
    if (!legacy) {
      assert.deepEqual([sent, refused, next.leadScopePending], [[], [], true]);
      if (timing === 'before') restart(next.providerSessionId, next.agent);
      fs.renameSync(key + '.saved', key);
      if (timing === 'after') restart(next.providerSessionId, next.agent);
    }
    await bind();
    await bind();
    assert.deepEqual([sent.sort(), refused], [legacy ? [old] : [old, fresh].sort(), []]);
  }
});

async function pollExit(s, end) {
  const { calls } = s, call = calls.calls.get(end.id);
  s.remoteConnection.request = async () => ({ alive: false, receipt: { ended: { ...end, agent: 'claude' }, endedAt: end.endedAt } });
  for (const at of [10000, 16000]) {
    calls.now = () => at;
    await calls.checkRemoteDispatch(end.id, call, calls.calls);
  }
}

for (const mode of ['decision', 'files', 'switched', 'earlier record', 'still unavailable', 'restart', 'restart old', 'restart unreadable',
  'live unreadable', 'live old', 'poll current', 'poll old']) {
  test(`a signed SSH handback after an unreadable declaration checks the original conversation (${mode})`, async t => {
    const { h, project, sent, refused, restart, bind, flush } = remote(t), { s } = h, id = randomUUID(), deliveries = [];
    let segmentId = 'first', unavailable = true, exit;
    s.remoteConnection = { onExit(fn) { exit = fn; } };
    const room = () => createRoomObservations({
      context: () => ({ project, session: h.s, terminalId: 'pane', segmentId, segmentIds: [segmentId] }),
      ownerRun: () => null, report: assert.ifError, feed: { async run() {} },
      async read(_, op) {
        if (op !== 'room-records') return null;
        if (unavailable) return { available: false };
        return mode === 'earlier record' || mode.endsWith('old') ? { available: true, segmentId: 'earlier' } : { available: true };
      },
    });
    const roleEnded = h.roleEnded, model = { model: 'opus', effort: 'high', fast: false };
    Object.assign(h, { AgentCalls, broadcast() {}, scheduleState() {}, send() {}, rememberClaudeSource() {},
      roomHost: { ...room(), isOwnerRun: () => false }, roleEnded: (...args) => deliveries.push(roleEnded(...args)) }, createDispatchIntake(h));
    const inbox = h.bindDispatchInbox(s, project);
    t.after(() => { h.disposeDispatchInbox(); h.s.calls?.dispose(); });
    const send = (seq, event) => inbox.accept(dispatchFrame({ id, ...event }, { seq, projectId: 'pane', sessionKey: s.sessionKey }), () => {});
    const task = { agent: 'claude', role: '执行', title: 'Task', cwd: project.path };
    await send(1, { ...task, type: 'dispatch-declared', helperPid: process.pid, worktree: project.path, requested: model, source: 'dispatch', at: 1000 });
    const poll = mode.startsWith('poll');
    unavailable = poll || mode === 'still unavailable' || mode.startsWith('restart') || mode.startsWith('live');
    if (mode === 'switched') segmentId = 'new';
    if (poll) {
      const write = fs.writeFileSync, prefix = path.join(roleInputDirectory(h, 'pane'), id + '.json.');
      h.report = error => assert.equal(error.code, 'EACCES');
      t.mock.method(fs, 'writeFileSync', (file, ...args) => {
        if (!String(file).startsWith(prefix)) return write(file, ...args);
        fs.writeFileSync.mock.restore();
        throw Object.assign(new Error('denied'), { code: 'EACCES' });
      });
    } else await send(2, { ...task, type: 'dispatch-start', ...model, brief: 'brief', out: 'answer', startedAt: 1001, sessionId: randomUUID() });
    const end = { id, type: 'dispatch-end', ...model, reason: 'exit', exitCode: 0, endedAt: 1002, outputTokens: null, activeMs: null,
      filesChangedCount: mode === 'files' ? 1 : 0, needsDecision: mode !== 'files' };
    const finish = () => send(poll ? 2 : 3, end);
    if (unavailable) {
      assert.deepEqual([(await finish()).accepted, refused, sent], [false, [], []]);
      if (poll) {
        await pollExit(s, end);
        assert.deepEqual([sent, refused, s.calls.calls.get(id).done], [[], [], false]);
      }
      unavailable = mode.endsWith('unreadable');
    }
    if (!mode.startsWith('restart')) {
      await finish();
      await finish();
      await Promise.all(deliveries);
    }
    if (mode.startsWith('restart') || mode === 'live old') {
      if (mode === 'live old') unavailable = true;
      exit();
      h.disposeDispatchInbox();
      s.calls.dispose();
      restart();
      h.roomHost = { ...room(), isOwnerRun: () => false };
      await bind();
      await flush();
      await flush();
    }
    assert.deepEqual([sent, refused], ['switched', 'earlier record'].includes(mode) || mode.endsWith('old') ? [[], [id]] : [[id], []]);
  });
}

test('a signed SSH end survives a crash during room verification without a background flush sending it early', async t => {
  const { h, project, sent, refused, restart, bind, flush } = remote(t), { s } = h, id = randomUUID(), acks = [];
  const reading = Promise.withResolvers(), model = { model: 'opus', effort: 'high', fast: false };
  let exit, reads = 0;
  s.remoteConnection = { onExit(fn) { exit = fn; } };
  Object.assign(h, { AgentCalls, broadcast() {}, scheduleState() {}, send() {}, roomHost: {
    isOwnerRun: () => false, needsLeadNotice: () => true,
    async observe(_, session, call, event) {
      if (event.type === 'dispatch-declared') return { available: false };
      if (++reads === 1) { reading.resolve(call.done); return new Promise(() => {}); }
    },
  } }, createDispatchIntake(h));
  const inbox = h.bindDispatchInbox(s, project);
  const send = (seq, event) => inbox.accept(dispatchFrame({ id, ...event }, { seq, projectId: 'pane', sessionKey: s.sessionKey }), ack => acks.push(ack.seq));
  await send(1, { type: 'dispatch-declared', helperPid: process.pid, agent: 'claude', title: 'Task', role: '执行',
    cwd: project.path, worktree: project.path, requested: model, source: 'dispatch', at: 1000 });
  void send(2, { type: 'dispatch-end', ...model, reason: 'exit', exitCode: 0, endedAt: 1001, outputTokens: null, activeMs: null,
    needsDecision: true, answer: 'private answer' });
  const done = await reading.promise;
  await flush();
  assert.deepEqual([done, acks, reads, sent], [true, [1], 1, []]);
  exit();
  h.disposeDispatchInbox();
  s.calls.dispose();
  const saved = fs.readFileSync(path.join(roleInputDirectory(h, 'pane'), id + '.json'), 'utf8');
  assert.equal(saved.includes(s.sessionKey) || saved.includes('private answer'), false);
  restart();
  await bind();
  await flush();
  await flush();
  restart();
  await bind();
  assert.deepEqual([sent, refused, reads], [[id], [], 2]);
});

for (const mode of ['pending', 'backlog', 'old files', 'old decision', 'same', 'blocked']) {
  test(`a signed SSH end belongs to the conversation at dispatch and its original room (${mode})`, async t => {
    const { h, project, restart, sent, refused, end, bind } = remote(t), old = randomUUID(), id = randomUUID();
    const file = path.join(roleInputDirectory(h, 'pane'), 'lead-scope');
    if (mode === 'pending') {
      h.phase = 'preparing';
      await end(old);
      fs.renameSync(file, file + '.saved');
      restart();
      h.phase = 'stable';
    }
    const { s } = h, observed = [], deliveries = [], gate = Promise.withResolvers(), requested = { model: 'opus', effort: 'high', fast: false };
    if (mode !== 'pending') h.roomHost = {
      isOwnerRun: () => true,
      async observe(_, __, ___, event) { await Promise.resolve(); observed.push(event.type); },
      needsLeadNotice() { assert.equal(observed.at(-1), 'dispatch-end'); return mode === 'same' || mode === 'blocked'; },
    };
    const roleEnded = h.roleEnded;
    Object.assign(h, { AgentCalls, broadcast() {}, scheduleState() {}, send() {}, roleEnded: (...args) => deliveries.push(roleEnded(...args)) }, createDispatchIntake(h));
    const inbox = h.bindDispatchInbox(s, project);
    t.after(() => { gate.resolve(); h.disposeDispatchInbox(); s.calls.dispose(); });
    const send = (seq, event) => inbox.accept(dispatchFrame({ id, ...event }, { seq, projectId: 'pane', sessionKey: s.sessionKey }), () => {});
    if (mode === 'backlog') inbox.enqueue(() => gate.promise);
    const start = send(1, { type: 'dispatch-declared', helperPid: process.pid, agent: 'claude', title: 'Task', role: '执行',
      cwd: project.path, worktree: project.path, requested, source: 'dispatch', at: 1000 });
    if (mode === 'pending') {
      await start;
      fs.renameSync(file + '.saved', file);
      await bind();
    }
    const stash = h.stashRemoteEnd;
    if (mode === 'blocked') h.stashRemoteEnd = () => false;
    const finish = () => send(2, { type: 'dispatch-end', ...requested, reason: 'exit', exitCode: 0, endedAt: 1001, outputTokens: null, activeMs: null,
      filesChangedCount: mode === 'old decision' ? 0 : 1, needsDecision: mode !== 'old files', mentionsOwner: true, ownerMentionExcerpt: 'Check' });
    const result = finish();
    if (mode === 'backlog') {
      const next = { ...s, nativeSpec: { ...s.nativeSpec, leadScope: randomUUID() }, nativeRuntimeSessionId: randomUUID() };
      h.sessions.set('pane', next);
      h.bindDispatchInbox(next, project);
      gate.resolve();
    }
    await Promise.all([start, result]);
    if (mode === 'blocked') {
      assert.deepEqual([(await result).accepted, deliveries], [false, []]);
      h.stashRemoteEnd = stash;
      await finish();
    }
    await Promise.all(deliveries);
    const current = ['same', 'pending', 'blocked'].includes(mode);
    if (!current) assert.equal(fs.existsSync(path.join(roleInputDirectory(h, 'pane'), id + '.json')), false);
    assert.deepEqual([s.calls.calls.get(id).done, !!ownerDecisionsOf(h.sessions).get('pane'), deliveries.length], [true, current && mode !== 'pending', Number(current)]);
    assert.deepEqual([sent, refused], [mode === 'pending' ? [old, id] : current ? [id] : [], current ? [] : [id]]);
  });
}

for (const rollback of [false, true]) test(`a signed SSH role follows a lead ${rollback ? 'rollback at channel retirement' : 'handoff at first input'} once`, async t => {
  const { h, project, sent, refused, bind, marked } = remote(t), id = randomUUID(), original = h.s;
  let retire, waiting = true;
  original.remoteConnection = { onExit(fn) { retire = fn; } };
  Object.assign(h, { AgentCalls, broadcast() {}, scheduleState() {}, send() {} }, createDispatchIntake(h));
  const inbox = h.bindDispatchInbox(original, project), requested = { model: 'opus', effort: 'high', fast: false };
  t.after(() => { h.disposeDispatchInbox(); original.calls.dispose(); });
  const send = (seq, event) => inbox.accept(dispatchFrame({ id, ...event }, { seq, projectId: 'pane', sessionKey: original.sessionKey }), () => {});
  await send(1, { type: 'dispatch-declared', helperPid: process.pid, agent: 'claude', title: 'Task', role: '执行',
    cwd: project.path, worktree: project.path, requested, source: 'dispatch', at: 1000 });
  h.nativeSessions.awaitingLeadInput = () => waiting;
  if (!rollback) await send(2, { type: 'dispatch-end', ...requested, reason: 'exit', exitCode: 0, endedAt: 1001, outputTokens: null, activeMs: null });
  const next = { ...original, agent: 'codex', nativeSpec: { ...original.nativeSpec, agent: 'codex', providerSessionId: randomUUID() }, nativeRuntimeSessionId: randomUUID() };
  h.sessions.set('pane', next);
  if (rollback) retire();
  assert.deepEqual([sent, h.pendingRoleEnds('pane')?.size, refused], [[], 1, []]);
  waiting = false;
  h.s = rollback ? { ...original, nativeRuntimeSessionId: randomUUID() } : next;
  h.sessions.set('pane', h.s);
  const route = h.nativeSessions.send;
  h.nativeSessions.send = (pane, runtime, message) => {
    assert.equal(runtime, h.s.nativeRuntimeSessionId);
    return route(pane, runtime, message);
  };
  if (rollback) await bind();
  else {
    const received = Promise.withResolvers(), mark = h.markRoleNotice;
    h.markRoleNotice = (...args) => { mark(...args); received.resolve(); };
    h.roleInputEvent(next, { type: 'turn.started', payload: { origin: 'user' } });
    await received.promise;
  }
  await bind();
  assert.deepEqual([sent, marked(id), refused], [[id], true, []]);
});

for (const damage of ['absent', 'directory', 'invalid']) test(`an ${damage} SSH scope keeps both copies until the binding can be verified`, async t => {
  const { h, root, sent, restart, bind, end, refused } = remote(t), old = randomUUID(), current = randomUUID(), thread = randomUUID();
  h.phase = 'preparing';
  await end(old);
  restart(thread);
  await end(current);
  const parent = path.join(root, 'role-inputs'), dir = path.join(parent, fs.readdirSync(parent)[0]);
  const file = path.join(dir, 'lead-scope'), original = fs.readFileSync(file);
  fs.unlinkSync(file);
  if (damage === 'directory') fs.mkdirSync(file, { mode: 0o700 });
  if (damage === 'invalid') fs.writeFileSync(file, '{', { mode: 0o600 });
  h.report = e => assert.equal(e.code, 'EISDIR');
  h.phase = 'stable';
  restart(thread);
  await bind();
  assert.deepEqual([sent, refused, [old, current].every(id => fs.existsSync(path.join(dir, id + '.json')))], [[], [], true]);
  if (damage === 'directory') fs.rmdirSync(file);
  fs.writeFileSync(file, original, { mode: 0o600 });
  await bind();
  assert.deepEqual([sent, refused], [[current], [old]]);
});

test('a held SSH retry skips verification of its saved copy after rejection and queue loss', async t => {
  const { h, sent, end, flush, marked } = remote(t), id = randomUUID(), checked = [];
  h.awaitingRoleVerification = async (_, runId) => { checked.push(runId); return false; };
  h.status = 'queued';
  await end(id);
  for (const status of ['rejected', 'unknown']) {
    h.roleInputEvent(h.s, { type: 'input.receipt', payload: { clientMessageId: sent.at(-1), status } });
    if (status === 'unknown') h.status = 'consumed';
    await flush();
  }
  await flush();
  assert.deepEqual([checked, sent.length, new Set(sent).size, marked(id)], [[], 3, 3, true]);
});

test('an explicit consumption before or after the SSH queue acknowledgement cancels a pending retry', async t => {
  for (const first of ['unknown', 'rejected']) for (const late of [false, true]) {
    const { h, sent, bind, end, marked } = remote(t), id = randomUUID();
    const receipt = status => h.roleInputEvent(h.s, { type: 'input.receipt', payload: { status, clientMessageId: id } });
    h.nativeSessions.send = async (_, runtime, { clientMessageId }) => {
      sent.push(clientMessageId);
      receipt(first);
      if (!late) receipt('consumed');
      return { status: 'queued', clientMessageId };
    };
    await end(id);
    if (late) receipt('consumed');
    await bind();
    assert.deepEqual([sent, marked(id), h.pendingRoleEnds('pane')], [[id], true, undefined]);
  }
});

test('a new SSH launch recovers all 257 ends only on the original provider and thread', async t => {
  const { h, sent, restart, flush, end, refused } = remote(t), ids = Array.from({ length: 257 }, randomUUID);
  const old = h.s;
  h.phase = 'preparing';
  for (const id of ids) await end(id);
  restart();
  h.phase = 'stable';
  await Promise.all([flush(), flush()]);
  assert.deepEqual([old.sessionKey !== h.s.sessionKey, old.sessionId !== h.s.sessionId, sent.sort()], [true, true, ids.sort()]);
  const others = [randomUUID(), randomUUID()];
  for (const id of others) {
    h.phase = 'preparing';
    await end(id);
    if (id === others[0]) restart(undefined, 'codex');
    else restart(randomUUID(), 'codex');
    h.phase = 'stable';
    await flush();
  }
  assert.deepEqual([sent.length, refused], [ids.length, others]);
});

test('a live reply to the written SSH notice survives a crash, a replay or a different turn does not count', async t => {
  const { h, sent, restart, flush, end, marked } = remote(t);
  const ids = Array.from({ length: 4 }, randomUUID);
  h.status = 'queued';
  for (const [i, clientMessageId] of ids.entries()) {
    await end(clientMessageId);
    const emit = (type, payload, turnId = clientMessageId) => h.roleInputEvent(h.s, { type, payload, turnId, replay: i === 1 && type === 'item.delta' });
    emit('turn.started', { clientMessageId });
    emit('input.receipt', { clientMessageId, status: 'delivered' });
    emit('item.delta', { channel: 'text', text: 'reply' }, i === 2 ? 'other' : clientMessageId);
    if (i === 3) emit('input.receipt', { clientMessageId, status: 'rejected' });
  }
  const retry = h.pendingRoleEnds('pane').get(ids[3]).retry;
  restart();
  h.status = 'consumed';
  await flush();
  await flush();
  assert.deepEqual([sent.slice(4).sort(), ids.every(marked)], [[ids[1], ids[2], retry].sort(), true]);
});

for (const cold of [true, false]) test(`closing an SSH pane clears its ends ${cold ? 'before first bind' : 'past a broken file'} even if its thread returns`, async t => {
  const { h, root, sent, restart, bind, end } = remote(t), errors = [];
  h.phase = 'preparing';
  for (let i = 0; i < 3; i++) await end(randomUUID());
  if (cold) Object.assign(h, createNativeHost(h));
  else {
    const parent = path.join(root, 'role-inputs'), folder = path.join(parent, fs.readdirSync(parent)[0]);
    const file = path.join(folder, fs.readdirSync(folder)[0]);
    fs.unlinkSync(file);
    fs.mkdirSync(file);
  }
  h.report = error => errors.push(error);
  h.sessions.clear();
  h.discardRoleEnds('pane');
  h.phase = 'stable';
  restart();
  await bind();
  assert.deepEqual([sent, errors.length > 0], [[], !cold]);
});

test('a consumed SSH notice with an unwritable journal recovers its receipt without waking the lead again', async t => {
  const { h, sent, restart, bind, end, marked } = remote(t), id = randomUUID(), errors = [];
  h.status = 'queued';
  await end(id);
  const folder = path.join(h.directory, 'terminal-role-notices');
  fs.writeFileSync(folder, 'blocked');
  h.report = error => errors.push(error.code);
  h.roleInputEvent(h.s, { type: 'input.receipt', payload: { status: 'consumed', clientMessageId: id } });
  fs.unlinkSync(folder);
  h.status = 'consumed';
  restart();
  await bind();
  assert.deepEqual([errors.length, sent, marked(id)], [1, [id], true]);
});

test('one unreadable, corrupt or misattributed SSH record never stops a later valid end', async t => {
  const { h, root, sent, refused, restart, flush, end } = remote(t), ids = Array.from({ length: 4 }, randomUUID).sort();
  h.phase = 'preparing';
  for (const id of ids) await end(id);
  const parent = path.join(root, 'role-inputs'), folder = path.join(parent, fs.readdirSync(parent)[0]);
  const [dir, bad, other] = ids.map(id => path.join(folder, id + '.json'));
  h.report = error => assert.equal(error.message, 'dispatch.outbox_unreadable');
  fs.unlinkSync(dir);
  fs.mkdirSync(dir, { mode: 0o700 });
  fs.writeFileSync(bad, '{', { mode: 0o600 });
  fs.writeFileSync(other, JSON.stringify({ ...JSON.parse(fs.readFileSync(other, 'utf8')), projectId: 'other' }), { mode: 0o600 });
  restart();
  h.phase = 'stable';
  await flush();
  assert.deepEqual([sent, refused, fs.readdirSync(folder).some(name => name.endsWith('.corrupt'))], [[ids[3]], [ids[2]], true]);
});

test('an unwritable SSH store declines overflow and releases the incoming hold for replay', async t => {
  const { h, root, sent, flush, end } = remote(t), ids = Array.from({ length: 257 }, randomUUID), released = [];
  h.report = error => assert.ok(['ENOTDIR', 'ENOENT', 'EEXIST'].includes(error.code));
  fs.writeFileSync(root, 'blocked', { mode: 0o600 });
  h.phase = 'preparing';
  let accepted;
  for (const id of ids) accepted = await end(id, replay => released.push([id, replay]));
  assert.deepEqual([accepted, h.pendingRoleEnds('pane').size, released], [false, 256, [[ids.at(-1), true]]]);
  fs.unlinkSync(root);
  h.phase = 'stable';
  await flush();
  await end(ids.at(-1));
  assert.deepEqual(sent, ids);
});

test('257 outstanding sends retain their own receipts even when a flush races the answers', async t => {
  const { h, sent, flush, end, marked } = remote(t), ids = Array.from({ length: 257 }, randomUUID);
  const sends = ids.map(id => end(id));
  await Promise.all([...sends, flush()]);
  await flush();
  assert.deepEqual([sent, ids.every(marked)], [ids, true]);
});

for (const stage of ['blocked', 'poll', 'before ack', 'queued', 'lost', 'rebound']) test(`SSH dispatch recovery at ${stage}`, async t => {
  const { h, project, root, sent, flush, restart, marked, bind } = remote(t);
  const ids = Array.from({ length: stage === 'rebound' ? 257 : 1 }, randomUUID), acks = [], { s } = h;
  let exit;
  s.remoteConnection = { onExit(fn) { exit = fn; } };
  const intake = createDispatchIntake(Object.assign(h, { AgentCalls, broadcast() {}, scheduleState() {}, send() {} }));
  h.callsOf = intake.callsOf;
  const calls = h.callsOf(s, project);
  t.after(() => { intake.disposeDispatchInbox(); calls.dispose(); });
  const inbox = intake.bindDispatchInbox(s, project), model = { model: 'opus', effort: 'high', fast: false };
  const send = (seq, event) => inbox.accept(dispatchFrame(event, { seq, projectId: 'pane', sessionKey: s.sessionKey }), ack => {
    assert.ok(verifyDispatchFrame(ack, s.sessionKey));
    if (ack.seq === 2 && stage === 'before ack') throw new Error('lost acknowledgment');
    acks.push(ack.seq);
  });
  for (const id of ids) await send(1, { type: 'dispatch-declared', id, helperPid: process.pid, agent: 'claude', title: 'Task', role: '执行',
    cwd: project.path, worktree: project.path, requested: model, source: 'dispatch', at: 1000 });
  h.status = 'queued';
  if (stage !== 'lost' && stage !== 'rebound') {
    const end = { type: 'dispatch-end', id: ids[0], ...model, reason: 'exit', exitCode: 0, endedAt: 1001, outputTokens: null, activeMs: null };
    if (stage === 'blocked' || stage === 'poll') {
      h.report = error => assert.ok(['ENOTDIR', 'ENOENT', 'EEXIST'].includes(error.code));
      fs.writeFileSync(root, 'blocked', { mode: 0o600 });
      assert.deepEqual([(await send(2, end)).accepted, acks, sent], [false, [1], []]);
      if (stage === 'poll') {
        await pollExit(s, end);
        assert.deepEqual([(await send(2, end)).accepted, acks, sent], [false, [1], ids]);
      }
      fs.unlinkSync(root);
    }
    await send(2, end);
    assert.deepEqual([acks, sent], [stage === 'before ack' ? [1] : [1, 2], ids]);
  } else {
    s.status = 'exited';
    exit();
    assert.deepEqual([sent, (h.pendingRoleEnds('pane')?.size ?? 0) <= 256], [[], true]);
  }
  h.status = 'consumed';
  const count = sent.length;
  if (stage === 'rebound') {
    const next = { ...s, nativeRuntimeSessionId: randomUUID(), status: 'agy' };
    h.sessions.set('pane', next);
    intake.bindDispatchInbox(next, project);
    await new Promise(queueMicrotask);
  } else {
    intake.disposeDispatchInbox();
    restart();
  }
  if (stage === 'poll') await bind();
  else { await flush(); await flush(); }
  assert.deepEqual([sent.slice(count).sort(), ids.every(marked)], [ids.sort(), true]);
});
