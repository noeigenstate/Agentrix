// After an update the conversation whose work ended last goes on by itself, once. The sessions, the router, the turn activity and
// the workspace are the app's own; only the CLIs behind them are stand-ins, and carry-on's clock is the test's.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { createCarryOn } = require('../electron/app/carry-on.cjs');
const { isNoticeText } = require('../electron/features/agents/lead-runs.cjs');
const { ownerDecisionsOf } = require('../electron/app/owner-decisions.cjs');
const { WorkspaceStore } = require('../electron/state.cjs');
const { createNativeHost } = require('../electron/features/native-session/host.cjs');
const { createHeldMessages } = require('../electron/app/typed-drafts.cjs');
const { createRouter } = require('../electron/features/native-session/router.cjs');
const { createEventStream } = require('../electron/features/native-session/events.cjs');
const { createShellEvents } = require('../electron/features/terminal-events/shell-events.cjs');
const { createTurnActivity } = require('../electron/features/terminal-events/turn-activity.cjs');
const { createSwitchHost } = require('../electron/features/terminal/switch-host.cjs');
const { CompletionWork } = require('../electron/completion-work.cjs');
const { PromptQueue } = require('../electron/prompt-queue.cjs');
const { adapterOf } = require('../electron/features/cli-adapters/registry.cjs');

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
          stream.turn(turn = randomUUID());
          stream.publish('turn.started', { origin: internal ? 'automatic' : 'user', clientMessageId });
          become('running');
          stream.publish('input.receipt', { clientMessageId, status: 'consumed' });
          return { clientMessageId, status: 'consumed' };
        },
        finish(status = 'completed') { stream.publish('turn.completed', { status }); stream.turn(turn = null); become('idle'); },
        ask: () => become('waiting'),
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
  return Object.assign(host, createTurnActivity(host), createSwitchHost(host), createShellEvents(host), createNativeHost(host));
}

