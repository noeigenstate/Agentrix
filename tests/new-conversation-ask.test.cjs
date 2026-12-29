// /new in a pane whose members still work: main refuses first and says how many, and stops them only on the owner's word.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { once } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createCloseRoles } = require('../electron/app/close-roles.cjs');
const { AgentCalls } = require('../electron/features/agents/agent-calls.cjs');
const { bindRoleConversation, leadRunRegistry } = require('../electron/features/agents/lead-runs.cjs');
const { createNativeHost } = require('../electron/features/native-session/host.cjs');
const { registerIpc } = require('../electron/features/native-session/ipc.cjs');
const { createRouter } = require('../electron/features/native-session/router.cjs');
const { createEventStream } = require('../electron/features/native-session/events.cjs');
const { hookHarness, rendererLoader } = require('./helpers/hook-harness.cjs');

const WAIT = { message: '请等待当前任务结束后再开始新对话。' }, ASKED = { code: 'members-working', count: 3 };
const HELPER = `const server = require('node:net').createServer(socket => socket.end(process.argv[1]));
server.listen(0, '127.0.0.1', () => process.send(server.address().port));`;

// A pane whose lead is idle. `members.count` of its members work until `members.stop` has run.
async function open(t, { kind = 'local' } = {}) {
  const processes = [], log = [], flushed = [], members = { count: 3, stop: async () => { members.count = 0; } };
  const create = (spec, emit) => {
    const api = createEventStream(spec, emit), row = { alive: false, sent: [] };
    let state = 'starting';
    row.say = value => { state = value; api.publish('session.state', { state, reason: null }); };
    const start = async () => {
      row.alive = true; processes.push(row); log.push('start');
      const providerSessionId = `c${processes.length}`;
      api.provider(providerSessionId); row.say('idle');
      return { providerSessionId };
    };
    return { start, resume: start, prepareResume() {}, activity: () => ({ known: true, count: 0 }), applyRouting: async options => options,
      snapshot: () => ({ ...api.snapshot(), state, requests: [] }), async interrupt() { log.push('interrupt'); },
      async send(message) { row.sent.push(message.text); return { clientMessageId: message.clientMessageId, status: 'consumed' }; },
      async close() { row.alive = false; log.push('close'); row.say('stopped'); } };
  };
  const unused = { facts: () => [], usage: { summary: () => ({}) } };
  const router = createRouter({ claude: unused, codex: { ...unused, create }, settings: { get: () => ({}) }, emit() {},
    resolveSpec: id => ({ agent: 'codex', owner: 'gui', kind, projectId: 'p', terminalId: id, cwd: os.tmpdir(), model: 'A', env: {} }),
    settleLeadSwitch: id => { flushed.push(id); },
    membersWorking: async () => { log.push('count'); return members.count; }, stopMembers: async id => { log.push(`stop ${id}`); await members.stop(); } });
  t.after(() => router.close());
  await router.start('pane', { agent: 'codex' });
  log.length = 0;
  const sid = () => router.snapshot('pane')?.runtimeSessionId;
  return { router, processes, log, flushed, members, sid, first: sid(), renew: options => router.newConversation('pane', sid(), options),
    alive: () => processes.map(row => row.alive) };
}

for (const kind of ['local', 'ssh']) {
  test(`${kind}: the first request changes nothing and says how many work; asked again with the flag they are stopped before the new conversation starts`, async t => {
    const f = await open(t, { kind });
    await assert.rejects(f.renew(), ASKED);
    await assert.rejects(f.renew({ stopMembers: false }), ASKED);
    assert.deepEqual([f.log, f.sid(), f.alive()], [['count', 'count'], f.first, [true]]);
    f.log.length = 0;
    const { runtimeSessionId } = await f.renew({ stopMembers: true });
    assert.deepEqual([f.log, f.alive()], [['count', 'stop pane', 'start', 'close'], [false, true]]);
    assert.deepEqual([runtimeSessionId === f.sid(), runtimeSessionId === f.first], [true, false]);
  });
}

test('members that ended meanwhile are not stopped, and with nobody at work /new asks nothing', async t => {
  const f = await open(t);
  await assert.rejects(f.renew(), ASKED);
  f.members.count = 0; f.log.length = 0;
  await f.renew({ stopMembers: true });
  await f.renew();
  assert.deepEqual([f.log, f.alive()], [['count', 'start', 'close', 'count', 'start', 'close'], [false, false, true]]);
});

