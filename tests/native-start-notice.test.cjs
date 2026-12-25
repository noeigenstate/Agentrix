'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { createNativeHost } = require('../electron/features/native-session/host.cjs');
const { createRouter } = require('../electron/features/native-session/router.cjs');
const { createEventStream } = require('../electron/features/native-session/events.cjs');
const { createShellEvents } = require('../electron/features/terminal-events/shell-events.cjs');
const { createTurnActivity } = require('../electron/features/terminal-events/turn-activity.cjs');
const { createSwitchHost } = require('../electron/features/terminal/switch-host.cjs');
const { createRoleNotices } = require('../electron/features/terminal-events/role-notices.cjs');
const { createDispatchIntake } = require('../electron/features/agents/dispatch-intake.cjs');
const { bindRoleConversation } = require('../electron/features/agents/lead-runs.cjs');
const { AgentCalls } = require('../electron/features/agents/agent-calls.cjs');
const { CompletionWork } = require('../electron/completion-work.cjs');
const { PromptQueue } = require('../electron/prompt-queue.cjs');
const { adapterOf } = require('../electron/features/cli-adapters/registry.cjs');
const { waitFor } = require('../scripts/wait.mjs');

const SOON = 4000;

function makeProvider(state, { openHook, sendHook, interruptHook, lazyThread = false } = {}) {
  return {
    facts: () => [],
    apiState: () => ({ status: 'ready', reason: null }),
    route: () => ({ billing: 'api', refusal: null }),
    usage: { summary: () => ({}) },
    create(spec, emit) {
      const num = ++state.count;
      let status = 'starting', closed = false, turnSeq = 0;
      const stream = createEventStream(spec, emit, () => ++state.clock);
      const open = async mode => {
        const entry = { num, mode, spec, runtime, stream, sent: [], interrupts: 0 };
        state.runtimes.push(entry);
        stream.provider(spec.providerSessionId || null);
        stream.publish('session.state', { state: 'starting', reason: null });
        if (openHook) await openHook(entry);
        const thread = spec.providerSessionId ?? (lazyThread ? null : `${spec.agent}-thread-${num}`);
        entry.thread = thread;
        stream.provider(thread);
        status = 'idle';
        stream.publish('session.state', { state: 'idle', reason: null });
        return { providerSessionId: thread };
      };
      const runtime = {
        spec,
        start: () => open('start'),
        resume: () => open('resume'),
        async send(input) {
          const entry = state.runtimes.find(item => item.runtime === runtime);
          entry.sent.push(input);
          if (sendHook) return sendHook(entry, input);
          const turnId = `turn-${num}-${++turnSeq}`;
          stream.turn(turnId);
          stream.publish('turn.started', { origin: 'user', clientMessageId: input.clientMessageId });
          stream.publish('input.receipt', { clientMessageId: input.clientMessageId, status: 'consumed' });
          stream.publish('turn.completed', { status: 'completed' });
          stream.turn(null);
          return { clientMessageId: input.clientMessageId, status: 'consumed' };
        },
        async interrupt(options) {
          const entry = state.runtimes.find(item => item.runtime === runtime);
          if (entry) entry.interrupts++;
          if (interruptHook) return interruptHook(entry, options);
        },
        disconnect(reason = 'lost') {
          status = 'disconnected';
          stream.publish('session.state', { state: 'disconnected', reason });
        },
        status: () => ({ state: status, reason: null, requests: [] }),
        snapshot: () => ({ ...stream.snapshot(), state: status, requests: [] }),
        async close() {
          if (closed) return;
          closed = true;
          status = 'stopped';
        },
      };
      return runtime;
    },
  };
}

