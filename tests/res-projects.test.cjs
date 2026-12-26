require('./fixtures/team-isolation.cjs');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const childProcess = require('node:child_process');
const { execFileSync } = childProcess;
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { loadWithStubs } = require('./helpers/load-with-stubs.cjs');
const { initMemoryTestGit } = require('./helpers/memory-test-repo.cjs');
const dbMod = require('../electron/features/memory/db.cjs');
const writeMod = require('../electron/features/memory/write.cjs');
const queryMod = require('../electron/features/memory/query.cjs');
const backupMod = require('../electron/features/memory/backup.cjs');
const importMod = require('../electron/features/memory/import-legacy.cjs');
const legacyFilesMod = require('../electron/features/memory/legacy-files.cjs');
const legacyCleanupMod = require('../electron/features/memory/legacy-cleanup.cjs');
const { createMainMemory, createMemoryOperations } = require('../electron/features/memory/ipc.cjs');
const { syncNewCommits } = require('../electron/features/memory/git-ci-sync.cjs');
const { registerGitIpc } = require('../electron/features/git/ipc.cjs');
const { createGitRuntime } = require('../electron/features/git/runtime.cjs');
const sessionFiles = require('../electron/session-files.cjs');
const { RoutingStore } = require('../electron/features/routing/store.cjs');
const { createTeamLocator } = require('../electron/features/team/team-locate.cjs');
const { CodexAccountUsage, accountResult } = require('../electron/features/agents/codex-account-usage.cjs');
const { readClaudeAccountCache } = require('../electron/features/agents/agent-usage.cjs');
const { readClaudeAccount } = require('../electron/features/agents/claude-account-usage.cjs');
const { withFocusedAccountReaders } = require('../electron/features/agents/usage-host.cjs');

const GIT_ENV = (() => {
  const env = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 't@example.invalid',
    GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 't@example.invalid', LC_ALL: 'C' };
  for (const k of Object.keys(env)) if (/^GIT_(DIR|WORK_TREE|INDEX_FILE|COMMON_DIR|NAMESPACE|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES)$/i.test(k)) delete env[k];
  return env;
})();

function makeRepo(t, prefix) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  initMemoryTestGit(dir);
  fs.writeFileSync(path.join(dir, 'a.txt'), 'one\n');
  execFileSync('git', ['add', 'a.txt'], { cwd: dir, env: GIT_ENV, windowsHide: true });
  execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: dir, env: GIT_ENV, windowsHide: true });
  return dir;
}

function addCommit(dir, name, text, msg) {
  fs.writeFileSync(path.join(dir, name), text);
  execFileSync('git', ['add', name], { cwd: dir, env: GIT_ENV, windowsHide: true });
  execFileSync('git', ['commit', '-q', '-m', msg], { cwd: dir, env: GIT_ENV, windowsHide: true });
  return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir, env: GIT_ENV, encoding: 'utf8', windowsHide: true }).trim();
}

function removeTreeWritable(root) {
  const walk = dir => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else try { fs.chmodSync(full, 0o600); } catch {}
    }
  };
  try { walk(root); } catch {}
  fs.rmSync(root, { recursive: true, force: true });
}

function memoryDeps(storage = dbMod) {
  return { storage, ...writeMod, ...queryMod, ...backupMod, ...importMod, ...legacyFilesMod, ...legacyCleanupMod };
}

test('res-projects: idle memory projects hold zero open DBs, watches, timers or git spawns across 1, 4 and 8 projects', async t => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'agx-res-mem-idle-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repos = [];
  for (let i = 0; i < 8; i++) {
    const cwd = path.join(root, `p${i}`);
    fs.mkdirSync(cwd);
    initMemoryTestGit(cwd);
    const head = addCommit(cwd, 'f.txt', `v${i}\n`, `init-${i}`);
    const loc = dbMod.resolveDbPath(cwd, { create: true });
    const db = dbMod.openMemoryDb(loc.dbPath, { spoolDir: loc.dir });
    await syncNewCommits(db, cwd);
    db.close();
    repos.push({ cwd, head, scope: { projectId: `p${i}`, cwd, folder: cwd, remote: false } });
  }
  const counts = [];
  const savedPath = process.env.PATH;
  t.after(() => { process.env.PATH = savedPath; });
  for (const n of [1, 4, 8]) {
    let watchCount = 0, idleTimers = 0;
    const opened = [];
    const realWatch = fs.watch;
    const watchMock = t.mock.method(fs, 'watch', (...args) => { watchCount++; return realWatch(...args); });
    const storage = { ...dbMod, openMemoryDb: (...args) => { const db = dbMod.openMemoryDb(...args); opened.push(db); return db; } };
    const clock = { now: () => 1_000_000, setTimeout: () => { idleTimers++; return { unref() {} }; }, clearTimeout() {} };
    const operate = createMemoryOperations(path.join(root, `ud-${n}`), memoryDeps(storage), () => {}, { clock });
    try {
      for (let i = 0; i < n; i++) assert.equal((await operate('used-seats', {}, repos[i].scope)).available, true);
      // Clearing PATH guarantees git sync cannot spawn git and still verifies exact HEAD.
      process.env.PATH = '';
      for (let i = 0; i < n; i++) assert.deepEqual(await operate('git', null, repos[i].scope), { added: 0, head: repos[i].head });
      process.env.PATH = savedPath;
      const openWritable = opened.filter(db => db.available && !db.readOnly && db.isOpen).length;
      const openReadOnly = opened.filter(db => db.available && db.readOnly && db.isOpen).length;
      counts.push({ n, gitSpawns: 0, openWritable, openReadOnly, watchCount, idleTimers });
    } finally {
      process.env.PATH = savedPath;
      watchMock.mock.restore();
      await operate('flush', 1000);
      for (const db of opened) try { db.close(); } catch {}
    }
  }
  t.diagnostic('memory-idle ' + JSON.stringify(counts));
  for (const row of counts) {
    assert.deepEqual(row, { n: row.n, gitSpawns: 0, openWritable: 0, openReadOnly: 0, watchCount: 0, idleTimers: 0 });
  }
  const head = addCommit(repos[0].cwd, 'f.txt', 'fresh\n', 'second');
  const op = createMemoryOperations(path.join(root, 'ud-fresh'), memoryDeps(), () => {});
  try { assert.deepEqual(await op('git', null, repos[0].scope), { added: 1, head }); }
  finally { await op('release', null, repos[0].scope); await op('flush', 1000); }
});

