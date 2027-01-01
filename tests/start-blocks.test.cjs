const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { execFileSync } = require('node:child_process');
const childProcess = require('node:child_process');
const { Worker } = require('node:worker_threads');
const spawned = childProcess.execFileSync;
let blocking = 0;
childProcess.execFileSync = (...args) => { blocking++; return spawned(...args); };
const { projectFacts, projectFactsAsync } = require('../integration/project-facts.cjs');
childProcess.execFileSync = spawned;
const { createNativeHost } = require('../electron/features/native-session/host.cjs');

const OVERVIEW = { maxTotalInlineBytes: 4096 };
function project(t, { git = true } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-start-blocks-'));
  t.after(() => fs.promises.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const files = { 'package.json': '{"type":"module","scripts":{"test":"node --test"}}', '.gitignore': 'made/\n', 'made/x.js': '',
    'src/index.js': 'export const 名 = 1;\n', 'src/目录.js': '', 'tests/a.test.js': "import test from 'node:test';\n" };
  for (const [name, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
    fs.writeFileSync(path.join(root, name), text);
  }
  if (git) execFileSync('git', ['init', '--quiet'], { cwd: root, windowsHide: true, stdio: 'ignore' });
  return root;
}
// The clock runs backward for both, so a slow machine cuts neither what they read nor their Git, which gets the time that is left:
// on the thread, before the module's own start there.
const backward = () => { let at = 0; return () => at -= 60_000; };
const untimed = { wait: 60_000, startWorker: workerData => new Worker(`Object.defineProperty(performance, 'now', { value: (${backward})() });
  require(${JSON.stringify(require.resolve('../integration/project-facts.cjs'))});`, { eval: true, workerData }) };
const sync = (root, options) => { const before = blocking, text = projectFacts(root, { ...options, now: backward() }); blocking = before; return text; };

test('main reads a project\'s facts off its own thread, byte for byte as the role helper reads them', async t => {
  const roots = [project(t), project(t, { git: false }), path.join(os.tmpdir(), 'agentrix-facts-missing')];
  blocking = 0;
  for (const root of roots) for (const options of [OVERVIEW, undefined]) {
    const text = await projectFactsAsync(root, options, untimed);
    assert.equal(blocking, 0, 'this thread starts no Git');
    assert.equal(text, sync(root, options));
  }
  assert.match(sync(roots[0], OVERVIEW), /- src\/目录\.js[\s\S]*Test style[\s\S]*Entry file src\/index\.js/);
  assert.doesNotMatch(sync(roots[0], OVERVIEW), /made/);
});

test('without Git, and when the thread cannot start, the facts are what they were', async t => {
  const root = project(t), key = Object.keys(process.env).find(name => name.toUpperCase() === 'PATH'), saved = process.env[key];
  const withGit = sync(root, OVERVIEW);
  process.env[key] = '';
  t.after(() => { process.env[key] = saved; });
  const walked = await projectFactsAsync(root, OVERVIEW, untimed);
  assert.equal(walked, sync(root, OVERVIEW));
  assert.match(walked, /- made\/x\.js/, 'the folder was walked');
  process.env[key] = saved;
  const broken = { startWorker: () => { throw new Error('no thread'); } };
  assert.equal(await projectFactsAsync(root, OVERVIEW, broken), withGit);
  const stopped = { startWorker: () => { const worker = new EventEmitter(); queueMicrotask(() => worker.emit('exit', 1)); return worker; } };
  assert.equal(await projectFactsAsync(root, OVERVIEW, stopped), withGit);
  let ended = 0;
  const silent = { wait: 1, startWorker: () => Object.assign(new EventEmitter(), { terminate: async () => { ended++; } }) };
  assert.equal(await projectFactsAsync(root, OVERVIEW, silent), withGit, 'a thread that never answers does not hold a start');
  assert.equal(ended, 1);
});

test('callers at the same moment share one reading of a folder; a later caller reads again', async () => {
  const started = [];
  const startWorker = data => { const worker = new EventEmitter(); started.push({ worker, ...data.projectFacts }); return worker; };
  const ask = (cwd, options = OVERVIEW) => projectFactsAsync(cwd, options, { startWorker });
  const same = [ask('/a'), ask('/a'), ask('/b'), ask('/a', {})];
  assert.deepEqual(started.map(item => [item.cwd, item.options]), [['/a', OVERVIEW], ['/b', OVERVIEW], ['/a', {}]]);
  started.forEach((item, index) => item.worker.emit('message', `facts ${index}`));
  assert.deepEqual(await Promise.all(same), ['facts 0', 'facts 0', 'facts 1', 'facts 2']);
  const later = ask('/a');
  assert.equal(started.length, 4);
  started[3].worker.emit('message', 'changed');
  assert.equal(await later, 'changed');
});

test('a lead\'s note changes in one step once the facts are read, and a mode changed meanwhile leaves them out', async () => {
  const seats = { conductor: true };
  let asked;
  const host = createNativeHost({ findProject: () => ({ id: 'p', kind: 'local', path: '/p' }), refreshHandoff: async () => {}, routing: { seatsInfo: () => seats },
    projectFacts: () => new Promise((resolve, reject) => { asked({ resolve, reject }); }) });
  const { refreshHandoff } = host.nativeRouterOptions(null, null, null), spec = { kind: 'local', terminalId: 'pane', cwd: '/p', context: 'Note.' };
  const turn = async settle => {
    const before = spec.context, read = new Promise(resolve => { asked = resolve; }), refreshed = refreshHandoff(spec);
    const answer = await read;
    assert.equal(spec.context, before);
    settle(answer);
    await refreshed;
  };
  await turn(read => read.resolve('Facts.'));
  assert.match(spec.context, /^Note\.\n\n# Project overview[^\n]*\n\nFacts\.$/);
  await turn(read => { seats.conductor = false; read.resolve('Facts.'); });
  assert.equal(spec.context, 'Note.');
  seats.conductor = true;
  await turn(read => read.reject(new Error('unreadable')));
  assert.equal(spec.context, 'Note.');
});
