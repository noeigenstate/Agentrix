// A project's two positions with every part of the app that has one in them: workspace, team settings, letters and their desk, control channel, tool
// lists, native host and router, turn activity. Only the CLIs are played here; what they keep of a conversation outlives an app.
require('./fixtures/team-isolation.cjs');
const nodeTest = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { WorkspaceStore } = require('../electron/state.cjs');
const { CompletionWork } = require('../electron/completion-work.cjs');
const { PromptQueue } = require('../electron/prompt-queue.cjs');
const { createCarryOn } = require('../electron/app/carry-on.cjs');
const { createLeadPositions } = require('../electron/app/lead-positions.cjs');
const { createRoomHistory } = require('../electron/app/room-history.cjs');
const { createTypedDrafts } = require('../electron/app/typed-drafts.cjs');
const { createTerminalLifecycle, createStartupRestores, restoreTerminals } = require('../electron/app/terminal-lifecycle.cjs');
const { createPublicState } = require('../electron/app/public-state.cjs');
const { createSessionPresentation } = require('../electron/app/session-presentation.cjs');
const { createTurnActivity } = require('../electron/features/terminal-events/turn-activity.cjs');
const { createShellEvents } = require('../electron/features/terminal-events/shell-events.cjs');
const bootstrapFiles = require('../electron/features/terminal-events/bootstrap-file.cjs');
const { RoutingStore } = require('../electron/features/routing/store.cjs');
const { createNativeHost } = require('../electron/features/native-session/host.cjs');
const { createHostInputs } = require('../electron/features/native-session/host-inputs.cjs');
const { createNativeSessions } = require('../electron/features/native-session/index.cjs');
const { createLetters } = require('../electron/features/native-session/letters.cjs');
const { adapterOf, legacyRestoreAgent } = require('../electron/features/cli-adapters/registry.cjs');
const { POSITIONS, positionOf } = require('../electron/shared/positions.mjs');
const { createRoleNotices } = require('../electron/features/terminal-events/role-notices.cjs');
const { createRoleTools, TOOLS } = require('../integration/role-tools.cjs');
const ONE_LEAD = [...TOOLS.map(tool => tool.name), 'discuss'];
const { waitFor: poll } = require('../scripts/wait.mjs');

// The harness below serves positions-stop.test.cjs too, which runs none of the tests here.
const test = require.main === module ? nodeTest.test : () => {};
const PNG = 'data:image/png;base64,' + Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]).toString('base64');
const waitFor = (check, label) => poll(check, label, 6000);
// Every step has a time of its own, so that places by time are certain.
let clock = 0;
const tick = () => clock = Math.max(clock + 1, Date.now());

// Claude tells the time of what it replays, Codex does not. disk.talks: the conversations as the CLIs saved them. play.tail: how much one replays.
// play.closed: no pane is opened as the app starts. play.opens: awaited as a CLI starts, and may throw.
// play.dies: how far a CLI gets with a letter as the app ends. play.fault: what becomes of a message instead: 'reject', 'throw', or 'hold', taken with no turn yet.
function playedCli(agent, disk, runs, play) {
  const dated = agent === 'claude';
  return { facts: () => [], usage: { summary: () => ({}) }, setBilling() {}, onAvailabilityChange: () => () => {}, close() {}, create(spec, emit) {
    let state = 'starting', turn = null, sequence = 0, thread = spec.providerSessionId ?? null;
    const talk = () => disk.talks.get(thread) ?? disk.talks.set(thread, []).get(thread);
    const publish = (type, payload, { itemId = null, replay = false, at = null } = {}) => emit({ schemaVersion: 1, eventId: randomUUID(), connectionEpoch: spec.runtimeSessionId,
      provider: agent, transport: adapterOf(agent).nativePolicy.transport, projectId: spec.projectId, terminalId: spec.terminalId, runtimeSessionId: spec.runtimeSessionId,
      providerSessionId: thread, runId: null, turnId: turn, itemId, sequence: ++sequence, receivedAtMs: tick(), occurredAtMs: at, replay, type, payload });
    const become = (next, reason = null) => { state = next; publish('session.state', { state, reason }); };
    const keep = (kind, content) => {
      const item = { itemId: randomUUID(), at: tick(), payload: { kind, status: 'completed', content } };
      talk().push(item);
      publish('item.upsert', item.payload, { itemId: item.itemId });
    };
    const replay = async () => {
      for (const { itemId, at, payload } of talk().slice(-play.tail)) publish('item.upsert', payload, { itemId, replay: true, at: dated ? at : null });
      return { providerSessionId: thread };
    };
    const open = async () => {
      thread ??= randomUUID();
      become('starting');
      await play.opens?.(spec);
      if (spec.providerSessionId && !dated) await replay();
      run.tools = createRoleTools({ env: { AGENTRIX_BOOTSTRAP: spec.bootstrapFile }, cwd: spec.cwd, tempRoot: disk.dir, projectFacts: () => '' });
      run.lists = run.tools.list().map(tool => tool.name);
      become('idle');
      const route = { path: null, model: spec.model, effort: spec.effort, fast: false };
      publish('routing.updated', { declared: route, effective: route, observed: null });
      return { providerSessionId: thread };
    };
    const end = (status, message) => { if (!turn) return; publish('turn.completed', { status, ...(message && { message }) }); turn = null; become('idle'); };
    const run = { spec, sent: [], stops: 0, closed: false, start: open, resume: open, imagePrompts: play.pictures, replayHistory: replay, prepareResume: replay,
      status: () => ({ state, requests: [] }), snapshot: () => ({ state, events: [], requests: [] }), activity: () => ({ known: true, count: 0 }), models: async () => [], turn: () => turn,
      // Without an input it is a turn the CLI begins by itself.
      begin(clientMessageId) {
        turn = randomUUID();
        publish('turn.started', { origin: clientMessageId ? 'user' : 'automatic', clientMessageId });
        if (clientMessageId) publish('input.receipt', { clientMessageId, status: 'consumed', reason: null });
        become('running');
      },
      async send({ clientMessageId, text, images = [] }) {
        run.sent.push({ text, images });
        run.last = clientMessageId;
        const fault = play.fault?.(text);
        if (fault === 'reject') return { clientMessageId, status: 'rejected', reason: 'busy' };
        if (fault === 'throw') throw new Error('pipe broke');
        if (fault === 'hold') return { clientMessageId, status: 'delivered' };
        const dies = text.startsWith('[Agentrix] From the') && play.dies;
        if (dies !== 'before reading') keep('user-message', { text, clientMessageId, ...(images.length && { images }) });
        if (!dies && !turn) run.begin(clientMessageId);
        return { clientMessageId, status: 'delivered' };
      },
      say: text => keep('agent-message', { text }),
      async call(name, given) { keep('tool', { name, tool: name, arguments: given, output: '' }); return run.tools.tools[name](given); },
      finish: () => end('completed'), fail: message => end('failed', message), crash: reason => { turn = null; become('failed', reason); },
      async interrupt() { run.stops++; end('interrupted'); },
      historyCursor: ({ newest }) => newest ? String(talk().length) : talk().length > play.tail ? String(talk().length - play.tail) : null,
      async loadOlderHistory({ cursor, limit }) {
        const to = Number(cursor), from = Math.max(0, to - limit);
        return { nextCursor: from ? String(from) : null, events: talk().slice(from, to).map(({ itemId, at, payload }) => ({ type: 'item.upsert', payload, itemId, turnId: null, occurredAtMs: dated ? at : null })) };
      },
      async close() { run.closed = true; state = 'stopped'; } };
    runs.push(run);
    return run;
  } };
}

