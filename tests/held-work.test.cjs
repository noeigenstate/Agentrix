// What was at work as the owner quit waits at the next start: nothing wakes it until the owner clicks or writes, and then it hears of it in one message. So does
// what could not go on in time. The app is that of carry-on.test.cjs; leave() is a quit, and an app that is only left behind has crashed. The last tests have
// the letters and members of two positions beside it, in the app of positions-joined.test.cjs.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { leadRunRegistry, isNoticeText } = require('../electron/features/agents/lead-runs.cjs');
const { createRoleArtifacts } = require('../integration/role-artifacts.cjs');
const { registerQuit } = require('../electron/app/process-lifecycle.cjs');
const { MINUTE, HOUR, SECOND, atWork, folder, held, roleOf, startApp, textsTo } = require('./carry-on.test.cjs');
const joined = require('./positions-joined.test.cjs');

const OK = { ok: true };
const system = (app, id) => app.host.nativeSessions.send(id, app.host.sessions.get(id).nativeRuntimeSessionId, { clientMessageId: randomUUID(), text: 'a role ended' }, 'system');
// Three projects at work, the first with two positions (or one lead) and a member, closed by the owner.
async function quit(t, { oneLead = false, ...options } = {}) {
  const directory = folder(t), app = await startApp(t, directory, { keeps: true, more: 2, ...options }), role = roleOf('backend'), [, one, two] = app.store.projects.map(({ id }) => id);
  if (!oneLead) Object.assign(app.store.projects[0], { positions: { researcher: app.second, manager: app.first } });
  app.store.updateSettings({ autoUpdate: true });
  for (const id of [app.first, app.second, one, two]) await app.say(id);
  atWork(app, app.first, [role]);
  await app.pass();
  app.store.setRestore(one, { interrupted: true });
  await app.leave();
  return { directory, app, role, one, two, next: more => startApp(t, directory, { keeps: true, ...options, ...more }) };
}
// The click, with the test's own clock running until it has its answer.
async function click(app, projectId) {
  let answer = null;
  void app.carryOn.goOn(projectId).then(value => { answer = value; });
  for (let i = 0; i < 400 && !answer; i++) { await app.pass(SECOND); await app.opened; }
  await app.pass(SECOND);
  return answer;
}

test('after a quit nothing starts by itself in any project; a click lets those of its project go on, each with one message', async t => {
  const before = await quit(t), { first, second } = before.app, { one, role } = before, app = await before.next();
  assert.notEqual(app.store.findTerminal(one).record.restore.interrupted, true, 'nor is its turn continued');
  for (const id of [first, second, one]) assert.deepEqual([await system(app, id).then(({ status }) => status), app.carryOn.holds(id), app.carryOn.goesOn(id)], ['rejected', true, false]);
  await app.pass(HOUR);
  assert.deepEqual(app.sent, [], 'however long');
  assert.deepEqual(app.store.projects.map(({ id }) => app.carryOn.heldWork(id)?.reason), ['quit', 'quit', 'quit']);
  assert.equal(typeof app.carryOn.heldWork(first).at, 'number');

  assert.deepEqual(await Promise.all([click(app, first), app.carryOn.goOn(first)]), [OK, OK], 'pressed twice');
  assert.deepEqual(app.sent.map(({ id }) => id).sort(), [first, second].sort());
  const [text] = textsTo(app, first);
  assert.ok(text.includes(`closed by the owner and is open again. The owner lets this conversation go on now. Roles cut off: backend (${role.key}). Go on with`), text);
  assert.ok(isNoticeText(text) && !/[\r\n]/.test(text), 'known again as the app\'s own in a history');
  assert.ok(app.host.hasRoleNotice(first, { id: role.key, kind: 'finished' }), 'its end brings no second notice');
  assert.deepEqual([app.carryOn.heldWork(first), app.carryOn.heldWork(one).reason, app.carryOn.holds(first)], [null, 'quit', false]);
  assert.deepEqual([await app.carryOn.goOn(first), await app.carryOn.goOn('nobody')], [OK, { ok: false, error: '项目不存在。' }]);
  app.clis.get(first).finish();
  assert.equal((await system(app, first)).status, 'consumed', 'it is woken as usual again');
  await app.pass(10 * MINUTE);
  assert.deepEqual([app.sent.length, app.reports], [3, []]);
});

