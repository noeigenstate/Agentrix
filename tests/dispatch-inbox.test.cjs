require('./fixtures/team-isolation.cjs');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { randomUUID } = require('node:crypto');

test('cold recovery settles a clean direct answer without a lead wake, so the next restart never recreates its card', async t => {
  const { createDispatchIntake } = require('../electron/features/agents/dispatch-intake.cjs');
  const { createRoleNotices } = require('../electron/features/terminal-events/role-notices.cjs');
  const { DispatchInbox } = require('../electron/features/agents/dispatch-inbox.cjs');
  const { DispatchOutbox } = require('../integration/dispatch-outbox.cjs');
  const { AgentCalls } = require('../electron/features/agents/agent-calls.cjs');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-direct-answer-')), id = randomUUID(), cards = [];
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const channel = { projectId: 'pane', directory: path.join(root, 'events'), sessionKey: randomUUID(), recover: true };
  const outbox = new DispatchOutbox({ ...channel, id }), prior = new DispatchInbox({ ...channel, apply() {} });
  const model = { model: 'opus', effort: 'high', fast: false };
  outbox.append({ type: 'dispatch-declared', id, helperPid: process.pid, agent: 'claude', role: '执行', title: 'Task',
    cwd: root, worktree: root, requested: model, source: 'dispatch', at: 1000, toOwner: true });
  outbox.append({ type: 'dispatch-end', id, ...model, reason: 'exit', exitCode: 0, endedAt: 1001, outputTokens: null, activeMs: null });
  await prior.sweep();
  prior.dispose();
  async function restart() {
    const calls = new AgentCalls({ local: false });
    const session = { calls, terminalId: 'pane', agent: 'claude', bootstrapFile: path.join(root, 'pane.json'), sessionKey: randomUUID() };
    const host = { directory: root, bindRoleConversation: () => ({ root, key: channel.sessionKey }),
      report: assert.ifError, roleEnded: assert.fail, broadcast() {}, roomHost: { isOwnerRun: () => false, isPassThrough: () => true,
        observe(_project, _session, _call, event) { if (event.type === 'dispatch-end') cards.push(event.id); } } };
    Object.assign(host, createDispatchIntake(host), createRoleNotices(host));
    host.bindRoleDelivery(session, { id: 'project', kind: 'local' }, 'thread');
    try { await calls.dispatchReplay(); }
    finally { await host.disposeDispatchInbox(); calls.dispose(); }
  }
  await restart();
  assert.ok(fs.existsSync(path.join(channel.directory, id, 'delivered.json')));
  await restart();
  assert.deepEqual(cards, [id]);
});

test('a restarted local inbox reclaims the registered helper and delivers its following end exactly once', async t => {
  const { DispatchInbox } = require('../electron/features/agents/dispatch-inbox.cjs');
  const { DispatchOutbox } = require('../integration/dispatch-outbox.cjs');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-reclaim-')), id = randomUUID(), delivered = [];
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const channel = { directory, projectId: 'pane', sessionKey: randomUUID(), recover: true };
  const helper = new DispatchOutbox({ ...channel, id }), first = new DispatchInbox({ ...channel, apply() {} });
  helper.append({ type: 'dispatch-declared', id, helperPid: process.pid, agent: 'claude', role: '执行', title: 'Task',
    cwd: directory, worktree: directory, requested: { model: 'opus', effort: 'high', fast: false }, source: 'dispatch', at: Date.now() });
  await first.sweep();
  first.dispose();
  let received = false;
  const second = new DispatchInbox({ ...channel, received: () => received, apply: frame => delivered.push(frame.type) });
  t.after(() => second.dispose());
  await second.sweep();
  assert.deepEqual(delivered, ['dispatch-declared']);
  const end = helper.append({ type: 'dispatch-end', id, model: 'opus', effort: 'high', fast: false, reason: 'exit', exitCode: 0,
    endedAt: Date.now(), outputTokens: null, activeMs: null });
  await second.accept(end);
  received = true;
  await second.sweep();
  assert.deepEqual(delivered, ['dispatch-declared', 'dispatch-end']);
  second.dispose();
  const third = new DispatchInbox({ ...channel, apply: assert.fail });
  t.after(() => third.dispose());
  await third.sweep();
  assert.equal((await third.accept(end)).seq, end.seq);
});

