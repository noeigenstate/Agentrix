// What the Engineering Manager changed itself, turn by turn (electron/app/turn-files.cjs). Git, the letters and the project record are real; no CLI runs.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { execFile, execFileSync } = require('node:child_process');
const { promisify } = require('node:util');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { initMemoryTestGit } = require('./helpers/memory-test-repo.cjs');
const { waitFor } = require('../scripts/wait.mjs');
const { createTurnFiles } = require('../electron/app/turn-files.cjs');
const { createMemoryWriter } = require('../electron/features/memory/write.cjs');
const { openMemoryDb, resolveDbPath } = require('../electron/features/memory/db.cjs');
const { createLetters } = require('../electron/features/native-session/letters.cjs');

// Times are told apart by the millisecond.
const pause = () => { const at = Date.now(); return waitFor(() => Date.now() > at, 'a later time'); };

function app(t, { git = true, ...given } = {}) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-turns-'))), cwd = path.join(root, 'project');
  fs.mkdirSync(cwd);
  const project = { id: 'p', kind: 'local', path: cwd, positions: { researcher: 'talk', manager: 'p' } };
  const h = { cwd, project, root, runs: new Map(), during: [], reports: [], logged: [], told: 0 };
  // Windows removes no record that is still open.
  t.after(() => { h.db?.close(); return fs.promises.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  h.git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'core.autocrlf=false', ...args], { cwd, encoding: 'utf8', windowsHide: true });
  h.write = (file, text = randomUUID()) => { fs.mkdirSync(path.dirname(path.join(cwd, file)), { recursive: true }); fs.writeFileSync(path.join(cwd, file), text); };
  if (git) {
    initMemoryTestGit(cwd);
    for (const file of ['a.js', 'b.js', 'c.js']) h.write(file);
    h.write('.gitignore', 'dist/\n');
    h.git('add', '.'); h.git('commit', '-qm', 'starter');
  }
  const host = { store: { projects: [project] }, report: error => h.reports.push(error.message), diagnosticLog: { record: ({ event }) => h.logged.push(event) },
    broadcast: () => h.told++, findProject: () => project,
    managerWork: { taskOfRun: (_project, id) => h.runs.get(id) ?? null, runsDuring: () => h.during } };
  h.open = () => {
    h.letters = host.letters = createLetters({ folder: path.join(root, 'letters') });
    h.turns = createTurnFiles(host, { folder: path.join(root, 'work'), userData: path.join(root, 'user'), ...given });
  };
  h.open();
  h.hand = title => h.letters.add('p', { from: 'researcher', to: 'manager', kind: 'task', title, text: 'note' });
  h.begun = title => { const letter = h.hand(title); h.letters.started('p', [letter.id]); return letter; };
  // One turn: what opened it, what its edit tools report, and what it does besides. done: waits for the comparison.
  // cut: the app is gone before it ends.
  h.turn = async (text, { files = [], act, pane = 'p', cut } = {}) => {
    const spec = { projectId: 'p', terminalId: pane, cwd };
    const turn = { id: randomUUID(), at: Date.now(), inputs: new Map([['i', { text }]]), files: new Map(files.map(file => [file, {}])), acted: !!act };
    h.turns.began(spec, turn);
    await h.turns.settled();
    await act?.();
    if (cut) return h.turns.worked(spec, turn);
    h.turns.ended(spec, turn, Date.now());
    await h.turns.settled();
  };
  h.of = (task, changedBy = () => null) => h.turns.of(project, task, changedBy).files.sort();
  // Whether something may be missing from the list of each of these tasks.
  h.partial = (...tasks) => tasks.map(task => h.turns.of(project, task, () => null).partial);
  return h;
}

test('a turn lists what its edit tools report and what its commands changed, also over a restart; what only was committed or was there before is no change', async t => {
  const h = app(t);
  h.begun('One');
  h.write('b.js', 'the owner’s'); h.write('left.js', 'not in Git yet'); h.write('dist/old.js');
  await pause();
  await h.turn('', { files: ['edited.js', '.agentrix/routing.json'], act() {
    h.write('a.js'); h.write('sub/new file.js'); fs.rmSync(path.join(h.cwd, 'c.js'));
    h.git('add', '.'); h.git('commit', '-qm', 'all of it');
    h.write('.gitignore', ''); h.write('later.js');
  } });
  const all = ['.gitignore', 'a.js', 'c.js', 'edited.js', 'later.js', 'sub/new file.js'];
  assert.deepEqual([h.of(1), h.partial(1)], [all, [false]]);
  h.open();
  assert.deepEqual([h.of(1), h.reports], [all, []]);
  h.turns.remove('p');
  assert.deepEqual(fs.readdirSync(path.join(h.root, 'work')), []);
});