test('a stop that fails starts no conversation, tells its reason and leaves the old one in use, with the notices held meanwhile', async t => {
  const f = await open(t), failed = new Error('not stopped');
  f.members.stop = async () => { f.flushed.length = 0; throw failed; };
  await assert.rejects(f.renew({ stopMembers: true }), failed);
  assert.deepEqual([f.sid(), f.alive()], [f.first, [true]]);
  assert.equal((await f.router.send('pane', f.sid(), { clientMessageId: 'm', text: 'go on', images: [] }, 'owner')).status, 'consumed');
  assert.deepEqual(f.flushed, ['pane']);
});

test('the lead’s own running turn is refused as before, whatever the flag, and no member is counted or stopped', async t => {
  const f = await open(t);
  f.processes[0].say('running');
  for (const options of [undefined, { stopMembers: true }]) await assert.rejects(f.renew(options), WAIT);
  assert.deepEqual([f.log, f.alive()], [[], [true]]);
});

test('while members stop, a second /new is refused and their ends do not wake the old lead', async t => {
  const f = await open(t), stopping = Promise.withResolvers(), stopped = Promise.withResolvers();
  f.members.stop = () => { stopping.resolve(); return stopped.promise; };
  const renewed = f.renew({ stopMembers: true });
  await stopping.promise;
  await assert.rejects(f.renew({ stopMembers: true }), WAIT);
  assert.equal(f.router.awaitingLeadInput('pane', f.sid()), true);
  assert.deepEqual(await f.router.send('pane', f.sid(), { clientMessageId: 'end', text: 'a member ended' }, 'system'), { status: 'rejected', reason: 'starting' });
  stopped.resolve();
  await renewed;
  assert.deepEqual([f.processes[0].sent, f.alive()], [[], [false, true]]);
});

test('a turn that began while members stopped, or a pane closed meanwhile, gets no new conversation', async t => {
  const f = await open(t), g = await open(t);
  f.members.stop = async () => f.processes[0].say('running');
  await assert.rejects(f.renew({ stopMembers: true }), WAIT);
  assert.deepEqual([f.sid(), f.alive()], [f.first, [true]]);
  await assert.rejects(g.renew(), ASKED);
  g.members.stop = () => g.router.forget('pane');
  await assert.rejects(g.renew({ stopMembers: true }));
  assert.deepEqual([g.sid(), g.alive()], [undefined, [false]]);
});

test('a change of the model or the depth never asks about members', async t => {
  const f = await open(t);
  await f.router.applyRouting('pane', { model: 'B', effort: 'high', fast: false });
  assert.deepEqual([f.log, f.sid(), f.alive()], [[], f.first, [true]]);
});

const fill = (text, values = {}) => text.replace(/\{(\w+)\}/g, (_, key) => values[key]);

// The host's own count and stop over the real close-roles.cjs.
function hostWith(t, { kind = 'local', remote, call, closing }) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'agx-new-ask-')));
  t.after(() => fs.promises.rm(root, { recursive: true, force: true, maxRetries: 5 }));
  t.mock.method(console, 'warn', () => {});
  const project = { id: 'pane', kind, path: root }, shown = { dispatch: true, done: false, cwd: root, title: 'Work', sourceAgent: 'codex', ...call };
  const session = { terminalId: 'pane', calls: { local: !remote, calls: new Map([[call.key, shown]]) }, remoteConnection: remote };
  const deps = { AgentCalls, t: fill, report: assert.fail, store: { findTerminal: () => ({ project }) },
    sessions: new Map([['pane', session]]), nativeSpecs: new Map(),
    loadTeamLocator: () => require('../electron/features/team/team-locate.cjs'), loadDispatch: () => require('../integration/dispatch.cjs'),
    controlMemory: { recordControl() {}, recordControlFact: async () => true } };
  deps.closeRoles = createCloseRoles(deps, closing);
  return { root, shown, deps, options: createNativeHost(deps).nativeRouterOptions(null) };
}
// A member at work in `root`: its receipt, and the process of its helper.
async function member(t, root, id) {
  const token = randomUUID(), child = spawn(process.execPath, ['-e', HELPER, token], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'], windowsHide: true });
  t.after(() => child.kill('SIGKILL'));
  const [port] = await once(child, 'message');
  require('../integration/dispatch.cjs').detachedRuns(root, true, null)
    .create({ id, argv: [], source: 'dispatch', cwd: root, createdAt: Date.now(), helperPid: child.pid, lease: { port, token } });
  return child;
}
// A pane whose session was replaced, as when its lead restarts: only the list of the session before holds its member.
async function hostKeeping(t, closing) {
  const id = randomUUID(), { root, deps, options } = hostWith(t, { call: { key: 'other', done: true }, closing }), child = await member(t, root, id);
  // The lead's files lie outside its project.
  const data = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'agx-new-ask-data-'))), runtime = fs.mkdtempSync(path.join(data, 'runtime-'));
  t.after(() => fs.promises.rm(data, { recursive: true, force: true, maxRetries: 5 }));
  const session = () => {
    const s = { terminalId: 'pane', sessionKey: randomUUID(), nativeStructured: true, bootstrapFile: path.join(runtime, `${randomUUID()}.json`), calls: { local: true, calls: new Map() } };
    fs.writeFileSync(s.bootstrapFile, JSON.stringify({ projectId: 'pane', projectPath: root, sessionKey: s.sessionKey }), { mode: 0o600 });
    bindRoleConversation(s.bootstrapFile, 'codex', `thread-${s.sessionKey}`);
    deps.sessions.set('pane', s);
    return s;
  };
  await leadRunRegistry(session().bootstrapFile, data, new Map(), Date.now).save([{ id, cwd: root, title: 'Work', agent: 'codex', calledAt: Date.now() }]);
  deps.closeRoles.keep('pane');
  session();
  return { child, options };
}

