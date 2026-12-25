'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = fs.promises;
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { randomUUID } = require('node:crypto');
const { WorkspaceStore } = require('../electron/state.cjs');
const { registerQuit } = require('../electron/app/process-lifecycle.cjs');
const { createSessionPresentation } = require('../electron/app/session-presentation.cjs');
const { createRoleNotices } = require('../electron/features/terminal-events/role-notices.cjs');
const {
  writeBootstrap, readBootstrap, updateDispatchSeats, updateBootstrapMode, updateBootstrapLead, updateBootstrapBackground,
} = require('../electron/features/terminal-events/bootstrap-file.cjs');
const { createShellEvents } = require('../electron/features/terminal-events/shell-events.cjs');
const { createTurnActivity } = require('../electron/features/terminal-events/turn-activity.cjs');
const { createNativeHost } = require('../electron/features/native-session/host.cjs');
const { createRouter } = require('../electron/features/native-session/router.cjs');
const { createEventStream } = require('../electron/features/native-session/events.cjs');
const { adapterOf } = require('../electron/features/cli-adapters/registry.cjs');
const { PromptQueue } = require('../electron/prompt-queue.cjs');
const { CompletionWork } = require('../electron/completion-work.cjs');
const { TranscriptTail } = require('../electron/transcript-tail.cjs');
const { ts, syntax, nodes } = require('./helpers/source-syntax.cjs');

function tempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeWorkspace(t, prefix, options = {}) {
  const dir = tempDir(t, prefix);
  const projectDir = path.join(dir, 'p1');
  fs.mkdirSync(projectDir);
  const file = path.join(dir, 'workspace.json');
  const store = new WorkspaceStore(file, { report: err => { throw err; }, ...options });
  const { project } = store.add(projectDir);
  return { dir, projectDir, file, store, project };
}

// Cases 1 & 5: crash between saves & completion double/never/rearm
test('Case 1 & 5: workspace mutations flush synchronously before returning and main.cjs never enables asyncSave', t => {
  const mainTree = syntax('electron/main.cjs');
  const [wsNew] = nodes(mainTree, n => ts.isNewExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === 'WorkspaceStore');
  assert.ok(wsNew, 'main.cjs constructs WorkspaceStore');
  assert.doesNotMatch(wsNew.getText(mainTree), /asyncSave/, 'main.cjs must not pass asyncSave');

  // Even if a caller passes { asyncSave: true }, WorkspaceStore must ignore it and flush synchronously before returning.
  const { file, store, project } = makeWorkspace(t, 'agx-save-c1-', { asyncSave: true });
  const readDisk = () => new WorkspaceStore(file).projects[0];

  store.expectCompletion(project.id, true);
  assert.equal(readDisk().completionArmed, true, 'arm must be on disk immediately before returning');

  assert.equal(store.complete(project.id, 't:1', 1000), true);
  let disk = readDisk();
  assert.deepEqual([disk.completionArmed, disk.unread, disk.lastCompletedAt, disk.seenEvents], [false, 1, 1000, ['t:1']]);
  assert.equal(new WorkspaceStore(file).complete(project.id, 't:1', 1000), false, 'reloading right after complete must not double-alert');

  // Background callback while disarmed records seenEvents on disk and never rearms.
  assert.equal(store.complete(project.id, 'bg:1', 2000), false);
  disk = readDisk();
  assert.deepEqual([disk.completionArmed, disk.unread, disk.seenEvents], [false, 1, ['t:1', 'bg:1']]);

  assert.equal(store.acknowledge(project.id), true);
  assert.equal(readDisk().unread, 0, 'acknowledge must clear unread on disk immediately');

  store.expectCompletion(project.id, true);
  store.expectCompletion(project.id, false);
  assert.equal(readDisk().completionArmed, false, 'disarm must be on disk immediately');
  assert.equal(new WorkspaceStore(file).complete(project.id, 'bg:2', 3000), false, 'disarmed reload must ignore background callback');

  store.removeTerminal(project.id);
  assert.equal(readDisk().primaryTerminalClosed, true, 'removeTerminal(primaryId) must persist immediately');
});

