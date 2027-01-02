// What the owner's Stop of the manager found under way or waiting stays paused, task by task, until the owner resumes it. The app and its played CLIs are
// those of positions-joined.test.cjs.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { leadRunRegistry, isNoticeText } = require('../electron/features/agents/lead-runs.cjs');
const { createRoleArtifacts } = require('../integration/role-artifacts.cjs');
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
// The pause as an earlier version left it: its stop alone is known.
function forgetPauses(dir) {
  for (const name of fs.readdirSync(dir, { recursive: true })) {
    const file = path.join(dir, name);
    if (path.basename(name) !== 'stopped' && !/^letters-[\w-]+\.json$/.test(path.basename(name))) continue;
    fs.writeFileSync(file, JSON.stringify(JSON.parse(fs.readFileSync(file, 'utf8')), (key, value) => key === 'paused' ? undefined : value));
  }
}

for (const then of ['', ', over a restart', ', over an update from a version that kept the stop alone']) {
  test(`after a Stop a new task goes out alone, and each older one only as the owner resumes it${then}`, async t => {
    let a = await stopped(t);
    if (then) {
      await a.close();
      if (then.includes('update')) forgetPauses(a.disk.dir);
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
