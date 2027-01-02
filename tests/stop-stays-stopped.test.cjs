// What the owner's Stop of the manager found under way or waiting stays paused, task by task, until the owner resumes it. The app and its played CLIs are
// those of positions-joined.test.cjs.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { leadRunRegistry, isNoticeText } = require('../electron/features/agents/lead-runs.cjs');
const { createRoleArtifacts } = require('../integration/role-artifacts.cjs');
const { adapterOf } = require('../electron/features/cli-adapters/registry.cjs');
const { createHeldMessages } = require('../electron/app/typed-drafts.cjs');
// The app of that file has no store of the messages an update keeps: keeping.held, where a test gives one, is the router's, as main.cjs wires it.
const native = require('../electron/features/native-session/index.cjs'), { createNativeSessions } = native, keeping = { held: null, reads: [] };
// keeping.reads: what the router tells of the owner's messages the CLIs have read.
native.createNativeSessions = ({ onOwnerRead, ...options }) => createNativeSessions({ ...options, heldMessages: keeping.held,
  ...(onOwnerRead && { onOwnerRead(...read) { keeping.reads.push(read); onOwnerRead(...read); } }) });
const { app, split, settled, handOver, waitFor } = require('./positions-joined.test.cjs');

const texts = (a, from = 0) => a.live(a.manager).sent.slice(from).map(({ text }) => text);
const states = a => a.letters.timedTasks(a.project.id).map(({ state }) => state);
// A member's run in the manager's own signed list, and its end as it comes.
async function member(a, ownerTask, id = randomUUID()) {
  const root = fs.mkdtempSync(path.join(a.disk.dir, 'roles-')), artifacts = await createRoleArtifacts(root), at = Date.now();
  await leadRunRegistry(a.host.sessions.get(a.manager).bootstrapFile, root, new Map(), Date.now).save([{ id, seat: 'backend', title: 'Part', cwd: a.project.path,
    out: path.join(artifacts.folder, 'answer.md'), artifacts, agent: 'claude', allow: [], readOnly: false, calledAt: at, observedStartAt: at, ownerTask }]);
  return { id, type: 'finished', name: 'backend', role: 'backend', status: 'completed', result: 'done' };
}
const ends = (a, event) => a.host.roleEnded(a.host.sessions.get(a.manager), a.project, event, () => {});
// Blue under way, Release behind it, and the owner's Stop.
async function stopped(t) {
  const a = await split(t);
  await handOver(a, 'make it blue', 'Blue');
  await waitFor(() => a.letterOf(a.manager).length, 'the first task');
  await handOver(a, 'then publish it', 'Release');
  assert.deepEqual(await a.host.stopManager(a.project.id), { ok: true });
  await settled(a);
  return a;
}
async function tell(a, name, given) {
  a.live(a.researcher).finish();
  await a.say(a.researcher, 'the words of the owner');
  const answer = await a.live(a.researcher).call(name, given);
  a.live(a.researcher).finish(); await settled(a);
  return answer;
}
// The files of a stop and of the letters as an earlier version left them, without this mark of theirs.
function dropKey(dir, dropped) {
  for (const name of fs.readdirSync(dir, { recursive: true })) {
    const file = path.join(dir, name);
    if (path.basename(name) !== 'stopped' && !/^letters-[\w-]+\.json$/.test(path.basename(name))) continue;
    fs.writeFileSync(file, JSON.stringify(JSON.parse(fs.readFileSync(file, 'utf8')), (key, value) => key === dropped ? undefined : value));
  }
}