test('res-projects: memory backup shares one watcher per folder and coalesces burst WAL checks for 1, 4 and 8 agents', async t => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'agx-res-bak-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const listeners = [], dbs = new Map(), timers = [];
  const wMock = t.mock.method(fs, 'watch', (target, opts, cb) => {
    const fn = typeof opts === 'function' ? opts : cb;
    const handle = { target, closed: false, on() {}, close() { handle.closed = true; } };
    listeners.push({ handle, fn });
    return handle;
  });
  const stMock = t.mock.method(globalThis, 'setTimeout', (fn, ms) => {
    const entry = { fn, ms, cleared: false, unref() {} };
    timers.push(entry);
    return entry;
  });
  const ctMock = t.mock.method(globalThis, 'clearTimeout', handle => { if (handle) handle.cleared = true; });
  const backupCounts = [];
  for (const n of [1, 4, 8]) {
    listeners.length = 0; timers.length = 0;
    const dir = path.join(root, `ssh-${n}`);
    fs.mkdirSync(dir, { recursive: true });
    let seqReads = 0;
    const scheduler = backupMod.createBackupScheduler({
      getDb: id => dbs.get(id), backupDirOf: () => path.join(dir, 'backups'), onError: () => {}, debounceMs: 60_000,
    });
    for (let i = 0; i < n; i++) {
      const id = path.join(dir, `db-${i}.db`);
      dbs.set(id, { available: true, dbPath: id, backupDir: path.join(dir, 'backups'),
        prepare: () => ({ get: () => { seqReads++; return { seq: 0 }; } }) });
      await scheduler.watch(id);
    }
    const watchHandles = listeners.length;
    seqReads = 0;
    for (let burst = 0; burst < n * 3; burst++) {
      for (const { handle, fn } of listeners) if (!handle.closed) fn('change', 'db-0.db-wal');
    }
    const immediateReads = seqReads;
    for (const item of [...timers]) if (!item.cleared && item.ms <= 500) { item.cleared = true; item.fn(); }
    const coalescedReads = seqReads;
    scheduler.dispose();
    backupCounts.push({ n, watchHandles, immediateReads, coalescedReads });
  }
  wMock.mock.restore(); stMock.mock.restore(); ctMock.mock.restore();
  t.diagnostic('memory-backup ' + JSON.stringify(backupCounts));
  for (const row of backupCounts) {
    // One folder watch for all; each of its events compares one number at once, so a backup is never held back.
    assert.deepEqual(row, { n: row.n, watchHandles: 1, immediateReads: 3 * row.n, coalescedReads: 3 * row.n });
  }
  // Concurrent createMainMemory.sync for 1, 4, 8 agents in one project posts 1 worker request.
  const syncCounts = [];
  for (const n of [1, 4, 8]) {
    const posted = [], pending = [];
    const worker = {
      on(event, fn) { if (event === 'message') worker.emit = fn; },
      ref() {}, unref() {}, terminate: () => Promise.resolve(),
      postMessage(msg) {
        if (msg.op === 'flush') { queueMicrotask(() => worker.emit({ id: msg.id, result: { flushed: true } })); return; }
        posted.push(msg); pending.push(msg);
      },
    };
    const memory = createMainMemory({ userData: root, startWorker: () => worker });
    const project = { id: 'p1', kind: 'local', path: root };
    for (let i = 0; i < n; i++) memory.sync(project, root);
    syncCounts.push({ n, messages: posted.length });
    for (const msg of pending) worker.emit({ id: msg.id, result: { added: 0, head: null } });
    await memory.flush(100);
  }
  t.diagnostic('memory-sync ' + JSON.stringify(syncCounts));
  for (const row of syncCounts) assert.equal(row.messages, 1);
});

test('res-projects: git IPC deduplicates status, branch sync, history and commit files across 1, 4 and 8 agents', async t => {
  const repo = makeRepo(t, 'agx-res-git-');
  const head1 = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, env: GIT_ENV, encoding: 'utf8', windowsHide: true }).trim();
  const counts = [];
  for (const n of [1, 4, 8]) {
    const handlers = new Map(), reads = { status: 0, history: 0, files: 0 };
    let branchCalls = 0, currentHead = head1, statusCalls = 0;
    const gate = Promise.withResolvers();
    const projects = new Map(Array.from({ length: n }, (_, i) => [`t${i}`, { id: 'p1', kind: 'local', path: repo }]));
    registerGitIpc({
      handle: (ch, fn) => handlers.set(ch, fn),
      findProject: id => projects.get(id),
      setBranch: () => { branchCalls++; },
      affectsEditor: () => false,
      allowEditorClose: async () => true,
      projectGit: {
        async read(_project, action) {
          reads[action]++;
          if (action === 'status') {
            if (++statusCalls === 1) await gate.promise;
            return { repository: true, branch: 'main', head: currentHead, detached: false, files: [] };
          }
          if (action === 'history') return { commits: [{ hash: currentHead }], nextOffset: null };
          if (action === 'files') return { files: [{ path: 'a.txt', status: 'A' }], total: 1, truncated: false };
          return {};
        },
      },
    });
    const statusAll = Promise.all(Array.from({ length: n }, (_, i) => handlers.get('project:git-status')(`t${i}`)));
    gate.resolve();
    await statusAll;
    for (let i = 1; i < n; i++) await handlers.get('project:git-status')('t0');
    for (let i = 0; i < n; i++) await handlers.get('project:git-history')(`t${i}`, 0);
    for (let i = 0; i < n; i++) await handlers.get('project:git-files')(`t${i}`, head1);
    counts.push({ n, concurrentStatusReads: statusCalls - (n - 1), branchCalls, historyReads: reads.history, fileReads: reads.files });
    if (n === 8) {
      currentHead = addCommit(repo, 'b.txt', 'two\n', 'second');
      await handlers.get('project:git-status')('t0');
      const hist = await handlers.get('project:git-history')('t0', 0);
      assert.equal(hist.commits[0].hash, currentHead, 'history sees new commit immediately');
      assert.equal(reads.history, 2, 'history re-read once after new commit');
      assert.equal(branchCalls, 2 * n, 'every status read sets the label, which a terminal start may have changed');
    }
  }
  t.diagnostic('git-ipc ' + JSON.stringify(counts));
  for (const row of counts) {
    assert.deepEqual(row, { n: row.n, concurrentStatusReads: 1, branchCalls: 2 * row.n - 1, historyReads: 1, fileReads: 1 });
  }
  // captureBranch resolves branch with PATH cleared (0 git spawns).
  const savedPath = process.env.PATH;
  t.after(() => { process.env.PATH = savedPath; });
  process.env.PATH = '';
  const done = Promise.withResolvers();
  const runtime = createGitRuntime({ getProjects: () => [{ id: 'p', path: repo }], execFile: childProcess.execFile, broadcast: done.resolve });
  runtime.captureBranch({ id: 'p', path: repo });
  await done.promise;
  assert.ok(runtime.getBranch('p').length > 0, 'resolved branch without git');
});