test('another branch or a pull changes no file of the task, and a turn without a command is not compared', async t => {
  const h = app(t);
  h.git('checkout', '-qb', 'other'); h.write('a.js');
  h.git('-c', 'commit.gpgsign=false', 'commit', '-qam', 'earlier', '--date=2001-01-01T00:00:00Z');
  const env = { ...process.env, GIT_COMMITTER_DATE: '2001-01-01T00:00:00Z' };
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '--amend', '-q', '--no-edit'], { cwd: h.cwd, windowsHide: true, env });
  h.git('checkout', '-q', '-');
  h.begun('One');
  await h.turn('', { act: () => h.git('checkout', '-q', 'other') });
  await h.turn('', { files: ['x.js'] });
  h.write('b.js');
  assert.deepEqual(h.of(1), ['x.js']);
});

test('what opened a turn says its tasks, of several those under way; where it names none, only a lone open task takes it, and several may miss it', async t => {
  const h = app(t, { git: false }), one = h.begun('One'), run = randomUUID();
  await h.turn('Something else', { files: ['lone.js'], act: () => h.write('no-git.js') });
  const two = h.begun('Two'), notice = (...letters) => h.letters.noticeText(letters);
  h.runs.set(run, 1);
  await h.turn(notice(two), { files: ['letter.js'] });
  await h.turn(`[Agentrix] developer (${run}) · handed back\n\n[Agentrix] is a word here`, { files: ['handback.js'] });
  await h.turn(notice(one, two), { files: ['both.js'] });
  assert.deepEqual(h.partial(1, 2), [true, false], 'the first ran a command without Git');
  await h.turn('[Agentrix] CI watch', { files: ['ci.js'] });
  assert.deepEqual(h.partial(1, 2), [true, true]);
  h.letters.add('p', { from: 'manager', to: 'researcher', kind: 'report', result: 'done', task: 2, text: 'Built.' });
  await pause();
  await h.turn('[Agentrix] CI watch', { files: ['after.js'] });
  h.runs.set(run, 2);
  await h.turn(`[Agentrix] developer (${run}) · handed back\n\n${notice(one)}`, { files: ['first.js'] });
  assert.deepEqual([h.of(1), h.of(2)], [['after.js', 'both.js', 'first.js', 'handback.js', 'lone.js'], ['both.js', 'letter.js']]);
  assert.deepEqual(h.reports, []);
});

test('what the owner saved, the Researcher edited or a member of another task changed meanwhile is not the manager’s', async t => {
  const h = app(t), known = {}, changedBy = id => known[id] ?? null;
  h.begun('One');
  h.during = [{ id: 'same', task: 1 }, { id: 'other', task: 2 }, { id: 'wide', task: null }];
  const save = h.turns.hearSaves((_name, run) => run)('project:save-file', async () => 'saved');
  await h.turn('', { files: ['tool.js'], async act() {
    for (const file of ['a.js', 'b.js', 'c.js', 'talk.js', 'lib/x.js', 'tool.js']) h.write(file);
    assert.equal(await save('p', 'b.js'), 'saved');
    await h.turn('', { files: ['talk.js'], pane: 'talk' });
  } });
  assert.deepEqual([h.of(1, changedBy), h.partial(1)], [['tool.js'], [true]], 'held back while the other members’ files are not known');
  Object.assign(known, { other: { files: ['c.js'], scopes: [] }, wide: { files: [], scopes: ['lib/**'] } });
  assert.deepEqual(h.of(1, changedBy), ['a.js', 'tool.js']);
});

test('a turn from before this is read once from the project record, where it or the lone open task proves which task it was on', async t => {
  const h = app(t), { dbPath } = resolveDbPath(h.cwd, { fromFiles: true }), writer = createMemoryWriter(h.db = openMemoryDb(dbPath), { spoolDir: null });
  const input = (text, pane = 'p') => writer.appendTimeline({ id: randomUUID(), kind: 'system_notice',
    speaker_kind: 'system', provenance: 'native_event', body: text, occurred_at: Date.now(), metadata: { terminalId: pane } });
  const reply = (turn, files, pane = 'p') => {
    writer.appendTimeline({ id: `native:claude:s:${turn}:reply`, kind: 'orchestrator_reply', speaker_kind: 'orchestrator', speaker_agent: 'claude', provider_session_id: 's',
      turn_id: turn, provenance: 'native_event', body: 'Done', occurred_at: Date.now(), files, metadata: { terminalId: pane } });
    if (files.length) writer.recordChange({ id: `native:claude:s:${turn}:files`, change_kind: 'lead_edit',
      agent: 'claude', attribution_confidence: 'unknown', files: files.map(file_path => ({ file_path, op: 'M' })) });
  };
  const one = h.begun('One');
  await pause(); input(h.letters.noticeText([one])); reply('t1', ['one.js']); reply('r', ['not-the-managers.js'], 'talk');
  const two = h.begun('Two');
  await pause(); input(h.letters.noticeText([two])); await pause(); reply('t2', ['two.js']);
  await pause(); input('[Agentrix] CI watch'); await pause(); reply('t3', []);
  await pause(); input('[Agentrix] CI watch'); await pause(); reply('t4', ['whose.js']);
  const found = task => { h.of(task); return waitFor(() => h.of(task).length).then(() => h.of(task)); };
  assert.deepEqual([await found(1), h.of(2), h.reports], [['one.js'], ['two.js'], []]);
  reply('t5', ['late.js']);
  h.open();
  assert.deepEqual([h.of(1), h.of(2)], [['one.js'], ['two.js']]);
});

