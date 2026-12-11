const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { createRoomHistory } = require('../electron/app/room-history.cjs');
const { createRoomHost, createSshRunStore, createOwnerRunRegistry } = require('../electron/app/room-host.cjs');
const { rosterRuns } = require('../electron/app/room-runs.cjs');
const { createDispatchIntake } = require('../electron/features/agents/dispatch-intake.cjs');
const { dispatchFrame } = require('../electron/features/agents/dispatch-events.cjs');
const { AgentCalls } = require('../electron/features/agents/agent-calls.cjs');
const { createMainMemory } = require('../electron/features/memory/ipc.cjs');

const PROJECT_PATH = '/remote/repo';

function makeSignedEvents(terminalId, sessionKey, runId, seat, {
  title = '开发 · 回答主人',
  agent = 'claude',
  model = 'claude-opus-5-5',
  sessionId = 'dev-sess-2',
  replyTo = null,
  replyText = null,
  answer = '已完成离线留言二。',
  filesChangedCount = 0,
  startedAt = 2000,
  repliedAt = 2100,
  endedAt = 2200,
} = {}) {
  let seq = 0;
  const sign = body => dispatchFrame(body, { projectId: terminalId, sessionKey, seq: ++seq });
  const frames = [
    sign({
      type: 'dispatch-declared', id: runId, agent, role: '执行', seat, title,
      cwd: PROJECT_PATH, worktree: PROJECT_PATH, helperPid: 4242, source: 'dispatch',
      requested: { model, effort: 'high', fast: false }, at: startedAt,
    }),
    sign({
      type: 'dispatch-start', id: runId, agent, role: '执行', seat, title,
      cwd: PROJECT_PATH, brief: '/tmp/brief.md', out: '/tmp/answer.md',
      model, effort: 'high', fast: false, sessionId, startedAt,
    }),
  ];
  if (replyTo && replyText) {
    frames.push(sign({
      type: 'room-message', id: randomUUID(), runId, at: repliedAt, kind: 'owner-reply',
      from: { runId, seat }, to: { kind: 'owner' }, replyTo, text: replyText,
    }));
  }
  frames.push(sign({
    type: 'dispatch-end', id: runId, reason: 'exit', exitCode: 0,
    model, effort: 'high', fast: false, endedAt, outputTokens: 120, activeMs: 800,
    filesChangedCount, answer,
  }));
  return frames;
}

