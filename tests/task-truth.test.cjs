// What main knows of each task of the manager: whether it waits, which question to the owner is about it, its newest letter and its files.
// Letters, questions, work and the public state are the app's own; the turns and the project record are stand-ins.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createManagerWork } = require('../electron/app/manager-work.cjs');
const { ownerDecisionsOf } = require('../electron/app/owner-decisions.cjs');
const { createPublicState } = require('../electron/app/public-state.cjs');
const { createLetterDesk, createLetters } = require('../electron/features/native-session/letters.cjs');

const LEAD = { kind: 'agent', role: 'lead' };
const task = title => ({ from: 'researcher', to: 'manager', kind: 'task', title, text: 'note' });
const answer = (no, kind = 'word') => ({ from: 'researcher', to: 'manager', kind, task: no, text: 'Navy.' });
const ask = (no, kind = 'question') => ({ from: 'manager', to: 'researcher', kind, task: no, text: 'Which blue?' });
const report = no => ({ from: 'manager', to: 'researcher', kind: 'report', result: 'done', task: no, text: 'Built.' });

function app(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-truth-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const project = { id: 'p', name: 'p', kind: 'local', path: root, positions: { researcher: 'talk', manager: 'p' }, terminals: [{ id: 'talk' }] };
  const h = { project, root, clock: 1000, reports: [], files: {} }, now = () => ++h.clock;
  h.open = () => {
    const sessions = new Map(), store = { projects: [project], settings: {}, findTerminal: id => ['p', 'talk'].includes(id) ? { project, record: project } : null };
    const host = { sessions, store, app: { getVersion: () => 'test' }, t: text => text, getBranch: () => '', localShell: () => ({ kind: 'bash' }), startupErrors: new Map(),
      dispatchedOnly: () => null, report: error => h.reports.push(error.message), broadcast: () => h.onBroadcast?.(), readRunView: async () => null, readRoleReceipt: async () => null,
      readRunState: async (_project, id) => ({ view: h.files[id] ? { state: 'done' } : null }), readRunFiles: async (_project, id) => ({ available: true, facts: [{ files: h.files[id] }] }) };
    host.managerWork = createManagerWork(host, { folder: path.join(root, 'work'), now });
    h.letters = host.letters = host.managerWork.hearLetters(createLetters({ folder: path.join(root, 'letters'), now }));
    h.decisions = ownerDecisionsOf(sessions);
    h.decisions.keepIn({ file: path.join(root, 'marks.json'), listFile: path.join(root, 'list.json'), has: () => true, closing: () => false, report: error => h.reports.push(error.message) });
    h.state = createPublicState(host).publicState;
    // A turn of a pane, opened by these letters or by nobody's.
    h.turn = (pane, ...letters) => {
      sessions.set(pane, { ...sessions.get(pane), activitySnapshot: { turnId: `turn-${now()}`, state: 'working' } });
      if (letters.length) h.letters.started('p', letters.map(({ id }) => id));
    };
  };
  h.open();
  h.say = (key, text = '@主人 Which blue?', speaker = LEAD, pane = 'talk') => h.decisions.questions.hear(pane, { key, at: now(), text, speaker });
  h.hand = title => { const letter = h.letters.add('p', task(title)); h.turn('p', letter); return letter.no; };
  h.tasks = () => h.state().projects[0].work.tasks;
  h.about = () => h.state().ownerQuestions.map(question => [question.messageId, question.task]);
  return h;
}

test('an answer or a change on its way leaves a begun task where it was', t => {
  const h = app(t), state = () => h.tasks().map(row => row.state).join();
  h.letters.add('p', task('One'));
  assert.equal(state(), 'waiting');
  h.turn('p', ...h.letters.waiting('p', 'manager'));
  for (const kind of ['question', 'objection']) {
    h.letters.add('p', ask(1, kind));
    const word = h.letters.add('p', answer(1));
    assert.equal(state(), kind);
    h.turn('p', word);
    assert.equal(state(), 'working');
  }
  h.letters.add('p', report(1));
  const change = h.letters.add('p', answer(1, 'change'));
  assert.equal(state(), 'done');
  h.open();
  assert.equal(state(), 'done');
  h.turn('p', change);
  assert.equal(state(), 'working');
});

test('the Researcher hears that a finished task has a change the manager has not read', async t => {
  const h = app(t), desk = createLetterDesk({ letters: h.letters, deliverLetters() {}, stopPosition() {} });
  const unread = async () => (await desk.status({ position: 'researcher', project: { id: 'p' }, members: async () => [] }, {})).tasks.map(({ state, unread }) => [state, !!unread]);
  h.turn('p', h.letters.add('p', task('One')));
  h.letters.add('p', report(1));
  assert.deepEqual(await unread(), [['done', false]]);
  const change = h.letters.add('p', answer(1, 'change'));
  assert.deepEqual(await unread(), [['done', true]]);
  h.turn('p', change);
  assert.deepEqual(await unread(), [['working', false]]);
});