test('a targeted sweep replays only its run and leaves other runs for the periodic sweep', async t => {
  const { DispatchInbox } = require('../electron/features/agents/dispatch-inbox.cjs');
  const { DispatchOutbox } = require('../integration/dispatch-outbox.cjs');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-inbox-target-')), applied = [];
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const projectId = 'terminal', sessionKey = 'test-key', ids = [randomUUID(), randomUUID()];
  for (const id of ids) {
    const outbox = new DispatchOutbox({ directory: root, id, projectId, sessionKey });
    outbox.append({ type: 'dispatch-declared', id, helperPid: process.pid, agent: 'claude', role: '执行', title: 'Task',
      cwd: root, worktree: root, requested: { model: 'opus', effort: 'high', fast: false }, source: 'dispatch', at: 1000 });
  }
  const inbox = new DispatchInbox({ directory: root, projectId, sessionKey, apply: event => applied.push(event.id) });
  t.after(() => inbox.dispose());
  await inbox.sweep(ids[0]);
  assert.deepEqual(applied, [ids[0]]);
  await inbox.sweep();
  assert.deepEqual(applied, ids);
});

for (const journaled of [true, false]) test(journaled
  ? 'recovery retires an acknowledged end journaled just before a crash without reapplying its declaration'
  : 'an acknowledged end still awaiting room verification remains available on the next sweep', async t => {
  const { DispatchInbox } = require('../electron/features/agents/dispatch-inbox.cjs');
  const { DispatchOutbox } = require('../integration/dispatch-outbox.cjs');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-answered-')), id = randomUUID(), applied = [];
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const spec = { directory, projectId: 'pane', sessionKey: randomUUID(), recover: true }, model = { model: 'opus', effort: 'high', fast: false };
  const box = new DispatchOutbox({ ...spec, id }), first = new DispatchInbox({ ...spec, apply() {} });
  box.append({ type: 'dispatch-declared', id, helperPid: 1, agent: 'claude', role: '执行', title: 'Task',
    cwd: directory, worktree: directory, requested: model, source: 'dispatch', at: 1000 });
  box.append({ type: 'dispatch-end', id, ...model, reason: 'exit', exitCode: 0, endedAt: 1001, outputTokens: null, activeMs: null });
  await first.sweep();
  first.dispose();
  let received = journaled, ends = 0;
  const next = new DispatchInbox({ ...spec, received: run => run === id && received, apply(event) {
    applied.push(event.type);
    if (event.type === 'dispatch-end') {
      if (++ends === 1) return DispatchInbox.RETRY;
      received = true;
    }
  } });
  t.after(() => next.dispose());
  await next.sweep();
  await next.sweep();
  assert.deepEqual([journaled ? applied : ends, fs.existsSync(path.join(directory, id, 'delivered.json'))], [journaled ? [] : 2, true]);
});

test('replayed SSH wakes apply the lost end once and send a signed cumulative acknowledgment to the same channel', async t => {
  const { DispatchInbox } = require('../electron/features/agents/dispatch-inbox.cjs');
  const { dispatchFrame, verifyDispatchFrame } = require('../electron/features/agents/dispatch-events.cjs');
  const sessionKey = 'test-key', projectId = 'terminal', id = randomUUID(), applied = [], acks = [];
  const inbox = new DispatchInbox({ projectId, sessionKey, apply: event => applied.push(event.seq) });
  t.after(() => inbox.dispose());
  const declare = dispatchFrame({ type: 'dispatch-declared', id, helperPid: process.pid, agent: 'claude', role: '执行', title: 'Task',
    cwd: '/remote/repo', worktree: '/remote/repo', requested: { model: 'opus', effort: 'high', fast: false }, source: 'dispatch', at: 1000 },
  { projectId, sessionKey, seq: 1 });
  const end = dispatchFrame({ type: 'dispatch-end', id, model: 'opus', effort: 'high', fast: false, reason: 'exit', exitCode: 0, endedAt: 1001,
    outputTokens: null, activeMs: null },
  { projectId, sessionKey, seq: 2 });
  const acknowledge = ack => { assert.equal(ack.type, 'dispatch-ack'); assert.equal(verifyDispatchFrame(ack, sessionKey), true); acks.push(ack.seq); };
  await inbox.accept(declare, acknowledge);
  assert.deepEqual(applied, [1]);
  assert.deepEqual(acks, [1]);
  assert.equal((await inbox.accept(end, () => { throw new Error('lost ack'); })).accepted, false);
  await inbox.accept(end, acknowledge);
  await inbox.accept(end, acknowledge);
  assert.deepEqual(applied, [1, 2]);
  assert.deepEqual(acks, [1, 2, 2]);
});

