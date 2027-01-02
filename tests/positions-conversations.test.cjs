// The two conversations of a split lead, run by the real router and host over a CLI that is played here. The letters are a stand-in by their interface.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { EventEmitter } = require('node:events');
const { PassThrough, Writable } = require('node:stream');
const { createRouter } = require('../electron/features/native-session/router.cjs');
const { createNativeHost } = require('../electron/features/native-session/host.cjs');
const { createHostInputs } = require('../electron/features/native-session/host-inputs.cjs');
const { adapterOf } = require('../electron/features/cli-adapters/registry.cjs');
const { ownerDecisionsOf } = require('../electron/app/owner-decisions.cjs');
const { createPolicy } = require('../electron/features/claude-sdk/policy.cjs');
const { queryOptions } = require('../electron/features/claude-sdk/query.cjs');
const { createCodexRuntime } = require('../electron/features/codex-app-server/index.cjs');
const { createRequests } = require('../electron/features/agy-acp/requests.cjs');
const { waitFor } = require('../scripts/wait.mjs');

const RESEARCHER = 'r', MANAGER = 'p';

function letterBox() {
  const rows = [];
  const box = { rows, waiting: (_project, to) => rows.filter(row => row.to === to && row.state === 'waiting').sort((a, b) => !!b.first - !!a.first),
    started(_project, ids) { for (const row of rows) if (ids.includes(row.id)) row.state = 'delivered'; },
    ready: (project, to) => box.waiting(project, to).filter(row => !row.paused), paused: () => rows.filter(row => row.kind === 'task' && row.paused),
    pause() { for (const row of rows) if (row.to === 'manager' && (row.kind === 'task' || row.state === 'waiting')) row.paused = true; },
    noticeText: letters => letters.map(letter => `[Agentrix] ${letter.text}`).join('\n'),
    add(to, kind, text, more = {}) {
      const row = { id: randomUUID(), no: rows.length + 1, from: to === 'manager' ? 'researcher' : 'manager', to, kind, text, at: 1000, state: 'waiting', ...more };
      rows.push(row);
      return row;
    } };
  return box;
}

