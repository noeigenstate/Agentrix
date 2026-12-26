// A role's worker starts only once main's process budget has room for it, and gives its place back when it ends.
const { dispatchEnvironment } = require('./fixtures/team-isolation.cjs');
const { test, resources, removeTree } = require('./fixtures/codex-app-server-lifecycle.cjs');
const assert = require('node:assert/strict');
const { execFileSync, spawn } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createDispatchControl, connectDispatchControl } = require('../electron/features/agents/dispatch-control.cjs');
const { bindRoleConversation } = require('../electron/features/agents/lead-runs.cjs');
const { registerClaudeWorker } = require('../electron/features/native-session/worker.cjs');
const { registerRoleStarts, releasesStart, lowerPriority } = require('../electron/features/resources/role-starts.cjs');
const { createProcessBudget } = require('../electron/features/resources/process-budget.cjs');
const { DetachedRuns } = require('../integration/dispatch-outbox.cjs');
const { run, runDetached, dispatchEvent, detachedRuns } = require('../integration/dispatch.cjs');
const { createRoleTools } = require('../integration/role-tools.cjs');
const { answeringBroker } = require('./fixtures/claude-broker.cjs');
const { loadWithStubs } = require('./helpers/load-with-stubs.cjs');
const { ended: endEvent } = require('./helpers/dispatch-events.cjs');

const deferred = () => Promise.withResolvers();
const interrupted = () => Object.assign(new Error('interrupted'), { code: 'interrupted' });

// The budget's contract with every start held until the test grants it. asks[n] resolves with the n-th start that asked.
function heldBudget() {
  const asks = Array.from({ length: 4 }, deferred), entries = [];
  return { entries, asks: asks.map(ask => ask.promise),
    acquire(kind, { signal, onWait }) {
      const go = deferred(), gone = deferred(), entry = { kind, onWait, released: 0, aborted: gone.promise, close: () => go.reject(interrupted()) };
      const freed = deferred(); entry.freed = freed.promise;
      entry.grant = () => go.resolve(() => { entry.released++; freed.resolve(); });
      signal.addEventListener('abort', () => { gone.resolve(); go.reject(interrupted()); }, { once: true });
      asks[entries.push(entry) - 1].resolve(entry);
      return go.promise;
    } };
}

async function controlled(t, agent, processBudget, bind = {}) {
  const lifetime = resources(t), root = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-role-start-'));
  t.after(() => removeTree(root));
  // The stop command finds a run through its repository.
  execFileSync('git', ['init', '--quiet', '--template='], { cwd: root, windowsHide: true });
  const control = createDispatchControl({ resolveRun: auth => ({ runId: auth.runId, projectId: 'p', cwd: root, allow: [], agent, readOnly: true, local: true, ...bind }) });
  const { address } = await control.listen();
  lifetime.defer('close control', () => control.close());
  registerRoleStarts({ control, processBudget });
  const connect = (runId, options) => connectDispatchControl({ address, runId, projectId: 'p', cwd: root, agent, allow: [], ...options });
  return { root, control, address, connect, lifetime };
}

// One detached role run in this process, its CLI the synthetic Codex or main's stand-in broker.
async function role(t, agent, processBudget, deps = {}) {
  const f = await controlled(t, agent, processBudget), { root } = f, id = randomUUID();
  const store = new DetachedRuns(path.join(root, 'runs'));
  const bootstrap = path.join(root, 'bootstrap.json'), brief = path.join(root, 'brief.md'), out = path.join(root, 'answer.md');
  fs.writeFileSync(brief, 'Synthetic task');
  fs.writeFileSync(bootstrap, JSON.stringify({ projectId: 'p', sessionKey: 'synthetic-key', controlAddress: f.address, controlCapability: 'synthetic' }));
  store.create({ id, out, source: 'dispatch', createdAt: Date.now(), argv: [agent, '--role', 'review', '--title', 'Synthetic start', '--model',
    agent === 'claude' ? 'sonnet' : 'synthetic-model', '--effort', 'high', ...(agent === 'claude' ? ['--permission', 'plan'] : ['--read-only']), '--cwd', root, '--brief', brief, '--out', out] });
  const launches = [], events = [], waiting = deferred();
  let said = '';
  const env = { ...dispatchEnvironment(), HOME: root, USERPROFILE: root, CODEX_HOME: path.join(root, 'codex'), AGENTRIX_BOOTSTRAP: bootstrap };
  const finished = runDetached(store.file(id), { env, stdout: null, helperLog: { write() {} },
    resolveExecutable: (_agent, args) => ({ file: process.execPath, args: [path.join(__dirname, 'fixtures/codex-app-server.cjs'), ...args] }),
    launch: (...args) => { const child = f.lifetime.child(spawn(...args)); launches.push(child); return child; },
    onEvent: event => { events.push(event); if (event.type === 'dispatch.waiting') waiting.resolve(event); }, ...deps });
  return { ...f, id, store, env, launches, events, waiting: waiting.promise, finished,
    stop: () => run(['stop', id, '--reason', 'lead', '--cwd', root], { env, stdout: { write: text => { said += text; } } }).then(() => said) };
}