function bootInstance({ userData, project, terminalId, memories, cleanups }, {
  runtimeSessionId, providerSessionId = null, sessionKey = randomUUID(), presence, onLaunch, roleEnded = () => {},
}) {
  const memory = createMainMemory({ userData });
  memories.push(memory);
  const pushed = [], acks = [], launches = [], roleEnds = [], observed = [];
  const remote = {
    connected: true, closed: false, exited: false,
    info: { root: PROJECT_PATH, cwd: PROJECT_PATH },
    onExit() { return { dispose() {} }; },
    async request(op, data) {
      if (op === 'dispatch-launch') {
        launches.push(data);
        return onLaunch ? onLaunch(data) : { status: 'started', runId: data.runId };
      }
      if (op === 'dispatch-writers') return { git: true, writers: [] };
      throw new Error(`unexpected remote op: ${op}`);
    },
  };
  const session = {
    terminalId, projectId: project.id, sessionId: `lead-${runtimeSessionId}`, sessionKey,
    agent: 'claude', nativeRuntimeSessionId: runtimeSessionId, cliProviderId: providerSessionId,
    agentCwd: PROJECT_PATH, remoteConnection: remote,
  };
  const sessions = new Map([[terminalId, session]]);
  const store = { findTerminal: id => id === terminalId ? { project, record: { id } } : null };
  const roles = [
    { id: 'lead', name: '总指挥', enabled: true },
    { id: 'dev', name: '开发', enabled: true, definition: { access: 'read' }, presence },
  ];
  const routing = { seatsInfo: () => ({ roles, lead: 'lead', conductor: true, effective: { dev: { model: 'sonnet' } } }) };
  const history = createRoomHistory({
    userData, memory, findTerminal: store.findTerminal, getSession: id => sessions.get(id),
    readRoomRecords: (proj, filter, cwd) => memory.openProjectMemory(proj, 'room-records', filter, cwd),
    report: assert.fail,
  });
  const deps = {
    AgentCalls, sessions, store, routing, os: require('node:os'), claudeConfigDir: () => '',
    scheduleState() {}, broadcast() {}, send() {}, rememberClaudeSource() {}, report: assert.fail,
    sameDirectory: (a, b) => a === b,
    roleEnded: (_s, _p, event) => { roleEnds.push(event); roleEnded(event); }, roomHost: null,
  };
  const intake = createDispatchIntake(deps);
  Object.assign(deps, intake);
  const host = createRoomHost({
    history, memory, routing: () => routing,
    send: (channel, packet) => { if (channel === 'room:entries') pushed.push(...packet.entries); },
    remoteLaunch: (room, payload) => intake.launchRemoteRun(room.terminalId, payload),
    remoteWriters: (room, cwd) => intake.readRemoteWriters(room.terminalId, cwd),
    remoteReceipt: (room, cwd, runId) => intake.readRemoteReceipt(room.terminalId, cwd, runId),
    report: assert.fail,
  });
  const rawObserve = host.observe.bind(host);
  host.observe = (...args) => {
    const result = rawObserve(...args);
    if (result?.then) observed.push(result.catch(() => {}));
    return result;
  };
  deps.roomHost = host;
  cleanups.push(() => { intake.disposeDispatchInbox(terminalId); session.calls?.dispose?.(); });
  const deliverFrames = async frames => {
    const inbox = intake.bindDispatchInbox(session, project);
    for (const frame of frames) {
      const res = await inbox.accept(frame, ack => { acks.push(ack); });
      assert.equal(res.accepted, true, `frame seq=${frame.seq} type=${frame.type} should be accepted`);
    }
    while (observed.length) await Promise.all(observed.splice(0, observed.length));
  };
  const observeLead = (segId, provId, at) => {
    session.nativeRuntimeSessionId = segId;
    session.cliProviderId = provId;
    history.observe({ owner: 'gui', projectId: project.id, terminalId, agent: 'claude', cwd: PROJECT_PATH,
      runtimeSessionId: segId, providerSessionId: provId }, at, { model: 'claude-opus-5-5', roles });
  };
  return { memory, history, host, intake, session, remote, roles, pushed, acks, launches, roleEnds, deliverFrames, observeLead };
}

function createRestartHarness(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'room-ssh-restart-'));
  const userData = path.join(root, 'profile');
  fs.mkdirSync(userData, { recursive: true, mode: 0o700 });
  const project = { id: 'ssh-proj', kind: 'ssh', path: PROJECT_PATH, ssh: { host: 'example-host' } };
  const terminalId = 'pane-ssh', memories = [], cleanups = [];
  t.after(async () => {
    for (const stop of cleanups) stop();
    for (const mem of memories) await mem.flush();
    fs.rmSync(root, { recursive: true, force: true });
  });
  return { project, terminalId, boot: opts => bootInstance({ userData, project, terminalId, memories, cleanups }, opts) };
}

