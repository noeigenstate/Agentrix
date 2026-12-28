const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { AgentCalls } = require('../electron/features/agents/agent-calls.cjs');
const { createDispatchIntake } = require('../electron/features/agents/dispatch-intake.cjs');
const { createNativeHost } = require('../electron/features/native-session/host.cjs');
const { isLeadRun, roleEndText } = require('../electron/features/agents/lead-runs.cjs');
const { callRun } = require('../electron/app/room-runs.cjs');
const { createTerminalRoleNotices } = require('../electron/features/terminal-events/role-notices.cjs');
const { createRoleTools } = require('../integration/role-tools.cjs');
const dispatch = require('../integration/dispatch.cjs');

function leadFixture(t, agent, { completionArmed = false } = {}) {
  let now = 1000, alive = true, broadcasts = 0, replays = 0;
  const sent = [], roomRows = [], marked = new Set();
  const project = { id: 'proj', kind: 'local', path: '/synthetic', completionArmed };
  const s = {
    agent, terminalId: 'pane', projectId: project.id, sessionKey: randomUUID(),
    nativeStructured: true, nativeRuntimeSessionId: `${agent}-runtime`, cliActive: true,
    recordRun() {},
  };
  const sessions = new Map([[s.terminalId, s]]);
  const room = { project, terminalId: s.terminalId, session: s, segmentId: 'seg-1', roles: [{ id: 'reviewer', name: '审查' }] };
  class ClockedCalls extends AgentCalls {
    static alive() { return alive; }
    constructor(options) { super({ ...options, now: () => now }); }
  }
  const deps = {
    AgentCalls: ClockedCalls, sessions, randomUUID, path, os: { homedir: () => '/synthetic' },
    sameDirectory: (a, b) => a === b,
    scheduleState() {},
    broadcast() { broadcasts++; },
    report: assert.ifError,
    claudeConfigDir: () => path.join(os.tmpdir(), 'agentrix-unused-' + s.sessionKey),
    routing: { seatsInfo: () => ({ conductor: true }) },
    loadTeamLocator: () => ({ locateTeam: async () => ({ status: 'outside_git', team: null }) }),
    hasRoleNotice: (id, key) => marked.has(`${id}:${key.id}:${key.kind}`),
    markRoleNotice: (id, key) => marked.add(`${id}:${key.id}:${key.kind}`),
    replayCompletion() { replays++; },
    roomHost: {
      isOwnerRun: () => false,
      observe(_project, _session, call) {
        roomRows.push(callRun(room, call));
        return Promise.resolve();
      },
    },
    nativeSessions: {
      switchState: () => ({ phase: 'stable' }),
      async send(_id, runtime, message, source) {
        sent.push({ runtime, text: message.text, source, clientMessageId: message.clientMessageId });
        deps.roleInputEvent(s, { type: 'turn.started', payload: { origin: 'automatic', clientMessageId: message.clientMessageId } });
        return { status: 'queued' };
      },
    },
  };
  Object.assign(deps, createNativeHost(deps), createDispatchIntake(deps));
  const calls = deps.callsOf(s, project);
  calls.feeds.readDispatch = async () => {};
  t.after(() => { calls.dispose(); deps.discardRoleEnds(s.terminalId); });
  return {
    s, project, deps, calls, sent, roomRows,
    setAlive: value => { alive = value; },
    tick: ms => { now += ms; },
    now: () => now,
    broadcasts: () => broadcasts,
    replays: () => replays,
    async poll(id) { calls.refresh(id); await calls.work; },
  };
}