function makeHarnessDeps({ root, projectDir, runtimeDir, project, kind, state, sessions, nativeSpecs,
  startupErrors, store, alerts, refused, reports, onReadHandback }) {
  const deps = {
    directory: root, runtimeDir, sessions, nativeSpecs, startupErrors, store, adapterOf, randomUUID,
    quitting: false, now: () => ++state.clock, t: value => value, path, fs,
    report: error => reports.push(error),
    findProject: () => project,
    broadcast() {}, scheduleState() {}, send() {}, rememberClaudeSource() {},
    sameDirectory: (a, b) => path.resolve(a) === path.resolve(b),
    summarizeTask: () => '', scrubProjectSkills: async () => {},
    loadTeamLocator: () => ({ locateTeam: async () => ({ status: 'outside_git' }) }),
    notifyCompletion: () => alerts.push(state.clock),
    dispatchRefused: packet => refused.push(packet),
    bindRoleConversation, AgentCalls, CompletionWork, PromptQueue,
    ActionLog: class { settle() {} }, ConversationLog: class { settle() {} },
    dashboard: { run() {} },
    createNativeUsage: () => ({ apply() {}, snapshot: () => null }),
    routing: {
      seatsInfo: () => ({ conductor: true }),
      leadOptions: () => ({ model: 'm1', effort: 'high', fast: false }),
      launch: () => ({ conductor: true, agentSeats: {}, roles: [] }),
      modeNote: () => 'mode changed',
      endSession() {},
    },
    writeSeatMap: () => '', startupNote: () => '', READING_NOTE: '', handoffFile: () => '',
    updateDispatchLaunchSeats() {}, updateDispatchSeats() {}, updateBootstrapLead() {},
    prepareConversationBootstrap(spec) {
      if (!spec.bootstrapFile || spec.kind === 'ssh') return;
      const file = path.join(runtimeDir, `${spec.terminalId}-${spec.runtimeSessionId}.json`);
      fs.writeFileSync(file, JSON.stringify({
        projectId: spec.terminalId, projectPath: projectDir, sessionKey: spec.sessionKey, leadScope: spec.leadScope,
      }), { mode: 0o600 });
      spec.bootstrapFile = file;
      return () => fs.rmSync(file, { force: true });
    },
    disposeTerminal(id, { preserveNative = false, preserveCalls = false } = {}) {
      const s = sessions.get(id);
      sessions.delete(id);
      nativeSpecs.delete(id);
      if (!preserveNative) void deps.nativeSessions?.forget(id).catch(deps.report);
      if (!preserveCalls) { deps.discardRoleEnds?.(id); deps.disposeDispatchInbox?.(id); }
      s?.promptQueue?.reset?.();
      s?.completionWork?.reset?.();
    },
    readLeadHandback: async (s, p, runId) => onReadHandback
      ? onReadHandback(s, p, runId)
      : ({ seat: 'backend', title: 'Task', answer: `done-${runId}`, source: 'finish-role' }),
    nativeSpec(id, selected, resume, validateOnly) {
      if (validateOnly) return;
      const sessionId = randomUUID(), sessionKey = randomUUID();
      const bootstrapFile = kind === 'ssh' ? null : path.join(runtimeDir, `${id}.json`);
      if (bootstrapFile) {
        fs.writeFileSync(bootstrapFile, JSON.stringify({ projectId: id, projectPath: projectDir, sessionKey }), { mode: 0o600 });
      }
      const spec = {
        agent: selected, owner: 'gui', kind, projectId: project.id, terminalId: id, cwd: projectDir,
        model: 'm1', effort: 'high', fast: false, sessionId, sessionKey, bootstrapFile,
        providerSessionId: resume ? state.resumeId ?? null : null,
      };
      nativeSpecs.set(id, spec);
      return spec;
    },
  };
  Object.assign(deps, createTurnActivity(deps), createSwitchHost(deps), createDispatchIntake(deps),
    createRoleNotices(deps), createShellEvents(deps));
  Object.assign(deps, createNativeHost(deps));
  return deps;
}