test('SSH pending offline mail delivered on restart shows reply after owner message and handback even after lead opens a new segment', async t => {
  const h = createRestartHarness(t);

  // 1. Before disconnect: seg-1 is active and dev has already answered the owner once (session dev-sess-1).
  const app1 = h.boot({ runtimeSessionId: 'seg-1', providerSessionId: 'thread-1', presence: { state: 'online' } });
  app1.observeLead('seg-1', 'thread-1', 1000);
  const first = await app1.host.send(h.project.id, h.terminalId, { text: '第一次问答', targets: [{ seat: 'dev' }] });
  const run0 = first.deliveries[0].runId;
  await app1.deliverFrames(makeSignedEvents(h.terminalId, app1.session.sessionKey, run0, 'dev', {
    sessionId: 'dev-sess-1', replyTo: first.messageId, replyText: '第一次正常回答', answer: '第一次完成',
    startedAt: 1100, repliedAt: 1200, endedAt: 1300,
  }));
  await app1.history.flush();

  // 2-3. SSH session drops -> dev becomes offline -> owner sends offline mail -> waiting.
  app1.roles[1].presence = { state: 'offline', reason: 'ssh' };
  const waiting = await app1.host.send(h.project.id, h.terminalId, { text: '离线留言二', targets: [{ seat: 'dev' }] });
  assert.equal(waiting.deliveries[0].status, 'waiting');
  await app1.history.flush();
  await app1.memory.flush();
  // Simulate app quit (forgetTerminal runs during quit).
  app1.host.forgetTerminal(h.terminalId);

  // 4. App restarts: fresh memory/history/host/intake. SSH reconnects before lead reports its new thread-2.
  const app2 = h.boot({ runtimeSessionId: 'seg-2', providerSessionId: null, presence: { state: 'online' } });
  await app2.host.refreshRoom(h.project.id, h.terminalId);
  assert.equal(app2.launches.length, 1, 'pending message auto-delivered on reconnect');
  assert.equal(app2.launches[0].resume, 'dev-sess-1');
  const runNew = app2.launches[0].runId;
  const updatedOwner = app2.pushed.findLast(entry => entry.id === waiting.messageId);
  assert.equal(updatedOwner?.deliveries?.[0]?.status, 'resumed');

  // 5. Server sends dispatch-declared while seg-1 is still active, then lead opens seg-2, then start/reply/end arrive.
  const now = Date.now();
  const [declared, ...restFrames] = makeSignedEvents(h.terminalId, app2.session.sessionKey, runNew, 'dev', {
    sessionId: 'dev-sess-2', replyTo: waiting.messageId, replyText: '收到离线留言二，已处理。',
    answer: '离线留言二交回摘要', startedAt: now + 100, repliedAt: now + 200, endedAt: now + 300,
  });
  await app2.deliverFrames([declared]);

  // Lead now opens its new session (seg-2 / thread-2) -> seg-1 retires with reason 'new-conversation'.
  app2.observeLead('seg-2', 'thread-2', now + 150);
  await app2.history.flush();

  await app2.deliverFrames(restFrames);

  // 6. Both reply (following owner message in seg-1) and handback card (in seg-2) must be visible!
  const liveReply = app2.pushed.find(entry => entry.id === `seg-1:room:reply:${waiting.messageId}:${runNew}`);
  assert.ok(liveReply, 'owner-reply pushed live');
  assert.equal(liveReply.blocks[0].text, '收到离线留言二，已处理。');
  assert.equal(liveReply.replyTo.entryId, waiting.messageId);

  const liveHandback = app2.pushed.find(entry => entry.blocks[0]?.kind === 'handback' && entry.blocks[0].runId === runNew);
  assert.ok(liveHandback, 'handback card pushed live');

  const page = await app2.history.history(h.project.id, h.terminalId);
  assert.equal(page.activeSegment.id, 'seg-2');
  const oldSeg = page.segments.find(group => group.segment.id === 'seg-1');
  assert.ok(oldSeg, 'old segment seg-1 present in room history');
  const ownerIdx = oldSeg.entries.findIndex(entry => entry.id === waiting.messageId);
  const replyIdx = oldSeg.entries.findIndex(entry => entry.id === `seg-1:room:reply:${waiting.messageId}:${runNew}`);
  assert.ok(ownerIdx >= 0 && replyIdx > ownerIdx, 'reply appears right after the owner message in seg-1');
  assert.equal(page.activeEntries.some(entry => entry.blocks[0]?.kind === 'handback' && entry.blocks[0].runId === runNew), true,
    'handback card appears in activeEntries');

  const activeEntries = await app2.host.entries(h.project.id, h.terminalId);
  assert.equal(activeEntries.some(entry => entry.blocks[0]?.kind === 'handback' && entry.blocks[0].runId === runNew), true,
    'handback card appears in room.entries');

  const members = await app2.host.members(h.project.id, h.terminalId);
  const dev = members.find(member => member.seat === 'dev');
  assert.equal(dev.lastRunId, runNew);
  assert.deepEqual(dev.running, []);
  assert.equal(app2.roleEnds.length, 0, 'owner-started run without file changes/decisions does not notify lead');

  // Reopening a third fresh app instance keeps all records and dev.lastRunId intact.
  await app2.memory.flush();
  const app3 = h.boot({ runtimeSessionId: 'seg-2', providerSessionId: 'thread-2', presence: { state: 'online' } });
  const reopenedMembers = await app3.host.members(h.project.id, h.terminalId);
  assert.equal(reopenedMembers.find(member => member.seat === 'dev').lastRunId, runNew);
  const reopenedEntries = await app3.host.entries(h.project.id, h.terminalId);
  assert.equal(reopenedEntries.some(entry => entry.blocks[0]?.kind === 'handback' && entry.blocks[0].runId === runNew), true);
});