// Case 2: sync save during background rename cannot be overwritten by stale rename
test('Case 2: no background fsp.rename can overwrite a newer synchronous save', async t => {
  const { dir, file, store, project: p1 } = makeWorkspace(t, 'agx-save-c2-', { asyncSave: true });
  const p2Dir = path.join(dir, 'p2');
  fs.mkdirSync(p2Dir);
  store.add(p2Dir);

  let fspRenameCalls = 0;
  let diskAfterRename = null;
  const origRename = fsp.rename;
  t.mock.method(fsp, 'rename', async (src, target) => {
    if (target === file && fspRenameCalls === 0) {
      fspRenameCalls++;
      // Newer synchronous edits complete while the stale background rename is in flight.
      store.updateSettings({ theme: 'light', codexPermissions: 'ask' });
      store.remove(p1.id);
      const res = await origRename(src, target);
      diskAfterRename = JSON.parse(fs.readFileSync(file, 'utf8'));
      return res;
    }
    return origRename(src, target);
  });

  store.setRestore(p1.id, { terminal: true, codex: true });
  await store.flushRestore();
  if (fspRenameCalls === 0) {
    store.updateSettings({ theme: 'light', codexPermissions: 'ask' });
    store.remove(p1.id);
    diskAfterRename = JSON.parse(fs.readFileSync(file, 'utf8'));
  }

  assert.equal(fspRenameCalls, 0, 'WorkspaceStore must not run background fsp.rename');
  assert.equal(diskAfterRename.settings.theme, 'light');
  assert.equal(diskAfterRename.settings.codexPermissions, 'ask');
  assert.equal(diskAfterRename.projects.length, 1);
});

// Case 3a: concurrent edit during failing save never stalls future saves
test('Case 3a: an edit during a failing write never stalls retries or subsequent saves', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const reports = [];
  const { projectDir, file, store, project } = makeWorkspace(t, 'agx-save-c3a-', {
    asyncSave: true, report: err => reports.push(err.code || err.message),
  });
  let failOnce = true;
  const origSync = fs.writeFileSync, origAsync = fsp.writeFile;
  t.mock.method(fs, 'writeFileSync', (target, ...args) => {
    if (failOnce && String(target).startsWith(file + '.')) {
      failOnce = false;
      throw Object.assign(new Error('busy'), { code: 'EBUSY' });
    }
    return origSync(target, ...args);
  });
  t.mock.method(fsp, 'writeFile', async (target, ...args) => {
    if (failOnce && String(target).startsWith(file + '.')) {
      failOnce = false;
      store.expectCompletion(project.id, true);
      store.complete(project.id, 't:mid-fail', 1000);
      throw Object.assign(new Error('busy'), { code: 'EBUSY' });
    }
    return origAsync(target, ...args);
  });

  store.setRestore(project.id, { terminal: true });
  await Promise.resolve();
  if (store.asyncChain) await store.asyncChain;
  t.mock.timers.tick(500);
  await Promise.resolve();
  if (store.asyncChain) await store.asyncChain;

  store.setRestore(project.id, { cwd: projectDir });
  store.expectCompletion(project.id, true);
  assert.equal(store.complete(project.id, 't:after-recover', 2000), true);
  await Promise.resolve();
  if (store.asyncChain) await store.asyncChain;

  const disk = new WorkspaceStore(file).projects[0];
  assert.equal(disk.restore.terminal, true);
  assert.equal(disk.restore.cwd, projectDir);
  assert.ok(disk.seenEvents.includes('t:after-recover'));
  assert.deepEqual(reports, ['EBUSY']);
});

