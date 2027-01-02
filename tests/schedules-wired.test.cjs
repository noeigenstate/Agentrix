// The scheduled jobs over the real control connection, tool lists, registration and notice delivery. Only the CLI sessions, the clock and the timer are played.
require('./fixtures/team-isolation.cjs');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { removeProject, restartBlocker } = require('../electron/app/application-ipc.cjs');
const { registerQuit } = require('../electron/app/process-lifecycle.cjs');
const { createDispatchControl } = require('../electron/features/agents/dispatch-control.cjs');
const { resolveRegistration } = require('../electron/features/agents/dispatch-registration.cjs');
const { isNoticeText, writeLeadTurn } = require('../electron/features/agents/lead-runs.cjs');
const { createNativeHost } = require('../electron/features/native-session/host.cjs');
const { createSchedules } = require('../electron/features/schedules/index.cjs');
const { updateBootstrapMode } = require('../electron/features/terminal-events/bootstrap-file.cjs');
const { createRoleNotices } = require('../electron/features/terminal-events/role-notices.cjs');
const { createRoleTools } = require('../integration/role-tools.cjs');
const { handOver, settled, split, waitFor } = require('./positions-joined.test.cjs');

const at = text => new Date(text).getTime();
const names = roles => roles.list().map(({ name }) => name);

