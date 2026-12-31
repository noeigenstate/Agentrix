// A manager the owner stopped stays stopped, whatever comes for it, until the owner's own words or a join let it go on. The app and its played CLIs are
// those of positions-joined.test.cjs. With it stop the members it started, by the app's own way of stopping one (app/close-roles.cjs).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const dispatch = require('../integration/dispatch.cjs');
const { createCloseRoles } = require('../electron/app/close-roles.cjs');
const { AgentCalls } = require('../electron/features/agents/agent-calls.cjs');
const { createDispatchIntake } = require('../electron/features/agents/dispatch-intake.cjs');
const { leadRunRegistry, isNoticeText } = require('../electron/features/agents/lead-runs.cjs');
const { createRoleArtifacts } = require('../integration/role-artifacts.cjs');
const { createCarryOn } = require('../electron/app/carry-on.cjs');
const { app, split, settled, handOver, waitFor, reopened, starts } = require('./positions-joined.test.cjs');

// A member's run in the pane's own signed list; the answer is its end.
async function member(a, pane = a.manager, id = randomUUID(), title = 'Blue') {
  const root = fs.mkdtempSync(path.join(a.disk.dir, 'roles-')), artifacts = await createRoleArtifacts(root), at = Date.now();
  await leadRunRegistry(a.host.sessions.get(pane).bootstrapFile, root, new Map(), Date.now).save([{ id, seat: 'backend', title, cwd: a.project.path,
    out: path.join(artifacts.folder, 'answer.md'), artifacts, agent: 'claude', allow: [], readOnly: false, calledAt: at, observedStartAt: at }]);
  return { id, type: 'finished', name: 'backend', role: 'backend', status: 'completed', result: 'done' };
}
const ends = (a, event, pane = a.manager) => a.host.roleEnded(a.host.sessions.get(pane), a.project, event, () => {});
const ci = (a, key) => a.host.deliverSystemNotice(a.host.sessions.get(a.manager), a.project, { key, text: `[Agentrix] ${key} is green`, lasts: true });
const texts = (a, from = 0) => a.live(a.manager).sent.slice(from).map(({ text }) => text);
// The manager has a task of the owner's and, unless it still works, waits for its members.
async function delegated(t, { working = false } = {}) {
  const a = await split(t);
  await handOver(a, 'make it blue', 'Blue');
  await waitFor(() => a.letterOf(a.manager).length, 'the letter');
  if (!working) { a.live(a.manager).finish(); await settled(a); }
  return a;
}
async function stopByTool(a) {
  await a.say(a.researcher, 'stop everything');
  const answer = await a.live(a.researcher).call('stop_manager', { reason: 'the owner said stop' });
  a.live(a.researcher).finish();
  await settled(a);
  return answer;
}
const stopOnPage = async a => { await a.native.interrupt(a.manager, a.live(a.manager).spec.runtimeSessionId); await settled(a); };
async function advise(a, text) {
  await a.say(a.researcher, 'one more thing');
  await a.live(a.researcher).call('tell_manager', { text });
  a.live(a.researcher).finish();
  await settled(a);
}
const isQuiet = (a, from) => assert.deepEqual([texts(a, from), a.live(a.manager).turn(), a.reports], [[], null, []]);

for (const [name, working, stop, answer] of [['idle, by stop_manager', false, stopByTool, false], ['at work, by stop_manager', true, stopByTool, true], ['at work, by the page', true, stopOnPage]]) {
  test(`a manager stopped ${name}: ends of members, a CI result and advice wait, and go with the next task of the owner’s, once`, async t => {
    const a = await delegated(t, { working }), told = await stop(a);
    if (answer !== undefined) assert.deepEqual([told.stopped, told.membersStopped], [answer, 0]);
    const from = a.live(a.manager).sent.length, first = await member(a), second = await member(a);
    await ends(a, first); await advise(a, 'Do not go on.'); await ends(a, second); await ci(a, 'ci:1');
    await settled(a);
    isQuiet(a, from);
    await handOver(a, 'now red', 'Red');
    await waitFor(() => texts(a, from).length === 4, 'all that waited');
    const [letters, ...held] = texts(a, from);
    assert.match(letters, /Do not go on\.[^]*now red/);
    assert.deepEqual([first.id, second.id, 'ci:1'].map((id, index) => held[index].includes(id)), [true, true, true], 'in their order');
    a.live(a.manager).finish(); await settled(a);
    assert.deepEqual([texts(a, from).length, a.letters.waiting(a.project.id, 'manager'), a.reports], [4, [], []]);
  });
}