test('a held role says it waits, spawns once there is room, and gives its place back at its end', async t => {
  const budget = heldBudget(), f = await role(t, 'codex', budget), entry = await budget.asks[0];
  assert.equal(entry.kind, 'codex');
  entry.onWait({ reason: 'memory', freePercent: 7.4 });
  const event = await f.waiting;
  assert.deepEqual([event.kind, event.reason, event.freePercent], ['resources', 'memory', 7.4]);
  assert.match(event.message, /waiting for system resources: 7 % memory free\. The role starts by itself .*do not start it again/);
  assert.equal(f.launches.length, 0, 'nothing is spawned while it waits');
  const granted = Date.now();
  entry.grant();
  assert.equal(await f.finished, 0, JSON.stringify(f.events));
  await entry.freed;
  assert.equal(f.launches.length, 1);
  const receipt = f.store.read(f.id);
  assert.ok(receipt.startedAt >= granted, 'the wait is no part of the start');
  assert.deepEqual([receipt.waiting, receipt.ended.reason, entry.released], [null, 'no-result', 1]);
});

test('a stop during the wait ends the run as stopped with nothing spawned, and takes it out of the queue', async t => {
  const budget = heldBudget(), f = await role(t, 'codex', budget), entry = await budget.asks[0];
  assert.match(await f.stop(), /stop/);
  assert.equal(await f.finished, 1);
  await entry.aborted;
  const receipt = f.store.read(f.id);
  assert.deepEqual([receipt.ended.reason, receipt.ended.stoppedBy, receipt.startFailed], ['killed', 'lead', undefined]);
  assert.equal(f.launches.length, 0);
});

test('a failed spawn gives the place back', async t => {
  const budget = heldBudget();
  const f = await role(t, 'codex', budget, { launch() { throw Object.assign(new Error('no such program'), { code: 'ENOENT' }); } });
  const entry = await budget.asks[0];
  entry.grant();
  assert.equal(await f.finished, 1);
  await entry.freed;
  assert.ok(f.store.read(f.id).startFailed);
});

// Roles of one pane that outlive the app: each open() is Agentrix started again, with its own control address, as the pane's endpoint says.
async function restartable(t) {
  const lifetime = resources(t), root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agx-role-restart-')));
  t.after(() => removeTree(root));
  const project = path.join(root, 'project'), store = new DetachedRuns(path.join(root, 'runs'));
  fs.mkdirSync(project);
  execFileSync('git', ['init', '--quiet', '--template='], { cwd: project, windowsHide: true });
  let bootstrap;
  async function open(processBudget) {
    const control = createDispatchControl({ resolveRun: auth => ({ runId: auth.runId, projectId: 'p', cwd: project, allow: [], agent: 'codex', readOnly: true, local: true }) });
    const { address } = await control.listen();
    lifetime.defer('close control', () => control.close());
    registerRoleStarts({ control, processBudget });
    bootstrap = path.join(fs.mkdtempSync(path.join(root, 'runtime-')), 'pane.json');
    fs.writeFileSync(bootstrap, JSON.stringify({ format: 'agentrix.bootstrap', version: 1, projectId: 'p', projectPath: project, sessionKey: randomUUID(),
      pipeName: 'agx-synthetic-none', controlAddress: address, controlCapability: 'synthetic' }), { mode: 0o600 });
    assert.ok(bindRoleConversation(bootstrap, 'codex', 'thread').id);
    return control;
  }
  function start(deps) {
    const id = randomUUID(), brief = path.join(root, 'brief.md'), out = path.join(root, id + '.md'), launches = [], waiting = deferred(), launched = deferred();
    fs.writeFileSync(brief, 'Synthetic task');
    store.create({ id, out, source: 'dispatch', createdAt: Date.now(), argv: ['codex', '--role', 'review', '--title', 'Synthetic start', '--model',
      'synthetic-model', '--effort', 'high', '--read-only', '--cwd', project, '--brief', brief, '--out', out] });
    const env = { ...dispatchEnvironment(), HOME: root, USERPROFILE: root, CODEX_HOME: path.join(root, 'codex'), AGENTRIX_BOOTSTRAP: bootstrap };
    const finished = runDetached(store.file(id), { env, stdout: null, helperLog: { write() {} },
      resolveExecutable: (_agent, args) => ({ file: process.execPath, args: [path.join(__dirname, 'fixtures/codex-app-server.cjs'), ...args] }),
      launch: (...args) => { const child = lifetime.child(spawn(...args)); launches.push(child); launched.resolve(); return child; },
      onEvent: event => { if (event.type === 'dispatch.waiting') waiting.resolve(event); }, ...deps });
    return { id, launches, waiting: waiting.promise, launched: launched.promise, finished, receipt: () => store.read(id, { fresh: true }),
      stop: () => run(['stop', id, '--reason', 'lead', '--cwd', project], { env, stdout: { write() {} } }) };
  }
  return { open, start };
}

