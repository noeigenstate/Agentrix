// A question to the owner nobody has answered is marked again after a restart of the app, silently. The workspace, the sessions' router, the
// closing of a pane and the tracker are the app's own; only the CLI behind them is a stand-in.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { createOwnerDecisions, ownerDecisionsOf } = require('../electron/app/owner-decisions.cjs');
const { registerApplicationIpc, removeProject, restartBlocker } = require('../electron/app/application-ipc.cjs');
const { createTerminalLifecycle } = require('../electron/app/terminal-lifecycle.cjs');
const { WorkspaceStore } = require('../electron/state.cjs');
const { createNativeHost } = require('../electron/features/native-session/host.cjs');
const { createRouter } = require('../electron/features/native-session/router.cjs');
const { createEventStream } = require('../electron/features/native-session/events.cjs');
const { createSwitchHost } = require('../electron/features/terminal/switch-host.cjs');
const { createShellEvents } = require('../electron/features/terminal-events/shell-events.cjs');
const { CompletionWork } = require('../electron/completion-work.cjs');
const { PromptQueue } = require('../electron/prompt-queue.cjs');
const { InputGate } = require('../electron/terminal-input.cjs');
const { adapterOf } = require('../electron/features/cli-adapters/registry.cjs');

const noop = () => {}, LEAD = '@主人 Which colour?', MEMBER = '@Owner Which name?';

function folder(t) {
  const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-owner-question-')));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return directory;
}

function provider(clis) {
  return { facts: () => [], apiState: () => ({ status: 'ready', reason: null }), route: () => ({ billing: 'api', refusal: null }), usage: { summary: () => ({}) },
    create(spec, emit) {
      const stream = createEventStream(spec, emit), thread = spec.providerSessionId ?? randomUUID();
      let state = 'starting';
      const become = next => { state = next; stream.publish('session.state', { state, reason: null }); };
      const say = (text, itemId, more) => stream.publish('item.upsert', { kind: 'agent-message', status: 'completed', content: { text } }, { itemId, ...more });
      const open = async () => {
        become('starting');
        stream.provider(thread);
        if (spec.providerSessionId) say(LEAD, 'question', { replay: true });
        become('idle');
        return { providerSessionId: thread };
      };
      const cli = { say, become, start: open, resume: open, status: () => ({ state, reason: null, requests: [] }), snapshot: () => ({ ...stream.snapshot(), state, requests: [] }),
        async send({ clientMessageId }) {
          stream.turn(randomUUID());
          stream.publish('turn.started', { origin: 'user', clientMessageId });
          stream.publish('input.receipt', { clientMessageId, status: 'consumed' });
          stream.publish('turn.completed', { status: 'completed' });
          stream.turn(null);
          return { clientMessageId, status: 'consumed' };
        },
        async close() { if (state !== 'stopped') become('stopped'); } };
      clis.set(spec.terminalId, cli);
      return cli;
    } };
}

function hostOf(store, directory, reports) {
  const sessions = new Map(), nativeSpecs = new Map(), routing = { seatsInfo: () => ({ conductor: true }), leadOptions: () => null, launch: () => ({ agentSeats: {}, roles: [] }), endSession: noop };
  const host = { directory, store, sessions, nativeSpecs, startupErrors: new Map(), adapterOf, randomUUID, quitting: false, path, fs, now: Date.now, t: text => text, routing,
    report: error => reports.push(error), findProject: id => store.findTerminal(id).project, broadcast: noop, scheduleState: noop, send: noop, rememberClaudeSource: noop,
    bindDispatchInbox: noop, disposeDispatchInbox: noop, summarizeTask: () => '', scrubProjectSkills: async () => {},
    CompletionWork, PromptQueue, InputGate, removeBootstrap: noop, applyActivity: noop,
    ActionLog: class { settle() {} }, ConversationLog: class { settle() {} }, AgentCalls: { forTerminal: () => null }, readingHistory: { close: noop }, stopUsageAccount: noop,
    createNativeUsage: () => ({ apply: noop, snapshot: () => null }), writeSeatMap: () => '', startupNote: () => '', handoffFile: () => '',
    nativeSpec(id, agent, resume, validateOnly) {
      if (validateOnly) return;
      const { project, record } = store.findTerminal(id);
      if (sessions.get(id)) host.disposeTerminal(id, { preserveNative: true, preserveCalls: true });
      const spec = { agent, owner: 'gui', kind: project.kind, projectId: project.id, terminalId: id, cwd: project.path, sessionId: randomUUID(), sessionKey: randomUUID(),
        bootstrapFile: null, providerSessionId: resume ? record.restore?.threadId ?? null : null };
      nativeSpecs.set(id, spec);
      return spec;
    } };
  const { disposeTerminal } = createTerminalLifecycle(host);
  return Object.assign(host, createSwitchHost(host), createShellEvents(host), createNativeHost(host), { disposeTerminal });
}