function makeHarness(t, { agent = 'codex', kind = 'local', openHook, sendHook, interruptHook,
  lazyThread = false, onReadHandback, chooseSwitchTarget } = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agx-start-notice-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const projectDir = fs.mkdtempSync(path.join(root, 'proj-'));
  const runtimeDir = fs.mkdtempSync(path.join(root, 'rt-'));
  const project = { id: 'p1', kind, path: projectDir, completionArmed: false };
  const sessions = new Map(), nativeSpecs = new Map(), startupErrors = new Map();
  const state = { count: 0, clock: Date.now(), runtimes: [] };
  const events = [], refused = [], alerts = [], reports = [], sendReceipts = [], completed = new Set();
  const store = {
    projects: [project],
    findTerminal: id => id === 'pane' ? { project, record: { id: 'pane', restore: {} } } : null,
    setRestore() {},
    expectCompletion(_id, value = true) { project.completionArmed = value; },
    complete(_id, key) {
      if (!project.completionArmed || completed.has(key)) return false;
      completed.add(key);
      project.completionArmed = false;
      return true;
    },
  };
  const deps = makeHarnessDeps({
    root, projectDir, runtimeDir, project, kind, state, sessions, nativeSpecs,
    startupErrors, store, alerts, refused, reports, onReadHandback,
  });
  const provider = makeProvider(state, { openHook, sendHook, interruptHook, lazyThread });
  const options = deps.nativeRouterOptions(root, provider, provider, { agy: provider });
  const router = createRouter({
    ...options, claude: provider, settings: { get: () => ({}) }, reconnectOptions: { delays: [0] },
    // The sessions' times and the host's come from one clock, as in the app: with two, a machine fast enough drops a turn as older than its session.
    now: deps.now, chooseSwitchTarget,
    emit: event => { events.push(event); options.emit(event); },
  });
  deps.nativeSessions = {
    ...router,
    async send(...args) {
      const receipt = await router.send(...args);
      sendReceipts.push(receipt);
      return receipt;
    },
  };
  t.after(async () => {
    await router.close();
    deps.discardRoleEnds('pane');
    await deps.disposeDispatchInbox();
  });
  const allSent = () => state.runtimes.flatMap(entry => entry.sent.map(input => ({ runtime: entry.spec.runtimeSessionId, ...input })));
  const roleSent = () => allSent().filter(input => input.internal === true);
  const endRole = (id, { lead = sessions.get('pane'), release, ...fields } = {}) => deps.roleEnded(
    lead, project, { type: 'dispatch-end', id, reason: 'exit', exitCode: 0, endedAt: ++state.clock, ...fields }, release,
  );
  return {
    agent, project, deps, router, state, events, refused, alerts, reports, sendReceipts,
    allSent, roleSent, endRole, session: () => sessions.get('pane'),
  };
}

test('cold start holds role notices and delivers them once in arrival order after start completes without owner input', async t => {
  const openEntered = Promise.withResolvers(), openGate = Promise.withResolvers();
  const readEntered = Promise.withResolvers(), readGate = Promise.withResolvers();
  const [a, b, c] = [randomUUID(), randomUUID(), randomUUID()];
  let heldA = false;
  const h = makeHarness(t, {
    openHook: async () => { openEntered.resolve(); await openGate.promise; },
    onReadHandback: async (_s, _p, id) => {
      if (id === a && !heldA) { heldA = true; readEntered.resolve(); await readGate.promise; }
      return { seat: 'backend', title: 'Task', answer: `done-${id}`, source: 'finish-role' };
    },
  });
  t.after(() => { openGate.resolve(); readGate.resolve(); });

  const starting = h.router.start('pane', { agent: 'codex' });
  await openEntered.promise;
  assert.ok(h.session()?.nativeRuntimeSessionId, 'pane host exists in starting state');

  // Notices A and B arrive while cold start is still opening.
  await h.endRole(a);
  await h.endRole(b);
  assert.deepEqual(h.sendReceipts, [], 'startup must hold role notices before calling router.send');
  assert.deepEqual(h.roleSent(), [], 'nothing delivered while starting');

  // Direct pre-admission system send during startup rejects immediately instead of hanging.
  const direct = await h.router.send('pane', h.session().nativeRuntimeSessionId, { clientMessageId: 'probe', text: 'probe' }, 'system');
  assert.deepEqual(direct, { status: 'rejected', reason: 'starting' });

  // Finish startup: A starts draining; C arrives while A is reading handback and must wait behind A and B.
  openGate.resolve();
  await starting;
  await readEntered.promise;
  const lateC = h.endRole(c);
  readGate.resolve();
  await lateC;

  await waitFor(() => h.roleSent().length === 3, 'all three notices auto-delivered after cold start', SOON);
  const order = h.roleSent().map(input => [a, b, c].find(id => input.text.includes(id)));
  assert.deepEqual(order, [a, b, c], 'notices delivered strictly in arrival order');

  // Replays and extra flushes must never deliver a second time.
  for (const id of [a, b, c]) await h.endRole(id);
  await h.deps.flushRoleEnds('pane');
  assert.equal(h.roleSent().length, 3, 'each notice delivered once');
  assert.deepEqual(h.reports, [], 'no spurious error reports');
});