test('waiting roles start nothing when Agentrix goes away; once it is back they start in the order they waited, once each', async t => {
  const f = await restartable(t), before = heldBudget(), control = await f.open(before), roles = [];
  for (const index of [0, 1, 2]) {
    roles.push(f.start());
    (await before.asks[index]).onWait({ reason: 'memory', freePercent: 7 });
    await roles[index].waiting;
  }
  await control.close();
  const after = heldBudget();
  await f.open(after);
  const entries = await Promise.all(after.asks.slice(0, 3));
  const states = roles.map(role => [role.launches.length, role.receipt().waiting?.reason, role.receipt().ended]);
  assert.deepEqual(states, roles.map(() => [0, 'memory', undefined]), 'each asks again with nothing started, still shown as waiting');
  for (const [index, entry] of entries.entries()) {
    entry.grant();
    await roles[index].launched;
    assert.deepEqual(roles.map(role => role.launches.length), [0, 1, 2].map(other => Number(other <= index)));
    // The stand-in names every thread alike, so one role ends before the next one's room.
    assert.equal(await roles[index].finished, 0);
  }
  assert.deepEqual([after.entries.length, ...roles.map(role => role.launches.length)], [3, 1, 1, 1]);
});

test('a role whose Agentrix never comes back ends as stopped with the reason and nothing started', async t => {
  const f = await restartable(t), budget = heldBudget(), control = await f.open(budget), role = f.start({ roomTimeout: 2000 });
  (await budget.asks[0]).onWait({ reason: 'memory', freePercent: 7 });
  await role.waiting;
  await control.close();
  assert.equal(await role.finished, 1);
  const { ended, startFailed, waiting } = role.receipt();
  assert.deepEqual([ended.reason, startFailed, waiting, role.launches.length], ['killed', undefined, null, 0]);
  assert.match(ended.detail, /^Agentrix was closed before there was room/);
});

test('a role asked for when Agentrix went away shows as waiting, and a stop ends it at once while disconnected', async t => {
  const f = await restartable(t), budget = heldBudget(), control = await f.open(budget), role = f.start();
  await budget.asks[0];
  await control.close();
  const event = await role.waiting;
  assert.deepEqual([event.kind, event.reason], ['resources', 'memory']);
  await role.stop();
  assert.equal(await role.finished, 1);
  assert.deepEqual([role.receipt().ended.reason, role.receipt().ended.stoppedBy, role.launches.length], ['killed', 'lead', 0]);
});

test('a Claude role whose Agentrix goes away while it waits ends without a start', async t => {
  const budget = heldBudget(), f = await role(t, 'claude', budget);
  let runs = 0;
  f.control.onRequest('claude-sdk.run', releasesStart(answeringBroker('Done', { onRun: () => { runs++; } })));
  const entry = await budget.asks[0];
  await f.control.close();
  await entry.aborted;
  assert.equal(await f.finished, 1);
  assert.deepEqual([runs, f.launches.length], [0, 0]);
});