test('the host stops a member as closing the pane does: its process is gone when the stop returns, and the pane stays', { timeout: 60000 }, async t => {
  const id = randomUUID(), { root, options } = hostWith(t, { call: { key: id } }), child = await member(t, root, id), exited = once(child, 'exit');
  assert.equal(await options.membersWorking('pane'), 1);
  await options.stopMembers('pane');
  await exited;
  assert.equal(await options.membersWorking('pane'), 0);
});

test('a member only the pane’s earlier session knows is gone too when the stop returns', { timeout: 60000 }, async t => {
  const { child, options } = await hostKeeping(t);
  assert.equal(await options.membersWorking('pane'), 1);
  await options.stopMembers('pane');
  assert.deepEqual([AgentCalls.alive(child.pid), await options.membersWorking('pane')], [false, 0]);
});

test('a member of the earlier session that does not stop in 30 s fails the stop, and the next /new counts and stops it again', { timeout: 60000 }, async t => {
  const now = Date.now;
  let passed = 0;
  t.mock.method(Date, 'now', () => now() + passed);
  const { child, options } = await hostKeeping(t, { endTree: async pid => {
    if (passed) return process.kill(pid, 'SIGKILL');
    passed = 30_000;
    throw new Error('access denied');
  } });
  await assert.rejects(options.stopMembers('pane'), { message: '还有 1 位成员没有停下来，所以没有开始新对话。请稍后再试一次。' });
  assert.deepEqual([AgentCalls.alive(child.pid), await options.membersWorking('pane')], [true, 1]);
  await options.stopMembers('pane');
  assert.deepEqual([AgentCalls.alive(child.pid), await options.membersWorking('pane')], [false, 0]);
});

test('an SSH pane asks its server to stop them over the connection it keeps; one that goes on is told with its count', async t => {
  const asked = [], id = randomUUID();
  const remote = { closed: false, async request(name, { runId }) { asked.push([name, runId]); return { status: 'queued' }; } };
  const { shown, options } = hostWith(t, { kind: 'ssh', remote, call: { key: id } });
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 0 });
  const timeout = globalThis.setTimeout;
  let looked = Promise.withResolvers();
  t.mock.method(globalThis, 'setTimeout', (run, ms, ...rest) => { if (ms === 200) looked.resolve(); return timeout(run, ms, ...rest); });
  const failing = options.stopMembers('pane');
  await looked.promise;
  t.mock.timers.tick(30_000);
  await assert.rejects(failing, { message: '还有 1 位成员没有停下来，所以没有开始新对话。请稍后再试一次。' });
  looked = Promise.withResolvers();
  const stopping = options.stopMembers('pane');
  await looked.promise;
  shown.done = true;
  t.mock.timers.tick(200);
  await stopping;
  assert.deepEqual([asked, remote.closed], [[['dispatch-stop', id], ['dispatch-stop', id]], false]);
});

test('main takes the flag only as a boolean and answers the typed refusal; every other failure stays an error', async () => {
  const handlers = new Map(), calls = [];
  let error = Object.assign(new Error('members_working'), ASKED);
  registerIpc({ handle: (name, fn) => handlers.set(name, fn), settings: {}, claude: {},
    router: { async newConversation(...args) { calls.push(args); if (error) throw error; return { runtimeSessionId: 'next' }; } } });
  const ask = handlers.get('native:new-conversation');
  for (const options of [null, true, { stopMembers: 'yes' }, { left: true }, { reroute: {} }]) await assert.rejects(ask('t', 'r', options));
  assert.deepEqual(calls, []);
  assert.deepEqual(await ask('t', 'r'), { ok: false, ...ASKED, error: 'members_working' });
  error = new Error('busy');
  await assert.rejects(ask('t', 'r', { stopMembers: true }), error);
  error = null;
  assert.deepEqual(await ask('t', 'r', { stopMembers: true }), { runtimeSessionId: 'next' });
  assert.deepEqual(calls.map(args => args[2].stopMembers), [false, true, true]);
});