test('each native lead receives one full role handback with decisions and approvals without arming completion', async t => {
  const answer = '原文🙂'.repeat(2400), needsDecision = [{ question: '哪一项？', options: [{ label: '一', effect: '继续' }], recommendation: '一' }];
  const result = { seat: 'backend', answer, needsDecision, needsApproval: [{ action: '签字', reason: '发版' }] };
  for (const agent of ['claude', 'codex', 'agy']) {
    const h = leadFixture(t, agent), event = { id: randomUUID(), reason: 'exit', exitCode: 0 };
    h.deps.readLeadHandback = async () => result;
    await Promise.all([h.deps.roleEnded(h.s, h.project, event), h.deps.roleEnded(h.s, h.project, event)]);
    assert.equal(h.sent.length, 1);
    for (const text of [answer, '哪一项？', '一: 继续', '签字', '发版']) assert.ok(h.sent[0].text.includes(text));
    assert.equal(h.sent[0].source, 'system');
    assert.equal(h.project.completionArmed, false);
  }
});

test('abnormal worker exit ends the record with a reason, stops the room running tag, and notifies Claude, Codex and Antigravity leads once without rearming completion', async t => {
  for (const agent of ['claude', 'codex', 'agy']) {
    const h = leadFixture(t, agent, { completionArmed: false });
    const id = randomUUID();
    h.deps.acceptDispatchEvent(h.s, h.project, {
      type: 'dispatch-declared', id, projectId: h.s.terminalId, sessionKey: h.s.sessionKey,
      agent: 'agy', seat: 'reviewer', role: '审查', title: 'Review draft', cwd: '/synthetic', worktree: '/synthetic',
      requested: { model: 'agy:gemini-4-neon', effort: 'high', fast: false },
      helperPid: 4321, source: 'dispatch', at: h.now(),
    });
    h.deps.acceptDispatchEvent(h.s, h.project, {
      type: 'dispatch-start', id, projectId: h.s.terminalId, sessionKey: h.s.sessionKey,
      agent: 'agy', seat: 'reviewer', role: '审查', title: 'Review draft', cwd: '/synthetic',
      brief: '/synthetic/brief.md', out: '/synthetic/answer.md',
      model: 'agy:gemini-4-neon', effort: 'high', fast: false, requestedModel: 'agy:gemini-4-neon',
      sessionId: randomUUID(), helperPid: 4321, startedAt: h.now(),
    });
    assert.equal(h.roomRows.at(-1).state, 'running', `${agent}: started role is running`);

    h.setAlive(false);
    await h.poll(id);
    h.tick(1050);
    await h.poll(id);

    const call = h.calls.byId(`dispatch:${id}`);
    assert.equal(call.done, true, `${agent}: call is marked ended`);
    assert.equal(call.failure.reason, 'killed', `${agent}: abnormal exit keeps killed reason`);
    assert.ok(typeof call.failure.detail === 'string' && call.failure.detail.length > 0, `${agent}: abnormal exit records a plain reason`);
    assert.notEqual(h.roomRows.at(-1).state, 'running', `${agent}: room tag is no longer running`);
    assert.equal(typeof h.roomRows.at(-1).endedAt, 'number', `${agent}: room tag stops its clock`);
    assert.deepEqual(h.sent.map(item => [item.runtime, item.text, item.source]), [
      [`${agent}-runtime`, roleEndText({ id, reason: 'killed', exitCode: null }), 'system'],
    ], `${agent}: lead receives exactly one end notice`);
    assert.equal(h.project.completionArmed, false, `${agent}: liveness callback never rearms completion`);

    // Further polls or a late dispatch-end cannot notify the lead a second time.
    h.tick(2000);
    await h.poll(id);
    h.deps.acceptDispatchEvent(h.s, h.project, {
      type: 'dispatch-end', id, projectId: h.s.terminalId, sessionKey: h.s.sessionKey,
      model: 'agy:gemini-4-neon', effort: 'high', fast: false, exitCode: 1, reason: 'error',
      outputTokens: null, activeMs: null, endedAt: h.now(),
    });
    assert.equal(h.sent.length, 1, `${agent}: no duplicate end notice`);
  }
});