test('an unadmittable frame is counted once across wakes and sweeps and logged once per run and code', async t => {
  const { DispatchInbox } = require('../electron/features/agents/dispatch-inbox.cjs');
  const { DispatchOutbox } = require('../integration/dispatch-outbox.cjs');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-inbox-refused-')), logs = [];
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const id = randomUUID(), outbox = new DispatchOutbox({ directory: root, id, projectId: 'terminal', sessionKey: 'old-key' });
  const frame = outbox.append({ type: 'dispatch-declared', id, helperPid: process.pid, agent: 'claude', role: '执行', title: 'Synthetic old run',
    cwd: root, worktree: root, requested: { model: 'synthetic-model', effort: 'high', fast: false }, source: 'dispatch', at: 1000 });
  const inbox = new DispatchInbox({ directory: root, projectId: 'terminal', sessionKey: 'new-key',
    apply: () => assert.fail('an old unknown run is never admitted'), refused: value => logs.push(value) });
  t.after(() => inbox.dispose());
  await inbox.accept(frame); await inbox.sweep(); await inbox.sweep();
  assert.equal(logs.length, 1);
  assert.equal(logs[0].code, 'dispatch.session_mismatch');
  assert.equal(inbox.refusalCounts.get(`${id}:dispatch.session_mismatch`), 1);
  await inbox.accept({ ...frame, seq: 2 });
  assert.equal(logs.length, 1, 'another sequence of the same run and code never logs again');
  assert.equal(inbox.refusalCounts.get(`${id}:dispatch.session_mismatch`), 2);
});

test('disposing one terminal inbox removes only its own outbox directory', async t => {
  const { createDispatchIntake } = require('../electron/features/agents/dispatch-intake.cjs');
  const { dispatchDirectory } = require('../electron/features/agents/dispatch-events.cjs');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-inbox-dispose-'));
  const intake = createDispatchIntake({});
  t.after(async () => { await intake.disposeDispatchInbox(); fs.rmSync(root, { recursive: true, force: true }); });
  const first = { terminalId: 'first', sessionKey: 'first-key', bootstrapFile: path.join(root, 'first.json') };
  const second = { terminalId: 'second', sessionKey: 'second-key', bootstrapFile: path.join(root, 'second.json') };
  for (const session of [first, second]) {
    intake.bindDispatchInbox(session, { id: 'project', kind: 'local' });
    fs.mkdirSync(dispatchDirectory(session.bootstrapFile), { recursive: true });
    fs.writeFileSync(path.join(dispatchDirectory(session.bootstrapFile), 'marker'), 'synthetic');
  }
  await intake.disposeDispatchInbox('first');
  assert.equal(fs.existsSync(dispatchDirectory(first.bootstrapFile)), false);
  assert.equal(fs.readFileSync(path.join(dispatchDirectory(second.bootstrapFile), 'marker'), 'utf8'), 'synthetic');
  const linkedRuntime = path.join(root, 'linked-runtime'), external = path.join(root, 'external');
  fs.mkdirSync(linkedRuntime); fs.mkdirSync(path.join(external, 'linked.json'), { recursive: true });
  fs.writeFileSync(path.join(external, 'linked.json', 'marker'), 'kept');
  try { fs.symlinkSync(external, path.join(linkedRuntime, 'dispatch-outbox'), process.platform === 'win32' ? 'junction' : 'dir'); }
  catch (error) { if (['EPERM', 'EACCES', 'ENOTSUP'].includes(error.code)) return; throw error; }
  intake.bindDispatchInbox({ terminalId: 'linked', sessionKey: 'synthetic-key', bootstrapFile: path.join(linkedRuntime, 'linked.json') }, { kind: 'local' });
  await intake.disposeDispatchInbox('linked');
  assert.equal(fs.readFileSync(path.join(external, 'linked.json', 'marker'), 'utf8'), 'kept', 'cleanup cannot traverse a linked outbox parent');
});

