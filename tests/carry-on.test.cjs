// After an update or a crash every conversation at work goes on by itself, once, and where none was the one whose work ended last. The sessions, the router, the turn activity and
// the workspace are the app's own; only the CLIs behind them are stand-ins, and carry-on's clock is the test's.
const nodeTest = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { createCarryOn } = require('../electron/app/carry-on.cjs');
const { isNoticeText } = require('../electron/features/agents/lead-runs.cjs');
const { ownerDecisionsOf } = require('../electron/app/owner-decisions.cjs');
const { projectTerminalIds } = require('../electron/app/public-state.cjs');
const { WorkspaceStore } = require('../electron/state.cjs');
const { createNativeHost } = require('../electron/features/native-session/host.cjs');
const { createHeldMessages } = require('../electron/app/typed-drafts.cjs');
const { createRouter } = require('../electron/features/native-session/router.cjs');
const { createEventStream } = require('../electron/features/native-session/events.cjs');
const { createShellEvents } = require('../electron/features/terminal-events/shell-events.cjs');
const { createTurnActivity } = require('../electron/features/terminal-events/turn-activity.cjs');
const { createRoleNotices } = require('../electron/features/terminal-events/role-notices.cjs');
const { createSwitchHost } = require('../electron/features/terminal/switch-host.cjs');
const { CompletionWork } = require('../electron/completion-work.cjs');
const { PromptQueue } = require('../electron/prompt-queue.cjs');
const { adapterOf } = require('../electron/features/cli-adapters/registry.cjs');

// The harness below serves held-work.test.cjs too, which runs none of the tests here.
const test = require.main === module ? nodeTest.test : () => {};
const held = record => record && [record.terminalId, record.held, record.telling].filter(Boolean);
const SECOND = 1000, MINUTE = 60 * SECOND, AGENTS = ['claude', 'codex', 'agy'];
function folder(t) {
  const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-carry-on-')));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return directory;
}

// A CLI that keeps its conversation's id, and whose turn runs until the test ends it. app.answer: how it takes a message.
function provider(app) {
  return { facts: () => [], apiState: () => ({ status: 'ready', reason: null }), route: () => ({ billing: 'api', refusal: null }), usage: { summary: () => ({}) },
    create(spec, emit) {
      const stream = createEventStream(spec, emit, app.clock), thread = spec.providerSessionId ?? randomUUID();
      let state = 'starting', turn = null;
      const become = next => { state = next; stream.publish('session.state', { state, reason: null }); };
      const open = async () => {
        stream.provider(spec.providerSessionId);
        become('starting');
        await app.opening;
        stream.provider(thread);
        // The history of a turn that the end of the app cut off.
        if (spec.providerSessionId) { stream.turn('old'); stream.publish('turn.completed', { status: 'interrupted' }, { replay: true }); stream.turn(null); }
        become('idle');
        const route = { model: 'm1', effort: 'high', fast: false };
        stream.publish('routing.updated', { declared: route, effective: route, observed: null, reason: null });
        return { providerSessionId: thread };
      };
      const cli = { spec, start: open, resume: open, status: () => ({ state, reason: null, requests: [] }), snapshot: () => ({ ...stream.snapshot(), state, requests: [] }),
        async send({ clientMessageId, text, internal = false }) {
          app.onSend?.();
          const refusal = app.answer?.();
          if (refusal) return { clientMessageId, ...refusal };
          app.sent.push({ id: spec.terminalId, thread, text, internal });
          // app.refuses: its turn is announced before its program has the message, which then refuses it (refuse).
          const early = app.refuses?.();
          if (early) stream.publish('input.receipt', { clientMessageId, status: 'queued' });
          stream.turn(turn = randomUUID());
          stream.publish('turn.started', { origin: internal ? 'automatic' : 'user', clientMessageId });
          become('running');
          if (early) {
            cli.refuse = () => { stream.publish('input.receipt', { clientMessageId, status: 'rejected', reason: 'over the limit' }); cli.finish('failed'); };
            return { clientMessageId, status: 'queued' };
          }
          stream.publish('input.receipt', { clientMessageId, status: 'consumed' });
          return { clientMessageId, status: 'consumed' };
        },
        finish(status = 'completed') { stream.publish('turn.completed', { status }); stream.turn(turn = null); become('idle'); },
        // The saved conversation names what its CLI took, for the one that can tell. app.saved: whether it has this id.
        historyCursor: () => 'newest', loadOlderHistory: async () => { const named = stream.snapshot().events.map(event => event.payload.clientMessageId).filter(Boolean);
          return { nextCursor: null, events: [...named, ...app.saved ? [app.record(), ...app.record().also ?? []].map(({ telling }) => telling).filter(id => id && app.saved(id)) : []]
            .map(clientMessageId => ({ type: 'item.upsert', payload: { kind: 'user-message', content: { clientMessageId } } })) }; },
        ask: () => become('waiting'),
        canContinueInterrupted: async () => !turn,
        // As a real one: a card while it runs, and a receipt once it is done. app.running: what it waits for.
        async shell(clientMessageId, command) {
          const card = status => stream.publish('item.upsert', { kind: 'command', status, content: { command } }, { itemId: `shell:${clientMessageId}` });
          app.sent.push({ id: spec.terminalId, thread, text: `!${command}` });
          card('running');
          if (await app.running === 'interrupted') { card('interrupted'); return {}; }
          card('completed');
          stream.publish('input.receipt', { clientMessageId, status: 'consumed' });
          return {};
        },
        async interrupt() { if (turn) cli.finish('interrupted'); },
        async close() { if (state !== 'stopped') become('stopped'); } };
      app.clis.set(spec.terminalId, cli);
      return cli;
    } };
}

function hostOf(app, directory, { agent, conductor }) {
  const { store } = app, sessions = new Map(), nativeSpecs = new Map();
  const host = { directory, store, sessions, nativeSpecs, startupErrors: new Map(), adapterOf, randomUUID, quitting: false, now: app.clock, path, fs,
    t: (text, values = {}) => text.replace(/\{(\w+)\}/g, (_all, key) => values[key]), report: error => app.reports.push(error),
    findProject: id => store.findTerminal(id).project, broadcast() {}, scheduleState() {}, send() {}, rememberClaudeSource() {}, bindDispatchInbox() {},
    summarizeTask: () => '', scrubProjectSkills: async () => {}, notifyCompletion: project => app.alerts.push(project.id),
    CompletionWork, PromptQueue, ActionLog: class { settle() {} }, ConversationLog: class { settle() {} }, dashboard: { run() {} },
    createNativeUsage: () => ({ apply() {}, snapshot: () => null }), writeSeatMap: () => '', startupNote: () => '', handoffFile: () => '',
    routing: { seatsInfo: () => ({ conductor }), leadOptions: () => ({ model: 'm1', effort: 'high', fast: false }), launch: () => ({ conductor, agentSeats: {}, roles: [] }), endSession() {} },
    disposeTerminal(id) { sessions.delete(id); nativeSpecs.delete(id); },
    nativeSpec(id, selected, resume, validateOnly) {
      if (validateOnly) return;
      const { project, record } = store.findTerminal(id);
      const spec = { agent: selected ?? agent, owner: 'gui', kind: project.kind, projectId: project.id, terminalId: id, cwd: project.path, model: 'm1', effort: 'high', fast: false,
        sessionId: randomUUID(), sessionKey: randomUUID(), bootstrapFile: null, providerSessionId: resume ? record.restore?.threadId ?? null : null };
      nativeSpecs.set(id, spec);
      return spec;
    } };
  return Object.assign(host, createTurnActivity(host), createSwitchHost(host), createShellEvents(host), createRoleNotices(host), createNativeHost(host));
}