test('a recovered end closes the card and wakes the lead once for a lost helper or an interrupted restart', async t => {
  for (const reason of ['lost', 'restart-interrupted']) {
    const h = leadFixture(t, 'codex'), id = randomUUID(), endedAt = h.now() + 50;
    h.deps.acceptDispatchEvent(h.s, h.project, { type: 'dispatch-start', id, projectId: h.s.terminalId, sessionKey: h.s.sessionKey,
      agent: 'agy', role: '审查', title: 'Review', cwd: h.project.path, brief: 'brief', out: 'out', model: 'gemini-test',
      effort: null, fast: null, sessionId: randomUUID(), helperPid: 4321, startedAt: h.now() });
    if (reason === 'lost') h.deps.readLeadHandback = async () => ({ id, state: 'ended', reason, exitCode: 1, endedAt: new Date(endedAt).toISOString() });
    else h.deps.readRoleReceipt = async () => ({ id, settled: true, endedAt, ended: { agent: null, reason, exitCode: 1, detail: '应用重启时中断' } });
    h.setAlive(false);
    await h.poll(id);
    h.tick(1050);
    await h.poll(id);
    await h.poll(id);
    const call = h.calls.byId('dispatch:' + id);
    assert.deepEqual([call.done, call.failure?.reason, call.finishedAt], [true, reason === 'lost' ? 'error' : reason, endedAt]);
    assert.deepEqual(h.sent.map(item => item.clientMessageId), [id]);
  }
});

test('startup failure before confirmation marks the role failed with a reason, stops the room clock, and notifies Claude, Codex and Antigravity leads once', async t => {
  for (const agent of ['claude', 'codex', 'agy']) {
    const h = leadFixture(t, agent, { completionArmed: false });
    const id = randomUUID();
    h.deps.acceptDispatchEvent(h.s, h.project, {
      type: 'dispatch-declared', id, projectId: h.s.terminalId, sessionKey: h.s.sessionKey,
      agent: 'agy', seat: 'reviewer', role: '审查', title: 'Review draft', cwd: '/synthetic', worktree: '/synthetic',
      requested: { model: 'agy:gemini-4-neon', effort: 'high', fast: false },
      helperPid: 5432, source: 'dispatch', at: h.now(),
    });
    assert.equal(h.roomRows.at(-1).state, 'starting', `${agent}: declared role starts as starting`);

    h.setAlive(false);
    await h.poll(id);
    h.tick(1050);
    await h.poll(id);

    const call = h.calls.byId(`dispatch:${id}`);
    assert.equal(call.done, true, `${agent}: failed start is ended`);
    assert.equal(call.starting, false, `${agent}: failed start leaves starting`);
    assert.equal(call.failure.reason, 'killed', `${agent}: dead process before start confirmation records killed`);
    assert.match(call.failure.detail, /启动确认前意外退出/, `${agent}: failure carries a plain reason`);
    assert.notEqual(h.roomRows.at(-1).state, 'running', `${agent}: room tag is no longer running`);
    assert.equal(typeof h.roomRows.at(-1).endedAt, 'number', `${agent}: room clock stopped`);
    assert.deepEqual(h.sent.map(item => [item.runtime, item.text, item.source]), [
      [`${agent}-runtime`, roleEndText({ id, reason: 'killed', exitCode: null }), 'system'],
    ], `${agent}: lead receives exactly one startup-failure notice`);
    assert.equal(h.project.completionArmed, false, `${agent}: startup failure never rearms completion`);
  }
});