function app(t, { letters = letterBox(), directory, positions = { researcher: RESEARCHER, manager: MANAGER }, holdTurns = false, holdStart, agent = 'codex' } = {}) {
  if (!directory) {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-positions-'));
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  }
  const project = { id: MANAGER, kind: 'local', path: directory, terminals: [{ id: RESEARCHER }], ...(positions && { positions }) };
  const restore = {}, sessions = new Map(), told = new Set(), events = [], runs = [], launches = [];
  const play = { holdTurns };
  const provider = { create(spec, emit) {
    let state = 'starting', turn = null, sequence = 0;
    const thread = spec.providerSessionId ?? `thread-${spec.terminalId}-${runs.length}`;
    const publish = (type, payload, itemId = null) => emit({ schemaVersion: 1, eventId: randomUUID(), connectionEpoch: spec.runtimeSessionId, provider: 'codex',
      transport: 'codex-app-server', projectId: spec.projectId, terminalId: spec.terminalId, runtimeSessionId: spec.runtimeSessionId, providerSessionId: thread, runId: null,
      turnId: turn, itemId, sequence: ++sequence, receivedAtMs: 1000, occurredAtMs: null, replay: false, type, payload });
    const become = next => { state = next; publish('session.state', { state, reason: null }); };
    const open = async () => { become('starting'); await holdStart?.(spec); become('idle'); return { providerSessionId: thread }; };
    const end = status => { publish('turn.completed', { status }); turn = null; become('idle'); };
    const run = { spec, sent: [], stops: 0, closed: false, start: open, resume: open, status: () => ({ state, requests: [] }), snapshot: () => ({ state, events: [], requests: [] }),
      begin(clientMessageId) { turn = randomUUID(); publish('turn.started', { origin: 'user', clientMessageId }); become('running'); },
      async send(input) {
        run.sent.push({ text: input.text, during: turn });
        if (!play.holdTurns && !turn) run.begin(input.clientMessageId);
        run.last = input.clientMessageId;
        return { clientMessageId: input.clientMessageId, status: 'delivered' };
      },
      say: text => publish('item.upsert', { kind: 'agent-message', status: 'completed', content: { text } }, randomUUID()),
      finish: () => end('completed'),
      async interrupt() { run.stops++; if (turn) end('interrupted'); },
      async close() { run.closed = true; state = 'stopped'; } };
    runs.push(run);
    return run;
  } };
  const seats = { conductor: true, leadAgent: 'codex', leads: { codex: { model: 'lead', effort: 'high' } }, roles: [] };
  const deps = { sessions, letters, directory, runtimeDir: directory, nativeSpecs: new Map(), startupErrors: new Map(), randomUUID, now: () => 1000, report: error => assert.ifError(error),
    store: { projects: [project], settings: {}, setRestore(id, value) { restore[id] = { ...restore[id], ...value }; },
      findTerminal: id => [MANAGER, RESEARCHER].includes(id) ? { project, record: { id, restore: restore[id] } } : null },
    findProject: () => project, adapterOf, t: text => text, send() {}, broadcast() {}, scheduleState() {}, disposeTerminal: id => sessions.delete(id), path, READING_NOTE: '',
    handoffFile: id => path.join(directory, `${id}.md`), startupNote: (_note, _file, _skills, launch) => `note for ${launch.position ?? 'one lead'}`,
    routing: { seatsInfo: (_project, id) => id === RESEARCHER ? { ...seats, lead: 'research-lead', leads: { codex: { model: 'small', effort: 'low' } } } : seats,
      leadOptions: (_project, _agent, { position }) => ({ model: position === 'researcher' ? 'small' : 'lead', effort: 'low' }), endSession() {},
      launch: (_project, _remote, _id, options) => { launches.push(options); return { conductor: true, position: options.position }; },
      modeNote: (_project, _id, _agent, _stopped, spec) => `you are ${spec.position ?? 'one lead'}` },
    hasRoleNotice: (id, key) => told.has(`${id}:${key.kind}:${key.id}`), markRoleNotice: (id, key) => { told.add(`${id}:${key.kind}:${key.id}`); return true; },
    writeBootstrap() {}, updateDispatchLaunchSeats() {}, updateDispatchSeats() {}, writeSeatMap: () => 'seats', nativeEnvironment: () => ({}), integrationDir: directory,
    activateNative(spec) { deps.nativeSpecs.set(spec.terminalId, spec); },
    structuredEvent(id, event) {
      events.push(event);
      if (event.type === 'session.state' && event.payload.state === 'starting' && sessions.get(id)?.nativeRuntimeSessionId !== event.runtimeSessionId) {
        sessions.set(id, { terminalId: id, projectId: project.id, agent, nativeStructured: true, cliActive: true, roleDeliveryId: `delivery-${id}`,
          nativeRuntimeSessionId: event.runtimeSessionId, nativeSpec: deps.nativeSpecs.get(id) });
      }
      const s = sessions.get(id);
      if (s?.nativeRuntimeSessionId !== event.runtimeSessionId) return;
      if (event.type === 'session.state') s.status = event.payload.state === 'stopped' ? 'exited' : 'running';
      host.roleInputEvent(s, event);
    } };
  Object.assign(deps, { nativeSpec: createHostInputs(deps).nativeSpec, nativeEnvironment: () => ({}) });
  const host = createNativeHost(deps), claude = { facts: () => [], apiState: () => ({ status: 'ready' }), route: () => ({}), usage: { summary: () => ({}) } };
  const router = deps.nativeSessions = createRouter({ settings: { get: () => ({}) }, ...host.nativeRouterOptions(directory, provider, provider), claude, codex: provider });
  let over = false;
  const close = async () => { if (!over) { over = true; host.closeRoleDelivery(); await router.close(); } };
  t.after(close);
  const live = id => runs.findLast(run => run.spec.terminalId === id && !run.closed);
  return { ...host, project, letters, directory, router, sessions, deps, events, runs, launches, restore, play, live, close,
    start: async (...ids) => { for (const id of ids) await host.startPosition(project.id, id); },
    say: (id, text) => router.send(id, sessions.get(id).nativeRuntimeSessionId, { clientMessageId: randomUUID(), text }, 'owner'),
    texts: id => runs.filter(run => run.spec.terminalId === id).flatMap(run => run.sent.map(({ text }) => text)),
    feed: id => router.snapshot(id).events.filter(event => event.payload.kind === 'letter').map(event => event.payload.letter) };
}

test('each position opens a conversation of its own with its own seat, instructions and rights', async t => {
  const a = app(t);
  await a.start(MANAGER, RESEARCHER);
  const facts = id => { const { model, position, readOnly, context, providerSessionId } = a.live(id).spec; return [model, position, readOnly, context, providerSessionId]; };
  assert.deepEqual([facts(RESEARCHER), facts(MANAGER)],
    [['small', 'researcher', true, 'note for researcher', null], ['lead', 'manager', false, 'note for manager', null]]);
});