test('res-projects: session-files shares 1 watcher, coalesces concurrent fresh walks and sessionMeta for 1, 4 and 8 agents', async t => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'agx-res-sessions-'));
  t.after(async () => { sessionFiles.disposeAll(); await fsp.rm(root, { recursive: true, force: true }); });
  const day = path.join(root, '2026', '10', '02');
  await fsp.mkdir(day, { recursive: true });
  const file = path.join(day, 'rollout-001.jsonl');
  await fsp.writeFile(file, JSON.stringify({ type: 'session_meta', payload: { id: 's1', cwd: root, source: 'cli' } }) + '\n');

  const counts = [];
  for (const n of [1, 4, 8]) {
    sessionFiles.disposeAll();
    let watches = 0, inWatch = false, rootWalks = 0;
    const realWatch = fs.watch, realReaddir = fsp.readdir;
    // Linux has no recursive watch of its own: Node makes one of further fs.watch calls inside this one, one per folder. Only the app's calls count.
    const wMock = t.mock.method(fs, 'watch', (...args) => {
      if (inWatch) return realWatch(...args);
      watches++; inWatch = true;
      try { return realWatch(...args); } finally { inWatch = false; }
    });
    const rMock = t.mock.method(fsp, 'readdir', (...args) => {
      if (path.resolve(String(args[0])) === path.resolve(root)) rootWalks++;
      return realReaddir(...args);
    });
    const dirs = Array.from({ length: n }, (_, i) => i % 2 ? root + path.sep : root);
    await Promise.all(dirs.map(dir => sessionFiles.rolloutFiles(dir, true)));
    const freshWalks = rootWalks;
    const baseNow = Date.now();
    let fakeNow = baseNow;
    const nowMock = t.mock.method(Date, 'now', () => fakeNow);
    rootWalks = 0;
    for (let sec = 3; sec <= 9; sec += 3) {
      fakeNow = baseNow + sec * 1000;
      await sessionFiles.rolloutFiles(root, false);
    }
    const watchedWalksIn9s = rootWalks;
    nowMock.mock.restore(); wMock.mock.restore(); rMock.mock.restore();
    // Concurrent sessionMeta reads coalesce to 1 open/stream.
    const metaFile = path.join(day, `rollout-meta-${n}.jsonl`);
    await fsp.writeFile(metaFile, JSON.stringify({ type: 'session_meta', payload: { id: `m${n}`, cwd: root, source: 'cli' } }) + '\n');
    let metaOpens = 0;
    const realOpen = fsp.open, realStream = fs.createReadStream;
    const oMock = t.mock.method(fsp, 'open', (...args) => { if (args[0] === metaFile) metaOpens++; return realOpen(...args); });
    const sMock = t.mock.method(fs, 'createReadStream', (...args) => { if (args[0] === metaFile) metaOpens++; return realStream(...args); });
    const metas = await Promise.all(Array.from({ length: n }, () => sessionFiles.sessionMeta(metaFile)));
    oMock.mock.restore(); sMock.mock.restore();
    assert.ok(metas.every(m => m?.id === `m${n}`));
    counts.push({ n, watches, freshWalks, watchedWalksIn9s, metaOpens });
  }
  t.diagnostic('session-files ' + JSON.stringify(counts));
  for (const row of counts) assert.deepEqual(row, { n: row.n, watches: 1, freshWalks: 1, watchedWalksIn9s: 0, metaOpens: 1 });
});

test('res-projects: routing store has one idle 30 s stat poll across 1, 4 and 8 projects and ignores unrelated root writes', async t => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'agx-res-routing-idle-')));
  t.after(() => removeTreeWritable(root));
  const guideFile = path.join(__dirname, '../resources/routing/model-routing.md');
  const idleCounts = [];
  for (const n of [1, 4, 8]) {
    const projects = Array.from({ length: n }, (_, i) => {
      const p = path.join(root, `idle-${n}-${i}`);
      fs.mkdirSync(p, { recursive: true });
      return { id: `p${i}`, kind: 'local', path: p };
    });
    const timers = [], watchCbs = [];
    const wMock = t.mock.method(fs, 'watch', (_target, opts, cb) => {
      watchCbs.push(typeof opts === 'function' ? opts : cb);
      return { on() {}, close() {} };
    });
    const stMock = t.mock.method(globalThis, 'setTimeout', (fn, ms) => {
      const entry = { fn, ms, cleared: false, unref() {} };
      timers.push(entry);
      return entry;
    });
    const ctMock = t.mock.method(globalThis, 'clearTimeout', handle => { if (handle) handle.cleared = true; });
    const store = new RoutingStore({ dataDir: path.join(root, `prof-${n}`), guideFile,
      getProjects: () => projects, getAgents: () => ({ claude: { installed: true } }) });
    store.syncWatchers();
    await Promise.all([...store.routingWatchers.values()].map(w => w.poll()));
    const active = timers.filter(item => !item.cleared && item.ms >= 2000), activePollTimers = active.map(item => item.ms);
    const reads = ['readFileSync', 'openSync'].map(name => t.mock.method(fs, name));
    active[0].fn();
    await Promise.all([...store.routingWatchers.values()].map(w => w.poll()));
    const tickReads = reads.reduce((sum, read) => sum + read.mock.callCount(), 0);
    reads.forEach(read => read.mock.restore());
    const before = timers.length;
    for (const fn of watchCbs) fn('change', 'unrelated-file.txt');
    const unrelatedTimers = timers.length - before;
    store.close();
    wMock.mock.restore(); stMock.mock.restore(); ctMock.mock.restore();
    idleCounts.push({ n, activePollTimers, tickReads, unrelatedTimers });
  }
  t.diagnostic('routing-idle ' + JSON.stringify(idleCounts));
  for (const row of idleCounts) assert.deepEqual(row, { n: row.n, activePollTimers: [30_000], tickReads: 0, unrelatedTimers: 0 });
});