// Main's side of the channel as a stand-in: `hold` answers the helper's request for room.
async function startWith(t, hold, order, roomTimeout) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-role-limit-')), lifetime = resources(t);
  t.after(() => removeTree(root));
  const bootstrap = path.join(root, 'bootstrap.json'), brief = path.join(root, 'brief.md');
  fs.writeFileSync(brief, 'Synthetic task');
  fs.writeFileSync(bootstrap, JSON.stringify({ projectId: 'p', sessionKey: 'synthetic', controlAddress: 'synthetic', controlCapability: 'synthetic' }));
  const helper = loadWithStubs(require.resolve('../integration/dispatch.cjs'), (name, load) => name.endsWith('dispatch-control.cjs')
    ? { connectDispatchControl: async ({ onEvent }) => ({ connected: true, close() {}, request: () => hold(onEvent) }) } : load(name));
  return helper.run(['codex', '--role', 'review', '--title', 'Limit', '--model', 'synthetic-model', '--effort', 'high', '--read-only',
    '--cwd', root, '--brief', brief, '--out', path.join(root, 'out.md')], { roomTimeout, stdout: { write() {} },
    env: { ...dispatchEnvironment(), HOME: root, USERPROFILE: root, CODEX_HOME: path.join(root, 'codex'), AGENTRIX_BOOTSTRAP: bootstrap },
    launch: (...args) => { order.push('spawned'); return lifetime.child(spawn(...args)); },
    resolveExecutable: (_agent, args) => ({ file: process.execPath, args: [path.join(__dirname, 'fixtures/codex-app-server.cjs'), ...args] }) });
}

test('a main that says nothing starts no role, one too old to know the request does, and a wait it reported has no limit', async t => {
  const silent = [], old = [], told = [];
  assert.equal(await startWith(t, () => new Promise(() => {}), silent, 1), 1);
  assert.deepEqual(silent, []);
  assert.equal(await startWith(t, () => Promise.reject(new Error('unsupported_request')), old), 0);
  assert.deepEqual(old, ['spawned']);
  // The grant's timer is set after the limit's and is longer, so an uncleared limit always fires first.
  assert.equal(await startWith(t, onEvent => {
    onEvent({ type: 'resources.waiting', payload: { message: 'waiting', reason: 'cpu', freePercent: 3 } });
    return new Promise(resolve => setTimeout(() => { told.push('granted'); resolve(); }, 30));
  }, told, 1), 0);
  assert.deepEqual(told, ['granted', 'spawned']);
});

test('a Claude role reaches main’s broker only after its hold, which ends with the broker’s work', async t => {
  const budget = heldBudget(), f = await role(t, 'claude', budget);
  let runs = 0;
  f.control.onRequest('claude-sdk.run', releasesStart(answeringBroker('Done', { onRun: () => { runs++; } })));
  const entry = await budget.asks[0];
  assert.deepEqual([entry.kind, runs], ['claude', 0]);
  entry.grant();
  assert.equal(await f.finished, 0, JSON.stringify(f.events));
  assert.deepEqual([runs, entry.released], [1, 1]);
});

test('the real budget lets role starts in one after another, the next as soon as an earlier role ends', async t => {
  const GB = 1024 ** 3, told = [deferred(), deferred()], order = [];
  let free = 6 * GB;
  const budget = createProcessBudget({ readMemory: () => ({ total: 32 * GB, free }), readCpu: () => ({ free: 0.9, cores: 8 }) });
  t.after(() => budget.close());
  const f = await controlled(t, 'agy', budget), first = await f.connect('first');
  await first.request('resources.hold');
  free = 1 * GB;
  const holds = [], clients = [];
  for (const [index, runId] of ['second', 'third'].entries()) {
    const client = clients[index] = await f.connect(runId, { onEvent: event => told[index].resolve(event) });
    holds.push(client.request('resources.hold').then(() => order.push(runId)));
    assert.deepEqual([(await told[index].promise).type, order], ['resources.waiting', []]);
  }
  free = 20 * GB;
  first.close();
  await holds[0];
  assert.deepEqual(order, ['second']);
  clients[0].close();
  await holds[1];
  assert.deepEqual(order, ['second', 'third']);
});

test('room goes to the role that has waited longest, whatever order the roles ask in, and a stop leaves the others their places', async t => {
  const budget = heldBudget(), f = await controlled(t, 'codex', budget), order = [], clients = {}, holds = {};
  for (const [index, [runId, since]] of [['late', 30], ['early', 10], ['middle', 20]].entries()) {
    clients[runId] = await f.connect(runId);
    holds[runId] = clients[runId].request('resources.hold', { since }).then(() => order.push(runId), () => {});
    await budget.asks[index];
  }
  budget.entries[0].grant();
  await holds.early;
  // The last role to have waited now holds the place the first one asked for.
  clients.late.close();
  await budget.entries[1].aborted;
  budget.entries[2].grant();
  await holds.middle;
  assert.deepEqual(order, ['early', 'middle']);
  clients.early.close();
  await budget.entries[0].freed;
});