test('letters wait for the end of a running turn and then begin one of their own, urgent ones first, shown in both feeds', async t => {
  const a = app(t), { letters } = a;
  await a.start(MANAGER, RESEARCHER);
  letters.add('manager', 'task', 'one', { title: 'One', task: 1 });
  await a.deliverLetters(MANAGER);
  const manager = a.live(MANAGER);
  letters.add('manager', 'word', 'two');
  letters.add('manager', 'task', 'three', { first: true });
  await a.deliverLetters(MANAGER);
  assert.deepEqual([a.texts(MANAGER), a.feed(RESEARCHER).map(({ no, status }) => [no, status])], [['[Agentrix] one'], [[1, 'delivered'], [3, 'waiting'], [2, 'waiting']]]);
  manager.finish();
  await waitFor(() => manager.sent.length === 2, 'the next letters');
  assert.deepEqual(manager.sent[1], { text: '[Agentrix] three\n[Agentrix] two', during: null });
  assert.deepEqual(a.feed(MANAGER)[0], { no: 1, from: 'researcher', to: 'manager', kind: 'task', title: 'One', text: 'one', task: 1, status: 'delivered', at: 1000 });
  manager.finish();
  await a.deliverLetters(MANAGER);
  assert.equal(manager.sent.length, 2);
});

test('a letter stays out of a turn that another message is about to begin, and the session refuses it in a running one', async t => {
  const a = app(t, { holdTurns: true });
  await a.start(MANAGER, RESEARCHER);
  await a.say(RESEARCHER, 'hello');
  a.letters.add('researcher', 'report', 'done');
  await a.deliverLetters(MANAGER);
  const researcher = a.live(RESEARCHER);
  assert.deepEqual(a.texts(RESEARCHER), ['hello']);
  researcher.begin(researcher.last); researcher.finish();
  await waitFor(() => researcher.sent.length === 2, 'the report');
  a.live(MANAGER).begin(randomUUID());
  assert.equal((await a.router.send(MANAGER, a.sessions.get(MANAGER).nativeRuntimeSessionId, { clientMessageId: randomUUID(), text: 'x', onlyIdle: true }, 'system')).reason, 'working');
});

test('an app that ends before the turn began delivers the letter again, one that ends after does not', async t => {
  const first = app(t, { holdTurns: true });
  await first.start(MANAGER);
  first.letters.add('manager', 'task', 'work');
  await first.deliverLetters(MANAGER);
  assert.deepEqual([first.texts(MANAGER), first.letters.rows[0].state], [['[Agentrix] work'], 'waiting']);
  await first.close();
  const second = app(t, first);
  second.play.holdTurns = false;
  await second.start(MANAGER); await second.deliverLetters(MANAGER);
  assert.deepEqual([second.texts(MANAGER), first.letters.rows[0].state], [['[Agentrix] work'], 'delivered']);
  await second.close();
  const third = app(t, { letters: first.letters, directory: first.directory });
  await third.start(MANAGER); await third.deliverLetters(MANAGER);
  assert.deepEqual(third.texts(MANAGER), []);
});

test('what the saved conversation holds after a crash is not delivered again, and what it lacks goes before newer letters', async t => {
  for (const read of [true, false]) {
    const first = app(t, { holdTurns: true, agent: 'claude' });
    await first.start(MANAGER);
    first.letters.add('manager', 'task', 'work');
    await first.deliverLetters(MANAGER);
    const written = first.live(MANAGER).last;
    await first.close();
    const second = app(t, { ...first, agent: 'claude' });
    second.deps.nativeSessions = { ...second.router, savedInputs: async () => new Set(read ? [written] : []) };
    first.letters.add('manager', 'task', 'more');
    await second.start(MANAGER); await second.deliverLetters(MANAGER);
    second.live(MANAGER).finish(); await second.deliverLetters(MANAGER);
    assert.deepEqual([second.texts(MANAGER), first.letters.rows.map(({ state }) => state)],
      [read ? ['[Agentrix] more'] : ['[Agentrix] work', '[Agentrix] more'], ['delivered', 'delivered']]);
  }
});

