const { test } = require('node:test');
const assert = require('node:assert/strict');
const { execFile, execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createGitRuntime } = require('../electron/features/git/runtime.cjs');
const { registerGitIpc } = require('../electron/features/git/ipc.cjs');
const { createEditorGuard } = require('../electron/features/files/editor-guard.cjs');
const { ProjectGit, gitEnvironment } = require('../electron/project-git.cjs');

test('the branch probe reads the same repository as the panel when the launcher sets GIT_DIR', async t => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-仓库 '));
  t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
  execFileSync('git', ['init', '--quiet', '--template='], { cwd: folder, env: gitEnvironment(), windowsHide: true });
  t.mock.property(process, 'env', { ...gitEnvironment(), GIT_DIR: path.join(folder, 'missing') });
  const project = { id: 'p', path: folder }, ready = Promise.withResolvers();
  const runtime = createGitRuntime({ getProjects: () => [project], execFile, broadcast: ready.resolve });
  runtime.captureBranch(project);
  await ready.promise;
  assert.equal(runtime.getBranch('p'), (await new ProjectGit().read(project, 'status')).branch);
});

test('a delayed detached HEAD result cannot undo a newer status even if the displayed branch did not change', () => {
  const project = { id: 'p', path: '/repo' }, callbacks = [];
  const runtime = createGitRuntime({ getProjects: () => [project], broadcast() {}, execFile: (_file, _args, _options, done) => callbacks.push(done) });
  runtime.setBranch('p', 'main');
  runtime.captureBranch(project);
  callbacks.shift()(new Error('detached'));
  runtime.setBranch('p', 'main');
  callbacks.shift()(null, '1234567890');
  assert.equal(runtime.getBranch('p'), 'main');
  runtime.captureBranch(project);
  runtime.captureBranch(project);
  callbacks.pop()(null, 'new');
  callbacks.shift()(null, 'old');
  assert.equal(runtime.getBranch('p'), 'new');
});

test('Git revert respects the unsaved editor on case-insensitive Windows paths and keeps SSH case-sensitive', async () => {
  const handlers = new Map(), handle = (name, fn) => handlers.set(name, fn);
  const guard = createEditorGuard({ platform: 'win32' });
  guard.registerEditorIpc({ handle, listen: handle });
  handlers.get('editor:dirty')(true, 'p', '文档/Plan A.txt');
  const project = { id: 'p', kind: 'local' };
  registerGitIpc({ handle, findProject: () => project, affectsEditor: guard.affectsEditor, allowEditorClose: async () => false,
    projectGit: { read: async () => ({ applied: true }) } });
  const revert = () => handlers.get('project:git-apply')('p', 'patch', { path: '文档/plan a.txt', reverse: true });
  assert.deepEqual(await revert(), { applied: false });
  project.kind = 'ssh';
  assert.deepEqual(await revert(), { applied: true });
});
