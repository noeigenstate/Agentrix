const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createSwitches } = require('../electron/features/native-session/switches.cjs');
const { createRouter } = require('../electron/features/native-session/router.cjs');
const { registerIpc } = require('../electron/features/native-session/ipc.cjs');
const { createEventStream } = require('../electron/features/native-session/events.cjs');
const { validEvent, validHandoff, validSwitchAnswer } = require('../electron/features/native-session/validate.cjs');
const { createShellEvents } = require('../electron/features/terminal-events/shell-events.cjs');
const { createTurnActivity } = require('../electron/features/terminal-events/turn-activity.cjs');
const { createSwitchHost } = require('../electron/features/terminal/switch-host.cjs');
const { CompletionWork } = require('../electron/completion-work.cjs');
const { PromptQueue } = require('../electron/prompt-queue.cjs');
const { loadPreload } = require('./helpers/load-with-stubs.cjs');
const { hookHarness } = require('./helpers/hook-harness.cjs');

const draft = (version = 1) => ({ version, text: 'Owner draft', images: ['data:image/png;base64,AA=='],
  undelivered: [{ clientMessageId: 'unsent', text: 'Not delivered yet' }] });
function fixture(t, { path: current = 'terminal', state = 'idle', background = { known: true, count: 0 }, sessions: extra = [] } = {}) {
  const session = { identity: {}, path: current, spec: { owner: 'gui', agent: 'claude', projectId: 'p', terminalId: 't', runtimeSessionId: 'old', providerSessionId: 'same-provider' } };
  let live = [session, ...extra], target = current === 'terminal' ? 'api' : 'terminal';
  const activity = { state, background, pending: false, draftBlocked: false }, events = [], preparations = [], commits = [], cancellations = [];
  let fail = false, delayed;
  const switches = createSwitches({ list: () => live, choose: () => ({ path: target }), observe: () => activity,
    publish: (value, payload) => events.push({ terminalId: value.spec.terminalId, payload: structuredClone(payload) }),
    async prepare(value, selected, handoff) {
      preparations.push({ value, selected, handoff });
      if (delayed) { delayed.started.resolve(); await delayed.resume.promise; delayed = null; }
      if (fail) throw new Error('Synthetic failure before any input');
      return { session: { ...value, path: selected, identity: {}, spec: { ...value.spec, runtimeSessionId: 'new' } },
        commit() { commits.push(handoff); live = [{ ...value, path: selected, identity: {}, spec: { ...value.spec, runtimeSessionId: 'new' } }]; },
        cancel() { cancellations.push(selected); } };
    } });
  t.after(() => { delayed?.resume.resolve(); return switches.close(); });
  const answer = action => switches.answer('t', 'old', { switch: { ...switches.state('t'), action } });
  const handoff = value => switches.answer('t', 'old', { handoff: { changeId: switches.state('t').changeId, draft: value || draft() } });
  async function pauseHandoff() {
    delayed = { started: Promise.withResolvers(), resume: Promise.withResolvers() };
    assert.equal(handoff().accepted, true);
    await delayed.started.promise;
    return delayed.resume.resolve;
  }
  return { switches, activity, events, preparations, commits, cancellations, answer, handoff, pauseHandoff,
    target: value => { target = value; }, fail: () => { fail = true; }, live: () => live };
}

for (const current of ['terminal', 'api']) test(`I1/I2: ${current} hands draft/images/unsent input over once without submitting it`, async t => {
  const f = fixture(t, { path: current }); f.switches.reconcile(); await f.switches.settled();
  assert.equal(f.switches.state('t').phase, 'preparing'); assert.equal(f.preparations.length, 0, 'old input stays until its acknowledged handoff');
  assert.deepEqual(f.handoff(), { changeId: 1, version: 1, accepted: true }); await f.switches.settled();
  assert.equal(f.commits.length, 1); assert.deepEqual(f.commits[0].draft, draft());
  assert.equal(f.switches.state('t').phase, 'stable'); assert.equal(f.switches.waiting(), 0);
  for (let i = 0; i < 4; i++) f.switches.observe('t'); await f.switches.settled();
  assert.equal(f.commits.length, 1); assert.equal(f.handoff().accepted, false);
});