test('SSH replay after restart recovers owner reply and handback once without losing or duplicating across segment switch', async t => {
  const h = createRestartHarness(t);

  // 1. Desktop launches runNew for owner message in seg-1, then quits before receiving role events.
  const app1 = h.boot({ runtimeSessionId: 'seg-1', providerSessionId: 'thread-1', presence: { state: 'online' } });
  app1.observeLead('seg-1', 'thread-1', 1000);
  const sent = await app1.host.send(h.project.id, h.terminalId, { text: '断线前发出', targets: [{ seat: 'dev' }] });
  const runNew = sent.deliveries[0].runId;
  await app1.history.flush();
  await app1.memory.flush();
  app1.host.forgetTerminal(h.terminalId);

  // 2. App restarts on a new segment seg-2 -> persisted binding proves owner run without phantom starting state.
  const app2 = h.boot({ runtimeSessionId: 'seg-2', providerSessionId: 'thread-2', presence: { state: 'online' } });
  app2.observeLead('seg-2', 'thread-2', 1900);
  await app2.history.flush();
  assert.equal(app2.host.isOwnerRun(runNew, app2.session), true, 'restarted host still recognizes desktop-admitted SSH owner run');
  const membersBeforeReplay = await app2.host.members(h.project.id, h.terminalId);
  assert.deepEqual(membersBeforeReplay.find(m => m.seat === 'dev').running, [], 'restored binding never creates a phantom starting run');

  // 3. Server replays missed events from outbox -> reply and handback land cleanly, no bogus dispatch card or lead notice.
  const frames = makeSignedEvents(h.terminalId, app2.session.sessionKey, runNew, 'dev', {
    replyTo: sent.messageId, replyText: '断线期间写好的回答', answer: '断线期间交回',
    startedAt: 2000, repliedAt: 2100, endedAt: 2200,
  });
  await app2.deliverFrames(frames);
  assert.equal(app2.roleEnds.length, 0);
  assert.equal(app2.pushed.some(entry => entry.blocks[0]?.kind === 'dispatch' && entry.blocks[0].runId === runNew), false);

  const page1 = await app2.history.history(h.project.id, h.terminalId);
  const seg1 = page1.segments.find(group => group.segment.id === 'seg-1');
  assert.equal(seg1.entries.filter(entry => entry.id.includes(`reply:${sent.messageId}:${runNew}`)).length, 1);
  assert.equal(page1.activeEntries.filter(entry => entry.blocks[0]?.kind === 'handback' && entry.blocks[0].runId === runNew).length, 1);

  // 4. Duplicate replay on another restart (simulating lost ACK) does not duplicate reply or handback.
  await app2.memory.flush();
  const app3 = h.boot({ runtimeSessionId: 'seg-2', providerSessionId: 'thread-2', presence: { state: 'online' } });
  const framesAgain = makeSignedEvents(h.terminalId, app3.session.sessionKey, runNew, 'dev', {
    replyTo: sent.messageId, replyText: '断线期间写好的回答', answer: '断线期间交回',
    startedAt: 2000, repliedAt: 2100, endedAt: 2200,
  });
  await app3.deliverFrames(framesAgain);
  const page2 = await app3.history.history(h.project.id, h.terminalId);
  assert.equal(page2.segments.find(group => group.segment.id === 'seg-1').entries.filter(e => e.id.includes(`reply:${sent.messageId}:${runNew}`)).length, 1);
  assert.equal(page2.activeEntries.filter(e => e.blocks[0]?.kind === 'handback' && e.blocks[0].runId === runNew).length, 1);
});