test('only a question the Researcher asks in the turn a letter on the task opened is about it, also after a restart', t => {
  const h = app(t);
  for (const title of ['One', 'Two']) h.hand(title);
  const first = h.letters.add('p', ask(1));
  assert.deepEqual(h.tasks().map(({ state, asks }) => [state, asks]), [['question', null], ['working', null]], 'the manager asked the Researcher alone');
  h.turn('talk', first);
  h.say('m1', '@主人 Which blue?\n\n@主人 And the footer?');
  h.say('m2');
  h.turn('talk');
  h.say('m3');
  h.turn('talk', h.letters.add('p', ask(1)), h.letters.add('p', ask(2)));
  h.say('m4');
  h.turn('talk', h.letters.add('p', { ...ask(undefined) }));
  h.say('m5');
  const about = [['m5', null], ['m4', null], ['m3', null], ['m2', 1], ['m1', 1], ['m1', 1]], asks = () => h.tasks().filter(({ no }) => no).map(row => row.asks);
  assert.deepEqual([h.about(), asks()], [about, ['m1#0', null]]);
  h.open();
  assert.deepEqual([h.about(), asks()], [about, ['m1#0', null]]);
  h.decisions.settleQuestion('m1#0');
  assert.deepEqual(asks(), ['m1#1', null]);
  h.decisions.clear('talk');
  assert.deepEqual([asks(), h.state().ownerQuestions[0].written, h.reports], [[null, null], true, []]);
});

test('a member\'s own question is about the task of its run; with one lead and in a damaged record none is', t => {
  const h = app(t), run = { id: 'run', seat: 'developer', title: 'Build', cwd: h.root, state: 'done', startedAt: 1, endedAt: 2, begun: true, owners: false, task: 1 };
  h.hand('One');
  fs.mkdirSync(path.join(h.root, 'work'), { recursive: true });
  fs.writeFileSync(path.join(h.root, 'work', 'work-p.json'), JSON.stringify({ format: 'agentrix.manager-work', version: 1, runs: [run] }));
  h.open();
  h.say('known', undefined, { kind: 'agent', role: 'role', runId: 'run' }, 'p');
  h.say('other', undefined, { kind: 'agent', role: 'role', runId: 'unknown' }, 'p');
  assert.deepEqual([h.about(), h.tasks()[0].asks], [[['other', null], ['known', 1]], 'known#0']);
  const file = path.join(h.root, 'list.json'), rows = JSON.parse(fs.readFileSync(file, 'utf8'));
  for (const item of rows[0][1]) item.task = '1';
  fs.writeFileSync(file, JSON.stringify(rows));
  delete h.project.positions;
  h.open();
  h.say('lead');
  assert.deepEqual([h.about(), h.state().projects[0].work], [[['lead', null], ['other', null], ['known', null]], null]);
});

test('a task names its newest letter and its files, and keeps its parts once it ended and the app started again', async t => {
  const h = app(t), run = (id, more) => ({ id, seat: 'developer', title: id, cwd: h.root, state: 'done', startedAt: 1, endedAt: 2, begun: true, owners: false, task: 1, ...more });
  h.hand('One');
  const last = h.letters.add('p', report(1));
  h.hand('Two');
  fs.mkdirSync(path.join(h.root, 'work'), { recursive: true });
  // The second goes on with the first: one part, the files of both.
  fs.writeFileSync(path.join(h.root, 'work', 'work-p.json'), JSON.stringify({ format: 'agentrix.manager-work', version: 1,
    runs: [run('a', { session: 's' }), run('b', { session: 's', startedAt: 3, endedAt: 4 })] }));
  Object.assign(h.files, { a: ['src/b.js', 'src/a.js'], b: ['src/b.js', 'lib/c.js'] });
  h.open();
  const told = new Promise(resolve => { h.onBroadcast = resolve; });
  assert.deepEqual(h.tasks().map(({ files }) => files), [[], []]);
  await told;
  const [one, two] = h.tasks();
  assert.deepEqual([one.state, one.letter, one.parts.map(part => part.runId), one.files], ['done', last.id, ['b'], ['lib/c.js', 'src/a.js', 'src/b.js']]);
  assert.deepEqual([two.letter, two.files, 'runIds' in two], [h.letters.all('p').at(-1).id, [], false]);
  assert.deepEqual(h.reports, []);
});
