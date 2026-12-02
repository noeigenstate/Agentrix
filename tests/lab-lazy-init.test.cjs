require('./fixtures/lab-isolation.cjs');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { loadWithStubs } = require('./helpers/load-with-stubs.cjs');
const { createLab, hasLabResidue } = require('../electron/features/lab/index.cjs');
const { LabEngine } = require('../electron/features/lab/engine.cjs');
const { LabStore } = require('../electron/features/lab/store.cjs');

class FakeContents extends EventEmitter {
  constructor() { super(); this.mainFrame = { url: 'agentrix://app/index.html' }; this.zoom = 1; this.messages = []; }
  setZoomMode(value) { this.zoomMode = value; }
  setZoomFactor(value) { this.zoom = value; }
  getZoomFactor() { return this.zoom; }
  setWindowOpenHandler(handler) { this.openHandler = handler; }
  setBackgroundThrottling(allowed) { this.throttling = allowed; }
  send(...args) { this.messages.push(args); }
}
class FakeWindow extends EventEmitter {
  constructor(options = {}) { super(); this.options = options; this.webContents = new FakeContents(); this.visible = false; }
  isDestroyed() { return !!this.destroyed; }
  isVisible() { return this.visible; }
  isMinimized() { return false; }
  restore() {}
  show() { this.visible = true; this.emit('show'); }
  focus() {}
  close() { this.destroyed = true; this.emit('closed'); }
  setBackgroundColor(value) { this.background = value; }
  async loadURL(url) { this.url = url; this.webContents.mainFrame.url = url; this.webContents.emit('did-finish-load'); }
}
class FakeIpc extends EventEmitter {
  constructor() { super(); this.handlers = new Map(); }
  handle(name, fn) { this.handlers.set(name, fn); }
  removeHandler(name) { this.handlers.delete(name); }
  invoke(name, event, ...args) { return this.handlers.get(name)(event, ...args); }
}
const sender = window => ({ sender: window.webContents, senderFrame: window.webContents.mainFrame });

async function tempDir(t) {
  const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'lab-lazy-')));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}

test('showing the main window without lab residue never loads engine.cjs, while opening the lab initializes on demand', async t => {
  assert.equal(typeof hasLabResidue, 'function');
  const userData = await tempDir(t);
  let engineLoads = 0;
  const fakeEngine = {
    ready: Promise.resolve(),
    subscribe: () => () => {},
    list: async () => [{ id: 'demo' }],
    close() { this.closed = true; },
    waitForQuit: () => null,
  };
  const { createLab: isolatedCreateLab } = loadWithStubs(require.resolve('../electron/features/lab/index.cjs'), (name, localRequire) => {
    if (name === './engine.cjs') {
      engineLoads++;
      return { LabEngine: class { constructor() { return fakeEngine; } } };
    }
    return localRequire(name);
  });

  const main = new FakeWindow(), created = [], ipcMain = new FakeIpc();
  let checkSettled;
  const checkDone = new Promise(resolve => { checkSettled = resolve; });
  const lab = isolatedCreateLab({
    userData,
    getProjects: () => [],
    getSettings: () => ({ theme: 'dark', language: 'zh', uiZoom: 100 }),
    getMainWindow: () => main,
    BrowserWindow: class extends FakeWindow { constructor(options) { super(options); created.push(this); } },
    ipcMain,
    hasCleanupResidue: async dir => { const needed = await hasLabResidue(dir); checkSettled(needed); return needed; },
  });
  t.after(() => lab.dispose());

  main.show();
  assert.equal(await checkDone, false);
  assert.equal(engineLoads, 0);

  // Opening the lab window initializes the engine on demand and serves IPC normally.
  await lab.open();
  const listed = await ipcMain.invoke('lab:list', sender(created[0]));
  assert.equal(engineLoads, 1);
  assert.deepEqual(listed, { ok: true, value: [{ id: 'demo' }] });
});