// One start of the app on a folder. Without quit() it crashed.
async function startApp(t, directory, { open = true } = {}) {
  const store = new WorkspaceStore(path.join(directory, 'workspace.json')), clis = new Map(), flashes = [], reports = [], file = path.join(directory, 'owner-questions.json');
  if (!store.projects.length) store.add(fs.mkdtempSync(path.join(directory, 'project-')), 'Work');
  const [project] = store.projects, { id } = project, host = hostOf(store, directory, reports), decisions = ownerDecisionsOf(host.sessions), cli = provider(clis);
  decisions.keepIn?.({ file, has: pane => !!store.findTerminal(pane), closing: () => host.quitting, report: host.report });
  let room;
  const wiring = { sessions: host.sessions, store, createIpcAdapter: () => ({ handle: noop, listen: noop }), roomHost: { setOwnerDecisionObserver: next => { room = next; } },
    window: { isDestroyed: () => false, isFocused: () => false, flashFrame: on => { if (on) flashes.push(on); } } };
  registerApplicationIpc(new Proxy(wiring, { get: (known, key) => key in known ? known[key] : noop }));
  clearTimeout(wiring.attentionTimer);
  host.nativeSessions = createRouter({ ...host.nativeRouterOptions(directory, cli, cli, { agy: cli }), claude: cli, settings: { get: () => ({}) }, reconnectOptions: { delays: [0] } });
  const app = { id, project, store, host, decisions, file, flashes, reports, room,
    cli: () => clis.get(id),
    shown: () => decisions.forProject([id])?.excerpt ?? null,
    open: (resume = !!store.findTerminal(id).record.restore?.threadId) => host.nativeSessions.start(id, { agent: 'claude', resume }),
    say: () => host.nativeSessions.send(id, host.sessions.get(id).nativeRuntimeSessionId, { clientMessageId: randomUUID(), text: 'Blue' }, 'owner'),
    member: (key = 'role:handback:run') => room.observe(project, id, { key, at: Date.now(), text: MEMBER, speaker: { kind: 'agent', role: 'role', seatName: 'QA', runId: 'run', model: null } }),
    holdsUpdate: () => restartBlocker({ store, sessions: host.sessions, dialog: { anyOpen: () => false }, getEditorFile: () => null, ciWatch: { list: () => [] },
      nativeSessions: { atWork: () => true }, roomHost: {} }) === 'question',
    async quit() {
      host.quitting = true;
      await host.nativeSessions.close();
      for (const pane of [...host.sessions.keys()]) host.disposeTerminal(pane, { preserveNative: true });
    } };
  t.after(() => { clearTimeout(wiring.attentionTimer); return app.quit(); });
  if (open) await app.open();
  return app;
}
const ask = { lead: app => app.cli().say(LEAD, 'question'), member: app => app.member() }, words = { lead: LEAD, member: MEMBER };

async function asked(t, who = 'lead') {
  const directory = folder(t), app = await startApp(t, directory);
  await app.say();
  ask[who](app);
  assert.equal(app.shown(), words[who]);
  assert.equal(app.flashes.length, 1);
  return { directory, app };
}

for (const who of ['lead', 'member']) for (const end of ['quit', 'crash']) {
  test(`a ${who}'s unanswered question is marked after a ${end}, silently, until the owner answers`, async t => {
    const { directory, app } = await asked(t, who);
    if (end === 'quit') await app.quit();
    const next = await startApp(t, directory, { open: false });
    assert.equal(next.shown(), words[who], 'before its conversation is open');
    await next.open();
    if (who === 'member') assert.equal(next.member(), false, 'the same handback told again is no new question');
    assert.equal(next.shown(), words[who], 'and once it is');
    assert.deepEqual(next.flashes, []);
    await next.say();
    assert.equal(next.shown(), null);
    assert.equal((await startApp(t, directory)).shown(), null, 'an answered question never comes back');
    assert.deepEqual([...app.reports, ...next.reports], []);
  });
}

test('answering only the member leaves the lead\'s question of the earlier run', async t => {
  const { directory, app } = await asked(t);
  app.member();
  const next = await startApp(t, directory);
  assert.equal(next.shown(), MEMBER);
  next.room.clear(next.id, { withLead: false });
  assert.equal(next.shown(), LEAD);
  assert.equal((await startApp(t, directory)).shown(), LEAD);
});

test('a new conversation, a closed pane and a removed project drop the question for good', async t => {
  const ways = {
    '/new': app => app.host.nativeSessions.newConversation(app.id, app.host.sessions.get(app.id).nativeRuntimeSessionId),
    'a start as a new conversation': async app => { app.cli().become('stopped'); assert.equal(app.shown(), LEAD); await app.open(false); },
    'a closed pane': app => app.host.disposeTerminal(app.id),
    'a removed project': app => removeProject({ store: app.store, sessions: app.host.sessions, projectAccounts: { close: noop }, codexAccounts: { closeProject: noop },
      clearDispatchAccount: noop }, app.id),
  };
  for (const [way, leave] of Object.entries(ways)) {
    const { directory } = await asked(t), next = await startApp(t, directory);
    assert.equal(next.shown(), LEAD, way);
    await leave(next);
    assert.equal(next.shown(), null, way);
    assert.deepEqual(JSON.parse(fs.readFileSync(next.file, 'utf8')), [], way);
  }
});