test('explicit startup failure dispatch-end preserves its reason detail and notifies the lead once', async t => {
  const h = leadFixture(t, 'agy', { completionArmed: false });
  const id = randomUUID();
  h.deps.acceptDispatchEvent(h.s, h.project, {
    type: 'dispatch-declared', id, projectId: h.s.terminalId, sessionKey: h.s.sessionKey,
    agent: 'agy', seat: 'reviewer', role: '审查', title: 'Review draft', cwd: '/synthetic', worktree: '/synthetic',
    requested: { model: 'agy:gemini-4-neon', effort: 'high', fast: false },
    helperPid: 6543, source: 'dispatch', at: h.now(),
  });
  h.deps.acceptDispatchEvent(h.s, h.project, {
    type: 'dispatch-start', id, projectId: h.s.terminalId, sessionKey: h.s.sessionKey,
    agent: 'agy', seat: 'reviewer', role: '审查', title: 'Review draft', cwd: '/synthetic',
    brief: '/synthetic/brief.md', out: '/synthetic/answer.md',
    model: 'unreported', effort: null, fast: null, requestedModel: 'agy:gemini-4-neon',
    declared: { model: 'agy:gemini-4-neon', effort: 'high', fast: false },
    sessionId: null, unconfirmed: true, helperPid: 6543, startedAt: h.now(),
  });
  h.deps.acceptDispatchEvent(h.s, h.project, {
    type: 'dispatch-end', id, projectId: h.s.terminalId, sessionKey: h.s.sessionKey,
    model: 'unreported', effort: null, fast: null, exitCode: 1, reason: 'unconfirmed',
    detail: 'worker ended without execution evidence',
    outputTokens: null, activeMs: null, endedAt: h.now() + 200,
  });

  const call = h.calls.byId(`dispatch:${id}`);
  assert.equal(call.done, true);
  assert.equal(call.failure.reason, 'unconfirmed');
  assert.equal(call.failure.detail, 'worker ended without execution evidence');
  assert.equal(h.roomRows.at(-1).state, 'failed');
  assert.equal(h.roomRows.at(-1).endedAt, h.now() + 200);
  assert.equal(h.sent.length, 1);
  assert.equal(h.sent[0].text, roleEndText({ id, reason: 'unconfirmed', exitCode: 1, detail: 'worker ended without execution evidence' }));
});

test('start_role registers the run in lead-runs before spawning so a scoped lead still accepts fast end notices', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-role-before-launch-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const projectPath = path.join(root, 'project'), runtime = path.join(root, 'runtime');
  fs.mkdirSync(projectPath, { recursive: true });
  // The pane's runtime folder is the owner's alone: lead-runs refuses a bootstrap in a folder others can enter.
  fs.mkdirSync(runtime, { mode: 0o700 });
  const bootstrap = path.join(runtime, 'pane.json'), sessionKey = randomUUID(), leadScope = randomUUID();
  fs.writeFileSync(bootstrap, JSON.stringify({ format: 'agentrix.bootstrap', version: 1, projectId: 'pane', projectPath, sessionKey, pipeName: 'unused', leadScope }), { mode: 0o600 });
  fs.writeFileSync(bootstrap + '.mode.env', 'format=agentrix.session-mode\nversion=1\nmode=conductor\n', { mode: 0o600 });
  fs.writeFileSync(bootstrap + '.seats', JSON.stringify({ format: 'agentrix.seat-map', version: 1, seats: {
    reviewer: { model: 'agy:gemini-4-neon', effort: 'high', fast: false },
  } }), { mode: 0o600 });

  let registeredBeforeLaunch = false, seenId = null;
  const { tools } = createRoleTools({
    env: { AGENTRIX_BOOTSTRAP: bootstrap },
    cwd: projectPath,
    tempRoot: root,
    engine: async (argv, options) => {
      assert.equal(typeof options.beforeLaunch, 'function', 'start_role must pass beforeLaunch');
      seenId = randomUUID();
      await options.beforeLaunch(seenId);
      registeredBeforeLaunch = await isLeadRun(bootstrap, seenId);
      options.onEvent(dispatch.dispatchEvent('detached', seenId));
      return 0;
    },
  });
  const started = await tools.start_role({ seat: 'reviewer', title: 'Review draft', brief: 'Inspect draft.', readOnly: true });
  assert.equal(started.id, seenId);
  assert.equal(registeredBeforeLaunch, true, 'lead-runs contains the run before the worker process starts');
});