test('any order, duplication or loss of wake-ups applies each event once in seq order; a forged MAC or an unknown key is refused with its code', async t => {
  const { DispatchInbox } = require('../electron/features/agents/dispatch-inbox.cjs');
  const { DispatchOutbox } = require('../integration/dispatch-outbox.cjs');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-inbox-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  // Every permutation of five events, plus duplicated wakes and the empty-wake case.
  function* orders(values) {
    if (!values.length) return yield [];
    for (const value of values) for (const rest of orders(values.filter(item => item !== value))) yield [value, ...rest];
  }
  for (const order of [[], ...orders([0, 1, 2, 3, 4])]) {
    const id = randomUUID(), applied = [], refused = [];
    const outbox = new DispatchOutbox({ directory: root, id, projectId: 'terminal', sessionKey: 'synthetic-admission-key' });
    const frames = [
      { type: 'dispatch-declared', id, helperPid: process.pid, agent: 'claude', role: '执行', title: 'Synthetic task', cwd: root, worktree: root,
        requested: { model: 'synthetic-model', effort: 'high', fast: false }, source: 'dispatch', parentId: null, at: 1000 },
      { type: 'dispatch-start', id, agent: 'claude', role: '执行', title: 'Synthetic task', cwd: root, brief: '/brief', out: '/out',
        model: 'synthetic-model', effort: 'high', fast: false, sessionId: 'synthetic-session', startedAt: 1001 },
      { type: 'dispatch-rate', id, outputTokens: 1, activeMs: 10 },
      { type: 'dispatch-rate', id, outputTokens: 2, activeMs: 20 },
      { type: 'dispatch-end', id, model: 'synthetic-model', effort: 'high', fast: false, reason: 'exit', exitCode: 0,
        outputTokens: 2, activeMs: 20, endedAt: 1002 },
    ].map(event => outbox.append(event));
    const inbox = new DispatchInbox({ directory: root, projectId: 'terminal', sessionKey: 'synthetic-admission-key',
      apply: event => { applied.push(event.seq); return true; }, refused: value => refused.push(value.code) });
    try {
      assert.equal((await inbox.accept({ ...frames[0], mac: '0'.repeat(64) })).code, 'dispatch.invalid_event');
      assert.equal((await inbox.accept({ ...frames[0], keyId: '0'.repeat(64) })).code, 'dispatch.session_mismatch');
      for (const index of order) { await inbox.accept(frames[index]); await inbox.accept(frames[index]); }
      await inbox.sweep(); await inbox.sweep();
      assert.deepEqual(applied, [1, 2, 3, 4, 5], JSON.stringify(order));
      assert.deepEqual(refused, ['dispatch.invalid_event', 'dispatch.session_mismatch']);
      assert.equal(outbox.acknowledged(), 5);
      assert.deepEqual(outbox.pending(), []);
    } finally { inbox.dispose(); }
  }
});

test('the inbox refuses traversal, linked files, malformed events and conflicting sequences without acknowledging them', async t => {
  const { DispatchInbox } = require('../electron/features/agents/dispatch-inbox.cjs');
  const { dispatchFrame } = require('../electron/features/agents/dispatch-events.cjs');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-inbox-invalid-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  let applied = 0;
  const inbox = new DispatchInbox({ directory: root, projectId: 'terminal', sessionKey: 'synthetic-key', apply: () => applied++ });
  t.after(() => inbox.dispose());
  const event = { type: 'dispatch-rate', id: randomUUID(), outputTokens: 1, activeMs: 1 };
  const frame = dispatchFrame(event, { projectId: 'terminal', sessionKey: 'synthetic-key', seq: 2 });
  assert.equal((await inbox.accept({ ...frame, id: '../escape' })).code, 'dispatch.invalid_event');
  assert.equal((await inbox.accept(frame)).accepted, true);
  const conflict = dispatchFrame({ ...event, outputTokens: 2 }, { projectId: 'terminal', sessionKey: 'synthetic-key', seq: 2 });
  assert.equal((await inbox.accept(conflict)).code, 'dispatch.invalid_event');
  assert.equal((await inbox.accept(dispatchFrame({ ...event, outputTokens: -1 }, { projectId: 'terminal', sessionKey: 'synthetic-key', seq: 1 }))).code, 'dispatch.invalid_event');
  assert.equal(applied, 0);
  assert.equal(fs.existsSync(path.join(root, event.id, 'ack.json')), false);
  const link = path.join(root, randomUUID());
  try { fs.symlinkSync(root, link, process.platform === 'win32' ? 'junction' : 'dir'); }
  catch (error) { if (!['EPERM', 'EACCES', 'ENOTSUP'].includes(error.code)) throw error; return; }
  await inbox.sweep();
  assert.equal(applied, 0);
});

