// Nothing between the two positions is lost: what the Researcher read in a turn that was cut off, a task the manager left without a report, a manager that
// cannot start, and a question that came while the Researcher was stopped. The app and its played CLIs are those of positions-joined.test.cjs.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createLetters } = require('../electron/features/native-session/letters.cjs');
const { isNoticeText } = require('../electron/features/agents/lead-runs.cjs');
const { app, split, settled, handOver, waitFor, reopened, starts } = require('./positions-joined.test.cjs');

const QUESTION = 'Light or dark blue?';
const asks = (a, id = a.researcher) => a.runs.filter(run => run.spec.terminalId === id).flatMap(run => run.sent).filter(({ text }) => text.includes(QUESTION)).length;
const stalls = a => a.runs.filter(run => run.spec.terminalId === a.researcher).flatMap(run => run.sent).filter(({ text }) => text.startsWith('[Agentrix] Role wait')).map(({ text }) => text);
// The manager works on a task of the owner's.
async function working(t, play) {
  const a = await split(t, {}, play);
  await handOver(a, 'make it blue', 'Blue');
  await waitFor(() => a.letterOf(a.manager).length, 'the letter');
  await settled(a);
  return a;
}
// The Researcher is in the turn that the manager's question began.
async function asked(t) {
  const a = await working(t);
  await a.live(a.manager).call('report', { task: 1, status: 'question', text: QUESTION });
  a.live(a.manager).finish();
  await waitFor(() => asks(a) && a.live(a.researcher).turn(), 'the question');
  return a;
}
const ownerSays = async (a, text) => { await a.say(a.researcher, text); a.live(a.researcher).finish(); await settled(a); };

test('a question whose turn a quit cut off is told once at each start, two in a row too, until a turn with it completed', async t => {
  let a = await asked(t);
  for (const _start of [1, 2]) {
    await a.close();
    a = await app(t, a.disk);
    await waitFor(() => asks(a), 'the question again');
    await settled(a);
    assert.equal(asks(a), 1);
  }
  a.live(a.researcher).finish();
  await settled(a);
  await a.close();
  a = await app(t, a.disk);
  await ownerSays(a, 'hello');
  assert.deepEqual([asks(a), a.reports], [0, []]);
});

for (const [name, cut] of [['failed', a => a.live(a.researcher).fail('no quota')], ['crashed', async a => {
  a.live(a.researcher).crash();
  await settled(a);
  await a.native.start(a.researcher, { agent: a.host.store.findTerminal(a.researcher).record.restore.agent ?? 'codex', resume: true });
  await a.ready(a.researcher);
}]]) {
  test(`a question whose turn ${name} is not told again by itself, but once with the owner’s next words`, async t => {
    const a = await asked(t);
    for (const told of [1, 2]) {
      await cut(a);
      await settled(a);
      assert.equal(asks(a), told, 'never at once');
      await ownerSays(a, 'go on');
      await waitFor(() => asks(a) === told + 1, 'the question with the owner’s words');
    }
    a.live(a.researcher).finish();
    await ownerSays(a, 'and now?');
    assert.deepEqual([asks(a), a.reports], [3, []]);
  });
}

test('words of the owner that join the turn of a question bring no second one, and a join hands a cut-off one to the one lead', async t => {
  const a = await asked(t);
  await a.say(a.researcher, 'wait');
  await settled(a);
  assert.deepEqual([asks(a), a.letters.waiting(a.project.id, 'researcher')], [1, []]);
  assert.deepEqual(a.host.leadPositions.join(a.project.id), { ok: true });
  await waitFor(() => { a.live(a.manager)?.finish(); return asks(a, a.manager); }, 'the question to the one lead');
  await settled(a);
  assert.equal(asks(a, a.manager), 1);
});

test('the note is on the disk, an older file counts as read, and a full disk keeps the note beside the file', t => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-letters-')), errors = [], open = () => createLetters({ folder, report: error => errors.push(error.code) });
  t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
  const file = path.join(folder, 'letters-p.json'), waits = letters => letters.waiting('p', 'researcher').length, letters = open();
  letters.started('p', [letters.add('p', { from: 'researcher', to: 'manager', kind: 'task', title: 'Blue' }).id]);
  const { id } = letters.add('p', { from: 'manager', to: 'researcher', kind: 'question', task: 1, text: QUESTION });
  letters.started('p', [id]);
  assert.deepEqual([waits(letters), waits(open()), open().waiting('p', 'manager')], [0, 1, []]);
  const { renameSync } = fs, full = t.mock.method(fs, 'renameSync', (from, to) => {
    if (to.endsWith('.json')) throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
    return renameSync(from, to);
  });
  letters.dealt('p', [id]);
  assert.deepEqual([waits(open()), errors.length > 0], [0, true]);
  full.mock.restore();
  assert.deepEqual([waits(open()), waits(open())], [0, 0]);
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  for (const letter of saved.letters) { delete letter.dealt; delete letter.again; }
  fs.writeFileSync(file, JSON.stringify(saved));
  assert.equal(waits(open()), 0, 'as versions before the note left it');
});

