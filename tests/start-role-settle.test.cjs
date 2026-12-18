// start_role returns once its run is listed (role-tools.cjs), so a run's start can fail after the lead moved on. Every member of a
// batch still reaches it exactly once, wherever its helper died and whenever the app restarted: the launcher reports a run its
// helper never began (dispatch.cjs startDetached), main ends one still unbegun past the start window from its receipt
// (dispatch-intake.cjs readRoleReceipt, role-batches.cjs), an acknowledged failed start survives a restart (dispatch-inbox.cjs), and whoever
// first decides a run's fate (DetachedRuns.decide) holds it, so a run never gives two results.
const { loadWithStubs } = require('./helpers/load-with-stubs.cjs');
const { dispatchEnvironment } = require('./fixtures/team-isolation.cjs');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const dispatch = require('../integration/dispatch.cjs');
const { startDetached, waitDetached } = dispatch;
const { DetachedRuns, DispatchOutbox } = require('../integration/dispatch-outbox.cjs');
const { DispatchInbox } = require('../electron/features/agents/dispatch-inbox.cjs');
const { dispatchDirectory, validDispatch } = require('../electron/features/agents/dispatch-events.cjs');
const { readRoleReceipt } = require('../electron/features/agents/dispatch-intake.cjs');
const { leadRunRegistry, roleEndText, writeLeadTurn } = require('../electron/features/agents/lead-runs.cjs');
const { createNativeHost } = require('../electron/features/native-session/host.cjs');

const WINDOW = 120_000;

function folder(t, prefix) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

// The signed frames a run's outbox holds for the app, in order.
function outboxFrames(bootstrap, id) {
  const outbox = path.join(dispatchDirectory(bootstrap), id);
  if (!fs.existsSync(outbox)) return [];
  return fs.readdirSync(outbox).filter(name => /^\d+\.json$/.test(name)).sort((a, b) => parseInt(a) - parseInt(b))
    .map(name => JSON.parse(fs.readFileSync(path.join(outbox, name), 'utf8')));
}

// A launcher that returned at launch, its helper a fake child: `pid` writes the helper's pid into the receipt first, `exits` ends
// the child, and a child that does not exit ignores the launcher's kill.
async function launchEarly(t, { pid = true, exits = true, store: make } = {}) {
  const root = folder(t, 'agx-start-settle-'), bootstrap = path.join(root, 'runtime-a', 'pane.json');
  fs.mkdirSync(path.dirname(bootstrap), { mode: 0o700 });
  fs.writeFileSync(bootstrap, JSON.stringify({ pipeName: `agentrix-test-${randomUUID()}`, projectId: 'pane', sessionKey: randomUUID() }), { mode: 0o600 });
  const store = make ? make(root) : new DetachedRuns(root);
  let id, launched = null;
  const code = await startDetached(['claude', '--detach', '--role', 'exec', '--title', 'Synthetic', '--model', 'sonnet', '--effort', 'high',
    '--permission', 'acceptEdits', '--cwd', root, '--brief', 'brief.md', '--out', 'answer.md', '--allow', 'src/**'], {
    store, timeout: 300, env: { AGENTRIX_BOOTSTRAP: bootstrap }, stdout: { write() {} }, onLaunched: run => { launched = run; },
    launch: (_file, args) => {
      id = path.basename(args.at(-1), '.json');
      const child = new EventEmitter();
      child.unref = () => {};
      child.kill = () => { if (exits === 'on-kill') queueMicrotask(() => child.emit('exit', null, 'SIGTERM')); };
      queueMicrotask(async () => {
        if (pid) await store.update(id, { helperPid: 4242, lease: { port: 1, token: randomUUID() } });
        child.emit('spawn');
        if (exits === true) child.emit('exit', 1, null);
      });
      return child;
    },
  });
  return { code, id, launched, store, bootstrap, frames: () => outboxFrames(bootstrap, id) };
}

test('a launcher that returned at launch reports a start its helper never began however it died: after writing its pid, past admission or when its kill does not stop it', async t => {
  for (const [name, options, code] of [['exited after its pid', { exits: true }, 'helper-exit'], ['stopped at the admission limit', { exits: 'on-kill' }, 'timeout'],
    ['not stopped by the kill', { exits: false }, 'timeout'], ['without its pid, not stopped', { pid: false, exits: false }, 'timeout']]) {
    const run = await launchEarly(t, options);
    assert.equal(run.code, 1, `${name}: the launch failed`);
    assert.equal(run.launched, run.id, name);
    const receipt = run.store.read(run.id, { fresh: true });
    assert.equal(receipt.settled, true, name);
    assert.equal(receipt.startFailed.code, code, name);
    const frames = run.frames();
    assert.deepEqual(frames.map(frame => frame.type), ['dispatch-start', 'dispatch-end'], `${name}: the app hears its start and its end`);
    assert.equal(frames[0].unconfirmed, true, name);
    assert.equal(frames[1].reason, 'unconfirmed', name);
    assert.equal(frames[1].detail, receipt.startFailed.message, `${name}: the end says why`);
    for (const frame of frames) assert.ok(validDispatch(frame), JSON.stringify(frame));
    assert.equal(run.store.decide(run.id, 'begun'), false, `${name}: a helper still alive can no longer begin the run`);
  }
});

