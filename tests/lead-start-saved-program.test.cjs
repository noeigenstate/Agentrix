// A pane with a saved conversation goes on with it, in its own program, also while main still looks for the programs: only a lead the owner
// chose since takes it over, in a new conversation with its handoff, never the newest one in the folder.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { adapterOf } = require('../electron/features/cli-adapters/registry.cjs');
const { createNativeHost, launchRemote } = require('../electron/features/native-session/host.cjs');
const { createNativeSessions } = require('../electron/features/native-session/index.cjs');
const { registerNativeRequests } = require('../electron/app/application-ipc.cjs');
const { createTerminalLifecycle } = require('../electron/app/terminal-lifecycle.cjs');
const { RoutingStore } = require('../electron/features/routing/store.cjs');
const { createHostInputs } = require('../electron/features/native-session/host-inputs.cjs');
const { createEventStream } = require('../electron/features/native-session/events.cjs');
const { createStartGate } = require('../electron/features/native-session/start-gate.cjs');
const { waitFor, timeoutScale } = require('../scripts/wait.mjs');

const SAVED = '11111111-1111-4111-8111-111111111111', NEWEST = '22222222-2222-4222-8222-222222222222', NEW = '33333333-3333-4333-8333-333333333333';
const READY = { installed: true, version: '1.0.0' }, GONE = { installed: false };
const CLAUDE = { model: 'opus', effort: 'high' }, CODEX = { model: 'gpt-6.1-sol', effort: 'high' }, AGY = { model: 'gemini-3.1-pro', effort: 'high' };

