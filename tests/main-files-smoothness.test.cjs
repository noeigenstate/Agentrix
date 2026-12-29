const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');
const { enrichRemoteDirectory } = require('../electron/features/files/remote-files.cjs');
const { registerFilesIpc } = require('../electron/features/files/ipc.cjs');
const { createPageCapture } = require('../electron/features/files/capture-page.cjs');
const { createFileCards } = require('../electron/features/files/file-cards.cjs');
const { createEditorGuard } = require('../electron/features/files/editor-guard.cjs');
const { PreviewResources } = require('../electron/preview-resources.cjs');
const { endProcesses } = require('../electron/features/updates/program-holders.cjs');
const { createCliUpdates } = require('../electron/features/updates/cli-updates.cjs');
const { listProjectImageCandidates } = require('../electron/features/workspace/project-images.cjs');
const { createStateBroadcaster, themedProjectImage } = require('../electron/app/public-state.cjs');
const { registerImageIpc } = require('../electron/app/images.cjs');
const { sanitizeProjectSvg } = require('../electron/project-svg.cjs');
const { summarize } = require('../electron/features/dashboard/summary.cjs');

test('enrichRemoteDirectory bounds stalled 200-entry SSH listings to one wave and skips closed links', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const entries = Array.from({ length: 200 }, (_, i) => ({ name: `f${i}.txt`, path: `dir/f${i}.txt`, kind: 'file' }));
  let calls = 0, abortedSignals = 0;
  const stalledRemote = {
    closed: false,
    request(_op, _args, { signal } = {}) {
      calls++;
      return new Promise((_resolve, reject) => {
        signal?.addEventListener('abort', () => { abortedSignals++; reject(new Error('Remote request cancelled')); }, { once: true });
      });
    },
  };
  const pending = enrichRemoteDirectory(stalledRemote, { path: 'dir', entries }, { budgetMs: 60 });
  t.mock.timers.tick(60);
  const result = await pending;
  assert.equal(result.entries.length, 200);
  assert.ok(calls <= 8, `expected at most one wave (<=8 calls), got ${calls}`);
  assert.equal(abortedSignals, calls, 'all in-flight stat requests receive abort signal');

  let closedCalls = 0;
  const closedRemote = { closed: true, request: async () => { closedCalls++; return {}; } };
  await enrichRemoteDirectory(closedRemote, { path: 'dir', entries: entries.slice(0, 5) }, { budgetMs: 60 });
  assert.equal(closedCalls, 0, 'closed remote skips stat enrichment immediately');
});

test('a broken file whose name reads like a lost connection leaves the other files their size and time', async () => {
  const entries = ['timeout-report.txt', '已关闭.txt', 'a.txt', 'b.txt'].map(name => ({ name, path: name, kind: 'file' }));
  const listed = async refusal => {
    let calls = 0;
    const remote = { closed: false, request: async (_op, { path: name }) => {
      calls++;
      if (name === 'timeout-report.txt' || name === '已关闭.txt') throw new Error(refusal ?? `[Errno 13] Permission denied: '${name}'`);
      return { file: true, size: 5, mtimeMs: 9 };
    } };
    const { entries: rows } = await enrichRemoteDirectory(remote, { path: '', entries }, { concurrency: 1 });
    return { calls, sizes: rows.map(row => row.size) };
  };
  assert.deepEqual(await listed(), { calls: 4, sizes: [undefined, undefined, 5, 5] });
  assert.equal((await listed('远程请求较多，请稍后重试。')).calls, 1, 'a connection over its limit is asked no more');
});