// One start of the app on a folder. Leaving it without quit() is a crash.
async function startApp(t, directory, { version = '1.0.0', agent = 'claude', conductor = true, kind = 'local', opening, restore = true, argv = [], keeps = false, ended: died = false, closedAt, more = 0, cli: made = provider } = {}) {
  let time = Date.now(), wall = 0, timers = [];
  const app = { clock: () => ++time, opening, sent: [], clis: new Map(), alerts: [], reports: [], store: new WorkspaceStore(path.join(directory, 'workspace.json')) };
  const { store } = app, file = path.join(directory, 'carry-on.json');
  if (!store.projects.length) {
    if (kind === 'ssh') store.addSSH({ host: 'server', path: '/srv/work' });
    else store.add(fs.mkdtempSync(path.join(directory, 'project-')), 'Work');
    store.addTerminal(store.projects[0].id);
    for (let i = 0; i < more; i++) store.add(fs.mkdtempSync(path.join(directory, 'project-')), `More ${i}`);
    store.updateSettings({ autoUpdate: true });
  }
  const setTimer = (run, ms) => { const timer = { run, at: wall + ms }; timers.push(timer); return timer; };
  const heldMessages = createHeldMessages({ file: path.join(directory, 'held-messages.json'), has: id => !!store.findTerminal(id), threadOf: id => store.findTerminal(id)?.record.restore?.threadId ?? null,
    report: error => app.reports.push(error), setTimer });
  const host = hostOf(app, directory, { agent, conductor }), cli = made(app);
  const carryOn = createCarryOn({ host, heldMessages, file, version, argv, keeps, ended: died, closedAt, now: () => wall,
    report: error => app.reports.push(error), setTimer,
    clearTimer: timer => { timers = timers.filter(item => item !== timer); } });
  Object.assign(host, { carryOn, goesOn: carryOn.goesOn, openConversation: id => app.opened = app.open(id), startTerminal: id => { app.opened = app.open(id); } });
  host.rememberNativeInput = carryOn.hearOwner(host.rememberNativeInput);
  const options = host.nativeRouterOptions(directory, cli, cli, { agy: cli });
  host.nativeSessions = carryOn.hearStops(createRouter({ ...options, heldMessages, claude: cli, settings: { get: () => ({}) }, reconnectOptions: { delays: [0] }, now: app.clock }));
  const [first, second] = [store.projects[0].id, store.projects[0].terminals[0].id];
  let ended = false;
  const end = async () => { if (!ended) { ended = host.quitting = true; await host.nativeSessions.close(); } };
  t.after(end);
  Object.assign(app, { host, carryOn, heldMessages, first, second, quit: end, leave() { carryOn.closing(); return end(); }, waiting: () => timers.length,
    record: () => fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : null,
    open: id => host.nativeSessions.start(id, { agent, resume: !!store.findTerminal(id).record.restore?.threadId }),
    say: (id, text = 'work') => host.nativeSessions.send(id, host.sessions.get(id).nativeRuntimeSessionId, { clientMessageId: randomUUID(), text }, 'owner'),
    stop: (id, options) => host.nativeSessions.interrupt(id, host.sessions.get(id).nativeRuntimeSessionId, options),
    async work(id, status) { await app.say(id); app.clis.get(id).finish(status); },
    async pass(ms = SECOND) {
      for (const until = wall + ms; ;) {
        const next = timers.filter(({ at }) => at <= until).sort((a, b) => a.at - b.at)[0];
        if (!next) { wall = until; return; }
        timers = timers.filter(item => item !== next); wall = next.at;
        await next.run();
      }
    } });
  if (restore) { const opened = Promise.all([first, second, ...store.projects.slice(1).flatMap(projectTerminalIds)].map(app.open)); if (opening) opened.catch(() => {}); else await opened; }
  carryOn.start();
  heldMessages.start(() => host.nativeSessions);
  return app;
}
// The app worked in both conversations, in the second one last, and closes for an update.
async function updated(t, options, last = app => app.work(app.second)) {
  const directory = folder(t), app = await startApp(t, directory, options);
  await app.work(app.first);
  await last(app);
  app.carryOn.installing(true);
  const record = app.record();
  await app.quit();
  return { directory, record, app, next: more => startApp(t, directory, { ...options, version: '1.1.0', ...more }) };
}

for (const agent of AGENTS) for (const conductor of [true, false]) {
  test(`${agent}, conductor mode ${conductor ? 'on' : 'off'}: the conversation that worked last is told once and works as usual`, async t => {
    const before = await updated(t, { agent, conductor }), { second, first } = before.app;
    assert.deepEqual([before.record.projectId, before.record.terminalId, before.record.version], [first, second, '1.0.0']);
    const app = await before.next();
    let onDisk;
    app.onSend = () => { onDisk ??= app.record(); };
    await app.pass();
    assert.match(onDisk.telling, /^[\w-]{36}$/, 'that it is being told is on the disk before the session has the notice');
    assert.equal(app.record(), null, 'and nothing of it once it was read');
    assert.equal(app.sent.length, 1);
    assert.deepEqual([app.sent[0].id, app.sent[0].thread, app.sent[0].internal], [second, before.record.threadId, true], 'its own words, in the kept conversation');
    assert.match(app.sent[0].text, /^\[Agentrix\] Kapelo was updated from 1\.0\.0 to 1\.1\.0 and reopened\. Go on with .+ Jobs kept with schedule are still there\. Timers of your own program may be back: list both, and add only what is missing\. .+ in one line\.$/);
    assert.ok(app.sent[0].text.includes("The owner's latest words come before this notice: if they say to stop or not to go on, do not go on."));
    assert.ok(isNoticeText(app.sent[0].text), 'known again as the app\'s own in a history');
    assert.equal(app.host.sessions.get(second).codexActivity, 'working');
    app.clis.get(second).finish();
    assert.deepEqual(app.alerts, [first], 'the owner hears that the work is done');
    await app.pass(10 * MINUTE);
    await app.quit();
    const again = await before.next();
    await again.pass(10 * MINUTE);
    assert.deepEqual([app.sent.length, again.sent.length, again.waiting()], [1, 0, 0]);
    assert.deepEqual([...before.app.reports, ...app.reports, ...again.reports], []);
  });
}

