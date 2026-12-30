// `agentrix` in a terminal: the folder a launch asks for is the first argument that is an existing directory, resolved
// against where the launch came from; flags, files and the unpackaged app path are never it.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { WorkspaceStore } = require('../electron/state.cjs');
const { createTranslator } = require('../electron/app/window-host.cjs');
const { launchFolder, registerLaunchRequests } = require('../electron/app/window-startup.cjs');

test('the folder a launch asks for is its first existing directory argument, resolved against the launch directory', async t => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'agx-launch-'))), project = path.join(root, 'project'), file = path.join(root, 'notes.txt');
  fs.mkdirSync(project); fs.writeFileSync(file, 'x');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const exe = 'C:/Program Files/Agentrix/Agentrix.exe', store = new WorkspaceStore(path.join(root, 'workspace.json'));
  const folderOf = async (argv, cwd, options) => (await launchFolder(argv, cwd, { ...options, locate: folder => store.locate(folder) }))?.canonical ?? null;
  assert.equal(await folderOf([exe, project]), project);
  assert.equal(await folderOf([exe, '--allow-file-access-from-files', 'project'], root), project, 'a relative folder and Chromium flags');
  assert.equal(await folderOf([exe, file, 'missing', project], root), project, 'files and missing paths are skipped');
  assert.equal(await folderOf([exe]), null, 'a plain launch opens nothing');
  assert.equal(await folderOf([exe, '.', project], root, { packaged: false }), project, 'unpackaged, the app path is not a folder to open');
  assert.equal(await folderOf([exe, '--inspect=0', '--remote-debugging-port=0', root], root, { packaged: false }), null,
    'unpackaged, flags before the app path do not make the app path a folder to open');
  assert.equal(await folderOf([exe, '--inspect=0', '.', 'project'], root, { packaged: false }), project);
});

const realTimeout = setTimeout;
async function until(done) {
  const end = Date.now() + 5000;
  while (!done()) { assert.ok(Date.now() < end, 'it did not happen'); await new Promise(resolve => realTimeout(resolve, 5)); }
}

function launches(t) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'agx-launch-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const name of ['A', 'B', 'C']) fs.mkdirSync(path.join(root, name));
  // However slow the disk is, main waits for a folder that answers; only silentA lets that wait run out.
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const app = Object.assign(new EventEmitter(), { isPackaged: true });
  const shown = [], errors = [], store = new WorkspaceStore(path.join(root, 'workspace.json'));
  store.settings.language = 'zh';
  const host = { app, t: createTranslator(() => store), report: message => errors.push(message), showWindow: id => shown.push(id ?? null),
    projectImageAuto: { enqueue() {} }, broadcast() {} };
  const { openInitial, takeLaunchProject } = registerLaunchRequests(host);
  // opened: the projects the window was taken to.
  return { root, store, shown, errors, takeLaunchProject, opened: () => shown.filter(Boolean),
    names: () => store.projects.map(p => p.name), idOf: name => store.projects.find(p => p.name === name)?.id,
    second: name => app.emit('second-instance', {}, ['exe', name], root), start(name = 'A') { host.store = store; openInitial(['exe', name], root); },
    // Folder A stands on a server: it answers once the test says so, and nothing may wait for it in main.
    silentA(guard = true) {
      t.mock.timers.reset();
      const answer = Promise.withResolvers(), { realpath } = fs.promises;
      const fail = () => assert.fail('main waits for the folder');
      if (guard) { t.mock.method(fs, 'statSync', fail); t.mock.method(fs.realpathSync, 'native', fail); }
      t.mock.method(fs.promises, 'realpath', async file => { if (file === path.join(root, 'A')) await answer.promise; return realpath(file); });
      return answer;
    } };
}

test('launches before workspace and window readiness add every folder and show the last one once', async t => {
  const h = launches(t);
  h.second('B');
  h.start();
  h.second('C');
  h.second('--flag');
  await until(() => h.store.projects.length);
  assert.deepEqual(h.names(), ['A']);
  const [id, again] = await Promise.all([h.takeLaunchProject(), h.takeLaunchProject()]);
  assert.deepEqual(h.names(), ['A', 'B', 'C']);
  assert.deepEqual([id, again, h.opened()], [h.idOf('C'), null, []]);
  h.second('B');
  h.second('A');
  await until(() => h.opened().length === 2);
  assert.deepEqual(h.opened(), [h.idOf('B'), h.idOf('A')], 'each in the order it was asked for');
});

test('a second launch that cannot save its folder reports the failure and shows the existing window', async t => {
  const h = launches(t);
  h.start();
  const rename = fs.renameSync;
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (to === h.store.filename && h.store.projects.at(-1).name === 'B') throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' });
    return rename(from, to);
  });
  h.second('B');
  h.second('C');
  const id = await h.takeLaunchProject();
  assert.equal(id, h.idOf('C'));
  h.shown.length = 0;
  h.second('B');
  await until(() => h.errors.length === 2);
  assert.deepEqual([h.errors, h.shown], [['添加项目失败：ENOSPC', '添加项目失败：ENOSPC'], [null]]);
  assert.deepEqual(h.names(), ['A', 'C']);
});

test('a folder that does not answer holds up neither the window nor a later launch, and is opened once it answers', { timeout: 20_000 }, async t => {
  const h = launches(t), answer = h.silentA();
  h.start();
  assert.equal(await h.takeLaunchProject(), null, 'the window goes on without it');
  answer.resolve();
  await until(() => h.shown.length);
  assert.deepEqual([h.names(), h.shown], [['A'], [h.idOf('A')]]);
});

test('a folder that answers after a later one is open is added and leaves the window where it is', { timeout: 20_000 }, async t => {
  const h = launches(t), answer = h.silentA();
  h.start();
  h.second('B');
  assert.equal(await h.takeLaunchProject(), h.idOf('B'));
  answer.resolve();
  await until(() => h.store.projects.length === 2);
  assert.deepEqual([h.names(), h.opened()], [['B', 'A'], []]);
});

test('a second launch on a folder that does not answer brings the window forward at once, and what the owner removed meanwhile stays removed', { timeout: 20_000 }, async t => {
  const h = launches(t), answer = h.silentA(false);
  h.store.add(path.join(h.root, 'A')); h.store.add(path.join(h.root, 'B'));
  h.start('B');
  assert.equal(await h.takeLaunchProject(), h.idOf('B'));
  h.second('A');
  assert.deepEqual(h.shown, [null], 'before the folder answers');
  h.store.remove(h.idOf('A'));
  answer.resolve();
  h.second('B');
  await until(() => h.opened().length);
  assert.deepEqual([h.names(), h.opened(), h.errors], [['B'], [h.idOf('B')], []]);
  h.second('A');
  await until(() => h.opened().length === 2);
  assert.deepEqual([h.names(), h.opened()[1]], [['B', 'A'], h.idOf('A')], 'asked for again, it is added');
});