test('new words of the owner let it go on too: they go first and alone, and the one message follows their turn', async t => {
  const { next, one, two } = await quit(t), app = await next();
  await app.say(one, 'do this instead');
  assert.deepEqual([app.carryOn.holds(one), app.carryOn.heldWork(one), app.carryOn.heldWork(two).reason], [false, null, 'quit']);
  await app.pass(10 * MINUTE);
  assert.deepEqual(textsTo(app, one), ['do this instead']);
  app.clis.get(one).finish();
  await app.pass(3 * SECOND);
  app.clis.get(one).finish();
  await app.pass(10 * MINUTE);
  assert.deepEqual([textsTo(app, one).length, textsTo(app, two).length], [2, 0]);
  assert.match(textsTo(app, one)[1], /closed by the owner/);
  await app.say(two, 'and here');
  app.clis.get(two).finish('failed');
  await app.pass(10 * MINUTE);
  assert.deepEqual([textsTo(app, two), app.carryOn.heldWork(two).reason], [['and here'], 'quit'], 'a turn that failed leaves it to the owner again');
});

test('a cut-off member\'s own end is to wait for the one message after the owner\'s words, which names it, or for the owner\'s Stop', async t => {
  for (const stops of [false, true]) {
    const { next, role, app: { first } } = await quit(t), app = await next(), tells = () => app.carryOn.tells(first, role.key);
    await app.say(first, 'do this instead');
    await app.pass(5 * SECOND);
    assert.deepEqual([tells(), app.carryOn.tells(first, 'another'), app.carryOn.tells(app.second, role.key)], [true, false, false]);
    if (stops) await app.stop(first); else app.clis.get(first).finish();
    await app.pass(5 * SECOND);
    const named = textsTo(app, first).filter(text => text.includes(role.key));
    assert.deepEqual([tells(), app.host.hasRoleNotice(first, { id: role.key, kind: 'finished' }), named.length], [false, !stops, stops ? 0 : 1]);
  }
});

test('a second quit in a row, and a crash while it waits, keep it, and the owner\'s Stop ends it', async t => {
  const { next, one, two, role, app: { first } } = await quit(t);
  await (await next()).leave();
  const crashed = await next();
  await crashed.pass(5 * SECOND);
  const again = await next({ ended: true });
  await again.pass(MINUTE);
  assert.deepEqual([crashed.sent, again.sent, again.carryOn.heldWork(one).reason], [[], [], 'quit']);
  await again.stop(two);
  assert.equal(again.carryOn.heldWork(two), null);
  const last = await next({ ended: true });
  assert.deepEqual([last.carryOn.heldWork(two), await click(last, one), await click(last, first)], [null, OK, OK]);
  assert.deepEqual([textsTo(last, one).length, textsTo(last, two), textsTo(last, first)[0].includes(role.key)], [1, [], true]);
});

test('an app that ends as it tells after a click tells it once in all', async t => {
  for (const arrived of [true, false]) {
    const { next, one } = await quit(t), app = await next();
    app.answer = () => { throw new Error('the app ended here'); };
    void app.carryOn.goOn(one); await app.pass();
    const again = await next({ restore: false, ended: true });
    again.saved = () => arrived;
    await again.open(one); await again.pass(2 * SECOND);
    assert.deepEqual([again.sent, again.carryOn.heldWork(one)?.reason ?? null], [[], arrived ? null : 'quit']);
    await click(again, one);
    assert.equal(again.sent.length, arrived ? 0 : 1);
  }
});