test('res-projects: routing store shares rendered guides, skips utimesSync and caches seatsInfo for 1, 4 and 8 agents', async t => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'agx-res-routing-busy-')));
  t.after(() => removeTreeWritable(root));
  const guideFile = path.join(__dirname, '../resources/routing/model-routing.md');
  const projPath = path.join(root, 'busy');
  fs.mkdirSync(projPath, { recursive: true });
  const project = { id: 'busy', kind: 'local', path: projPath };
  const busyCounts = [];
  for (const n of [1, 4, 8]) {
    let clock = Date.now();
    const store = new RoutingStore({ dataDir: path.join(root, `busy-prof-${n}`), guideFile,
      getProjects: () => [project], getAgents: () => ({ claude: { installed: true }, codex: { installed: true } }), now: () => clock });
    const base = store.seatsInfo(project.id);
    store.setRouting('project', project.id, {
      conductor: true,
      roles: { orchestrator: { enabled: true }, backend: { enabled: true }, qa: { enabled: true } },
    }, base.routing.digest);
    // Advance past the 2s racy-clean window so stat-validated caches engage.
    clock += 10_000;
    const nowMock = t.mock.method(Date, 'now', () => clock);
    let utimesCalls = 0, writeRenderedCalls = 0, recomputes = 0;
    const origWrite = store.writeRendered.bind(store);
    const origCtx = store.routingContext.bind(store);
    store.writeRendered = (...args) => { writeRenderedCalls++; return origWrite(...args); };
    store.routingContext = (...args) => { recomputes++; return origCtx(...args); };
    const uMock = t.mock.method(fs, 'utimesSync', () => { utimesCalls++; });
    for (let i = 0; i < n; i++) store.seatsInfo(project.id);
    const seatsRecomputes = recomputes;
    for (let i = 0; i < n; i++) store.launch(project, false, `sess-${i}`, { agent: 'claude' });
    const launchWrites = writeRenderedCalls, launchUtimes = utimesCalls;
    // Freshness: editing routing invalidates seatsInfo immediately.
    const edited = store.setRouting('project', project.id, {
      conductor: false,
      roles: { orchestrator: { enabled: true }, backend: { enabled: true }, qa: { enabled: true } },
    }, store.seatsInfo(project.id).routing.digest);
    assert.equal(edited.ok, true);
    assert.equal(store.seatsInfo(project.id).conductor, false);
    uMock.mock.restore(); nowMock.mock.restore();
    for (let i = 0; i < n; i++) store.endSession(project.id, `sess-${i}`);
    store.close();
    busyCounts.push({ n, seatsRecomputes, writeRenderedCalls: launchWrites, utimesCalls: launchUtimes });
  }
  t.diagnostic('routing-busy ' + JSON.stringify(busyCounts));
  assert.ok(busyCounts[0].writeRenderedCalls > 0, 'conductor launch actually renders guide cards');
  for (const row of busyCounts) {
    assert.equal(row.seatsRecomputes, 1, `n=${row.n} seatsInfo recomputes once`);
    assert.equal(row.writeRenderedCalls, busyCounts[0].writeRenderedCalls, `n=${row.n} shares 1 render snapshot`);
    assert.equal(row.utimesCalls, 0, `n=${row.n} skips redundant utimesSync`);
  }
});

test('res-projects: team lookup avoids repeated git spawns and coalesces locateTeam validations for 1, 4 and 8 agents', async t => {
  const teamModPath = require.resolve('../electron/features/team/team.cjs');
  const savedEntry = require.cache[teamModPath];
  t.after(() => { require.cache[teamModPath] = savedEntry; });
  const counts = [];
  for (const n of [1, 4, 8]) {
    const repo = makeRepo(t, `agx-res-team-${n}-`);
    fs.mkdirSync(path.join(repo, '.git', 'agentrix', 'board'), { recursive: true });
    let commonSpawns = 0;
    const realSync = childProcess.execFileSync;
    const sMock = t.mock.method(childProcess, 'execFileSync', (file, args, opts) => {
      if (file === 'git' && args.includes('--git-common-dir')) commonSpawns++;
      return realSync(file, args, opts);
    });
    delete require.cache[teamModPath];
    const { projectTeam } = require(teamModPath);
    for (let i = 0; i < n; i++) assert.ok(projectTeam(repo));
    sMock.mock.restore();
    counts.push({ n, commonSpawns });
  }
  t.diagnostic('team-sync ' + JSON.stringify(counts));
  for (const row of counts) assert.deepEqual(row, { n: row.n, commonSpawns: 0 });

  // locateTeam coalesces concurrent cache-meta validations for 1, 4, 8 agents.
  const repo = makeRepo(t, 'agx-res-locate-');
  fs.mkdirSync(path.join(repo, '.git', 'agentrix', 'board'), { recursive: true });
  const locate = createTeamLocator();
  await locate(repo, { details: true });
  const locateCounts = [];
  for (const n of [1, 4, 8]) {
    let lstats = 0;
    const realLstat = fsp.lstat;
    const lMock = t.mock.method(fsp, 'lstat', (...args) => { lstats++; return realLstat(...args); });
    await Promise.all(Array.from({ length: n }, () => locate(repo, { details: true })));
    lMock.mock.restore();
    locateCounts.push({ n, lstats });
  }
  t.diagnostic('team-locate ' + JSON.stringify(locateCounts));
  for (const row of locateCounts) assert.equal(row.lstats, locateCounts[0].lstats);
});