test('project:directory deduplicates concurrent in-flight scans and returns isolated clones', async () => {
  const handlers = new Map();
  let dirCalls = 0;
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const remote = {
    request: async op => {
      if (op === 'directory') {
        dirCalls++;
        await gate;
        return { path: 'src', entries: [{ name: 'a.ts', path: 'src/a.ts', kind: 'file', size: 10, mtimeMs: 1 }] };
      }
      throw new Error(`unexpected ${op}`);
    },
  };
  const projects = new Map([['r1', { id: 'r1', kind: 'ssh', path: '/srv/app' }]]);
  registerFilesIpc({
    handle: (ch, fn) => handlers.set(ch, fn),
    listen: () => {},
    findProject: id => { const p = projects.get(id); if (!p) throw new Error('missing'); return p; },
    remoteFor: () => remote,
    fileOperations: {},
    clipboardWrites: {},
    clipboard: {},
    affectsEditor: () => false,
    allowEditorClose: async () => true,
    dialog: {},
    app: {},
    getWindow: () => null,
    getActiveFileTree: () => null,
    setActiveFileTree: () => {},
    setActiveTerminal: () => {},
    send: () => {},
    previewResources: { open: () => ({}), close: () => {} },
    shell: {},
  });
  const dirHandler = handlers.get('project:directory');
  const pending = Array.from({ length: 5 }, () => dirHandler('r1', 'src', 0));
  release();
  const results = await Promise.all(pending);
  assert.equal(dirCalls, 1, '5 concurrent overlapping scans share 1 remote request');
  results[0].entries.push({ name: 'mutated' });
  assert.equal(results[1].entries.length, 1, 'each caller receives an isolated entries clone');
  await dirHandler('r1', 'src', 0);
  assert.equal(dirCalls, 2, 'subsequent scan after completion fetches fresh data');
});

test('a folder asked for after a reconnect is read over the new connection, not with the lost one', async () => {
  const handlers = new Map(), lost = {}, lostAnswer = new Promise((_resolve, reject) => { lost.fail = reject; });
  let remote = { request: () => lostAnswer };
  registerFilesIpc({ handle: (channel, handler) => handlers.set(channel, handler), listen() {}, findProject: id => ({ id, kind: 'ssh', path: '/srv/app' }), remoteFor: () => remote });
  const read = () => handlers.get('project:directory')('r1', 'src', 0);
  const before = read();
  remote = { request: async () => ({ path: 'src', entries: [] }) };
  const after = read();
  lost.fail(new Error('SSH 连接已断开，请重新连接。'));
  await assert.rejects(before, /已断开/);
  assert.deepEqual(await after, { path: 'src', entries: [] });
});

test('capturePage fails immediately on post-dom-ready crash and never calls methods after timeout destroy', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let onExec = null;
  class FakeWindow {
    constructor() {
      this.destroyed = false;
      this.invalidated = 0;
      this.captured = 0;
      const events = new EventEmitter();
      this.webContents = Object.assign(events, {
        setWindowOpenHandler() {},
        setAudioMuted() {},
        setWebRTCIPHandlingPolicy() {},
        executeJavaScript: () => {
          onExec?.();
          return new Promise(() => {});
        },
        invalidate: () => {
          if (this.destroyed) throw new Error('invalidate on destroyed WebContents');
          this.invalidated++;
        },
        capturePage: async () => {
          if (this.destroyed) throw new Error('capturePage on destroyed WebContents');
          this.captured++;
          return { isEmpty: () => true };
        },
      });
      FakeWindow.instances.push(this);
    }
    loadURL() {
      queueMicrotask(() => this.webContents.emit('dom-ready'));
      return Promise.resolve();
    }
    isDestroyed() { return this.destroyed; }
    destroy() { this.destroyed = true; }
  }
  FakeWindow.instances = [];

  // 1) Crash after dom-ready (while stuck in executeJavaScript) rejects immediately without ticking timeout.
  const exec1 = new Promise(resolve => { onExec = resolve; });
  const captureCrash = createPageCapture(FakeWindow, { timeout: 5000, settle: 200, fontWait: 4000 });
  const crashPromise = captureCrash('project-preview://p1/a.html');
  await exec1;
  const win1 = FakeWindow.instances.at(-1);
  win1.webContents.emit('render-process-gone');
  await assert.rejects(crashPromise, /Preview renderer exited/);
  assert.equal(win1.destroyed, true);

  // 2) Timeout destroys window and clears settle/fontWait timers so invalidate/capturePage never run after destroy.
  const exec2 = new Promise(resolve => { onExec = resolve; });
  const captureTimeout = createPageCapture(FakeWindow, { timeout: 40, settle: 80, fontWait: 10 });
  const timeoutPromise = captureTimeout('project-preview://p1/b.html');
  await exec2;
  t.mock.timers.tick(40);
  await assert.rejects(timeoutPromise, /Preview capture timed out/);
  const win2 = FakeWindow.instances.at(-1);
  assert.equal(win2.destroyed, true);
  t.mock.timers.tick(500);
  await Promise.resolve();
  assert.deepEqual([win2.invalidated, win2.captured], [0, 0]);
});