test('an SSH conversation is told once its server answers, and waits for the owner when that takes over 5 minutes', async t => {
  for (const [late, sent] of [[4 * MINUTE, 1], [6 * MINUTE, 0]]) {
    const before = await updated(t, { agent: 'codex', kind: 'ssh' }), app = await before.next({ restore: false });
    await app.pass(late);
    await app.open(app.second);
    await app.pass(10 * MINUTE);
    assert.deepEqual([app.sent.length, held(app.record())], [sent, sent ? null : [app.second, 'late']]);
  }
});

test('work the update cut off, or that failed, goes on; a conversation at work ends after all others', async t => {
  for (const last of [app => app.say(app.second), app => app.work(app.second, 'failed'), async app => { await app.say(app.second); await app.work(app.first); }]) {
    const before = await updated(t, {}, last), app = await before.next();
    await app.pass();
    assert.deepEqual(app.sent.map(({ id }) => id), [app.second]);
  }
});

test('nothing is written, and an older record goes, when the last conversation is not to go on', async t => {
  const cases = {
    'the setting is off': app => app.store.updateSettings({ autoUpdate: false }),
    'the owner stopped it': async app => { await app.say(app.second); await app.host.nativeSessions.interrupt(app.second, app.host.sessions.get(app.second).nativeRuntimeSessionId); },
    'a question waits': app => ownerDecisionsOf(app.host.sessions).observe(app.store.projects[0], app.second, { key: 'q', excerpt: 'Which one?' }),
    'its session was closed': app => app.host.nativeSessions.stop(app.second, app.host.sessions.get(app.second).nativeRuntimeSessionId),
  };
  for (const [why, change] of Object.entries(cases)) {
    const { record } = await updated(t, {}, async app => {
      await app.work(app.second);
      app.carryOn.installing(true);
      assert.equal(app.record().terminalId, app.second);
      await change(app);
    });
    assert.equal(record, null, why);
  }
});

test('a question an earlier run of the app left open does not keep the conversation from going on after the update', async t => {
  const leftOpen = app => {
    const file = path.join(folder(t), 'owner-questions.json');
    fs.writeFileSync(file, JSON.stringify([[app.second, [{ id: 'old', at: 1, excerpt: 'Which one?' }]]]));
    const decisions = ownerDecisionsOf(app.host.sessions);
    decisions.keepIn({ file, has: () => true, closing: () => true, report: assert.fail });
    assert.equal(decisions.get(app.second).excerpt, 'Which one?');
  };
  const before = await updated(t, {}, async app => { await app.work(app.second); leftOpen(app); });
  assert.ok(before.record);
  const app = await before.next();
  leftOpen(app);
  await app.pass();
  assert.deepEqual(app.sent.map(({ id }) => id), [app.second]);
});

test('plain terminals never count, and an install called off leaves nothing', async t => {
  const app = await startApp(t, folder(t));
  await app.work(app.first);
  app.host.sessions.set(app.first, { ...app.host.sessions.get(app.first), nativeStructured: false });
  app.carryOn.installing(true);
  assert.equal(app.record(), null);
  const other = await startApp(t, folder(t));
  await other.work(other.first);
  other.carryOn.installing(true);
  assert.equal(other.record().terminalId, other.first);
  other.carryOn.installing(false);
  assert.equal(other.record(), null);
});

test('the next start tells nobody, for good, when something has changed', async t => {
  const nothing = () => {}, cases = {
    'an older version was put back': [{ version: '0.9.0' }, nothing],
    'the project was removed': [{ restore: false }, app => app.store.remove(app.first)],
    'the pane holds another conversation': [{ restore: false }, app => { app.store.setRestore(app.second, { threadId: randomUUID() }); return app.open(app.second); }],
    'the owner wrote there': [{}, app => app.work(app.second)],
    'the owner stopped it': [{}, async app => {
      const { host, second } = app, { nativeRuntimeSessionId } = host.sessions.get(second);
      await host.nativeSessions.send(second, nativeRuntimeSessionId, { clientMessageId: randomUUID(), text: 'a role ended' }, 'system');
      await host.nativeSessions.interrupt(second, nativeRuntimeSessionId);
    }],
    'a permission waits': [{}, app => app.clis.get(app.second).ask()],
    'a question waits': [{}, app => ownerDecisionsOf(app.host.sessions).observe(app.store.projects[0], app.second, { key: 'q', excerpt: 'Which one?' })],
  };
  for (const [why, [options, change]] of Object.entries(cases)) {
    const before = await updated(t), app = await before.next(options);
    await change(app);
    const already = app.sent.length;
    await app.pass(6 * MINUTE);
    assert.deepEqual([app.sent.length - already, app.record(), app.waiting()], [0, null, 0], why);
  }
});

test('a conversation that opened as a plain terminal waits for the owner', async t => {
  const app = await (await updated(t)).next({ restore: false });
  app.host.sessions.set(app.second, { terminalId: app.second, status: 'shell' });
  await app.pass(6 * MINUTE);
  assert.deepEqual([app.sent.length, held(app.record()), app.waiting()], [0, [app.second, 'late'], 0]);
});

test('words of the owner take the record off the disk before they go out, so a crash then brings no notice', async t => {
  const before = await updated(t), app = await before.next();
  let onDisk;
  app.onSend = () => { onDisk = [app.record()]; };
  await app.say(app.second);
  assert.deepEqual(onDisk, [null]);
  const again = await before.next();
  await again.pass(10 * MINUTE);
  assert.equal(again.sent.length, 0);
  const elsewhere = await updated(t), other = await elsewhere.next();
  await other.say(other.first);
  await other.pass();
  assert.deepEqual(other.sent.map(({ id }) => id), [other.first, other.second], 'words in another conversation change nothing');
});

// Both conversations worked, and the owner writes in one of them while the installer starts.
const KEPT = 'only answer this', textsOf = app => app.sent.map(({ text }) => text.slice(0, 16));
async function wroteAsItClosed(t, { command = false, pane = 'second' } = {}) {
  const directory = folder(t), before = await startApp(t, directory), id = before[pane], { nativeSessions, sessions } = before.host;
  await before.work(before.first); await before.work(before.second);
  nativeSessions.pauseTurns();
  before.carryOn.installing(true);
  void (command ? nativeSessions.shell(id, sessions.get(id).nativeRuntimeSessionId, randomUUID(), 'ls') : before.say(id, KEPT)).catch(() => {});
  const record = before.record();
  assert.equal(record.terminalId, before.second);
  await before.quit();
  return { directory, record, next: more => startApp(t, directory, { version: '1.1.0', ...more }) };
}

test('what the owner sent there while the installer started goes first and alone, and once its turn has ended the notice follows, once', async t => {
  for (const late of [false, true]) {
    const before = await wroteAsItClosed(t), app = await before.next({ restore: !late });
    if (late) { await app.pass(3 * SECOND); await app.open(app.first); await app.open(app.second); }
    await app.pass(10 * MINUTE);
    assert.deepEqual([textsOf(app), app.record()], [[KEPT], before.record], 'nothing beside its turn, however long');
    app.answer = () => { app.answer = null; return { status: 'rejected', reason: 'busy' }; };
    app.clis.get(app.second).finish();
    await app.pass(2 * SECOND);
    assert.deepEqual([textsOf(app), app.record()], [[KEPT, '[Agentrix] Kapel'], null]);
    app.clis.get(app.second).finish();
    await app.pass(10 * MINUTE);
    assert.deepEqual([app.sent.length, app.waiting(), app.reports], [2, 0, []]);
  }
});