test('I2: unreadable CLI input and a later edit preserve the old input surface', async t => {
  const f = fixture(t); f.activity.draftBlocked = true; f.switches.reconcile(); await f.switches.settled();
  assert.equal(f.switches.state('t').phase, 'waiting-turn'); assert.equal(f.switches.state('t').reason, '输入框里有未发送的文字');
  assert.equal(f.handoff().accepted, false); assert.equal(f.preparations.length, 0);
  f.activity.draftBlocked = false; f.switches.observe('t'); await f.switches.settled();
  const release = await f.pauseHandoff();
  f.activity.draftBlocked = true; release(); await f.switches.settled();
  assert.equal(f.commits.length, 0); assert.equal(f.cancellations.length, 1); assert.equal(f.switches.state('t').phase, 'waiting-turn');
});

test('I3/I7: switch state updates and replay do not arm completion or expand a project', async () => {
  const host = {}, calls = [];
  const context = { quitting: false, sessions: new Map([['t', host]]), scheduleState: () => calls.push('state') };
  context.structuredEvent = createShellEvents(context).structuredEvent;
  const state = { changeId: 1, current: 'api', target: 'terminal', phase: 'preparing', background: { count: 0, known: true }, requestId: null, reason: null };
  context.structuredEvent('t', { type: 'switch.updated', payload: state, runtimeSessionId: 'r', replay: true });
  assert.equal(calls.length, 0);
  context.structuredEvent('t', { type: 'switch.updated', payload: state, runtimeSessionId: 'r' });
  assert.deepEqual(calls, ['state']); assert.equal(host.switchState, state);
  // With the window's broadcast at hand a live switch step is shown at once, not after the coalescing delay.
  context.broadcast = () => calls.push('now');
  context.structuredEvent('t', { type: 'switch.updated', payload: { ...state, phase: 'committing' }, runtimeSessionId: 'r' });
  assert.deepEqual(calls, ['state', 'now']);
});

test('a new conversation or CLI drops native input holds but keeps risk checks and unrelated holds', () => {
  for (const agent of ['codex', 'claude']) {
    const source = { agent: 'codex', nativeMessages: new Map([['m', 'Old']]), promptQueue: new PromptQueue(), completionWork: new CompletionWork() };
    source.promptQueue.enqueue('Old', 1, 'm'); source.promptQueue.deliver('m'); source.promptQueue.enqueue('Old', 2, 'provider');
    for (const key of ['native-input:m', 'agentrix-risk-check', 'other']) source.completionWork.notifications.add(key);
    const target = { agent, nativeMessages: new Map(), promptQueue: new PromptQueue(), completionWork: new CompletionWork() };
    createSwitchHost({ sessions: new Map() }).retainAgentState(target, source);
    assert.deepEqual([target.nativeMessages.size, target.promptQueue.list(), [...target.completionWork.notifications]], [0, [], ['agentrix-risk-check', 'other']]);
  }
});

test('cancelling the last queued input restores a stopped or failed turn without completion, including after a switch', async () => {
  const project = { id: 'p' }, spec = { terminalId: 't', agent: 'claude', owner: 'gui', runtimeSessionId: 'first' };
  let armed = false, at = 1;
  const host = { sessions: new Map(), nativeSpecs: new Map([['t', spec]]), now: () => at, findProject: () => project,
    store: { findTerminal: () => ({ project }), setRestore() {}, expectCompletion: (_, value = true) => { armed = value; }, complete: assert.fail },
    PromptQueue, CompletionWork, ActionLog: class {}, ConversationLog: class {}, createNativeUsage: () => ({ apply() {} }),
    bindDispatchInbox() {}, scheduleState() {}, broadcast() {}, summarizeTask() {}, async scrubProjectSkills() {}, notifyCompletion: assert.fail };
  Object.assign(host, createTurnActivity(host), createShellEvents(host), createSwitchHost(host));
  for (const [runtimeSessionId, status] of [['first', 'interrupted'], ['second', 'failed']]) {
    if (runtimeSessionId === 'second') host.activateNative({ ...spec, runtimeSessionId });
    const emit = (type, payload) => host.structuredEvent('t', { runtimeSessionId, type, payload, turnId: 'turn', receivedAtMs: ++at });
    emit('session.state', { state: 'starting' });
    const s = host.sessions.get('t');
    emit('turn.started', { origin: 'user' });
    host.rememberNativeInput(s.nativeSpec, { clientMessageId: 'next', text: 'Another task' }, 'owner');
    emit('input.receipt', { clientMessageId: 'next', status: 'queued' });
    emit('turn.completed', { status });
    assert.equal(s.codexActivity, 'working');
    emit('input.receipt', { clientMessageId: 'next', status: 'rejected' });
    await Promise.resolve();
    assert.deepEqual([s.promptQueue.list(), s.codexActivity, armed], [[], 'interrupted', false]);
  }
});