test('lazy lab initialization and window chrome respect injected win32, darwin and linux platforms', async t => {
  for (const platform of ['win32', 'darwin', 'linux']) {
    const userData = await tempDir(t);
    let engineLoads = 0;
    const created = [], main = new FakeWindow(), ipcMain = new FakeIpc();
    let checkSettled;
    const checkDone = new Promise(resolve => { checkSettled = resolve; });
    const lab = createLab({
      userData, platform,
      getProjects: () => [],
      getSettings: () => ({ theme: 'dark', language: 'zh', uiZoom: 100 }),
      getMainWindow: () => main,
      BrowserWindow: class extends FakeWindow { constructor(options) { super(options); created.push(this); } },
      ipcMain,
      hasCleanupResidue: async dir => { const needed = await hasLabResidue(dir); checkSettled(needed); return needed; },
      engineFactory: () => {
        engineLoads++;
        return { ready: Promise.resolve(), subscribe: () => () => {}, list: async () => [], close() {}, waitForQuit: () => null };
      },
    });
    main.show();
    assert.equal(await checkDone, false, platform);
    assert.equal(engineLoads, 0, platform);

    await lab.open();
    assert.equal(engineLoads, 1, platform);
    if (platform === 'darwin') assert.equal(created[0].options.titleBarStyle, 'hidden');
    else assert.equal(created[0].options.frame, false, platform);
    lab.dispose();
  }
});

test('a clean lab folder with completed experiments and empty pending-cleanup does not wake the engine', async t => {
  const userData = await tempDir(t);
  const store = new LabStore(userData);
  await store.save({ id: randomUUID(), createdAt: 1, state: 'done', tasks: [], runs: [], lanes: [] });
  await store.writeCleanup([]);
  await fs.mkdir(path.join(userData, 'lab', 'private'), { recursive: true });
  await fs.mkdir(path.join(userData, 'lab', 'references'), { recursive: true });
  assert.equal(await hasLabResidue(userData), false);
});

test('startup wakes the engine when residue exists from an interrupted run', async t => {
  const cases = [
    ['active marker', async dir => { await fs.mkdir(path.join(dir, 'lab'), { recursive: true }); await fs.writeFile(path.join(dir, 'lab', 'active'), '1'); }],
    ['pending cleanup entry', async dir => { await new LabStore(dir).writeCleanup([{ experimentId: randomUUID(), runId: randomUUID(), source: 'history', worktrees: true }]); }],
    ['corrupt pending cleanup', async dir => { await fs.mkdir(path.join(dir, 'lab'), { recursive: true }); await fs.writeFile(path.join(dir, 'lab', 'pending-cleanup.json'), '{bad'); }],
    ['leftover private run folder', async dir => { await fs.mkdir(path.join(dir, 'lab', 'private', randomUUID()), { recursive: true }); }],
    ['leftover reference folder', async dir => { await fs.mkdir(path.join(dir, 'lab', 'references', randomUUID()), { recursive: true }); }],
  ];
  for (const [label, setup] of cases) {
    const userData = await tempDir(t);
    await setup(userData);
    assert.equal(await hasLabResidue(userData), true, label);

    const main = new FakeWindow(), ipcMain = new FakeIpc();
    let wokenResolve;
    const woken = new Promise(resolve => { wokenResolve = resolve; });
    const lab = createLab({
      userData,
      getProjects: () => [],
      getSettings: () => ({ theme: 'dark', language: 'zh', uiZoom: 100 }),
      getMainWindow: () => main,
      BrowserWindow: FakeWindow,
      ipcMain,
      engineFactory: () => {
        wokenResolve();
        return { ready: Promise.resolve(), subscribe: () => () => {}, close() {}, waitForQuit: () => null };
      },
    });
    main.show();
    await woken;
    lab.dispose();
  }
});

test('LabEngine clears the active marker after startup recovery finishes cleanly', async t => {
  const userData = await tempDir(t);
  const store = new LabStore(userData), id = randomUUID(), runId = randomUUID(), removed = [];
  await store.markActive(true);
  await store.save({ id, createdAt: 1, state: 'running', sources: ['history'], tasks: [],
    lanes: [{ source: 'history', state: 'running' }], runs: [{ id: runId, source: 'history', state: 'error' }] });
  const runDir = path.join(store.folder(id), 'runs', runId);
  await fs.mkdir(runDir, { recursive: true });
  await fs.writeFile(path.join(runDir, 'container.json'), JSON.stringify({ id: 'a'.repeat(64) }));
  assert.equal(await hasLabResidue(userData), true);

  const engine = new LabEngine({
    userData,
    providers: [],
    sourceTools: { docker: { async sweep() {}, async remove(containerId) { removed.push(containerId); } } },
    recovery: async () => [],
  });
  try {
    await engine.ready;
    await engine.cleanupTail;
    assert.equal((await engine.list())[0].state, 'stopped');
    assert.deepEqual(removed, ['a'.repeat(64)]);
    assert.equal(await hasLabResidue(userData), false);
  } finally {
    engine.close();
  }
});
