require('./fixtures/team-isolation.cjs');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { createRoleNotices } = require('../electron/features/terminal-events/role-notices.cjs');
const { createRoleWaits } = require('../electron/features/role-waits/index.cjs');
const { createNativeHost } = require('../electron/features/native-session/host.cjs');
const { createDispatchIntake } = require('../electron/features/agents/dispatch-intake.cjs');
const { AgentCalls } = require('../electron/features/agents/agent-calls.cjs');

const minute = 60_000;
const project = { id: 'project', kind: 'local', path: '/project' };
const roles = [{ id: 'inspector', fresh: true, enabled: true }, { id: 'builder', fresh: false, enabled: true }];
const route = { model: 'test', effort: null, fast: null };
const wait = (minutes, patch) => ({ id: randomUUID(), what: 'build', minutes, done: 'exit', startedAt: 0, pid: 42, doneFile: null,
  log: 'build.log', endedAt: null, outcome: null, ...patch });
const command = (patch = {}) => ({ id: 'external', act: 'run', at: 0, endedAt: null, status: 'running', phase: 'command', count: 1,
  area: null, phrase: null, check: null, items: [], said: null, detail: null, ...patch });

function harness(t, { startAt = 0, journal = new Set(), ...overrides } = {}) {
  let at = startAt;
  const now = () => at, timers = new Set(), notices = [], reminders = [], ended = [], waits = new Map();
  const roleWaits = createRoleWaits({
    now, setTimeout(fn, ms) { const timer = { fn, at: at + ms }; timers.add(timer); return timer; },
    clearTimeout: timer => timers.delete(timer), teamOf: () => ({ conductor: true, roles }),
    readRoleReceipt: (cwd, id) => ({ id, roleArtifacts: { folder: cwd + '/' + id } }),
    readRoleWaits: (folder, id) => folder === '/project/' + id ? waits.get(id) ?? [] : null,
    fileSize: () => at, processAlive: pid => pid === 42,
    remindRole: (terminal, call, text) => { reminders.push({ terminal, call, text, at }); return { status: 'queued' }; },
    wakeLead: (terminal, project, notice) => { notices.push({ terminal, project, ...notice, at }); journal.add(notice.key); },
    hasRoleNotice: (_, key) => journal.has(key.id), markRoleNotice: (_, key) => journal.add(key.id), ...overrides,
  });
  const calls = new AgentCalls({ local: false, roles: () => roles, now });
  const s = { terminalId: 'pane', sessionKey: 'key', calls };
  const intake = createDispatchIntake({ callsOf: () => calls, roleWaits, broadcast() {}, roleEnded: (_, _project, event) => ended.push(event.id) });
  t.after(() => { intake.disposeDispatchInbox(); calls.dispose(); });
  const send = (id, type, data) => intake.acceptDispatchEvent(s, project, { id, type, sessionKey: s.sessionKey, projectId: s.terminalId, ...data });
  function start(seat = 'builder', id = randomUUID(), startedAt = at) {
    send(id, 'dispatch-start', { agent: 'codex', role: '执行', title: 'Build', seat, cwd: project.path, brief: 'brief', out: 'result', sessionId: 'session', startedAt, ...route });
    return id;
  }
  const steps = (id, ...steps) => send(id, 'dispatch-steps', { steps, at });
  const stepsWithRemoved = (id, list, removed) => send(id, 'dispatch-steps', { steps: list, removed, at });
  const end = id => send(id, 'dispatch-end', { ...route, reason: 'exit', exitCode: 0, endedAt: at, outputTokens: null, activeMs: null });
  async function advance(until) {
    for (;;) {
      const timer = [...timers].sort((a, b) => a.at - b.at)[0];
      if (!timer || timer.at > until) break;
      timers.delete(timer);
      at = timer.at;
      await timer.fn();
    }
    at = until;
  }
  return { start, steps, stepsWithRemoved, end, advance, timers, notices, reminders, waits, ended, intake, calls, roleWaits };
}