// The app with its own stop of a member and its own intake of a member's events.
function staffed(t, a) {
  Object.assign(a.host, { AgentCalls, loadDispatch: () => dispatch, controlMemory: { recordControl() {}, recordControlFact: async () => true }, rememberClaudeSource() {} });
  const { acceptDispatchEvent, callsOf } = createDispatchIntake(a.host);
  Object.assign(a.host, { acceptDispatchEvent, callsOf, closeRoles: createCloseRoles(a.host) });
  t.mock.method(console, 'warn', () => {});
  t.after(() => { for (const s of a.host.sessions.values()) s.calls?.dispose(); });
  a.host.sessions.get(a.manager).roleDeliveryId = 'conversation';
  return a;
}
const receipts = a => dispatch.detachedRuns(a.project.path, true, null);
// `more`: of the receipt. Without it no helper has begun the run yet, as while it waits for its start.
const receipt = (a, id, more) => receipts(a).create({ id, argv: [], source: 'dispatch', cwd: a.project.path, createdAt: Date.now(), fenced: true, ...more });
async function started(a, title, { pane, ...more } = {}) {
  const { id } = await member(a, pane, undefined, title);
  receipt(a, id, more);
  return id;
}
const endOf = async (a, id) => (await receipts(a).readNow(id)).ended?.reason;
const ended = (a, ...ids) => waitFor(async () => (await Promise.all(ids.map(id => endOf(a, id)))).every(reason => reason === 'killed'), 'the ends of the members');
// Its declaration as the helper sends it; the number is no process's.
function declare(a, id) {
  const s = a.host.sessions.get(a.manager);
  a.host.acceptDispatchEvent(s, a.project, { type: 'dispatch-declared', id, sessionKey: s.sessionKey, projectId: a.manager, agent: 'claude', cwd: a.project.path, worktree: a.project.path,
    seat: 'backend', role: '执行', title: 'Late', source: 'dispatch', helperPid: 2 ** 30, requested: { model: 'opus', effort: 'high', fast: null }, at: Date.now() });
  assert.ok(s.calls.byId(`dispatch:${id}`), 'on the board');
}
const stopByApp = async a => { const answer = await a.host.stopManager(a.project.id); await settled(a); return answer; };

for (const [name, working, stop, answer] of [['by stop_manager, its turn over', false, stopByTool, { stopped: true, membersStopped: 2 }], ['by the page, its turn over', false, stopByApp, { ok: true }],
  ['by the page, at work', true, stopByApp, { ok: true }], ['at its own pane', true, stopOnPage]]) {
  test(`a manager stopped ${name}: every member it started ends with it, the Researcher’s goes on`, async t => {
    const a = staffed(t, await delegated(t, { working })), ids = [await started(a, 'Blue'), await started(a, 'Red')], own = await started(a, 'Look', { pane: a.researcher });
    assert.deepEqual(await stop(a), answer);
    await ended(a, ...ids);
    assert.deepEqual([await endOf(a, own), a.live(a.manager).turn(), a.reports], [undefined, null, []]);
  });
}

for (const restart of [false, true]) {
  test(`members cut off by a stop wake nobody${restart ? ', also after an app restart' : ''}; with the owner’s next words the manager is told of them once, by title`, async t => {
    let a = staffed(t, await delegated(t));
    const ids = [await started(a, 'Blue'), await started(a, 'Red')];
    await stopByApp(a); await stopByApp(a);
    if (restart) { await a.close(); a = staffed(t, await app(t, a.disk)); }
    const from = texts(a).length, [, alerts] = a.told();
    for (const id of ids) await ends(a, { ...await member(a, a.manager, id), type: 'dispatch-end', reason: 'killed', stoppedBy: 'owner' });
    await settled(a);
    isQuiet(a, from);
    assert.equal(a.told()[1], alerts);
    for (const words of ['now green', 'and larger']) {
      await handOver(a, words, words);
      await waitFor(() => texts(a, from).some(text => text.includes(words)) && texts(a, from).some(text => text.includes('cut off')), 'the task and the notice');
      a.live(a.manager).finish(); await settled(a);
    }
    const told = texts(a, from).filter(text => ids.some(id => text.includes(id)));
    assert.deepEqual([told.length, /"Blue"[^]*"Red"/.test(told[0]), isNoticeText(told[0]), a.reports], [1, true, true, []]);
  });
}

