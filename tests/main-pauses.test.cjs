'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { WorkspaceStore } = require('../electron/state.cjs');
const { createPublicState, createStateBroadcaster, themedProjectImage } = require('../electron/app/public-state.cjs');
const { createShellEvents } = require('../electron/features/terminal-events/shell-events.cjs');
const { createTurnActivity } = require('../electron/features/terminal-events/turn-activity.cjs');
const { createRoleNotices } = require('../electron/features/terminal-events/role-notices.cjs');
const { writeBootstrap, updateDispatchSeats, updateDispatchLaunchSeats, updateBootstrapLead, updateBootstrapMode } = require('../electron/features/terminal-events/bootstrap-file.cjs');
const { createSessionPresentation } = require('../electron/app/session-presentation.cjs');
const { createNativeHost } = require('../electron/features/native-session/host.cjs');
const { createRouter } = require('../electron/features/native-session/router.cjs');
const { createEventStream } = require('../electron/features/native-session/events.cjs');
const { createNativeUsage } = require('../electron/features/native-session/agent-usage.cjs');
const { adapterOf } = require('../electron/features/cli-adapters/registry.cjs');
const { PromptQueue } = require('../electron/prompt-queue.cjs');
const { CompletionWork } = require('../electron/completion-work.cjs');
const { clean } = require('../electron/conversation-record.cjs');
const { TranscriptTail } = require('../electron/transcript-tail.cjs');
const { createRunFacts } = require('../electron/app/run-facts.cjs');
const { sanitizeProjectSvg } = require('../electron/project-svg.cjs');
const { ts, syntax, nodes } = require('./helpers/source-syntax.cjs');

function tempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('WorkspaceStore flushes synchronously, skips unchanged saves, and main.cjs never enables asyncSave', t => {
  const dir = tempDir(t, 'agx-sync-store-');
  const file = path.join(dir, 'workspace.json');
  const projectDir = path.join(dir, 'p1');
  fs.mkdirSync(projectDir);
  const store = new WorkspaceStore(file, { report: err => { throw err; } });
  const { project } = store.add(projectDir);

  let flushes = 0;
  const origWriteSync = fs.writeFileSync;
  t.mock.method(fs, 'writeFileSync', (target, data, options) => {
    if (options?.flush === true) flushes++;
    return origWriteSync(target, data, options);
  });

  store.setRestore(project.id, { terminal: true, codex: true, interrupted: true });
  store.setRestore(project.id, { terminal: true, codex: true, interrupted: true });
  store.expectCompletion(project.id, true, { acknowledge: true });
  store.expectCompletion(project.id, true, { acknowledge: true });
  store.acknowledge(project.id);
  assert.equal(flushes, 2, 'unchanged setRestore, expectCompletion and acknowledge skip disk writes');
  const restored = new WorkspaceStore(file).projects[0];
  assert.deepEqual([restored.restore.interrupted, restored.completionArmed, restored.unread], [true, true, 0]);

  const mainTree = syntax('electron/main.cjs');
  const [wsNew] = nodes(mainTree, n => ts.isNewExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === 'WorkspaceStore');
  assert.ok(wsNew && !/asyncSave/.test(wsNew.getText(mainTree)), 'main.cjs must construct WorkspaceStore without asyncSave');
});

