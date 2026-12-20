const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { AgentCalls } = require('../electron/features/agents/agent-calls.cjs');
const { dispatchFrame } = require('../electron/features/agents/dispatch-events.cjs');
const { createDispatchIntake } = require('../electron/features/agents/dispatch-intake.cjs');
const { bindRoleConversation, leadRunRegistry } = require('../electron/features/agents/lead-runs.cjs');
const { createNativeHost } = require('../electron/features/native-session/host.cjs');
const { createRoleNotices } = require('../electron/features/terminal-events/role-notices.cjs');

const save = (file, data) => fs.writeFileSync(file, JSON.stringify(data), { mode: 0o600 });
const end = id => ({ id, type: 'dispatch-end', agent: 'claude', reason: 'exit', exitCode: 0 });

async function legacy(t, ...sizes) {
  const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-replay-')));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const cwd = fs.mkdtempSync(path.join(directory, 'project-')), project = { id: 'project', path: cwd, kind: 'local' };
  function session() {
    const bootstrapFile = path.join(fs.mkdtempSync(path.join(directory, 'runtime-')), 'pane.json'), sessionKey = randomUUID();
    save(bootstrapFile, { projectId: 'pane', projectPath: cwd, sessionKey });
    return { terminalId: 'pane', agent: 'codex', bootstrapFile, sessionKey, nativeStructured: true, nativeRuntimeSessionId: randomUUID() };
  }
  const first = session(), channel = bindRoleConversation(first.bootstrapFile, first.agent, 'thread');
  const rows = sizes.flatMap(size => {
    const batch = { id: randomUUID(), members: Array.from({ length: size }, () => randomUUID()).sort() };
    return batch.members.map(id => ({ id, batch, cwd, calledAt: 1 }));
  });
  await leadRunRegistry(first.bootstrapFile, directory, new Map(), Date.now).save(rows);
  const ids = rows.map(row => row.id), notices = path.join(directory, 'terminal-role-notices'), journal = path.join(notices, 'pane.json');
  fs.mkdirSync(notices, { mode: 0o700 });
  const nativeNotices = [...ids.slice(1), ...Array.from({ length: 513 - ids.length }, () => randomUUID())].map(id => id + ':end');
  save(journal, { version: 1, runs: [], notices: [], nativeNotices });
  const events = path.join(channel.root, 'events');
  function frame(id, name, event, seq, extra) {
    const folder = path.join(events, id);
    fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
    save(path.join(folder, name + '.json'), dispatchFrame(event, { projectId: 'pane', sessionKey: channel.key, seq, ...extra }));
  }
  async function interruptReply(...ids) {
    first.roleDeliveryId = channel.id;
    const deps = { directory, sessions: new Map([['pane', first]]), randomUUID, report: assert.ifError,
      routing: { seatsInfo: () => ({ conductor: true }) }, nativeSessions: { async send() { return { status: 'queued' }; } } };
    Object.assign(deps, createRoleNotices(deps), createNativeHost(deps));
    for (const id of ids) {
      await deps.roleEnded(first, project, end(id));
      deps.roleInputEvent(first, { type: 'turn.started', turnId: id, payload: { clientMessageId: id } });
      deps.roleInputEvent(first, { type: 'input.receipt', payload: { clientMessageId: id, status: 'delivered' } });
      deps.roleInputEvent(first, { type: 'item.delta', turnId: id, payload: { channel: 'text', text: 'OK' } });
    }
    return id => deps.roleInputEvent(first, { type: 'input.receipt', payload: { clientMessageId: id, status: 'rejected' } });
  }
  async function restart(expectedEnds = [], report = assert.ifError) {
    const s = session(), sent = [], ready = Promise.withResolvers(), pending = [], ends = [];
    s.calls = new AgentCalls({ local: false });
    const deps = { directory, sessions: new Map([['pane', s]]), randomUUID, bindRoleConversation, AgentCalls, broadcast() {},
      routing: { seatsInfo: () => ({ conductor: true }) }, report, dispatchRefused: assert.fail,
      readRoleReceipt: (_cwd, id) => ({ settled: true, ended: end(id) }),
      nativeSessions: { async send(_id, _runtime, msg) { sent.push(msg.text); return { status: 'consumed', clientMessageId: msg.clientMessageId }; } } };
    Object.assign(deps, createDispatchIntake(deps), createRoleNotices(deps), createNativeHost(deps));
    const { resumeRoleBatches, roleEnded } = deps;
    deps.resumeRoleBatches = (...args) => resumeRoleBatches(...args).then(ready.resolve, ready.reject);
    deps.roleEnded = (...args) => { ends.push(args[2].id); pending.push(roleEnded(...args)); };
    try {
      deps.roleInputEvent(s, { type: 'session.state', payload: { state: 'starting' } });
      deps.bindRoleDelivery(s, project, 'thread');
      assert.equal(s.roleDeliveryId, channel.id);
      await ready.promise;
      await Promise.all(pending);
      await s.calls.dispatchReplay();
      assert.deepEqual(ends, expectedEnds);
      return sent.map(text => ids.filter(id => text.includes(id)));
    } finally { deps.disposeDispatchInbox(); s.calls.dispose(); }
  }
  return { ids, frame, restart, interruptReply, journal, events, cwd, directory, ack: (id, seq = 2, extra) => frame(id, 'ack', { type: 'dispatch-ack', id }, seq, extra),
    receipts: () => ids.filter(id => fs.existsSync(path.join(notices, 'pane.batches', id + '.json'))),
    close: () => createRoleNotices({ directory, report: assert.ifError }).forgetRoleNotices('pane') };
}

