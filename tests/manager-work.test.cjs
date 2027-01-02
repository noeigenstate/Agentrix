// What the manager's work (electron/app/manager-work.cjs) tells of its member runs and carries of its own turns. Letters and files are real; no CLI runs.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createManagerWork } = require('../electron/app/manager-work.cjs');
const { createLetters } = require('../electron/features/native-session/letters.cjs');
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');
const { rendererLoader } = require('./helpers/hook-harness.cjs');
const { stubGlobals } = require('./helpers/renderer-fixtures.cjs');
const { rowsOf } = require('../src/features/manager-work/work-list.ts');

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
  // What the manager asks under a stopped Researcher is marked where the page reads it.
  host.letters.knowStops(id => id === 'p');
  host.letters.add('p', { from: 'manager', to: 'researcher', kind: 'question', task: 1, text: 'Blue?' });
  assert.deepEqual(host.managerWork.of(project).tasks.map(({ state, last }) => [state, last?.text, last?.unheard]), [['question', 'Blue?', true], ['working', undefined, undefined]]);
  // What the owner's Stop paused reads so, since then; one the manager reports done is over.
  host.letters.pause('p'); host.letters.started('p', []);
  host.letters.add('p', { from: 'manager', to: 'researcher', kind: 'report', result: 'done', task: 2, text: 'It was done.' });
  const [asked, done] = host.managerWork.of(project).tasks;
  assert.deepEqual([asked.state, asked.since > 0, asked.last.text, done.state, host.letters.paused('p')], ['paused', true, 'Blue?', 'done', [{ no: 1, title: 'One' }]]);
  host.letters.remove('p');
  assert.deepEqual([fs.readdirSync(folder), reports], [[], []]);
});

test('a paused task reads 已暂停 since the Stop, begun or not, and has Continue; a member that runs on and a question still show', t => {
  stubGlobals(t, { window: {} });
  const buttons = [], runtime = require('react/jsx-runtime'), noted = make => (type, props, key) => { if (type === 'button') buttons.push(props); return make(type, props, key); };
  const load = rendererLoader({ 'react/jsx-runtime': { ...runtime, jsx: noted(runtime.jsx), jsxs: noted(runtime.jsxs) }, '@phosphor-icons/react': new Proxy({}, { get: () => () => null }),
    './TaskResult': { useCut: () => false }, './needs.ts': {}, './i18n': { t: text => text, currentLanguage: () => 'zh', subscribeLanguage: () => () => {} } }, /^\.{1,2}\/(?!.*\.(?:json|css|mjs|cjs)$)/);
  const { TaskRow } = load('src/features/manager-work/TaskRows.tsx'), resumed = [];
  const part = { runId: 'a', seat: 'dev', title: '', state: 'working', startedAt: 1, endedAt: null };
  const task = (no, state, more) => ({ no, title: `${no}`, state, at: 1, since: 2, last: null, parts: [], asks: null, letter: null, files: [], fileCount: 0, ...more });
  const tasks = [task(1, 'paused'), task(2, 'paused', { parts: [part] }), task(3, 'paused', { asks: 'q' }), task(4, 'working')];
  const rows = rowsOf({ tasks }, new Map(), 'working', { cliActive: true, mainTurn: { state: 'working', updatedAt: 5 } });
  assert.deepEqual(rows.map(({ mark, stopped }) => [mark, stopped]), [['paused', 2], ['working', null], ['asks', null], ['working', null]]);
  const acts = { current: { resume: async ({ no }) => { resumed.push(no); return null; } } };
  const html = rows.map(row => renderToStaticMarkup(React.createElement(TaskRow, { ...row, acts, names: new Map(), language: 'zh', projectId: 'p' })));
  assert.deepEqual(html.map(each => each.includes('>继续<')), [true, true, true, false]);
  assert.match(html[0], /已暂停/);
  buttons.find(each => each['aria-label'] === '继续 · 1').onClick();
  assert.deepEqual(resumed, [1]);
});