test('a member that starts as the stop comes ends too: listed with no helper yet, or declared after it; one started for the owner’s next task stays', async t => {
  const a = staffed(t, await delegated(t)), listed = await member(a, undefined, undefined, 'Listed');
  await stopByApp(a);
  receipt(a, listed.id);
  const late = await started(a, 'Late');
  declare(a, late);
  await ended(a, listed.id, late);
  await handOver(a, 'now red', 'Red');
  await waitFor(() => a.live(a.manager).turn(), 'the next task');
  const wanted = await started(a, 'Wanted');
  declare(a, wanted); await settled(a);
  assert.equal(await endOf(a, wanted), undefined);
});

for (const [name, ...stops] of [['its Stop', undefined], ['Send now', { keepQueue: true }], ['a Stop and an app restart', undefined, 'restart']]) {
  test(`after ${name} the Researcher’s members go on, also with the owner’s next words`, async t => {
    let a = staffed(t, await split(t));
    const { researcher } = a;
    await a.say(researcher, 'look around');
    let id = await started(a, 'Look', { pane: researcher });
    await a.say(researcher, 'and there');
    await a.native.interrupt(researcher, a.live(researcher).spec.runtimeSessionId, stops[0]);
    if (stops[1]) { await a.close(); a = staffed(t, await app(t, a.disk)); id = await started(a, 'Look', { pane: researcher }); }
    const from = a.live(researcher).sent.length, asked = t.mock.method(a.host.closeRoles, 'stop').mock;
    await a.say(researcher, 'carry on'); await settled(a);
    assert.equal(asked.callCount(), 0);
    assert.deepEqual([await endOf(a, id), a.live(researcher).sent.length - from, a.reports], [undefined, 1, []]);
  });
}

test('after a join a stopped manager’s late member still ends', async t => {
  const a = staffed(t, await delegated(t)), old = a.manager;
  await stopByApp(a);
  const late = await started(a, 'Late', { pane: old });
  assert.deepEqual(a.host.leadPositions.join(a.project.id), { ok: true });
  await ended(a, late);
});

test('after Send now to the Researcher the manager’s report wakes it', async t => {
  const a = await delegated(t, { working: true }), { researcher } = a;
  await a.say(researcher, 'how far is it?'); await a.say(researcher, 'and the footer?');
  await a.native.interrupt(researcher, a.live(researcher).spec.runtimeSessionId, { keepQueue: true });
  await settled(a);
  await a.live(a.manager).call('report', { task: 1, status: 'done', text: 'It is blue.' });
  a.live(a.manager).finish();
  await waitFor(() => a.letterOf(researcher).length, 'the report');
  assert.ok(a.live(researcher).turn());
});

