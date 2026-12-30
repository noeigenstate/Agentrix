// Adding a network folder that does not answer: plain words, main goes on meanwhile, and no folder is added twice.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { WorkspaceStore } = require('../electron/state.cjs');
const { registerAppWorkspace } = require('../electron/app/application-ipc.cjs');
const { registerWorkspaceIpc } = require('../electron/features/workspace/ipc.cjs');

const UNREACHABLE = '打不开这个文件夹，所以没有添加。它所在的网络位置或磁盘可能连不上，请检查后再试。', share = '\\\\away\\share';
const failure = (code, file) => Object.assign(new Error(`${code}: unknown error, realpath '${file}'`), { code });
const opened = async (store, folder) => store.add(await store.locate(folder)).added;
function app(t, picked) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-add-')), folder = path.join(root, 'Mixed Case'), handlers = new Map(), boxes = [];
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(folder);
  const store = new WorkspaceStore(path.join(root, 'workspace.json'));
  registerAppWorkspace({ registerWorkspaceIpc, store, fs, t: text => text, broadcast() {}, projectImageAuto: { enqueue() {} },
    dialog: { showOpenDialog: async () => ({ filePaths: picked(folder) }), showMessageBox: async (_, box) => { boxes.push(box); } } }, (name, action) => handlers.set(name, action));
  return { root, folder, store, boxes, add: () => handlers.get('workspace:add')() };
}

test('main never waits for a folder being added, and one that does not answer is refused in plain words', async t => {
  const f = app(t, folder => [folder, share]), answer = Promise.withResolvers(), asked = Promise.withResolvers(), { realpath } = fs.promises;
  t.mock.method(fs.realpathSync, 'native', () => assert.fail('main waits for the folder'));
  t.mock.method(fs.promises, 'realpath', file => { if (file !== share) return realpath(file); asked.resolve(); return answer.promise; });
  const added = f.add();
  let refused = null;
  added.catch(error => { refused = error; });
  await asked.promise;
  assert.equal(refused, null, 'the window is told once the folder answers');
  answer.reject(failure('UNKNOWN', share));
  assert.equal((await added).length, 1);
  assert.deepEqual(f.boxes.map(box => box.detail), [`“${path.basename(share)}” ${UNREACHABLE}`]);
  assert.equal(f.store.projects.length, 1, 'the folder chosen with it is added');
});

test('a folder that is gone, one without access and one whose server is unknown each have their words, by the command line too', async t => {
  const f = app(t, () => []), missing = path.join(f.root, 'missing');
  await assert.rejects(f.store.locate(missing), { message: '找不到这个文件夹，所以没有添加。它可能已被移动或删除。', code: 'ENOENT' });
  assert.throws(() => f.store.add(missing), { message: '找不到这个文件夹，所以没有添加。它可能已被移动或删除。' });
  let code = 'EPERM';
  t.mock.method(fs.promises, 'realpath', async file => { throw failure(code, file); });
  await assert.rejects(f.store.locate(missing), { message: '没有权限打开这个文件夹，所以没有添加。' });
  code = 'ENOENT';
  await assert.rejects(f.store.locate(share), { message: UNREACHABLE });
});

test('a picked folder whose project is removed before it answers is not added again', async t => {
  const f = app(t, folder => [folder]), answer = Promise.withResolvers(), asked = Promise.withResolvers(), { realpath } = fs.promises;
  const { project } = f.store.add(f.folder);
  t.mock.method(fs.promises, 'realpath', async file => { asked.resolve(); await answer.promise; return realpath(file); });
  const added = f.add();
  await asked.promise;
  f.store.remove(project.id);
  answer.resolve();
  assert.deepEqual([await added, f.store.projects], [[], []]);
  assert.equal((await f.add()).length, 1, 'picked after the removal, it is added');
});

// macOS gives a folder back in the letter case it was asked for in.
test('on macOS two launches at once in different letter case add one project, and a removal holds for either', async t => {
  const f = app(t, () => []), alias = path.join(f.root, 'mixed case'), { stat } = fs.promises, asFolder = file => file.toLowerCase() === f.folder.toLowerCase() ? f.folder : file;
  t.mock.method(fs.promises, 'realpath', async file => file);
  t.mock.method(fs.promises, 'stat', async file => stat(asFolder(file)));
  const { platform } = process;
  Object.defineProperty(process, 'platform', { value: 'darwin' });
  t.after(() => Object.defineProperty(process, 'platform', { value: platform }));
  const [first, second] = await Promise.all([f.store.locate(f.folder), f.store.locate(alias)]);
  assert.deepEqual([f.store.add(first).added, f.store.add(second).added, f.store.projects.length], [true, false, 1]);
  const late = await f.store.locate(alias), locate = f.store.locator();
  f.store.remove(f.store.projects[0].id);
  assert.deepEqual([f.store.add(late).project, f.store.add(await locate(alias)).project, f.store.projects], [null, null, []]);
});

test('the same folder in another letter case, also asked for twice at once, is one project', async t => {
  const f = app(t, folder => [folder]), alias = path.join(f.root, 'mixed case');
  if (!fs.existsSync(alias)) return t.skip('Case-sensitive filesystem');
  const added = await Promise.all([opened(f.store, f.folder), opened(f.store, alias)]);
  // Either of the two may be the first to be looked at.
  assert.deepEqual([added.sort(), await opened(f.store, alias), f.store.add(alias).added, f.store.projects.length], [[false, true], false, false, 1]);
  await assert.rejects(opened(f.store, path.join(f.root, 'workspace.json')), /请选择项目文件夹/);
});