test('a launcher whose receipt write fails still reports the failed start once', async t => {
  const run = await launchEarly(t, { exits: 'on-kill', store: root => new class extends DetachedRuns {
    update(id, changes, options) { return changes.startFailed ? Promise.reject(new Error('Synthetic locked receipt')) : super.update(id, changes, options); }
  }(root) });
  assert.equal(run.code, 1);
  assert.deepEqual(run.frames().map(frame => frame.type), ['dispatch-start', 'dispatch-end']);
});

test('a failed start the app acknowledged before it restarted is applied again after the restart, so the end is not lost', async t => {
  const directory = folder(t, 'agx-start-settle-inbox-'), id = randomUUID();
  const channel = { directory, projectId: 'pane', sessionKey: randomUUID(), recover: true };
  const helper = new DispatchOutbox({ ...channel, id }), at = Date.now(), none = { model: 'unreported', effort: null, fast: null };
  helper.append({ type: 'dispatch-start', id, helperPid: process.pid, agent: 'claude', role: '执行', title: 'Task', kind: null, seat: null,
    cwd: directory, brief: path.join(directory, 'brief.md'), out: path.join(directory, 'answer.md'), log: path.join(directory, 'answer.md.log'),
    requestedModel: 'sonnet', sessionId: null, startedAt: at, ...none, unconfirmed: true, declared: { model: 'sonnet', effort: 'high', fast: false } });
  helper.append({ type: 'dispatch-end', id, ...none, exitCode: 1, reason: 'unconfirmed', detail: 'helper ended before confirmation', inputTokens: null,
    cachedTokens: null, reportedCostUsd: null, outputTokens: null, totalOutputTokens: null, activeMs: null, verdict: 'unverified', endedAt: at });
  const before = [], first = new DispatchInbox({ ...channel, apply: event => before.push(event.type) });
  await first.sweep();
  first.dispose();
  assert.deepEqual(before, ['dispatch-start', 'dispatch-end']);
  assert.ok(!fs.existsSync(path.join(directory, id, '2.json')), 'the acknowledged frames are reclaimed');
  // The batch had not told the lead yet when the app restarted: the outbox gives the end back.
  const after = [], second = new DispatchInbox({ ...channel, received: () => false, apply: event => after.push([event.type, event.detail]) });
  t.after(() => second.dispose());
  await second.sweep();
  assert.deepEqual(after, [['dispatch-start', undefined], ['dispatch-end', 'helper ended before confirmation']]);
});

test('a run judged on a stale copy of its receipt is judged again on the receipt as it is, never ended while its helper runs it', async t => {
  const root = folder(t, 'agx-start-settle-stale-'), store = new DetachedRuns(root), id = randomUUID(), createdAt = Date.now() - 10 * 60_000;
  store.create({ id, argv: [], source: 'dispatch', cwd: root, out: path.join(root, 'answer.md'), createdAt });
  await store.update(id, { helperPid: process.pid, admitted: true, started: dispatch.dispatchEvent('started', id, {
    agent: 'claude', model: 'sonnet', effort: 'high', fast: false, routing: { verdict: 'ok' }, pid: process.pid, session: null }) });
  // A shared read that failed gives the copy cached before the helper wrote anything.
  const stale = { id, argv: [], source: 'dispatch', cwd: root, out: path.join(root, 'answer.md'), createdAt };
  const cached = new class extends DetachedRuns { read(runId, options) { return options?.fresh ? super.read(runId, options) : stale; } }(root);
  const events = [];
  await waitDetached({ ids: [id], timeout: 0 }, { store: cached, onEvent: event => events.push(event) });
  assert.deepEqual(events.filter(event => /ended|start-failed/.test(event.type)), []);
  assert.equal(store.read(id).settled, undefined);
  assert.equal(store.read(id).ended, undefined);
});

test('a helper whose run was already ended by a settler sends the app nothing and leaves the receipt to it', async t => {
  const root = folder(t, 'agx-start-settle-fence-'), store = new DetachedRuns(root), id = randomUUID();
  const brief = path.join(root, 'brief.md'), bootstrap = path.join(root, 'bootstrap.json');
  fs.writeFileSync(brief, 'Synthetic fenced run');
  fs.writeFileSync(bootstrap, JSON.stringify({ pipeName: 'synthetic-pipe', projectId: 'synthetic', sessionKey: 'synthetic-key' }), { mode: 0o600 });
  const helper = loadWithStubs(require.resolve('../integration/dispatch.cjs'), (name, load) => {
    if (name.replaceAll('\\', '/').endsWith('/features/team/team.cjs')) return { ...load(name), projectTeam: () => null };
    if (name === 'node:net') return { createServer: () => { const server = new EventEmitter(); server.listen = (_port, _host, done) => queueMicrotask(done);
      server.address = () => ({ port: 123 }); server.close = done => done(); return server; } };
    return load(name);
  });
  store.create({ id, source: 'dispatch', createdAt: Date.now(), argv: ['claude', '--role', 'review', '--title', 'Synthetic fenced run', '--model', 'sonnet',
    '--effort', 'high', '--permission', 'plan', '--cwd', root, '--brief', brief, '--out', path.join(root, 'answer.md')] });
  // The settler decided first and has yet to write its end: the helper passed its own first check.
  assert.equal(store.decide(id, 'settled'), true);
  const events = [];
  const code = await helper.runDetached(store.file(id), {
    env: { ...dispatchEnvironment(), AGENTRIX_BOOTSTRAP: bootstrap }, labMeter: async event => { events.push(event); return true; },
    resolveExecutable: () => ({ file: 'synthetic-worker', args: [] }), launch: () => assert.fail('a fenced helper launches no worker'),
  });
  assert.equal(code, 1);
  assert.deepEqual(events, [], 'no declaration, start or end reaches the app');
  const receipt = store.read(id, { fresh: true });
  assert.equal(receipt.startFailed, undefined, 'the settler writes the end');
  assert.equal(receipt.settled, undefined);
});