test('what the Researcher has not dealt with stays however much comes after it, a hundred letters at most, and waits at the next start', t => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-letters-')), letters = createLetters({ folder });
  t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
  const add = (letter, read = true) => { const { id } = letters.add('p', letter); letters.started('p', [id]); if (read) letters.dealt('p', [id]); return id; };
  const report = (task, text) => ({ from: 'manager', to: 'researcher', kind: 'report', result: 'done', task, text });
  const finish = (text, read) => {
    const { id, no } = letters.add('p', { from: 'researcher', to: 'manager', kind: 'task', title: text });
    letters.started('p', [id]);
    return add(report(no, text), read);
  };
  const work = letters => letters.tasks('p').map(({ title }) => title), waits = () => createLetters({ folder }).waiting('p', 'researcher').map(({ text }) => text);
  const lost = [finish('Blue', false), add(report(undefined, 'Loose'), false)];
  for (let no = 0; no < 12; no++) finish(`Later ${no}`);
  for (let no = 0; no < 52; no++) add(report(undefined, `Word ${no}`));
  assert.deepEqual([waits(), work(letters).length, work(letters)[0]], [['Blue', 'Loose'], 11, 'Blue']);
  letters.dealt('p', lost);
  add(report(undefined, 'Last'));
  assert.deepEqual([waits(), work(letters).includes('Blue'), letters.all('p').some(({ text }) => text === 'Loose')], [[], false, false]);
  for (let no = 0; no < 160; no++) add(report(undefined, `Unread ${no}`), false);
  assert.deepEqual([waits().length >= 100, waits().length <= 151, waits().at(-1)], [true, true, 'Unread 159']);
});

for (const [name, end, reason] of [['ends its turn', run => run.finish(), null],
  ['is out of quota', run => run.fail('Usage limit reached.\nTry later'), 'Usage limit reached. Try later'],
  ['crashes', run => run.crash('Claude Code ended'), 'Claude Code ended']]) {
  test(`a manager that ${name} without a report: the Researcher hears of the task once, and no alert comes of it`, async t => {
    const a = await working(t), [, before] = a.told();
    end(a.live(a.manager));
    await waitFor(() => stalls(a).length, 'the notice');
    a.live(a.researcher).say('Blue stands still.');
    a.live(a.researcher).finish();
    await settled(a);
    const [text] = stalls(a);
    assert.match(text, /task 1 "Blue"/); assert.equal(isNoticeText(text), true);
    if (reason) assert.ok(text.includes(reason), text); else assert.doesNotMatch(text, /Reason/);
    assert.equal(a.told()[1], before);
    await ownerSays(a, 'hm');
    assert.deepEqual([stalls(a).length, a.told()[1], a.reports], [1, before + 1, []], 'the one alert is that of the owner’s own words');
  });
}

test('each further turn without a report is told again, each open task by itself', async t => {
  const a = await working(t);
  await handOver(a, 'and red', 'Red');
  a.live(a.manager).finish();
  await waitFor(() => a.letterOf(a.manager).length === 2, 'the second task');
  assert.deepEqual(stalls(a), [], 'a letter still waited');
  a.live(a.manager).finish();
  await waitFor(() => stalls(a).length === 2, 'both');
  await ownerSays(a, 'hm');
  await a.say(a.manager, 'go on'); await a.live(a.manager).call('report', { task: 1, status: 'done', text: 'It is blue.' });
  a.live(a.manager).finish();
  await waitFor(() => a.letterOf(a.researcher).length, 'the report');
  a.live(a.researcher).finish();
  await waitFor(() => stalls(a).length === 3, 'the other task');
  assert.match(stalls(a)[2], /task 2 "Red"/);
});

test('a task the Researcher heard of once is not told again after a restart in which nothing happened, whether its program fails again or is told of the crash', async t => {
  let a = await working(t, { carries: {} });
  a.live(a.manager).crash('Claude Code ended');
  await waitFor(() => stalls(a).length, 'the notice');
  a.live(a.researcher).finish();
  await settled(a);
  for (const ended of [false, true]) {
    await a.close();
    const { threadId } = a.host.store.findTerminal(a.manager).record.restore, work = { projectId: a.project.id, terminalId: a.manager, threadId, version: '1.0.0', roles: [] };
    // Each start has this much of the last one to go on with, and no more.
    for (const name of ['carry-on.json', 'carry-on-open.json']) fs.rmSync(path.join(a.disk.dir, name), { force: true });
    if (ended) fs.writeFileSync(path.join(a.disk.dir, 'carry-on-open.json'), JSON.stringify({ work, waiting: [] }));
    a = await app(t, a.disk, { carries: { ended } });
    await settled(a);
    if (ended) { await waitFor(() => a.live(a.manager).turn(), 'the crash notice'); a.live(a.manager).finish(); await settled(a); }
    a.live(a.manager).crash('Claude Code ended');
    await settled(a); await settled(a);
    assert.deepEqual(stalls(a), [], ended ? 'after a crash' : 'after a restart');
  }
  await a.close();
  a = await app(t, a.disk);
  await a.say(a.manager, 'go on');
  a.live(a.manager).finish();
  await waitFor(() => stalls(a).length, 'the notice of a turn that did happen');
});