test('picture-thumbnail preload closes ImageBitmap and MessagePort on both normal and early-return paths', async t => {
  const load = Module._load;
  const ipcRenderer = new EventEmitter();
  const preloadPath = require.resolve('../electron/features/files/picture-thumbnail-preload.cjs');
  delete require.cache[preloadPath];
  t.mock.method(Module, '_load', function (name, ...args) {
    return name === 'electron' ? { ipcRenderer } : load.call(this, name, ...args);
  });
  let bitmapsCreated = 0, bitmapsClosed = 0;
  const saved = {};
  const fakeGlobals = {
    createImageBitmap: async () => {
      bitmapsCreated++;
      const width = bitmapsCreated === 1 ? 800 : 100;
      return { width, height: 100, close() { bitmapsClosed++; } };
    },
    OffscreenCanvas: class {
      getContext() { return { fillRect() {}, drawImage() {} }; }
      async convertToBlob({ type }) { return new Blob(['ok'], { type }); }
    },
  };
  for (const [k, v] of Object.entries(fakeGlobals)) {
    saved[k] = Object.getOwnPropertyDescriptor(globalThis, k);
    Object.defineProperty(globalThis, k, { configurable: true, writable: true, value: v });
  }
  t.after(() => {
    delete require.cache[preloadPath];
    for (const [k, desc] of Object.entries(saved)) {
      if (desc) Object.defineProperty(globalThis, k, desc); else delete globalThis[k];
    }
  });
  require(preloadPath);

  const sendOne = input => new Promise(resolve => {
    let closed = 0, posted;
    const port = {
      postMessage(value) { posted = value; },
      close() { closed++; resolve({ posted, closed }); },
    };
    ipcRenderer.emit('picture-thumbnail', { ports: [port] }, input);
  });
  const first = await sendOne(Buffer.from('wide'));
  assert.match(first.posted, /^data:image\/jpeg;base64,/);
  assert.equal(first.closed, 1);
  const second = await sendOne('data:image/png;base64,c21hbGw=');
  assert.equal(second.posted, null, 'small inline image takes early return');
  assert.equal(second.closed, 1);
  assert.deepEqual([bitmapsCreated, bitmapsClosed], [2, 2], 'every ImageBitmap is closed');
});

test('video cards reuse cached preview sessions and do not evict an open user preview tab', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-vid-card-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(path.join(root, 'page.html'), '<h1>Tab</h1>');
  fs.writeFileSync(path.join(root, 'clip.mp4'), Buffer.alloc(32));
  const project = { id: 'p1', kind: 'local', path: root };
  const previews = new PreviewResources(() => { throw new Error('no remote'); });
  const openTab = previews.open(project, 'page.html', 'html');
  let openCalls = 0;
  const origOpen = previews.open.bind(previews);
  previews.open = (...args) => { openCalls++; return origOpen(...args); };

  const card = createFileCards({ previews, capture: async () => null });
  const first = await card(project, 'clip.mp4');
  for (let i = 0; i < 40; i++) {
    const again = await card(project, 'clip.mp4');
    assert.equal(again.url, first.url);
  }
  assert.equal(openCalls, 1, '41 renders of the same video card open only 1 preview slot');
  assert.equal(previews.hasUrl(openTab.url), true, 'open user HTML preview tab is not evicted');
});

