const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { EventEmitter } = require('node:events');
const { FileOperations, TRANSFER_LIMITS } = require('../electron/file-operations.cjs');
const { WorkspaceStore } = require('../electron/state.cjs');
const { createRoomHistory, isWorkspaceLoaded } = require('../electron/app/room-history.cjs');
const { createRoomHost } = require('../electron/app/room-host.cjs');
const { UpdateManager } = require('../electron/updates.cjs');
const { registerUpdatesIpc } = require('../electron/features/updates/ipc.cjs');

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-safety-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('SSH validates every original path before merging selections or asking to delete', async () => {
  const ssh = { id: 'project', kind: 'ssh' }, calls = [];
  const files = new FileOperations({ confirmDelete: () => calls.push('confirm'), remote: () => ({ request: (op, args) => calls.push([op, args.path]) }) });
  const paths = Array(TRANSFER_LIMITS.maxSelections).fill('a');
  paths[paths.length - 1] = 'a\\b';
  await assert.rejects(files.remove(ssh, paths), /无效的远程文件路径/);
  await assert.rejects(files.copy(ssh, paths), /无效的远程文件路径/);
  await assert.rejects(files.remove(ssh, ['']), /无效的远程文件路径/);
  await assert.rejects(files.rename(ssh, 'a\\b', 'c'), /无效的远程文件路径/);
  await assert.rejects(files.create(ssh, 'a\\b', 'c', 'file'), /无效的远程文件路径/);
  await files.remove(ssh, ['a/b', 'a/b/c', 'a/b']);
  assert.deepEqual(calls, ['confirm', ['remove', 'a/b']]);
});

test('a read-only workspace keeps queued mail until a successful load proves the pane is gone', async t => {
  const userData = tempDir(t), file = path.join(userData, 'workspace.json'), id = randomUUID(), target = { seat: 'docs' };
  let store;
  const history = createRoomHistory({ userData, loaded: () => isWorkspaceLoaded(store), findTerminal: key => store.findTerminal(key) });
  const entry = { id, roomId: 'p', segmentId: 's', at: Date.now(), speaker: { kind: 'owner' }, blocks: [{ kind: 'text', text: '待送' }],
    targets: [target], deliveries: [{ target, status: 'waiting', runId: null }] };
  const queued = path.join(history.pendingDirectory, id + '.json'), raw = JSON.stringify({ projectId: 'p', entry, images: [], inFlight: null });
  fs.mkdirSync(history.pendingDirectory, { mode: 0o700 });
  fs.writeFileSync(queued, raw, { mode: 0o600 });
  const host = createRoomHost({ history, report: assert.fail });
  t.after(() => host.dispose());
  for (const data of ['{', JSON.stringify({ version: Number.MAX_SAFE_INTEGER, projects: [] }), null]) {
    if (data) fs.writeFileSync(file, data);
    store = new WorkspaceStore(data ? file : userData);
    await history.recoverClosed(store.projects);
    assert.throws(() => history.context('p', 'p'), { notReady: true });
    await host.refreshRoom('p', 'p');
    assert.equal(fs.readFileSync(queued, 'utf8'), raw);
  }
  store = new WorkspaceStore(path.join(userData, 'empty.json'));
  await host.refreshRoom('p', 'p');
  assert.equal(fs.existsSync(queued), false);
});

test('a missing installer before or during confirmation blocks quit and allows a fresh download', async t => {
  const dir = tempDir(t), file = path.join(dir, 'setup.exe'), updater = new EventEmitter(), calls = [];
  const version = '1.1.0';
  updater.checkForUpdates = async () => ({ isUpdateAvailable: true, updateInfo: { version } });
  updater.downloadUpdate = async () => updater.emit('update-downloaded', { version, downloadedFile: file });
  updater.quitAndInstall = () => calls.push('install');
  const updateManager = new UpdateManager({ updater, version: '1.0.0', distribution: 'installed' });
  t.after(() => updateManager.dispose());
  let remove = true;
  const { installUpdate } = registerUpdatesIpc({ updateManager, handle() {}, liveTerminalCount: () => 0, setQuitting: value => { if (value) calls.push('quit'); },
    allowEditorClose() { calls.push('confirm'); if (remove) fs.unlinkSync(file); return true; } });
  await updateManager.check();
  await assert.rejects(installUpdate(), /重新下载/);
  assert.deepEqual([calls, updateManager.getState().status], [[], 'error']);
  fs.writeFileSync(file, 'installer');
  await updateManager.check();
  await assert.rejects(installUpdate(), /重新下载/);
  assert.deepEqual(calls, ['confirm']);
  fs.writeFileSync(file, 'installer');
  updater.installerPath = dir;
  await updateManager.check();
  assert.throws(() => updateManager.install(), /重新下载/);
  updater.installerPath = file;
  remove = false;
  await updateManager.check();
  await installUpdate();
  assert.deepEqual(calls, ['confirm', 'confirm', 'quit', 'install']);
});