test('reconnect and model-switch reopen hold notices and auto-deliver once in order without waiting for owner input', async t => {
  for (const mode of ['auto-reconnect', 'manual-reconnect', 'model-switch', 'start-reroute']) {
    const reopenEntered = Promise.withResolvers(), reopenGate = Promise.withResolvers();
    const [a, b] = [randomUUID(), randomUUID()];
    const h = makeHarness(t, {
      agent: 'agy',
      openHook: async entry => {
        const block = mode === 'start-reroute' ? entry.num === 1 || entry.num === 2 : entry.num === 2;
        if (block && !reopenEntered.settled) {
          reopenEntered.settled = true;
          reopenEntered.resolve();
          await reopenGate.promise;
        }
      },
    });
    t.after(() => reopenGate.resolve());

    let pendingOp;
    if (mode === 'start-reroute') {
      pendingOp = h.router.start('pane', { agent: 'agy' });
      await reopenEntered.promise;
      await h.router.applyRouting('pane', { model: 'm2' });
      await h.endRole(a);
      await h.endRole(b);
      assert.equal(h.roleSent().length, 0, `${mode}: held while rerouting start`);
      reopenGate.resolve();
      await pendingOp;
      await h.router.settled();
    } else {
      const first = await h.router.start('pane', { agent: 'agy' });
      h.state.resumeId = h.router.providerSessionId('pane');
      if (mode === 'auto-reconnect') {
        h.router.focusChanged('pane');
        h.state.runtimes[0].runtime.disconnect('connection_lost');
        await reopenEntered.promise;
      } else if (mode === 'manual-reconnect') {
        await h.router.stop('pane', first.runtimeSessionId);
        pendingOp = h.router.start('pane', { agent: 'agy', resume: true });
        await reopenEntered.promise;
      } else {
        pendingOp = h.router.applyRouting('pane', { model: 'm2' });
        await reopenEntered.promise;
      }
      await h.endRole(a);
      await h.endRole(b);
      assert.equal(h.roleSent().length, 0, `${mode}: held during reopen`);
      reopenGate.resolve();
      if (pendingOp) await pendingOp;
      await h.router.settled();
    }

    await waitFor(() => h.roleSent().length === 2, `${mode}: auto-delivered after ready`, SOON);
    const order = h.roleSent().map(input => [a, b].find(id => input.text.includes(id)));
    assert.deepEqual(order, [a, b], `${mode}: delivered in order`);
    await h.deps.flushRoleEnds('pane');
    assert.equal(h.roleSent().length, 2, `${mode}: delivered once`);
    assert.deepEqual(h.reports, [], `${mode}: no error reports`);
  }
});

test('startup failure, explicit stop, close and conversation switch never deliver to the wrong conversation or open a turn', async t => {
  for (const outcome of ['fail', 'stop', 'close', 'new-conversation', 'other-thread']) {
    const openEntered = Promise.withResolvers(), openGate = Promise.withResolvers();
    const blockNum = ['new-conversation', 'other-thread'].includes(outcome) ? 2 : 1;
    const h = makeHarness(t, {
      agent: 'codex',
      lazyThread: outcome === 'new-conversation',
      openHook: async entry => {
        if (entry.num !== blockNum) return;
        openEntered.resolve();
        await openGate.promise;
        if (outcome === 'fail') {
          throw Object.assign(new Error('codex_auth_required'), { code: 'codex_auth_required', category: 'auth' });
        }
      },
    });
    t.after(() => openGate.resolve());
    const id = randomUUID();

    if (outcome === 'fail') {
      const opening = h.router.start('pane', { agent: 'codex' });
      await openEntered.promise;
      await h.endRole(id);
      openGate.resolve();
      await assert.rejects(opening);
    } else if (outcome === 'stop') {
      const opening = h.router.start('pane', { agent: 'codex' });
      await openEntered.promise;
      await h.endRole(id);
      const stopping = h.router.stop('pane', h.session().nativeRuntimeSessionId);
      openGate.resolve();
      await stopping;
      await assert.rejects(opening, /session_closed/);
    } else if (outcome === 'close') {
      const opening = h.router.start('pane', { agent: 'codex' });
      await openEntered.promise;
      const releases = [];
      await h.endRole(id, { release: replay => releases.push(replay) });
      h.deps.disposeTerminal('pane');
      openGate.resolve();
      await assert.rejects(opening, /session_closed/);
      assert.deepEqual(releases, [false], 'closing releases held completion without replaying');
    } else if (outcome === 'new-conversation') {
      const first = await h.router.start('pane', { agent: 'codex' });
      const nc = h.router.newConversation('pane', first.runtimeSessionId);
      await openEntered.promise;
      await h.endRole(id);
      openGate.resolve();
      await nc;
    } else {
      const first = await h.router.start('pane', { agent: 'codex' });
      const firstLead = h.session();
      await h.router.stop('pane', first.runtimeSessionId);
      const reopening = h.router.start('pane', { agent: 'codex', resume: true, sessionId: 'other-conv-id' });
      await openEntered.promise;
      await h.endRole(id, { lead: firstLead });
      openGate.resolve();
      await reopening;
      await h.deps.flushRoleEnds('pane');
      assert.ok(h.refused.some(item => item.id === id && item.code === 'dispatch.conversation_changed'));
    }

    await h.router.settled();
    await h.deps.flushRoleEnds('pane');
    assert.equal(h.roleSent().length, 0, `${outcome}: must never deliver or start a turn`);
  }
});