test('I4: preparation failure retains the old path with a readable reason and never retries at idle', async t => {
  const f = fixture(t); f.fail(); f.switches.reconcile(); await f.switches.settled(); f.handoff(); await f.switches.settled();
  assert.equal(f.commits.length, 0); assert.equal(f.live()[0].path, 'terminal');
  assert.equal(f.switches.state('t').phase, 'stable'); assert.match(f.switches.state('t').reason, /已保留原会话/);
  f.switches.observe('t'); await f.switches.settled(); assert.equal(f.preparations.length, 1);
  const failed = f.events.at(-1).payload;
  assert.equal(failed.cause, 'Synthetic failure before any input', 'what stopped the change stays beside the general sentence');
  assert.ok(validEvent(createEventStream({ projectId: 'p', terminalId: 't', runtimeSessionId: 'r' }, () => {}, () => 1).publish('switch.updated', failed)));
  f.switches.reconcile(true); await f.switches.settled();
  assert.equal(f.switches.state('t').phase, 'preparing'); assert.equal(f.switches.state('t').cause, undefined, 'a retry starts without the last cause');
});

test('I5/I6: dispatch workers, shells, and an SSH session on its own CLI never enter switch preparation', async t => {
  const extra = [
    { identity: {}, path: 'api', spec: { terminalId: 'worker', agent: 'claude', owner: 'dispatch' } },
    { identity: {}, path: 'terminal', spec: { terminalId: 'remote', agent: 'codex', kind: 'ssh' } },
    { identity: {}, path: 'terminal', spec: { terminalId: 'shell', agent: null } },
  ];
  const f = fixture(t, { sessions: extra }); f.switches.reconcile(); await f.switches.settled(); f.handoff(); await f.switches.settled();
  assert.equal(f.preparations.length, 1); assert.equal(f.preparations[0].value.spec.providerSessionId, 'same-provider');
  assert.ok(f.events.every(event => event.terminalId === 't'));
});

test('an SSH lead whose seat moved to another CLI is staged there like a local one, and never to another path of its own', async t => {
  const remote = { identity: {}, path: 'native', spec: { owner: 'gui', terminalId: 'remote', agent: 'codex', kind: 'ssh', projectId: 'p' } };
  let lead = 'claude';
  const prepared = [];
  const switches = createSwitches({ list: () => [remote], observe: () => ({ state: 'idle', background: { known: true, count: 0 } }),
    choose: () => ({ agent: lead, path: lead === 'codex' ? 'api' : 'native' }), publish() {},
    checkTarget: async () => {}, reserveLeadHandoff: () => ({ file: 'handoff.md', discard() {}, keep() {} }),
    async prepare(value, target, _handoff, _current, _restoring, options) {
      prepared.push({ target, crossProvider: options.crossProvider, handoffFile: options.handoffFile });
      return { session: value, ready: () => true, failure: () => null, commit() {}, cancel() {} };
    } });
  t.after(() => switches.close());
  switches.reconcile(); await switches.settled();
  assert.deepEqual(prepared, [{ target: { agent: 'claude', path: 'native' }, crossProvider: true, handoffFile: 'handoff.md' }]);
  assert.equal(switches.state('remote').toAgent, 'claude');
  lead = 'codex'; switches.reconcile(); await switches.settled();
  assert.equal(prepared.length, 1, 'a path change on its own CLI is not staged');
  assert.equal(switches.state('remote').phase, 'stable');
});