test('res-projects: usage readers share live Codex runtimes and coalesce concurrent project reads for 1, 4 and 8 callers', async t => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'agx-res-usage-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 100_000 });
  let fallbackReads = 0, runtimeReads = 0;
  const firstRead = Promise.withResolvers(), secondRead = Promise.withResolvers(), freshRead = Promise.withResolvers();
  const codex = new CodexAccountUsage({
    scope: async () => null,
    read: async () => { fallbackReads++; return accountResult({ rateLimits: { primary: { usedPercent: 10, windowDurationMins: 300 } } }, Date.now()); },
  });
  const scopeOpts = { cwd: root, codexHome: root, env: {}, provider: 'openai', accountLaunch: 'model-only-v1' };
  const bindings = Array.from({ length: 8 }, () => codex.attachRuntime(scopeOpts, {
    readLimits: async () => {
      runtimeReads++;
      return { observedAtMs: Date.now(), limitsById: { codex: { primary: { usedPercent: 15, windowDurationMins: 300, resetsAtMs: null } } } };
    },
  }));
  const watch = codex.watch(scopeOpts, () => {
    if (runtimeReads === 1) firstRead.resolve();
    if (runtimeReads === 2) secondRead.resolve();
    if (fallbackReads === 1) freshRead.resolve();
  });
  await firstRead.promise;
  bindings.shift().dispose();
  t.mock.timers.tick(30_000);
  await secondRead.promise;
  assert.equal(fallbackReads, 0, 'closing an older one of 8 runtimes starts no app-server');
  // An older conversation may hold another account, so once the newest is closed the present sign-in is read.
  bindings.pop().dispose();
  t.mock.timers.tick(30_000);
  await freshRead.promise;
  watch.dispose();
  for (const b of bindings) b.dispose();
  codex.dispose();
  t.mock.timers.reset();
  assert.equal(fallbackReads, 1);
  assert.equal(runtimeReads, 2);

  const focusedCounts = [];
  for (const n of [1, 4, 8]) {
    let baseReads = 0, focusedReads = 0;
    const gate = Promise.withResolvers();
    const base = {
      snapshot: () => ({ codex: null }), close: () => {},
      async read() { baseReads++; await gate.promise; return { codex: { source: 'Codex' } }; },
    };
    const accounts = withFocusedAccountReaders(base, {
      cwd: () => root, now: () => 100_000,
      registered: () => [{ manifest: { id: 'agy' }, usage: {
        quotaHome: () => root, focusedInterval: 300_000, focusedLimits: a => a,
        accountReader: async () => { focusedReads++; return { at: 100_000, limits: [] }; },
      } }],
    });
    const calls = Promise.all(Array.from({ length: n }, () => accounts.read({ id: 'p1', quotaAgents: ['agy'] }, { env: {} })));
    gate.resolve();
    await calls;
    await accounts.close();
    focusedCounts.push({ n, baseReads, focusedReads });
  }
  t.diagnostic('usage-focused ' + JSON.stringify(focusedCounts));
  for (const row of focusedCounts) assert.deepEqual(row, { n: row.n, baseReads: 1, focusedReads: 1 });
});

test('res-projects: Claude cache and win32 credman gate read settled .claude.json once and invalidate on edit', async t => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'agx-res-claude-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const claudeDir = path.join(root, 'claude-cfg');
  fs.mkdirSync(claudeDir);
  const stateFile = path.join(claudeDir, '.claude.json');
  const credFile = path.join(claudeDir, '.credentials.json');
  fs.writeFileSync(stateFile, JSON.stringify({
    oauthAccount: { billingType: 'stripe_subscription', accountUuid: 'u1' },
    cachedUsageUtilization: { fetchedAtMs: 500, utilization: { five_hour: { utilization: 22 } } },
  }));
  fs.writeFileSync(credFile, JSON.stringify({ claudeAiOauth: { accessToken: 'tok', expiresAt: 9e12, scopes: ['user:inference', 'user:profile'] } }));
  const settledNow = Date.now() + 60_000;
  const nowMock = t.mock.method(Date, 'now', () => settledNow);
  let stateOpens = 0, credmanReads = 0;
  const realOpen = fsp.open, realReadFile = fsp.readFile;
  const oMock = t.mock.method(fsp, 'open', (...args) => { if (path.resolve(String(args[0])) === path.resolve(stateFile)) stateOpens++; return realOpen(...args); });
  const rMock = t.mock.method(fsp, 'readFile', (...args) => { if (path.resolve(String(args[0])) === path.resolve(stateFile)) credmanReads++; return realReadFile(...args); });
  const results = [];
  for (let i = 0; i < 8; i++) results.push(await readClaudeAccountCache({ CLAUDE_CONFIG_DIR: claudeDir }));
  for (let i = 0; i < 8; i++) {
    const r = await readClaudeAccount({ env: { CLAUDE_CONFIG_DIR: claudeDir }, home: root, platform: 'win32',
      fetch: async () => ({ status: 200, json: async () => ({ five_hour: { utilization: 11 } }) }) });
    assert.equal(r.state, 'ready');
  }
  oMock.mock.restore(); rMock.mock.restore(); nowMock.mock.restore();
  t.diagnostic(`claude-cache-8 opens=${stateOpens} credmanReads=${credmanReads}`);
  assert.equal(stateOpens, 1, '8 reads of settled .claude.json open disk once');
  assert.equal(credmanReads, 1, '8 win32 credman checks on settled .claude.json read disk once');
  assert.ok(results.every(r => r.limits[0].percent === 22));
  fs.writeFileSync(stateFile, JSON.stringify({
    oauthAccount: { billingType: 'stripe_subscription', accountUuid: 'u1' },
    cachedUsageUtilization: { fetchedAtMs: 600, utilization: { five_hour: { utilization: 44 } } },
  }));
  assert.equal((await readClaudeAccountCache({ CLAUDE_CONFIG_DIR: claudeDir })).limits[0].percent, 44, 'updated .claude.json is read immediately');
});