// Case 3b-e: changed error codes, ENOSPC rollback, deleted parent dir, no orphan tmp
test('Case 3b-e: changed error codes report, ENOSPC rolls back, deleted dir recovers immediately, no tmp orphans', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const reports = [];
  const { dir, file, store, project } = makeWorkspace(t, 'agx-save-c3b-', {
    asyncSave: true, report: err => reports.push(err.code || err.message),
  });

  // 3b: EBUSY then ENOSPC reports both error codes.
  const codes = ['EBUSY', 'ENOSPC'];
  const origSync = fs.writeFileSync, origAsync = fsp.writeFile;
  const nextErr = () => { const code = codes.shift(); return code ? Object.assign(new Error(code), { code }) : null; };
  const syncMock = t.mock.method(fs, 'writeFileSync', (target, ...args) => {
    if (String(target).startsWith(file + '.')) { const err = nextErr(); if (err) throw err; }
    return origSync(target, ...args);
  });
  const asyncMock = t.mock.method(fsp, 'writeFile', async (target, ...args) => {
    if (String(target).startsWith(file + '.')) { const err = nextErr(); if (err) throw err; }
    return origAsync(target, ...args);
  });
  store.setRestore(project.id, { terminal: true });
  await Promise.resolve();
  if (store.asyncChain) await store.asyncChain;
  t.mock.timers.tick(500);
  await Promise.resolve();
  if (store.asyncChain) await store.asyncChain;
  assert.deepEqual(reports, ['EBUSY', 'ENOSPC'], 'error code change EBUSY -> ENOSPC must report both');

  // 3c: ENOSPC throws and rolls back complete() and acknowledge().
  store.flushRestore();
  store.expectCompletion(project.id, true);
  await store.flushRestore();
  codes.push('ENOSPC');
  assert.throws(() => store.complete(project.id, 't:enospc', 5000), { code: 'ENOSPC' });
  assert.deepEqual([project.completionArmed, project.unread, project.seenEvents], [true, 0, []]);
  assert.equal(store.complete(project.id, 't:ok', 5000), true);
  await store.flushRestore();
  codes.push('ENOSPC');
  assert.throws(() => store.acknowledge(project.id), { code: 'ENOSPC' });
  assert.equal(project.unread, 1);

  syncMock.mock.restore();
  asyncMock.mock.restore();

  // 3d: deleted parent directory recreates immediately without ENOENT or 500ms wait.
  reports.length = 0;
  const subDir = path.join(dir, 'nested');
  const subFile = path.join(subDir, 'workspace.json');
  const store2 = new WorkspaceStore(subFile, { asyncSave: true, report: err => reports.push(err.code || err.message) });
  const { project: pSub } = store2.add(path.join(dir, 'p1'));
  store2.setRestore(pSub.id, { terminal: true });
  await store2.flushRestore();
  fs.rmSync(subDir, { recursive: true, force: true });
  store2.setRestore(pSub.id, { codex: true });
  await Promise.resolve();
  if (store2.asyncChain) await store2.asyncChain;
  assert.deepEqual(reports, [], 'recreating a deleted parent directory must not report ENOENT');
  assert.equal(new WorkspaceStore(subFile).projects[0].restore.codex, true);
  assert.deepEqual(fs.readdirSync(subDir).filter(name => name.endsWith('.tmp')), []);
});

// Case 4: quitting & update restart save restore state without waiting on async chains or timing out
test('Case 4: quit and update restart flush synchronously without timing out on hung async rename', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { file, store, project } = makeWorkspace(t, 'agx-save-c4-', { asyncSave: true });
  const origRename = fsp.rename;
  t.mock.method(fsp, 'rename', (src, target) => target === file ? new Promise(() => {}) : origRename(src, target));

  store.setRestore(project.id, { terminal: true, codex: true, interrupted: true });
  const app = new EventEmitter();
  let quitDone = false;
  app.quit = () => { quitDone = true; };
  const reports = [];
  registerQuit({
    app, platform: 'win32', sessions: new Map(), report: err => reports.push(String(err?.message || err)),
    disposeDispatchInbox() {}, projectAccounts: { close() {} }, codexAccounts: { dispose() {} }, claudeAccounts: { dispose() {} },
    dashboard: { waitForQuit() {} }, disposeTerminal() {}, cleanupAskpass() {},
    flushRestore: () => store.flushRestore(), quitTimeout: 40, quitting: false,
  });

  app.emit('before-quit', { preventDefault() {} });
  await Promise.resolve();
  await Promise.resolve();
  t.mock.timers.tick(50);
  await Promise.resolve();

  assert.equal(quitDone, true);
  assert.deepEqual(reports, [], 'quit must not time out waiting for background workspace save');
  assert.equal(new WorkspaceStore(file).projects[0].restore.interrupted, true, 'interrupted marker must be on disk at quit');
});