test('a 12-minute wait leaves another role free to finish', async t => {
  const h = harness(t), id = h.start(), peer = h.start();
  h.waits.set(id, [wait(12)]);
  h.steps(id, command());
  await h.advance(minute);
  h.end(peer);
  assert.deepEqual(h.ended, [peer]);
  await h.advance(12 * minute);
  assert.deepEqual([h.calls.byId('dispatch:' + id).done, h.notices, h.reminders], [false, [], []]);
  h.end(id);
  assert.equal(h.timers.size, 0);
});

test('a five-minute estimate is exceeded strictly after seven and a half minutes', async t => {
  const h = harness(t), id = h.start();
  h.waits.set(id, [wait(5)]);
  h.steps(id, command());
  await h.advance(7.5 * minute);
  assert.deepEqual([h.notices, h.reminders], [[], []]);
  await h.advance(12 * minute);
  assert.deepEqual(h.notices.map(n => n.at), [7.5 * minute + 1]);
  assert.match(h.notices[0].text, new RegExp(`^\\[Agentrix\\] Role wait ${id}: .*process is running, output grew\\.$`));
});

test('unregistered commands remind the role at five minutes and the lead at ten', async t => {
  const h = harness(t), id = h.start();
  h.steps(id, command(), command({ id: 'read', act: 'read', phase: 'learn' }));
  await h.advance(4 * minute);
  h.steps(id, command());
  await h.advance(12 * minute);
  assert.deepEqual(h.reminders.map(r => [r.call, r.at]), [['dispatch:' + id, 5 * minute]]);
  assert.match(h.reminders[0].text, /^\[Agentrix\] .*long_wait or narrow the scope\.$/);
  assert.deepEqual(h.notices.map(n => [n.terminal, n.at, n.project]), [['pane', 10 * minute, project]]);
});

test('rejected role reminders and failed lead wakeups retry on the next poll only until accepted', async t => {
  let worker = 0, lead = 0;
  const h = harness(t, {
    remindRole: () => ({ status: ++worker === 1 ? 'rejected' : 'queued' }),
    wakeLead() { if (++lead === 1) throw new Error('not queued'); },
  });
  h.steps(h.start(), command());
  await h.advance(10 * minute + 15000);
  assert.deepEqual([worker, lead], [2, 2]);
  await h.advance(12 * minute);
  assert.deepEqual([worker, lead], [2, 2]);
});

test('pending, expired and journaled reminders are not sent again after a delivery error', async t => {
  const pending = Promise.withResolvers(), journal = new Set();
  let worker = 0, lead = 0;
  const h = harness(t, { journal,
    remindRole() { worker++; return pending.promise; },
    wakeLead(_terminal, _project, notice) { lead++; journal.add(notice.key); throw new Error('already delivered'); },
  });
  const id = h.start();
  h.steps(id, command());
  await h.advance(11 * minute);
  pending.resolve({ status: 'rejected' });
  h.steps(id, command({ status: 'ok', endedAt: 11 * minute }));
  await h.advance(12 * minute);
  assert.deepEqual([worker, lead], [1, 1]);
});

test('late registration covers a running check and a finished command cannot wake the lead', async t => {
  const h = harness(t), id = h.start();
  const check = command({ id: 'test', act: 'check', phase: 'check', check: { key: 'tests', passed: null, failed: null } });
  h.steps(id, check, command());
  await h.advance(5 * minute);
  assert.equal(h.reminders.length, 2);
  h.steps(id, command({ status: 'ok', endedAt: 5 * minute }));
  h.waits.set(id, [wait(12, { startedAt: 5 * minute })]);
  await h.advance(12 * minute);
  assert.deepEqual(h.notices, []);
});