test('res-projects: focused account reads share only when env, quota home, folder and agents match', async () => {
  const cases = [
    ['env', s => { s.env = { HOME: '/b' }; }],
    ['quotaHome', s => { s.home = 'home-b'; }],
    ['folder', s => { s.proj = { ...s.proj, path: '/proj-b' }; }],
    ['cwd', s => { s.cwd = '/cwd-b'; }],
    ['agents', s => { s.proj = { ...s.proj, quotaAgents: [] }; }],
    ['cli', s => { s.cli = { codex: { status: 'missing' } }; }],
  ];
  for (const [label, mutate] of cases) {
    let baseReads = 0, gate = Promise.withResolvers();
    const state = { proj: { id: 'p1', path: '/proj-a', quotaAgents: ['agy'] }, env: { HOME: '/a' }, cli: { codex: { status: 'ok' } }, home: 'home-a', cwd: '/cwd-a' };
    const base = {
      snapshot: () => ({ codex: null }), close: () => {},
      async read(project, options) {
        const n = ++baseReads;
        if (n === 1) await gate.promise;
        return { codex: { source: 'Codex', envHome: options.env.HOME, path: project.path, n } };
      },
    };
    const accounts = withFocusedAccountReaders(base, {
      cwd: () => state.cwd, now: () => 100_000,
      registered: () => [{ manifest: { id: 'agy' }, usage: {
        quotaHome: (_s, env) => `${state.home}:${env.HOME || ''}`, focusedInterval: 300_000, focusedLimits: a => a,
        accountReader: async () => ({ at: 100_000, limits: [] }),
      } }],
    });
    const p1 = accounts.read(state.proj, { env: state.env, cli: state.cli });
    const pSame = accounts.read({ ...state.proj }, { env: { ...state.env }, cli: { ...state.cli } });
    mutate(state);
    const pDiff = accounts.read(state.proj, { env: state.env, cli: state.cli });
    gate.resolve();
    const [r1, rSame, rDiff] = await Promise.all([p1, pSame, pDiff]);
    await accounts.close();
    assert.equal(rSame.codex.n, r1.codex.n, `${label}: identical request shares`);
    assert.equal(rDiff.codex.n, 2, `${label}: differing request does not share`);
    assert.equal(baseReads, 2, `${label}: runs a second read`);
  }
});

test('res-projects: Codex refresh falls back across hung, failed, signed-out and empty sessions to this.read and propagates abort', { timeout: 5000 }, async t => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'agx-res-codex-fb-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 100_000 });
  let fallbackReads = 0, hangSignal = null, hangStarted = Promise.withResolvers();
  const codex = new CodexAccountUsage({
    scope: async () => null,
    read: async () => { fallbackReads++; return accountResult({ rateLimits: { primary: { usedPercent: 77, windowDurationMins: 300 } } }, Date.now()); },
  });
  t.after(() => { codex.dispose(); t.mock.timers.reset(); });
  const opts = { cwd: root, codexHome: root, env: {}, provider: 'openai', accountLaunch: 'model-only-v1' };
  const good = codex.attachRuntime(opts, {
    readAccount: async () => ({ kind: 'subscription', observedAt: Date.now(), scopeId: 's-ok' }),
    readLimits: async () => ({ observedAtMs: Date.now(), limitsById: { codex: { primary: { usedPercent: 33, windowDurationMins: 300, resetsAtMs: null } } } }),
  });
  const empty = codex.attachRuntime(opts, { readLimits: async () => ({ observedAtMs: Date.now(), limitsById: {}, resetCredits: null }) });
  const signedOut = codex.attachRuntime(opts, {
    readAccount: async () => ({ kind: 'none', observedAt: Date.now(), scopeId: 's-out' }),
    readLimits: async () => assert.fail('signed-out session must not be asked for limits'),
  });
  const failing = codex.attachRuntime(opts, { readLimits: async () => { throw new Error('boom'); } });
  const hanging = codex.attachRuntime(opts, { readLimits: ({ signal } = {}) => { hangSignal = signal; hangStarted.resolve(); return new Promise(() => {}); } });
  const values = [];
  const watch = codex.watch(opts, v => values.push(v));
  const entry = codex.entries.get(watch.key);
  await hangStarted.promise;
  t.mock.timers.tick(8000);
  await entry.readPromise;
  assert.equal(hangSignal?.aborted, true, 'hung session receives and trips abort signal');
  assert.equal(values.at(-1).limits?.[0]?.percent, 33, 'falls back to healthy older session');
  assert.equal(fallbackReads, 0);
  assert.equal(entry.failures, 0, 'bad sessions do not count as account failures');
  good.dispose();
  hangStarted = Promise.withResolvers();
  t.mock.timers.tick(30_000);
  await hangStarted.promise;
  t.mock.timers.tick(8000);
  await entry.readPromise;
  assert.equal(fallbackReads, 1, 'falls back to this.read when all sessions fail');
  assert.equal(values.at(-1).limits?.[0]?.percent, 77);
  assert.equal(entry.failures, 0);
  // Disposing the watch aborts the active runtime read and skips fallback.
  hangStarted = Promise.withResolvers();
  t.mock.timers.tick(30_000);
  await hangStarted.promise;
  const activeSignal = hangSignal;
  watch.dispose();
  assert.equal(activeSignal?.aborted, true, 'watch dispose propagates abort signal to runtime');
  await entry.readPromise;
  assert.equal(fallbackReads, 1);
  for (const b of [empty, signedOut, failing, hanging]) b.dispose();
});