test('main intake sweeps a registered local outbox after sixty seconds with no wake and acknowledges without repeating accounting', async t => {
  const { createDispatchIntake } = require('../electron/features/agents/dispatch-intake.cjs');
  const { dispatchDirectory } = require('../electron/features/agents/dispatch-events.cjs');
  const { DispatchOutbox } = require('../integration/dispatch-outbox.cjs');
  const { AgentCalls } = require('../electron/features/agents/agent-calls.cjs');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-inbox-sweep-'));
  const calls = new AgentCalls({ local: false });
  t.mock.timers.enable({ apis: ['setInterval'] });
  let broadcast, changes = 0;
  const delivered = new Promise(resolve => { broadcast = resolve; });
  const intake = createDispatchIntake({ callsOf: () => calls, broadcast: () => { changes++; broadcast(); }, rememberClaudeSource() {}, send() {} });
  const session = { terminalId: 'terminal', sessionKey: 'synthetic-key', bootstrapFile: path.join(root, 'bootstrap.json') };
  const inbox = intake.bindDispatchInbox(session, { id: 'project', kind: 'local' });
  t.after(async () => { await intake.disposeDispatchInbox(); await inbox.work; calls.dispose(); fs.rmSync(root, { recursive: true, force: true }); });
  const id = randomUUID(), outbox = new DispatchOutbox({ directory: dispatchDirectory(session.bootstrapFile), id,
    projectId: session.terminalId, sessionKey: session.sessionKey });
  outbox.append({ type: 'dispatch-declared', id, helperPid: process.pid, agent: 'claude', role: '执行', title: 'Synthetic sweep', cwd: root, worktree: root,
    requested: { model: 'synthetic-model', effort: 'high', fast: false }, source: 'dispatch', at: Date.now() });
  t.mock.timers.tick(59999); assert.deepEqual(calls.snapshot(), []);
  t.mock.timers.tick(1);
  let timeout;
  try { await Promise.race([delivered, new Promise((_, reject) => { timeout = setTimeout(() => reject(new Error('The sixty-second sweep did not publish')), 1500); })]); }
  finally { clearTimeout(timeout); }
  await inbox.work; assert.equal(calls.snapshot()[0].items[0].state, 'starting');
  assert.equal(outbox.acknowledged(), 1); assert.equal(changes, 1);
  await inbox.sweep(); assert.equal(changes, 1); assert.deepEqual(outbox.pending(), []);
});