test('editor guard clears request if send throws, and rename/delete re-check project after allowEditorClose', async () => {
  let failSend = true;
  const sent = [];
  const guard = createEditorGuard({
    getWindow: () => ({ isDestroyed: () => false }),
    showWindow: () => {},
    send: (ch, id) => {
      if (failSend) throw new Error('window gone');
      sent.push([ch, id]);
    },
    randomUUID: () => `req-${sent.length + 1}`,
    dialog: {},
    t: s => s,
  });
  const listeners = new Map();
  guard.registerEditorIpc({ handle: () => {}, listen: (ch, fn) => listeners.set(ch, fn) });
  listeners.get('editor:dirty')(true, 'p1', 'a.txt');

  assert.throws(() => guard.allowEditorClose(), /window gone/);
  failSend = false;
  const second = guard.allowEditorClose();
  assert.equal(sent.length, 1, 'failed send did not lock out subsequent allowEditorClose for 60s');
  listeners.get('editor:close-result')(sent[0][1], true);
  assert.equal(await second, true);

  // Only the editor answers its question: text saved a moment ago says nothing of what has been typed since.
  const asked = guard.allowEditorClose();
  listeners.get('editor:dirty')(false);
  assert.equal(await guard.allowEditorClose(), true, 'with nothing unsaved a new caller goes ahead');
  listeners.get('editor:close-result')(sent.at(-1)[1], false);
  assert.equal(await asked, false, 'the one that asked hears what the owner chose');

  // Project removed during allowEditorClose must cause rename/delete to fail instead of operating on stale project.
  const handlers = new Map();
  const projects = new Map([['p1', { id: 'p1', kind: 'local', path: '/tmp/p1' }]]);
  let renamed = 0, removed = 0;
  registerFilesIpc({
    handle: (ch, fn) => handlers.set(ch, fn),
    listen: () => {},
    findProject: id => { const p = projects.get(id); if (!p) throw new Error('project removed'); return p; },
    remoteFor: () => null,
    fileOperations: { rename: async (_project, _path, _name, beforeRename) => { if (await beforeRename()) renamed++; }, remove: async (_project, paths, beforeDelete) => { if (await beforeDelete(paths)) removed++; } },
    clipboardWrites: {},
    clipboard: {},
    affectsEditor: () => true,
    allowEditorClose: async () => { projects.delete('p1'); return true; },
    dialog: {},
    app: {},
    getWindow: () => null,
    getActiveFileTree: () => null,
    setActiveFileTree: () => {},
    setActiveTerminal: () => {},
    send: () => {},
    previewResources: { open: () => ({}), close: () => {} },
    shell: {},
  });
  await assert.rejects(handlers.get('project:rename-entry')('p1', 'a.txt', 'b.txt'), /project removed/);
  projects.set('p1', { id: 'p1', kind: 'local', path: '/tmp/p1' });
  await assert.rejects(handlers.get('project:delete-entries')('p1', ['a.txt']), /project removed/);
  assert.deepEqual([renamed, removed], [0, 0]);
});

test('endProcesses decodes split UTF-8 Chinese Windows paths and cli-updates.start clears prior timer', async t => {
  const chinesePath = 'C:\\Users\\测试用户\\AppData\\codex.exe';
  const target = { pid: 4242, created: '1337000000', file: chinesePath };
  const payload = Buffer.from(`${JSON.stringify([target])}\n`, 'utf8');
  const charByte = payload.indexOf(Buffer.from('测', 'utf8'));
  assert.ok(charByte > 0);
  let replied = '';
  await endProcesses([target], (_cmd, _args, _opts, done) => {
    const child = {
      stdout: new EventEmitter(),
      stdin: Object.assign(new EventEmitter(), { end(text) { replied = text; done(null); } }),
    };
    queueMicrotask(() => {
      // Split right inside the 3-byte UTF-8 sequence for '测'.
      child.stdout.emit('data', payload.subarray(0, charByte + 1));
      child.stdout.emit('data', payload.subarray(charByte + 1));
      child.stdout.emit('end');
    });
    return child;
  });
  assert.deepEqual(JSON.parse(replied.trim()), [4242], 'split UTF-8 path matches target and confirms PID');

  t.mock.timers.enable({ apis: ['setTimeout'] });
  let checks = 0;
  const updates = createCliUpdates({
    agents: { getState: () => ({}) },
    env: {},
    fetch: async () => { checks++; return { ok: false, status: 500 }; },
  });
  updates.start();
  updates.start();
  updates.dispose();
  t.mock.timers.tick(60_000);
  await Promise.resolve();
  assert.equal(checks, 0, 'second start() cleared first timer so dispose() leaves no orphaned check');
});