// One start of the app; the same disk again is the next start.
async function app(t, disk = {}, play = {}) {
  if (!disk.dir) {
    Object.assign(disk, { dir: fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-joined-'))), talks: new Map(), runs: 0 });
    t.after(() => fs.promises.rm(disk.dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  }
  play = Object.assign({ tail: 100, pictures: undefined, dies: null }, play);
  // The app tells by the real clock which letters are older than its start; the played one, a step for every event, may be ahead of it on a fast machine.
  await waitFor(() => Date.now() > clock, 'the real clock passes the played one');
  const { dir } = disk, runtimeDir = path.join(dir, `runtime-${++disk.runs}`), store = new WorkspaceStore(path.join(dir, 'workspace.json'));
  fs.mkdirSync(runtimeDir, { mode: 0o700 });
  const project = store.projects[0] ?? store.add(fs.mkdtempSync(path.join(dir, 'project-'))).project;
  const runs = [], reports = [], shown = [], sessions = new Map(), Log = class { current() { return null; } };
  let alerts = 0;
  const clis = Object.fromEntries(['claude', 'codex', 'agy'].map(agent => [agent, playedCli(agent, disk, runs, play)]));
  disk.load = agent => () => clis[agent];
  const host = { macShell: () => ({ kind: 'zsh', file: 'zsh' }), linuxShell: () => ({ kind: 'bash', file: 'bash' }),
    app: { getPath: () => dir, getVersion: () => 'test', isPackaged: false }, path, fs, store, sessions, nativeSpecs: new Map(), startupErrors: new Map(), restorePlans: new Map(), quitting: false,
    adapterOf, randomUUID, runtimeDir, integrationDir: path.join(__dirname, '../integration'), eventServer: { address: 'none' }, READING_NOTE: '', workspaceLoaded: true,
    PromptQueue, CompletionWork, ActionLog: Log, ConversationLog: Log, AgentCalls: { forTerminal: () => null }, ...bootstrapFiles, writeSeatMap: () => 'seats',
    t: (text, values = {}) => text.replace(/\{(\w+)\}/g, (_all, key) => values[key]), report: error => reports.push(String(error?.message ?? error)), broadcast() {}, scheduleState() {}, notifyCompletion() { alerts++; },
    send: (channel, value) => { if (channel === 'native:event') shown.push(value); }, summarizeTask: () => '', scrubProjectSkills: async () => {}, createNativeUsage: () => ({ apply() {}, snapshot: () => null }),
    getBranch: () => '', localShell: () => ({ kind: 'bash' }), dispatchedOnly: () => null, bindDispatchInbox() {}, disposeDispatchInbox() {}, dashboard: { run() {} }, dispatchRefused() {},
    findProject: id => store.findTerminal(id)?.project, handoffFile: id => path.join(dir, `${id}.md`), startupNote: (_note, _file, _skills, launch) => launch?.note ?? '',
    createTerminalEnvironment: () => ({}), withoutAppImage: env => env, codexAccounts: { watch() {}, environment: env => env }, heldMessages: null, generatedImages: {}, seatModelRuntimes: { claude: new Set(), codex: new Set(), agy: new Set() },
    closeRoles: { take: () => null, keep() {}, running: () => 0, stop: async () => 0 }, typedDrafts: createTypedDrafts({ file: path.join(dir, 'typed-drafts.json'), has: () => true, report: assert.fail }),
    loadDispatchControl: () => import('../electron/features/agents/dispatch-control.cjs'), loadTeamLocator: () => require('../electron/features/team/team-locate.cjs'),
    loadDispatchRegistration: () => require('../electron/features/agents/dispatch-registration.cjs'), createSdkLoader() {}, netRequest() {}, checkClaude: async () => {}, registerClaudeWorker() {}, createNativeSessions };
  host.rooms = createRoomHistory({ userData: dir, findTerminal: id => store.findTerminal(id), getSession: id => sessions.get(id), report: assert.fail, memory: { openProjectMemory: async () => ({ available: true, sessions: [] }) } });
  const presentation = createSessionPresentation(host);
  host.leadPositions = createLeadPositions(host);
  host.letters = host.leadPositions.hearLetters(createLetters({ folder: path.join(dir, 'letters'), now: tick, report: host.report }));
  host.routing = new RoutingStore({ dataDir: path.join(dir, 'profile'), guideFile: path.join(__dirname, '../resources/routing/model-routing.md'), getProjects: () => store.projects,
    getAgents: () => ({ claude: { installed: true }, codex: { installed: true } }), report: host.report, positionOf: (id, pane) => positionOf(store.projects.find(item => item.id === id), pane),
    changed: (moves, saved) => { host.leadPositions.matchSaved(saved); return presentation.refreshRoutingNotes(moves, saved); } });
  Object.assign(host, createTurnActivity(host), createHostInputs(host), createTerminalLifecycle(host), { closeRoles: host.closeRoles, nativeEnvironment: () => ({}) });
  Object.assign(host, createRoleNotices(host), createPublicState(host), createShellEvents(host), createNativeHost(host));
  const leave = play.carries ? carriesOn(host, dir, play.carries) : () => {};
  for (const agent of Object.keys(clis)) if (!disk.mocked) t.mock.method(adapterOf(agent).native, 'load', () => disk.load(agent));
  disk.mocked = true;
  let over = false;
  const close = async () => {
    if (over) return;
    over = host.quitting = true;
    await host.nativeSessions.close();
    host.dispatchControl.close();
    for (const s of sessions.values()) { s.completionWork?.reset(); s.promptQueue?.reset(); }
    host.routing.close();
    await host.rooms.flush();
  };
  t.after(close);
  if (!host.routing.seatsInfo(project.id).conductor) {
    const { config, template, routing } = host.routing.seatsInfo(project.id), base = config ?? template;
    assert.equal(host.routing.setRouting('project', project.id, { ...base, conductor: true,
      roles: { ...base.roles, 'research-lead': { enabled: false, model: 'gpt-6.1-sol', effort: 'medium', fast: false } } }, routing.digest).ok, true);
  }
  await host.initializeNativeSessions();
  const live = id => runs.findLast(run => run.spec.terminalId === id && !run.closed);
  const a = { disk, host, project, runs, reports, shown, play, close, quit() { leave(); return close(); }, live, letters: host.letters, native: host.nativeSessions,
    told: () => [project.unread, alerts], get researcher() { return project.positions?.researcher; }, get manager() { return project.positions?.manager ?? project.id; },
    ready: id => waitFor(() => live(id) && sessions.get(id)?.nativeRuntimeSessionId === live(id).spec.runtimeSessionId && host.nativeSessions.rest(id) === 'idle' && live(id), `an idle session of ${id}`),
    say: (id, text, images) => host.nativeSessions.send(id, sessions.get(id).nativeRuntimeSessionId, { clientMessageId: randomUUID(), text, ...(images && { images }) }, 'owner'),
    letterOf: id => live(id).sent.filter(({ text }) => text.startsWith('[Agentrix] From the')),
    feed: id => host.nativeSessions.snapshot(id).events.filter(event => event.type === 'item.upsert' && event.payload.content?.internal !== true)
      .map(({ payload: { kind, content, letter } }) => kind === 'letter' ? `${letter.kind} ${letter.no} ${letter.status}` : kind === 'tool' ? content.name : content.text) };
  const panes = project.positions ? Object.values(project.positions) : store.findTerminal(project.id).record.restore?.threadId ? [project.id] : [];
  if (!play.closed) for (const id of panes) await host.nativeSessions.start(id, { agent: store.findTerminal(id).record.restore?.agent ?? legacyRestoreAgent, resume: true });
  host.leadPositions.start();
  host.carryOn?.start();
  return a;
}
// With play.carries the app keeps what was at work for its next start, as main.cjs wires it, a second of its timers being 20 ms here. Returns what a quit does first.
function carriesOn(host, dir, { ended = false } = {}) {
  const carryOn = createCarryOn({ host, heldMessages: { unsent: () => [], keep() {} }, file: path.join(dir, 'carry-on.json'), version: '1.0.0', keeps: true, ended, report: host.report,
    setTimer: (run, ms) => setTimeout(run, ms / 50) }), { createNativeSessions: create } = host;
  Object.assign(host, { carryOn, goesOn: carryOn.goesOn, createNativeSessions: options => carryOn.hearStops(create(options)), rememberNativeInput: carryOn.hearOwner(host.rememberNativeInput) });
  return carryOn.closing;
}
// Split while the one lead works for the owner; both conversations open and idle.
async function split(t, disk, play) {
  const a = await app(t, disk, play);
  await a.host.nativeSessions.start(a.project.id, { agent: 'claude' });
  await a.say(a.project.id, 'the old work');
  const lead = a.live(a.project.id), turn = lead.turn();
  assert.deepEqual(a.host.leadPositions.split(a.project.id), { ok: true });
  await a.ready(a.researcher);
  assert.deepEqual([lead.turn(), lead.stops, lead.closed], [turn, 0, false], 'its turn goes on');
  lead.say('old answer');
  lead.finish();
  // Reopened with its new tools, it is told so in a turn of its own.
  await waitFor(() => ![undefined, lead].includes(a.live(a.manager)) && a.live(a.manager).sent.length, 'the renewed manager');
  a.live(a.manager).finish();
  await Promise.all([a.ready(a.manager), a.ready(a.researcher)]);
  return Object.assign(a, { lead });
}
const settled = async a => { for (let i = 0; i < 3; i++) { await new Promise(resolve => setTimeout(resolve, 20)); await a.host.deliverLetters(a.project.id); } };
const positionFile = a => fs.existsSync(path.join(a.host.runtimeDir, `position-${a.project.id}.json`));
// The next start of the app with "restore sessions" off, once the owner has opened the project: the Researcher alone runs.
async function reopened(t, disk, play) {
  const a = await app(t, disk, { closed: true, ...play });
  a.host.store.settings.restoreSessions = false;
  await a.native.start(a.researcher, { agent: a.host.store.findTerminal(a.researcher).record.restore.agent ?? legacyRestoreAgent, resume: true });
  await a.ready(a.researcher);
  await settled(a);
  assert.deepEqual(starts(a), [], 'nothing opens the manager by itself');
  return a;
}
const starts = (a, id = a.manager) => a.runs.filter(run => run.spec.terminalId === id);
// The owner's words to the Researcher, handed over in that turn. What the app told it before is answered first: here no input joins a running turn.
async function handOver(a, words, title, images) {
  a.live(a.researcher).finish();
  await a.say(a.researcher, words, images);
  const saved = await a.live(a.researcher).call('hand_over', { title });
  a.live(a.researcher).finish();
  return saved;
}

test('a split reopens the running lead as the manager: same conversation, its own tools and author', async t => {
  const a = await split(t), manager = a.live(a.manager), researcher = a.live(a.researcher);
  assert.equal(manager.spec.providerSessionId, [...a.disk.talks.keys()][0]);
  assert.deepEqual([manager.lists[0], manager.lists.includes('hand_over'), researcher.lists[0], researcher.lists.includes('watch_ci')], ['report', false, 'hand_over', false]);
  assert.deepEqual([manager.spec.memorySeat, researcher.spec.memorySeat, researcher.spec.readOnly], ['orchestrator', 'research-lead', true]);
  // /new and a move back to an earlier conversation start a CLI too.
  await a.native.newConversation(a.researcher, researcher.spec.runtimeSessionId);
  assert.equal(a.live(a.researcher).lists[0], 'hand_over');
  assert.deepEqual(a.reports, []);
});

test('the owner’s words and picture reach the idle manager once, talk leaves its turn alone, and its report is one alert', async t => {
  const a = await split(t);
  assert.deepEqual(await handOver(a, '把按钮改成蓝色', 'Blue button', [PNG]), { saved: true, task: 1 });
  await waitFor(() => a.letterOf(a.manager).length, 'the letter');
  const manager = a.live(a.manager), researcher = a.live(a.researcher), turn = manager.turn(), [letter] = a.letterOf(a.manager);
  assert.deepEqual([letter.images, letter.text.includes('把按钮改成蓝色'), !!turn], [[PNG], true, true]);
  await a.say(a.researcher, 'What is it doing?');
  researcher.say('It works on the button.');
  researcher.finish();
  await settled(a);
  assert.deepEqual([manager.turn(), manager.stops, a.letterOf(a.manager).length], [turn, 0, 1]);
  const [, before] = a.told();
  assert.deepEqual(await manager.call('report', { task: 1, status: 'done', text: 'It is blue.' }), { saved: true, task: 1 });
  manager.finish();
  await waitFor(() => a.letterOf(a.researcher).length, 'the report');
  assert.equal(a.told()[1], before, 'the end of the manager is no alert');
  researcher.say('The button is blue.');
  researcher.finish();
  await settled(a);
  assert.deepEqual([a.told()[1], a.letterOf(a.researcher).length, a.letterOf(a.manager).length, a.reports], [before + 1, 1, 1, []]);
});

test('a CLI that takes no pictures is told in words that there were some', async t => {
  const a = await split(t, {}, { pictures: false });
  await handOver(a, 'like this', 'Blue button', [PNG]);
  await waitFor(() => a.letterOf(a.manager).length, 'the letter');
  const [{ text, images }] = a.letterOf(a.manager);
  assert.deepEqual(images, []);
  assert.match(text, /Pictures of the owner: 1\.[^]*This CLI takes no pictures/);
});

test('stop_manager ends the turn at once and holds what waits; idle it says so; the next task goes out', async t => {
  const a = await split(t);
  await handOver(a, 'make it blue', 'Blue');
  await waitFor(() => a.letterOf(a.manager).length, 'the letter');
  const manager = a.live(a.manager), researcher = a.live(a.researcher);
  await a.say(a.researcher, 'stop it');
  assert.deepEqual(await researcher.call('stop_manager', { reason: 'The owner said stop.' }), { stopped: true, membersStopped: 0 });
  assert.deepEqual([manager.turn(), manager.stops], [null, 1]);
  assert.equal((await researcher.call('stop_manager', { reason: 'again' })).stopped, false);
  await researcher.call('tell_manager', { text: 'Mind the old browsers.' });
  researcher.finish();
  await settled(a);
  assert.equal(a.letterOf(a.manager).length, 1);
  await handOver(a, 'now red', 'Red');
  await waitFor(() => a.letterOf(a.manager).length === 2, 'the next task');
  assert.match(a.letterOf(a.manager)[1].text, /Mind the old browsers[^]*now red/);
  // The stop button on the manager's page is the same stop.
  await a.native.interrupt(a.manager, manager.spec.runtimeSessionId);
  await researcher.call('tell_manager', { text: 'One more thing.' });
  await settled(a);
  assert.deepEqual([manager.stops, a.letterOf(a.manager).length, a.reports], [2, 2, []]);
});

const read = (a, title) => [...a.disk.talks.values()].flat()
  .filter(({ payload: { kind, content } }) => kind === 'user-message' && isLetter(content.text) && content.text.includes(`"${title}"`)).length;
for (const [when, dies, sentAgain] of [['before', null, 1], ['during, unread', 'before reading', 1], ['during, read', 'after reading', 0], ['after', null, 0]]) {
  test(`an app that ends ${when} a delivery has it read once after its next start`, async t => {
    const a = await split(t), before = when === 'before';
    if (before) await a.say(a.manager, 'a turn that runs');
    a.play.dies = dies;
    await handOver(a, 'make it blue', 'Blue', [PNG]);
    if (before) await settled(a); else await waitFor(() => a.letterOf(a.manager).length, 'the letter');
    assert.equal(a.letterOf(a.manager).length, before ? 0 : 1);
    await a.close();
    const b = await app(t, a.disk);
    if (sentAgain) await waitFor(() => b.letterOf(b.manager).length, 'the letter again');
    await settled(b);
    assert.deepEqual([b.letterOf(b.manager).map(({ images }) => images), read(b, 'Blue'), b.letters.waiting(b.project.id, 'manager'), b.reports], [sentAgain ? [[PNG]] : [], 1, [], []]);
  });
}

test('after a restart both feeds show the kept letters in their places, once, also over older pages', async t => {
  const a = await split(t);
  await handOver(a, 'make it blue', 'Blue');
  await waitFor(() => a.letterOf(a.manager).length, 'the letter');
  const manager = a.live(a.manager);
  manager.say('working');
  await manager.call('report', { task: 1, status: 'done', text: 'It is blue.' });
  manager.say('done');
  manager.finish();
  await waitFor(() => a.letterOf(a.researcher).length, 'the report');
  a.live(a.researcher).say('The button is blue.');
  a.live(a.researcher).finish();
  await a.close();
  const b = await app(t, a.disk);
  assert.deepEqual(b.feed(b.manager), ['the old work', 'old answer', 'task 1 delivered', 'working', 'report', 'report 1 done', 'done']);
  assert.deepEqual(b.feed(b.researcher), ['make it blue', 'hand_over', 'task 1 delivered', 'report 1 done', 'The button is blue.']);
  await b.close();
  const c = await app(t, a.disk, { tail: 1 }), snapshot = c.native.snapshot(c.manager, { tail: true });
  assert.deepEqual(c.feed(c.manager), ['done']);
  const page = await c.native.historyPage(c.manager, snapshot.runtimeSessionId, { cursor: snapshot.historyCursor, limit: 100 });
  assert.deepEqual(page.events.filter(({ payload }) => payload.kind === 'letter').map(({ itemId }) => itemId), c.letters.all(c.project.id).map(({ id }) => `letter:${id}`));
  assert.equal(page.events.findIndex(({ payload }) => payload.letter?.kind === 'task') < page.events.findIndex(({ payload }) => payload.content.text === 'working'), true);
});

test('a join with letters under way: one lead with today’s tools gets each of them once', async t => {
  const a = await split(t);
  await handOver(a, 'make it blue', 'Blue');
  await waitFor(() => a.letterOf(a.manager).length, 'the letter');
  await a.say(a.researcher, 'and red');
  await a.live(a.researcher).call('hand_over', { title: 'Red' });
  const { researcher } = a, manager = a.live(a.manager);
  await manager.call('report', { task: 1, status: 'done', text: 'It is blue.' });
  assert.deepEqual(a.host.leadPositions.join(a.project.id), { ok: true });
  manager.finish();
  await waitFor(() => a.live(a.manager) !== manager && a.live(a.manager)?.sent.length, 'the renewed lead');
  const lead = a.live(a.manager);
  assert.deepEqual([lead.lists, lead.spec.position, positionFile(a), a.live(researcher)], [ONE_LEAD, null, false, undefined]);
  lead.finish();
  await waitFor(() => a.letterOf(a.manager).length, 'what waited');
  lead.finish();
  await settled(a);
  assert.deepEqual(a.letterOf(a.manager).map(({ text }) => [text.split('and red').length, text.split('It is blue.').length]), [[2, 2]]);
  assert.deepEqual([POSITIONS.map(position => a.letters.waiting(a.project.id, position).length), a.reports], [[0, 0], []]);
});

test('a project with one lead has no letters, no position file and today’s tools, also after a restart', async t => {
  let a = await app(t);
  await a.native.start(a.project.id, { agent: 'claude' });
  await a.say(a.project.id, 'hello', [PNG]);
  a.live(a.project.id).say('hi');
  a.live(a.project.id).finish();
  for (const again of [true, false]) {
    const lead = a.live(a.project.id);
    assert.deepEqual([lead.lists, lead.spec.position, positionFile(a), a.feed(a.project.id)], [ONE_LEAD, undefined, false, ['hello', 'hi']]);
    assert.deepEqual([fs.existsSync(path.join(a.disk.dir, 'letters')), a.reports], [false, []]);
    await a.close();
    if (again) a = await app(t, a.disk);
  }
});

const isLetter = text => text.startsWith('[Agentrix] From the');
// Ends the lead's running turn. The alerts it brought, once what follows it has begun.
async function endTurn(a) {
  const [, before] = a.told();
  a.live(a.manager).finish();
  await settled(a);
  return a.told()[1] - before;
}
const join = a => assert.deepEqual(a.host.leadPositions.join(a.project.id), { ok: true });
const renewedLead = (a, old) => waitFor(() => a.live(a.manager) !== old && a.live(a.manager)?.turn(), 'the turn of the note');

for (const restart of [false, true]) {
  test(`a join while a task still waits${restart ? ', and an app restart' : ''}: one alert, at the end of the task’s own turn`, async t => {
    let a = await split(t);
    await a.say(a.manager, 'busy with something');
    await handOver(a, 'make it blue', 'Blue');
    await settled(a);
    const old = a.live(a.manager);
    join(a);
    if (restart) {
      await a.close();
      a = await app(t, a.disk);
    } else {
      assert.equal(await endTurn(a), 0, 'the turn from before the join did nothing of it');
      await renewedLead(a, old);
      assert.equal(await endTurn(a), 0, 'nor did the note');
    }
    await waitFor(() => a.letterOf(a.manager).length, 'the task');
    a.live(a.manager).say('Blue is done.');
    assert.equal(await endTurn(a), 1);
    a.live(a.manager).begin(null);
    assert.equal(await endTurn(a), 0, 'a background turn after it tells nothing');
    assert.deepEqual([a.letterOf(a.manager).length, a.reports], [1, []]);
  });
}

for (const during of [false, true]) {
  test(`a join while the lead waits for its members: the note alone tells nothing, the member’s end ${during ? 'in that turn' : 'after it'} is one alert`, async t => {
    const a = await split(t);
    await handOver(a, 'make it blue', 'Blue');
    await waitFor(() => a.letterOf(a.manager).length, 'the letter');
    a.live(a.manager).finish();
    await settled(a);
    const old = a.live(a.manager);
    join(a);
    await renewedLead(a, old);
    if (!during) assert.equal(await endTurn(a), 0);
    await a.host.roleEnded(a.host.sessions.get(a.manager), a.project, { id: randomUUID(), type: 'finished', name: 'backend', role: 'backend', status: 'completed', result: 'done' }, () => {});
    assert.equal(await endTurn(a), 1);
    assert.deepEqual(a.reports, []);
  });
}

for (const restart of [false, true]) {
  test(`work from before the split, reported${restart ? ' after an app restart' : ''}: its relayed end is one alert, a second report none`, async t => {
    let a = await split(t);
    if (restart) { await a.close(); a = await app(t, a.disk); }
    for (const alerts of [1, 0]) {
      const [, before] = a.told(), letters = a.letterOf(a.researcher).length;
      await a.say(a.manager, 'x');
      await a.live(a.manager).call('report', { status: 'done', text: 'The old work is done.' });
      a.live(a.manager).finish();
      await waitFor(() => a.letterOf(a.researcher).length > letters, 'the report');
      a.live(a.researcher).say('Done.');
      a.live(a.researcher).finish();
      await settled(a);
      assert.equal(a.told()[1] - before, alerts);
    }
  });
}

for (const fault of ['reject', 'throw']) {
  test(`a letter its CLI ${fault}s once goes again by itself, once`, async t => {
    const a = await split(t);
    let left = 1;
    a.play.fault = text => isLetter(text) && left-- > 0 ? fault : null;
    await handOver(a, 'make it blue', 'Blue');
    await waitFor(() => a.live(a.manager).turn(), 'the turn of the letter');
    await settled(a);
    assert.deepEqual([read(a, 'Blue'), a.letters.waiting(a.project.id, 'manager'), a.reports], [1, [], fault === 'throw' ? ['pipe broke'] : []]);
  });
}

test('the page and main start the Researcher at once, and a second split asked for: one conversation', async t => {
  for (const pageFirst of [false, true]) {
    const a = await app(t);
    await a.native.start(a.project.id, { agent: 'claude' });
    a.host.leadPositions.split(a.project.id);
    assert.deepEqual(a.host.leadPositions.split(a.project.id), { ok: true });
    if (!pageFirst) await Promise.resolve();
    await a.native.start(a.researcher, { agent: 'codex', resume: false }).catch(() => {});
    await a.ready(a.researcher);
    assert.deepEqual([a.runs.filter(run => run.spec.terminalId === a.researcher).length, a.project.terminals.length, a.host.startupErrors.has(a.researcher)], [1, 1, false]);
    await a.close();
  }
});

test('a join the disk refuses changes nothing, and what waits still waits', async t => {
  const a = await split(t);
  await a.say(a.manager, 'x');
  await handOver(a, 'make it blue', 'Blue');
  await settled(a);
  const { positions } = a.project, { renameSync } = fs;
  const refused = t.mock.method(fs, 'renameSync', (from, to) => {
    if (String(to).endsWith('workspace.json')) throw Object.assign(new Error('full'), { code: 'ENOSPC' });
    return renameSync(from, to);
  });
  assert.equal(a.host.leadPositions.join(a.project.id).ok, false);
  refused.mock.restore();
  assert.deepEqual([a.project.positions, a.letters.waiting(a.project.id, 'manager').length], [positions, 1]);
});

// Both panes have talked, and the app has ended.
async function ended(t, before = async () => {}) {
  const a = await split(t);
  await a.say(a.researcher, 'hello');
  a.live(a.researcher).finish();
  await before(a);
  await a.close();
  return a;
}
const cardOf = a => a.host.startupErrors.get(a.manager);

test('with its pane closed since the app’s start, the manager is opened once in its saved conversation for a task handed over', async t => {
  const old = await ended(t), a = await reopened(t, old.disk);
  await handOver(a, 'make it blue', 'Blue', [PNG]);
  await waitFor(() => starts(a).length && a.live(a.manager)?.turn(), 'the turn of the task');
  assert.equal(a.live(a.manager).spec.providerSessionId, starts(old).at(-1).spec.providerSessionId);
  a.live(a.manager).finish();
  await handOver(a, 'now red', 'Red');
  await waitFor(() => a.letterOf(a.manager).length === 2, 'the next task');
  assert.deepEqual([starts(a).length, starts(a, a.researcher).length, read(a, 'Blue'), read(a, 'Red'), a.letterOf(a.manager)[0].images, a.reports], [1, 1, 1, 1, [PNG], []]);
});

test('a letter left from the last run waits at the app’s start and goes with the owner’s next words, whatever they are', async t => {
  const { disk } = await ended(t, async a => {
    await a.say(a.manager, 'busy');
    await handOver(a, 'make it blue', 'Blue');
    await settled(a);
  });
  const a = await reopened(t, disk);
  await a.say(a.researcher, 'good morning');
  await waitFor(() => starts(a).length && a.letterOf(a.manager).length, 'the letter');
  await settled(a);
  assert.deepEqual([starts(a).length, read(a, 'Blue'), a.reports], [1, 1, []]);
});

test('a letter of a turn the owner did not begin opens the manager; its report opens no Researcher', async t => {
  const { disk } = await ended(t), a = await reopened(t, disk);
  a.live(a.researcher).begin(null);
  await a.live(a.researcher).call('tell_manager', { text: 'Mind the old browsers.' });
  await waitFor(() => starts(a).length && a.letterOf(a.manager).length, 'the letter');
  await a.close();
  const b = await app(t, disk, { closed: true });
  await b.native.start(b.manager, { agent: 'claude', resume: true });
  await b.ready(b.manager);
  await b.say(b.manager, 'x');
  await b.live(b.manager).call('report', { status: 'done', text: 'It is done.' });
  await settled(b);
  assert.deepEqual([starts(b, b.researcher).length, b.letters.waiting(b.project.id, 'researcher').length, b.reports], [0, 1, []]);
});

test('a manager with no saved conversation gets a new one', async t => {
  const { disk } = await ended(t), a = await reopened(t, disk);
  a.host.store.setRestore(a.manager, { threadId: null });
  const known = [...disk.talks.keys()];
  await handOver(a, 'make it blue', 'Blue');
  await waitFor(() => starts(a).length && a.letterOf(a.manager).length, 'the letter');
  const { threadId } = a.host.store.findTerminal(a.manager).record.restore;
  assert.deepEqual([starts(a).length, !!threadId, known.includes(threadId), starts(a)[0].lists[0], cardOf(a)], [1, true, false, 'report', undefined]);
});

test('a start that fails stands on the card and is tried again only for the owner’s next words', async t => {
  const { disk } = await ended(t);
  let broken = false;
  const a = await reopened(t, disk, { opens: () => { if (broken) throw new Error('这个命令行坏了。'); } });
  broken = true;
  await handOver(a, 'make it blue', 'Blue');
  await waitFor(() => cardOf(a), 'the reason on the card');
  await settled(a); await settled(a);
  assert.deepEqual([starts(a).length, cardOf(a), a.letters.waiting(a.project.id, 'manager').length, a.reports], [1, '这个命令行坏了。', 1, []]);
  broken = false;
  await a.say(a.researcher, 'try again');
  await waitFor(() => a.live(a.manager)?.turn(), 'the turn of the task');
  assert.deepEqual([starts(a).length, cardOf(a), read(a, 'Blue')], [2, undefined, 1]);
});

for (const fails of [false, true]) {
  test(`a start of the card’s own under way is the only one${fails ? ', also when it fails' : ''}`, async t => {
    const { disk, manager } = await ended(t), opened = Promise.withResolvers();
    const a = await reopened(t, disk, { opens: spec => spec.terminalId === manager && opened.promise });
    const card = a.native.start(a.manager, { agent: 'claude', resume: true }).catch(error => a.host.startupErrors.set(a.manager, error.message));
    await handOver(a, 'make it blue', 'Blue');
    await settled(a);
    if (fails) opened.reject(new Error('这个命令行坏了。')); else opened.resolve();
    await card;
    if (!fails) await waitFor(() => a.letterOf(a.manager).length, 'the letter');
    await settled(a);
    assert.deepEqual([starts(a).length, !!cardOf(a), read(a, 'Blue')], [1, fails, fails ? 0 : 1]);
  });
}

for (const [name, hold, after, opens] of [['closing for an update that is called off', 'updating', () => {}, 1], ['quitting, called off', 'quitting', () => {}, 1],
  ['joined meanwhile', 'updating', a => join(a), 0], ['removed meanwhile', 'updating', a => { a.host.store.projects.splice(0); }, 0]]) {
  test(`the manager is not opened while the app or its project goes: ${name}`, async t => {
    const { disk } = await ended(t), a = await reopened(t, disk), { manager } = a;
    await a.say(a.researcher, 'make it blue');
    a.host[hold] = true;
    await a.live(a.researcher).call('hand_over', { title: 'Blue' });
    await settled(a);
    assert.deepEqual(starts(a, manager), []);
    after(a);
    a.host[hold] = false;
    if (opens) await waitFor(() => starts(a, manager).length, 'the manager');
    await settled(a);
    assert.equal(starts(a, manager).length, opens);
  });
}

test('with "restore sessions" on the manager is left to the app’s start, and one that crashed later opens for a new task; a shell in its pane stays', async t => {
  const { disk } = await ended(t), { AGENTRIX_DATA_DIR } = process.env;
  t.after(() => { if (AGENTRIX_DATA_DIR !== undefined) process.env.AGENTRIX_DATA_DIR = AGENTRIX_DATA_DIR; });
  delete process.env.AGENTRIX_DATA_DIR;
  const a = await reopened(t, disk), { store } = a.host;
  assert.equal(createStartupRestores(store).covers(a.manager), false);
  store.settings.restoreSessions = true;
  const startupRestores = createStartupRestores(store);
  a.host.startsWithApp = startupRestores.covers;
  await handOver(a, 'make it blue', 'Blue');
  await settled(a);
  assert.deepEqual(starts(a), []);
  restoreTerminals({ ...a.host, startupRestores, startTerminal: id => { if (id === a.manager) a.host.restoreTerminal(id); }, isQuitting: () => false });
  await waitFor(() => starts(a).length && a.letterOf(a.manager).length, 'the letter');
  assert.deepEqual([starts(a).length, read(a, 'Blue')], [1, 1]);
  a.live(a.manager).crash(); await settled(a);
  assert.equal(starts(a).length, 1, 'nothing new was handed over');
  await handOver(a, 'and green', 'Green');
  await waitFor(() => starts(a).length === 2, 'the manager again');
  await a.close();
  const b = await reopened(t, disk);
  const shell = { terminalId: b.manager, projectId: b.project.id, status: 'ready' };
  b.host.sessions.set(b.manager, shell);
  await handOver(b, 'now red', 'Red');
  await settled(b);
  assert.deepEqual([starts(b), b.host.sessions.get(b.manager) === shell, cardOf(b), b.reports], [[], true, undefined, []]);
});

// The lead's pane opened by the owner after a join, once all that follows from it is over.
async function openLead(a) {
  const before = starts(a).length;
  await a.native.start(a.manager, { agent: 'claude', resume: true });
  await a.ready(a.manager);
  await settled(a);
  const opened = starts(a).slice(before);
  assert.deepEqual([opened.length, opened.flatMap(run => run.sent), opened[0].lists, a.reports], [1, [], ONE_LEAD, []]);
}

test('a lead that is not open at a join takes its instructions from its next start: one start, and nothing sent', async t => {
  const { disk } = await ended(t), a = await reopened(t, disk);
  join(a);
  await settled(a);
  await openLead(a);
});

test('a join during the manager’s turn, whose pane is then closed: one new start, and nothing sent', async t => {
  const a = await split(t);
  await a.say(a.manager, 'busy');
  join(a);
  await settled(a);
  a.host.disposeTerminal(a.manager);
  await openLead(a);
});

test('a lead open at a join, or on its way, is opened again with its new instructions', async t => {
  const a = await split(t), first = a.live(a.manager);
  join(a);
  await renewedLead(a, first);
  assert.deepEqual([a.live(a.manager).lists, a.live(a.manager).sent.length, a.reports], [ONE_LEAD, 1, []]);
  const { disk, manager } = await ended(t), opened = Promise.withResolvers();
  const b = await reopened(t, disk, { opens: spec => spec.terminalId === manager && opened.promise });
  const start = b.native.start(manager, { agent: 'claude', resume: true });
  await waitFor(() => starts(b, manager).length, 'the start');
  const [old] = starts(b, manager);
  join(b);
  await settled(b);
  opened.resolve();
  await start;
  await renewedLead(b, old);
  assert.deepEqual([old.spec.position, starts(b).length, b.live(b.manager).lists, b.live(b.manager).sent.length, b.reports], ['manager', 2, ONE_LEAD, 1, []]);
});

module.exports = { app, split, settled, handOver, waitFor, reopened, starts };