function player(t, token) {
  return code => { const child = spawn(process.execPath, ['-e', code, token], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'], windowsHide: true }); t.after(() => child.kill('SIGKILL')); return child; };
}
// A member whose helper's number is another program's: it can never be stopped.
const stuck = (a, stranger, token) => started(a, 'Stuck', { helperPid: stranger.pid, fenced: false, lease: { port: 1, token } });

for (const way of ['on the page', 'at its own pane']) {
  test(`a second Stop in the same moment answers as the first, given ${way}`, async t => {
    const a = staffed(t, await delegated(t, { working: true })), token = randomUUID(), page = way === 'on the page';
    await stuck(a, player(t, token)('setTimeout(() => {}, 60000)'), token);
    if (page) await started(a, 'Blue');
    await a.say(a.researcher, 'stop everything');
    const first = page ? a.host.stopManager(a.project.id) : a.native.interrupt(a.manager, a.live(a.manager).spec.runtimeSessionId);
    const [one, two, tool] = await Promise.all([first, a.host.stopManager(a.project.id), a.live(a.researcher).call('stop_manager', { reason: 'the owner said stop' })]);
    const named = { ok: false, error: '这些成员没能停下来，可能还在运行：“Stuck”。' };
    if (page) assert.deepEqual(one, named);
    // At its own pane the turn is over before the others look; that Stop has no answer of its own, so the owner reads of the member once.
    assert.deepEqual([two, tool.stopped, tool.membersStopped, tool.reason, a.reports], [named, page, page ? 1 : 0, undefined, page ? [] : [named.error]]);
    assert.match(tool.note, /could not be stopped: "Stuck"/);
  });
}

test('a member that cannot be stopped is named, and one at work beside it ends', async t => {
  const a = staffed(t, await delegated(t)), token = randomUUID(), play = player(t, token);
  const helper = play("const server = require('node:net').createServer(s => s.end(process.argv[1])); server.listen(0, '127.0.0.1', () => process.send(server.address().port));");
  const [port] = await once(helper, 'message'), stranger = play('setTimeout(() => {}, 60000)');
  const runs = await started(a, 'Runs', { helperPid: helper.pid, fenced: false, lease: { port, token } });
  await stuck(a, stranger, token);
  assert.deepEqual(await stopByApp(a), { ok: false, error: '这些成员没能停下来，可能还在运行：“Stuck”。' });
  await ended(a, runs);
  assert.match((await stopByTool(a)).note, /could not be stopped: "Stuck"/);
  assert.equal(stranger.exitCode, null);
});

test('over SSH the server is asked for each member; one it refuses is named and the others are asked all the same', async () => {
  const asked = [], failed = [], ids = [randomUUID(), randomUUID()];
  const remoteConnection = { async request(name, { runId }) { asked.push([name, runId]); return runId === ids[0] ? { status: 'rejected', reason: 'worker_unavailable' } : { status: 'queued' }; } };
  const calls = { local: false, calls: new Map(ids.map(id => [id, { key: id, dispatch: true, done: false, title: id, cwd: '/srv', sourceAgent: 'claude' }])) };
  const { stop } = createCloseRoles({ sessions: new Map([['p', { terminalId: 'p', remoteConnection, calls }]]), store: { findTerminal: () => ({ project: { id: 'p', kind: 'ssh', path: '/srv' } }) },
    AgentCalls, controlMemory: { recordControl() {}, recordControlFact: async () => true }, report: assert.fail, diagnosticLog: { record() {} } });
  assert.equal(await stop('p', { failed: run => failed.push(run.id) }), 1);
  assert.deepEqual([asked, failed], [ids.map(id => ['dispatch-stop', id]), [ids[0]]]);
});

test('stopManager says when the stop is not on the disk, refuses a project without positions, and one lead’s stop leaves its members alone', async t => {
  const a = staffed(t, await delegated(t, { working: true })), { renameSync } = fs;
  const full = t.mock.method(fs, 'renameSync', (from, to) => { if (path.basename(String(to)) === 'stopped') throw Object.assign(new Error('full'), { code: 'ENOSPC' }); return renameSync(from, to); });
  assert.match((await stopByApp(a)).error, /没能保存到磁盘/);
  full.mock.restore();
  assert.equal(a.live(a.manager).turn(), null, 'it is stopped all the same');
  assert.deepEqual(await a.host.stopManager('nobody'), { ok: false, error: '项目不存在。' });
  const one = await app(t);
  await one.native.start(one.project.id, { agent: 'claude' });
  staffed(t, one);
  await one.say(one.project.id, 'go');
  const id = await started(one, 'Blue');
  assert.deepEqual(await one.host.stopManager(one.project.id), { ok: false, error: '这个项目没有分成两个岗位。' });
  assert.ok(one.live(one.manager).turn());
  await stopOnPage(one);
  assert.equal(await endOf(one, id), undefined);
});

test('a turn the CLI begins after the stop ends at once: for a letter it had already, and by itself; the owner’s own message there runs', async t => {
  const a = await split(t);
  a.play.fault = text => text.startsWith('[Agentrix] From the') ? 'hold' : null;
  await handOver(a, 'make it blue', 'Blue');
  await waitFor(() => a.letterOf(a.manager).length, 'the letter');
  const manager = a.live(a.manager);
  assert.equal((await stopByTool(a)).stopped, true);
  for (const input of [manager.last, null]) {
    manager.begin(input);
    await waitFor(() => !manager.turn(), 'the end of that turn');
  }
  await settled(a);
  assert.deepEqual([manager.turn(), manager.stops, a.letterOf(a.manager).length, a.reports], [null, 3, 1, []]);
  await a.say(a.manager, 'go on after all');
  await settled(a);
  assert.ok(manager.turn());
});

test('a stop holds over an app restart, for what waited, what comes and the carry-on, until the owner’s next task', async t => {
  const first = await delegated(t), end = await member(first);
  // The conversation as main binds it, the same one after a restart (dispatch-intake.cjs).
  const bind = a => { a.host.sessions.get(a.manager).roleDeliveryId = 'conversation'; };
  bind(first);
  await stopByTool(first);
  await ends(first, end); await ci(first, 'ci:1'); await advise(first, 'Do not go on.');
  await first.close();
  const a = await app(t, first.disk), file = path.join(a.disk.dir, 'carry-on.json'), from = a.live(a.manager).sent.length;
  bind(a);
  a.host.store.settings.autoUpdate = true;
  createCarryOn({ host: a.host, heldMessages: { unsent: () => [], keep() {} }, file, version: '1', argv: [], report: assert.fail, setTimer() {}, clearTimer() {} }).installing(true);
  assert.equal(fs.existsSync(file), false, 'nothing is noted to go on');
  // Its outbox tells an end again that no conversation had.
  await ends(a, await member(a, a.manager, end.id));
  await settled(a);
  isQuiet(a, from);
  await handOver(a, 'now red', 'Red');
  await waitFor(() => texts(a, from).length === 3, 'all that waited');
  assert.deepEqual([/Do not go on\.[^]*now red/.test(texts(a, from)[0]), texts(a, from)[1].includes(end.id), texts(a, from)[2].includes('ci:1'), a.reports], [true, true, true, []]);
});

test('after a stop and an app restart that opens no pane, the owner’s next task opens the manager with all that waited; advice does not', async t => {
  const first = await delegated(t);
  await stopByTool(first); await advise(first, 'Do not go on.');
  await first.close();
  const a = await reopened(t, first.disk);
  await advise(a, 'Nor now.');
  assert.deepEqual(starts(a), []);
  await handOver(a, 'now red', 'Red');
  await waitFor(() => starts(a).length && a.letterOf(a.manager).length, 'the next task');
  await settled(a);
  assert.match(a.letterOf(a.manager)[0].text, /Do not go on\.[^]*Nor now\.[^]*now red/);
  assert.deepEqual([starts(a).length, a.letterOf(a.manager).length, a.reports], [1, 1, []]);
});

test('a stop while the manager is being opened for a task ends that start, with no failure on the card; the next task opens it', async t => {
  const first = await delegated(t), opened = Promise.withResolvers();
  let held = false;
  await first.close();
  const a = await reopened(t, first.disk, { opens: () => held && opened.promise });
  held = true;
  await handOver(a, 'now red', 'Red');
  await waitFor(() => starts(a).length, 'the start');
  assert.deepEqual(await stopByApp(a), { ok: true });
  held = false;
  opened.resolve();
  await settled(a);
  assert.deepEqual([starts(a).length, a.host.startupErrors.get(a.manager), a.live(a.manager)], [1, undefined, undefined]);
  await handOver(a, 'now green', 'Green');
  await waitFor(() => a.live(a.manager)?.turn(), 'the next task');
  assert.deepEqual([starts(a).length, a.reports], [2, []]);
});

for (const conductor of [true, false]) {
  test(`a join${conductor ? '' : ' by switching the conductor mode off'} lets a stopped manager go on with what was held`, async t => {
    const a = await delegated(t), end = await member(a);
    await stopByTool(a);
    await ends(a, end); await advise(a, 'Mind the old browsers.');
    if (conductor) assert.deepEqual(a.host.leadPositions.join(a.project.id), { ok: true });
    else {
      const { config, routing } = a.host.routing.seatsInfo(a.project.id);
      assert.equal(a.host.routing.setRouting('project', a.project.id, { ...config, conductor: false }, routing.digest).ok, true);
    }
    const old = a.manager, all = () => a.runs.filter(run => run.spec.terminalId === old).flatMap(run => run.sent.map(({ text }) => text));
    await waitFor(() => { a.live(old)?.finish(); return all().some(text => text.includes('Mind the old browsers.')); }, 'the advice');
    // Without conductor mode the end of a member waits, as for any lead.
    if (conductor) await waitFor(() => all().some(text => text.includes(end.id)), 'the end of the member');
    a.live(old).finish(); await settled(a);
    assert.deepEqual([all().filter(text => text.includes('Mind the old browsers.')).length, all().filter(text => text.includes(end.id)).length, a.reports], [1, conductor ? 1 : 0, []]);
  });
}

test('one lead and the Researcher are woken by the end of a member after a stop, as ever', async t => {
  const one = await app(t);
  await one.native.start(one.project.id, { agent: 'claude' });
  await one.say(one.project.id, 'go');
  await stopOnPage(one);
  await ends(one, await member(one));
  assert.deepEqual([texts(one).length, !!one.live(one.manager).turn()], [2, true]);
  const two = await split(t), { researcher } = two;
  await two.say(researcher, 'look around');
  await two.native.interrupt(researcher, two.live(researcher).spec.runtimeSessionId);
  await ends(two, await member(two, researcher), researcher);
  assert.ok(two.live(researcher).turn());
});