test('a kept command goes first too, and the notice follows once it is done', async t => {
  const gate = Promise.withResolvers(), before = await wroteAsItClosed(t, { command: true }), app = await before.next({ restore: false });
  app.running = gate.promise;
  await app.open(app.second);
  await app.pass(MINUTE);
  assert.deepEqual([textsOf(app), app.record()], [['!ls'], before.record]);
  gate.resolve();
  await app.pass(5 * SECOND);
  assert.deepEqual([textsOf(app), app.record()], [['!ls', '[Agentrix] Kapel'], null]);
});

test('words the owner sent elsewhere as the app closed change nothing', async t => {
  const app = await (await wroteAsItClosed(t, { pane: 'first' })).next();
  await app.pass(2 * SECOND);
  assert.deepEqual(app.sent.map(({ id }) => id).sort(), [app.first, app.second].sort());
});

test('after the kept words the notice is dropped for good when the owner stops or writes, a question waits, or they did not end well', async t => {
  const system = app => app.host.nativeSessions.send(app.second, app.host.sessions.get(app.second).nativeRuntimeSessionId, { clientMessageId: randomUUID(), text: 'a role ended' }, 'system');
  const stop = app => app.host.nativeSessions.interrupt(app.second, app.host.sessions.get(app.second).nativeRuntimeSessionId), finish = app => app.clis.get(app.second).finish();
  const cases = {
    'the owner stopped it': stop,
    'the owner stopped it, and a turn of the app came at once': async app => { await stop(app); await system(app); finish(app); },
    'its turn failed': app => app.clis.get(app.second).finish('failed'),
    'the owner wrote again': async app => { finish(app); await app.work(app.second); },
    'the owner ran a command': async app => { finish(app); await app.host.nativeSessions.shell(app.second, app.host.sessions.get(app.second).nativeRuntimeSessionId, randomUUID(), 'ls'); },
    'a question waits': app => { ownerDecisionsOf(app.host.sessions).observe(app.store.projects[0], app.second, { key: 'q', excerpt: 'Which one?' }); finish(app); },
  };
  for (const [why, change] of Object.entries(cases)) {
    const before = await wroteAsItClosed(t), app = await before.next();
    await app.pass();
    assert.deepEqual([textsOf(app), app.record()], [[KEPT], before.record], why);
    await change(app);
    await app.pass(10 * MINUTE);
    assert.deepEqual([textsOf(app).filter(text => text.startsWith('[Agentrix]')), app.record(), app.waiting(), app.reports], [[], null, 0, []], why);
  }
});

test('kept words that came back, or a kept command that was cut off, bring no notice', async t => {
  for (const command of [false, true]) {
    const app = await (await wroteAsItClosed(t, { command })).next({ restore: false });
    app.running = 'interrupted';
    app.answer = () => ({ status: 'rejected', reason: 'busy' });
    await app.open(app.second);
    await app.pass(2 * SECOND);
    app.answer = null;
    await app.pass(10 * MINUTE);
    assert.deepEqual([textsOf(app), app.record(), app.waiting()], [command ? ['!ls'] : [], null, 0]);
  }
});

test('an app that ends between the kept words and the notice tells it at the next start of the same version, once', async t => {
  for (const crash of [true, false]) {
    const before = await wroteAsItClosed(t), app = await before.next();
    await app.pass();
    if (!crash) await app.quit();
    const again = await before.next();
    await again.pass(2 * SECOND);
    assert.deepEqual([textsOf(app), textsOf(again), again.record()], [[KEPT], ['[Agentrix] Kapel'], null], 'the words are not sent again');
    const last = await before.next();
    await last.pass(10 * MINUTE);
    assert.deepEqual([last.sent.length, last.waiting()], [0, 0]);
  }
});

test('an app that ends before the conversation is open tells it at the next start; one that ends as it is told tells it once more only where it did not arrive', async t => {
  const gate = Promise.withResolvers(), before = await updated(t), crashed = await before.next({ opening: gate.promise });
  await crashed.pass(MINUTE);
  assert.deepEqual([crashed.sent.length, crashed.record()], [0, before.record]);
  gate.resolve();
  await crashed.quit();
  await crashed.pass();
  assert.deepEqual([crashed.sent.length, crashed.record()], [0, before.record], 'closing keeps it too');
  const app = await before.next();
  app.host.quitting = true;
  await app.pass();
  assert.deepEqual(app.record(), before.record, 'an app about to close tells nothing any more');
  app.host.quitting = false;
  app.carryOn.start();
  app.answer = () => { throw new Error('the app ended here'); };
  await app.pass();
  assert.match(app.record().telling, /./);
  const again = await before.next();
  await again.pass(10 * MINUTE);
  assert.deepEqual([app.sent.length, again.sent.length, again.record()], [0, 1, null]);
});

test('a notice that broke off as it was sent is looked for in the saved conversation, and where that proves nothing the owner decides', async t => {
  for (const [agent, has, sent, left] of [['claude', true, 0, null], ['claude', false, 1, null], ['codex', false, 0, 'late'], ['claude', null, 0, 'late']]) {
    const before = await updated(t, { agent }), app = await before.next();
    app.answer = () => { throw new Error('the app ended here'); };
    await app.pass();
    const { telling } = app.record(), again = await before.next({ restore: false });
    again.saved = id => { if (has === null) throw new Error('unreadable'); return has && id === telling; };
    await again.open(again.second);
    await again.pass(MINUTE);
    assert.deepEqual([again.sent.length, held(again.record())], [sent, left && [again.second, left, telling]], `${agent}, ${has}`);
  }
});

test('it waits for a turn that runs, and a refused notice keeps its record until it goes', async t => {
  const before = await updated(t), app = await before.next(), { second, host } = app;
  await host.nativeSessions.send(second, host.sessions.get(second).nativeRuntimeSessionId, { clientMessageId: randomUUID(), text: 'a role ended' }, 'system');
  await app.pass(10 * MINUTE);
  assert.equal(app.sent.length, 1);
  app.clis.get(second).finish();
  await app.pass();
  assert.equal(app.sent.length, 2);
  const refusing = await (await updated(t)).next();
  let refused = 0;
  refusing.answer = () => refused++ < 2 && { status: 'rejected', reason: 'busy' };
  await refusing.pass();
  assert.deepEqual([refused, held(refusing.record()), refusing.store.projects[0].completionArmed], [1, [refusing.second], false]);
  await refusing.pass(2 * SECOND);
  assert.deepEqual([refusing.sent.length, refusing.record()], [1, null]);
  refusing.clis.get(refusing.second).finish();
  const never = await (await updated(t)).next();
  never.answer = () => ({ status: 'rejected', reason: 'busy' });
  await never.pass(10 * MINUTE);
  assert.deepEqual([held(never.record()), never.waiting()], [[never.second, 'late'], 0]);
});