// Case 6a: session-presentation repairs deleted/modified/externally-written sidecars
test('Case 6a: refreshRoutingNotes repairs deleted, externally edited, or directly updated sidecars', t => {
  const dir = tempDir(t, 'agx-save-c6a-');
  const file = path.join(dir, 'pane.json');
  const seatsA = { developer: { model: 'gpt-6.2-sol', effort: 'high', fast: false } };
  const seatsB = { developer: { model: 'gpt-6.2-sol', effort: 'low', fast: true } };
  const lead = { model: 'claude-opus-5', effort: 'high', fast: false, seatsMap: seatsA };
  writeBootstrap({ file, eventServer: { name: 'fix', address: '/fix' }, projectId: 'p1', projectPath: dir, sessionKey: 'k1', conductor: true, dispatchSeats: seatsA, lead });

  let modeTells = 0;
  const project = { id: 'p1', kind: 'local', path: dir };
  const sessions = new Map([
    ['t1', { terminalId: 't1', projectId: 'p1', nativeStructured: true, cliActive: true, agent: 'claude', bootstrapFile: file }],
  ]);
  const presentation = createSessionPresentation({
    sessions, store: { projects: [project] },
    nativeSessions: { applyRouting: async () => {} },
    routing: {
      seatsInfo: () => ({ conductor: true, leadAgent: 'claude' }),
      dispatchSeats: () => seatsA,
      leadOptions: () => lead,
    },
    adapterOf: () => ({ nativePolicy: { bootstrapLead: true } }),
    updateDispatchSeats, updateBootstrapMode, updateBootstrapLead,
    tellMode: () => { modeTells++; }, tellRemoteRouting() {}, send() {}, report: err => { throw err; }, t: x => x,
  });

  presentation.refreshRoutingNotes();
  const sidecars = ['.seats', '.mode', '.mode.env', '.lead', '.lead.env'].map(ext => file + ext);
  for (const target of sidecars) fs.rmSync(target, { force: true });

  presentation.refreshRoutingNotes();
  for (const target of sidecars) assert.equal(fs.existsSync(target), true, `${path.basename(target)} must be recreated`);

  // External edit to .mode must be repaired and notify mode switch.
  fs.writeFileSync(file + '.mode', 'native\n');
  modeTells = 0;
  presentation.refreshRoutingNotes();
  assert.equal(fs.readFileSync(file + '.mode', 'utf8'), 'conductor\n');
  assert.equal(modeTells, 1);

  // Direct call to updateDispatchSeats (e.g. host.cjs) followed by refreshRoutingNotes restores routing's seatsA.
  updateDispatchSeats(file, seatsB);
  presentation.refreshRoutingNotes();
  assert.match(fs.readFileSync(file + '.seats', 'utf8'), /"effort":"high"/);
});