test('res-projects: closing newest Codex session still notices sign-out on remaining sessions', async t => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'agx-res-codex-out-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 200_000 });
  let loggedOut = false;
  const codex = new CodexAccountUsage({
    scope: async () => null,
    read: async () => ({
      resets: null, resetQuery: { state: 'unavailable', reason: 'unsupported' },
      connection: { kind: loggedOut ? 'none' : 'subscription', active: false, source: 'codex-account-usage account/read', observedAt: Date.now(), scopeId: loggedOut ? 'out' : 'in' },
    }),
  });
  t.after(() => { codex.dispose(); t.mock.timers.reset(); });
  const opts = { cwd: root, codexHome: root, env: {}, provider: 'openai', accountLaunch: 'model-only-v1' };
  const older = codex.attachRuntime(opts, {
    readAccount: async () => ({ kind: loggedOut ? 'none' : 'subscription', observedAt: Date.now(), scopeId: loggedOut ? 'out' : 'in' }),
    readLimits: async () => ({ observedAtMs: Date.now(), limitsById: { codex: { primary: { usedPercent: 20, windowDurationMins: 300, resetsAtMs: null } } } }),
  });
  const newer = codex.attachRuntime(opts, {
    readAccount: async () => ({ kind: 'subscription', observedAt: Date.now(), scopeId: 'in' }),
    readLimits: async () => ({ observedAtMs: Date.now(), limitsById: { codex: { primary: { usedPercent: 20, windowDurationMins: 300, resetsAtMs: null } } } }),
  });
  const values = [];
  const watch = codex.watch(opts, v => values.push(v));
  const entry = codex.entries.get(watch.key);
  await entry.readPromise;
  assert.equal(values.at(-1).limits?.[0]?.percent, 20);
  newer.dispose();
  loggedOut = true;
  t.mock.timers.tick(30_000);
  await entry.readPromise;
  assert.equal(values.at(-1).connection?.kind, 'none', 'sign-out is noticed after newest session closes');
  assert.equal(values.at(-1).limits, undefined, 'stale limits are cleared on sign-out');
  watch.dispose();
  older.dispose();
});

test('res-projects: claudeStateCache keeps no key text and drops entries when configureAccountKey runs', async t => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'agx-res-claude-key-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const claudeDir = path.join(root, 'claude'), dirA = path.join(root, 'ud-a'), dirB = path.join(root, 'ud-b');
  fs.mkdirSync(claudeDir);
  const stateFile = path.join(claudeDir, '.claude.json');
  fs.writeFileSync(stateFile, JSON.stringify({
    oauthAccount: { billingType: 'stripe_subscription', accountUuid: 'u-key-test' },
    cachedUsageUtilization: { fetchedAtMs: 500, utilization: { five_hour: { utilization: 19 } } },
  }));
  const settledNow = Date.now() + 60_000;
  const nowMock = t.mock.method(Date, 'now', () => settledNow);
  let opens = 0;
  const realOpen = fsp.open;
  const oMock = t.mock.method(fsp, 'open', (...args) => {
    if (path.resolve(String(args[0])) === path.resolve(stateFile)) opens++;
    return realOpen(...args);
  });
  t.after(() => { oMock.mock.restore(); nowMock.mock.restore(); });
  const accountKey = loadWithStubs(require.resolve('../electron/features/agents/account-key.cjs'), (n, l) => l(n));
  const usage = loadWithStubs(require.resolve('../electron/features/agents/agent-usage.cjs'),
    (n, l) => n === './account-key.cjs' ? accountKey : l(n));
  const env = { CLAUDE_CONFIG_DIR: claudeDir };
  usage.configureAccountKey(dirA);
  const first = await usage.readClaudeAccountCache(env);
  assert.equal(opens, 1);
  assert.equal((await usage.readClaudeAccountCache(env)).connection.scopeId, first.connection.scopeId);
  assert.equal(opens, 1, 'second read with same key hits cache');
  // Re-configuring with the same directory still drops cached entries rather than matching key hex text.
  usage.configureAccountKey(dirA);
  assert.equal((await usage.readClaudeAccountCache(env)).connection.scopeId, first.connection.scopeId);
  assert.equal(opens, 2, 'configureAccountKey drops cached entries even when key bytes match');
  // Switching keys via either wrapper or account-key.cjs invalidates the cache and updates scopeId.
  usage.configureAccountKey(dirB);
  const second = await usage.readClaudeAccountCache(env);
  assert.equal(opens, 3);
  assert.notEqual(second.connection.scopeId, first.connection.scopeId);
  accountKey.configureAccountKey(dirA);
  assert.equal((await usage.readClaudeAccountCache(env)).connection.scopeId, first.connection.scopeId);
  assert.equal(opens, 4);
});

test('res-projects: project:git-history does not share an in-flight read across a commit or cache stale history under the new fingerprint', async t => {
  const repo = makeRepo(t, 'agx-res-git-race-');
  const head1 = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, env: GIT_ENV, encoding: 'utf8', windowsHide: true }).trim();
  const { gitRefsSignature } = require('../electron/features/git/runtime.cjs');
  const handlers = new Map(), call1Started = Promise.withResolvers(), gate1 = Promise.withResolvers();
  let historyCalls = 0, currentHead = head1;
  registerGitIpc({
    handle: (ch, fn) => handlers.set(ch, fn),
    findProject: () => ({ id: 'p1', kind: 'local', path: repo }),
    setBranch: () => {}, affectsEditor: () => false, allowEditorClose: async () => true,
    projectGit: {
      async read(_project, action) {
        if (action !== 'history') return {};
        const n = ++historyCalls;
        if (n === 1) { call1Started.resolve(); await gate1.promise; return { commits: [{ hash: head1 }], nextOffset: null }; }
        return { commits: [{ hash: currentHead }], nextOffset: null };
      },
    },
  });
  const p1 = handlers.get('project:git-history')('p1', 0);
  await call1Started.promise;
  currentHead = addCommit(repo, 'b.txt', 'two\n', 'second');
  const p2 = handlers.get('project:git-history')('p1', 0);
  await gitRefsSignature(repo);
  await gitRefsSignature(repo);
  gate1.resolve();
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.equal(r1.commits[0].hash, head1);
  assert.equal(r2.commits[0].hash, currentHead, 'caller after commit does not join stale in-flight read');
  const r3 = await handlers.get('project:git-history')('p1', 0);
  assert.equal(r3.commits[0].hash, currentHead, 'new fingerprint does not hold old history');
  assert.equal(historyCalls, 2);
});