test('a question whose session was lost is hidden as before and marked again after the restart', async t => {
  const { directory, app } = await asked(t);
  app.cli().become('disconnected');
  assert.equal(app.shown(), null);
  assert.equal(app.holdsUpdate(), false);
  assert.equal((await startApp(t, directory)).shown(), LEAD);
});

test('a question of this run holds an automatic update, one of an earlier run does not', async t => {
  const { directory, app } = await asked(t);
  assert.equal(app.holdsUpdate(), true);
  const next = await startApp(t, directory);
  assert.deepEqual([next.shown(), next.holdsUpdate()], [LEAD, false]);
  next.member();
  assert.deepEqual([next.shown(), next.holdsUpdate(), next.flashes.length], [MEMBER, true, 1]);
});

test('a damaged record costs only what cannot be read, and the next question is kept again', async t => {
  const { directory, app } = await asked(t), { file, id } = app;
  const [[, [question]]] = JSON.parse(fs.readFileSync(file, 'utf8'));
  for (const text of ['', '{"cut', 'null', '{}', '[null,7,["x"]]']) {
    fs.writeFileSync(file, text);
    assert.equal((await startApp(t, directory, { open: false })).shown(), null, text);
  }
  // What a later version adds is left out, as is a pane the workspace has no more.
  fs.writeFileSync(file, JSON.stringify([['gone', [question]], [id, [null, { ...question, at: 'soon' }, { ...question, speaker: { role: 7 }, later: 1 }], 'later']]));
  const next = await startApp(t, directory);
  assert.deepEqual(next.decisions.get(id), { id: question.id, at: question.at, excerpt: LEAD, speaker: {} });
  assert.equal(next.decisions.get('gone'), null);
  next.member();
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')).map(([pane, items]) => [pane, items.length]), [[id, 2]]);
});

test('a record another program holds at the start loses nothing: it is read once it is free, and only then written', t => {
  const file = path.join(folder(t), 'owner-questions.json'), old = [['a', [{ id: 'A', at: 1, excerpt: 'Question A?' }]], ['b', [{ id: 'B', at: 1, excerpt: 'Question B?' }]],
    ['c', [{ id: 'C', at: 1, excerpt: 'Question C?' }, { id: 'M', at: 2, excerpt: 'Question M?', speaker: { role: 'role' } }]]];
  const { readFileSync } = fs, reports = [], timers = [];
  let held = true;
  t.mock.method(fs, 'readFileSync', (name, ...how) => {
    if (held && name === file) throw Object.assign(new Error('held'), { code: 'EBUSY' });
    return readFileSync(name, ...how);
  });
  const onDisk = () => JSON.parse(readFileSync(file, 'utf8')).map(([id, items]) => [id, items.map(item => item.id)]);
  const start = () => {
    const decisions = createOwnerDecisions();
    decisions.keepIn({ file, has: () => true, closing: () => false, report: error => reports.push(error.code), later: run => timers.push(run) });
    return decisions;
  };
  fs.writeFileSync(file, JSON.stringify(old));
  const decisions = start();
  assert.equal(decisions.get('a'), null);
  decisions.observe(null, 'd', { key: 'D', at: 3, excerpt: 'Question D?' });
  decisions.clear('b'); decisions.clear('c', { leadOnly: true }); timers.shift()();
  assert.deepEqual(onDisk(), old.map(([id, items]) => [id, items.map(item => item.id)]), 'not written while it cannot be read');
  assert.deepEqual([reports, timers.length], [['EBUSY'], 1], 'told once, and tried again');
  held = false; timers.shift()();
  assert.deepEqual(['a', 'b', 'c', 'd'].map(id => decisions.get(id)?.id), ['A', undefined, 'M', 'D'], 'what was answered meanwhile stays answered');
  assert.deepEqual(new Map(onDisk()), new Map([['a', ['A']], ['c', ['M']], ['d', ['D']]]));
  assert.equal(decisions.hasForProject({ id: 'a' }), false);
  assert.equal(timers.length, 0);

  held = true; timers.length = 0;
  const next = start(), told = [];
  next.bindHost({ broadcast: () => told.push(next.get('c')?.id) });
  held = false;
  next.clear('e');
  timers.shift()();
  assert.deepEqual([told, timers.length], [['M'], 0], 'the marks show although a change read the record first');
  next.observe(null, 'a', { key: 'A2', at: 4, excerpt: 'Question A2?' });
  assert.deepEqual(new Map(onDisk()), new Map([['a', ['A2']], ['c', ['M']], ['d', ['D']]]), 'the next question reads it first');
});

test('a record the disk does not take is reported and stops nothing', async t => {
  const { app } = await asked(t);
  fs.rmSync(app.file);
  fs.mkdirSync(path.join(app.file, 'in the way'), { recursive: true });
  app.member();
  assert.deepEqual([app.shown(), app.reports.length], [MEMBER, 1]);
});