function routing(t, found, project) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-saved-program-'));
  const r = { dir, found: { claude: GONE, codex: GONE, agy: GONE, ...found }, told: 0 };
  Object.assign(project, { path: path.join(dir, 'app') });
  fs.mkdirSync(project.path);
  const store = r.store = new RoutingStore({ dataDir: path.join(dir, 'profile'), guideFile: path.join(__dirname, '../resources/routing/model-routing.md'),
    getProjects: () => [project], getAgents: () => r.found, report: assert.fail, changed: () => { r.told++; } });
  r.info = () => store.seatsInfo('p');
  r.choose = seat => store.setRouting('project', 'p', { roles: { orchestrator: seat } }, r.info().routing.digest ?? null);
  t.after(() => { store.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  return r;
}

// What the fakes note, looked at as it happens. Its limit is real time, which goes on while a test's own clock stands.
const realTimeout = setTimeout, clearReal = clearTimeout;
function notes() {
  const looks = new Set();
  return { note: () => looks.forEach(look => look()), until: (check, label) => new Promise((resolve, reject) => {
    const late = realTimeout(() => reject(new Error(`Timed out: ${label}`)), 5000 * timeoutScale);
    const look = () => { if (!check()) return; looks.delete(look); clearReal(late); resolve(); };
    looks.add(look); look();
  }) };
}

// The real host, router and routing over fake programs, whose newest conversation in the folder is NEWEST. moving: a move is made, not only
// noted; gate: what the saved conversation's start waits for; refuse: why a program does not start.
async function main(t, { found = { claude: READY, codex: READY }, restore = { terminal: true, codex: true, threadId: SAVED }, chosen, moving, gate, ends, refuse = {}, ...fields } = {}) {
  const project = { id: 'p', restore, ...fields, terminals: [] }, r = routing(t, found, project), opened = [], handlers = new Map(), moves = [], sent = [], runs = [], { note, until } = notes();
  const ran = what => { runs.push(what); note(); };
  const looks = { claude: Promise.withResolvers(), codex: Promise.withResolvers() };
  const load = agent => async () => () => ({ facts: () => [], usage: { summary: () => ({}) }, setBilling() {}, onAvailabilityChange: () => () => {}, close() {},
    history: async () => ({ id: NEWEST, at: 1 }),
    create(spec, emit) {
      const stream = createEventStream(spec, emit);
      const open = async () => {
        opened.push([agent, spec.providerSessionId]); ran(`${agent} starts`);
        if (agent === 'codex') await gate;
        if (refuse[agent]) throw new Error(refuse[agent]);
        stream.provider(spec.providerSessionId ?? NEW); stream.publish('session.state', { state: 'idle', reason: null });
        return { providerSessionId: spec.providerSessionId ?? NEW };
      };
      return { start: open, resume: open, prepareResume: () => ({}), models: async () => [], async close() { await (agent === 'codex' && ends); ran(`${agent} gone`); },
        activity: () => ({ known: true, count: 0 }), interrupt: async () => {},
        status: () => ({ state: 'idle', requests: [] }), snapshot: () => ({ ...stream.snapshot(), state: 'idle' }),
        async send({ clientMessageId, text }) { sent.push([agent, text]); stream.publish('input.receipt', { clientMessageId, status: 'consumed' }); return { clientMessageId, status: 'consumed' }; } };
    } });
  for (const agent of ['claude', 'codex', 'agy']) t.mock.method(adapterOf(agent).native, 'load', load(agent));
  const deps = { app: { getPath: () => r.dir }, path, fs, createNativeSessions, generatedImages: {}, sessions: new Map(), nativeSpecs: new Map(), adapterOf, routing: r.store,
    agents: { getState: () => r.found }, claudeFirst: looks.claude.promise, codexFirst: looks.codex.promise,
    legacyRestoreAgent: 'codex', restorePlans: new Map(), startupErrors: new Map(), report: assert.fail,
    store: { projects: [project], warnings: [], settings: {}, findTerminal: () => ({ project, record: project }), setRestore() {} }, codexAccounts: { watch() {} },
    findProject: () => project, folderOf: () => project.path, folderHistory: async () => ({ claude: { id: NEWEST, at: 1 }, codex: { id: NEWEST, at: 1 } }),
    loadDispatchControl: () => ({ createDispatchControl: () => ({ listen: async () => ({ address: 'fixture' }), close() {} }) }), createControlTunnels: () => ({}),
    loadTeamLocator: () => ({}), loadDispatchRegistration: () => ({}), registerClaudeWorker() {}, createSdkLoader() {}, netRequest() {}, checkClaude: async () => {},
    structuredEvent: note, send() {}, broadcast: note, AgentCalls: { forTerminal: () => null }, t: text => text, disposeTerminal() {}, prepareHandoff: async () => ({ handoffFile: __filename }),
    randomUUID, prepareSwitchEnvironment() {}, writeSeatMap() {}, startupNote: () => '', updateDispatchLaunchSeats() {}, updateDispatchSeats() {}, updateBootstrapLead() {},
    seatModelRuntimes: { claude: new Set(), codex: new Set(), agy: new Set() },
    nativeSpec: (terminalId, agent, resume) => ({ terminalId, projectId: 'p', owner: 'gui', agent,
      providerSessionId: resume && (project.restore.agent || 'codex') === agent ? project.restore.threadId : null }) };
  const { leadSwitchTarget, checkLeadSwitch } = createHostInputs(deps);
  Object.assign(deps, { leadSwitchTarget, checkLeadSwitch }, createTerminalLifecycle(deps), createNativeHost(deps));
  if (chosen) assert.equal(r.choose(chosen).ok, true);
  await deps.initializeNativeSessions();
  if (!moving) deps.nativeSessions.reconcileLead = async (...move) => { moves.push(move); };
  t.after(() => deps.nativeSessions.close());
  registerNativeRequests(deps, (name, fn) => handlers.set(name, fn));
  return { ...r, note, until, deps, handlers, looks, opened, moves, sent, runs, r, project, resume: agent => handlers.get('native:resume')('p', { agent }),
    told: () => handlers.get('native:snapshot')('p')?.leadMovesTo ?? null, left: () => handlers.get('native:snapshot')('p')?.leftBehind ?? null };
}

test('the window’s start of a saved Codex conversation opens that one though the seat of the moment is Claude’s', async t => {
  for (const found of [{ claude: READY }, { claude: READY, codex: READY }]) {
    const m = await main(t, { found });
    assert.equal(m.info().leadAgent, 'claude');
    await m.resume('claude');
    assert.deepEqual(m.opened, [['codex', SAVED]]);
  }
});

// The window's part of a move: it hands its draft over once the new lead is ready.
async function handedOver({ deps: { nativeSessions } }) {
  await waitFor(() => nativeSessions.switchState('p')?.phase === 'preparing', 'the new lead is ready', 5000);
  const { changeId } = nativeSessions.switchState('p'), { runtimeSessionId } = nativeSessions.snapshot('p');
  nativeSessions.answer('p', runtimeSessionId, 'draft', { handoff: { changeId, draft: { version: 1, text: '', images: [], undelivered: [] } } });
  await nativeSessions.settled();
  return nativeSessions.switchState('p');
}

test('a lead the owner chose since starts in a new conversation, never in the folder’s newest', async t => {
  const m = await main(t, { chosen: CLAUDE, moving: true });
  await m.resume('claude');
  const { outcome, fromAgent, toAgent, previousSession } = await handedOver(m);
  assert.deepEqual([outcome, fromAgent, toAgent, previousSession.providerSessionId], ['switched', 'codex', 'claude', SAVED]);
  assert.deepEqual(m.opened, [['codex', SAVED], ['claude', null]]);
  const same = await main(t, { chosen: CODEX });
  await same.resume('codex');
  assert.deepEqual([same.opened, same.moves.length], [[['codex', SAVED]], 0]);
});

test('the chosen lead takes the saved conversation over once, whether the click or the startup restore is first', async t => {
  for (const order of [['click', 'restore'], ['restore', 'click'], ['restore', 'click', 'click']]) {
    const gate = Promise.withResolvers(), m = await main(t, { chosen: CLAUDE, moving: true, gate: gate.promise });
    const starts = order.map(who => who === 'click' ? m.resume('claude') : m.deps.restoreTerminal('p'));
    await waitFor(() => m.opened.length, 'the saved conversation opens');
    gate.resolve(); await Promise.all(starts);
    assert.equal((await handedOver(m)).outcome, 'switched', order.join());
    assert.deepEqual(m.opened, [['codex', SAVED], ['claude', null]], order.join());
  }
});

test('words sent while the saved conversation opens for a chosen lead never reach the old one', async t => {
  const gate = Promise.withResolvers(), m = await main(t, { chosen: CLAUDE, moving: true, gate: gate.promise }), start = m.resume('claude');
  await waitFor(() => m.opened.length, 'the saved conversation opens');
  const { nativeSessions } = m.deps, { runtimeSessionId } = nativeSessions.snapshot('p');
  const words = nativeSessions.send('p', runtimeSessionId, { clientMessageId: 'm', text: 'words' }, 'owner');
  gate.resolve(); await start; await handedOver(m);
  const { status } = await words, kept = nativeSessions.snapshot('p').events.some(({ payload }) => payload.content?.unsent && payload.content.text === 'words');
  assert.deepEqual([m.sent, status, kept], [[], 'rejected', true], 'the new lead’s access was not shown yet: they stand as not sent');
});

test('the window is told which lead the opening conversation is about to move to, until the move is there', async t => {
  for (const begin of [m => m.resume('claude'), m => m.deps.restoreTerminal('p'), m => m.deps.nativeSessions.start('p', { agent: 'codex', resume: true })]) {
    const gate = Promise.withResolvers(), m = await main(t, { chosen: CLAUDE, moving: true, gate: gate.promise }), { nativeSessions } = m.deps;
    const gaps = [], look = () => { if (!nativeSessions.leadMovesTo('p') && !nativeSessions.switchState('p')) gaps.push('neither'); };
    const start = begin(m);
    await waitFor(() => m.opened.length, 'the saved conversation opens');
    assert.deepEqual([nativeSessions.leadMovesTo('p'), m.told()], ['claude', 'claude']);
    m.deps.broadcast = look;
    gate.resolve(); await start;
    if (begin.length && !nativeSessions.switchState('p')) void nativeSessions.reconcileLead('p', new Set(['p']));
    await waitFor(() => !nativeSessions.leadMovesTo('p'), 'the word ends');
    assert.deepEqual([gaps, nativeSessions.switchState('p').toAgent, m.told()], [[], 'claude', null]);
    assert.equal((await handedOver(m)).outcome, 'switched');
  }
  // Nobody asks for the move: the word ends all the same.
  const m = await main(t, { chosen: CLAUDE });
  await m.deps.nativeSessions.start('p', { agent: 'codex', resume: true });
  await waitFor(() => !m.deps.nativeSessions.leadMovesTo('p'), 'the word ends');
  const same = await main(t, { chosen: CODEX });
  await same.resume('codex');
  assert.equal(same.deps.nativeSessions.leadMovesTo('p'), null);
});

test('a chosen lead begins anew where the saved conversation cannot be opened', async t => {
  const m = await main(t, { chosen: CLAUDE, refuse: { codex: 'not signed in' } });
  await m.resume('claude');
  assert.deepEqual([m.opened, m.moves.length, m.left()], [[['codex', SAVED], ['claude', null]], 0, 'codex'], 'the window is told what was left behind');
  // One that is not installed is not tried: what the owner sends meanwhile goes to the chosen lead.
  const gone = await main(t, { chosen: CLAUDE, found: { claude: READY } });
  gone.looks.codex.resolve(); await gone.looks.codex.promise;
  await gone.resume('claude');
  assert.deepEqual([gone.opened, gone.moves.length], [[['claude', null]], 0]);
});

// The saved conversation's program has started and says nothing, and everyone who begins it waits for it. pass: lets so many seconds go by, which
// arms and ends the clocks of the host at once; what they bring about has events of its own.
async function silent(t, begins, options, begun = m => m.runs.length) {
  t.mock.timers.reset();
  const gate = Promise.withResolvers(), m = await main(t, { chosen: CLAUDE, gate: gate.promise, ...options }), { nativeSessions } = m.deps, { start: enter } = nativeSessions;
  let entered = 0;
  nativeSessions.start = (...args) => { const opening = enter(...args); entered++; m.note(); return opening; };
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.after(() => t.mock.timers.reset());
  const starts = [begins].flat().map((begin, joins) => joins ? begin(m).catch(() => {}) : begin(m)), start = Promise.all(starts);
  await m.until(() => entered >= starts.length && begun(m), 'the saved conversation opens');
  return Object.assign(m, { gate, start, pass: seconds => t.mock.timers.tick(seconds * 1000) });
}
const CLICK = m => m.resume('claude'), RESTORE = m => m.deps.restoreTerminal('p');

// The silent program opens its conversation after all. Had it been given up before, this start would end with the program gone.
async function opensStill(m) {
  m.gate.resolve(); await m.start;
  assert.deepEqual([m.runs, m.moves.length > 0, m.left()], [['codex starts'], true, null]);
}
async function givenUp(m) {
  await m.until(() => m.runs.length > 1, 'the silent program is given up');
  await m.start;
  assert.deepEqual([m.runs, m.opened], [['codex starts', 'codex gone', 'claude starts'], [['codex', SAVED], ['claude', null]]]);
  assert.deepEqual([m.told(), m.left(), m.deps.startupErrors.size], [null, 'codex', 0], 'the window is told what was left behind');
}
const LIMIT = [[19.9, opensStill], [20, givenUp]];

test('a saved conversation that has not opened after 20 seconds is given up, and the chosen lead begins anew once its program is gone', async t => {
  for (const begins of [CLICK, RESTORE, [RESTORE, CLICK], [CLICK, RESTORE]]) for (const [seconds, then] of LIMIT) {
    const m = await silent(t, begins);
    m.pass(seconds);
    await then(m);
    if (then === opensStill) continue;
    // Words the chosen lead takes later come after whatever the time brought.
    m.pass(200);
    const { nativeSessions } = m.deps, { runtimeSessionId } = nativeSessions.snapshot('p');
    await nativeSessions.send('p', runtimeSessionId, { clientMessageId: 'm', text: 'words' }, 'owner');
    assert.deepEqual([m.sent, m.runs.length], [[['claude', 'words']], 3]);
  }
});

test('a slow conversation that opens within its 20 seconds still moves, and waiting for its turn to start takes nothing from them', async t => {
  const gate = createStartGate(), others = [1, 2].map(() => gate({ agent: 'codex' }));
  t.after(() => others.forEach(slot => slot.release()));
  const m = await silent(t, CLICK, { moving: true }, ({ deps }) => deps.nativeSessions.snapshot('p')?.state === 'starting');
  m.pass(60);
  assert.deepEqual(m.runs, []);
  others.forEach(slot => slot.release());
  await m.until(() => m.runs.length, 'its turn to start');
  m.pass(19);
  t.mock.timers.reset(); m.gate.resolve(); await m.start;
  assert.equal((await handedOver(m)).outcome, 'switched');
  assert.deepEqual([m.opened, m.left()], [[['codex', SAVED], ['claude', null]], null]);
});

test('a conversation that moves to no other lead keeps its own limits, also where the lead is changed back while it opens', async t => {
  for (const [chosen, begin, latest] of [[CODEX, m => m.resume('codex')], [CLAUDE, CLICK, CODEX]]) {
    const m = await silent(t, begin, { chosen, moving: true }), { nativeSessions } = m.deps;
    if (latest) assert.equal(m.r.choose(latest).ok, true);
    m.pass(60); m.gate.resolve(); await m.start; await nativeSessions.settled();
    assert.deepEqual([m.runs, nativeSessions.providerSessionId('p'), m.left()], [['codex starts'], SAVED, null]);
  }
});

const ALL = { claude: READY, codex: READY, agy: READY }, SEATS = { claude: CLAUDE, codex: CODEX, agy: AGY };

test('a saved conversation moves to the chosen lead in every direction, whoever opens it', async t => {
  for (const from of Object.keys(SEATS)) for (const to of Object.keys(SEATS)) for (const begin of [m => m.resume(to), RESTORE]) {
    if (from === to) continue;
    const m = await main(t, { found: ALL, chosen: SEATS[to], moving: true, restore: { terminal: true, codex: true, agent: from, threadId: SAVED } });
    await begin(m);
    const { outcome, fromAgent, toAgent } = await handedOver(m);
    assert.deepEqual([outcome, fromAgent, toAgent, m.opened], ['switched', from, to, [[from, SAVED], [to, null]]]);
  }
});

test('the window is told the owner’s latest choice while the conversation opens, and the move goes there', async t => {
  const gate = Promise.withResolvers(), m = await main(t, { found: ALL, chosen: CLAUDE, moving: true, gate: gate.promise }), start = m.resume('claude');
  await waitFor(() => m.opened.length, 'the saved conversation opens');
  const told = [CLAUDE, AGY, CODEX, CLAUDE, AGY].map(seat => { m.r.choose(seat); return [m.told(), m.deps.nativeSessions.leadMovesTo('p')]; });
  assert.deepEqual(told, ['claude', 'agy', null, 'claude', 'agy'].map(agent => [agent, agent]), 'none once it is changed back');
  gate.resolve(); await start;
  assert.equal((await handedOver(m)).toAgent, 'agy');
});

test('a program that fails or falls silent gives way to the latest choice, and to none where that is its own', async t => {
  const silence = await silent(t, CLICK, { found: ALL });
  silence.r.choose(AGY); silence.pass(20);
  await silence.until(() => silence.runs.length > 1, 'the silent program is given up'); await silence.start;
  assert.deepEqual([silence.opened, silence.left()], [[['codex', SAVED], ['agy', null]], 'codex']);
  t.mock.timers.reset();
  for (const [seat, opened] of [[AGY, [['codex', SAVED], ['agy', null]]], [CODEX, [['codex', SAVED]]]]) {
    const gate = Promise.withResolvers(), m = await main(t, { found: ALL, chosen: CLAUDE, gate: gate.promise, refuse: { codex: 'not signed in' } }), start = m.resume('claude');
    await waitFor(() => m.opened.length, 'the saved conversation opens');
    m.r.choose(seat); gate.resolve();
    if (seat === CODEX) await assert.rejects(start, /连接失败/); else await start;
    assert.deepEqual([m.opened, m.told()], [opened, null]);
  }
});

test('a lead changed back while its silent program ends opens the saved conversation again', async t => {
  const ends = Promise.withResolvers(), m = await silent(t, CLICK, { ends: ends.promise });
  m.pass(20); m.r.choose(CODEX); m.gate.resolve(); ends.resolve(); await m.start;
  assert.deepEqual([m.opened, m.left(), m.told()], [[['codex', SAVED], ['codex', SAVED]], null, null]);
});

// The lead is changed back while the program is silent: the seat's model reaches the pane, which opens the conversation in a second program.
async function openedAgain(t, begins, options) {
  const m = await silent(t, begins, { found: ALL, ...options });
  m.pass(10); m.r.choose(CODEX);
  void m.deps.nativeSessions.applyRouting('p', { ...CODEX, fast: false });
  await m.until(() => m.runs.length > 2, 'the conversation opens once more');
  assert.deepEqual(m.runs, ['codex starts', 'codex gone', 'codex starts']);
  return m;
}
const AGAIN = ['codex starts', 'codex gone', 'codex starts'];

test('a lead changed back and on again takes over 20 seconds after the last program start, whoever began it', async t => {
  for (const begins of [CLICK, RESTORE, [RESTORE, CLICK], [CLICK, RESTORE]]) for (const [to, seat] of [['claude', CLAUDE], ['agy', AGY]]) for (const inTime of [true, false]) {
    const m = await openedAgain(t, begins);
    m.r.choose(seat);
    m.pass(inTime ? 19.9 : 20);
    if (inTime) m.gate.resolve();
    await m.start;
    assert.deepEqual([m.runs, m.left()], inTime ? [AGAIN, null] : [[...AGAIN, 'codex gone', `${to} starts`], 'codex']);
    if (inTime) assert.ok(m.moves.length > 0);
    else assert.deepEqual([m.opened.at(-1), m.told(), m.deps.startupErrors.size], [[to, null], null, 0]);
  }
});

test('a lead chosen again once the 20 seconds are over takes over at once, and none while it stays changed back', async t => {
  const m = await openedAgain(t, CLICK);
  m.pass(30);
  assert.deepEqual(m.runs, AGAIN);
  m.r.choose(CLAUDE); m.pass(1); await m.start;
  assert.deepEqual([m.runs, m.left()], [[...AGAIN, 'codex gone', 'claude starts'], 'codex']);
});

test('the window’s Stop while the second program is silent ends it, and no other program starts', async t => {
  for (const channel of ['native:interrupt', 'native:stop']) {
    const m = await openedAgain(t, CLICK), { runtimeSessionId } = m.deps.nativeSessions.snapshot('p');
    m.r.choose(CLAUDE);
    const stopped = m.handlers.get(channel)('p', runtimeSessionId);
    await assert.rejects(m.start, /session_closed/);
    await stopped; m.pass(60);
    assert.deepEqual([m.runs, m.told()], [[...AGAIN, 'codex gone'], null], channel);
  }
});

test('the window’s Stop while the second silent program ends is taken as well', async t => {
  const ends = Promise.withResolvers();
  let ending = null;
  const m = await openedAgain(t, CLICK, { ends: { then: (...on) => Promise.resolve(ending).then(...on) } });
  const { runtimeSessionId } = m.deps.nativeSessions.snapshot('p');
  ending = ends.promise; m.r.choose(CLAUDE); m.pass(20);
  const stopped = m.handlers.get('native:stop')('p', runtimeSessionId); void Promise.resolve(stopped).catch(() => {});
  ends.resolve(); await stopped;
  await assert.rejects(m.start, /session_closed/);
  assert.deepEqual(m.runs, [...AGAIN, 'codex gone']);
});

test('the window’s Stop while the silent program ends is taken, and no other program starts', async t => {
  for (const channel of ['native:interrupt', 'native:stop']) {
    const ends = Promise.withResolvers(), m = await silent(t, CLICK, { ends: ends.promise }), { runtimeSessionId } = m.deps.nativeSessions.snapshot('p');
    const call = (...args) => m.handlers.get(channel)('p', ...args);
    m.pass(20);
    const stopped = call(runtimeSessionId); void Promise.resolve(stopped).catch(() => {});
    assert.equal(m.told(), null, 'what waits for the lead is the owner’s again');
    ends.resolve(); await stopped;
    await assert.rejects(m.start, /session_closed/);
    assert.deepEqual(m.runs, ['codex starts', 'codex gone']);
    await assert.rejects(async () => call(runtimeSessionId), 'one for a conversation long gone is still refused');
  }
});

const SSH = { kind: 'ssh', ssh: { host: 'server' } };
test('a program on a server has its 20 seconds after the sign-in', async t => {
  for (const [seconds, then] of LIMIT) {
    const pending = [{ host: 'server' }], m = await silent(t, m => { m.deps.sshAuth = { getPending: () => pending }; return m.resume('claude'); }, SSH);
    m.pass(20); m.pass(19.5); pending.length = 0;
    m.pass(1); m.pass(seconds);
    await then(m);
  }
});

test('the connection to the server takes nothing from the 20 seconds of its program', async t => {
  for (const [seconds, then] of LIMIT) {
    const ready = Promise.withResolvers(), m = await silent(t, CLICK, SSH);
    Object.assign(m.deps, { prepareAskpass() {}, createRemoteCodexProcess: () => ({}), RemoteConnection: class { ready = ready.promise; close() {} onExit() {} } });
    const channel = launchRemote(m.deps, { terminalId: 'p', projectId: 'p', agent: 'codex', kind: 'ssh', sessionId: 's' }, {});
    m.pass(100);
    ready.resolve({ cwd: '/srv', nativeAgent: 'codex' }); await channel;
    m.pass(seconds);
    await then(m);
  }
});

test('a pane closed while the silent program ends starts no other', async t => {
  const m = await silent(t, CLICK);
  m.pass(20); void m.deps.nativeSessions.forget('p');
  await assert.rejects(m.start, /session_closed/);
  assert.deepEqual(m.runs, ['codex starts', 'codex gone']);
});

test('a pane that saved no conversation still continues the newest of its lead', async t => {
  const m = await main(t, { restore: { terminal: true, codex: true } });
  await m.resume('claude');
  assert.deepEqual(m.opened, [['claude', NEWEST]]);
});

test('the startup restore leaves a saved conversation on its own program, and moves it only to a lead the owner chose', async t => {
  for (const [chosen, moved, nativeTransport] of [[undefined, 0, 'codex-app-server'], [CLAUDE, 1, 'codex-app-server'], [CLAUDE, 1]]) {
    const m = await main(t, { chosen, restore: { terminal: true, codex: true, threadId: SAVED, ...(nativeTransport && { nativeTransport }) } });
    await m.deps.restoreTerminal('p');
    assert.deepEqual([m.opened, m.moves.length], [[['codex', SAVED]], moved]);
  }
});

test('the routing says which programs are still looked for and whether that may change the lead, until each first look ends', async t => {
  const m = await main(t, { found: { codex: READY }, restore: null });
  const told = () => { const { leadAgent, leadPending, looking } = m.info(); return [leadAgent, leadPending, looking]; };
  assert.deepEqual(told(), ['codex', true, ['claude']]);
  const before = m.r.told;
  m.looks.codex.resolve(); await m.looks.codex.promise;
  assert.deepEqual([told(), m.r.told], [['codex', true, ['claude']], before], 'a program that was there already is no news');
  m.looks.claude.resolve(); await m.looks.claude.promise;
  assert.deepEqual([told(), m.r.told], [['codex', undefined, undefined], before + 1], 'the window hears that it was not found');
});

test('nothing waits where both programs are known, where Claude Code leads anyway or where the owner chose the lead', async t => {
  for (const [found, chosen, looking] of [[{ claude: READY, codex: READY }, undefined, undefined], [{ claude: READY }, undefined, ['codex']],
    [{ codex: READY }, CODEX, ['claude']]]) {
    const m = await main(t, { found, chosen });
    assert.deepEqual([m.info().leadPending, m.info().looking], [undefined, looking]);
  }
});

test('a saved conversation that runs as Claude Code is found is no lead to move', async t => {
  const m = await main(t, { found: { codex: READY } }), { store } = m;
  store.launch(m.project, false, 's', { agent: 'codex', started: true });
  t.after(() => store.endSession('p', 's'));
  assert.equal(store.sessionSnapshot('p', 's').configuredLead, null);
});