test('a signed event that fails its checks never holds back the run: a bad optional field is dropped, a bad event is skipped with a record, and the end always arrives', async t => {
  const { DispatchInbox } = require('../electron/features/agents/dispatch-inbox.cjs');
  const { DispatchOutbox } = require('../integration/dispatch-outbox.cjs');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-inbox-skip-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const id = randomUUID(), applied = [], refused = [];
  const outbox = new DispatchOutbox({ directory: root, id, projectId: 'terminal', sessionKey: 'synthetic-key' });
  [
    { type: 'dispatch-declared', id, helperPid: process.pid, agent: 'claude', role: '执行', title: 'Synthetic task', cwd: root, worktree: root,
      requested: { model: 'synthetic-model', effort: 'high', fast: false }, source: 'dispatch', at: 1000 },
    { type: 'dispatch-start', id, agent: 'claude', role: '执行', title: 'Synthetic task', cwd: root, brief: '/brief', out: '/out',
      model: 'synthetic-model', effort: 'high', fast: false, sessionId: 'synthetic-session', startedAt: 1001, taskId: 'not-a-task-id' },
    { type: 'dispatch-rate', id, outputTokens: -1, activeMs: 10 },
    { type: 'dispatch-rate', id, outputTokens: 2, activeMs: 20 },
    { type: 'dispatch-end', id, model: 'synthetic-model', effort: 'high', fast: false, reason: 'no-such-reason', exitCode: 0,
      outputTokens: 2, activeMs: 20, endedAt: 1002, detail: 'x'.repeat(301) },
  ].forEach(event => outbox.append(event));
  const inbox = new DispatchInbox({ directory: root, projectId: 'terminal', sessionKey: 'synthetic-key',
    apply: event => { applied.push(event); return true; }, refused: value => refused.push(value.code) });
  t.after(() => inbox.dispose());
  await inbox.sweep();
  assert.deepEqual(applied.map(event => event.seq), [1, 2, 4, 5], 'only the event with a broken required field is skipped');
  assert.equal(applied[1].type, 'dispatch-start');
  assert.equal('taskId' in applied[1], false, 'the untrusted task id is dropped, the start kept');
  const end = applied[3];
  assert.equal(end.type, 'dispatch-end');
  assert.equal(end.reason, 'error', 'an unreadable end reason still ends the run');
  assert.equal(end.exitCode, 0);
  assert.equal('detail' in end, false);
  assert.deepEqual(refused, ['dispatch.invalid_event'], 'the refusals are recorded');
  assert.equal(outbox.acknowledged(), 5);
  assert.deepEqual(outbox.pending(), []);
});

test('a run that ended and was delivered leaves the inbox state, its folder is skipped by the sweep, and a late frame still finds it', async t => {
  const { DispatchInbox } = require('../electron/features/agents/dispatch-inbox.cjs');
  const { DispatchOutbox } = require('../integration/dispatch-outbox.cjs');
  const fsp = require('node:fs/promises');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-inbox-settled-')), id = randomUUID(), applied = [];
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const channel = { directory: root, projectId: 'pane', sessionKey: 'synthetic-key', recover: true };
  const outbox = new DispatchOutbox({ ...channel, id });
  outbox.append({ type: 'dispatch-declared', id, helperPid: process.pid, agent: 'claude', role: '执行', title: 'Task',
    cwd: root, worktree: root, requested: { model: 'opus', effort: 'high', fast: false }, source: 'dispatch', at: 1000 });
  const end = outbox.append({ type: 'dispatch-end', id, model: 'opus', effort: 'high', fast: false, reason: 'exit', exitCode: 0,
    endedAt: 1001, outputTokens: null, activeMs: null });
  const inbox = new DispatchInbox({ ...channel, received: () => true, apply: event => applied.push(event.type) });
  t.after(() => inbox.dispose());
  await inbox.sweep();
  assert.deepEqual(applied, ['dispatch-declared', 'dispatch-end']);
  assert.equal(fs.existsSync(path.join(root, id, 'delivered.json')), true);
  assert.deepEqual([inbox.runs.size, [...inbox.settled.keys()]], [0, [id]]);
  const reads = [];
  for (const name of ['lstat', 'readdir', 'open']) t.mock.method(fsp, name, function (...args) { reads.push(String(args[0])); return this[name].mock.original.apply(this, args); });
  await inbox.sweep();
  assert.deepEqual(reads.filter(file => file.includes(id)), [], 'the periodic sweep reads nothing of a settled run');
  assert.equal((await inbox.accept(end)).seq, end.seq, 'a repeated end is acknowledged as before');
  assert.deepEqual(applied, ['dispatch-declared', 'dispatch-end']);
  fs.rmSync(path.join(root, id), { recursive: true });
  await inbox.sweep();
  assert.deepEqual([inbox.runs.size, inbox.settled.size], [1, 0], 'a settled entry goes with its folder');
});