for (const [name, before] of [
  ['the owner stopped it', a => a.host.stopPosition(a.project.id, 'manager')],
  ['a member of it works', a => { a.host.closeRoles.running = () => 1; }],
  ['it waits for a CI result', a => { a.host.ciWatch = { list: id => id === a.manager ? [{}] : [] }; }],
  ['the end of a member is held for it', a => { a.host.nativeSessions.awaitingLeadInput = id => id === a.manager; return a.host.roleEnded(a.host.sessions.get(a.manager), a.project,
    { id: '11111111-1111-4111-8111-111111111111', type: 'finished', name: 'backend', role: 'backend', status: 'completed', result: 'done' }, () => {}); }],
  ['it asked a question', a => a.live(a.manager).call('report', { task: 1, status: 'question', text: QUESTION })]]) {
  test(`nothing is told of a task while ${name}`, async t => {
    const a = await working(t);
    await before(a);
    a.live(a.manager).finish();
    await settled(a); await settled(a);
    assert.deepEqual(stalls(a), []);
  });
}

for (const isRead of [false, true]) {
  test(`the end of a member on its way holds the notice back; ${isRead ? 'one the manager had read already wakes nobody, and the task is told then' : 'its own turn comes first'}`, async t => {
    const a = await working(t), id = '22222222-2222-4222-8222-222222222222', read = Promise.withResolvers();
    a.host.readLeadHandback = () => read.promise;
    const told = a.host.roleEnded(a.host.sessions.get(a.manager), a.project, { id, type: 'finished', name: 'backend', role: 'backend', status: 'completed', result: 'done' }, () => {});
    a.live(a.manager).finish();
    await settled(a);
    assert.deepEqual(stalls(a), [], 'its result is still being read');
    if (isRead) a.host.markRoleNotice(a.manager, { id, kind: 'finished' });
    read.resolve(null);
    await told;
    if (!isRead) {
      await waitFor(() => a.live(a.manager).turn(), 'the turn of the end');
      assert.deepEqual(stalls(a), []);
      a.live(a.manager).finish();
    }
    await waitFor(() => stalls(a).length, 'the notice');
    await settled(a);
    assert.equal(stalls(a).length, 1);
  });
}

test('manager_status names why the manager did not start, until it does', async t => {
  let broken = false;
  const first = await split(t);
  await first.close();
  const a = await reopened(t, first.disk, { opens: () => { if (broken) throw new Error('Claude Code 还没有登录。'); } }), status = () => a.live(a.researcher).call('manager_status', {});
  assert.equal('notRunning' in await status(), false);
  broken = true;
  assert.equal((await handOver(a, 'make it blue', 'Blue')).saved, true);
  await waitFor(() => a.host.startupErrors.get(a.manager), 'the reason');
  const { tasks, notRunning } = await status();
  assert.deepEqual([tasks.map(({ state }) => state), notRunning.includes('Claude Code 还没有登录。')], [['waiting'], true]);
  broken = false;
  await a.say(a.researcher, 'signed in');
  await waitFor(() => a.live(a.manager)?.turn(), 'the turn of the task');
  assert.deepEqual(['notRunning' in await status(), starts(a).length], [false, 2]);
});

test('a question that comes while the Researcher is stopped is marked unheard, over a restart too, until the owner’s next words bring it', async t => {
  let a = await working(t);
  const last = () => a.letters.timedTasks(a.project.id)[0].last;
  await a.say(a.researcher, 'how is it?');
  await a.native.interrupt(a.researcher, a.live(a.researcher).spec.runtimeSessionId);
  await a.live(a.manager).call('report', { task: 1, status: 'question', text: QUESTION });
  a.live(a.manager).finish();
  await settled(a);
  assert.deepEqual([asks(a), last().unheard, last().text], [0, true, QUESTION]);
  await a.close();
  a = await app(t, a.disk);
  await settled(a);
  assert.deepEqual([asks(a), last().unheard], [0, true]);
  await ownerSays(a, 'go on');
  await waitFor(() => asks(a), 'the question');
  assert.deepEqual([asks(a), 'unheard' in last(), a.reports], [1, false, []]);
});
