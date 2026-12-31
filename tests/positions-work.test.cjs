// What the Engineering Manager works on, as the page gets it (project.work): which task a member run belongs to, and that each part counts once.
// Letters, the control channel, the start tools with their signed run list, and the pane's board are the app's own; no CLI runs.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { createManagerWork } = require('../electron/app/manager-work.cjs');
const { createPublicState, createStateBroadcaster } = require('../electron/app/public-state.cjs');
const { createCutOffs } = require('../electron/features/native-session/cut-off.cjs');
const { createLetters, createLetterDesk } = require('../electron/features/native-session/letters.cjs');
const { AgentCalls } = require('../electron/features/agents/agent-calls.cjs');
const { createDispatchControl } = require('../electron/features/agents/dispatch-control.cjs');
const { resolveRegistration } = require('../electron/features/agents/dispatch-registration.cjs');
const { updateBootstrapMode, updateDispatchSeats } = require('../electron/features/terminal-events/bootstrap-file.cjs');
const { writeLeadTurn } = require('../electron/features/agents/lead-runs.cjs');
const { createRoleTools } = require('../integration/role-tools.cjs');

const WORDS = [{ text: 'Make it dark.', images: [] }];

async function team(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-work-'))), bootstrap = path.join(root, 'p.json');
  const project = { id: 'p', name: 'p', kind: 'local', path: path.join(root, 'project'), positions: { researcher: 'talk', manager: 'p' }, terminals: [{ id: 'talk' }] };
  fs.mkdirSync(project.path);
  const h = { root, project, reports: [], records: new Map(), receipts: new Map(), broadcasts: 0, clock: 1000 };
  const now = () => ++h.clock;
  const session = { terminalId: 'p', agent: 'claude', cliActive: true, sessionKey: randomUUID(), controlCapability: randomUUID(), bootstrapFile: bootstrap,
    actions: { current: () => null }, promptQueue: { list: () => [] } };
  // One start of the app on the same folder: a new board, and letters and work read from the disk.
  h.open = () => {
    session.calls?.dispose();
    session.calls = new AgentCalls({ terminalId: 'p', dispatchAlive: () => true });
    const sessions = new Map([['p', session]]), store = { projects: [project], settings: {},
      findTerminal: id => ['talk', 'p'].includes(id) ? { project, record: project } : null };
    h.host = { sessions, store, app: { getVersion: () => 'test' }, t: text => text, getBranch: () => '', localShell: () => ({ kind: 'bash' }), startupErrors: new Map(), dispatchedOnly: () => null,
      report: error => h.reports.push(error.message), broadcast: () => { h.broadcasts++; h.onBroadcast?.(); },
      readRunView: async (_project, id) => ({ view: h.records.get(id) ?? null }), readRoleReceipt: async (_cwd, id) => h.receipts.get(id) ?? null };
    h.host.managerWork = createManagerWork(h.host, { folder: path.join(root, 'work'), now });
    h.letters = h.host.letters = h.host.managerWork.hearLetters(createLetters({ folder: path.join(root, 'letters'), now }));
    h.publicState = createPublicState(h.host).publicState;
  };
  // Resolves with the given number of further broadcasts.
  h.told = count => new Promise(resolve => { h.onBroadcast = () => { if (--count === 0) resolve(); }; });
  h.open();
  const deps = { get sessions() { return h.host.sessions; }, get store() { return h.host.store; }, locateTeam: async () => ({ status: 'outside_git' }),
    routing: { seatsInfo: () => ({ conductor: true, roles: [{ id: 'developer', enabled: true }] }) } };
  const control = createDispatchControl({ letters: () => createLetterDesk({ letters: h.letters, deliverLetters() {}, stopPosition() {} }),
    resolveRun: registration => resolveRegistration(deps, registration) });
  t.after(async () => { session.calls.dispose(); await control.close(); await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  const { address } = await control.listen();
  fs.writeFileSync(bootstrap, JSON.stringify({ projectId: 'p', projectPath: project.path, sessionKey: session.sessionKey, controlAddress: address,
    controlCapability: session.controlCapability }), { mode: 0o600 });
  updateBootstrapMode(bootstrap, true);
  updateDispatchSeats(bootstrap, { orchestrator: { model: 'opus', effort: 'high' }, developer: { model: 'gpt-6.2-sol', effort: 'high' }, tester: { model: 'gpt-6.2-sol', effort: 'high' } });
  writeLeadTurn(bootstrap, { spec: { terminalId: 'p', sessionKey: session.sessionKey, position: 'manager' }, leadTurn: null });
  const { tools } = createRoleTools({ env: { AGENTRIX_BOOTSTRAP: bootstrap }, cwd: project.path, tempRoot: root, projectFacts: () => '',
    async engine(_args, { beforeLaunch, onEvent }) {
      if (!beforeLaunch) return 0;
      const id = randomUUID();
      await beforeLaunch(id);
      onEvent({ v: 1, type: 'dispatch.detached', id });
      return 0;
    } });
  const event = (type, id, more) => assert.equal(session.calls.dispatch({ type: `dispatch-${type}`, id, agent: 'codex', cwd: project.path, ...more }), true, type);
  h.board = session;
  h.declare = (id, more) => event('declared', id, { seat: 'developer', role: '执行', title: 'Build', requested: {}, at: now(), ...more });
  h.begin = (id, more) => event('start', id, { seat: 'developer', role: '执行', title: 'Build', model: 'gpt-6.2-sol', sessionId: `s-${id}`, startedAt: h.clock, ...more });
  h.end = (id, more) => event('end', id, { model: 'gpt-6.2-sol', reason: 'exit', exitCode: 0, outputTokens: null, activeMs: null, endedAt: now(), ...more });
  h.run = (id = randomUUID(), more) => { h.declare(id, more); h.begin(id, more); return id; };
  h.start = async args => (await tools.start_role({ seat: 'developer', title: 'Build', brief: 'Do it.', allow: [`src/${now()}.js`], ...args })).id;
  h.hand = title => { const { id, no } = h.letters.add('p', { from: 'researcher', to: 'manager', kind: 'task', title, owner: WORDS }); h.letters.started('p', [id]); return no; };
  h.report = (task, result, text = 'Built.') => h.letters.add('p', { from: 'manager', to: 'researcher', task, text,
    ...(['done', 'failed'].includes(result) ? { kind: 'report', result } : { kind: result }) });
  h.work = () => h.publicState().projects[0].work;
  // Each task with its state and its parts' runs and states.
  h.seen = () => h.work().tasks.map(({ no, state, parts }) => [no, state, ...parts.map(part => [part.runId, part.state])]);
  return h;
}

test('a run belongs to the task named, else the only open one; with several the manager is asked, and the link outlives a restart', async t => {
  const h = await team(t);
  const loose = h.run(await h.start());
  const one = h.hand('Dark login'), first = h.run(await h.start()), withWords = h.run(await h.start({ brief: undefined, ownerMessage: true }));
  const two = h.hand('Footer');
  await assert.rejects(h.start(), /Several tasks are open: 1, 2\. Name one with ownerTask/);
  await assert.rejects(h.start({ ownerTask: 7 }), /There is no task 7/);
  const named = await h.start({ ownerTask: two });
  h.declare(named);
  assert.deepEqual(h.seen(), [[null, 'working', [loose, 'working']], [one, 'working', [first, 'working'], [withWords, 'working']], [two, 'working', [named, 'waiting']]]);
  h.begin(named);
  for (const id of [loose, first, withWords]) h.end(id);
  h.end(named, { reason: 'error', exitCode: 1 });
  h.report(one, 'done');
  h.report(two, 'question', 'Which blue?');
  const before = h.work();
  assert.deepEqual(before.tasks.map(({ no, title, state, last, parts }) => [no, title, state, last?.text ?? null, ...parts.map(part => part.state)]),
    [[null, '', 'done', null, 'done'], [one, 'Dark login', 'done', 'Built.', 'done', 'done'], [two, 'Footer', 'question', 'Which blue?', 'failed']]);
  for (const task of before.tasks) assert.ok(task.at <= task.since && task.parts.every(part => part.startedAt < part.endedAt), JSON.stringify(task));
  h.open();
  assert.deepEqual(h.work(), before);
  assert.deepEqual(h.reports, []);
});

test('a part that is continued or repeated counts once under its task, and a check is a part of its own', async t => {
  const h = await team(t), one = h.hand('Dark login'), taskId = randomUUID();
  const first = h.run(await h.start(), { taskId });
  h.end(first, { reason: 'killed', stoppedBy: 'owner' });
  assert.deepEqual(h.seen(), [[one, 'working', [first, 'stopped']]]);
  // The app lets the ended run go on: the manager started nothing, so no number comes with it.
  const continued = h.run(undefined, { sessionId: `s-${first}`, taskId, resumed: true });
  assert.deepEqual(h.seen(), [[one, 'working', [continued, 'working']]]);
  h.end(continued, { reason: 'error', exitCode: 1 });
  h.report(one, 'done');
  const repeated = h.run(await h.start(), { taskId });
  assert.deepEqual(h.seen(), [[one, 'done', [repeated, 'working']]], 'no task is under way, so it has that of the run it repeats');
  h.end(repeated, { reason: 'error', exitCode: 1 });
  const again = h.run(await h.start(), { taskId }), check = h.run(await h.start({ seat: 'tester', readOnly: true, allow: [] }), { taskId, seat: 'tester', role: '审查' });
  assert.deepEqual(h.seen(), [[one, 'done', [again, 'working'], [check, 'working']]]);
  // A start that never became a run is none.
  const never = await h.start();
  h.declare(never);
  h.end(never, { reason: 'unconfirmed', exitCode: 1 });
  assert.deepEqual(h.seen(), [[one, 'done', [again, 'working'], [check, 'working']]]);
});

test('a member ended with its stopped manager reads as stopped, also one that never began or whose helper was lost', async t => {
  const h = await team(t), one = h.hand('Dark login'), cutOffs = createCutOffs({ report: assert.fail }), ids = [h.run(await h.start()), await h.start()];
  h.declare(ids[1]);
  ids.forEach((id, index) => {
    cutOffs.add('p', { id, title: 'Build', seat: 'developer' });
    h.end(id, cutOffs.endOf('p', { reason: ['lost', 'unconfirmed'][index], detail: 'gone', exitCode: 1, id }));
  });
  assert.deepEqual(h.seen(), [[one, 'working', ...ids.map(id => [id, 'stopped'])]]);
});

test('the page hears of the work only when it changed, and gets none with one lead', async t => {
  const h = await team(t), sent = [];
  const states = createStateBroadcaster({ send: (_channel, state) => { sent.push(JSON.stringify(state)); }, publicState: h.publicState, delta: true });
  t.after(() => states.dispose());
  h.hand('Dark login');
  const id = h.run(await h.start());
  states.flush();
  h.board.calls.dispatch({ type: 'dispatch-rate', id, outputTokens: 10, activeMs: 10 });
  h.board.calls.dispatch({ type: 'dispatch-routing', id, model: 'gpt-6.2-sol', effort: 'low', fast: false });
  states.flush();
  assert.equal(sent.slice(1).some(state => state.includes('"work"')), false);
  h.end(id);
  states.flush();
  assert.match(sent.at(-1), /"work":\{"tasks"/);
  const told = h.broadcasts;
  h.report(1, 'done');
  assert.equal(h.broadcasts, told + 1);
  delete h.project.positions;
  assert.equal(h.work(), null);
});

test('after a restart a run that ended meanwhile is shown as its record says, one nobody knows as stopped', async t => {
  const h = await team(t), one = h.hand('Dark login'), ended = h.run(await h.start()), unknown = h.run(await h.start()), left = h.run(await h.start());
  h.work();
  h.records.set(ended, { state: 'done', endedAt: 5000 });
  h.receipts.set(left, { endedAt: 6000, ended: { reason: 'restart-interrupted', exitCode: null } });
  h.open();
  const looked = h.told(3);
  assert.deepEqual(h.seen(), [[one, 'working', [ended, 'working'], [unknown, 'working'], [left, 'working']]]);
  await looked;
  assert.deepEqual(h.seen(), [[one, 'working', [ended, 'done'], [unknown, 'stopped'], [left, 'failed']]]);
});

test('the ten newest finished tasks stay, a removed project leaves no file, and letters that cannot be read are told once', async t => {
  const h = await team(t), file = path.join(h.root, 'work', 'work-p.json');
  for (let no = 1; no <= 12; no++) { h.hand(`Task ${no}`); h.report(no, 'done'); }
  h.hand('Open');
  h.run(await h.start());
  assert.deepEqual(h.work().tasks.map(({ no }) => no), [3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13]);
  const { timedTasks } = h.letters;
  h.letters.timedTasks = () => { throw new Error('locked'); };
  h.hand('Later');
  h.work();
  h.work();
  assert.deepEqual(h.reports, ['locked']);
  h.letters.timedTasks = timedTasks;
  assert.equal(h.work().tasks.at(-1).title, 'Later');
  assert.ok(fs.existsSync(file));
  h.letters.remove('p');
  assert.equal(fs.existsSync(file), false);
});