test('SSH fallback event.answer after restart and segment switch still emits owner-reply without reply_owner', async t => {
  const h = createRestartHarness(t);
  const app1 = h.boot({ runtimeSessionId: 'seg-1', providerSessionId: 'thread-1', presence: { state: 'online' } });
  app1.observeLead('seg-1', 'thread-1', 1000);
  const sent = await app1.host.send(h.project.id, h.terminalId, { text: '只需交回回答', targets: [{ seat: 'dev' }] });
  const runNew = sent.deliveries[0].runId;
  await app1.history.flush();
  await app1.memory.flush();
  app1.host.forgetTerminal(h.terminalId);

  const app2 = h.boot({ runtimeSessionId: 'seg-2', providerSessionId: 'thread-2', presence: { state: 'online' } });
  app2.observeLead('seg-2', 'thread-2', 1900);
  await app2.history.flush();

  // Only dispatch-declared, dispatch-start, dispatch-end (no room-message).
  await app2.deliverFrames(makeSignedEvents(h.terminalId, app2.session.sessionKey, runNew, 'dev', {
    replyTo: null, replyText: null, answer: '通过交回摘要直接回答主人', startedAt: 2000, endedAt: 2200,
  }));

  const page = await app2.history.history(h.project.id, h.terminalId);
  const seg1 = page.segments.find(group => group.segment.id === 'seg-1');
  const reply = seg1.entries.find(entry => entry.id === `seg-1:room:reply:${sent.messageId}:${runNew}`);
  assert.ok(reply, 'fallback owner-reply emitted from event.answer after restart');
  assert.equal(reply.blocks[0].text, '通过交回摘要直接回答主人');
  assert.equal(reply.replyTo.entryId, sent.messageId);
});

test('SSH origin verification still rejects server self-reported runs and cross-message replies after restart', async t => {
  const h = createRestartHarness(t);
  const app1 = h.boot({ runtimeSessionId: 'seg-1', providerSessionId: 'thread-1', presence: { state: 'online' } });
  app1.observeLead('seg-1', 'thread-1', 1000);
  const msg1 = await app1.host.send(h.project.id, h.terminalId, { text: '消息一', targets: [{ seat: 'dev' }] });
  const run1 = msg1.deliveries[0].runId;
  await app1.deliverFrames(makeSignedEvents(h.terminalId, app1.session.sessionKey, run1, 'dev', {
    replyTo: msg1.messageId, replyText: '消息一原回答', answer: '消息一完成', startedAt: 1100, repliedAt: 1150, endedAt: 1200,
  }));
  const msg2 = await app1.host.send(h.project.id, h.terminalId, { text: '消息二', targets: [{ seat: 'dev' }] });
  assert.ok(['started', 'resumed'].includes(msg2.deliveries[0].status));
  await app1.history.flush();
  await app1.memory.flush();

  const app2 = h.boot({ runtimeSessionId: 'seg-2', providerSessionId: 'thread-2', presence: { state: 'online' } });
  app2.observeLead('seg-2', 'thread-2', 1900);
  await app2.history.flush();

  // 1. Server-invented runId (never admitted by desktop) tries to reply to msg1 -> rejected.
  const forgedRun = randomUUID();
  assert.equal(app2.host.isOwnerRun(forgedRun, app2.session), false);
  await app2.deliverFrames(makeSignedEvents(h.terminalId, app2.session.sessionKey, forgedRun, 'dev', {
    replyTo: msg1.messageId, replyText: '伪造回答', answer: '伪造交回', startedAt: 2000, repliedAt: 2050, endedAt: 2100,
  }));

  // 2. Desktop-admitted run1 (authorized only for msg1) tries to reply to msg2 -> rejected.
  await app2.deliverFrames(makeSignedEvents(h.terminalId, app2.session.sessionKey, run1, 'dev', {
    replyTo: msg2.messageId, replyText: '串号回答', answer: '', startedAt: 2200, repliedAt: 2250, endedAt: 2300,
  }));

  const page = await app2.history.history(h.project.id, h.terminalId);
  const seg1 = page.segments.find(group => group.segment.id === 'seg-1');
  assert.equal(seg1.entries.some(entry => entry.id.includes(`reply:${msg1.messageId}:${forgedRun}`)), false,
    'forged run cannot attach reply to owner message');
  assert.equal(seg1.entries.some(entry => entry.id.includes(`reply:${msg2.messageId}:${run1}`)), false,
    'run authorized for msg1 cannot reply to msg2');
});