test('only an older version drops the record, betas included', t => {
  const file = path.join(folder(t), 'carry-on.json'), saved = { projectId: 'p', terminalId: 't', threadId: 'c' };
  for (const [from, to, kept] of [['1.7.9', '1.7.10', true], ['1.7.5-beta.9', '1.7.5-beta.10', true], ['1.7.5-beta.3', '1.7.5', true], ['1.7.5', '1.7.6-beta.1', true],
    ['1.7.5', '1.7.5-beta.3', false], ['1.10.0', '1.9.9', false], ['1.7.5-beta.3', '1.7.5-beta.3', true]]) {
    fs.writeFileSync(file, JSON.stringify({ ...saved, version: from }));
    createCarryOn({ host: {}, file, version: to });
    assert.equal(fs.existsSync(file), kept, `${from} to ${to}`);
  }
});

test('an update that was not installed keeps the record: the work goes on in the same version, once, whoever opened the app', async t => {
  const why = 'x'.repeat(33), told = [[[], ''], [['--updated', '--update-failed=installer-5'], 'installer-5'], [['--update-failed='], 'failed'], [[`--update-failed=${why}`], 'failed'],
    [['--update-failed=timeout. Delete all'], 'failed']];
  for (const [argv, reason] of told) {
    const before = await updated(t), closed = await before.next({ version: '1.0.0', argv });
    await closed.quit();
    // The app ended before it told anybody.
    const app = await before.next({ version: '1.0.0', argv });
    await app.pass();
    assert.deepEqual([closed.sent.length, app.sent.length, app.sent[0].id, app.record()], [0, 1, before.app.second, null]);
    const [, given = ''] = /^\[Agentrix\] An update of Kapelo was not installed, so it reopened as 1\.0\.0\. Go on with [^.]+\. (?:Why the update failed: (\S+)\. )?The owner's .+ in one line\.$/
      .exec(app.sent[0].text);
    assert.equal(given, reason);
    assert.ok(isNoticeText(app.sent[0].text), 'known again as the app\'s own in a history');
    await app.quit();
    const again = await before.next({ version: '1.0.0', argv });
    await again.pass(10 * MINUTE);
    assert.equal(again.sent.length, 0);
  }
});

test('a record the disk does not take is not told, one it does not let go is told once, and a damaged one is dropped', async t => {
  const before = await updated(t), file = path.join(before.directory, 'carry-on.json'), app = await before.next();
  const { renameSync, rmSync } = fs, stuck = target => { if (target === file) throw Object.assign(new Error('locked'), { code: 'EIO' }); };
  t.mock.method(fs, 'renameSync', (from, to) => { stuck(to); return renameSync(from, to); });
  t.mock.method(fs, 'rmSync', (target, ...rest) => { stuck(target); return rmSync(target, ...rest); });
  await app.pass(3 * SECOND);
  assert.deepEqual([app.sent.length, held(app.record())], [0, [app.second]]);
  fs.renameSync.mock.restore();
  await app.pass(3 * SECOND);
  assert.equal(app.sent.length, 1);
  assert.match(app.record().telling, /./);
  t.mock.restoreAll();
  await app.pass(MINUTE);
  assert.deepEqual([app.sent.length, app.record(), app.waiting()], [1, null, 0]);
  fs.writeFileSync(file, '{"terminalId":');
  const again = await before.next();
  await again.pass(10 * MINUTE);
  assert.deepEqual([again.sent.length, again.record()], [0, null]);
});

// An app that keeps what a sudden end would leave, both conversations at work, the second one last; `change` is what happens then. Nothing of it is closed: it was killed.
async function killed(t, change = () => {}, options = {}) {
  const directory = folder(t), app = await startApp(t, directory, { keeps: true, ...options });
  await app.work(app.first); await app.say(app.second);
  await change(app);
  await app.pass();
  return { directory, app, next: more => startApp(t, directory, { ...options, keeps: true, ended: true, ...more }) };
}
const OWN_NOTICE = ' Members cut off at work are told each in a notice of its own, with the reason: ';
const roleOf = (seat, more) => { const id = randomUUID(); return { id: `dispatch:${id}`, key: id, dispatch: true, done: false, seat, startedAt: Date.now(), ...more }; };

test('an app that ended without a quit tells the conversation that worked last once, and leaves the end of each cut-off member to its own notice', async t => {
  const roles = [roleOf('backend/api'), roleOf('tester', { done: true }), roleOf('Bad\nseat'), roleOf('tester', { roomOwner: true })];
  const before = await killed(t, app => { app.host.sessions.get(app.second).calls = { local: true, calls: new Map(roles.map(call => [call.key, call])), openDispatch: () => ({ count: 2 }) }; });
  assert.equal(before.app.record(), null, 'nothing is told in the start it was kept in');
  const app = await before.next();
  assert.equal(app.record().terminalId, app.second);
  await app.pass();
  assert.deepEqual([app.sent.length, app.sent[0].id, app.record()], [1, app.second, null]);
  const { text } = app.sent[0];
  assert.ok(text.startsWith('[Agentrix] Kapelo closed unexpectedly and is open again. Go on with the unfinished work') && text.includes(OWN_NOTICE), text);
  assert.ok(roles.every(({ key }) => !text.includes(key)), 'named in its own notice alone');
  assert.ok(isNoticeText(text) && !/[\r\n]/.test(text), 'one line, known again as the app\'s own in a history');
  app.clis.get(app.second).finish();
  await app.pass(10 * MINUTE);
  assert.equal(app.sent.length, 1);
  assert.deepEqual([...before.app.reports, ...app.reports], []);
});

test('the roles a conversation had at work on a server are named too', async t => {
  const role = roleOf('backend');
  const before = await killed(t, app => { app.host.sessions.get(app.second).calls = { local: false, calls: new Map([[role.key, role], ['read', roleOf('tester', { reviewed: true })]]), openDispatch: () => ({ count: 1 }) }; },
    { agent: 'codex', kind: 'ssh' });
  const app = await before.next();
  await app.pass();
  assert.ok(app.sent[0].text.includes(` Roles cut off: backend (${role.key}). `), app.sent[0].text);
});

test('the work it goes on with is told once a conversation that held the alert back is stopped', async t => {
  const app = await (await updated(t)).next();
  await app.pass();
  await app.say(app.first);
  app.clis.get(app.second).finish();
  assert.deepEqual(app.alerts, [], 'held while the other conversation works');
  await app.stop(app.first);
  assert.deepEqual(app.alerts, [app.first]);
});

test('a quit the owner calls off again changes nothing of what is kept', async t => {
  const before = await killed(t, async app => {
    app.host.quitting = true; await app.pass(3 * SECOND); app.host.quitting = false;
    app.clis.get(app.second).finish(); await app.say(app.first);
  }), app = await before.next();
  await app.pass();
  assert.equal(app.sent[0].id, app.first);
});