// A task the lead passed through answers the owner: its clean end does not wake the lead, even with files changed; a decision, an out-of-scope change
// or an end that did not finish cleanly still does.
test('a passed-through run wakes the lead only for a decision, an out-of-scope change or an unclean end', async t => {
  const end = (h, id, fields) => h.deps.acceptDispatchEvent(h.s, h.project, { type: 'dispatch-end', id, projectId: h.s.terminalId, sessionKey: h.s.sessionKey,
    model: 'agy:gemini-4-neon', effort: 'high', fast: false, exitCode: 0, reason: 'exit', outputTokens: null, activeMs: null, endedAt: h.now() + 100, ...fields });
  const cases = [[{ filesChangedCount: 3 }, 0], [{ needsDecision: true }, 1], [{ outOfScopeCount: 1 }, 1], [{ reason: 'error', exitCode: 1 }, 1]];
  for (const [fields, woken] of cases) {
    for (const passed of [true, false]) {
      const h = leadFixture(t, 'claude'), id = randomUUID(), told = [];
      h.deps.roomHost.isPassThrough = runId => passed && runId === id;
      h.deps.roleEnded = (...args) => { told.push(args[2].id); };
      h.deps.acceptDispatchEvent(h.s, h.project, { type: 'dispatch-declared', id, projectId: h.s.terminalId, sessionKey: h.s.sessionKey,
        agent: 'agy', seat: 'reviewer', role: '执行', title: 'Fix', cwd: '/synthetic', worktree: '/synthetic',
        requested: { model: 'agy:gemini-4-neon', effort: 'high', fast: false }, helperPid: 4321, source: 'dispatch', at: h.now() });
      end(h, id, fields);
      assert.equal(told.length, passed ? woken : 1, `${JSON.stringify(fields)} ${passed ? 'passed through' : 'lead run'}`);
    }
  }
});

// Over SSH the lead's signed record of a run stays on the server; the run's signed declaration says it was passed through.
test('an SSH run declared toOwner is passed through: its clean end does not wake the lead, a run declared without it does', async t => {
  for (const [toOwner, woken] of [[true, 0], [undefined, 1]]) {
    const h = leadFixture(t, 'claude'), id = randomUUID(), told = [];
    h.project.kind = 'ssh';
    h.deps.roomHost.isPassThrough = () => { throw new Error('an SSH run is not looked up in a local record'); };
    h.deps.roleEnded = (...args) => { told.push(args[2].id); };
    h.deps.acceptDispatchEvent(h.s, h.project, { type: 'dispatch-declared', id, projectId: h.s.terminalId, sessionKey: h.s.sessionKey,
      agent: 'agy', seat: 'developer', role: '执行', title: 'Fix', cwd: '/srv/project', worktree: '/srv/project',
      requested: { model: 'agy:gemini-4-neon', effort: 'high', fast: false }, helperPid: 4321, source: 'dispatch', at: h.now(),
      readOnly: false, allowDigest: 'a'.repeat(64), ...(toOwner !== undefined && { toOwner }) });
    h.deps.acceptDispatchEvent(h.s, h.project, { type: 'dispatch-end', id, projectId: h.s.terminalId, sessionKey: h.s.sessionKey,
      model: 'agy:gemini-4-neon', effort: 'high', fast: false, exitCode: 0, reason: 'exit', outputTokens: null, activeMs: null, endedAt: h.now() + 100,
      filesChangedCount: 2 });
    assert.equal(told.length, woken, `toOwner ${JSON.stringify(toOwner)}`);
  }
  // A signed declaration whose toOwner is anything but true is admitted without it: the run answers the lead.
  const { admitDispatch } = require('../electron/features/agents/dispatch-events.cjs');
  const declared = { type: 'dispatch-declared', id: randomUUID(), agent: 'agy', seat: 'developer', role: '执行', title: 'Fix', cwd: '/srv/project',
    worktree: '/srv/project', requested: { model: 'agy:gemini-4-neon', effort: 'high', fast: false }, helperPid: 4321, source: 'dispatch', at: 1000 };
  assert.deepEqual(admitDispatch({ ...declared, toOwner: true }), { event: { ...declared, toOwner: true }, dropped: [] });
  assert.deepEqual(admitDispatch({ ...declared, toOwner: 'yes' }), { event: declared, dropped: ['toOwner'] });
});