test('a turn cut by the end of the app keeps the files of its edit tools for each of its tasks, and says that some may be missing', async t => {
  const h = app(t), notice = h.letters.noticeText([h.begun('One'), h.begun('Two')]);
  await h.turn(notice, { files: ['a.js', 'new.js'], act: () => h.write('by-command.js'), cut: true });
  h.open();
  assert.deepEqual([h.of(1), h.of(2), h.partial(1, 2)], [['a.js', 'new.js'], ['a.js', 'new.js'], [true, true]]);
  await pause();
  await h.turn(notice, { act: () => h.write('later.js') });
  assert.deepEqual([h.of(1), h.partial(1), h.reports], [['a.js', 'later.js', 'new.js'], [true], []]);
});

test('a turn that was working is replaced by what it ended with, and one that changed nothing leaves nothing', async t => {
  const h = app(t), spec = { projectId: 'p', terminalId: 'p', cwd: h.cwd };
  h.begun('One');
  for (const file of [null, 'a.js']) {
    const turn = { id: 'same id', at: Date.now(), inputs: new Map(), files: new Map(file && [[file, {}]]), acted: true };
    h.turns.began(spec, turn);
    h.turns.worked(spec, turn);
    assert.deepEqual(h.partial(1), [true]);
    h.turns.ended(spec, turn, Date.now());
    await h.turns.settled();
    assert.deepEqual([h.of(1), h.partial(1)], [file ? [file] : [], [false]]);
  }
});

test('with more than 5,000 changed files, after git init in the middle of a task and after a failed read, the next turn is compared', async t => {
  const h = app(t, { git: false });
  h.begun('One');
  await h.turn('', { act: () => initMemoryTestGit(h.cwd) });
  assert.deepEqual([h.of(1), h.partial(1)], [[], [true]]);
  await h.turn('', { act: () => fs.renameSync(path.join(h.cwd, '.git'), path.join(h.cwd, 'away')) });
  fs.renameSync(path.join(h.cwd, 'away'), path.join(h.cwd, '.git'));
  const names = Array.from({ length: 5001 }, (_, i) => `many/${i}`);
  fs.mkdirSync(path.join(h.cwd, 'many'));
  await h.turn('', { act: () => Promise.all(names.map(name => fs.promises.writeFile(path.join(h.cwd, name), 'x'))) });
  assert.deepEqual([h.of(1).length, h.partial(1)], [5001, [true]]);
  await pause();
  h.open();
  h.begun('Two');
  const two = h.letters.noticeText([h.letters.all('p').at(-1)]), last = names.toSorted().at(-1);
  await h.turn(two, { act: () => { h.write('after.js'); h.write(last, 'longer'); } });
  assert.deepEqual([h.of(2), h.partial(2), h.reports, h.logged], [['after.js', last], [false], [], []]);
});

test('only a Git that is too slow twice in a row rests, for one minute and with one line in the log', async t => {
  let clock = Date.now(), patience = 50;
  const exec = promisify(execFile), runGit = (file, args, options) => patience === 50 ? exec(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], options) : exec(file, args, options);
  const h = app(t, { now: () => clock, gitMs: () => patience, runGit }), turn = file => h.turn('', { act: () => h.write(file) });
  h.begun('One');
  await turn('one.js'); assert.deepEqual(h.logged, []);
  await turn('two.js'); assert.deepEqual(h.logged, ['turn_files_rest']);
  patience = 60_000;
  await turn('resting.js'); assert.deepEqual([h.of(1), h.partial(1)], [[], [true]]);
  clock += 60_000;
  await turn('awake.js');
  assert.deepEqual([h.of(1), h.logged, h.reports], [['awake.js'], ['turn_files_rest'], []]);
});