test('I8: quick changes collapse to the latest target and cancel an in-flight obsolete preparation', async t => {
  const f = fixture(t); f.switches.reconcile(); await f.switches.settled();
  const oldId = f.switches.state('t').changeId;
  const release = await f.pauseHandoff();
  f.target('terminal'); f.switches.reconcile(); f.target('api'); f.switches.reconcile();
  assert.equal(f.switches.answer('t', 'old', { handoff: { changeId: oldId, draft: draft(2) } }).accepted, false);
  release(); await f.switches.settled(); assert.equal(f.commits.length, 0); assert.equal(f.cancellations.length, 1);
  f.handoff(draft(3)); await f.switches.settled(); assert.equal(f.commits.length, 1);
  assert.equal(f.switches.state('t').current, 'api');
});

test('F9/F24 unchanged routing preserves a background choice; an obsolete failure never overwrites a newer success', async t => {
  const f = fixture(t, { background: { known: false, count: null } }); f.switches.reconcile(); await f.switches.settled();
  f.answer('wait'); const waiting = structuredClone(f.switches.state('t'));
  f.switches.reconcile(); await f.switches.settled(); assert.deepEqual(f.switches.state('t'), waiting);
  f.answer('now'); await f.switches.settled();
  const release = await f.pauseHandoff();
  f.target('terminal'); f.switches.reconcile(); f.fail(); release(); await f.switches.settled();
  assert.equal(f.switches.state('t').phase, 'stable'); assert.equal(f.switches.state('t').reason, null);
});

for (const background of [{ known: true, count: 2 }, { known: false, count: null }]) test(`background choice is required for ${JSON.stringify(background)} and stale answers are ignored`, async t => {
  const f = fixture(t, { background }); f.switches.reconcile(); await f.switches.settled();
  assert.equal(f.switches.state('t').phase, 'awaiting-choice');
  const old = f.switches.state('t'); f.target('terminal'); f.switches.reconcile(); await f.switches.settled();
  f.target('api'); f.switches.reconcile(); await f.switches.settled();
  assert.equal(f.switches.answer('t', 'old', { switch: { changeId: old.changeId, requestId: old.requestId, action: 'now' } }).accepted, false);
  assert.equal(f.answer('wait').accepted, true); await f.switches.settled(); assert.equal(f.switches.state('t').phase, 'waiting-background');
  f.activity.background = { known: true, count: 0 }; f.switches.observe('t'); await f.switches.settled();
  f.handoff(); await f.switches.settled(); assert.equal(f.commits.length, 1);
});

test('working, approval wait and queued input must end before a switch, including stop followed by idle', async t => {
  const f = fixture(t, { state: 'running' }); f.switches.reconcile(); await f.switches.settled();
  assert.equal(f.switches.state('t').phase, 'waiting-turn');
  f.activity.state = 'waiting'; f.switches.observe('t'); await f.switches.settled(); assert.equal(f.preparations.length, 0);
  f.activity.state = 'idle'; f.activity.pending = true; f.switches.observe('t'); await f.switches.settled(); assert.equal(f.preparations.length, 0);
  f.activity.pending = false; f.switches.observe('t'); await f.switches.settled(); f.handoff(); await f.switches.settled(); assert.equal(f.commits.length, 1);
});