// One start of the app on a folder. Leaving it without quit() is a crash.
async function startApp(t, directory, { version = '1.0.0', agent = 'claude', conductor = true, kind = 'local', opening, restore = true, argv = [] } = {}) {
  let time = Date.now(), wall = 0, timers = [];
  const app = { clock: () => ++time, opening, sent: [], clis: new Map(), alerts: [], reports: [], store: new WorkspaceStore(path.join(directory, 'workspace.json')) };
  const { store } = app, file = path.join(directory, 'carry-on.json');
  if (!store.projects.length) {
    if (kind === 'ssh') store.addSSH({ host: 'server', path: '/srv/work' });
    else store.add(fs.mkdtempSync(path.join(directory, 'project-')), 'Work');
    store.addTerminal(store.projects[0].id);
    store.updateSettings({ autoUpdate: true });
  }
  const setTimer = (run, ms) => { const timer = { run, at: wall + ms }; timers.push(timer); return timer; };
  const heldMessages = createHeldMessages({ file: path.join(directory, 'held-messages.json'), has: id => !!store.findTerminal(id), threadOf: id => store.findTerminal(id)?.record.restore?.threadId ?? null,
    report: error => app.reports.push(error), setTimer });
  const host = hostOf(app, directory, { agent, conductor }), cli = provider(app), carryOn = createCarryOn({ host, file, version, argv, now: () => wall,
    report: error => app.reports.push(error), setTimer,
    clearTimer: timer => { timers = timers.filter(item => item !== timer); } });
  host.rememberNativeInput = carryOn.hearOwner(host.rememberNativeInput);
  const options = host.nativeRouterOptions(directory, cli, cli, { agy: cli });
  host.nativeSessions = createRouter({ ...options, heldMessages, claude: cli, settings: { get: () => ({}) }, reconnectOptions: { delays: [0] }, now: app.clock });
  const [first, second] = [store.projects[0].id, store.projects[0].terminals[0].id];
  let ended = false;
  const end = async () => { if (!ended) { ended = host.quitting = true; await host.nativeSessions.close(); } };
  t.after(end);
  Object.assign(app, { host, carryOn, first, second, quit: end, waiting: () => timers.length,
    record: () => fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : null,
    open: id => host.nativeSessions.start(id, { agent, resume: !!store.findTerminal(id).record.restore?.threadId }),
    say: (id, text = 'work') => host.nativeSessions.send(id, host.sessions.get(id).nativeRuntimeSessionId, { clientMessageId: randomUUID(), text }, 'owner'),
    async work(id, status) { await app.say(id); app.clis.get(id).finish(status); },
    async pass(ms = SECOND) {
      for (const until = wall + ms; ;) {
        const next = timers.filter(({ at }) => at <= until).sort((a, b) => a.at - b.at)[0];
        if (!next) { wall = until; return; }
        timers = timers.filter(item => item !== next); wall = next.at;
        await next.run();
      }
    } });
  if (restore) { const opened = Promise.all([first, second].map(app.open)); if (opening) opened.catch(() => {}); else await opened; }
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
    app.onSend = () => { onDisk ??= [app.record()]; };
    await app.pass();
    assert.deepEqual(onDisk, [null], 'the record is off the disk before the session has the notice');
    assert.equal(app.sent.length, 1);
    assert.deepEqual([app.sent[0].id, app.sent[0].thread, app.sent[0].internal], [second, before.record.threadId, true], 'its own words, in the kept conversation');
    assert.match(app.sent[0].text, /^\[Agentrix\] Kapelo was updated from 1\.0\.0 to 1\.1\.0 and reopened\. Go on with .+ Check your scheduled jobs: .+ in one line\.$/);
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

test('an SSH conversation is told once its server answers, and not at all when that takes over 5 minutes', async t => {
  for (const [late, sent] of [[4 * MINUTE, 1], [6 * MINUTE, 0]]) {
    const before = await updated(t, { agent: 'codex', kind: 'ssh' }), app = await before.next({ restore: false });
    await app.pass(late);
    await app.open(app.second);
    await app.pass(10 * MINUTE);
    assert.deepEqual([app.sent.length, app.record()], [sent, null]);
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
    'a permission waits': async app => { await app.say(app.second); app.clis.get(app.second).ask(); },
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
    'it opened as a plain terminal': [{ restore: false }, async app => { app.host.sessions.set(app.second, { terminalId: app.second, status: 'shell' }); await app.pass(6 * MINUTE); }],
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
  return { record, next: more => startApp(t, directory, { version: '1.1.0', ...more }) };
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

test('an app that ends before the conversation is open tells it at the next start; one that ends as it is told never does again', async t => {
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
  await app.pass(10 * MINUTE);
  assert.equal(app.reports.length, 1);
  const again = await before.next();
  await again.pass(10 * MINUTE);
  assert.deepEqual([app.sent.length, again.sent.length], [0, 0]);
});

test('it waits for a turn that runs, and a refused notice goes again without a record', async t => {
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
  assert.deepEqual([refused, refusing.record(), refusing.store.projects[0].completionArmed], [1, null, false]);
  await refusing.pass(2 * SECOND);
  assert.equal(refusing.sent.length, 1);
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

test('a record that cannot be taken off the disk is not told, and a damaged one is dropped', async t => {
  const before = await updated(t), file = path.join(before.directory, 'carry-on.json'), app = await before.next();
  t.mock.method(fs, 'rmSync', (target, ...rest) => { if (target === file) throw Object.assign(new Error('locked'), { code: 'EBUSY' }); return fs.rmdirSync(target, ...rest); });
  await app.pass(10 * MINUTE);
  t.mock.restoreAll();
  assert.deepEqual([app.sent.length, app.waiting(), app.reports.length], [0, 0, 1]);
  fs.writeFileSync(file, '{"terminalId":');
  const again = await before.next();
  await again.pass(10 * MINUTE);
  assert.deepEqual([again.sent.length, again.record()], [0, null]);
});
