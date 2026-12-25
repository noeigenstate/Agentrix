const { loadPreload } = require('./helpers/load-with-stubs.cjs');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { WorkspaceStore } = require('../electron/state.cjs');
const { BETA_AGREEMENT_VERSION, UpdateManager } = require('../electron/updates.cjs');
const { createIpcAdapter } = require('../electron/shared/ipc.cjs');
const { registerWorkspaceIpc } = require('../electron/features/workspace/ipc.cjs');
const { registerUpdatesIpc } = require('../electron/features/updates/ipc.cjs');

function fixture(t, channel, betaAgreement) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-settings-gate-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const file = path.join(directory, 'workspace.json'), store = new WorkspaceStore(file);
  store.updateSettings({ updateChannel: channel, betaAgreement });
  const calls = [], states = [], handlers = new Map();
  const manager = new UpdateManager({ updater: null, version: '1.3.26', channel, betaAgreement, onChange: state => states.push(state) });
  t.after(() => manager.dispose());
  const webContents = { mainFrame: { url: 'agentrix://app/index.html' } };
  const event = { sender: webContents, senderFrame: webContents.mainFrame };
  const adapter = createIpcAdapter({ ipcMain: { handle: (name, fn) => handlers.set(name, fn) }, getWindow: () => ({ webContents }), t: text => text });
  registerWorkspaceIpc({ ...adapter, getSettings: () => store.settings,
    updateStoreSettings: patch => { calls.push('save'); store.updateSettings(patch); },
    broadcast: () => calls.push('broadcast'), clearRestorePlans: () => calls.push('restore'), chooseVoiceModel: () => calls.push('voice'),
  });
  registerUpdatesIpc({ ...adapter, updateManager: manager, updateSettings: patch => store.updateSettings(patch) });
  let api;
  const electron = { contextBridge: { exposeInMainWorld: (_name, value) => { api = value; } },
    ipcRenderer: { invoke: (name, ...args) => handlers.get(name)(event, ...structuredClone(args)) } };
  loadPreload('electron/preload.cjs', electron);
  return { api, file, store, calls, states, manager };
}

test('api.settings refuses channel and agreement writes without changing either field or running side effects', async t => {
  for (const [channel, agreement] of [['stable', null], ['beta', 'old-agreement'], ['beta', BETA_AGREEMENT_VERSION]]) {
    const f = fixture(t, channel, agreement);
    const saved = fs.readFileSync(f.file, 'utf8'), settings = { ...f.store.settings }, update = f.manager.getState();
    for (const patch of [
      { updateChannel: 'beta', betaAgreement: BETA_AGREEMENT_VERSION },
      { updateChannel: 'stable' }, { betaAgreement: BETA_AGREEMENT_VERSION }, { betaAgreement: null },
      { updateChannel: undefined }, { betaAgreement: undefined },
      { updateChannel: 'beta', betaAgreement: BETA_AGREEMENT_VERSION, fontSize: 14, restoreSessions: false },
    ]) {
      assert.deepEqual(await f.api.settings(patch), { ok: false, error: '请在“关于”页面切换更新通道。' });
      assert.deepEqual(f.store.settings, settings);
      assert.equal(fs.readFileSync(f.file, 'utf8'), saved);
      const restored = new WorkspaceStore(f.file);
      assert.equal(restored.settings.updateChannel, channel);
      assert.equal(restored.settings.betaAgreement, agreement);
      assert.deepEqual(f.manager.getState(), update);
      assert.deepEqual(f.calls, []);
      assert.deepEqual(f.states, []);
    }
  }
});

test('a failed settings write leaves the old settings in effect through the next successful patch', async t => {
  const f = fixture(t, 'stable', null), before = f.store.settings;
  const write = t.mock.method(fs, 'writeFileSync', () => { throw Object.assign(new Error('disk full'), { code: 'ENOSPC' }); });
  assert.deepEqual(await f.api.settings({ fontSize: 17, restoreSessions: false }), { ok: false, error: 'disk full' });
  write.mock.restore();
  assert.deepEqual([f.store.settings, f.calls], [before, ['save']]);
  await f.api.settings({ language: 'zh' });
  assert.deepEqual(new WorkspaceStore(f.file).settings, { ...before, language: 'zh' });
  assert.deepEqual(await f.api.settings({ theme: 'light' }), { ok: true, value: undefined });
  assert.equal(Object.hasOwn(f.store.settings, 'theme'), false);
  assert.equal(Object.hasOwn(JSON.parse(fs.readFileSync(f.file, 'utf8')).settings, 'theme'), false);
});