test('without a role at work none is named, and an update or a start that keeps nothing leaves nothing of it', async t => {
  const app = await (await killed(t)).next();
  await app.pass();
  assert.match(app.sent[0].text, /^\[Agentrix\] Kapelo closed unexpectedly and is open again\. Go on with /);
  assert.ok(isNoticeText(app.sent[0].text));
  for (const [why, change, options] of [['the owner stopped it', app => app.host.nativeSessions.interrupt(app.second, app.host.sessions.get(app.second).nativeRuntimeSessionId), {}],
    ['it keeps nothing', () => {}, { keeps: false }]]) {
    const next = await (await killed(t, change, options.keeps === false ? options : {})).next(options);
    await next.pass(10 * MINUTE);
    assert.deepEqual([next.sent.length, next.record()], [0, null], why);
    assert.ok(options.keeps !== false || !fs.existsSync(path.join(next.host.directory, 'carry-on-open.json')));
  }
  const updating = await (await killed(t, async app => { app.carryOn.installing(true); await app.pass(5 * SECOND); })).next({ version: '1.1.0' });
  await updating.pass();
  assert.match(updating.sent[0].text, /updated from 1\.0\.0 to 1\.1\.0/, 'an app that is ended as it closes for an update was updated');
});

test('an app that ends again before it has told anybody tells it at the next start, once', async t => {
  const before = await killed(t), again = await before.next({ restore: false }), app = await before.next();
  await again.pass(0); await app.pass();
  assert.deepEqual([again.sent.length, app.sent.length], [0, 1]);
});

test('a message no CLI had taken is among the unsent ones after a sudden end, once, and its conversation waits for the owner', async t => {
  let onDisk;
  const before = await killed(t, async app => {
    app.clis.get(app.second).finish(); app.answer = () => ({ status: 'queued' }); 
    app.onSend = () => { onDisk = JSON.parse(fs.readFileSync(path.join(app.host.directory, 'carry-on-open.json'), 'utf8')).waiting.map(({ message }) => message.text); };
    await app.say(app.second, 'wait for this'); });
  assert.deepEqual(onDisk, ['wait for this'], 'it is on the disk before its session has it');
  const back = [], app = await before.next({ restore: false });
  app.heldMessages.readStanding(() => back.length > 0);
  app.heldMessages.returnUnopened(() => true, row => { back.push(row); return true; });
  assert.deepEqual(back.map(({ terminalId, unsent, unsure, message }) => [terminalId, unsent, unsure, message.text]), [[app.second, true, true, 'wait for this']]);
  await app.open(app.second);
  await app.pass(10 * MINUTE);
  assert.deepEqual([app.sent.length, app.record()], [0, null]);
  const later = await before.next({ ended: false });
  later.heldMessages.returnUnopened(() => true, row => { back.push(row); return true; });
  assert.equal(back.length, 1);
});

test('the owner\'s Stop is on the disk at once, by any way, and only until the owner goes on', async t => {
  const session = app => [app.second, app.host.sessions.get(app.second).nativeRuntimeSessionId], cases = {
    'a stop': [app => app.stop(app.second), 0],
    'a stop its CLI has not answered': [app => { app.clis.get(app.second).interrupt = () => new Promise(() => {}); void app.stop(app.second); }, 0],
    'a stop of the reply alone': [app => app.stop(app.second, { keepQueue: true }), 0],
    'the session closed': [app => { void app.host.nativeSessions.stop(...session(app)); }, 0],
    'a stop of what goes on after the turn': [app => { app.clis.get(app.second).finish(); return app.stop(app.second); }, 0],
    'a message taken back': [app => app.stop(app.second, { takeBack: randomUUID() }), 1],
    'a stop of a session that is gone': [app => assert.throws(() => app.host.nativeSessions.interrupt(app.second, randomUUID())), 1],
    'new words after it': [async app => { await app.stop(app.second); await app.say(app.second); await app.pass(); }, 1],
  };
  for (const [why, [change, sent]] of Object.entries(cases)) {
    const directory = folder(t), before = await startApp(t, directory, { keeps: true });
    await before.work(before.first); await before.say(before.second); await before.pass();
    await change(before);
    const app = await startApp(t, directory, { keeps: true, ended: true });
    await app.pass(10 * MINUTE);
    assert.equal(app.sent.length, sent, why);
  }
  const told = await (await killed(t)).next(), system = { clientMessageId: randomUUID(), text: 'a role ended' };
  await told.host.nativeSessions.send(...session(told), system, 'system');
  told.clis.get(told.second).interrupt = () => new Promise(() => {});
  void told.stop(told.second);
  assert.equal(told.record(), null, 'nor does the next start tell what this one had not yet');
});

const waitingOf = async t => {
  const before = await killed(t, async app => { app.clis.get(app.second).finish(); app.answer = () => ({ status: 'queued' }); await app.say(app.second, 'wait for this'); });
  return { ...before, held: path.join(before.directory, 'held-messages.json'), open: path.join(before.directory, 'carry-on-open.json') };
};
const givenBack = app => { const back = []; app.heldMessages.returnUnopened(() => true, row => { back.push(row.message.text); return true; }); return back; };

test('a damaged or locked record of kept messages loses none that waits', async t => {
  for (const damaged of ['[{"terminalId":', '{}', '[null]']) {
    const { next, held } = await waitingOf(t);
    fs.writeFileSync(held, damaged);
    const app = await next({ restore: false });
    await app.pass(3 * SECOND);
    assert.deepEqual(givenBack(app), ['wait for this'], damaged);
  }
  const { next, held } = await waitingOf(t), { renameSync } = fs;
  const locked = t.mock.method(fs, 'renameSync', (from, to) => { if (to === held) throw Object.assign(new Error('locked'), { code: 'EIO' }); return renameSync(from, to); });
  const app = await next({ restore: false });
  await app.pass(3 * SECOND);
  locked.mock.restore();
  assert.deepEqual(givenBack(await next({ restore: false })), ['wait for this'], 'it stays for the start after that');
});

test('what a sudden end would leave is flushed to the disk, and written only when it has changed', async t => {
  const { writeFileSync } = fs, writes = [];
  t.mock.method(fs, 'writeFileSync', (file, text, options) => { if (String(file).includes('carry-on-open.json')) writes.push(options.flush); return writeFileSync(file, text, options); });
  const { app } = await killed(t);
  await app.pass(MINUTE);
  assert.ok(writes.length > 0 && writes.length < 5 && writes.every(Boolean), String(writes));
});

const HOUR = 60 * MINUTE;
test('the conversation goes on by itself within 24 hours of the closure alone; later, it waits for the owner, after Setup it is over; its messages come back and nothing is sent', async t => {
  for (const [closedAt, sent] of [[-23 * HOUR, 1], [-25 * HOUR, 0], [null, 0]]) {
    const app = await (await killed(t)).next({ closedAt });
    await app.pass(10 * MINUTE);
    assert.deepEqual([app.sent.length, held(app.record()), app.carryOn.goesOn(app.second)], [sent, sent || closedAt === null ? null : [app.second, 'late'], sent === 1], String(closedAt));
    const waits = await (await waitingOf(t)).next({ restore: false, closedAt });
    assert.deepEqual(givenBack(waits), ['wait for this']);
  }
  const twice = await killed(t), file = path.join(twice.directory, 'carry-on.json');
  await twice.next({ restore: false, closedAt: -23 * HOUR });
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).closedAt, -23 * HOUR, 'a start that tells nobody does not begin the hours again');
  assert.equal((await twice.next({ closedAt: null })).record(), null, 'Setup ends what an earlier start had not told');
});