// Node's own EventTarget drops the capture flag given as a boolean when it removes a listener.
class PageWindow extends EventTarget { removeEventListener(type, run, capture) { super.removeEventListener(type, run, { capture }); } }
function withWindow(t, value, document = { body: {}, activeElement: null }) {
  for (const [name, stub] of Object.entries({ window: Object.assign(new PageWindow(), value), document })) {
    const before = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value: stub });
    t.after(() => { if (before) Object.defineProperty(globalThis, name, before); else delete globalThis[name]; });
  }
}

test('the window asks with the count, keeps the box as it is on cancel, and sends the flag only on 停止并新建; a failed stop is told', async t => {
  const calls = [], answers = [], box = { cleared: 0, restored: [], errors: [], refreshed: [] };
  let answered = null;
  const newConversation = async (...args) => { calls.push(args); return answers.shift(); };
  withWindow(t, { agentrix: { nativeSession: { newConversation } } });
  const words = { './i18n': { t: fill } }, composer = rendererLoader(words)('src/features/native-session/native-composer.ts');
  const harness = hookHarness('src/features/native-session/useComposerActions.ts', { ...words, './native-composer.ts': composer, './native-words': { reasonWords: () => null, errorWords: error => error },
    './panel-read.ts': {}, './routing-command.ts': {},
    './native-store.ts': { nativeItem() {}, refreshNativeSession: id => { box.refreshed.push(id); answered.resolve(); } } });
  t.after(() => harness.dispose());
  const view = () => harness.render('useComposerActions', { projectId: 'p', terminalId: 't', sessionId: 's', agent: 'codex', clear: () => { box.cleared++; },
    restore: words => box.restored.push(words), onError: message => { box.errors.push(message); if (message) answered.resolve(); } }).result;
  const refusal = { ok: false, ...ASKED, error: 'members_working' };
  const ask = async () => { answers.push(refusal); await view().run({ kind: 'new' }, '/new'); return view(); };
  const stop = async answer => { answered = Promise.withResolvers(); answers.push(answer); view().answerMembers(true); await answered.promise; };

  const shown = await ask();
  assert.deepEqual([shown.membersAsk, shown.renewing, calls, box.errors], [3, false, [['t', 's']], [null]], 'the box is open again and no error is shown');
  shown.answerMembers(false);
  assert.deepEqual([view().membersAsk, calls.length, box.restored, box.cleared], [null, 1, [], 1], 'cancel sends nothing and touches nothing in the box');
  await ask();
  await stop({ ok: false, error: 'not stopped' });
  assert.deepEqual([calls.at(-1), box.errors.at(-1), box.restored, box.refreshed, view().membersAsk], [['t', 's', { stopMembers: true }], 'not stopped', [], [], null]);
  await ask();
  await stop({ ok: true, value: { runtimeSessionId: 'next' } });
  assert.deepEqual([calls.at(-1), box.refreshed], [['t', 's', { stopMembers: true }], ['t']]);
});

test('the question names the count, takes the focus on its card and is cancelled by Esc in its own view, not in another', async t => {
  const answers = [], focused = [], inside = {}, elsewhere = {};
  withWindow(t, {}, { body: {}, activeElement: inside });
  const harness = hookHarness('src/features/native-session/NewConversationAsk.tsx', { './i18n': { t: fill } });
  const { props } = harness.render('NewConversationAsk', { count: 3, onAnswer: stop => answers.push(stop) }).result;
  props.ref.current = { focus: () => focused.push('card'), closest: () => ({ contains: node => node === inside }) };
  await null;
  assert.deepEqual([props['aria-label'], props.tabIndex, focused], ['还有 3 位成员在工作，开始新对话会停止他们。', -1, ['card']]);
  const [stop, cancel] = props.children[1].props.children;
  assert.deepEqual([stop, cancel].map(button => [button.type, button.props.children]), [['button', '停止并新建'], ['button', '取消']]);
  const press = target => {
    const event = Object.assign(new Event('keydown', { cancelable: true }), { key: 'Escape' });
    Object.defineProperty(event, 'target', { value: target });
    window.dispatchEvent(event);
    return event.defaultPrevented;
  };
  assert.deepEqual([press(elsewhere), press(inside), answers], [false, true, [false]]);
  stop.props.onClick(); cancel.props.onClick();
  assert.deepEqual(answers, [false, true, false]);
  harness.dispose();
  assert.equal(press(inside), false, 'a view that went hears no key');
});