test('a fresh replica excludes overlapping waits once', async t => {
  const journal = new Set(), h = harness(t, { journal }), id = h.start('inspector#2');
  h.start('builder');
  const early = wait(12, { startedAt: minute }), late = wait(12, { startedAt: 3 * minute });
  h.waits.set(id, [late, early]);
  await h.advance(6 * minute);
  Object.assign(early, { endedAt: 5 * minute, outcome: 'done' });
  Object.assign(late, { endedAt: 6 * minute, outcome: 'done' });
  await h.advance(19 * minute);
  assert.deepEqual(h.notices.map(n => n.at), [15 * minute]);
  assert.match(h.notices[0].text, /10 minutes excluding registered waits\.$/);
  // The role itself is asked too, once; a role that builds is not.
  assert.deepEqual(h.reminders.map(({ call, at }) => ({ call, at })), [{ call: `dispatch:${id}`, at: 15 * minute }]);
  assert.match(h.reminders[0].text, /^\[Agentrix\] You have run for 10 minutes .* Hand back what you found now with finish_role\. List in risks each risk your brief names that you did not check, and anything else unchecked in unverified\.$/);
});

test('read failures do not imply absent waits, dead processes or unchanged output', async t => {
  let readable = false;
  const record = wait(5);
  const h = harness(t, { readRoleWaits: () => { if (!readable) throw new Error('busy'); return [record]; },
    fileSize: () => { throw new Error('busy'); }, processAlive: () => null });
  h.steps(h.start(), command());
  await h.advance(11 * minute);
  assert.deepEqual([h.notices, h.reminders], [[], []]);
  readable = true;
  await h.advance(12 * minute);
  assert.equal(h.notices.length, 1);
  assert.match(h.notices[0].text, /process status unknown, output growth unknown\.$/);
});

test('a wait list missing for one poll or a clock briefly behind registration does not trigger a reminder', async t => {
  for (const missing of [true, false]) {
    const h = harness(t), id = h.start(), record = wait(5, { startedAt: missing ? 0 : 5.25 * minute });
    h.steps(id, command());
    if (missing) h.waits.set(id, [record]);
    await h.advance(4.75 * minute);
    if (missing) h.waits.delete(id);
    else h.waits.set(id, [record]);
    await h.advance(5 * minute);
    assert.deepEqual([h.reminders, h.notices], [[], []]);
    h.waits.set(id, [record]);
    await h.advance(20 * minute);
    assert.deepEqual([h.reminders, h.notices.map(n => n.key)], [[], ['role-wait:' + id + ':wait:' + record.id]]);
  }
});

test('a persistently missing wait list or clock rollback delays overdue reminders by only one poll', async t => {
  for (const missing of [true, false]) {
    const h = harness(t), id = h.start(), record = wait(12);
    h.steps(id, command());
    h.waits.set(id, [record]);
    await h.advance(10 * minute);
    if (missing) h.waits.delete(id);
    else h.waits.set(id, [{ ...record, endedAt: 20 * minute, outcome: 'done' }]);
    await h.advance(12 * minute);
    assert.deepEqual([h.reminders.map(r => r.at), h.notices.map(n => [n.at, n.expired()])], [[10.5 * minute], [[10.5 * minute, false]]]);
  }
});

test('a future wait leaves the other registration covering its command and review time until its own deadline', async t => {
  const h = harness(t), id = h.start('inspector'), valid = wait(20);
  h.waits.set(id, [valid]);
  h.steps(id, command());
  await h.advance(10 * minute);
  h.waits.set(id, [valid, wait(20, { startedAt: 11 * minute })]);
  await h.advance(30 * minute + 1);
  assert.deepEqual([h.reminders, h.notices.map(n => [n.key, n.at])], [[], [['role-wait:' + id + ':wait:' + valid.id, 30 * minute + 1]]]);
});

test('a replacement wait list drops the old wait and reports the new one when overdue', async t => {
  const h = harness(t), id = h.start(), replacement = wait(1, { startedAt: 5 * minute });
  h.steps(id, command());
  h.waits.set(id, [wait(12)]);
  await h.advance(5 * minute);
  h.waits.set(id, [replacement]);
  await h.advance(12 * minute);
  assert.deepEqual([h.reminders, h.notices.map(n => [n.key, n.at])], [[], [['role-wait:' + id + ':wait:' + replacement.id, 6.5 * minute + 1]]]);
});