test('what an end of the app left untold is held by a quit, and so is work a quit could not write down', async t => {
  const directory = folder(t), before = await startApp(t, directory, { keeps: true });
  await before.say(before.second); await before.pass();
  const silent = await startApp(t, directory, { keeps: true, ended: true, restore: false });
  await silent.leave();
  assert.deepEqual(held(silent.record()), [before.second, 'quit']);
  const app = await startApp(t, directory, { keeps: true });
  await click(app, app.first);
  assert.match(app.sent[0].text, /closed unexpectedly/);
  await app.pass(); // at work as Windows shuts down: nobody calls closing()
  const last = await startApp(t, directory, { keeps: true });
  await last.pass(10 * MINUTE);
  assert.deepEqual([last.sent, last.carryOn.heldWork(last.first).reason], [[], 'quit']);
});

test('late: after 5 minutes without its conversation, or 24 hours, it waits with the button, and a click that cannot open it says so', async t => {
  const directory = folder(t), before = await startApp(t, directory, { keeps: true });
  await before.say(before.second); await before.pass();
  const slow = await startApp(t, directory, { keeps: true, ended: true, restore: false });
  await slow.pass(6 * MINUTE);
  assert.deepEqual(slow.carryOn.heldWork(slow.first)?.reason, 'late');
  slow.host.openConversation = async id => { slow.host.startupErrors.set(id, 'no sign-in'); };
  assert.deepEqual(await click(slow, slow.first), { ok: false, error: 'no sign-in' });
  slow.host.openConversation = async () => {};
  assert.match((await click(slow, slow.first)).error, /5 分钟/);
  slow.host.sessions.set(slow.second, { terminalId: slow.second, status: 'shell' });
  assert.match((await click(slow, slow.first)).error, /终端/);
  slow.host.sessions.delete(slow.second);
  slow.host.openConversation = id => slow.open(id);
  assert.deepEqual([await click(slow, slow.first), slow.sent.length, slow.record()], [OK, 1, null]);

  const other = folder(t), crashed = await startApp(t, other, { keeps: true });
  await crashed.say(crashed.second); await crashed.pass();
  const late = await startApp(t, other, { keeps: true, ended: true, closedAt: -25 * HOUR });
  await late.pass(10 * MINUTE);
  assert.deepEqual([late.sent, late.carryOn.heldWork(late.first)], [[], { at: -25 * HOUR, reason: 'late' }]);
  await click(late, late.first);
  assert.equal(late.sent.length, 1);
});

test('an update installed with automatic updates off counts as a quit, whose message still tells of the update, or that it was not installed', async t => {
  for (const [version, words] of [['1.1.0', /updated from 1\.0\.0 to 1\.1\.0/], ['1.0.0', /was not installed/]]) {
    const directory = folder(t), before = await startApp(t, directory);
    before.store.updateSettings({ autoUpdate: false });
    await before.say(before.second);
    before.carryOn.installing(true);
    await before.leave();
    const app = await startApp(t, directory, { version });
    await app.pass(10 * MINUTE);
    assert.deepEqual([app.sent, app.carryOn.heldWork(app.first).reason], [[], 'quit']);
    await click(app, app.first);
    assert.match(app.sent[0].text, words);
    assert.ok(isNoticeText(app.sent[0].text));
  }
});

// What terminal:close does (features/terminal/ipc.cjs).
async function closePane(app, id) { await app.host.nativeSessions.forget(id); app.host.disposeTerminal(id); app.store.removeTerminal(id); }