test('native:answer rejects an older draft arriving after version 2 during the same cross-CLI switch', async t => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-switch-'));
  const handoffFile = path.join(cwd, 'lead-handoff.md');
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  fs.writeFileSync(handoffFile, 'Continue the review.');
  const settings = { get: () => ({}) }, switching = Promise.withResolvers(), resume = Promise.withResolvers();
  const provider = { facts: () => [], create(spec, emit) {
    const stream = createEventStream(spec, emit);
    return { start() { stream.publish('session.state', { state: 'idle', reason: null }); }, snapshot: stream.snapshot, close() {} };
  } };
  const router = createRouter({
    claude: provider, codex: provider, settings, emit() {},
    resolveSpec: terminalId => ({ owner: 'gui', projectId: 'p', terminalId, cwd }),
    chooseSwitchTarget: () => ({ agent: 'codex', path: 'native' }),
    reserveLeadHandoff: () => ({ file: handoffFile }), prepareHandoff: () => ({ handoffFile }),
    activateNative() { switching.resolve(); return resume.promise; },
  });
  t.after(resume.resolve);
  t.after(() => router.close());
  const handlers = new Map();
  registerIpc({ handle: (name, fn) => handlers.set(name, fn), router, settings, claude: provider });
  let bridge;
  loadPreload('electron/preload.cjs', {
    contextBridge: { exposeInMainWorld(_name, api) { bridge = api.nativeSession; } },
    ipcRenderer: { async invoke(channel, ...args) {
      assert.equal(channel, 'native:answer');
      return { ok: true, value: await handlers.get(channel)(...args) };
    } },
  });
  const { runtimeSessionId } = await router.start('t', { agent: 'claude' });
  await router.reconcileLead('p', new Set(['t']));
  const { changeId } = router.switchState('t');
  const offer = (draft, id = changeId, pane = 't', runtime = runtimeSessionId) => bridge.answer(pane, runtime, `handoff-${id}`, { handoff: { changeId: id, draft } });
  const latest = { ...draft(2), text: 'Revised draft' };
  assert.equal(router.switchState('t').phase, 'preparing');
  // Deliver both in the same turn so the queued commit cannot reject the second offer just because preparation ended.
  const [newer, older] = await Promise.all([offer(latest), offer(draft(1))]);
  assert.deepEqual(newer.value, { changeId, version: 2, accepted: true });
  assert.deepEqual(older.value, { accepted: false });
  await switching.promise;
  assert.equal(router.switchState('t').phase, 'switching');
  // A window loaded mid-commit edits the copy it found in the snapshot. It must continue from version 2.
  const entry = { model: {}, handoff: structuredClone(router.snapshot('t').handoff) };
  const hook = hookHarness('src/features/native-session/draft-handoff.ts', {
    './native-store.ts': { useNativeEntry: () => entry, resolveSwitch: state => state },
    './native-bridge.ts': { nativeBridge: () => bridge },
  });
  t.after(() => hook.dispose());
  const render = () => hook.render('useHandoff', 't', runtimeSessionId, router.switchState('t')).result;
  const { version, ...copy } = render().incoming, edited = { ...copy, text: 'Edited during the switch' };
  entry.handoff = null;
  render().offer(edited); render();
  assert.deepEqual(router.snapshot('t').handoff.draft, { version: 3, ...edited });
  const refused = await Promise.all([offer(latest), offer(draft(3)), offer(draft(4), changeId - 1), offer(draft(4), changeId, 'other'), offer(draft(4), changeId, 't', 'other')]);
  assert.ok(refused.every(result => result.value.accepted === false));
  resume.resolve();
  await router.settled();
  assert.equal(router.switchState('t').outcome, 'switched');
  assert.deepEqual(router.snapshot('t').handoff.draft, { version: 3, ...edited });
});

test('IPC accepts bounded frozen switch/handoff shapes and rejects extra options, invalid versions and file paths', () => {
  assert.ok(validSwitchAnswer({ switch: { changeId: 1, requestId: 'request', action: 'now' } }));
  assert.ok(validHandoff({ handoff: { changeId: 1, draft: draft() } }));
  for (const bad of [{ ...draft(), version: -1 }, { ...draft(), images: ['/private/file.png'] }, { ...draft(), env: {} }, { ...draft(), undelivered: [{ clientMessageId: 'x', text: 'x', cwd: '/escape' }] }]) {
    assert.equal(validHandoff({ handoff: { changeId: 1, draft: bad } }), false);
  }
  assert.equal(validSwitchAnswer({ switch: { changeId: 1, requestId: 'request', action: 'now', cwd: '/escape' } }), false);
  const stream = createEventStream({ projectId: 'p', terminalId: 't', runtimeSessionId: 'r' }, () => {}, () => 1);
  assert.ok(validEvent(stream.publish('switch.updated', { changeId: 1, current: 'api', target: 'terminal', phase: 'awaiting-choice', background: { count: null, known: false }, requestId: 'request', reason: null })));
  const failed = { changeId: 1, current: 'api', target: 'terminal', phase: 'stable', background: { count: 0, known: true }, requestId: null, reason: 'kept', outcome: 'failed' };
  assert.ok(validEvent(stream.publish('switch.updated', { ...failed, cause: 'terminal_agent_exited' })));
  for (const cause of [7, '', 'x'.repeat(201)]) assert.equal(validEvent({ ...stream.publish('switch.updated', failed), payload: { ...failed, cause } }), false);
});