test('restoring an older wait file cannot reopen a closed wait or hide a later command', async t => {
  const h = harness(t), id = h.start('inspector'), record = wait(20);
  h.waits.set(id, [{ ...record, endedAt: minute, outcome: 'done' }]);
  await h.advance(2 * minute);
  h.steps(id, command({ at: 2 * minute }));
  h.waits.delete(id);
  await h.advance(3 * minute);
  h.waits.set(id, [record]);
  await h.advance(40 * minute);
  assert.deepEqual([h.reminders.map(r => r.at), h.notices.map(r => r.at)], [[7 * minute, 11 * minute], [11 * minute, 12 * minute]]);
});

test('a replayed run ignores a rolled-back open wait without hiding a later command', async t => {
  const journal = new Set(), first = harness(t, { journal }), id = first.start(), record = wait(20);
  first.waits.set(id, [{ ...record, endedAt: minute, outcome: 'done' }]);
  await first.advance(2 * minute);
  first.roleWaits.dispose();
  const next = harness(t, { startAt: 2 * minute, journal });
  next.start('builder', id, 0);
  next.waits.set(id, [record]);
  next.steps(id, command({ at: 2 * minute }));
  await next.advance(40 * minute);
  assert.deepEqual([next.reminders.map(r => r.at), next.notices.map(r => r.at)], [[7 * minute], [12 * minute]]);
});

test('513 closed waits survive a blocked journal and rollback without evicting the four delivered batch members', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-wait-journal-')), errors = [];
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const folder = path.join(directory, 'terminal-role-notices');
  const journal = () => createRoleNotices({ directory, report: assert.ifError });
  const notices = journal(), batch = Array.from({ length: 4 }, () => ({ id: randomUUID(), kind: 'finished' }));
  for (const key of batch) notices.markRoleNotice('pane', key);
  const first = harness(t, { ...notices, report: error => errors.push(error.code) }), id = first.start(), row = wait(20);
  const ended = { endedAt: minute, outcome: 'done' };
  first.waits.set(id, [row]);
  await first.advance(45000);
  fs.renameSync(folder, folder + '-saved');
  fs.writeFileSync(folder, 'blocked');
  first.waits.set(id, [{ ...row, ...ended }]);
  await first.advance(minute);
  fs.unlinkSync(folder);
  fs.renameSync(folder + '-saved', folder);
  first.waits.set(id, Array.from({ length: 512 }, () => wait(20, ended)));
  await first.advance(2 * minute);
  first.roleWaits.dispose();
  const restored = journal(), next = harness(t, { ...restored, startAt: 2 * minute });
  next.start('builder', id, 0);
  next.waits.set(id, [row]);
  next.steps(id, command({ at: 2 * minute }));
  await next.advance(40 * minute);
  assert.deepEqual([errors.length, batch.every(key => restored.hasRoleNotice('pane', key))], [1, true]);
  assert.deepEqual([next.reminders.map(r => r.at), next.notices.map(r => r.at)], [[7 * minute], [12 * minute]]);
});

test('a queued reminder expires if its command finishes, registers a wait or finishes the wait while the role keeps working', async t => {
  const h = harness(t), finished = h.start(), registered = h.start(), waiting = h.start(), record = wait(5);
  for (const id of [finished, registered]) h.steps(id, command());
  h.waits.set(waiting, [record]);
  await h.advance(11 * minute);
  assert.deepEqual(h.notices.map(n => n.expired()), [false, false, false]);
  h.steps(finished, command({ status: 'ok', endedAt: 11 * minute }));
  h.waits.set(registered, [wait(10, { startedAt: 11 * minute })]);
  h.waits.set(waiting, [{ ...record, endedAt: 11 * minute, outcome: 'done' }]);
  await h.advance(12 * minute);
  assert.deepEqual(h.notices.map(n => n.expired()), [true, true, true]);
});

test('distinct waits report an exited process, unchanged output and missing evidence independently', async t => {
  const h = harness(t, { fileSize: () => 0 }), id = h.start();
  h.waits.set(id, [wait(3, { pid: 43 }), wait(4, { pid: null, log: null }), wait(1, { endedAt: minute, outcome: 'done' })]);
  await h.advance(12 * minute);
  assert.equal(new Set(h.notices.map(n => n.key)).size, 2);
  assert.deepEqual(h.notices.map(n => n.text.split('estimate, ')[1]), ['process is no longer running, output did not grow.', 'process status unknown, output growth unknown.']);
});