test('a conversation whose pane was closed is gone: no line, no blank conversation by the click, and what is at work there next is held by itself', async t => {
  const directory = folder(t), before = await startApp(t, directory, { keeps: true }), { first } = before, role = roleOf('backend');
  await before.say(first); atWork(before, first, [role]); await before.pass(); await before.leave();
  const app = await startApp(t, directory, { keeps: true });
  assert.equal(app.carryOn.heldWork(first).reason, 'quit');
  await closePane(app, first);
  assert.deepEqual([app.carryOn.heldWork(first), app.carryOn.holds(first), await click(app, first), app.opened, app.sent], [null, false, OK, undefined, []]);
  await app.open(first);
  assert.equal((await system(app, first)).status, 'consumed', 'a new conversation there is woken as usual');
  await app.leave();
  const next = await startApp(t, directory, { keeps: true });
  assert.deepEqual([next.carryOn.heldWork(first).reason, await click(next, first), next.sent.length, next.sent[0].text.includes(role.key)], ['quit', OK, 1, false]);

  const other = folder(t), crashed = await startApp(t, other, { keeps: true });
  await crashed.say(crashed.first); await crashed.pass();
  const opening = await startApp(t, other, { keeps: true, ended: true, restore: false });
  opening.store.removeTerminal(opening.first);
  await opening.pass(6 * MINUTE);
  assert.deepEqual([opening.carryOn.heldWork(opening.first), opening.record()], [null, null], 'nor is one closed as it opened late');
});

test('a notice that is answered only as the app closes takes nothing off the record, by a quit or an update', async t => {
  for (const update of [false, true]) for (const status of ['consumed', 'rejected']) {
    const directory = folder(t), before = await startApp(t, directory, { keeps: true }), { first, second } = before, both = [first, second].sort(), role = roleOf('backend');
    await before.say(first); await before.say(second); atWork(before, first, [role]); await before.pass();
    const app = await startApp(t, directory, { keeps: true, ended: true }), { nativeSessions } = app.host, { send } = nativeSessions, asked = Promise.withResolvers(), gate = Promise.withResolvers();
    nativeSessions.send = async (id, ...rest) => {
      if (id === first) { asked.resolve(); await gate.promise; if (status === 'rejected') return { status }; }
      return send.call(nativeSessions, id, ...rest);
    };
    const passing = app.pass();
    await asked.promise;
    if (update) app.carryOn.installing(true); else app.carryOn.closing();
    app.host.quitting = true;
    gate.resolve(); await passing; await app.quit();
    const next = await startApp(t, directory, { keeps: true, ...(update && { version: '1.1.0' }) }), why = `${update ? 'update' : 'quit'}, ${status}`;
    assert.equal(app.host.hasRoleNotice(first, { id: role.key, kind: 'finished' }), false, 'the end of its member, which it left to a notice of its own, is still to be told');
    assert.deepEqual(both.map(next.carryOn.holds), [!update, !update], why);
    if (update) await next.pass(); else await click(next, first);
    assert.deepEqual(next.sent.map(({ id }) => id).sort(), both, why);
  }
});

test('the owner\'s words, then a second quit: the one message names the members, the letters and the open request of both times', async t => {
  for (const conductor of [true, false]) {
    const { next, role, app: { first } } = await quit(t, { conductor }), app = await next(), later = roleOf('frontend');
    await app.say(first, 'do this instead');
    app.host.leadPositions = { carried: id => id === first ? ['task 2 "Red"'] : [] };
    atWork(app, first, [later]); app.clis.get(first).ask();
    await app.pass(3 * SECOND); await app.leave();
    const last = await next();
    await last.pass(MINUTE);
    assert.deepEqual([last.sent, last.carryOn.heldWork(first).reason], [[], 'quit']);
    await click(last, first);
    const [text, ...more] = textsTo(last, first);
    assert.ok([role.key, later.key, 'task 2 "Red"', 'cut off unanswered', 'closed by the owner'].every(part => text.includes(part)), text);
    assert.deepEqual(more, []);
  }
});