test('a broker start that fails in main gives the place back while its helper is still connected', async t => {
  const budget = heldBudget(), f = await controlled(t, 'claude', budget), client = await f.connect('failing');
  registerClaudeWorker({ control: f.control, claude: { apiState: () => ({ status: 'unavailable', reason: 'signed out' }) } });
  const held = client.request('resources.hold');
  (await budget.asks[0]).grant();
  await held;
  await assert.rejects(client.request('claude-sdk.run', { prompt: 'Task' }), /signed out/);
  assert.deepEqual([budget.entries[0].released, client.connected], [1, true]);
});

test('a role of an SSH project is never held, and without a budget main answers no hold', async t => {
  const budget = heldBudget(), remote = await controlled(t, 'claude', budget, { remote: {} });
  await (await remote.connect('remote')).request('resources.hold');
  assert.equal(budget.entries.length, 0);
  const plain = await controlled(t, 'claude');
  await assert.rejects((await plain.connect('plain')).request('resources.hold'), /unsupported_request/);
});

test('a budget closed at quit starts nothing: the helper hears only that its channel closed', async t => {
  const budget = heldBudget(), f = await controlled(t, 'claude', budget), client = await f.connect('quitting');
  const held = client.request('resources.hold');
  (await budget.asks[0]).close();
  await f.control.close();
  await assert.rejects(held, /control_disconnected/);
});

test('a role’s own CLI runs below normal priority, and a refusal is ignored', async t => {
  let priority;
  const budget = { acquire: async () => () => {} };
  const f = await controlled(t, 'codex', budget), root = f.root, brief = path.join(root, 'brief.md');
  fs.writeFileSync(brief, 'Synthetic task');
  const code = await run(['codex', '--role', 'review', '--title', 'Priority', '--model', 'synthetic-model', '--effort', 'high', '--read-only',
    '--cwd', root, '--brief', brief, '--out', path.join(root, 'out.md')], { stdout: { write() {} },
    env: { ...dispatchEnvironment(), HOME: root, USERPROFILE: root, CODEX_HOME: path.join(root, 'codex') },
    detached: { id: randomUUID(), admitted() {}, activity({ workerPid }) { if (workerPid) priority = os.getPriority(workerPid); } },
    resolveExecutable: (_agent, args) => ({ file: process.execPath, args: [path.join(__dirname, 'fixtures/codex-app-server.cjs'), ...args] }) });
  assert.equal(code, 0);
  assert.equal(priority, os.constants.priority.PRIORITY_BELOW_NORMAL);
  assert.doesNotThrow(() => lowerPriority(7, () => { throw new Error('EACCES'); }));
  lowerPriority(undefined, () => assert.fail('a worker without a process keeps out'));
});

test('the lead reads that a role waits and starts by itself, and a stopped wait as stopped', async t => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-role-wait-')), bootstrap = path.join(folder, 'boot.json');
  t.after(() => removeTree(folder));
  fs.writeFileSync(bootstrap, '{}'); fs.writeFileSync(bootstrap + '.mode', 'conductor\n');
  fs.writeFileSync(bootstrap + '.seats', JSON.stringify({ orchestrator: { model: 'opus', effort: 'high' }, reviewer: { model: 'opus', effort: 'high' } }));
  detachedRuns(folder, true);
  const id = randomUUID(), text = 'waiting for system resources. The role starts by itself when there is room; do not start it again.';
  const waiting = dispatchEvent('waiting', id, { kind: 'resources', message: text, reason: 'cpu', freePercent: 4 });
  let answer = 'wait';
  const engine = async (args, { onEvent, onTiming }) => {
    if (args[0] === 'wait') {
      onEvent(answer === 'wait' ? dispatchEvent('running', id, { seconds: 4, lastActivityAt: 1000, waiting }) : endEvent(id, 'killed', { stoppedBy: 'lead' }));
    } else if (answer === 'wait') { onTiming({ id, waiting }); onEvent(dispatchEvent('detached', id)); }
    else onEvent(endEvent(id, 'killed'));
  };
  const { tools } = createRoleTools({ env: { AGENTRIX_BOOTSTRAP: bootstrap }, cwd: folder, tempRoot: folder, engine });
  const start = { seat: 'reviewer', title: 'Inspect', brief: 'Read', readOnly: true };
  const started = await tools.start_role(start);
  assert.deepEqual([started.state, started.waiting], ['starting', text]);
  assert.ok((await tools.roles_status()).roles[0].activity.endsWith(text));
  assert.ok((await tools.role_result({ id })).activity.endsWith(text));
  answer = 'stopped';
  const [stopped] = (await tools.roles_status()).roles;
  assert.deepEqual([stopped.state, stopped.reason, stopped.stoppedBy], ['ended', 'killed', 'lead']);
  await assert.rejects(tools.start_role(start), /killed/);
});