test('a failed receipt write leaves verified deliveries known while the missing sibling is sent', async t => {
  const h = await legacy(t, 3), [first, second, missing] = h.ids, errors = [];
  h.close();
  for (const id of [first, second]) { h.ack(id); h.frame(id, 'delivered', end(id), 2); }
  const write = fs.writeFileSync, prefix = path.join(path.dirname(h.journal), 'pane.batches', first + '.json.');
  t.mock.method(fs, 'writeFileSync', (file, ...args) => {
    if (String(file).startsWith(prefix)) {
      fs.writeFileSync.mock.restore();
      throw Object.assign(new Error('denied'), { code: 'EACCES' });
    }
    return write(file, ...args);
  });
  assert.deepEqual([await h.restart([], error => errors.push(error.code)), errors, h.receipts()], [[[missing]], ['EACCES'], [second, missing]]);
  assert.deepEqual([await h.restart(), h.receipts()], [[], h.ids]);
});

test('recovering an interrupted reply before thread binding keeps the oldest of 512 journal keys', async t => {
  const h = await legacy(t, 1, 1), [answered] = h.ids;
  await h.interruptReply(answered);
  assert.deepEqual([await h.restart(), h.receipts(), await h.restart()], [[], h.ids, []]);
});

test('a migrated batch frees its journal slot without evicting a system notice or an end with no separate receipt', async t => {
  const h = await legacy(t, 1), [id] = h.ids, journal = JSON.parse(fs.readFileSync(h.journal, 'utf8'));
  const ordinary = [id + ':system', ...journal.nativeNotices.slice(1, -1)];
  save(h.journal, { ...journal, nativeNotices: [...ordinary, id + ':end'] });
  assert.deepEqual([await h.restart(), h.receipts()], [[], [id]]);
  const next = randomUUID();
  createRoleNotices({ directory: h.directory, report: assert.ifError }).markRoleNotice('pane', { id: next, kind: 'system' });
  assert.deepEqual(JSON.parse(fs.readFileSync(h.journal, 'utf8')).nativeNotices, [...ordinary, next + ':system']);
});

