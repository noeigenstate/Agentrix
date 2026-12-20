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

test('the folder a launch asks for is its first existing directory argument, resolved against the launch directory', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-launch-')), project = path.join(root, 'project'), file = path.join(root, 'notes.txt');
  fs.mkdirSync(project); fs.writeFileSync(file, 'x');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const exe = 'C:/Program Files/Agentrix/Agentrix.exe';
  assert.equal(launchFolder([exe, project]), project);
  assert.equal(launchFolder([exe, '--allow-file-access-from-files', 'project'], root), project, 'a relative folder and Chromium flags');
  assert.equal(launchFolder([exe, file, 'missing', project], root), project, 'files and missing paths are skipped');
  assert.equal(launchFolder([exe]), null, 'a plain launch opens nothing');
  assert.equal(launchFolder([exe, '.', project], root, { packaged: false }), project, 'unpackaged, the app path is not a folder to open');
  assert.equal(launchFolder([exe, '--inspect=0', '--remote-debugging-port=0', root], root, { packaged: false }), null,
    'unpackaged, flags before the app path do not make the app path a folder to open');
  assert.equal(launchFolder([exe, '--inspect=0', '.', 'project'], root, { packaged: false }), project);
});

function launches(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-launch-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const name of ['A', 'B', 'C']) fs.mkdirSync(path.join(root, name));
  const app = Object.assign(new EventEmitter(), { isPackaged: true });
  const shown = [], errors = [], store = new WorkspaceStore(path.join(root, 'workspace.json'));
  store.settings.language = 'zh';
  const host = { app, t: createTranslator(() => store), report: message => errors.push(message), showWindow: id => shown.push(id ?? null),
    projectImageAuto: { enqueue() {} }, broadcast() {} };
  const { openInitial, takeLaunchProject } = registerLaunchRequests(host);
  return { store, shown, errors, takeLaunchProject, second: name => app.emit('second-instance', {}, ['exe', name], root),
    start() { host.store = store; openInitial(['exe', 'A'], root); } };
}

test('launches before workspace and window readiness add every folder and show the last one once', t => {
  const h = launches(t);
  h.second('B');
  h.start();
  h.second('C');
  h.second('--flag');
  assert.deepEqual(h.store.projects.map(p => p.name), ['A']);
  const id = h.takeLaunchProject();
  assert.deepEqual(h.store.projects.map(p => p.name), ['A', 'B', 'C']);
  assert.deepEqual([id, h.takeLaunchProject()], [h.store.projects[2].id, null]);
  h.second('B');
  assert.equal(h.shown.at(-1), h.store.projects[1].id);
});

test('a second launch that cannot save its folder reports the failure and shows the existing window', t => {
  const h = launches(t);
  h.start();
  const rename = fs.renameSync;
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (to === h.store.filename && h.store.projects.at(-1).name === 'B') throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' });
    return rename(from, to);
  });
  h.second('B');
  h.second('C');
  const id = h.takeLaunchProject();
  assert.equal(id, h.store.projects[1].id);
  h.second('B');
  assert.deepEqual([h.errors, h.shown], [['添加项目失败：ENOSPC', '添加项目失败：ENOSPC'], [null, null]]);
  assert.deepEqual(h.store.projects.map(p => p.name), ['A', 'C']);
});