test('replayed starts recover commands without repeating a reminder', async t => {
  const journal = new Set(), first = harness(t, { journal }), id = first.start();
  first.steps(id, command());
  await first.advance(6 * minute);
  first.intake.disposeDispatchInbox();
  const next = harness(t, { startAt: 6 * minute, journal, readRunView: () => ({ view: { runId: id, steps: [command(), command({ id: 'finished' })] } }) });
  next.start('builder', id, 0);
  next.steps(id, command({ id: 'finished', endedAt: 6 * minute, status: 'ok' }));
  await next.advance(12 * minute);
  assert.deepEqual([first.reminders.length, next.reminders.length, next.notices.map(n => n.at)], [1, 0, [10 * minute]]);
});

test('a lead switch releases a held wait only if its role is still running', async t => {
  let phase = 'staged';
  const sent = [], s = { terminalId: 'pane', nativeStructured: true, nativeRuntimeSessionId: 'runtime' };
  const host = createNativeHost({ sessions: new Map([['pane', s]]), randomUUID, report: assert.ifError, routing: { seatsInfo: () => ({ conductor: true }) },
    nativeSessions: { switchState: () => ({ phase }), send(_id, _runtime, message) { sent.push(message.text); return { status: 'consumed' }; } } });
  const h = harness(t, { wakeLead: (_, project, notice) => host.deliverSystemNotice(s, project, notice) });
  const ended = h.start(), running = h.start();
  for (const id of [ended, running]) h.waits.set(id, [wait(5)]);
  await h.advance(8 * minute);
  assert.deepEqual(sent, []);
  h.end(ended);
  phase = 'stable';
  await host.flushRoleEnds('pane'); await host.flushRoleEnds('pane');
  assert.deepEqual(sent.map(text => text.includes(running)), [true]);
});

test('teardown wins over a pending read', async t => {
  for (const close of [(h, id) => h.end(id), h => h.intake.disposeDispatchInbox('pane'), h => h.intake.clearDispatchAccount(project.id), h => h.intake.disposeDispatchInbox()]) {
    const pending = Promise.withResolvers();
    const h = harness(t, { startAt: 11 * minute, readRoleReceipt: () => pending.promise });
    const id = h.start('inspector', randomUUID(), 0);
    const reading = h.advance(11 * minute);
    close(h, id);
    pending.resolve({ roleArtifacts: { folder: '/project/' + id } });
    await reading;
    assert.deepEqual([h.timers.size, h.reminders, h.notices], [0, [], []]);
  }
});

test('SSH and inactive roles never start timers, and a settled receipt clears one', async t => {
  const h = harness(t, { readRoleReceipt: () => ({ settled: true }) });
  const track = (kind, done) => h.roleWaits.observeSteps({ terminalId: 'pane', project: { ...project, kind }, call: { key: 'inactive', done } });
  track('ssh', false);
  track('local', true);
  assert.equal(h.timers.size, 0);
  h.start('inspector');
  await h.advance(12 * minute);
  assert.deepEqual([h.timers.size, h.notices], [0, []]);
});