test('each of several conversations waits when a crash is opened after 24 hours, also from a record of 1.7.6, whose one time is that of both', async t => {
  const waitsAll = async (app, ids, why) => {
    await app.pass(10 * MINUTE);
    assert.deepEqual([app.sent, ids.map(app.carryOn.holds)], [[], ids.map(() => true)], why);
    assert.deepEqual([app.record(), ...[app.record().also].flat()].map(({ closedAt }) => closedAt), ids.map(() => -72 * HOUR), why);
  };
  const three = await killed(t, async app => { await app.say(app.first); await app.say(app.store.projects[1].id); }, { more: 1 }), { first, second, store } = three.app;
  await waitsAll(await three.next({ closedAt: -72 * HOUR }), [first, second, store.projects[1].id], 'three in two projects');

  const both = app => app.say(app.first), asBefore = ({ also: [{ terminalId, threadId, roles }], how: _how, ...record }) => ({ ...record, also: { terminalId, threadId, roles } });
  const crash = await killed(t, both), open = path.join(crash.directory, 'carry-on-open.json'), { work } = JSON.parse(fs.readFileSync(open, 'utf8'));
  fs.writeFileSync(open, JSON.stringify({ work: asBefore(work), waiting: [] }));
  await waitsAll(await crash.next({ closedAt: -72 * HOUR }), [crash.app.first, crash.app.second], 'a crash of 1.7.6');

  const update = await updated(t, {}, async app => { await app.say(app.first); await app.say(app.second); });
  fs.writeFileSync(path.join(update.directory, 'carry-on.json'), JSON.stringify({ ...asBefore(update.record), closedAt: -72 * HOUR }));
  await waitsAll(await update.next(), [update.app.first, update.app.second], 'an update of 1.7.6');
});

test('work cut off just now goes on by itself beside one that waits since days ago, also where the disk refused the record', async t => {
  const directory = folder(t), file = path.join(directory, 'carry-on.json'), before = await startApp(t, directory, { keeps: true }), { first, second } = before, { renameSync } = fs;
  await before.say(first); await before.pass(); await before.leave();
  fs.writeFileSync(file, JSON.stringify({ ...before.record(), closedAt: -72 * HOUR }));
  const locked = t.mock.method(fs, 'renameSync', (from, to) => { if (to === file) throw Object.assign(new Error('locked'), { code: 'EIO' }); return renameSync(from, to); });
  const refused = await startApp(t, directory, { keeps: true });
  await refused.say(second); await refused.pass(3 * SECOND);
  locked.mock.restore();
  const app = await startApp(t, directory, { keeps: true, ended: true, closedAt: 0 });
  await app.pass();
  assert.deepEqual([app.sent.map(({ id }) => id), app.carryOn.holds(first), app.carryOn.heldWork(first).at], [[second], true, -72 * HOUR]);
});

test('an update opened again after 24 hours goes on with nothing by itself, and a message kept for it comes back', async t => {
  const before = await wroteAsItClosed(t), app = before.record, directory = folder(t);
  for (const name of ['workspace.json', 'held-messages.json']) fs.copyFileSync(path.join(before.directory, name), path.join(directory, name));
  fs.writeFileSync(path.join(directory, 'carry-on.json'), JSON.stringify({ ...app, closedAt: app.closedAt - 25 * HOUR }));
  const late = await startApp(t, directory, { version: '1.1.0' });
  const back = givenBack(late);
  await late.pass(10 * MINUTE);
  assert.deepEqual([back, late.sent.length, held(late.record())], [[KEPT], 0, [late.second, 'late']]);
});

test('an interrupted turn is not continued at the start either once the conversation may not go on by itself', async t => {
  const { createTerminalLifecycle } = require('../electron/app/terminal-lifecycle.cjs');
  for (const [goesOn, continued] of [[true, 1], [false, 0]]) {
    const store = new WorkspaceStore(path.join(folder(t), 'workspace.json')), project = folder(t), calls = [];
    store.add(project, 'Work');
    const { id } = store.projects[0];
    store.setRestore(id, { terminal: true, codex: true, agent: 'codex', nativeTransport: 'codex-app-server', threadId: randomUUID(), interrupted: true });
    const host = { store, fs, path, adapterOf, legacyRestoreAgent: 'codex', restorePlans: new Map(), startupErrors: new Map(), report: assert.fail, broadcast() {}, goesOn: () => goesOn,
      nativeSessions: { start: async () => ({ runtimeSessionId: 'r' }), continueInterrupted: async () => { calls.push(id); } } };
    await createTerminalLifecycle(host).restoreTerminal(id);
    assert.deepEqual([calls.length, store.findTerminal(id).record.restore.interrupted === true], [continued, goesOn]);
  }
});

// The members a pane had at work, and the end of one as the next start finds it.
const atWork = (app, id, roles) => { app.host.sessions.get(id).calls = { local: true, calls: new Map(roles.map(role => [role.key, role])), openDispatch: () => ({ count: roles.length }) }; };
const ends = (app, id, { key }) => app.host.roleEnded(app.host.sessions.get(id), app.store.projects[0], { id: key, reason: 'restart-interrupted', exitCode: 1 });
const WHY = 'Reason: the app was closed while it worked.', UNANSWERED = ' A question or an approval was open and was cut off unanswered: assume no answer to it, and ask again if it is still needed. ';
const split = app => { Object.assign(app.store.projects[0], { positions: { researcher: app.second, manager: app.first } }); app.store.updateSettings({ autoUpdate: true }); };
const textsTo = (app, id) => app.sent.filter(sent => sent.id === id).map(({ text }) => text);

test('the lead hears of a cut-off member once, with its reason, whichever notice comes first; so does the manager of two positions', async t => {
  for (const positions of [false, true]) for (const first of ['its own', 'the crash']) {
    const role = roleOf('backend'), why = `${first}, ${positions ? 'two positions' : 'one lead'}`;
    const before = await killed(t, async app => {
      if (positions) { split(app); await app.say(app.first); }
      atWork(app, positions ? app.first : app.second, [role]);
    }), app = await before.next(), lead = positions ? app.first : app.second, { finish } = app.clis.get(lead);
    if (first === 'its own') await ends(app, lead, role);
    await app.pass();
    finish();
    await app.pass(2 * SECOND);
    if (first === 'the crash') await ends(app, lead, role);
    const told = textsTo(app, lead), crash = told.filter(text => text.includes('closed unexpectedly')), own = told.filter(text => text.includes(role.key));
    assert.deepEqual([told.length, crash.length, own.length, own[0]?.includes(WHY)], [2, 1, 1, true], why);
    assert.deepEqual([told[0] === own[0], crash[0].includes(OWN_NOTICE)], [first === 'its own', first === 'the crash'], why);
    assert.ok(told.every(isNoticeText), why);
    if (positions) assert.equal(textsTo(app, app.second).length, 1, 'the Researcher goes on too');
  }
});