test('listProjectImageCandidates deduplicates mixed-case Windows directories and icon targets', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-proj-img-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'Public'));
  if (!fs.existsSync(path.join(root, 'PUBLIC'))) return t.skip('names on this disk differ by case, as they never do on Windows');
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64"><rect width="64" height="64"/></svg>';
  fs.writeFileSync(path.join(root, 'Public', 'logo.svg'), svg);
  // Reference both Public/logo.svg and public/logo.svg from package.json, manifest, and README.
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({
    build: { directories: { buildResources: 'public' } },
  }));
  fs.writeFileSync(path.join(root, 'manifest.json'), JSON.stringify({
    icons: [{ src: 'public/logo.svg' }, { src: 'Public/logo.svg' }],
  }));
  fs.writeFileSync(path.join(root, 'README.md'), '![a](PUBLIC/logo.svg)\n![b](public/logo.svg)\n');

  let opendirCount = 0;
  const realOpendir = fs.promises.opendir.bind(fs.promises);
  t.mock.method(fs.promises, 'opendir', async (dir, ...rest) => {
    if (path.basename(dir).toLowerCase() === 'public') opendirCount++;
    return realOpendir(dir, ...rest);
  });

  const { candidates } = await listProjectImageCandidates(root, async () => null, undefined, { platform: 'win32' });
  assert.equal(candidates.length, 1);
  assert.equal(opendirCount, 1, 'mixed-case directory is walked only once on win32');
});

test('createStateBroadcaster coalesces bursts, deduplicates unchanged state and gates syncWatchers on project changes', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const sent = [];
  let watcherSyncs = 0, version = 1, projectIds = 'p1';
  const broadcaster = createStateBroadcaster({
    send: (_ch, payload) => sent.push(payload.version),
    publicState: () => ({ version, projects: [projectIds] }),
    syncWatchers: () => watcherSyncs++,
    projectKey: () => projectIds,
    now: Date.now,
    coalesceMs: 16,
  });
  for (let i = 0; i < 10; i++) broadcaster.broadcast();
  await Promise.resolve();
  assert.deepEqual([sent, watcherSyncs], [[1], 1], '10 sync broadcasts collapse into 1 send and 1 watcher sync');

  // Identical state after coalesce window suppresses duplicate workspace:changed emission and syncWatchers.
  t.mock.timers.tick(20);
  broadcaster.broadcast();
  await Promise.resolve();
  assert.deepEqual([sent, watcherSyncs], [[1], 1]);

  // Changing state inside coalesceMs collapses rapid updates into one trailing frame flush.
  version = 2; broadcaster.broadcast();
  await Promise.resolve();
  assert.deepEqual(sent, [1, 2]);
  version = 3; broadcaster.broadcast();
  version = 4; projectIds = 'p1,p2'; broadcaster.broadcast();
  assert.deepEqual(sent, [1, 2]);
  t.mock.timers.tick(16);
  assert.deepEqual([sent, watcherSyncs], [[1, 2, 4], 2]);
  broadcaster.dispose();
});