test('removed step ids stop command timers, expire queued notices and block stale recovery without silencing real long commands', async t => {
  const h = harness(t), id = h.start();
  h.steps(id, command({ id: 'gone' }), command({ id: 'still-running' }), command({ id: 'queued' }));
  await h.advance(4 * minute);
  // Remove 'gone' via a removed-only frame before its 5-minute reminder; repeating the removal is a no-op.
  assert.equal(h.stepsWithRemoved(id, [], ['gone']), true);
  assert.equal(h.stepsWithRemoved(id, [], ['gone']), true);
  await h.advance(11 * minute);
  // 'still-running' and 'queued' reminded at 5 and 10 min; 'gone' never did.
  assert.deepEqual(h.reminders.map(r => r.at), [5 * minute, 5 * minute]);
  assert.deepEqual(h.notices.map(n => [n.key, n.at, n.expired()]), [
    [`role-wait:${id}:command:still-running`, 10 * minute, false],
    [`role-wait:${id}:command:queued`, 10 * minute, false],
  ]);
  // Removing 'queued' expires its already-queued lead notice while 'still-running' stays active.
  h.stepsWithRemoved(id, [], ['queued']);
  assert.deepEqual(h.notices.map(n => n.expired()), [false, true]);

  // During restart recovery, a live removed id wins over a stale saved runView snapshot.
  const pending = Promise.withResolvers();
  const next = harness(t, { startAt: 6 * minute, readRunView: () => pending.promise });
  const recovered = next.start('builder', randomUUID(), 0);
  next.stepsWithRemoved(recovered, [], ['stale-cmd']);
  const advancing = next.advance(12 * minute);
  pending.resolve({ view: { runId: recovered, steps: [command({ id: 'stale-cmd', at: 0 })] } });
  await advancing;
  assert.deepEqual([next.reminders, next.notices], [[], []]);
});

test('corrected start time, removed-then-reappeared commands, and read/web commands still remind once at ten minutes', async t => {
  // Out-of-order earlier start time does not expire a queued 10-minute notice or duplicate it.
  const h = harness(t), id = h.start();
  h.steps(id, command({ id: 'ooo', at: 1000 }));
  await h.advance(10 * minute + 1000);
  assert.deepEqual(h.notices.map(n => n.expired()), [false]);
  h.steps(id, command({ id: 'ooo', at: 500 }));
  await h.advance(12 * minute);
  assert.deepEqual([h.notices.length, h.notices[0].expired()], [1, false]);

  // Removed then reappeared with a later start time expires while gone, then stays active once 10 minutes elapse.
  const h2 = harness(t), id2 = h2.start();
  h2.steps(id2, command({ id: 're', at: 1000 }));
  await h2.advance(10 * minute + 1000);
  h2.stepsWithRemoved(id2, [], ['re']);
  assert.equal(h2.notices[0].expired(), true);
  h2.steps(id2, command({ id: 're', at: 2000 }));
  await h2.advance(15 * minute);
  assert.deepEqual([h2.notices.length, h2.notices[0].expired()], [1, false]);

  // When a held notice was discarded while gone (not yet journaled), reappearing sends the 10-minute reminder once.
  const held = [], journal = new Set();
  const h3 = harness(t, { journal, wakeLead: (_t, _p, notice) => held.push(notice) });
  const id3 = h3.start();
  h3.steps(id3, command({ id: 're2', at: 1000 }));
  await h3.advance(10 * minute + 1000);
  h3.stepsWithRemoved(id3, [], ['re2']);
  assert.equal(held[0].expired(), true);
  h3.steps(id3, command({ id: 're2', at: 2000 }));
  await h3.advance(15 * minute);
  assert.deepEqual([held.length, held[1].expired()], [2, false]);

  // Long commands classified as read/web (carrying commandAt) still remind at 5 and 10 minutes; plain read/web tools do not.
  const h4 = harness(t), id4 = h4.start();
  h4.steps(id4,
    command({ id: 'cat-cmd', act: 'read', phase: 'learn', at: 0, commandAt: minute }),
    command({ id: 'curl-cmd', act: 'web', phase: 'research', at: 0, commandAt: 0 }),
    command({ id: 'read-tool', act: 'read', phase: 'learn', at: 0 }),
    command({ id: 'web-tool', act: 'web', phase: 'research', at: 0 }));
  await h4.advance(12 * minute);
  assert.deepEqual(h4.reminders.map(r => r.at).sort((a, b) => a - b), [5 * minute, 6 * minute]);
  assert.deepEqual(h4.notices.map(n => [n.key, n.at]).sort((a, b) => a[1] - b[1]), [
    [`role-wait:${id4}:command:curl-cmd`, 10 * minute],
    [`role-wait:${id4}:command:cat-cmd`, 11 * minute],
  ]);
});