test('a quit writes it before any conversation is closed', async () => {
  const steps = [], handlers = {}, { promise, resolve } = Promise.withResolvers();
  registerQuit({ app: { on: (name, run) => { handlers[name] = run; }, quit: resolve }, platform: 'win32', report: assert.fail, sessions: new Map(), fs: {}, path: {},
    keepWork: () => steps.push('kept'), nativeSessions: { close: async () => { steps.push('closed'); } }, projectAccounts: { close() {} },
    codexAccounts: { dispose() {} }, claudeAccounts: { dispose() {} }, dashboard: { waitForQuit() {} },
    disposeDispatchInbox() {}, cleanupAskpass() {} });
  handlers['before-quit']({ preventDefault() {} });
  await promise;
  assert.deepEqual(steps, ['kept', 'closed']);
});

// The manager works on Blue with Red waiting behind it as the owner quits, and a member of it ended meanwhile.
async function quitAtWork(t) {
  const { split, handOver, settled, waitFor, app } = joined, before = await split(t, {}, { carries: {} });
  await handOver(before, 'make it blue', 'Blue');
  await waitFor(() => before.letterOf(before.manager).length, 'the letter');
  await handOver(before, 'and red', 'Red');
  await before.quit();
  const a = await app(t, before.disk, { carries: {} }), id = randomUUID(), at = Date.now();
  const end = { id, type: 'finished', name: 'backend', role: 'backend', status: 'completed', result: 'done' };
  const root = fs.mkdtempSync(path.join(a.disk.dir, 'roles-')), artifacts = await createRoleArtifacts(root);
  await leadRunRegistry(a.host.sessions.get(a.manager).bootstrapFile, root, new Map(), Date.now).save([{ id, seat: 'backend', title: 'Part', cwd: a.project.path,
    out: path.join(artifacts.folder, 'answer.md'), artifacts, agent: 'claude', allow: [], readOnly: false, calledAt: at, observedStartAt: at }]);
  void a.host.roleEnded(a.host.sessions.get(a.manager), a.project, end, () => {});
  await settled(a); await settled(a);
  return { a, end, all: () => a.live(a.manager).sent.map(({ text }) => text) };
}

test('a cut-off member\'s own end, come before the owner\'s words or during their turn, is told within the one message, and by itself where the owner\'s Stop ends that', async t => {
  for (const early of [false, true]) for (const stops of [false, true]) {
    const { next, role, app: { first } } = await quit(t, { oneLead: true }), app = await next(), cli = () => app.clis.get(first), named = () => textsTo(app, first).filter(text => text.includes(role.key));
    const end = { id: role.key, type: 'finished', name: 'backend', role: 'backend', status: 'failed', reason: 'restart-interrupted' };
    const ends = async () => { void app.host.roleEnded(app.host.sessions.get(first), app.store.projects[0], end, () => {}); await app.pass(5 * SECOND); };
    if (early) await ends();
    await app.say(first, 'do this instead');
    if (!early) await ends();
    await app.pass(5 * SECOND);
    assert.deepEqual(named(), [], 'not ahead of the one message');
    if (stops) await app.stop(first);
    cli().finish();
    await app.pass(5 * SECOND);
    cli().finish();
    await app.pass(10 * MINUTE);
    assert.equal(named().length, 1);
    assert.equal(named()[0].includes('closed by the owner'), !stops);
  }
});

test('waiting letters and the end of a member wake nobody after a quit; the click brings them all', async t => {
  const { a, end, all } = await quitAtWork(t), { waitFor } = joined;
  assert.deepEqual([all(), a.host.carryOn.heldWork(a.project.id).reason], [[], 'quit']);
  assert.deepEqual(await a.host.carryOn.goOn(a.project.id), OK);
  await waitFor(() => { a.live(a.manager).finish(); return all().some(text => text.includes('and red')) && all().some(text => text.includes(end.id)); }, 'all that waited');
  assert.match(all()[0], /closed by the owner[^]*Letters of the turn that was cut off: task 1 "Blue"/);
  assert.deepEqual([all().filter(text => text.includes('closed by the owner')).length, all().filter(text => text.includes(end.id)).length, a.reports], [1, 1, []]);
});