// Cases 6b & 7: role-notices reads disk for external changes, vetoed quit, and failed rmSync
test('Case 6b & 7: role-notices detects external journals/receipts, deleted receipts, vetoed quit, and failed rmSync', async t => {
  const dir = tempDir(t, 'agx-save-c6b-');
  const sessions = new Map();
  const host = { directory: dir, sessions, quitting: false, report: err => { throw err; } };
  const notices = createRoleNotices(host);

  // Warm on missing directory (ENOENT), then add journal and receipt externally.
  await notices.warmRoleNotices();
  const noticeDir = path.join(dir, 'terminal-role-notices');
  fs.mkdirSync(path.join(noticeDir, 'pane-ext.batches'), { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(noticeDir, 'pane-ext.json'), JSON.stringify({ version: 1, runs: [], notices: [], nativeNotices: ['ext-1:end'] }));
  const extRun = randomUUID();
  fs.writeFileSync(path.join(noticeDir, 'pane-ext.batches', extRun + '.json'), JSON.stringify({ batch: randomUUID(), id: extRun }));
  assert.equal(notices.hasRoleNotice('pane-ext', { id: 'ext-1', kind: 'finished' }), true, 'externally added journal must be seen after warm');
  assert.equal(notices.hasRoleNotice('pane-ext', { id: extRun, kind: 'finished' }), true, 'externally added receipt must be seen after warm');

  // Externally deleted receipt must not stay true in memory.
  const delRun = randomUUID();
  notices.markRoleNotice('pane-del', { id: delRun, kind: 'finished', batch: randomUUID() });
  fs.rmSync(path.join(noticeDir, 'pane-del.batches', delRun + '.json'));
  assert.equal(notices.hasRoleNotice('pane-del', { id: delRun, kind: 'finished' }), false, 'externally deleted receipt must return false');

  // Vetoed quit (quitting=true -> forgetRoleNotices -> quitting=false -> pane reopens): both journal and receipt stay recognized.
  const vetoRun = randomUUID();
  notices.markRoleNotice('pane-veto', { id: 'legacy-veto', kind: 'finished' });
  notices.markRoleNotice('pane-veto', { id: vetoRun, kind: 'finished', batch: randomUUID() });
  host.quitting = true;
  notices.forgetRoleNotices('pane-veto');
  host.quitting = false;
  sessions.set('pane-veto', {});
  assert.equal(notices.hasRoleNotice('pane-veto', { id: 'legacy-veto', kind: 'finished' }), true, 'vetoed quit must preserve journal');
  assert.equal(notices.hasRoleNotice('pane-veto', { id: vetoRun, kind: 'finished' }), true, 'vetoed quit must preserve batch receipt');

  // Failed rmSync(EBUSY) during forgetRoleNotices leaves files on disk; reopening pane must still see them.
  const busyRun = randomUUID();
  notices.markRoleNotice('pane-busy', { id: 'legacy-busy', kind: 'finished' });
  notices.markRoleNotice('pane-busy', { id: busyRun, kind: 'finished', batch: randomUUID() });
  const rmErrors = [];
  host.report = err => rmErrors.push(err.code);
  const rmMock = t.mock.method(fs, 'rmSync', () => { throw Object.assign(new Error('busy'), { code: 'EBUSY' }); });
  notices.forgetRoleNotices('pane-busy');
  rmMock.mock.restore();
  host.report = err => { throw err; };
  assert.deepEqual(rmErrors, ['EBUSY']);
  sessions.set('pane-busy', {});
  assert.equal(notices.hasRoleNotice('pane-busy', { id: 'legacy-busy', kind: 'finished' }), true, 'EBUSY forget must still see journal on reopen');
  assert.equal(notices.hasRoleNotice('pane-busy', { id: busyRun, kind: 'finished' }), true, 'EBUSY forget must still see receipt on reopen');
});

// Case 6c: updateBootstrapBackground never leaves an async gap between sessionKey check and rename
test('Case 6c: updateBootstrapBackground renames synchronously right after sessionKey check', async t => {
  const dir = tempDir(t, 'agx-save-c6c-');
  const file = path.join(dir, 'bg.json');
  const policyFile = file + '.background.json';
  writeBootstrap({ file, eventServer: { name: 'fix', address: '/fix' }, sessionKey: 'old-key' });

  let asyncRenameCalls = 0;
  const origRename = fsp.rename;
  t.mock.method(fsp, 'rename', async (from, to) => {
    if (to === policyFile) {
      asyncRenameCalls++;
      // A new session starts and replaces the bootstrap file while the async rename is in flight.
      writeBootstrap({ file, eventServer: { name: 'fix', address: '/fix' }, sessionKey: 'new-key' });
    }
    return origRename(from, to);
  });

  await updateBootstrapBackground(file, true).catch(() => {});
  assert.equal(asyncRenameCalls, 0, 'updateBootstrapBackground must not await fsp.rename after check()');
  if (readBootstrap(file).sessionKey === 'new-key') {
    assert.equal(fs.existsSync(policyFile), false, 'stale background policy must not survive beside a new bootstrap session');
  }

  // Rewriting the bootstrap during a retry delay rejects ESTALE without writing the stale policy.
  writeBootstrap({ file, eventServer: { name: 'fix', address: '/fix' }, sessionKey: 'k2' });
  await assert.rejects(
    updateBootstrapBackground(file, true, {
      rename: () => { throw Object.assign(new Error('busy'), { code: 'EBUSY' }); },
      delay: async () => { writeBootstrap({ file, eventServer: { name: 'fix', address: '/fix' }, sessionKey: 'k3' }); },
    }),
    { code: 'ESTALE' },
  );
  assert.equal(fs.existsSync(policyFile), false);
});

// Case 8: TranscriptTail keeps all remaining lines after onRecord throws and serializes concurrent reads
test('Case 8: TranscriptTail loses no lines when onRecord throws and does not duplicate concurrent reads', async t => {
  const dir = tempDir(t, 'agx-save-c8-');
  const file = path.join(dir, 'session.jsonl');
  const makeRow = n => JSON.stringify({ n, pad: 'X'.repeat(90) }) + '\n';
  fs.writeFileSync(file, Array.from({ length: 400 }, (_, n) => makeRow(n)).join(''));

  const tail = new TranscriptTail(file);
  const seen = [];
  await assert.rejects(
    () => tail.read(r => {
      if (r.n === 0) throw new Error('boom');
      seen.push(r.n);
    }),
    /boom/,
  );

  // Appending row 400 and reading again must deliver rows 1..400 intact (none dropped or corrupted).
  fs.appendFileSync(file, makeRow(400));
  assert.equal(await tail.read(r => seen.push(r.n)), true);
  assert.deepEqual(seen, Array.from({ length: 400 }, (_, i) => i + 1));

  // Throwing on the final chunk with no new bytes appended still recovers buffered rows on next read.
  const smallFile = path.join(dir, 'small.jsonl');
  fs.writeFileSync(smallFile, [0, 1, 2, 3].map(makeRow).join(''));
  const smallTail = new TranscriptTail(smallFile);
  const smallSeen = [];
  await assert.rejects(() => smallTail.read(r => { if (r.n === 0) throw new Error('stop'); smallSeen.push(r.n); }), /stop/);
  assert.equal(await smallTail.read(r => smallSeen.push(r.n)), true);
  assert.deepEqual(smallSeen, [1, 2, 3]);

  // Concurrent reads on 1000 rows with mid-chunk yields never duplicate records.
  const bigFile = path.join(dir, 'concurrent.jsonl');
  fs.writeFileSync(bigFile, Array.from({ length: 1000 }, (_, n) => makeRow(n)).join(''));
  let fakeNow = 0;
  t.mock.method(performance, 'now', () => (fakeNow += 5));
  const bigTail = new TranscriptTail(bigFile);
  const concSeen = [];
  await Promise.all([bigTail.read(r => concSeen.push(r.n)), bigTail.read(r => concSeen.push(r.n))]);
  assert.equal(concSeen.length, 1000);
  assert.deepEqual(concSeen, Array.from({ length: 1000 }, (_, i) => i));
});

// Published order at turn end: restore state is saved before window IPC, room history, alert and broadcast.
test('turn.completed saves restore state before window IPC, completion alert and broadcast (published order)', async t => {
  const dir = tempDir(t, 'agx-save-order-');
  const store = new WorkspaceStore(path.join(dir, 'workspace.json'), { report: err => { throw err; } });
  const { project } = store.add(dir);
  const id = store.addTerminal(project.id);
  const spec = { owner: 'gui', agent: 'codex', projectId: project.id, terminalId: id, cwd: dir, providerSessionId: randomUUID() };
  const events = [];
  let throwOnWindow = false;
  const diskInterrupted = () => new WorkspaceStore(store.filename).findTerminal(id).record.restore.interrupted ?? null;
  const deps = {
    store, adapterOf, nativeSpec: () => spec, nativeSpecs: new Map([[id, spec]]), sessions: new Map(), claudeRuntime: {},
    PromptQueue, CompletionWork, ActionLog: class {}, ConversationLog: class {}, bindDispatchInbox() {},
    createNativeUsage: () => ({ apply() {} }), scheduleState() {}, summarizeTask() {}, scrubProjectSkills: async () => {},
    send(channel, payload) {
      if (channel !== 'native:event' || payload?.type !== 'turn.completed') return;
      events.push(['window', payload.payload.status, diskInterrupted()]);
      if (throwOnWindow) throw new Error('window_send_failed');
    },
    notifyCompletion() { events.push(['alert', diskInterrupted(), new WorkspaceStore(store.filename).projects[0].unread]); },
    broadcast() { events.push(['broadcast', diskInterrupted()]); },
  };
  Object.assign(deps, createShellEvents(deps), createTurnActivity(deps));
  let stream;
  const codex = {
    create(runtime, receive) {
      stream = createEventStream(runtime, receive);
      return { snapshot: stream.snapshot, close() {}, resume() { stream.publish('session.state', { state: 'starting' }); } };
    },
  };
  const router = createRouter({ ...createNativeHost(deps).nativeRouterOptions(null, codex), settings: { get: () => ({}) } });
  t.after(() => router.close());
  await router.start(id, { agent: spec.agent, resume: true });

  // Case A: interrupted turn before any turn.started (disk starts null) — window IPC sees interrupted=true on disk.
  const save = t.mock.method(store, 'save');
  stream.turn('turn-0');
  stream.publish('turn.completed', { status: 'interrupted', error: null });
  assert.equal(save.mock.callCount(), 1);
  assert.deepEqual(events, [['window', 'interrupted', true], ['broadcast', true]]);

  // Case B: completed turn — restore saved before window IPC, completion saved before alert and broadcast.
  stream.turn('turn-1');
  stream.publish('turn.started', { origin: 'user', clientMessageId: 'm1' });
  events.length = 0;
  save.mock.resetCalls();
  stream.publish('turn.completed', { status: 'completed', error: null });
  assert.equal(save.mock.callCount(), 2);
  assert.deepEqual(events, [['window', 'completed', null], ['alert', null, 1], ['broadcast', null]]);

  // Case C: thrown window send still leaves cleared interrupted state on disk synchronously.
  stream.turn('turn-3');
  stream.publish('turn.started', { origin: 'user', clientMessageId: 'm3' });
  events.length = 0;
  throwOnWindow = true;
  assert.throws(() => stream.publish('turn.completed', { status: 'completed', error: null }), /window_send_failed/);
  throwOnWindow = false;
  assert.equal(diskInterrupted(), null, 'disk must already hold cleared interrupted flag even if window send throws');

  // Case D: another pane holds completion — disk is flushed before window IPC and broadcast.
  const otherId = store.addTerminal(project.id);
  deps.sessions.set(otherId, { terminalId: otherId, projectId: project.id, cliActive: true, codexActivity: 'working', promptQueue: { list: () => [] } });
  stream.turn('turn-4');
  stream.publish('turn.started', { origin: 'user', clientMessageId: 'm4' });
  events.length = 0;
  save.mock.resetCalls();
  stream.publish('turn.completed', { status: 'completed', error: null });
  assert.equal(save.mock.callCount(), 1);
  assert.deepEqual(events, [['window', 'completed', null], ['broadcast', null]]);
  assert.deepEqual([store.deferRestore, store.flushDeferredRestore], [undefined, undefined]);
});

// Published order for room history: new Claude threadId is saved to disk before rooms.observe and window IPC.
test('turn.completed saves new Claude threadId on disk before rooms.observe and window IPC', async t => {
  const dir = tempDir(t, 'agx-save-room-order-');
  const store = new WorkspaceStore(path.join(dir, 'workspace.json'), { report: err => { throw err; } });
  const { project } = store.addSSH({ host: 'dev.example', path: '/repo' });
  const id = store.addTerminal(project.id);
  const spec = { owner: 'gui', kind: 'ssh', agent: 'claude', projectId: project.id, terminalId: id, cwd: '/repo' };
  const events = [];
  const diskThread = () => new WorkspaceStore(store.filename).findTerminal(id).record.restore.threadId ?? null;
  let stream;
  const claudeRuntime = {
    facts: () => [],
    create(runtime, receive) {
      stream = createEventStream(runtime, receive);
      return { snapshot: stream.snapshot, close() {}, start() { stream.publish('session.state', { state: 'starting' }); } };
    },
  };
  const deps = {
    store, adapterOf, nativeSpec: () => spec, nativeSpecs: new Map([[id, spec]]), sessions: new Map(), claudeRuntime,
    routing: { sessionSnapshot: () => ({ roles: [] }) },
    rooms: { observe(observed) { events.push(['room', observed.providerSessionId ?? null, diskThread()]); } },
    PromptQueue, CompletionWork, ActionLog: class {}, ConversationLog: class {}, bindDispatchInbox() {},
    createNativeUsage: () => ({ apply() {} }), scheduleState() {}, summarizeTask() {}, scrubProjectSkills: async () => {},
    send(channel, payload) {
      if (channel === 'native:event' && payload?.type === 'turn.completed') events.push(['window', payload.providerSessionId, diskThread()]);
    },
    notifyCompletion() { events.push(['alert', diskThread()]); },
    broadcast() { events.push(['broadcast', diskThread()]); },
  };
  Object.assign(deps, createShellEvents(deps), createTurnActivity(deps));
  const router = createRouter({ ...createNativeHost(deps).nativeRouterOptions(null, {}), settings: { get: () => ({}) } });
  t.after(() => router.close());
  await router.start(id, { agent: 'claude', resume: false });

  stream.turn('turn-1');
  stream.publish('turn.started', { origin: 'user', clientMessageId: 'm1' });
  events.length = 0;
  const tid = randomUUID();
  stream.provider(tid);
  stream.publish('turn.completed', { status: 'completed', error: null });
  assert.deepEqual(events, [
    ['room', tid, tid],
    ['window', tid, tid],
    ['alert', tid],
    ['broadcast', tid],
  ]);
});

// Orphan batch folder cleanup: a batch receipt written without a journal is pruned at startup just like in HEAD.
test('pruneOrphanRoleNotices removes orphan batch folders written without a journal while keeping live and corrupt ones', async t => {
  const dir = tempDir(t, 'agx-orphan-batches-');
  const noticeDir = path.join(dir, 'terminal-role-notices');
  const orphanRun = randomUUID(), liveRun = randomUUID(), corruptRun = randomUUID();
  const writer = createRoleNotices({ directory: dir, report: err => { throw err; } });
  writer.markRoleNotice('orphan-pane', { id: orphanRun, kind: 'finished', batch: randomUUID() });
  writer.markRoleNotice('live-pane', { id: liveRun, kind: 'finished', batch: randomUUID() });
  writer.markRoleNotice('corrupt-pane', { id: corruptRun, kind: 'finished', batch: randomUUID() });
  fs.writeFileSync(path.join(noticeDir, 'corrupt-pane.json'), '{bad json');

  assert.equal(fs.existsSync(path.join(noticeDir, 'orphan-pane.json')), false, 'batch receipt without journal keeps skipping journal write');
  assert.equal(fs.existsSync(path.join(noticeDir, 'orphan-pane.batches')), true);

  // Startup cleanup on a fresh instance skips when workspaceLoaded is false or quitting is true.
  const reports = [];
  const host = { directory: dir, workspaceLoaded: false, quitting: false, report: err => reports.push(err.message) };
  const startup = createRoleNotices(host);
  await startup.pruneOrphanRoleNotices(['live-pane']);
  assert.equal(fs.existsSync(path.join(noticeDir, 'orphan-pane.batches')), true);

  host.workspaceLoaded = true;
  host.quitting = true;
  await startup.pruneOrphanRoleNotices(['live-pane']);
  assert.equal(fs.existsSync(path.join(noticeDir, 'orphan-pane.batches')), true);

  // Real startup cleanup deletes orphan-pane.batches, keeps live-pane.batches, and does not delete corrupt-pane.batches.
  host.quitting = false;
  await startup.pruneOrphanRoleNotices(['live-pane']);
  assert.equal(fs.existsSync(path.join(noticeDir, 'orphan-pane.batches')), false, 'orphan batch folder must be deleted');
  assert.equal(fs.existsSync(path.join(noticeDir, 'live-pane.batches')), true, 'live batch folder must remain');
  assert.equal(fs.existsSync(path.join(noticeDir, 'corrupt-pane.batches')), true, 'corrupt journal pane must not be silently pruned');
  assert.equal(reports.length, 1, 'corrupt journal must still be reported');

  const reloaded = createRoleNotices({ directory: dir, report: err => { throw err; } });
  assert.equal(reloaded.hasRoleNotice('orphan-pane', { id: orphanRun, kind: 'finished' }), false);
  assert.equal(reloaded.hasRoleNotice('live-pane', { id: liveRun, kind: 'finished' }), true);
});