test('themedProjectImage caches normalized SVG output and maps saved light ink to #f2f2f2', () => {
  const dark = sanitizeProjectSvg(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><path d="M0 0h16" stroke="currentColor"/></svg>'));
  const lightXml = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><path d="M0 0h16" stroke="var(--agentrix-project-ink, #181818)"/></svg>';
  const light = `data:image/svg+xml;base64,${Buffer.from(lightXml).toString('base64')}`;
  assert.equal(themedProjectImage(dark), dark);
  assert.equal(themedProjectImage(light), dark);
  assert.equal(themedProjectImage(light), themedProjectImage(light));
});

test('agent:saveImage returns newly written file immediately and prunes expired attachments in background', async t => {
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-img-prune-'));
  t.after(() => fs.rmSync(userData, { recursive: true, force: true }));
  const folder = path.join(userData, 'attachments');
  fs.mkdirSync(folder, { recursive: true });
  const expired = path.join(folder, 'expired.png'), fresh = path.join(folder, 'fresh.png');
  fs.writeFileSync(expired, 'old');
  fs.writeFileSync(fresh, 'new');
  const oldTime = new Date(Date.now() - 10 * 24 * 3600 * 1000);
  fs.utimesSync(expired, oldTime, oldTime);

  const handlers = new Map();
  registerImageIpc({
    handle: (ch, fn) => handlers.set(ch, fn),
    app: { getPath: () => userData },
    findProject: () => ({ id: 'p1', kind: 'local', path: userData }),
    getSession: () => null,
    clipboard: {},
    nativeImage: {},
    isGeneratedImage: () => false,
    remoteImage: async () => Buffer.alloc(0),
  });
  const saved = await handlers.get('agent:saveImage')('p1', Uint8Array.from([137, 80, 78, 71]), 'image/png');
  assert.ok(fs.existsSync(saved), 'saved file exists immediately on return');
  assert.ok(fs.existsSync(fresh), 'fresh attachment is preserved');
  // Wait for background prune micro-tasks/I/O to settle.
  for (let i = 0; i < 40 && fs.existsSync(expired); i++) await new Promise(r => setTimeout(r, 10));
  assert.equal(fs.existsSync(expired), false, 'expired attachment is pruned asynchronously');
  assert.ok(fs.existsSync(saved), 'newly saved file is not deleted by cleanup');
});

test('dashboard summarize sliding-window trendOf matches 7-day rolling daily and weekly pass rates', () => {
  const DAY = 86_400_000;
  const now = new Date('2026-04-15T12:00:00').getTime();
  const runs = [
    { id: '1', projectId: 'p1', project: 'P1', agent: 'claude', model: 'claude-sonnet-4-6', kind: 'backend', at: now - 8 * DAY, exitCode: 0, reason: 'exit', checks: { passed: 1, failed: 0 } },
    { id: '2', projectId: 'p1', project: 'P1', agent: 'claude', model: 'claude-sonnet-4-6', kind: 'backend', at: now - 3 * DAY, exitCode: 0, reason: 'exit', checks: { passed: 0, failed: 1 } },
    { id: '3', projectId: 'p1', project: 'P1', agent: 'claude', model: 'claude-sonnet-4-6', kind: 'backend', at: now - 1 * DAY, exitCode: 0, reason: 'exit', checks: { passed: 1, failed: 0 } },
  ];
  const daily = summarize({ runs, projects: [{ id: 'p1', name: 'P1' }], query: { projectId: null, range: '30d' }, now });
  const lastDay = daily.trend.points.at(-1);
  assert.equal(daily.trend.unit, 'day');
  assert.deepEqual({ tasks: lastDay.tasks, passed: lastDay.passed, passRate: lastDay.passRate }, { tasks: 2, passed: 1, passRate: 0.5 });

  const longRuns = [
    { id: 'a', projectId: 'p1', project: 'P1', agent: 'claude', model: 'claude-sonnet-4-6', kind: 'backend', at: now - 90 * DAY, exitCode: 0, reason: 'exit', checks: { passed: 1, failed: 0 } },
    { id: 'b', projectId: 'p1', project: 'P1', agent: 'claude', model: 'claude-sonnet-4-6', kind: 'backend', at: now - 1 * DAY, exitCode: 0, reason: 'exit', checks: { passed: 0, failed: 1 } },
  ];
  const weekly = summarize({ runs: longRuns, projects: [{ id: 'p1', name: 'P1' }], query: { projectId: null, range: 'all' }, now });
  assert.equal(weekly.trend.unit, 'week');
  assert.equal(weekly.trend.points.length, 2);
  assert.deepEqual(weekly.trend.points.map(p => p.passRate), [1, 0]);
});