test('ssh-runs.json trims oldest entries under byte cap, sanitizes fields/types on load, enforces pane check in rosterRuns, and isolates local/SSH caps', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ssh-runs-harden-'));
  const dir = path.join(root, 'room-pending');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  // 1. Byte-cap trimming before write: keeps newest runs within maxBytes so load() recovers them instead of dropping the whole file.
  const store = createSshRunStore(dir, assert.fail, { maxBytes: 500, limit: 512 });
  const map = new Map();
  for (let i = 1; i <= 5; i++) {
    const id = `run-${i}`;
    map.set(id, {
      id, terminalId: 'pane-1', segmentId: 'seg-1', origin: 'owner', ownerMessageId: `msg-${i}`,
      title: `标题-${i}-${'x'.repeat(80)}`, ssh: true,
    });
  }
  await store.save(map);
  const savedBytes = fs.statSync(path.join(dir, 'ssh-runs.json')).size;
  assert.ok(savedBytes <= 500, `saved bytes (${savedBytes}) must stay within byte cap`);
  const reloaded = store.load();
  assert.ok(reloaded.length >= 2 && reloaded.length < 5, 'keeps newest subset instead of discarding all');
  assert.equal(reloaded.at(-1).id, 'run-5', 'newest run is preserved');
  assert.equal(reloaded.some(r => r.id === 'run-1'), false, 'oldest run trimmed first');

  // 2. Load whitelists keys and validates types (readOnly, segmentId, peerAsk, origin).
  const tampered = {
    version: 1,
    runs: [
      { id: 'ok-owner', terminalId: 'pane-1', segmentId: 'seg-1', origin: 'owner', ownerMessageId: 'm-1', readOnly: true,
        toOwner: true, ownerStarted: true, restored: false, extraField: 'injected' },
      { id: 'ok-peer', terminalId: 'pane-1', segmentId: 'seg-1', origin: 'peer',
        peerAsk: { id: 'a1', runId: 'r0', seat: 'qa', taskId: 't1', spoof: true }, extra: 1 },
      { id: 'bad-readonly', terminalId: 'pane-1', origin: 'owner', ownerMessageId: 'm-2', readOnly: 'false' },
      { id: 'bad-segment', terminalId: 'pane-1', segmentId: 12345, origin: 'owner', ownerMessageId: 'm-3' },
      { id: 'bad-peerask', terminalId: 'pane-1', origin: 'peer', peerAsk: { id: 123, runId: 'r0', seat: 'qa', taskId: 't1' } },
      { id: 'bad-origin', terminalId: 'pane-1', origin: 'lead' },
      { id: 'bad-owner-peerask', terminalId: 'pane-1', origin: 'owner', ownerMessageId: 'm-4',
        peerAsk: { id: 'a2', runId: 'r0', seat: 'qa', taskId: 't1' } },
    ],
  };
  fs.writeFileSync(path.join(dir, 'ssh-runs.json'), JSON.stringify(tampered), { mode: 0o600 });
  const loaded = createSshRunStore(dir, assert.fail).load();
  assert.deepEqual(loaded.map(r => r.id), ['ok-owner', 'ok-peer']);
  assert.equal(loaded[0].restored, true);
  assert.equal(loaded[0].ssh, true);
  assert.equal(Object.hasOwn(loaded[0], 'toOwner'), false);
  assert.equal(Object.hasOwn(loaded[0], 'ownerStarted'), false);
  assert.equal(Object.hasOwn(loaded[0], 'extraField'), false);
  assert.deepEqual(loaded[1].peerAsk, { id: 'a1', runId: 'r0', seat: 'qa', taskId: 't1' });
  assert.equal(Object.hasOwn(loaded[1], 'extra'), false);

  // 3. rosterRuns enforces terminalId consistency when reading ownerRuns.
  const otherPaneRunId = randomUUID();
  const foreignOwnerRuns = new Map([[otherPaneRunId, {
    id: otherPaneRunId, terminalId: 'pane-A', segmentId: 'seg-A', origin: 'owner', ownerMessageId: 'msg-A', seat: 'dev',
  }]]);
  const callOnPaneB = {
    dispatch: true, key: otherPaneRunId, seat: 'dev', title: 'stale', sourceAgent: 'claude',
    startedAt: 500, done: false, cwd: '/repo',
  };
  const roomB = {
    terminalId: 'pane-B', segmentId: 'seg-B', roles: [{ id: 'dev', name: '开发' }],
    session: { roomStartedAt: 1000, calls: { calls: new Map([[otherPaneRunId, callOnPaneB]]) } },
  };
  const rosterB = rosterRuns(roomB, [], [], foreignOwnerRuns, []);
  assert.equal(rosterB.length, 0, 'rosterRuns must not match an ownerRuns entry belonging to another terminal');
  const roomBRecent = { ...roomB, session: { roomStartedAt: 100, calls: { calls: new Map([[otherPaneRunId, callOnPaneB]]) } } };
  const rosterBRecent = rosterRuns(roomBRecent, [], [], foreignOwnerRuns, []);
  assert.equal(rosterBRecent.length, 1);
  assert.equal(rosterBRecent[0].ownerMessageId, undefined, 'must not inherit ownerMessageId from another pane');

  // 4. Local and SSH ownerRuns maintain separate 512 caps so local traffic cannot evict SSH runs (and vice versa).
  const capDir = path.join(root, 'cap-isolation');
  fs.mkdirSync(capDir, { recursive: true, mode: 0o700 });
  const registry = createOwnerRunRegistry(createSshRunStore(capDir, assert.fail));
  await registry.admit('ssh', { id: 'ssh-keep', terminalId: 't-ssh', segmentId: 'seg-ssh', origin: 'owner', ownerMessageId: 'm-ssh' });
  await registry.admit('local', { id: 'local-keep', terminalId: 't-local', segmentId: 'seg-local', origin: 'owner', ownerMessageId: 'm-local-0' });
  for (let i = 1; i <= 520; i++) {
    await registry.admit('local', { id: `local-${i}`, terminalId: 't-local', segmentId: 'seg-local', origin: 'owner', ownerMessageId: `m-local-${i}` });
  }
  assert.equal(registry.local.size, 512, 'local runs stay bounded at 512');
  assert.equal(registry.get('local-keep', 't-local'), null, 'oldest local run evicted past 512');
  assert.equal(registry.get('ssh-keep', 't-ssh')?.id, 'ssh-keep', '520 local runs must not evict SSH runs');
  assert.ok(createSshRunStore(capDir, assert.fail).load().some(r => r.id === 'ssh-keep'), 'SSH run remains persisted');
});