test('a new task of the owner\'s lets the manager that waits go on: the task goes first, the one message after it', async t => {
  const { a, all } = await quitAtWork(t), { handOver, settled, waitFor } = joined;
  await handOver(a, 'fix the spelling', 'Spelling');
  await waitFor(() => all().length, 'the task');
  assert.ok(all()[0].includes('fix the spelling'), all()[0]);
  await waitFor(() => { a.live(a.manager).finish(); return all().some(text => text.includes('closed by the owner')); }, 'the message');
  a.live(a.manager).finish(); await settled(a);
  assert.deepEqual([all().filter(text => text.includes('closed by the owner')).length, a.host.carryOn.heldWork(a.project.id)], [1, null]);
});

test('a manager without a turn whose letter waits as the owner quits is held too: the work goes out only with the click', async t => {
  const { split, handOver, settled, waitFor, app } = joined, opened = await split(t, {}, { carries: {} });
  await opened.quit();
  const before = await app(t, opened.disk, { carries: {}, fault: text => text.startsWith('[Agentrix] From the') ? 'reject' : null });
  await handOver(before, 'make it blue', 'Blue');
  await waitFor(() => before.letterOf(before.manager).length, 'the refused letter');
  assert.ok(!before.host.sessions.get(before.manager).activitySnapshot, 'it had no turn');
  await before.quit();
  const a = await app(t, opened.disk, { carries: {} }), all = () => a.live(a.manager).sent.map(({ text }) => text);
  await settled(a);
  assert.deepEqual([all(), a.host.carryOn.heldWork(a.project.id)?.reason], [[], 'quit']);
  assert.deepEqual(await a.host.carryOn.goOn(a.project.id), OK);
  await waitFor(() => { a.live(a.manager).finish(); return a.letterOf(a.manager).length; }, 'the letter');
});

test('so is a manager nobody ever wrote to, whose program keeps no conversation yet and opens another one at the next start', async t => {
  const { handOver, settled, waitFor, app } = joined, before = await app(t, {}, { carries: {}, fault: text => text.startsWith('[Agentrix] From the') ? 'reject' : null });
  assert.deepEqual(before.host.leadPositions.split(before.project.id), OK);
  await before.ready(before.researcher);
  await before.native.start(before.manager, { agent: 'claude' }).catch(() => {});
  await before.ready(before.manager);
  await handOver(before, 'make it blue', 'Blue');
  await waitFor(() => before.letterOf(before.manager).length, 'the refused letter');
  await before.quit();
  before.host.store.setRestore(before.manager, { threadId: null });
  const a = await app(t, before.disk, { carries: {}, closed: true }), all = () => a.live(a.manager).sent.map(({ text }) => text);
  await a.host.startPosition(a.project.id, a.manager);
  await a.ready(a.manager);
  await settled(a);
  assert.deepEqual([all(), a.host.carryOn.heldWork(a.project.id)?.reason], [[], 'quit']);
  assert.deepEqual(await a.host.carryOn.goOn(a.project.id), OK);
  await waitFor(() => { a.live(a.manager).finish(); return a.letterOf(a.manager).length; }, 'the letter');
});

test('Send now is no Stop: what waited goes on after a crash, and a conversation that is held stays so', async t => {
  const directory = folder(t), before = await startApp(t, directory, { keeps: true }), { second } = before;
  await before.say(second);
  await before.stop(second, { keepQueue: true });
  // The message that waited has been heard of before: its turn begins by itself.
  await before.clis.get(second).send({ clientMessageId: randomUUID(), text: 'it waited' });
  await before.pass();
  const app = await startApp(t, directory, { keeps: true, ended: true });
  await app.pass();
  assert.deepEqual(app.sent.map(({ id }) => id), [second]);

  const { next, one } = await quit(t), again = await next();
  await again.stop(one, { keepQueue: true });
  assert.equal(again.carryOn.heldWork(one)?.reason, 'quit');
  await again.stop(one);
  assert.equal(again.carryOn.heldWork(one), null);
});