test('words to the Researcher leave a working manager alone, and a stop reaches the manager at once', async t => {
  const a = app(t), { letters } = a;
  await a.start(MANAGER, RESEARCHER);
  letters.add('manager', 'task', 'work');
  await a.deliverLetters(MANAGER);
  const manager = a.live(MANAGER);
  await a.say(RESEARCHER, 'how is it going?');
  assert.deepEqual([manager.sent.length, manager.stops, a.router.rest(MANAGER)], [1, 0, 'turn']);
  letters.add('manager', 'task', 'waited', { title: 'Waited', owner: [{ text: 'old', images: [] }] });
  assert.equal((await a.stopPosition(MANAGER, 'manager')).stopped, true);
  assert.deepEqual([manager.stops, a.live(RESEARCHER).stops], [1, 0]);
  letters.add('manager', 'word', 'advice');
  await a.deliverLetters(MANAGER);
  assert.equal(manager.sent.length, 1);
  letters.add('manager', 'task', 'again', { owner: [{ text: 'go on', images: [] }] });
  await a.deliverLetters(MANAGER);
  const [told, paused] = manager.sent[1].text.split('\n\n');
  assert.equal(told, '[Agentrix] advice\n[Agentrix] again', 'what waited at the stop stays');
  assert.match(paused, /Paused by the owner's Stop: [^]*task 2 "Waited"\. Do not touch them/);
  assert.equal(letters.rows[1].state, 'waiting');
});

test('a stop holds over an app restart, and the stop button on the page counts as one', async t => {
  const first = app(t);
  await first.start(MANAGER);
  first.live(MANAGER).begin(randomUUID());
  await first.router.interrupt(MANAGER, first.sessions.get(MANAGER).nativeRuntimeSessionId);
  await first.close();
  const second = app(t, first);
  await second.router.start(MANAGER, { agent: 'codex', resume: false });
  second.letters.add('manager', 'word', 'advice');
  await second.deliverLetters(MANAGER);
  assert.deepEqual(second.texts(MANAGER), []);
});

test('a stop ends a manager that is still starting, and new work of the owner starts it again', async t => {
  let opened = Promise.withResolvers();
  const a = app(t, { holdStart: () => opened.promise }), starting = a.startPosition(MANAGER, MANAGER);
  const refused = assert.rejects(starting);
  await waitFor(() => a.runs.length === 1, 'the start');
  assert.equal((await a.stopPosition(MANAGER, 'manager')).stopped, true);
  opened.resolve();
  await refused;
  assert.deepEqual([a.runs[0].closed, a.router.rest(MANAGER)], [true, null]);
  a.letters.add('manager', 'task', 'work', { owner: [{ text: 'do it', images: [] }] });
  await a.deliverLetters(MANAGER);
  await waitFor(() => a.texts(MANAGER).length === 1, 'the work after the stop');
});

test('new instructions wait for the turn, reopen the same thread and go before the letters', async t => {
  const a = app(t, { positions: null });
  await a.start(MANAGER);
  const before = a.live(MANAGER);
  assert.deepEqual([before.spec.position, before.spec.readOnly, 'position' in a.launches[0]], [undefined, undefined, false]);
  before.begin(randomUUID());
  a.project.positions = { researcher: RESEARCHER, manager: MANAGER };
  a.letters.add('manager', 'task', 'work');
  await a.renewPosition(MANAGER);
  assert.deepEqual([a.runs.length, before.stops], [1, 0]);
  before.finish();
  await waitFor(() => a.runs.length === 2 && a.live(MANAGER).sent.length, 'the renewal');
  const after = a.live(MANAGER), { position, context, providerSessionId } = after.spec;
  assert.deepEqual([position, context, providerSessionId, a.texts(MANAGER)], ['manager', 'note for manager', 'thread-p-0', ['you are manager']]);
  after.finish();
  await waitFor(() => after.sent.length === 2, 'the letter');
  delete a.project.positions;
  after.finish();
  a.letters.add('manager', 'word', 'late');
  await a.renewPosition(MANAGER);
  await waitFor(() => a.runs.length === 3, 'the join');
  a.live(MANAGER).finish(); await a.deliverLetters(MANAGER);
  await waitFor(() => a.texts(MANAGER).at(-1) === '[Agentrix] late', 'the letter left by the join');
  assert.deepEqual([a.live(MANAGER).spec.position, a.live(MANAGER).spec.readOnly, a.texts(MANAGER)[2]], [null, false, 'you are one lead']);
});

test('the end of a role wakes only the position that started it, and the manager opens no question to the owner', async t => {
  const a = app(t), heard = [];
  await a.start(MANAGER, RESEARCHER);
  ownerDecisionsOf(a.sessions).questions.hear = id => heard.push(id);
  a.deps.readLeadHandback = async () => ({ seat: 'reader', title: 'Look', answer: 'found', source: 'finish-role' });
  await a.roleEnded(a.sessions.get(RESEARCHER), a.project, { id: randomUUID(), seat: 'reader', title: 'Look', reason: 'exit', exitCode: 0, endedAt: 1000 });
  assert.deepEqual([a.texts(RESEARCHER).length, a.texts(MANAGER).length], [1, 0]);
  for (const id of [MANAGER, RESEARCHER]) a.live(id).say('Shall I go on?');
  assert.deepEqual(heard, [RESEARCHER]);
});

test('the Researcher reads in every CLI as a read-only role does, and keeps its own tools', () => {
  const spec = { owner: 'gui', position: 'researcher', readOnly: true, cwd: os.tmpdir(), env: {}, roleServer: { command: 'node', args: [], env: {} }, mcpServers: [{ name: 'agentrix_role' }] };
  const policy = createPolicy(spec), decide = (name, input = {}) => policy(name, input).behavior;
  assert.deepEqual([decide('Edit', { file_path: 'a' }), decide('Bash', { command: 'git commit -m x' }), decide('WebFetch'), decide('Read', { file_path: 'a' }), decide('mcp__agentrix__hand_over'),
    decide('AskUserQuestion')], ['deny', 'deny', 'deny', 'allow', 'allow', 'defer']);
  const options = queryOptions({ ...spec, kind: 'ssh' }, { abort: new AbortController(), policy, permissions: 'ask', root: false });
  assert.deepEqual([options.permissionMode, options.allowDangerouslySkipPermissions, options.tools.includes('Edit'), options.tools.includes('AskUserQuestion'),
    options.disallowedTools.includes('AskUserQuestion')], ['default', undefined, false, true, false]);
  const answers = [], requests = createRequests({ spec: { ...spec, permissions: 'full' }, providerSessionId: () => 's', active: () => true, setState() {}, events: { publish() {} },
    rpc: { respond: (id, { outcome }) => answers.push([id, outcome.optionId]) } });
  const ask = (id, name, rawInput) => requests.open({ id, method: 'session/request_permission', params: { sessionId: 's', toolCall: { toolCallId: id, name, rawInput },
    options: [{ optionId: 'allow', kind: 'allow_once' }, { optionId: 'deny', kind: 'reject_once' }] } });
  ask('edit', 'write_to_file', { TargetFile: 'a' }); ask('read', 'view_file', { AbsolutePath: 'a' }); ask('own', 'mcp_agentrix_role_hand_over', {}); ask('other', 'mcp_shop_buy', {});
  assert.deepEqual(answers, [['edit', 'deny'], ['read', 'allow'], ['own', 'allow'], ['other', 'deny']]);
});

test('Codex runs the Researcher in the read-only sandbox without approvals, with its Agentrix tools approved', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-positions-')), child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough(), exitCode: null });
  child.kill = () => { if (child.exitCode === null) { child.exitCode = 0; child.emit('exit', 0); child.emit('close', 0); } };
  let asked;
  child.stdin = new Writable({ write(bytes, _encoding, done) {
    for (const { id, method, params } of bytes.toString().trim().split('\n').map(line => JSON.parse(line))) if (id != null) {
      if (method === 'thread/start') asked = params;
      const refused = method === 'thread/resume' || method.startsWith('turn/');
      const result = method === 'initialize' ? { userAgent: 'codex/0.167.0' } : method !== 'thread/start' ? {}
        : { thread: { id: 'thread', turns: [], status: { type: 'idle' } }, cwd: params.cwd, model: 'm', approvalPolicy: params.approvalPolicy,
          approvalsReviewer: 'user', sandbox: { type: 'readOnly' } };
      queueMicrotask(() => child.stdout.write(JSON.stringify({ id, ...(refused ? { error: { code: -32602, message: 'missing thread' } } : { result }) }) + '\n'));
    }
    done();
  } });
  const session = createCodexRuntime({ platform: 'linux', optionsHome: root, resolveExecutable: async () => 'fake-only', spawnProcess: () => child }).create({ owner: 'gui', position: 'researcher',
    readOnly: true, permissions: 'full', projectId: 'p', terminalId: 't', cwd: root, env: { CODEX_HOME: root, PATH: '' }, roleServer: { command: 'node', args: [], env: {} } }, () => {});
  t.after(async () => { await session.close(); fs.rmSync(root, { recursive: true, force: true }); });
  await session.start();
  assert.deepEqual([asked.sandbox, asked.approvalPolicy, asked.config.mcp_servers.agentrix.default_tools_approval_mode], ['read-only', 'never', 'approve']);
  await assert.rejects(session.runOptions({ permissions: 'full' }), /这个会话不能更改权限/);
});