test('start_role toOwner records the pass-through in the lead’s signed run record and tells the role its answer goes to the owner', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-role-to-owner-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const projectPath = path.join(root, 'project'), runtime = path.join(root, 'runtime');
  fs.mkdirSync(projectPath, { recursive: true });
  fs.mkdirSync(runtime, { mode: 0o700 });
  const bootstrap = path.join(runtime, 'pane.json'), sessionKey = randomUUID(), leadScope = randomUUID();
  fs.writeFileSync(bootstrap, JSON.stringify({ format: 'agentrix.bootstrap', version: 1, projectId: 'pane', projectPath, sessionKey, pipeName: 'unused', leadScope }), { mode: 0o600 });
  fs.writeFileSync(bootstrap + '.mode.env', 'format=agentrix.session-mode\nversion=1\nmode=conductor\n', { mode: 0o600 });
  fs.writeFileSync(bootstrap + '.seats', JSON.stringify({ format: 'agentrix.seat-map', version: 1, seats: {
    developer: { model: 'agy:gemini-4-neon', effort: 'high', fast: false },
    frontend: { model: 'agy:gemini-4-neon', effort: 'high', fast: false },
  } }), { mode: 0o600 });
  const seen = [];
  const { tools } = createRoleTools({ env: { AGENTRIX_BOOTSTRAP: bootstrap }, cwd: projectPath, tempRoot: root,
    engine: async (argv, options) => {
      if (argv[0] === 'wait') return 0;
      const id = randomUUID();
      seen.push({ id, argv });
      await options.beforeLaunch(id);
      options.onEvent(dispatch.dispatchEvent('detached', id));
      return 0;
    } });
  const passed = await tools.start_role({ seat: 'developer', title: 'Fix', brief: '把按钮改成蓝色。', allow: ['src/**'], toOwner: true });
  const kept = await tools.start_role({ seat: 'frontend', title: 'Fix', brief: 'Make the button blue.', allow: ['docs/**'] });
  assert.ok(seen[0].argv.includes('--to-owner') && !seen[1].argv.includes('--to-owner'));
  const { passThroughBinding } = require('../electron/app/room-runs.cjs');
  const session = { bootstrapFile: bootstrap, terminalId: 'pane', sessionKey };
  assert.equal(passThroughBinding(session, passed.id)?.toOwner, true, 'main finds the pass-through by the lead’s own record');
  assert.equal(passThroughBinding(session, kept.id), null);
  const prompt = dispatch.briefOf({ agent: 'claude', cwd: projectPath, allow: [], toOwner: true }, Buffer.from('把按钮改成蓝色。')).toString();
  // Without a team or ledger the run still hands back: its answer reaches the owner through finish_role, with no notes for the lead.
  assert.match(prompt, /# Your answer goes to the owner[\s\S]*# Task\n\n把按钮改成蓝色。\n\n---\nHand this back with finish_role: the reply the task asks for is its answer\.$/,
    'the role is told its answer reaches the owner directly and is reminded to hand back after its task');
  assert.match(prompt, /^Call finish_role with answer and deadEnds \(required, \[\] if none\)\./m);
  assert.doesNotMatch(prompt, /finish_role\.findings|repo-relative paths/);
  assert.doesNotMatch(dispatch.briefOf({ agent: 'claude', cwd: projectPath, allow: [] }, Buffer.from('x')).toString(), /goes to the owner/);
});
