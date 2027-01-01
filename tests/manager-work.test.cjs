// What the manager's work (electron/app/manager-work.cjs) tells of its member runs and carries of its own turns. Letters and files are real; no CLI runs.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createManagerWork } = require('../electron/app/manager-work.cjs');
const { createLetters } = require('../electron/features/native-session/letters.cjs');

test('a task carries the files of the manager’s own turns; its work knows the task of each run and the runs that could change files at a time', t => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-manager-work-'))), folder = path.join(root, 'work'), cwd = path.join(root, 'project');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(folder);
  const run = (id, task, startedAt, endedAt, more) => ({ id, seat: 'developer', title: id, state: 'done', startedAt, endedAt, begun: true, task, ...more });
  const runs = [run('one', 1, 10, 20), run('before', 1, 1, 4), run('two', 2, 15, 30), run('look', 2, 10, 20, { readOnly: true }), run('owners', null, 10, 20, { owners: true }),
    run('unborn', 2, 10, 20, { begun: false }), run('lost', 2, 2, null, { state: 'stopped' }), run('after', 2, 26, 30)];
  fs.writeFileSync(path.join(folder, 'work-p.json'), JSON.stringify({ format: 'agentrix.manager-work', version: 1, runs }));
  const project = { id: 'p', kind: 'local', path: cwd, positions: { researcher: 'talk', manager: 'p' } }, reports = [];
  const host = { sessions: new Map(), store: { projects: [project], findTerminal: () => null }, findProject: () => project, broadcast() {}, report: error => reports.push(error) };
  host.managerWork = createManagerWork(host, { folder, userData: root });
  host.letters = host.managerWork.hearLetters(createLetters({ folder: path.join(root, 'letters') }));
  for (const title of ['One', 'Two']) host.letters.started('p', [host.letters.add('p', { from: 'researcher', to: 'manager', kind: 'task', title, text: 'note' }).id]);
  assert.deepEqual(['one', 'two', 'owners', 'none'].map(id => host.managerWork.taskOfRun(project, id)), [1, 2, null, null]);
  assert.deepEqual(host.managerWork.runsDuring(project, 12, 25), [{ id: 'one', task: 1 }, { id: 'two', task: 2 }, { id: 'owners', task: null }, { id: 'lost', task: 2 }]);
  const [letter] = host.letters.all('p');
  host.turnFiles.ended({ projectId: 'p', terminalId: 'p', cwd }, { id: 't', at: 1, inputs: new Map([['i', { text: host.letters.noticeText([letter]) }]]), files: new Map([['package.json', {}]]) }, 2);
  const second = new Map([['i', { text: host.letters.noticeText([host.letters.all('p')[1]]) }]]);
  host.turnFiles.worked({ projectId: 'p', terminalId: 'p', cwd }, { id: 'u', at: Date.now(), inputs: second, files: new Map(), acted: true });
  assert.deepEqual(host.managerWork.of(project).tasks.map(({ no, files, fileCount, filesPartial }) => [no, files, fileCount, filesPartial]),
    [[1, ['package.json'], 1, undefined], [2, [], 0, true]]);
  host.letters.remove('p');
  assert.deepEqual([fs.readdirSync(folder), reports], [[], []]);
});