test('turn.completed saves restore state before window IPC, then saves completion before alert and broadcast', async t => {
  const dir = tempDir(t, 'agx-turn-end-order-');
  const store = new WorkspaceStore(path.join(dir, 'workspace.json'), { report: err => { throw err; } });
  const { project } = store.add(dir);
  const id = store.addTerminal(project.id);
  const spec = { owner: 'gui', agent: 'codex', projectId: project.id, terminalId: id, cwd: dir, providerSessionId: randomUUID() };
  const order = [];
  const diskOf = () => {
    const found = new WorkspaceStore(store.filename).findTerminal(id);
    return [found.record.restore.interrupted ?? null, found.project.unread, found.project.completionArmed];
  };
  const deps = {
    store, adapterOf, nativeSpec: () => spec, nativeSpecs: new Map([[id, spec]]), sessions: new Map(), claudeRuntime: {},
    PromptQueue, CompletionWork, ActionLog: class {}, ConversationLog: class {}, bindDispatchInbox() {},
    createNativeUsage: () => ({ apply() {} }), scheduleState() {}, summarizeTask() {}, scrubProjectSkills: async () => {},
    send(channel, payload) {
      if (channel === 'native:event' && payload?.type === 'turn.completed') order.push(['window', ...diskOf()]);
    },
    notifyCompletion() { order.push(['alert', ...diskOf()]); },
    broadcast() { order.push(['broadcast', ...diskOf()]); },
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

  stream.turn('turn-1');
  stream.publish('turn.started', { origin: 'user', clientMessageId: 'm1' });
  order.length = 0;
  const save = t.mock.method(store, 'save');
  stream.publish('turn.completed', { status: 'completed', error: null });
  assert.equal(save.mock.callCount(), 2, 'published order saves restore mark before window event, then completion');
  assert.deepEqual(order, [
    ['window', null, 0, true],
    ['alert', null, 1, false],
    ['broadcast', null, 1, false],
  ]);
  assert.deepEqual([store.deferRestore, store.flushDeferredRestore], [undefined, undefined]);
});

test('createStateBroadcaster avoids JSON.stringify on state, coalesces unchanged broadcasts, and main gates window sync and lead presence', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const largeSvg = sanitizeProjectSvg(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><path d="M0 0h16" stroke="currentColor"/></svg>'));
  const state = { projects: [{ id: 'p1', unread: 0, image: themedProjectImage(largeSvg) }], settings: { userAvatar: 'data:image/png;base64,' + 'A'.repeat(2000) } };
  let clock = 1000, reads = 0;
  const sent = [];
  const origStringify = JSON.stringify;
  let stringifyCalls = 0;
  t.mock.method(JSON, 'stringify', (...args) => { stringifyCalls++; return origStringify(...args); });

  const broadcaster = createStateBroadcaster({
    send: (_ch, payload) => { sent.push(payload.projects[0].unread); return true; },
    publicState: () => { reads++; return state; },
    now: () => clock,
    coalesceMs: 16,
  });
  t.after(() => broadcaster.dispose());

  broadcaster.broadcast();
  await Promise.resolve();
  assert.equal(sent.length, 1);
  assert.equal(stringifyCalls, 0, 'createStateBroadcaster must not call JSON.stringify on workspace state');

  // Unchanged broadcast suppresses duplicate send without calling JSON.stringify; in-place mutation is still detected.
  clock += 20;
  broadcaster.broadcast();
  await Promise.resolve();
  assert.deepEqual([sent.length, reads, stringifyCalls], [1, 2, 0]);

  state.projects[0].unread = 1;
  broadcaster.broadcast();
  await Promise.resolve();
  assert.deepEqual([sent, stringifyCalls], [[0, 1], 0]);

  // main.cjs gates syncWindows on appearance changes and checks lead presence without JSON.stringify.
  const mainTree = syntax('electron/main.cjs');
  const [checkLead] = nodes(mainTree, n => ts.isFunctionDeclaration(n) && n.name?.text === 'checkLeadPresence');
  assert.ok(checkLead && !/JSON\.stringify/.test(checkLead.getText(mainTree)), 'checkLeadPresence must not call JSON.stringify');
  const [bcCall] = nodes(mainTree, n => ts.isCallExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === 'createStateBroadcaster');
  const props = Object.fromEntries(bcCall.arguments[0].properties.map(p => [p.name.text, p.getText(mainTree)]));
  assert.equal(props.syncWindows, 'syncWindows: syncSecondaryWindows');
  const [syncSecondary] = nodes(mainTree, n => ts.isFunctionDeclaration(n) && n.name?.text === 'syncSecondaryWindows');
  assert.match(syncSecondary.getText(mainTree), /^[^;]*;\s*if \(appearance === lastWindowAppearance\) return;[^]*dashboardWindow\?\.sync\(\);/, 'syncWindows in main.cjs must gate on appearance changes');
});

test('structuredEvent skips non-state events and applyActivity skips no-op replay broadcasts', () => {
  const project = { id: 'p1', kind: 'local', path: '/repo', unread: 0, lastCompletedAt: null };
  const sessions = new Map();
  const spec = { owner: 'gui', terminalId: 't1', projectId: 'p1', runtimeSessionId: 'rt-1', agent: 'claude', sessionId: 's1', sessionKey: 'k1', cwd: '/repo' };
  let scheduled = 0, broadcasts = 0, findCalls = 0;
  const roleEvents = [];
  const deps = {
    sessions, nativeSpecs: new Map([['t1', spec]]), PromptQueue, CompletionWork,
    ActionLog: class {}, ConversationLog: class {},
    nativeSessions: { stop: async () => {}, tokenRate: () => ({ model: 'opus', outputTokens: 10, activeMs: 100, samples: 1, updatedAt: 500, partial: false }) },
    createNativeUsage, bindDispatchInbox() {}, dashboard: { run() {} },
    store: { projects: [project], findTerminal: id => { findCalls++; return id === 't1' ? { project, record: project } : null; }, setRestore() {}, expectCompletion() {}, complete: () => false },
    broadcast() { broadcasts++; }, scheduleState() { scheduled++; }, summarizeTask() {}, notifyCompletion() {}, scrubProjectSkills: async () => {},
    roleInputEvent: (_s, ev) => roleEvents.push(ev.type),
    t: x => x,
  };
  Object.assign(deps, createTurnActivity(deps), createShellEvents(deps));

  const emit = (type, payload, extra = {}) => deps.structuredEvent('t1', {
    type, payload, runtimeSessionId: 'rt-1', providerSessionId: 'prov-1', transport: 'claude-sdk', receivedAtMs: 1000, ...extra,
  });
  emit('session.state', { state: 'starting' });
  emit('session.state', { state: 'running' });
  emit('turn.started', { origin: 'user' }, { turnId: 'turn-1' });

  const baseScheduled = scheduled, baseBroadcasts = broadcasts, baseFinds = findCalls;
  roleEvents.length = 0;
  emit('item.upsert', { kind: 'command', status: 'in-progress', content: { command: 'ls' } }, { itemId: 'c1' });
  emit('item.upsert', { kind: 'agent-message', status: 'completed', content: { text: 'hi' } }, { itemId: 'a1' });
  emit('item.upsert', { kind: 'file-change', status: 'completed', content: { changes: [] } }, { itemId: 'f1' });
  emit('plan.updated', { entries: [] });
  emit('turn.diff', { diff: '' });
  emit('request.opened', { requestId: 'r1' });
  emit('request.resolved', { requestId: 'r1' });
  emit('session.notice', { code: 'info' });
  emit('session.state', { state: 'running' });
  emit('error', { code: 'turn_failed', message: 'oops' });
  assert.equal(scheduled, baseScheduled, 'non-state streaming events must not call scheduleState');
  assert.equal(findCalls, baseFinds + 2, 'only session.state and error check store.findTerminal; fast-skipped events skip it');
  assert.ok(roleEvents.includes('item.upsert'), 'roleInputEvent still observes agent-message upserts');

  // Identical repeated usage.updated must not call scheduleState a second time.
  const usagePayload = { input: 100, cachedInput: 0, cacheWrite: 0, output: 10, contextTokens: 110, contextWindow: 200000, round: { input: 100, cachedInput: 0, cacheWrite: 0, output: 10 } };
  emit('usage.updated', usagePayload);
  assert.equal(scheduled, baseScheduled + 1);
  emit('usage.updated', usagePayload);
  assert.equal(scheduled, baseScheduled + 1, 'identical usage.updated must not re-schedule state');

  // No-op replayCompletion must not broadcast.
  deps.replayCompletion(project, sessions.get('t1'));
  assert.equal(broadcasts, baseBroadcasts, 'no-op replayCompletion must not call broadcast');
});

test('bootstrap sidecars skip unchanged writes and refreshRoutingNotes caches seatsInfo per project', t => {
  const dir = tempDir(t, 'agx-bootstrap-skip-');
  const file = path.join(dir, 'pane.json');
  const seats = { developer: { model: 'gpt-6.2-sol', effort: 'high', fast: false } };
  const lead = { model: 'claude-opus-5', effort: 'high', fast: false, seatsMap: seats };
  writeBootstrap({ file, eventServer: { name: 'fix', address: '/fix' }, projectId: 'p1', projectPath: dir, sessionKey: 'k1', conductor: true, dispatchSeats: seats, lead });

  let syncWrites = 0, syncRenames = 0;
  const origWriteSync = fs.writeFileSync, origRenameSync = fs.renameSync;
  t.mock.method(fs, 'writeFileSync', (...args) => { syncWrites++; return origWriteSync(...args); });
  t.mock.method(fs, 'renameSync', (...args) => { syncRenames++; return origRenameSync(...args); });

  updateDispatchSeats(file, seats);
  updateDispatchLaunchSeats(file, seats);
  updateBootstrapLead(file, lead);
  assert.deepEqual([syncWrites, syncRenames], [0, 0], 'unchanged seat and lead sidecars must not trigger writeFileAtomic');

  // refreshRoutingNotes with two panes in one project queries routing.seatsInfo once for that project and skips unchanged writes.
  let seatsInfoCalls = 0;
  const project = { id: 'p1', kind: 'local', path: dir };
  const sessions = new Map([
    ['t1', { terminalId: 't1', projectId: 'p1', nativeStructured: true, cliActive: true, agent: 'claude', bootstrapFile: file }],
    ['t2', { terminalId: 't2', projectId: 'p1', nativeStructured: true, cliActive: true, agent: 'claude', bootstrapFile: file }],
  ]);
  const presentation = createSessionPresentation({
    sessions, store: { projects: [project] },
    routing: {
      seatsInfo: () => { seatsInfoCalls++; return { conductor: true, leadAgent: 'claude' }; },
      dispatchSeats: () => seats,
      leadOptions: () => lead,
    },
    adapterOf: () => ({ nativePolicy: { bootstrapLead: true } }),
    updateDispatchSeats, updateBootstrapMode, updateBootstrapLead,
    tellMode() {}, tellRemoteRouting() {}, send() {}, report: err => { throw err; }, t: x => x,
  });
  presentation.refreshRoutingNotes();
  assert.equal(seatsInfoCalls, 1, 'refreshRoutingNotes must reuse seatsInfo across panes of the same project');
  presentation.refreshRoutingNotes();
  assert.deepEqual([syncWrites, syncRenames], [0, 0], 'unchanged refreshRoutingNotes must skip disk writes');
});

test('role-notices skips unchanged journal rewrite on batch receipts', t => {
  const dir = tempDir(t, 'agx-role-notices-perf-');
  const notices = createRoleNotices({ directory: dir, report: err => { throw err; } });
  notices.markRoleNotice('pane-1', { id: 'legacy-1', kind: 'finished' });

  const runId = randomUUID(), batch = randomUUID();
  const journalFile = path.join(dir, 'terminal-role-notices', 'pane-1.json');
  const writtenTargets = [];
  const origRename = fs.renameSync;
  t.mock.method(fs, 'renameSync', (from, to) => { writtenTargets.push(to); return origRename(from, to); });

  notices.markRoleNotice('pane-1', { id: runId, kind: 'finished', batch });
  assert.equal(writtenTargets.includes(journalFile), false, 'batch receipt without closedWaits must not rewrite unchanged journal file');
  assert.equal(notices.hasRoleNotice('pane-1', { id: runId, kind: 'finished' }), true);
});

test('TranscriptTail yields inside a single 64 KiB chunk when parsing exceeds slice budget', async t => {
  const dir = tempDir(t, 'agx-tail-yield-');
  const file = path.join(dir, 'chunk.jsonl');
  const row = JSON.stringify({ type: 'assistant', timestamp: '2026-01-01T00:00:00Z', message: { content: [{ type: 'text', text: 'hello' }] } }) + '\n';
  // Fits in a single 64 KiB read (~45 KB, 400 records).
  fs.writeFileSync(file, row.repeat(400));

  let fakeNow = 0;
  t.mock.method(performance, 'now', () => (fakeNow += 5));
  let yieldedBeforeEnd = false;
  const tail = new TranscriptTail(file);
  let records = 0;
  await tail.read(() => {
    records++;
    if (records === 1) setTimeout(() => { if (records < 400) yieldedBeforeEnd = true; }, 0);
  });
  assert.equal(records, 400);
  assert.equal(yieldedBeforeEnd, true, 'TranscriptTail must yield mid-chunk so a queued event runs before all 400 records finish');

  // conversation-record keeps JSX untouched while still stripping real wrapper blocks.
  const jsx = 'const C = <Box<Props> a={x < y}>ok</Box>;';
  assert.equal(clean(jsx), jsx);
  assert.equal(clean('<system-reminder>secret</system-reminder>\nvisible'), 'visible');

  // run-facts scope index returns only matching project facts after eviction.
  const rf = createRunFacts({ memory: { openProjectMemory: async () => ({ available: false }), record() {} }, projectOf: id => ({ id, kind: 'local', path: '/p/' + id }), limit: 4 });
  for (let i = 0; i < 6; i++) rf.record(i % 2 ? 'p2' : 'p1', '/p', [{ type: 'dispatch-input', id: `r${i}`, messageId: `m${i}`, sessionId: 's', at: i }]);
  const found = await rf.read('p1', '/p', { runId: 'r4', messageIds: ['m2', 'm0'] });
  assert.deepEqual(found.map(f => f.id), ['r2', 'r4']);
});