test('explicit owner interrupt during startup or reopen prevents held role notices from starting a turn while mode switch still works', async t => {
  for (const mode of ['cold-start', 'model-switch', 'auto-reconnect']) {
    const openEntered = Promise.withResolvers(), openGate = Promise.withResolvers();
    const h = makeHarness(t, {
      agent: 'agy',
      openHook: async entry => {
        if (mode === 'cold-start' ? entry.num === 1 : entry.num === 2) {
          openEntered.resolve();
          await openGate.promise;
        }
      },
    });
    t.after(() => openGate.resolve());
    const id = randomUUID();
    let pendingOp;

    if (mode === 'cold-start') {
      pendingOp = h.router.start('pane', { agent: 'agy' });
      await openEntered.promise;
      await h.endRole(id);
      await h.router.interrupt('pane', h.session().nativeRuntimeSessionId);
    } else if (mode === 'model-switch') {
      const first = await h.router.start('pane', { agent: 'agy' });
      pendingOp = h.router.applyRouting('pane', { model: 'm2' });
      await openEntered.promise;
      await h.endRole(id);
      await h.router.interrupt('pane', first.runtimeSessionId);
    } else {
      const first = await h.router.start('pane', { agent: 'agy' });
      h.router.focusChanged('pane');
      h.state.runtimes[0].runtime.disconnect('connection_lost');
      await openEntered.promise;
      await h.endRole(id);
      await h.router.interrupt('pane', first.runtimeSessionId);
    }

    openGate.resolve();
    if (pendingOp) await pendingOp;
    await h.router.settled();
    await h.deps.flushRoleEnds('pane');

    assert.equal(h.roleSent().length, 0, `${mode}: owner interrupt must stop held notice from auto-starting a turn`);

    // Mode switch still works after owner interrupt (existing mode-switch rules unchanged).
    const beforeAll = h.allSent().length;
    await h.deps.tellMode(h.session(), h.project);
    assert.equal(h.allSent().length, beforeAll + 1, `${mode}: mode switch still sends after owner interrupt`);

    // Once the owner explicitly sends a new message, the held notice is delivered on that resumed conversation.
    await h.router.send('pane', h.session().nativeRuntimeSessionId, { clientMessageId: 'owner-1', text: 'continue' }, 'owner');
    await waitFor(() => h.roleSent().length === 2, `${mode}: held role notice delivered after owner resumes`, SOON);
    assert.equal(h.roleSent().filter(input => input.text.includes(id)).length, 1, `${mode}: role notice delivered once`);
  }
});