async function setup(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-schedules-wired-'))), folder = path.join(root, 'schedules');
  const project = { id: 'p', kind: 'local', path: path.join(root, 'project'), terminals: [{ id: 'talk' }] }, projects = [project], sessions = new Map();
  fs.mkdirSync(project.path);
  const h = { root, folder, project, projects, sessions, clock: at('2027-01-04T08:00'), timer: null, sent: [] };
  const store = { projects, settings: {}, findTerminal: id => projects.length && ['p', 'talk'].includes(id) ? { project, record: {} } : null,
    remove: id => projects.splice(projects.findIndex(item => item.id === id), 1) };
  const deps = h.deps = { directory: path.join(root, 'host'), sessions, store, randomUUID, report: assert.ifError, routing: { seatsInfo: () => ({ conductor: true, roles: [] }) },
    nativeSessions: { rest: () => 'idle', isOwnerStopped: () => false, stopTookBack: () => false, switchState: () => ({ phase: 'stable' }), savedInputs: async () => new Set(),
      async send(id, _runtime, { clientMessageId, text, onlyIdle }) { h.sent.push({ id, clientMessageId, text, onlyIdle }); return { clientMessageId, status: h.answers ?? 'queued' }; } } };
  Object.assign(deps, createRoleNotices(deps), createNativeHost(deps));
  h.open = () => {
    h.schedules = createSchedules({ folder, store, report: assert.ifError, now: () => h.clock, rest: id => deps.nativeSessions.rest(id),
      wakeLead: (id, owner, notice) => h.delivery = deps.deliverSystemNotice(sessions.get(id), owner, notice),
      isStopped: id => deps.positionStopped(id), hasNotice: (id, key) => deps.hasRoleNotice(id, { id: key, kind: 'system' }),
      setTimeout: (fn, ms) => h.timer = { at: h.clock + ms, fn }, clearTimeout: () => { h.timer = null; } });
    h.schedules.start();
  };
  h.until = async text => {
    while (h.timer?.at <= at(text)) { const { fn, at: due } = h.timer; h.timer = null; h.clock = due; fn(); await h.delivery; }
    h.clock = at(text);
  };
  h.read = ({ id, clientMessageId }) => {
    for (const status of ['delivered', 'consumed']) deps.roleInputEvent(sessions.get(id), { type: 'input.receipt', payload: { clientMessageId, status }, transport: 'claude-sdk' });
  };
  const control = createDispatchControl({ schedules: () => h.schedules,
    resolveRun: registration => resolveRegistration({ sessions, store, locateTeam: async () => ({ status: 'outside_git' }), routing: deps.routing }, registration) });
  const { address } = await control.listen();
  h.lead = (id, position) => {
    const bootstrap = path.join(root, `${id}.json`), sessionKey = randomUUID(), controlCapability = randomUUID();
    sessions.set(id, { terminalId: id, projectId: 'p', agent: 'claude', cliActive: true, nativeStructured: true, nativeRuntimeSessionId: randomUUID(), sessionId: randomUUID(),
      sessionKey, controlCapability, bootstrapFile: bootstrap, roleDeliveryId: 'c' });
    fs.writeFileSync(bootstrap, JSON.stringify({ projectId: id, projectPath: project.path, sessionKey, controlAddress: address, controlCapability }), { mode: 0o600 });
    updateBootstrapMode(bootstrap, true);
    writeLeadTurn(bootstrap, { spec: { terminalId: id, sessionKey, position }, leadTurn: null });
    const roles = createRoleTools({ env: { AGENTRIX_BOOTSTRAP: bootstrap }, cwd: project.path, tempRoot: root, projectFacts: () => '' });
    return { ...roles, bootstrap, add: (text, when) => roles.tools.schedule({ action: 'add', text, ...when }), remove: id => roles.tools.schedule({ action: 'remove', id }),
      jobs: async () => (await roles.tools.schedule({ action: 'list' })).jobs.map(({ text }) => text) };
  };
  t.after(async () => {
    h.schedules.dispose();
    for (const id of sessions.keys()) deps.discardRoleEnds(id);
    await control.close();
    await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  h.open();
  return h;
}

test('one lead and each of two positions add, list and remove jobs of their own, and a due one reaches the conversation it belongs to', async t => {
  const h = await setup(t), one = h.lead('p');
  assert.ok(names(one).includes('schedule'));
  const { job } = await one.add('Dropped.', { daily: '09:00' });
  await one.add('From the one lead.', { at: '2027-01-04 09:00' });
  assert.deepEqual(await one.jobs(), ['Dropped.', 'From the one lead.']);
  assert.deepEqual(await one.remove(job.id), { removed: job.id });
  await assert.rejects(one.add('Too often.', { every: { minutes: 10 }, daily: '09:00' }), /exactly one of.*Nothing was added/);
  await h.until('2027-01-04T09:01');
  assert.deepEqual(h.sent.map(({ id }) => id), ['p']);
  assert.match(h.sent[0].text, /Scheduled jobs due: 1\.[^]*From the one lead\./);
  assert.ok(isNoticeText(h.sent[0].text), 'an old transcript shows it as a notice, not as the owner’s words');
  h.read(h.sent.pop());
  assert.deepEqual(await one.jobs(), []);

  h.project.positions = { researcher: 'talk', manager: 'p' };
  const researcher = h.lead('talk', 'researcher'), manager = h.lead('p', 'manager');
  for (const [lead, other, pane] of [[researcher, manager, 'talk'], [manager, researcher, 'p']]) {
    assert.ok(names(lead).includes('schedule'), pane);
    const { job: dropped } = await lead.add('Dropped.', { daily: '10:00' });
    assert.deepEqual(await other.jobs(), []);
    await assert.rejects(other.remove(dropped.id), /no scheduled job with that id/);
    await lead.remove(dropped.id);
    const [day, time] = pane === 'p' ? ['2027-01-05', '11:00'] : ['2027-01-04', '10:00'];
    await lead.add(`Of ${pane}.`, { at: `${day} ${time}` });
    await h.until(`${day}T${time}:30`);
    assert.deepEqual(h.sent.map(({ id, text }) => [id, text.includes(`Of ${pane}.`)]), [[pane, true]]);
    h.read(h.sent.pop());
    assert.deepEqual(await lead.jobs(), []);
  }
});

test('native mode, a server and a connection of another conversation reach no job', async t => {
  const h = await setup(t), lead = h.lead('p');
  await lead.add('Mine.', { daily: '09:00' });
  assert.equal(createRoleTools({ env: { AGENTRIX_BOOTSTRAP: lead.bootstrap }, cwd: h.project.path, tempRoot: h.root, ssh: true }).tools.schedule, undefined);
  h.sessions.get('p').controlCapability = randomUUID();
  await assert.rejects(lead.jobs(), /Nothing was done/);
  updateBootstrapMode(lead.bootstrap, false);
  await assert.rejects(lead.jobs(), /Conductor mode is off/);
});

test('removing the project takes its jobs, their file and the one timer with it', async t => {
  const h = await setup(t), lead = h.lead('p'), close = () => {};
  await lead.add('Gone.', { at: '2027-01-04 09:00' });
  assert.ok(h.timer);
  removeProject({ store: h.deps.store, sessions: h.sessions, schedules: h.schedules, projectAccounts: { close }, codexAccounts: { closeProject: close }, clearDispatchAccount: close }, 'p');
  await h.until('2027-01-05T09:00');
  assert.deepEqual([h.projects, h.timer, h.sent, fs.readdirSync(h.folder)], [[], null, [], []]);
});

test('a job holds back neither an update nor a quit, which ends the one timer, and the next start tells what came due', async t => {
  const h = await setup(t), lead = h.lead('p'), app = new EventEmitter(), quit = Promise.withResolvers(), nothing = () => {};
  await lead.add('Publish.', { at: '2027-01-04 09:00' });
  const host = { app, platform: 'win32', report: assert.ifError, store: h.deps.store, sessions: new Map(), schedules: h.schedules, ciWatch: { list: () => [], dispose: nothing },
    dialog: { anyOpen: () => false }, getEditorFile: () => null,
    roomHost: { hasWaitingMail: () => false }, AgentCalls: { forTerminal: () => null }, nativeSessions: { atWork: () => false, close: nothing },
    disposeTerminal: nothing, disposeDispatchInbox: nothing, cleanupAskpass: nothing, dashboard: { waitForQuit: nothing },
    projectAccounts: { close: nothing }, codexAccounts: { dispose: nothing }, claudeAccounts: { dispose: nothing } };
  assert.equal(restartBlocker(host), null, 'an update does not wait for a job');
  app.quit = quit.resolve;
  registerQuit(host);
  app.emit('before-quit', { preventDefault: nothing });
  await quit.promise;
  assert.equal(h.timer, null);
  await h.until('2027-01-04T12:00');
  assert.deepEqual(h.sent, []);
  h.open();
  await h.delivery;
  assert.deepEqual(h.sent.map(({ id }) => id), ['p']);
  assert.match(h.sent[0].text, /was due 2027-01-04 09:00 while the app was closed:\nPublish\.[^]*may have been handled already/);
  h.read(h.sent[0]);
  await h.until('2027-01-04T12:30');
  assert.equal(h.sent.length, 1);
});

test('a notice the conversation refuses is not sent into a later turn: the host gives it back, and what is still wanted comes when it is idle', async t => {
  const h = await setup(t), lead = h.lead('p'), { job } = await lead.add('Publish.', { at: '2027-01-04 09:00' });
  await lead.add('Report.', { at: '2027-01-04 09:00' });
  h.answers = 'rejected';
  await h.until('2027-01-04T09:00:30');
  assert.deepEqual(h.sent.splice(0).map(({ onlyIdle }) => onlyIdle), [true]);
  h.answers = undefined;
  h.deps.nativeSessions.rest = () => 'turn';
  h.deps.roleInputEvent(h.sessions.get('p'), { type: 'turn.started', turnId: 'owner', payload: { origin: 'user', clientMessageId: randomUUID() }, transport: 'claude-sdk' });
  await h.deps.flushRoleEnds('p');
  await h.until('2027-01-04T09:01');
  await lead.remove(job.id);
  assert.deepEqual(h.sent, []);
  h.deps.nativeSessions.rest = () => 'idle';
  await h.until('2027-01-04T09:01:30');
  const [{ text }, ...more] = h.sent;
  assert.equal(more.length, 0);
  assert.match(text, /due: 1\.[^]*due 2027-01-04 09:00:\nReport\.$/);
});

// The scheduled jobs beside the real router, positions and letters, as main.cjs wires them.
async function positioned(t) {
  const a = await split(t), { host, project } = a, h = { a, clock: at('2027-01-04T08:00'), timer: null };
  const schedules = host.schedules = createSchedules({ folder: path.join(a.disk.dir, 'schedules'), store: host.store, report: host.report, now: () => h.clock, rest: id => host.nativeSessions.rest(id),
    wakeLead: (id, owner, notice) => h.delivery = host.deliverSystemNotice(host.sessions.get(id), owner, notice),
    isStopped: id => host.positionStopped(id), hasNotice: (id, key) => host.hasRoleNotice(id, { id: key, kind: 'system' }),
    setTimeout: (fn, ms) => h.timer = { at: h.clock + ms, fn }, clearTimeout: () => { h.timer = null; } });
  schedules.hearStops(host.nativeSessions);
  schedules.start();
  t.after(() => schedules.dispose());
  h.add = (pane, position, text, time) => schedules.request({ projectId: pane, project, position }, { action: 'add', text, at: `2027-01-04 ${time}` });
  h.until = async time => {
    while (h.timer?.at <= at(`2027-01-04T${time}`)) { const { fn, at: due } = h.timer; h.timer = null; h.clock = due; fn(); await h.delivery; }
    h.clock = at(`2027-01-04T${time}`);
    await settled(a);
  };
  h.told = pane => a.live(pane).sent.filter(({ text }) => text.startsWith('[Agentrix] Scheduled')).length;
  return h;
}

// Opened again with its new tools, the conversation is told so in a turn of its own; one that is stopped is told nothing.
async function noted(a, old) {
  await waitFor(() => a.live(a.manager) && a.live(a.manager) !== old, 'the renewed conversation');
  await settled(a);
  a.live(a.manager).finish();
  await a.ready(a.manager);
}

test('the manager’s Stop on the page holds its jobs until the owner’s next task, and over a join until the owner’s words', async t => {
  const h = await positioned(t), { a } = h;
  await h.add(a.manager, 'manager', 'Publish.', '09:00');
  assert.deepEqual(await a.host.stopManager(a.project.id), { ok: true });
  await h.until('09:10');
  assert.equal(h.told(a.manager), 0);
  await handOver(a, 'make it blue', 'Blue');
  await waitFor(() => a.letterOf(a.manager).length, 'the letter');
  await h.until('09:11');
  assert.equal(h.told(a.manager), 0, 'its turn runs');
  a.live(a.manager).finish();
  await settled(a);
  await h.until('09:13');
  assert.equal(h.told(a.manager), 1);
  a.live(a.manager).finish();
  await settled(a);

  await h.add(a.manager, 'manager', 'Publish again.', '10:00');
  const manager = a.live(a.manager);
  await a.host.stopManager(a.project.id);
  assert.deepEqual(a.host.leadPositions.join(a.project.id), { ok: true });
  await noted(a, manager);
  await settled(a);
  a.live(a.project.id).finish();
  await a.ready(a.project.id);
  const before = h.told(a.project.id);
  await h.until('11:00');
  assert.equal(h.told(a.project.id), before);
  a.host.schedules.hearInput(() => {})({ terminalId: a.project.id }, {}, 'owner');
  await h.until('11:05');
  assert.deepEqual([h.told(a.project.id), a.reports], [before + 1, []]);
});

test('a Stop of the one lead goes with its jobs over a split, and ends with the first task of the owner’s to the manager', async t => {
  const h = await positioned(t), { a } = h, manager = a.live(a.manager);
  assert.deepEqual(a.host.leadPositions.join(a.project.id), { ok: true });
  await noted(a, manager);
  const lead = a.live(a.project.id);
  await h.add(a.project.id, undefined, 'Publish.', '09:00');
  await a.native.interrupt(a.project.id, lead.spec.runtimeSessionId);
  assert.deepEqual(a.host.leadPositions.split(a.project.id), { ok: true });
  await a.ready(a.researcher);
  await noted(a, lead);
  await h.until('09:10');
  assert.equal(h.told(a.manager), 0);
  await handOver(a, 'make it blue', 'Blue');
  await waitFor(() => a.letterOf(a.manager).length, 'the letter');
  a.live(a.manager).finish();
  await settled(a);
  await h.until('09:20');
  assert.deepEqual([h.told(a.manager), a.reports], [1, []]);
});