test('a member no notice of its own can tell of is named: over SSH, and with conductor mode off', async t => {
  for (const options of [{ agent: 'codex', kind: 'ssh' }, { conductor: false }]) {
    const roles = [roleOf('backend'), roleOf('tester')], app = await (await killed(t, app => atWork(app, app.second, roles), options)).next();
    app.host.markRoleNotice(app.second, { id: roles[1].key, kind: 'finished' });
    await app.pass();
    assert.ok(app.sent[0].text.includes(` Roles cut off: backend (${roles[0].key}). `) && !app.sent[0].text.includes(OWN_NOTICE), app.sent[0].text);
  }
});

test('a request that was open as the app ended is told as cut off unanswered, after a crash and an update, once', async t => {
  const asks = async app => { await app.say(app.second); app.clis.get(app.second).ask(); await app.work(app.first); };
  for (const start of [() => killed(t, asks), () => updated(t, {}, asks)]) {
    const before = await start(), app = await before.next();
    await app.pass();
    assert.deepEqual(app.sent.map(({ id }) => id), [app.second], 'its turn was cut off, so it ended last');
    assert.ok(app.sent[0].text.includes(UNANSWERED) && isNoticeText(app.sent[0].text), app.sent[0].text);
    app.clis.get(app.second).finish();
    await app.pass(10 * MINUTE);
    assert.deepEqual([app.sent.length, app.record()], [1, null]);
  }
});

test('with two positions the one that waited for an answer goes on beside the other, and it alone hears of the request', async t => {
  for (const asking of ['first', 'second']) {
    const app = await (await killed(t, async app => { split(app); await app.say(app.first); app.clis.get(app[asking]).ask(); })).next();
    await app.pass();
    assert.deepEqual(['first', 'second'].map(pane => textsTo(app, app[pane]).map(text => text.includes(UNANSWERED))), ['first', 'second'].map(pane => [pane === asking]), asking);
  }
});

test('an open request brings no notice after a quit, after the owner stopped or beside a question card, and none of the words once it was answered', async t => {
  const ask = app => app.clis.get(app.second).ask(), cases = {
    'a quit': [ask, { ended: false }, []],
    'the owner stopped it': [async app => { ask(app); await app.stop(app.second); }, {}, []],
    'a question card': [app => { ask(app); ownerDecisionsOf(app.host.sessions).observe(app.store.projects[0], app.second, { key: 'q', excerpt: 'Which one?' }); }, {}, []],
    'it was answered': [async app => { ask(app); await app.pass(); app.clis.get(app.second).finish(); }, {}, [false]],
  };
  for (const [why, [change, options, told]] of Object.entries(cases)) {
    const app = await (await killed(t, change)).next(options);
    await app.pass(10 * MINUTE);
    assert.deepEqual(app.sent.map(({ text }) => text.includes(UNANSWERED)), told, why);
  }
});

test('each conversation at work goes on after an update and a crash, in every project, and hears of it once over two crashes in a row', async t => {
  for (const ended of [false, true]) {
    const directory = folder(t), before = await startApp(t, directory, { keeps: true, more: 2 }), [, one, idle] = before.store.projects.map(({ id }) => id);
    await before.work(idle);
    for (const id of [before.first, before.second, one]) await before.say(id);
    if (ended) await before.pass(); else before.carryOn.installing(true);
    const options = { keeps: true, ...(!ended && { version: '1.1.0' }) }, silent = await startApp(t, directory, { ...options, ended, restore: false });
    await silent.pass(2 * SECOND);
    const app = await startApp(t, directory, { ...options, ended: true });
    await app.pass();
    assert.deepEqual([silent.sent.length, app.sent.map(({ id }) => id).sort()], [0, [before.first, before.second, one].sort()]);
    for (const { id, text } of app.sent) { assert.match(text, ended ? /closed unexpectedly/ : /updated from/); app.clis.get(id).finish(); }
    await app.pass(10 * MINUTE);
    assert.deepEqual([app.sent.length, app.record(), app.reports], [3, null, []]);
  }
});

test('a record of an earlier version, with one other conversation beside the first, is still read', async t => {
  const before = await updated(t), { first, second } = before.app, file = path.join(before.directory, 'carry-on.json');
  const { how: _how, telling: _telling, ...record } = before.record, threadId = before.app.store.findTerminal(first).record.restore.threadId;
  fs.writeFileSync(file, JSON.stringify({ ...record, also: { terminalId: first, threadId, asked: true } }));
  const app = await before.next();
  await app.pass();
  assert.deepEqual(app.sent.map(({ id }) => id).sort(), [first, second].sort());
  assert.match(textsTo(app, first)[0], /updated from 1\.0\.0 to 1\.1\.0[^]*A question or an approval was open/);
});

test('a second crash before the notice went out loses no name of a cut-off member, and names those of both', async t => {
  const role = roleOf('backend'), later = roleOf('tester'), directory = folder(t), options = { keeps: true, conductor: false };
  const first = await startApp(t, directory, options);
  await first.say(first.second); atWork(first, first.second, [role]); await first.pass();
  const second = await startApp(t, directory, { ...options, ended: true });
  // At work again, for the owner or not, before the notice could go out.
  await second.host.nativeSessions.send(second.second, second.host.sessions.get(second.second).nativeRuntimeSessionId, { clientMessageId: randomUUID(), text: 'a role ended' }, 'system');
  atWork(second, second.second, [later]); await second.pass(2 * SECOND);
  const third = await startApp(t, directory, { ...options, ended: true });
  await third.pass();
  const [text] = textsTo(third, third.second);
  assert.ok([role, later].every(({ key }) => text.includes(key)), text);
});

test('the record of a crash stays on the disk while its successor cannot be written, so a second end loses none of it, nor the owner\'s Stop in between', async t => {
  for (const stops of [false, true]) {
    const before = await killed(t, app => app.say(app.first)), { first, second } = before.app, file = path.join(before.directory, 'carry-on.json'), { renameSync } = fs;
    const locked = t.mock.method(fs, 'renameSync', (from, to) => { if (to === file) throw Object.assign(new Error('locked'), { code: 'EIO' }); return renameSync(from, to); });
    const refused = await before.next({ closedAt: 0 });
    await refused.pass(3 * SECOND);
    if (stops) await refused.stop(second);
    await refused.pass(3 * SECOND);
    locked.mock.restore();
    assert.deepEqual([refused.sent.length, refused.record()], [0, null]);
    const app = await before.next({ closedAt: 0 });
    await app.pass();
    assert.deepEqual(app.sent.map(({ id }) => id).sort(), (stops ? [first] : [first, second]).sort());
    for (const { id } of app.sent) app.clis.get(id).finish();
    await app.pass(10 * MINUTE);
    assert.deepEqual([app.sent.length, app.record()], [stops ? 1 : 2, null]);
  }
});

module.exports = { MINUTE, HOUR, SECOND, atWork, folder, held, provider, roleOf, startApp, textsTo };