for (const then of ['', ', over a restart', ', over an update from a version that kept the stop alone']) {
  test(`after a Stop a new task goes out alone, and each older one only as the owner resumes it${then}`, async t => {
    let a = await stopped(t);
    if (then) {
      await a.close();
      if (then.includes('update')) dropKey(a.disk.dir, 'paused');
      a = await app(t, a.disk);
    }
    const from = texts(a).length, end = await member(a, 1);
    await ends(a, end); await settled(a);
    assert.deepEqual([texts(a, from), states(a)], [[], ['paused', 'paused']]);

    const saved = await handOver(a, 'fix the spelling', 'Spelling');
    await waitFor(() => texts(a, from).length, 'the new task'); await settled(a);
    const [notice] = texts(a, from);
    assert.match(saved.paused, /task 1 "Blue", task 2 "Release"[^]*hand_over/);
    assert.match(notice, /^\[Agentrix\] From the Researcher · task 3 "Spelling"[^]*fix the spelling\n\n\[Agentrix\] Paused by the owner's Stop: task 1 "Blue", task 2 "Release"\. Do not touch/);
    assert.deepEqual([texts(a, from).length, notice.includes('publish'), isNoticeText(notice), states(a)], [1, false, true, ['paused', 'paused', 'working']], 'the member’s end is held too');
    await assert.rejects(a.live(a.manager).call('start_role', { ownerTask: 1, seat: 'backend', title: 'x', brief: 'x' }), /Task 1 is paused/);
    a.live(a.manager).finish(); await settled(a);

    await tell(a, 'tell_manager', { task: 2, text: 'In the evening.' });
    assert.equal(texts(a, from).filter(text => text.includes('evening')).length, 0, 'words on a paused task wait with it');
    assert.match((await tell(a, 'manager_status', {})).paused, /task 2 "Release"/);
    assert.equal((await tell(a, 'hand_over', { task: 2, title: 'Release' })).resumed, true);
    await waitFor(() => texts(a, from).some(text => text.includes('publish')), 'the release');
    const release = texts(a, from).find(text => text.includes('publish'));
    assert.match(release, /then publish it[^]*evening[^]*paused by the owner's Stop\. The owner lets it go on again[^]*Paused by the owner's Stop: task 1 "Blue"\. Do/);
    a.live(a.manager).finish(); await settled(a);

    assert.equal(texts(a, from).some(text => text.includes(end.id)), false);
    assert.deepEqual([await a.host.resumeTask(a.project.id, 1), await a.host.resumeTask(a.project.id, 1)], [{ ok: true }, { ok: true }]);
    await waitFor(() => texts(a, from).some(text => text.includes(end.id)), 'the end of the member');
    assert.equal(texts(a, from).filter(text => /word on task 1 "Blue"[^]*go on again/.test(text)).length, 1, 'pressed twice, told once');
    assert.deepEqual([states(a), a.letters.paused(a.project.id), a.reports], [['working', 'working', 'working'], [], []]);
  });
}

test('Continue wakes a manager that is still stopped, with that task alone; what it cannot do it says', async t => {
  const a = await stopped(t), from = texts(a).length, { renameSync } = fs;
  assert.deepEqual(await a.host.resumeTask(a.project.id, 9), { ok: false, error: '没有这个任务。' });
  assert.deepEqual(await a.host.resumeTask('nobody', 1), { ok: false, error: '项目不存在。' });
  const full = t.mock.method(fs, 'renameSync', (source, to) => {
    if (path.basename(String(to)).startsWith('letters-')) throw Object.assign(new Error('full'), { code: 'ENOSPC' });
    return renameSync(source, to);
  });
  assert.deepEqual(await a.host.resumeTask(a.project.id, 2), { ok: false, error: '没能保存到磁盘，什么也没有变。请再试一次。' });
  full.mock.restore();
  assert.deepEqual([states(a), texts(a, from)], [['paused', 'paused'], []]);
  assert.deepEqual(await a.host.resumeTask(a.project.id, 2), { ok: true });
  await waitFor(() => texts(a, from).length, 'the release');
  assert.match(texts(a, from)[0], /task 2 "Release"[^]*then publish it[^]*Paused by the owner's Stop: task 1 "Blue"\./);
  assert.deepEqual(states(a), ['paused', 'working']);
});

test('the task after a Stop still gets its notice when the manager leaves it, whatever is paused', async t => {
  const a = await stopped(t);
  await ends(a, await member(a, 1));
  await handOver(a, 'fix the spelling', 'Spelling');
  await waitFor(() => a.live(a.manager).turn(), 'the new task');
  a.live(a.manager).finish();
  const told = () => a.live(a.researcher).sent.filter(({ text }) => text.includes('without a report on task')).map(({ text }) => /task (\d+)/.exec(text)[1]);
  await waitFor(() => told().length, 'the notice');
  await settled(a);
  assert.deepEqual(told(), ['3']);
});

const toLead = (a, id) => a.runs.filter(run => run.spec.terminalId === id).flatMap(run => run.sent).map(({ text }) => text);
async function pausedAtOneLead(t, conductor) {
  let a = await stopped(t);
  // The alert for the work from before the split is another matter.
  a.project.owedBefore = undefined;
  const { manager } = a, end = await member(a, 1), from = toLead(a, manager).length;
  await ends(a, end);
  if (conductor) assert.deepEqual(a.host.leadPositions.join(a.project.id), { ok: true });
  else {
    const { config, routing } = a.host.routing.seatsInfo(a.project.id);
    assert.equal(a.host.routing.setRouting('project', a.project.id, { ...config, conductor: false }, routing.digest).ok, true);
  }
  const notices = () => toLead(a, manager).filter(text => text.includes('are one lead again'));
  // Its new instructions come first.
  await waitFor(() => { if (!notices().length) a.live(manager)?.finish(); return notices().length; }, 'the notice');
  const [notice] = notices();
  assert.match(notice, /paused by the owner's Stop: task 1 "Blue", task 2 "Release"\. Start none until the owner says so\.[^]*task 2 "Release"[^]*then publish it/);
  assert.equal(isNoticeText(notice), true);
  const [, alerts] = a.told();
  a.live(manager).finish(); await settled(a);
  assert.deepEqual([notices().length, a.letters.paused(a.project.id).map(({ no }) => no), a.told()[1]], [1, [1, 2], alerts], 'and no alert comes of it');
  assert.equal(toLead(a, manager).slice(from).some(text => text.includes(end.id)), false, 'nor does the end of its member wake it');
  if (conductor) {
    await a.say(manager, 'go on with the blue one');
    await waitFor(() => { a.live(manager).finish(); return toLead(a, manager).some(text => text.includes(end.id)); }, 'the end, once the owner spoke');
  }
  await a.close();
  a = await app(t, a.disk);
  await settled(a); await settled(a);
  assert.deepEqual([notices(), a.reports], [[], []], 'told once');
}
test('a join resumes no paused task: the one lead hears of them once, also over a restart, and nothing of them runs', t => pausedAtOneLead(t, true));
test('conductor mode off resumes no paused task either', t => pausedAtOneLead(t, false));

// The Researcher is in a turn on the owner's words as they stop the manager, which has Blue under way. heard: what the schedules heard of the owner's work.
async function stoppedMidTurn(t, disk) {
  const a = await split(t, disk), heard = [];
  a.host.schedules = { hearTask: id => heard.push(id) };
  await handOver(a, 'make it blue', 'Blue');
  await waitFor(() => a.letterOf(a.manager).length, 'the first task');
  a.live(a.manager).finish(); await settled(a);
  a.live(a.researcher).finish();
  heard.length = 0;
  await a.say(a.researcher, 'then publish it');
  return Object.assign(a, { heard, from: texts(a).length });
}
const isHeldBack = (a, from = a.from) => assert.deepEqual([texts(a, from), states(a), a.reports], [[], ['paused', 'paused'], []]);
const once = (a, from, words) => assert.equal(texts(a, from).filter(text => text.includes(words)).length, 1);

for (const [name, restart, resume] of [['by Continue', false, a => a.host.resumeTask(a.project.id, 2)],
  ['by the owner’s next words, over a restart', true, a => tell(a, 'hand_over', { task: 2, title: 'Release' })]]) {
  test(`words from before the Stop, handed over after it, are paused at once and go out once resumed ${name}`, async t => {
    let a = await stoppedMidTurn(t), { from } = a;
    const { heard } = a, researcher = a.live(a.researcher);
    assert.deepEqual(await a.host.stopManager(a.project.id), { ok: true });
    const release = await researcher.call('hand_over', { title: 'Release' });
    assert.deepEqual([release.saved, release.task], [true, 2]);
    assert.match(release.waits, /^Nobody works on it: [^]*task 2, so it waits, paused/);
    assert.match(release.paused, /task 1 "Blue", task 2 "Release"[^]*call hand_over in that turn with its number[^]*Continue/);
    const blue = await researcher.call('hand_over', { task: 1, title: 'Blue' });
    assert.deepEqual([blue.resumed, /task 1,/.test(blue.waits)], [undefined, true]);
    isHeldBack(a);
    researcher.finish(); await settled(a);
    isHeldBack(a);
    if (restart) {
      await a.close();
      a = await app(t, a.disk);
      a.host.schedules = { hearTask: id => heard.push(id) };
      await settled(a);
      isHeldBack(a, from = 0);
    }
    assert.deepEqual(heard, []);
    await handOver(a, 'now red', 'Red');
    await waitFor(() => texts(a, from).length, 'the new task');
    a.live(a.manager).finish(); await settled(a);
    assert.match(texts(a, from)[0], /^\[Agentrix\] From the Researcher · task 3 "Red"[^]*Paused by the owner's Stop: task 1 "Blue", task 2 "Release"\./);
    assert.deepEqual([texts(a, from).some(text => text.includes('publish')), states(a), heard], [false, ['paused', 'paused', 'working'], [a.manager]]);
    await resume(a);
    await waitFor(() => texts(a, from).some(text => text.includes('publish')), 'the release');
    a.live(a.manager).finish(); await settled(a);
    once(a, from, 'then publish it\n');
    assert.deepEqual([states(a), a.reports], [['paused', 'working', 'working'], []]);
  });
}

test('a waiting letter of a version that did not mark older words wakes nobody, and goes with the next ones', async t => {
  let a = await stoppedMidTurn(t);
  await a.host.stopManager(a.project.id);
  await a.live(a.researcher).call('hand_over', { title: 'Release' });
  await a.close();
  for (const key of ['stale', 'paused']) dropKey(a.disk.dir, key);
  a = await app(t, a.disk);
  await settled(a);
  assert.deepEqual([texts(a), states(a)], [[], ['paused', 'waiting']]);
  await handOver(a, 'now red', 'Red');
  await waitFor(() => texts(a).length, 'the new task');
  assert.match(texts(a)[0], /task 2 "Release"[^]*then publish it[^]*now red[^]*Paused by the owner's Stop: task 1 "Blue"\./);
});

test('older words on a task that was done pause it until Continue; on one the owner let go on since they go along', async t => {
  const a = await stoppedMidTurn(t), researcher = a.live(a.researcher), change = note => researcher.call('hand_over', { task: 1, title: 'Blue', note });
  await a.live(a.manager).call('report', { task: 1, status: 'done', text: 'It is blue.' });
  await a.host.stopManager(a.project.id);
  assert.match((await change('the first')).waits, /task 1,/);
  await settled(a);
  assert.deepEqual([texts(a, a.from), states(a)], [[], ['paused']]);
  assert.deepEqual(await a.host.resumeTask(a.project.id, 1), { ok: true });
  const second = await change('the second');
  assert.deepEqual([second.waits, second.paused], [undefined, undefined]);
  await waitFor(() => { a.live(a.manager).finish(); return texts(a, a.from).some(text => text.includes('the second')); }, 'both changes');
  await settled(a);
  for (const note of ['the first', 'the second']) once(a, a.from, note);
  assert.deepEqual([states(a), a.reports], [['working'], []]);
});

const byTool = (a, run = a.live(a.researcher)) => run.call('stop_manager', { reason: 'the owner said stop' });
const byButton = a => a.host.stopManager(a.project.id), atItsPane = a => a.native.interrupt(a.manager, a.live(a.manager).spec.runtimeSessionId);
for (const [name, stops, goes] of [['stop_manager', [byTool], true], ['the button and then stop_manager', [byButton, byTool], false],
  ['stop_manager and then the button', [byTool, byButton], false], ['stop_manager and then the stop at its pane', [byTool, atItsPane], false]]) {
  test(`“stop, do red instead”, with ${name}: red ${goes ? 'starts at once' : 'is paused'}`, async t => {
    const a = await split(t), heard = [];
    await handOver(a, 'make it blue', 'Blue');
    await waitFor(() => a.live(a.manager).turn(), 'the first task');
    a.host.schedules = { hearTask: id => heard.push(id) };
    a.live(a.researcher).finish();
    await a.say(a.researcher, 'stop, do red instead');
    const from = texts(a).length;
    for (const stop of stops) await stop(a);
    assert.equal(a.live(a.manager).turn(), null);
    const red = await a.live(a.researcher).call('hand_over', { title: 'Red' });
    await settled(a);
    assert.deepEqual([!!red.waits, states(a), heard, a.reports], [!goes, ['paused', goes ? 'working' : 'paused'], goes ? [a.manager] : [], []]);
    assert.deepEqual(texts(a, from).map(text => /do red instead[^]*Paused by the owner's Stop: task 1 "Blue"\./.test(text)), goes ? [true] : []);
  });
}

test('what the Researcher read last counts in every later turn: the message that asked for stop_manager until the next button', async t => {
  const a = await stoppedMidTurn(t), researcher = a.live(a.researcher);
  researcher.finish(); await settled(a);
  a.play.fault = () => 'hold';
  const sent = [];
  for (const words of ['publish it', 'no, stop', 'and do red']) { await a.say(a.researcher, words); sent.push(researcher.last); }
  const [before, asking, after] = sent, turn = async (input, title) => {
    researcher.begin(input);
    if (input === asking) await byTool(a);
    const { waits } = await researcher.call('hand_over', { title, note: title });
    researcher.finish(); await settled(a);
    return !!waits;
  };
  a.play.fault = null;
  assert.deepEqual([await turn(asking, 'Stop'), await turn(before, 'Release'), await turn(after, 'Red'), await turn(undefined, 'Green')], [false, false, false, false]);
  a.live(a.manager).finish(); await settled(a);
  await a.host.stopManager(a.project.id);
  assert.equal(await turn(undefined, 'By itself'), true);
  assert.deepEqual([states(a), a.reports], [Array(6).fill('paused'), []]);
});

test('a message sent before the Stop that its turn takes only after it is no newer', async t => {
  const a = await stoppedMidTurn(t), researcher = a.live(a.researcher);
  researcher.finish(); await settled(a);
  a.play.fault = () => 'hold';
  await a.say(a.researcher, 'go on with blue');
  assert.deepEqual(await a.host.stopManager(a.project.id), { ok: true });
  researcher.begin(researcher.last);
  assert.equal((await researcher.call('hand_over', { task: 1, title: 'Blue' })).resumed, undefined);
  await settled(a);
  assert.deepEqual([texts(a, a.from), states(a), a.heard], [[], ['paused'], []]);
});

// The played CLIs, whose running turn takes a message with the receipt the real Codex gives for it: run.joins(). run.tell: any event.
function joiningClis(t) {
  const disk = { mocked: true };
  for (const agent of ['claude', 'codex', 'agy']) {
    t.mock.method(adapterOf(agent).native, 'load', () => () => {
      const cli = disk.load(agent)();
      return { ...cli, create(spec, emit) {
        let last;
        const numbered = event => emit(last = { ...event, sequence: (last?.sequence ?? 0) + 1 }), run = cli.create(spec, numbered);
        run.tell = (type, payload) => numbered({ ...last, eventId: randomUUID(), itemId: null, type, payload: { clientMessageId: run.last, ...payload } });
        run.joins = (status = 'delivered') => run.tell('input.receipt', { status, reason: null });
        run.answer = requestId => { if (requestId === 'over') throw new Error('request_expired'); };
        return run;
      } };
    });
  }
  return disk;
}
test('words the owner adds after the Stop count in the turn that began before it, until the next Stop', async t => {
  const a = await stoppedMidTurn(t, joiningClis(t)), researcher = a.live(a.researcher), blue = () => researcher.call('hand_over', { task: 1, title: 'Blue' });
  assert.deepEqual(await a.host.stopManager(a.project.id), { ok: true });
  await a.say(a.researcher, 'no, go on with blue');
  researcher.joins();
  assert.deepEqual(await a.host.stopManager(a.project.id), { ok: true });
  assert.equal((await blue()).resumed, undefined);
  await settled(a);
  assert.deepEqual([texts(a, a.from), states(a)], [[], ['paused']]);
  await a.say(a.researcher, 'yes, do go on');
  researcher.joins();
  assert.equal((await blue()).resumed, true);
  await waitFor(() => texts(a, a.from).length, 'the task again');
  assert.deepEqual([states(a), a.heard, a.reports], [['working'], [a.manager], []]);
});

// Hands over in the Researcher's turn of now, and says whether that goes to the manager at once (true) or waits, paused (false).
async function goesOut(a, title = 'Red', given = { title, note: `Make it ${title}.` }) {
  const { waits } = await a.live(a.researcher).call('hand_over', given), from = `task ${given.task ?? a.letters.timedTasks(a.project.id).length} "${title}"`;
  for (let i = 0; i < 2; i++) { await settled(a); a.live(a.manager).finish(); }
  const sent = texts(a).filter(text => text.includes(`From the Researcher · ${given.task ? 'change to ' : ''}${from}`)).length;
  assert.deepEqual([sent, a.reports], [waits ? 0 : 1, []]);
  return !waits;
}
test('the answer to a question counts as sent when it is given; an approval, or one the CLI no longer asks, is no word', async t => {
  const a = await stoppedMidTurn(t, joiningClis(t)), { runtimeSessionId } = a.live(a.researcher).spec;
  const answer = async (id, given) => a.native.answer(a.researcher, runtimeSessionId, id, given);
  await answer('early', { answers: { colour: 'Blue' } });
  await a.host.stopManager(a.project.id);
  await answer('run', { decision: 'allow' });
  await assert.rejects(answer('over', { answers: { colour: 'Red' } }), /request_expired/);
  assert.equal(await goesOut(a, 'Green'), false);
  await answer('colour', { answers: { colour: 'Red, go ahead' } });
  assert.equal(await goesOut(a), true);
});

for (const [name, stop, words, goes] of [['a message after the button', byButton, 'find out which red, then make it red', true],
  ['the message that asked for stop_manager', byTool, 'stop, find out which red, then make it red', true], ['no message since the button', byButton, null, false]]) {
  for (const restart of [false, true]) {
    test(`a turn the owner did not begin, with ${name}${restart ? ', over a restart' : ''}: its task ${goes ? 'goes out' : 'is paused'}`, async t => {
      let a = await stoppedMidTurn(t);
      const say = async () => { a.live(a.researcher).finish(); if (words) await a.say(a.researcher, words); };
      if (stop === byTool) await say();
      await stop(a);
      if (stop === byButton) await say();
      a.live(a.researcher).finish(); await settled(a);
      if (restart) {
        await a.close();
        a = await app(t, a.disk);
        await settled(a);
      }
      a.live(a.researcher).begin();
      assert.equal(await goesOut(a), goes);
      assert.equal(await goesOut(a, 'Blue', { task: 1, title: 'Blue', note: 'And the blue one.' }), goes);
    });
  }
}

test('a turn the owner did not begin takes no button back with stop_manager', async t => {
  const a = await stoppedMidTurn(t), researcher = a.live(a.researcher);
  await byButton(a);
  researcher.finish(); await settled(a);
  researcher.begin();
  await byTool(a);
  assert.equal(await goesOut(a), false);
});

test('words steered into a turn that a notice began count by when they were sent', async t => {
  const a = await stoppedMidTurn(t, joiningClis(t)), researcher = a.live(a.researcher);
  researcher.finish(); await settled(a);
  researcher.begin(randomUUID());
  a.play.fault = text => text.startsWith('[Agentrix]') ? null : 'hold';
  await a.say(a.researcher, 'publish it');
  await byButton(a);
  researcher.joins();
  assert.equal(await goesOut(a, 'Release'), false);
  await a.say(a.researcher, 'now make it red');
  assert.equal(await goesOut(a, 'Early'), false, 'not read yet');
  researcher.joins();
  assert.equal(await goesOut(a), true);
});

// The Researcher on this CLI, idle, with Blue stopped by the button.
async function stoppedOn(t, agent) {
  const a = await stoppedMidTurn(t, joiningClis(t));
  await a.native.stop(a.researcher, a.live(a.researcher).spec.runtimeSessionId);
  await a.native.start(a.researcher, { agent, resume: false });
  await a.ready(a.researcher);
  await byButton(a);
  a.play.fault = text => text.startsWith('[Agentrix]') ? null : 'hold';
  return Object.assign(a, { run: a.live(a.researcher) });
}
// Antigravity says that a turn began, and that it was given the message, before it takes or refuses it; its last receipt comes with the end of the turn.
test('a message its CLI refuses in the turn that began with it was not read; one it works on was', async t => {
  const a = await stoppedOn(t, 'agy'), { run } = a;
  const begins = async words => { await a.say(a.researcher, words); run.tell('turn.started', { origin: 'user' }); run.joins(); };
  await begins('why did you stop?');
  run.joins('rejected');
  run.tell('turn.completed', { clientMessageId: undefined, status: 'failed' });
  run.begin();
  assert.equal(await goesOut(a, 'Green'), false);
  await a.say(a.researcher, 'make it red');
  assert.equal(await goesOut(a, 'Early'), false, 'it waits behind the turn at work');
  run.finish();
  await begins('now, please');
  assert.equal(await goesOut(a), true);
});

for (const [when, goes] of [['after', true], ['before', false]]) {
  test(`a message sent ${when} the Stop that only the saved conversation shows as read is told once, with its own time`, async t => {
    let file = null;
    t.mock.method(adapterOf('claude').transcript, 'find', async () => file);
    const a = await stoppedOn(t, 'claude'), { run } = a, reads = () => keeping.reads.filter(([id]) => id === a.researcher).length;
    run.readsLater = true;
    file = path.join(a.disk.dir, 'talk.jsonl'); fs.writeFileSync(file, '');
    // The one whose receipt is late, found as the window looks; and the one of unknown fate, found in the older pages.
    const inTranscript = async () => {
      fs.writeFileSync(file, JSON.stringify({ type: 'attachment', attachment: { type: 'queued_command', source_uuid: run.last } }));
      a.native.snapshot(a.researcher); a.native.snapshot(a.researcher); run.joins('consumed');
    };
    const inPages = async () => { run.joins('unknown'); };
    for (const [found, fault] of [[inTranscript, 'hold'], [inPages, null]]) {
      await byButton(a);
      run.begin(); a.play.fault = () => fault;
      const before = reads();
      await a.say(a.researcher, 'do red instead'); run.joins();
      if (!goes) await byButton(a);
      await settled(a);
      assert.equal(reads(), before, 'not read yet');
      await found();
      await waitFor(() => reads() > before, 'the reading');
      await settled(a);
      assert.equal(reads(), before + 1);
      a.play.fault = null;
      assert.equal(await goesOut(a), goes);
      run.finish(); await settled(a);
    }
  });
}

// As main.cjs wires it: kept in one run of the app, sent by itself in the next.
for (const [when, goes] of [['before the Stop', false], ['after the Stop', true], ['after it, in a version that kept no time', false]]) {
  test(`a message kept over an update that was written ${when}: its task ${goes ? 'goes out' : 'is paused'}`, async t => {
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-kept-')), file = path.join(folder, 'held-messages.json');
    const keeper = () => keeping.held = createHeldMessages({ file, has: () => true, threadOf: () => null, report: assert.fail, setTimer() {} });
    t.after(() => { keeping.held = null; fs.rmSync(folder, { recursive: true, force: true }); });
    keeper();
    let a = await stoppedMidTurn(t);
    a.live(a.researcher).finish(); await settled(a);
    if (when.startsWith('after')) await byButton(a);
    a.native.pauseTurns();
    a.say(a.researcher, 'do red instead').catch(() => {});
    if (!when.startsWith('after')) await byButton(a);
    await a.close();
    const rows = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(rows.length, 1);
    if (when.includes('no time')) fs.writeFileSync(file, JSON.stringify(rows.map(({ at, ...row }) => row)));
    const held = keeper();
    a = await app(t, a.disk);
    await settled(a);
    held.start(() => a.native);
    await waitFor(() => a.live(a.researcher).turn(), 'the kept message');
    assert.equal(await goesOut(a), goes);
    assert.deepEqual(held.unsent(a.researcher), []);
  });
}