// Folders as an ended run leaves them, told to the pane or not, last changed `days` ago.
async function endedRuns(t, states) {
  const { DispatchInbox } = require('../electron/features/agents/dispatch-inbox.cjs');
  const { DispatchOutbox } = require('../integration/dispatch-outbox.cjs');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-inbox-old-')), model = { model: 'opus', effort: 'high', fast: false }, told = new Set(), runs = {};
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const channel = { directory: root, projectId: 'pane', sessionKey: 'synthetic-key', recover: true };
  for (const [name, { received }] of Object.entries(states)) {
    const id = randomUUID(), outbox = new DispatchOutbox({ ...channel, id });
    const frames = [outbox.append({ type: 'dispatch-declared', id, helperPid: 1, agent: 'claude', role: '执行', title: 'Task', cwd: root, worktree: root,
      requested: model, source: 'dispatch', at: 1000 }),
    outbox.append({ type: 'dispatch-end', id, ...model, reason: 'exit', exitCode: 0, endedAt: 1001, outputTokens: null, activeMs: null })];
    runs[name] = { id, frames, folder: path.join(root, id) };
    if (received) told.add(id);
  }
  const first = new DispatchInbox({ ...channel, received: id => told.has(id), apply() {} });
  await first.sweep();
  first.dispose();
  for (const [name, { days }] of Object.entries(states)) {
    const at = new Date(Date.now() - days * 86400000);
    fs.utimesSync(runs[name].folder, at, at);
  }
  const open = (options = {}) => {
    const inbox = new DispatchInbox({ ...channel, received: id => told.has(id), apply: assert.fail, ...options });
    t.after(() => inbox.dispose());
    return inbox;
  };
  return { root, runs, told, open };
}

test('a run delivered over seven days ago loses its folder, a recent or undelivered one keeps it, and no later inbox tells an end again', async t => {
  const { runs, told, open } = await endedRuns(t, { old: { received: true, days: 8 }, recent: { received: true, days: 6 }, untold: { received: false, days: 30 } });
  const applied = [], apply = event => { applied.push([event.id, event.type]); }, refused = [];
  const kept = () => Object.keys(runs).filter(name => fs.existsSync(runs[name].folder));
  const second = open({ apply, refused: value => refused.push(value.code) });
  await second.sweep();
  await second.prune();
  assert.deepEqual(kept(), ['recent', 'untold']);
  const untold = [[runs.untold.id, 'dispatch-declared'], [runs.untold.id, 'dispatch-end']];
  assert.deepEqual(applied, untold, 'only the end the pane was never told is replayed');
  for (const frame of runs.old.frames) assert.equal((await second.accept(frame)).code, 'dispatch.late_after_end');
  assert.equal((await second.accept(runs.recent.frames[1])).seq, 2, 'a repeated frame of a kept run is acknowledged from its signed files');
  second.dispose();
  told.add(runs.untold.id);
  const third = open({ apply });
  await third.sweep();
  await third.prune();
  for (const { frames } of Object.values(runs)) for (const frame of frames) await third.accept(frame);
  assert.deepEqual([applied, kept(), refused], [untold, ['recent', 'untold'], ['dispatch.late_after_end']]);
});

test('the first sweep opens no file of a run the pane was told of', async t => {
  const { runs, open } = await endedRuns(t, { recent: { received: true, days: 1 } });
  const opened = t.mock.method(require('node:fs/promises'), 'open');
  const inbox = open();
  await inbox.sweep();
  assert.deepEqual([opened.mock.callCount(), [...inbox.settled.keys()], inbox.runs.size], [0, [runs.recent.id], 0]);
});