test('ordinary settings still save while only setUpdateChannel can accept the agreement and change channels', async t => {
  const f = fixture(t, 'stable', null);
  assert.equal((await f.api.settings({ fontSize: 14, restoreSessions: false })).ok, true);
  assert.equal(f.store.settings.fontSize, 14);
  assert.equal(f.store.settings.updateChannel, 'stable');
  assert.equal(f.store.settings.betaAgreement, null);
  assert.deepEqual(f.calls, ['save', 'broadcast', 'restore', 'voice']);
  assert.deepEqual(await f.api.setUpdateChannel('beta'), { ok: false, error: '请先阅读并同意测试协议。' });
  const result = await f.api.setUpdateChannel('beta', BETA_AGREEMENT_VERSION);
  assert.equal(result.ok, true);
  assert.equal(result.value.channel, 'beta');
  assert.equal(result.value.agreed, true);
  assert.equal(new WorkspaceStore(f.file).settings.updateChannel, 'beta');
  assert.equal(new WorkspaceStore(f.file).settings.betaAgreement, BETA_AGREEMENT_VERSION);
  assert.deepEqual(f.states.at(-1), result.value);
});

test('api.settings keeps only the three Codex permission choices and refuses anything else without saving', async t => {
  const f = fixture(t, 'stable', null);
  assert.equal(f.store.settings.codexPermissions, 'full');
  for (const value of ['config', 'ask', 'full']) {
    assert.equal((await f.api.settings({ codexPermissions: value })).ok, true);
    assert.equal(new WorkspaceStore(f.file).settings.codexPermissions, value);
  }
  await f.api.settings({ codexPermissions: 'ask' });
  const saved = fs.readFileSync(f.file, 'utf8'); f.calls.length = 0;
  for (const value of ['bypass', '', null, undefined, 3]) {
    assert.deepEqual(await f.api.settings({ codexPermissions: value }), { ok: false, error: '无效的 Codex 权限设置。' });
    assert.equal(f.store.settings.codexPermissions, 'ask', 'a refused write leaves the choice as it was (not the permissive default)');
    assert.equal(fs.readFileSync(f.file, 'utf8'), saved);
    assert.deepEqual(f.calls, []);
  }
});

test('recent workspace checks use async access with bounded concurrency and timeout protection', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.mock.method(fs, 'existsSync', () => { throw new Error('synchronous existsSync must not be called'); });
  const handlers = new Map(), added = [];
  let recent = [
    { path: '/ok-1', name: 'One' },
    { path: '/hung', name: 'Hung' },
    { path: '/missing', name: 'Missing' },
    { path: '/ok-2', name: 'Two' },
  ];
  let inFlight = 0, peak = 0, cleared = 0;
  const twoStarted = Promise.withResolvers(), threeSettled = Promise.withResolvers();
  const realClearTimeout = globalThis.clearTimeout;
  t.mock.method(globalThis, 'clearTimeout', id => {
    realClearTimeout(id);
    if (++cleared === 3) threeSettled.resolve();
  });
  const gates = new Map(recent.map(item => [item.path, Promise.withResolvers()]));
  registerWorkspaceIpc({
    handle: (name, fn) => handlers.set(name, fn),
    getRecentProjects: () => recent,
    getRecentEntry: folder => recent.find(item => item.path === folder),
    forgetRecent: folder => { recent = recent.filter(item => item.path !== folder); },
    clearHistory: () => { recent = []; },
    addProject: (folder, name) => { added.push([folder, name]); return { project: { id: 'proj-1' } }; },
    broadcast: () => {},
    accessTimeout: 500,
    accessConcurrency: 2,
    access: async target => {
      inFlight++; peak = Math.max(peak, inFlight);
      if (inFlight === 2) twoStarted.resolve();
      try {
        if (target === '/hung') return await new Promise(() => {});
        await gates.get(target).promise;
        if (target === '/missing') throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      } finally { inFlight--; }
    },
  });
  const pending = handlers.get('workspace:recent')();
  await twoStarted.promise;
  assert.equal(peak, 2);
  gates.get('/ok-1').resolve();
  gates.get('/missing').resolve();
  gates.get('/ok-2').resolve();
  await threeSettled.promise;
  t.mock.timers.tick(500);
  assert.deepEqual(await pending, [
    { path: '/ok-1', name: 'One', exists: true },
    { path: '/hung', name: 'Hung', exists: false },
    { path: '/missing', name: 'Missing', exists: false },
    { path: '/ok-2', name: 'Two', exists: true },
  ]);
  assert.equal(peak, 2);
  assert.equal(await handlers.get('workspace:add-recent')('/ok-1'), 'proj-1');
  assert.deepEqual(added, [['/ok-1', 'One']]);
  await assert.rejects(handlers.get('workspace:add-recent')('/missing'), /文件夹已不存在/);
  await assert.rejects(handlers.get('workspace:add-recent')('/unknown'), /不在最近列表/);
  const timedOutAdd = handlers.get('workspace:add-recent')('/hung');
  t.mock.timers.tick(500);
  await assert.rejects(timedOutAdd, /文件夹已不存在/);
  assert.deepEqual((await handlers.get('workspace:forget-recent')('/hung')).map(item => item.path), ['/ok-1', '/missing', '/ok-2']);
  assert.deepEqual(await handlers.get('workspace:clear-recent')(), []);
});