test('a failed start keeps its reason in its end, so role_result can say why', async t => {
  const root = folder(t, 'agx-start-settle-reason-'), store = new DetachedRuns(root), id = randomUUID();
  const brief = path.join(root, 'brief.md'), bootstrap = path.join(root, 'bootstrap.json');
  fs.writeFileSync(brief, 'Synthetic failed start');
  fs.writeFileSync(bootstrap, JSON.stringify({ pipeName: 'synthetic-pipe', projectId: 'synthetic', sessionKey: 'synthetic-key' }), { mode: 0o600 });
  const helper = loadWithStubs(require.resolve('../integration/dispatch.cjs'), (name, load) => {
    if (name.replaceAll('\\', '/').endsWith('/features/team/team.cjs')) return { ...load(name), projectTeam: () => null };
    if (name === 'node:net') return { createServer: () => { const server = new EventEmitter(); server.listen = (_port, _host, done) => queueMicrotask(done);
      server.address = () => ({ port: 123 }); server.close = done => done(); return server; } };
    return load(name);
  });
  store.create({ id, source: 'dispatch', createdAt: Date.now(), argv: ['claude', '--role', 'review', '--title', 'Synthetic failed start', '--model', 'sonnet',
    '--effort', 'high', '--permission', 'plan', '--cwd', root, '--brief', brief, '--out', path.join(root, 'answer.md')] });
  let helperLog = '';
  const code = await helper.runDetached(store.file(id), {
    env: { ...dispatchEnvironment(), AGENTRIX_BOOTSTRAP: bootstrap }, labMeter: async () => true, helperLog: { write: text => { helperLog += text; } },
    resolveExecutable: () => ({ file: path.join(os.userInfo().homedir, 'bin', 'synthetic-worker'), args: [] }), launch: () => {
      const child = new EventEmitter(); child.pid = 123; child.exitCode = null;
      child.stdin = new PassThrough(); child.stdout = new PassThrough(); child.stderr = new PassThrough();
      child.stdin.once('finish', () => queueMicrotask(() => {
        child.stderr.write(`Error: login expired for ${os.userInfo().homedir}\n`);
        child.stdout.end(); child.stderr.end(); child.exitCode = 3; child.emit('exit', 3); child.emit('close', 3, null);
      }));
      return child;
    },
  });
  assert.notEqual(code, 0);
  const receipt = store.read(id, { fresh: true });
  assert.equal(receipt.ended.reason, 'unconfirmed');
  assert.match(receipt.ended.detail, /worker exited without a confirmed session \(exit 3\).*login expired/);
  // helper.log names each stage it reached, the CLI by its base name only, and ends with the CLI's scrubbed startup error.
  const stages = helperLog.trim().split('\n');
  assert.deepEqual(stages.map(line => line.split(' ')[3]), ['start', 'prompt_built', 'admitted', 'control_ready', 'spawn_agent', 'cli_error']);
  assert.match(stages[4], /^\[dispatch-stage\] \d{4}-\d\d-\d\dT[\d:.]+Z \+\d+ms spawn_agent mode=cli agent=claude bin=synthetic-worker$/);
  assert.match(stages[5], /cli_error exit=3 message=".*login expired/);
  assert.ok(!helperLog.includes(os.userInfo().homedir), 'no personal path reaches helper.log');
  // A receipt that holds only the failed start (a settler ended it) gives its reason as the end's detail.
  const other = randomUUID();
  store.create({ id: other, argv: [], source: 'dispatch', cwd: root, out: path.join(root, 'other.md'), createdAt: Date.now() - 2 * WINDOW });
  const events = [];
  await waitDetached({ ids: [other], timeout: 0 }, { store, onEvent: event => events.push(event) });
  const end = events.find(event => event.type === 'dispatch.ended');
  assert.equal(end.reason, 'unconfirmed');
  assert.equal(end.detail, store.read(other, { fresh: true }).startFailed.message);
  assert.match(end.detail, /not begun within 120 s/);
});

// A native lead with the real host, whose receipts main reads as main.cjs does (dispatch-intake.cjs readRoleReceipt) from the project's team.
function nativeLead(t) {
  const root = folder(t, 'agx-start-settle-lead-');
  const projectPath = path.join(root, 'project'), runtime = path.join(root, 'runtime-a'), teamDir = path.join(root, 'team');
  for (const dir of [projectPath, runtime, path.join(teamDir, 'board')]) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const team = { directory: teamDir, board: path.join(teamDir, 'board') };
  const store = new DetachedRuns(path.join(teamDir, 'detached'), { board: team.board });
  const project = { id: 'project', kind: 'local', path: projectPath }, sent = [], marked = new Set(), checks = new Set();
  const s = { agent: 'claude', terminalId: 'pane', nativeRuntimeSessionId: 'runtime', nativeStructured: true, sessionKey: randomUUID(),
    bootstrapFile: path.join(runtime, 'pane.json') };
  fs.writeFileSync(s.bootstrapFile, JSON.stringify({ projectId: s.terminalId, projectPath, sessionKey: s.sessionKey }), { mode: 0o600 });
  const key = (id, notice) => `${id}:${notice.kind}:${notice.id}`;
  // `unreadable`: how many next reads find the receipt locked, as a helper's write can on Windows (DetachedRuns.read gives nothing).
  const reads = { unreadable: 0 };
  const deps = { sessions: new Map([[s.terminalId, s]]), randomUUID, report: assert.ifError, now: Date.now,
    routing: { seatsInfo: () => ({ conductor: true }) }, store: { findTerminal: () => ({ project }) },
    hasRoleNotice: (id, notice) => marked.has(key(id, notice)), markRoleNotice: (id, notice) => marked.add(key(id, notice)),
    readRoleReceipt: (cwd, id, bootstrap) => reads.unreadable > 0 && reads.unreadable--
      ? undefined : readRoleReceipt({ locateTeam: async () => ({ status: 'found', team }), dispatch }, cwd, id, bootstrap),
    everyRoleBatch: check => { checks.add(check); return () => checks.delete(check); },
    nativeSessions: { switchState: () => ({ phase: 'stable' }), async send(_id, _runtime, message) { sent.push(message.text); return { status: 'consumed' }; } } };
  // An app restart builds the host anew: the waits of the old one are gone with it.
  const host = () => { checks.clear(); return Object.assign(deps, createNativeHost(deps)); };
  host();
  t.after(() => deps.discardRoleEnds(s.terminalId));
  const registry = leadRunRegistry(s.bootstrapFile, root, new Map(), Date.now);
  return { s, project, deps, sent, store, checks, reads, restart: host,
    // A receipt as the launcher creates it, `ago` ms before now, with what its helper wrote since.
    receipt: (id, ago, fields = {}) => {
      store.create({ id, argv: [], source: 'dispatch', cwd: projectPath, out: path.join(root, id + '.md'), createdAt: Date.now() - ago });
      return Object.keys(fields).length ? store.update(id, fields) : null;
    },
    batch: async (ids, { sealed = true } = {}) => {
      const turn = randomUUID(), record = { spec: { sessionKey: s.sessionKey }, ownerInputs: new Map(), leadTurn: { id: turn, state: 'automatic', inputs: [] } };
      writeLeadTurn(s.bootstrapFile, record);
      await registry.save(ids.map((id, index) => ({ id, cwd: projectPath, calledAt: index + 1, batch: { id: turn } })));
      writeLeadTurn(s.bootstrapFile, { ...record, leadTurn: null });
      if (sealed) await deps.leadTurnEnded({ terminalId: s.terminalId, bootstrapFile: s.bootstrapFile, kind: 'local' }, turn);
    },
    ended: (id, fields) => deps.roleEnded(s, project, { type: 'dispatch-end', id, reason: 'exit', exitCode: 0, ...fields }),
    async check() { for (const check of [...checks]) await check(); } };
}

const told = (...ends) => ends.map(([id, fields]) => roleEndText({ type: 'dispatch-end', id, reason: 'exit', exitCode: 0, ...fields })).join('\n\n');
const unbegun = { reason: 'unconfirmed', exitCode: 1 };

test('main ends a batch member its helper never began once the start window passed, and the batch wakes the lead once, though no end ever came', async t => {
  const h = nativeLead(t), [a, b, c] = [randomUUID(), randomUUID(), randomUUID()];
  await h.receipt(a, WINDOW + 1000);
  await h.batch([a]);
  assert.deepEqual(h.sent, [told([a, unbegun])], 'a batch of one whose helper died before it began');
  assert.equal(h.store.read(a, { fresh: true }).startFailed.code, 'timeout');
  assert.equal(h.checks.size, 0, 'nothing is left to watch');

  // A member that began is the app's to follow (its declaration and liveness): main leaves it, and a young one is watched.
  await h.receipt(b, WINDOW + 1000, { helperPid: process.pid, admitted: true });
  await h.receipt(c, 0);
  await h.batch([b, c]);
  assert.equal(h.sent.length, 1);
  assert.equal(h.store.read(b, { fresh: true }).settled, undefined);
  assert.equal(h.checks.size, 1, 'the young member is watched until it begins');
  await h.store.update(c, { admitted: true });
  await h.check();
  assert.equal(h.checks.size, 0);
  await h.ended(b);
  await h.ended(c);
  assert.deepEqual(h.sent.slice(1), [told([b], [c])]);
});

test('an app restarted while a member was listed but not begun ends it from its receipt, with or without another end, and wakes the lead once', async t => {
  // Another member's end comes back from its outbox after the restart: the dead member no longer holds it for HOLD_MS.
  const h = nativeLead(t), [a, b] = [randomUUID(), randomUUID()];
  await h.receipt(a, 0);
  await h.receipt(b, 0, { admitted: true });
  await h.batch([a, b]);
  await h.ended(b);
  assert.deepEqual(h.sent, []);
  h.restart();
  await h.store.update(a, { createdAt: Date.now() - WINDOW - 1000 });
  await h.ended(b);
  assert.deepEqual(h.sent, [told([a, unbegun], [b])], 'one wake with both, the dead member ended');

  // No end comes at all: the restarted pane looks at its batches once its role delivery is bound again (dispatch-intake.cjs).
  for (const sealed of [true, false]) {
    const lead = nativeLead(t), [c, d] = [randomUUID(), randomUUID()];
    await lead.receipt(c, 0);
    await lead.receipt(d, 0);
    await lead.batch([c, d], { sealed });
    lead.restart();
    await lead.store.update(c, { createdAt: Date.now() - WINDOW - 1000 });
    await lead.store.update(d, { createdAt: Date.now() - WINDOW - 1000, helperPid: 999_999_999 });
    await lead.deps.resumeRoleBatches(lead.s, lead.project);
    // A helper known gone ends its run as an error; one never heard of, as a start not confirmed.
    assert.deepEqual(lead.sent, [told([c, unbegun], [d, { reason: 'error', exitCode: 1 }])], `sealed ${sealed}: one wake for the batch`);
    await lead.deps.resumeRoleBatches(lead.s, lead.project);
    assert.equal(lead.sent.length, 1, `sealed ${sealed}: and never twice`);
  }
});

test('binding a restarted pane\'s role delivery replays its outbox, then looks at its batches', { timeout: 5000 }, async t => {
  const { createDispatchIntake } = require('../electron/features/agents/dispatch-intake.cjs');
  const root = folder(t, 'agx-start-settle-bind-'), order = [];
  const s = { terminalId: 'pane', sessionKey: randomUUID(), bootstrapFile: path.join(root, 'pane.json'), nativeStructured: true };
  const project = { id: 'project', kind: 'local', path: root };
  const looked = Promise.withResolvers();
  const intake = createDispatchIntake({ sessions: new Map([[s.terminalId, s]]),
    bindRoleConversation: () => ({ id: randomUUID(), key: randomUUID(), root }),
    resumeRoleBatches: (session, bound) => { order.push([session.terminalId, bound.id]); looked.resolve(); } });
  t.after(() => intake.disposeDispatchInbox());
  intake.bindRoleDelivery(s, project, 'thread-1');
  await looked.promise;
  assert.deepEqual(order, [['pane', 'project']]);
});

test('a settler that decided a run settled and died before writing its end is finished by the next look, once; a begun fate is never settled as unbegun', async t => {
  const root = folder(t, 'agx-start-settle-reentry-'), createdAt = Date.now() - WINDOW - 1000, [crashed, failing, begun] = [randomUUID(), randomUUID(), randomUUID()];
  const store = new class extends DetachedRuns {
    update(id, changes, options) { return id === failing && changes.startFailed && !this.failed++ ? Promise.reject(new Error('Synthetic locked receipt')) : super.update(id, changes, options); }
  }(root);
  store.failed = 0;
  for (const id of [crashed, failing, begun]) store.create({ id, argv: [], source: 'dispatch', cwd: root, out: path.join(root, id + '.md'), createdAt, fenced: true });
  assert.equal(store.decide(crashed, 'settled'), true, 'the settler decided, then died before its write');
  const settled = await dispatch.readDetachedRun(store, crashed);
  assert.equal(settled.settled, true);
  assert.equal(settled.startFailed.code, 'timeout');
  assert.equal(store.decide(crashed, 'begun'), false, 'a helper still alive can no longer begin it');
  assert.equal(store.decide(crashed, 'settled'), true, 'the settled fate holds for any settler');
  assert.equal((await dispatch.readDetachedRun(store, crashed)).startFailed.at, settled.startFailed.at, 'and the end is written once');

  await assert.rejects(dispatch.readDetachedRun(store, failing), /Synthetic locked receipt/);
  assert.equal(store.read(failing, { fresh: true }).settled, undefined);
  assert.equal((await dispatch.readDetachedRun(store, failing)).startFailed.code, 'timeout', 'the next look finishes a failed write');

  assert.equal(store.decide(begun, 'begun'), true);
  const left = await dispatch.readDetachedRun(store, begun);
  assert.equal(left.settled, undefined, 'a run its helper began is the helper\'s');
  assert.equal(store.read(begun, { fresh: true }).startFailed, undefined);
});

test('a live helper of an earlier version, which keeps no fate, is not ended past the start window; a stuck current one still is', async t => {
  const root = folder(t, 'agx-start-settle-legacy-'), store = new DetachedRuns(root), token = randomUUID();
  const server = require('node:net').createServer(socket => socket.end(token));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const lease = { port: server.address().port, token }, createdAt = Date.now() - WINDOW - 1000, [legacy, current] = [randomUUID(), randomUUID()];
  for (const [id, fenced] of [[legacy, undefined], [current, true]]) {
    store.create({ id, argv: [], source: 'dispatch', cwd: root, out: path.join(root, id + '.md'), createdAt, ...(fenced && { fenced }) });
    await store.update(id, { helperPid: process.pid, lease });
  }
  const old = await dispatch.readDetachedRun(store, legacy);
  assert.equal(old.settled, undefined, 'the old helper runs on and gives the one end');
  assert.equal(store.decided(legacy), null, 'nothing decided its fate');
  const stuck = await dispatch.readDetachedRun(store, current);
  assert.equal(stuck.settled, true);
  assert.equal(stuck.startFailed.code, 'timeout');
  assert.equal(store.decided(current), 'settled', 'so the live current helper stops at its begin');
});

// The real helper (dispatch.cjs runDetached) in this process, its receipts kept by `Runs` (a DetachedRuns), its worker never launched.
// `team`: what replaces the team module's own functions.
function fencedHelper(t, Runs, title, team = {}) {
  const root = folder(t, 'agx-start-settle-helper-'), store = new Runs(root), id = randomUUID();
  const brief = path.join(root, 'brief.md'), bootstrap = path.join(root, 'bootstrap.json');
  fs.writeFileSync(brief, title);
  fs.writeFileSync(bootstrap, JSON.stringify({ pipeName: 'synthetic-pipe', projectId: 'synthetic', sessionKey: 'synthetic-key' }), { mode: 0o600 });
  const helper = loadWithStubs(require.resolve('../integration/dispatch.cjs'), (name, load) => {
    const file = name.replaceAll('\\', '/');
    if (file.endsWith('/features/team/team.cjs')) return { ...load(name), projectTeam: () => null, ...team };
    if (file.endsWith('/dispatch-outbox.cjs')) return { ...load(name), DetachedRuns: Runs };
    if (name === 'node:net') return { createServer: () => { const server = new EventEmitter(); server.listen = (_port, _host, done) => queueMicrotask(done);
      server.address = () => ({ port: 123 }); server.close = done => done(); return server; } };
    return load(name);
  });
  store.create({ id, source: 'dispatch', createdAt: Date.now(), fenced: true, argv: ['claude', '--role', 'review', '--title', title, '--model', 'sonnet',
    '--effort', 'high', '--permission', 'plan', '--cwd', root, '--brief', brief, '--out', path.join(root, 'answer.md')] });
  const events = [];
  return { store, id, events, run: () => helper.runDetached(store.file(id), {
    env: { ...dispatchEnvironment(), AGENTRIX_BOOTSTRAP: bootstrap }, labMeter: async event => { events.push(event); return true; },
    resolveExecutable: () => ({ file: 'synthetic-worker', args: [] }), launch: () => assert.fail('this helper launches no worker'),
  }) };
}

test('a helper that cannot tell whether it claimed its run does not begin it, and leaves no claim a settler would lose to', async t => {
  const h = fencedHelper(t, class extends DetachedRuns { decide(id, fate) { return fate === 'begun' ? null : super.decide(id, fate); } }, 'Synthetic unknown fate');
  assert.equal(await h.run(), 1);
  assert.deepEqual(h.events, [], 'no declaration, start or end reaches the app');
  assert.equal(h.store.read(h.id, { fresh: true }).settled, undefined, 'the run is left for a settler to end');
  assert.equal(h.store.decide(h.id, 'settled'), true);
});

test('a helper that fails before it begins a run a settler already decided writes no failed start over the settler\'s end', async t => {
  const h = fencedHelper(t, DetachedRuns, 'Synthetic early failure', { coordinationTeam: () => { throw new Error('Synthetic board unavailable'); } });
  assert.equal(h.store.decide(h.id, 'settled'), true, 'the settler decided, and has yet to write its end');
  assert.equal(await h.run(), 1);
  assert.deepEqual(h.events, [], 'no declaration, start or end reaches the app');
  const receipt = h.store.read(h.id, { fresh: true });
  assert.equal(receipt.startFailed, undefined, 'the settler writes the end');
  assert.equal(receipt.settled, undefined);
});

test('a settler\'s end written while the helper writes its pid is kept, and the helper sends nothing', async t => {
  let reads = null;
  // The settler decides and writes its end right after the helper read the receipt it adds its pid to (its second read).
  const settle = (runs, id) => {
    runs.decide(id, 'settled');
    const receipt = JSON.parse(fs.readFileSync(runs.file(id), 'utf8'));
    fs.writeFileSync(runs.file(id), JSON.stringify({ ...receipt, settled: true, exitCode: 1,
      startFailed: dispatch.dispatchEvent('start-failed', id, { code: 'timeout', message: 'Synthetic settler' }) }));
  };
  const h = fencedHelper(t, class extends DetachedRuns {
    read(id, options) { const value = super.read(id, options); if (reads !== null && ++reads === 2) settle(this, id); return value; }
  }, 'Synthetic raced pid');
  reads = 0;
  assert.equal(await h.run(), 1);
  assert.deepEqual(h.events, []);
  const receipt = h.store.read(h.id, { fresh: true });
  assert.equal(receipt.settled, true, 'the settler\'s end stays');
  assert.equal(receipt.helperPid, undefined, 'the helper\'s pid did not replace it');
});

test('a batch watch keeps watching a member whose receipt could not be read, and one let go early for another\'s decision', async t => {
  const h = nativeLead(t), a = randomUUID();
  await h.receipt(a, 0);
  h.reads.unreadable = 1;
  await h.batch([a]);
  assert.equal(h.checks.size, 1, 'a locked receipt is no proof that its member began');
  await h.store.update(a, { createdAt: Date.now() - WINDOW - 1000 });
  await h.check();
  assert.deepEqual(h.sent, [told([a, unbegun])]);
  assert.equal(h.checks.size, 0);

  // One member's decision goes at once; the other, never begun, still ends and wakes the lead.
  const lead = nativeLead(t), [c, d] = [randomUUID(), randomUUID()];
  await lead.receipt(c, 0, { admitted: true });
  await lead.receipt(d, 0);
  await lead.batch([c, d]);
  await lead.ended(c, { needsDecision: true });
  assert.equal(lead.sent.length, 1);
  assert.match(lead.sent[0], new RegExp(c));
  assert.equal(lead.checks.size, 1, 'the member not begun is still watched');
  await lead.store.update(d, { createdAt: Date.now() - WINDOW - 1000 });
  await lead.check();
  assert.deepEqual(lead.sent.slice(1), [told([d, unbegun])]);
  assert.equal(lead.checks.size, 0);
});

test('letting a pane\'s held ends go (a reconnect, a settled lead switch) keeps watching a member not begun, so it still wakes the lead', async t => {
  // A watch that holds no end is no held end: flushing the pane leaves it watching.
  const h = nativeLead(t), a = randomUUID();
  await h.receipt(a, 0);
  await h.batch([a]);
  await h.deps.flushRoleEnds(h.s.terminalId);
  assert.equal(h.checks.size, 1, 'the watch goes on');
  await h.store.update(a, { createdAt: Date.now() - WINDOW - 1000 });
  await h.check();
  assert.deepEqual(h.sent, [told([a, unbegun])]);

  // A decision held while the pane had no session goes with its batch once the pane is back: it names the member still
  // running, and that member, never begun, still ends and wakes the lead.
  const lead = nativeLead(t), [c, d] = [randomUUID(), randomUUID()];
  await lead.receipt(c, 0, { admitted: true });
  await lead.receipt(d, 0);
  await lead.batch([c, d]);
  lead.deps.sessions.delete(lead.s.terminalId);
  await lead.ended(c, { needsDecision: true });
  assert.deepEqual(lead.sent, [], 'nothing goes while the pane has no session');
  lead.deps.sessions.set(lead.s.terminalId, lead.s);
  await lead.deps.flushRoleEnds(lead.s.terminalId);
  assert.equal(lead.sent.length, 1);
  assert.match(lead.sent[0], new RegExp(`${c}[\\s\\S]*Still running in this batch: ${d}\\.`));
  assert.equal(lead.checks.size, 1, 'the member not begun is still watched');
  await lead.store.update(d, { createdAt: Date.now() - WINDOW - 1000 });
  await lead.check();
  assert.deepEqual(lead.sent.slice(1), [told([d, unbegun])]);
  assert.equal(lead.checks.size, 0);
});

test('a decision held while the pane had no session goes at the next look once it is back, and the member still running is watched', async t => {
  const lead = nativeLead(t), [c, d] = [randomUUID(), randomUUID()];
  lead.deps.dispatchRefused = assert.fail;
  await lead.receipt(c, 0, { admitted: true });
  await lead.receipt(d, 0);
  await lead.batch([c, d]);
  lead.deps.sessions.delete(lead.s.terminalId);
  await lead.ended(c, { needsDecision: true });
  lead.deps.sessions.set(lead.s.terminalId, lead.s);
  await lead.check();
  assert.equal(lead.sent.length, 1, 'a decision does not wait for the rest of its batch');
  assert.match(lead.sent[0], new RegExp(c));
  assert.equal(lead.checks.size, 1);
});

// A helper that began its run ('begun') and then was stopped at the admission limit or crashed told the app nothing: the launcher
// still settles it, sends its end once, and says why from the helper's own log, scrubbed, in one line of at most 300 characters.
test('a begun helper stopped or crashed before admission is reported once, with its scrubbed helper.log tail', async t => {
  const { readHelperLogTail } = require('../electron/features/agents/start-failure.cjs');
  const secret = 'sk-ant-api03-' + 'Q'.repeat(24), envKey = 'synthetic-env-secret-0123456789', home = os.userInfo().homedir;
  for (const [name, exits, code, how] of [['stopped', 'on-kill', 'timeout', 'signal SIGTERM'], ['crashed', true, 'helper-exit', 'exit 3']]) {
    const root = folder(t, 'agx-helper-log-'), artifacts = path.join(root, 'role'), bootstrap = path.join(root, 'runtime-a', 'pane.json');
    fs.mkdirSync(artifacts, { mode: 0o700 }); fs.mkdirSync(path.dirname(bootstrap), { mode: 0o700 });
    fs.writeFileSync(bootstrap, JSON.stringify({ pipeName: `agentrix-test-${randomUUID()}`, projectId: 'pane', sessionKey: randomUUID() }), { mode: 0o600 });
    const store = new DetachedRuns(root), log = path.join(artifacts, 'helper.log');
    let id;
    const result = await startDetached(['claude', '--detach', '--role', 'exec', '--title', 'Synthetic', '--model', 'sonnet', '--effort', 'high',
      '--permission', 'acceptEdits', '--cwd', root, '--brief', 'brief.md', '--out', 'answer.md', '--allow', 'src/**'], {
      store, timeout: 300, roleArtifacts: { folder: artifacts }, env: { AGENTRIX_BOOTSTRAP: bootstrap, ANTHROPIC_API_KEY: envKey },
      stdout: { write() {} }, onLaunched: () => {},
      launch: (_file, args) => {
        id = path.basename(args.at(-1), '.json');
        const child = new EventEmitter();
        child.unref = () => {};
        child.kill = () => { if (exits === 'on-kill') queueMicrotask(() => child.emit('exit', null, 'SIGTERM')); };
        queueMicrotask(async () => {
          await store.update(id, { helperPid: 4242, lease: { port: 1, token: randomUUID() } });
          assert.equal(store.decide(id, 'begun'), true, `${name}: the helper began its run`);
          fs.appendFileSync(log, Array.from({ length: 30 }, (_, i) => `line ${i}\x1b[31m red\x1b[0m`).join('\n')
            + `\nkey ${secret} sessionKey=abc123def456 controlCapability: cap-0123456789 at ${home}\nenv ${envKey}\n`);
          child.emit('spawn');
          if (exits === true) child.emit('exit', 3, null);
        });
        return child;
      },
    });
    assert.equal(result, 1, name);
    const receipt = store.read(id, { fresh: true }), frames = outboxFrames(bootstrap, id);
    assert.equal(receipt.helperLog, log, `${name}: the helper's output went to the role's helper.log`);
    assert.equal(receipt.settled, true, name);
    assert.equal(receipt.startFailed.code, code, name);
    assert.deepEqual(frames.map(frame => [frame.type, frame.reason]), [['dispatch-start', undefined], ['dispatch-end', 'unconfirmed']], `${name}: one end`);
    const { detail } = frames[1];
    assert.ok(detail.length <= 300 && !/[\r\n]/.test(detail) && detail.includes(how) && detail.includes('helper.log: env <secret>'), `${name}: ${detail}`);
    const tail = receipt.startFailed.helperLogTail, text = JSON.stringify([receipt, frames]);
    assert.equal(tail.length, 20, name); assert.deepEqual(receipt.helperLogTail, tail);
    assert.equal(tail[0], 'line 12 red', `${name}: escapes removed`);
    for (const plain of [secret, envKey, 'abc123def456', 'cap-0123456789', home]) assert.ok(!text.includes(plain), `${name}: ${plain} leaked`);
  }
  // A log read from its end drops the half line its window starts in, and keeps 4000 characters at most.
  const root = folder(t, 'agx-helper-tail-'), big = path.join(root, 'helper.log');
  fs.writeFileSync(big, 'x'.repeat(40000) + '\n' + 'y'.repeat(5000) + '\nlast\n', { mode: 0o600 });
  const tail = readHelperLogTail(big);
  assert.equal(tail.at(-1), 'last');
  assert.ok(tail.join('').length <= 4000 && !tail.some(value => value.startsWith('x')));
});

// A helper stuck before admission is stopped at the start window: its helper.log stage lines, kept in the failed start's tail
// (role_result's helperLogTail), end with the last stage it reached, so the hang is placed without guessing.
test('a helper stuck before admission ends its failed start with its stage lines, the last one where it hung', async t => {
  const root = folder(t, 'agx-helper-stage-'), artifacts = path.join(root, 'role'), log = path.join(artifacts, 'helper.log');
  const brief = path.join(root, 'brief.md'), gate = Promise.withResolvers();
  fs.mkdirSync(artifacts, { mode: 0o700 }); fs.writeFileSync(brief, 'Synthetic stuck start');
  // The real helper in this process: its admission write waits for the gate, as a helper whose event loop stalled would.
  const helper = loadWithStubs(require.resolve('../integration/dispatch.cjs'), (name, load) => {
    const file = name.replaceAll('\\', '/');
    if (file.endsWith('/features/team/team.cjs')) return { ...load(name), projectTeam: () => null };
    if (file.endsWith('/role-artifacts.cjs')) return { ...load(name), trackRoleProcess() {}, stampRoleArtifacts: async () => {} };
    if (file.endsWith('/dispatch-outbox.cjs')) return { ...load(name), DetachedRuns: class extends DetachedRuns {
      update(id, changes, guard) { return changes.admitted ? gate.promise.then(() => super.update(id, changes, guard)) : super.update(id, changes, guard); } } };
    if (name === 'node:net') return { createServer: () => { const server = new EventEmitter(); server.listen = (_port, _host, done) => queueMicrotask(done);
      server.address = () => ({ port: 123 }); server.close = done => done(); return server; } };
    return load(name);
  });
  const store = new DetachedRuns(root);
  let running, id;
  const code = await startDetached(['claude', '--detach', '--role', 'review', '--title', 'Synthetic', '--model', 'sonnet', '--effort', 'high',
    '--permission', 'plan', '--cwd', root, '--brief', brief, '--out', path.join(root, 'answer.md')], {
    store, timeout: 2000, roleArtifacts: { folder: artifacts }, env: dispatchEnvironment(), stdout: { write() {} },
    launch: (_file, args, options) => {
      id = path.basename(args.at(-1), '.json');
      const child = new EventEmitter();
      child.unref = () => {};
      child.kill = () => queueMicrotask(() => child.emit('exit', null, 'SIGTERM'));
      queueMicrotask(() => {
        child.emit('spawn');
        running = helper.runDetached(args.at(-1), { env: options.env, labMeter: async () => true,
          helperLog: { write: text => fs.appendFileSync(log, text) }, resolveExecutable: () => assert.fail('the stuck helper launches no worker') });
      });
      return child;
    },
  });
  const { startFailed, helperLogTail } = store.read(id, { fresh: true });
  gate.resolve(); await running;
  assert.equal(code, 1);
  assert.equal(startFailed.code, 'timeout');
  assert.deepEqual(helperLogTail, startFailed.helperLogTail);
  assert.deepEqual(helperLogTail.map(line => line.split(' ')[3]), ['start', 'prompt_built'], 'it hung after its prompt, at admission');
  assert.match(helperLogTail.at(-1), /^\[dispatch-stage\] \S+Z \+\d+ms prompt_built snapshotMs=\d+ dirty=0 briefBytes=\d+$/);
  assert.match(startFailed.message, /admission not confirmed within 2 s \(signal SIGTERM\) · helper\.log: \[dispatch-stage\] .* prompt_built/);
});