test('a delivered folder stays while it is the only proof, holds a waiting event, is not signed as delivered or is a link', async t => {
  const old = { received: true, days: 8 };
  const { root, runs, told, open } = await endedRuns(t, { proof: old, waiting: old, forged: old, linked: old });
  const age = folder => fs.utimesSync(folder, new Date(0), new Date(0));
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-inbox-outside-'));
  t.after(() => fs.rmSync(outside, { recursive: true, force: true }));
  fs.cpSync(runs.linked.folder, path.join(outside, 'run'), { recursive: true });
  fs.rmSync(runs.linked.folder, { recursive: true });
  fs.symlinkSync(path.join(outside, 'run'), runs.linked.folder, 'junction');
  age(path.join(outside, 'run'));
  fs.writeFileSync(path.join(runs.forged.folder, 'delivered.json'), '{}');
  age(runs.forged.folder);
  told.delete(runs.proof.id);
  const inbox = open();
  // The pane had lost its own receipt and takes the inbox's word (role-notices restoreBatchNotices).
  assert.equal(await inbox.enqueue(() => inbox.scan(runs.proof.id, true)), true);
  told.add(runs.proof.id);
  await inbox.sweep();
  fs.writeFileSync(path.join(runs.waiting.folder, '3.json'), '{}');
  age(runs.waiting.folder);
  await inbox.prune();
  for (const { folder } of Object.values(runs)) assert.ok(fs.existsSync(path.join(folder, 'delivered.json')));
  assert.equal(fs.readdirSync(root).length, 4);
});

test('the helper takes a sequence only once its frame is on disk, so the inbox never waits for a missing one', async t => {
  const { DispatchInbox } = require('../electron/features/agents/dispatch-inbox.cjs');
  const { DispatchOutbox } = require('../integration/dispatch-outbox.cjs');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-inbox-gapless-')), id = randomUUID(), applied = [];
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const outbox = new DispatchOutbox({ directory: root, id, projectId: 'terminal', sessionKey: 'synthetic-key' });
  const declared = { type: 'dispatch-declared', id, helperPid: process.pid, agent: 'claude', role: '执行', title: 'Task',
    cwd: root, worktree: root, requested: { model: 'opus', effort: 'high', fast: false }, source: 'dispatch', at: 1000 };
  fs.mkdirSync(path.join(root, id, '1.json'));
  assert.throws(() => outbox.append(declared), 'a frame that cannot be published fails its append');
  fs.rmdirSync(path.join(root, id, '1.json'));
  const frames = [outbox.append(declared), outbox.append({ type: 'dispatch-end', id, model: 'opus', effort: 'high', fast: false,
    reason: 'exit', exitCode: 0, endedAt: 1001, outputTokens: null, activeMs: null })];
  assert.deepEqual(frames.map(frame => frame.seq), [1, 2]);
  const inbox = new DispatchInbox({ directory: root, projectId: 'terminal', sessionKey: 'synthetic-key', apply: event => applied.push(event.seq) });
  t.after(() => inbox.dispose());
  await inbox.sweep();
  assert.deepEqual(applied, [1, 2]);
  assert.deepEqual(outbox.pending(), []);
});

test('the ends held for a removed terminal are never told to a session that later takes its place', async t => {
  const { createDispatchIntake } = require('../electron/features/agents/dispatch-intake.cjs');
  const { AgentCalls } = require('../electron/features/agents/agent-calls.cjs');
  const calls = new AgentCalls({ local: false }), told = [], sessions = new Map();
  t.after(() => calls.dispose());
  const intake = createDispatchIntake({ sessions, callsOf: () => calls, roleEnded: (s, project, event) => told.push(event.id),
    broadcast() {}, send() {}, rememberClaudeSource() {}, report: error => { throw error; } });
  t.after(() => intake.disposeDispatchInbox());
  const project = { id: 'project', kind: 'ssh' }, id = randomUUID();
  const lead = { terminalId: 'terminal', sessionKey: 'synthetic-key', agent: 'claude', remoteConnection: { exited: true, onExit() {} } };
  intake.acceptDispatchEvent(lead, project, { type: 'dispatch-declared', id, projectId: 'terminal', sessionKey: 'synthetic-key',
    helperPid: 7, agent: 'claude', role: '执行', title: 'Task', cwd: '/srv/project', worktree: '/srv/project',
    requested: { model: 'opus', effort: 'high', fast: false }, source: 'dispatch', at: 1000 });
  assert.equal(calls.byId(`dispatch:${id}`).done, true, 'the run ended with its channel');
  await intake.disposeDispatchInbox('terminal');
  const next = { terminalId: 'terminal', sessionKey: 'next-key', agent: 'claude', nativeStructured: true, nativeRuntimeSessionId: 'next' };
  sessions.set('terminal', next);
  intake.bindDispatchInbox(next, project);
  await new Promise(queueMicrotask);
  assert.deepEqual(told, []);
});