test('256 batches in another conversation before the first restore keep old deliveries and leave missing members due', async t => {
  const h = await legacy(t, 2), [missing, told] = h.ids;
  const notices = createRoleNotices({ directory: h.directory, report: assert.ifError });
  for (let i = 0; i < 256; i++) {
    const batch = randomUUID();
    for (const id of [randomUUID(), randomUUID()]) notices.markRoleNotice('pane', { kind: 'finished', id, batch });
  }
  assert.deepEqual([await h.restart(), h.receipts(), await h.restart()], [[[missing]], [missing, told], []]);
});

for (const reject of [false, true]) test(`two interrupted batches retain independent answers beside 512 journal keys (reject last=${reject})`, async t => {
  const h = await legacy(t, 1, 1, 1), [b, a, c] = h.ids, journal = JSON.parse(fs.readFileSync(h.journal, 'utf8'));
  journal.nativeNotices[1] = randomUUID() + ':end';
  save(h.journal, journal);
  const rejectInput = await h.interruptReply(b, c);
  if (reject) rejectInput(c);
  assert.deepEqual([journal.nativeNotices[0], await h.restart(), h.receipts(), await h.restart()], [a + ':end', reject ? [[c]] : [], h.ids, []]);
});

test('only the oldest key rolled off: migrate the signed delivery and journal-only members without taking a journal slot', async t => {
  const h = await legacy(t, 1, 1, 2), [first] = h.ids, prior = fs.readFileSync(h.journal, 'utf8');
  h.ack(first);
  h.frame(first, 'delivered', end(first), 2);
  assert.deepEqual([await h.restart(), h.receipts(), fs.readFileSync(h.journal, 'utf8') === prior], [[], h.ids, true]);
  fs.rmSync(h.events, { recursive: true });
  fs.unlinkSync(h.journal);
  assert.deepEqual(await h.restart(), []);
});

test('a legacy close removed the journal but resuming its thread keeps verified deliveries', async t => {
  const h = await legacy(t, 2, 1);
  h.close();
  for (const id of h.ids) { h.ack(id); h.frame(id, 'delivered', end(id), 2); }
  assert.deepEqual([await h.restart(), h.receipts(), fs.existsSync(h.journal)], [[], h.ids, false]);
});

test('an immediately consumed replay cannot evict the next legacy batch and is not sent on another restart', async t => {
  const h = await legacy(t, 1, 2, 1), [first] = h.ids;
  h.ack(first);
  assert.deepEqual([await h.restart(), h.receipts(), await h.restart()], [[[first]], h.ids, []]);
});

test('replaying an acknowledged end checks its siblings first and only a matching signed pair suppresses a member', async t => {
  const h = await legacy(t, 8), [pending, told, late, wrongKey, wrongPane, wrongRun, noAck, otherThread] = h.ids;
  h.close();
  const model = { model: 'opus', effort: 'high', fast: false };
  h.ack(pending);
  h.frame(pending, 'dispatch-declared', { type: 'dispatch-declared', id: pending, agent: 'claude', title: 'Task', role: '执行',
    cwd: h.cwd, worktree: h.cwd, requested: model, source: 'dispatch', helperPid: process.pid, at: 1 }, 1);
  h.frame(pending, 'dispatch-end', { ...end(pending), ...model, endedAt: 2, outputTokens: null, activeMs: null }, 2);
  for (const id of [told, late, wrongKey, wrongPane, noAck]) h.frame(id, 'delivered', end(id), 2, id === wrongPane ? { projectId: 'other' } : {});
  h.frame(wrongRun, 'delivered', end(told), 2);
  h.frame(otherThread, 'delivered', end(otherThread), 2, { sessionKey: randomUUID() });
  h.ack(otherThread);
  h.ack(told); h.ack(late, 1); h.ack(wrongKey, 2, { sessionKey: randomUUID() }); h.ack(wrongPane); h.ack(wrongRun);
  assert.deepEqual(await h.restart([pending]), [[pending, late, wrongKey, wrongPane, wrongRun, noAck, otherThread]]);
  assert.deepEqual(await h.restart(), []);
});