test('delayed role notice after model-switch reopen fires completion notification once', async t => {
  const reopenEntered = Promise.withResolvers(), reopenGate = Promise.withResolvers();
  const runId = randomUUID();
  let declared = false;
  const h = makeHarness(t, {
    agent: 'codex',
    openHook: async entry => {
      if (entry.num === 2) { reopenEntered.resolve(); await reopenGate.promise; }
    },
    sendHook: async (entry, input) => {
      const turnId = `turn-${entry.num}-${entry.sent.length}`;
      entry.stream.turn(turnId);
      entry.stream.publish('turn.started', { origin: 'user', clientMessageId: input.clientMessageId });
      entry.stream.publish('input.receipt', { clientMessageId: input.clientMessageId, status: 'consumed' });
      if (!declared && input.clientMessageId === 'owner-1') {
        declared = true;
        const s1 = h.session();
        h.deps.acceptDispatchEvent(s1, h.project, {
          projectId: 'pane', sessionKey: s1.sessionKey, type: 'dispatch-declared', id: runId,
          agent: 'claude', role: '执行', title: 'Task', cwd: h.project.path, worktree: h.project.path,
          requested: { model: 'opus', effort: 'high', fast: false }, helperPid: process.pid, source: 'dispatch', at: ++h.state.clock,
        });
      }
      entry.stream.publish('turn.completed', { status: 'completed' });
      entry.stream.turn(null);
      return { clientMessageId: input.clientMessageId, status: 'consumed' };
    },
  });
  t.after(() => reopenGate.resolve());

  const first = await h.router.start('pane', { agent: 'codex' });
  const s1 = h.session();
  await h.router.send('pane', first.runtimeSessionId, { clientMessageId: 'owner-1', text: 'do task' }, 'owner');
  assert.equal(h.alerts.length, 0, 'open role holds completion alert');

  const switching = h.router.applyRouting('pane', { model: 'm2' });
  await reopenEntered.promise;
  h.deps.acceptDispatchEvent(s1, h.project, {
    projectId: 'pane', sessionKey: s1.sessionKey, type: 'dispatch-end', id: runId,
    reason: 'exit', exitCode: 0, model: 'opus', effort: 'high', fast: false, endedAt: ++h.state.clock,
    outputTokens: null, activeMs: null,
  });
  assert.equal(h.alerts.length, 0, 'held role notice during reopen must not fire premature alert');

  reopenGate.resolve();
  await switching;
  await h.router.settled();
  await waitFor(() => h.roleSent().length === 1, 'role notice delivered after model switch', SOON);
  await waitFor(() => h.alerts.length > 0, 'completion alert after the summary turn', SOON);
  await h.router.settled();
  assert.equal(h.alerts.length, 1, 'completion alert fires exactly once after summary turn');
  assert.equal(h.project.completionArmed, false, 'completion stays disarmed');
});

test('delayed role notice delivered after reopen never rearms or duplicates a completed round alert', async t => {
  const openEntered = Promise.withResolvers(), openGate = Promise.withResolvers();
  const h = makeHarness(t, {
    agent: 'codex',
    openHook: async entry => {
      if (entry.num === 2) { openEntered.resolve(); await openGate.promise; }
    },
  });
  t.after(() => openGate.resolve());

  const first = await h.router.start('pane', { agent: 'codex' });
  h.state.resumeId = h.router.providerSessionId('pane');
  await h.router.send('pane', first.runtimeSessionId, { clientMessageId: 'owner-2', text: 'done round' }, 'owner');
  assert.equal(h.alerts.length, 1, 'owner round alerted once');
  assert.equal(h.project.completionArmed, false);

  await h.router.stop('pane', first.runtimeSessionId);
  const reopening = h.router.start('pane', { agent: 'codex', resume: true });
  await openEntered.promise;
  await h.endRole(randomUUID());
  openGate.resolve();
  await reopening;

  await waitFor(() => h.roleSent().length === 1, 'delayed notice delivered after reopen', SOON);
  assert.equal(h.alerts.length, 1, 'delayed notice summary turn must not fire a second completion alert');
  assert.equal(h.project.completionArmed, false, 'delayed notice must never rearm completion');
});

test('a round the owner stopped long after the start is still woken by a member that ends afterwards', async t => {
  const h = makeHarness(t, { agent: 'agy' }), id = randomUUID();
  const { runtimeSessionId } = await h.router.start('pane', { agent: 'agy' });
  await h.router.interrupt('pane', runtimeSessionId);
  await h.endRole(id);
  await waitFor(() => h.roleSent().length === 1, 'the end is told without a new message from the owner', SOON);
  assert.ok(h.roleSent()[0].text.includes(id));
});