test('res-projects: createMainMemory.sync runs exactly one follow-up sync after overlapping calls', async t => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'agx-res-sync-again-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const posted = [];
  const worker = {
    on(event, fn) { if (event === 'message') worker.emit = fn; },
    ref() {}, unref() {}, terminate: () => Promise.resolve(),
    postMessage(msg) {
      if (msg.op === 'flush' || msg.op === 'ping') { queueMicrotask(() => worker.emit({ id: msg.id, result: { ok: true } })); return; }
      posted.push(msg);
    },
  };
  const memory = createMainMemory({ userData: root, startWorker: () => worker });
  const project = { id: 'p1', kind: 'local', path: root };
  for (let i = 0; i < 6; i++) memory.sync(project, root);
  assert.equal(posted.length, 1, 'only one sync is in flight at a time');
  worker.emit({ id: posted[0].id, result: { added: 0, head: null } });
  await memory.openProjectMemory(project, 'ping', null, root);
  assert.equal(posted.length, 2, 'overlapping calls trigger one follow-up sync');
  worker.emit({ id: posted[1].id, result: { added: 0, head: null } });
  await memory.openProjectMemory(project, 'ping', null, root);
  assert.equal(posted.length, 2, 'no extra sync after the follow-up finishes');
  await memory.flush(100);
});

test('res-projects: op(git) on an open database replays orphaned recovery writes and refreshes imports', async t => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'agx-res-git-open-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, 'repo'), userData = path.join(root, 'ud');
  fs.mkdirSync(repo);
  initMemoryTestGit(repo);
  const head = addCommit(repo, 'a.txt', 'one\n', 'init');
  const scope = { projectId: 'p1', cwd: repo, folder: repo, remote: false };
  const op = createMemoryOperations(userData, memoryDeps(), () => {});
  try {
    // Open the DB first so the next op('git') runs with fresh === false.
    assert.deepEqual(await op('git', null, scope), { added: 1, head });
    const loc = dbMod.resolveDbPath(repo, { create: true });
    // Place an orphaned recovery write and a new detached receipt while the DB stays open.
    const spooled = dbMod.spoolWrite(loc.dir, 'appendTimeline', {
      id: 'orphan-w1', at: Date.now(),
      args: [{ id: 'orphan-entry', kind: 'owner_ask', speaker_kind: 'owner', provenance: 'ipc_send', body: 'recovered orphan' }],
    }, 'orphan-w1');
    const orphanDir = dbMod.recoveryOrphans(loc.dir);
    fs.mkdirSync(orphanDir, { recursive: true, mode: 0o700 });
    fs.renameSync(spooled, path.join(orphanDir, path.basename(spooled)));
    const detachedDir = path.join(loc.dir, 'detached');
    fs.mkdirSync(detachedDir, { recursive: true });
    fs.writeFileSync(path.join(detachedDir, 'open-run.json'), JSON.stringify({
      id: 'open-run', argv: [], createdAt: 10, startedAt: 10, endedAt: 20, endReason: 'exit',
      started: { type: 'dispatch.started', id: 'open-run', at: 10 },
    }));
    await op('git', null, scope);
    using db = dbMod.openMemoryDb(loc.dbPath, { readOnly: true });
    assert.equal(db.prepare("SELECT body FROM timeline WHERE id = 'orphan-entry'").get()?.body, 'recovered orphan');
    assert.equal(db.prepare("SELECT id FROM runs WHERE id = 'open-run'").get()?.id, 'open-run');
  } finally {
    await op('release', null, scope);
    await op('flush', 1000);
  }
});

test('res-projects: createGitSync records git.head keys for every subfolder sharing a job', async t => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'agx-res-subfolders-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, 'repo'), subA = path.join(repo, 'sub-a'), subB = path.join(repo, 'sub-b');
  fs.mkdirSync(subA, { recursive: true });
  fs.mkdirSync(subB, { recursive: true });
  initMemoryTestGit(repo);
  const head = addCommit(repo, 'a.txt', 'one\n', 'init');
  const branch = execFileSync('git', ['symbolic-ref', '--short', 'HEAD'], { cwd: repo, env: GIT_ENV, encoding: 'utf8', windowsHide: true }).trim();
  const scopeA = { projectId: 'pa', cwd: subA, folder: subA, remote: false };
  const scopeB = { projectId: 'pb', cwd: subB, folder: subB, remote: false };
  const op = createMemoryOperations(path.join(root, 'ud'), memoryDeps(), () => {});
  try {
    const [resA, resB] = await Promise.all([op('git', null, scopeA), op('git', null, scopeB)]);
    assert.equal(resA.head, head);
    assert.equal(resB.head, head);
    const loc = dbMod.resolveDbPath(repo, { create: true });
    const headKey = dir => 'git.head:' + createHash('sha256').update(JSON.stringify([dir, branch])).digest('hex');
    using db = dbMod.openMemoryDb(loc.dbPath, { readOnly: true });
    assert.equal(db.prepare('SELECT value FROM meta WHERE key = ?').get(headKey(subA))?.value, head);
    assert.equal(db.prepare('SELECT value FROM meta WHERE key = ?').get(headKey(subB))?.value, head);
  } finally {
    await op('release', null, scopeA);
    await op('release', null, scopeB);
    await op('flush', 1000);
  }
});

test('res-projects: session-files finds a new rollout file within 10s when a watch event is lost', async t => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'agx-res-sessions-10s-'));
  t.after(async () => { sessionFiles.disposeAll(); await fsp.rm(root, { recursive: true, force: true }); });
  const day = path.join(root, '2026', '10', '02');
  await fsp.mkdir(day, { recursive: true });
  await fsp.writeFile(path.join(day, 'rollout-001.jsonl'), '{}\n');
  sessionFiles.disposeAll();
  const wMock = t.mock.method(fs, 'watch', () => ({ on() {}, close() {} }));
  const baseNow = Date.now();
  let fakeNow = baseNow;
  const nowMock = t.mock.method(Date, 'now', () => fakeNow);
  t.after(() => { wMock.mock.restore(); nowMock.mock.restore(); });
  assert.equal((await sessionFiles.rolloutFiles(root, false)).length, 1);
  await fsp.writeFile(path.join(day, 'rollout-002.jsonl'), '{}\n');
  fakeNow = baseNow + 9_000;
  assert.equal((await sessionFiles.rolloutFiles(root, false)).length, 1, 'cached within 10s window');
  fakeNow = baseNow + 10_000;
  const names = (await sessionFiles.rolloutFiles(root, false)).map(f => f.name).sort();
  assert.deepEqual(names, ['rollout-001.jsonl', 'rollout-002.jsonl'], 'dropped watch event is caught at 10s');
});
