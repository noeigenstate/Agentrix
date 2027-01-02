// The clock of these tests is the one of Berlin, whose clocks change on 28 March and 31 October 2027.
process.env.TZ = 'Europe/Berlin';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { createSchedules } = require('../electron/features/schedules/index.cjs');
const { createNativeHost } = require('../electron/features/native-session/host.cjs');
const { createRoleNotices } = require('../electron/features/terminal-events/role-notices.cjs');

const MINUTE = 60_000, HOUR = 60 * MINUTE;
const at = text => new Date(text).getTime();

// A profile whose app can be closed and opened again. `host` is what the native sessions would say and do.
function profile(t, start = '2027-01-04T08:00') {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'schedules-'));
  t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
  const project = { id: 'p1', kind: 'local', terminals: [{ id: 't2' }] };
  const host = { rest: 'idle', stopped: new Set(), read: new Set(), reads: true, notices: [], reports: [] };
  const h = { folder, project, projects: [project], host, clock: at(start), timers: new Map(), file: path.join(folder, 'p1.json') };
  h.open = () => {
    h.timers.clear();
    h.app = createSchedules({ folder, report: error => host.reports.push(error), now: () => h.clock,
      store: { get projects() { return h.projects; }, findTerminal: id => {
        const found = h.projects.find(({ id: own, terminals = [] }) => own === id || terminals.some(pane => pane.id === id));
        return found ? { project: found } : null;
      } },
      rest: () => host.rest, isStopped: id => host.stopped.has(id), hasNotice: (_id, key) => host.read.has(key),
      wakeLead(pane, owner, notice) {
        if (h.deliver) return h.deliver(pane, owner, notice);
        host.notices.push({ pane, ...notice, saved: fs.readFileSync(path.join(folder, `${owner.id}.json`), 'utf8') });
        if (host.reads) notice.taken();
      },
      setTimeout(fn, ms) { const timer = { at: h.clock + ms, fn, unref() { timer.free = true; } }; h.timers.set(timer, timer); return timer; },
      clearTimeout: timer => h.timers.delete(timer) });
    h.app.start();
    return h;
  };
  h.ask = (payload, lead = {}) => h.app.request({ projectId: 'p1', project, ...lead }, payload);
  h.jobs = async lead => (await h.ask({ action: 'list' }, lead)).jobs;
  h.until = text => {
    for (const end = typeof text === 'number' ? h.clock + text : at(text); ;) {
      assert.ok(h.timers.size <= 1, 'one timer in all');
      const [timer] = h.timers.values();
      if (!timer || timer.at > end) { h.clock = end; return; }
      assert.ok(timer.free, 'it holds no quit back');
      h.timers.delete(timer);
      h.clock = Math.max(h.clock, timer.at);
      timer.fn();
    }
  };
  h.close = () => h.app.dispose();
  h.texts = () => host.notices.splice(0).map(({ text }) => text);
  return h.open();
}

test('several jobs due while the app is open come in one notice as soon as the conversation is idle', async t => {
  const h = profile(t);
  await h.ask({ action: 'add', text: 'Read the mail.', daily: '09:00' });
  await h.ask({ action: 'add', text: 'Send the [Agentrix] list.', at: '2027-01-04 09:00' });
  h.until('2027-01-04T08:59:59');
  assert.equal(h.host.notices.length, 0);
  h.host.rest = 'turn';
  h.until('2027-01-04T09:10');
  assert.equal(h.host.notices.length, 0);
  h.host.rest = 'idle';
  h.until(5000);
  const [notice, ...more] = h.host.notices.splice(0);
  assert.deepEqual([notice.pane, more.length], ['p1', 0]);
  assert.match(notice.text, /^\[Agentrix\] Scheduled jobs due: 2\.[^]*due 2027-01-04 09:00[^]*Read the mail\.[^]*Send the Agentrix list\./);
  assert.doesNotMatch(notice.text, /closed|already/);
  assert.match(notice.saved, new RegExp(notice.key), 'the record is written before the notice goes out');
  assert.deepEqual((await h.jobs()).map(({ next }) => next), ['2027-01-05 09:00'], 'the one of a single time is over');
  h.until('2027-01-05T08:59');
  assert.equal(h.host.notices.length, 0);
});

test('one missed once or many times while the app was closed is told once, with when it was due', async t => {
  const h = profile(t);
  await h.ask({ action: 'add', text: 'Once.', at: '2027-01-04 09:00' });
  await h.ask({ action: 'add', text: 'Often.', every: { minutes: 10 } });
  await h.ask({ action: 'add', text: 'Weekly.', weekly: { days: ['mon', 'wed'], time: '10:00' } });
  h.close();
  h.until('2027-01-14T12:05');
  h.open().until(2 * MINUTE);
  const [text, ...more] = h.texts();
  assert.equal(more.length, 0);
  assert.match(text, /was due 2027-01-04 09:00 while the app was closed:\nOnce\./);
  assert.match(text, /was last due 2027-01-14 12:00 while the app was closed, first 2027-01-04 08:10:\nOften\./);
  assert.match(text, /was last due 2027-01-13 10:00 while the app was closed, first 2027-01-04 10:00:\nWeekly\./);
  assert.match(text, /may have been handled already[^]*release[^]*message/);
  h.until('2027-01-14T12:11');
  assert.match(h.texts().join(), /due 2027-01-14 12:10:\nOften/);
});

test('an app that ends between the record and the notice says it again as uncertain, a last time at the next start, and never again', async t => {
  const h = profile(t);
  h.host.reads = false;
  const { job } = await h.ask({ action: 'add', text: 'Publish.', at: '2027-01-04 09:00' });
  h.until('2027-01-04T09:01');
  const [first] = h.host.notices.splice(0);
  h.close();
  h.open().until(MINUTE);
  const [again, ...more] = h.host.notices.splice(0);
  assert.deepEqual([again.key, more.length], [first.key, 0], 'under its first key, so that the host can find it as read');
  assert.match(again.text, /due 2027-01-04 09:00, and it is uncertain whether its notice reached you:\nPublish\.[^]*may have been handled already/);
  h.until(HOUR);
  assert.deepEqual([h.texts(), h.timers.size], [[], 0], 'it waits for the next start or the owner, without a timer');
  h.close();
  h.open().until(HOUR);
  const [last, ...others] = h.host.notices.splice(0);
  assert.deepEqual([last.key, last.text, others.length], [first.key, again.text, 0]);
  h.close();
  h.open().until('2027-01-06T09:00');
  h.app.hearInput(() => {})({ terminalId: 'p1' }, {}, 'owner');
  h.until(HOUR);
  assert.deepEqual(h.texts(), []);
  assert.deepEqual((await h.jobs()).map(({ id, uncertain }) => [id, uncertain]), [[job.id, '2027-01-04 09:00']]);
  assert.equal(h.timers.size, 0);
});

test('a job of a single time told twice unread comes a last time after the owner’s next words, once they are answered; a repeated one waits for its next time', async t => {
  const h = profile(t);
  h.project.positions = { researcher: 'p1', manager: 't2' };
  h.host.reads = false;
  const manager = { projectId: 't2', position: 'manager' }, say = source => h.app.hearInput(() => {})({ terminalId: 'p1' }, {}, source);
  await h.ask({ action: 'add', text: 'Publish.', at: '2027-01-04 09:00' }, manager);
  await h.ask({ action: 'add', text: 'Daily.', daily: '09:00' }, manager);
  h.until('2027-01-04T12:00');
  assert.equal(h.texts().length, 2);
  say('system');
  h.until(HOUR);
  assert.deepEqual(h.texts(), []);
  h.host.rest = 'turn';
  say('owner');
  h.until(10 * MINUTE);
  assert.deepEqual(h.texts(), []);
  h.host.rest = 'idle';
  h.until(HOUR);
  const [{ pane, text, taken }, ...more] = h.host.notices.splice(0);
  assert.deepEqual([pane, more.length, /Publish/.test(text), /Daily/.test(text)], ['t2', 0, true, false], 'nobody writes to the manager: the owner’s words to the Researcher count');
  say('owner');
  h.until(HOUR);
  assert.deepEqual(h.texts(), []);
  taken();
  assert.deepEqual((await h.jobs(manager)).map(job => job.text), ['Daily.'], 'one read after all is over');
});

test('a notice the conversation has read is not told again after a restart, nor one the record could not take', async t => {
  const h = profile(t);
  h.host.reads = false;
  await h.ask({ action: 'add', text: 'Publish.', at: '2027-01-04 09:00' });
  h.until('2027-01-04T09:01');
  h.host.read.add(h.host.notices.splice(0)[0].key);
  h.close();
  h.open().until(HOUR);
  assert.deepEqual([h.texts(), await h.jobs()], [[], []]);
  await h.ask({ action: 'add', text: 'Later.', at: '2027-01-04 12:00' });
  fs.rmSync(h.folder, { recursive: true });
  fs.writeFileSync(h.folder, 'no folder');
  h.until('2027-01-04T12:05');
  assert.deepEqual(h.texts(), []);
  assert.ok(h.host.reports.length);
  fs.rmSync(h.folder);
  h.until(2 * MINUTE);
  assert.equal(h.texts().length, 1);
});

test('a conversation the owner stopped hears nothing until the owner writes, over a restart too', async t => {
  const h = profile(t), calls = [];
  await h.ask({ action: 'add', text: 'Go on.', every: { minutes: 30 } });
  const sessions = h.app.hearStops({ interrupt: (...args) => calls.push(args), stop() {} });
  sessions.interrupt('p1', 'run', { takeBack: true });
  h.until('2027-01-04T08:31');
  assert.equal(h.texts().length, 1, 'a message taken back stops nothing');
  sessions.interrupt('p1', 'run', { keepQueue: true });
  h.until('2027-01-04T09:01');
  assert.equal(h.texts().length, 1, 'nor does a waiting message that is sent now');
  sessions.interrupt('p1', 'run');
  assert.equal(calls.length, 3);
  h.until('2027-01-04T10:00');
  h.close();
  h.open().until('2027-01-04T11:10');
  assert.deepEqual(h.texts(), []);
  const hear = h.app.hearInput(() => 'kept');
  assert.equal(hear({ terminalId: 'p1' }, { clientMessageId: 'a' }, 'system'), 'kept');
  h.until(5 * MINUTE);
  assert.deepEqual(h.texts(), []);
  hear({ terminalId: 'p1' }, { clientMessageId: 'b' }, 'owner');
  h.until(MINUTE);
  assert.equal(h.texts().length, 1);
  h.host.stopped.add('p1');
  h.until(HOUR);
  assert.deepEqual(h.texts(), [], 'nor one the host says is stopped');
});

test('a daily job keeps its local time and comes once a day over both changes of the clocks', async t => {
  const h = profile(t, '2027-03-26T12:00');
  await h.ask({ action: 'add', text: 'Night.', daily: '02:30' });
  await h.ask({ action: 'add', text: 'Day.', daily: '09:00' });
  const seen = [];
  const days = async end => { while (h.clock < at(end)) { h.until(30 * MINUTE); for (const text of h.texts()) seen.push(text.match(/due (\S+ \S+):/)[1]); } };
  await days('2027-03-29T12:00');
  assert.deepEqual(seen.splice(0), ['2027-03-27 02:30', '2027-03-27 09:00', '2027-03-28 03:30', '2027-03-28 09:00', '2027-03-29 02:30', '2027-03-29 09:00']);
  h.close();
  h.clock = at('2027-10-30T12:00');
  h.open().until(5 * MINUTE);
  h.texts();
  await days('2027-11-01T12:00');
  assert.deepEqual(seen, ['2027-10-31 02:30', '2027-10-31 09:00', '2027-11-01 02:30', '2027-11-01 09:00']);
});

test('a clock that ran far ahead and is set right does not silence a job', async t => {
  const h = profile(t);
  await h.ask({ action: 'add', text: 'Day.', daily: '09:00' });
  h.clock = at('2030-01-01T10:00');
  h.until(2 * MINUTE);
  assert.equal(h.texts().length, 1);
  h.clock = at('2027-01-04T10:00');
  h.close();
  h.open().until('2027-01-05T09:01');
  assert.match(h.texts().join(), /due 2027-01-05 09:00/);
});

test('a removed project takes its jobs and the one timer with it', async t => {
  const h = profile(t);
  assert.equal(h.timers.size, 0, 'no timer without jobs');
  await h.ask({ action: 'add', text: 'Day.', daily: '09:00' });
  h.projects = [];
  h.app.removeProject('p1');
  h.until('2027-01-05T10:00');
  assert.deepEqual([h.texts(), h.timers.size, fs.readdirSync(h.folder)], [[], 0, []]);
});

test('a damaged file is kept beside the new one, and the conversation is told', async t => {
  const h = profile(t);
  await h.ask({ action: 'add', text: 'Day.', daily: '09:00' });
  h.close();
  fs.writeFileSync(h.file, '{"format":"agentrix.schedules","version":1,"jobs":[{"id":');
  h.open().until(2 * MINUTE);
  const kept = fs.readdirSync(h.folder).find(name => name.endsWith('.damaged'));
  assert.match(fs.readFileSync(path.join(h.folder, kept), 'utf8'), /"jobs":\[\{"id":$/);
  const [text, ...more] = h.texts();
  assert.ok(text.includes(kept) && /could not be read/.test(text) && !more.length);
  assert.equal(h.host.reports.length, 1);
});

test('each position has its own jobs, one conversation at most 20, and times that cannot be are refused in words', async t => {
  const h = profile(t);
  h.project.positions = { researcher: 'p1', manager: 't2' };
  const researcher = { position: 'researcher' }, manager = { projectId: 't2', position: 'manager' };
  const { job } = await h.ask({ action: 'add', text: 'Mine.', daily: '09:00' }, researcher);
  assert.deepEqual(await h.jobs(manager), []);
  assert.match((await h.ask({ action: 'remove', id: job.id }, manager)).refused, /no scheduled job/i);
  for (let n = 0; n < 20; n++) assert.ok((await h.ask({ action: 'add', text: `Job ${n}.`, every: { minutes: 10 } }, manager)).job);
  assert.match((await h.ask({ action: 'add', text: 'One more.', daily: '10:00' }, manager)).refused, /20/);
  for (const fields of [{}, { daily: '9:00' }, { daily: '24:00' }, { at: '2027-01-04 07:00' }, { at: '2027-02-30 10:00' }, { every: { minutes: 9 } },
    { weekly: { days: [], time: '09:00' } }, { weekly: { days: ['mo'], time: '09:00' } }, { daily: '09:00', every: { minutes: 10 } }]) {
    assert.ok((await h.ask({ action: 'add', text: 'x', ...fields }, researcher)).refused, JSON.stringify(fields));
  }
  assert.ok((await h.ask({ action: 'add', text: ' ', daily: '09:00' }, researcher)).refused);
  h.until('2027-01-04T09:00:30');
  assert.deepEqual(h.host.notices.filter(({ pane }) => pane === 'p1').map(({ text }) => /Mine\./.test(text)), [true]);
  assert.equal((await h.ask({ action: 'remove', id: job.id }, researcher)).removed, job.id);
  delete h.project.positions;
  assert.equal((await h.jobs(manager)).length, 20);
});

test('the app’s own notice delivery confirms a read one, and sends none again that the saved conversation holds', async t => {
  const h = profile(t), sent = [], saved = new Set(), id = randomUUID();
  const s = { agent: 'claude', terminalId: 'p1', projectId: 'p1', nativeStructured: true, nativeRuntimeSessionId: randomUUID(), sessionId: id, sessionKey: randomUUID(), roleDeliveryId: 'c' };
  const deps = { directory: path.join(h.folder, 'host'), sessions: new Map([['p1', s]]), randomUUID, report: assert.ifError, routing: { seatsInfo: () => ({ conductor: true }) },
    store: { projects: [h.project], findTerminal: () => ({ project: h.project, record: {} }) },
    nativeSessions: { isOwnerStopped: () => false, stopTookBack: () => false, switchState: () => ({ phase: 'stable' }),
      async send(_id, _runtime, { clientMessageId, text }) { sent.push({ clientMessageId, text }); return { clientMessageId, status: 'queued' }; },
      savedInputs: async (_id, ids) => new Set(ids.filter(one => saved.has(one))) } };
  const startHost = () => Object.assign(deps, createRoleNotices(deps), createNativeHost(deps));
  const receipt = status => deps.roleInputEvent(s, { type: 'input.receipt', payload: { clientMessageId: sent.at(-1).clientMessageId, status }, transport: 'claude-sdk' });
  let delivery;
  t.after(() => deps.discardRoleEnds('p1'));
  startHost();
  h.deliver = (pane, project, notice) => delivery = deps.deliverSystemNotice(deps.sessions.get(pane), project, notice);
  await h.ask({ action: 'add', text: 'First.', at: '2027-01-04 09:00' });
  await h.ask({ action: 'add', text: 'Second.', at: '2027-01-04 10:00' });
  h.until('2027-01-04T09:01');
  await delivery;
  assert.equal((await h.jobs())[0].uncertain, '2027-01-04 09:00');
  receipt('delivered'); receipt('consumed');
  assert.deepEqual((await h.jobs()).map(({ text }) => text), ['Second.']);
  h.until('2027-01-04T10:01');
  await delivery;
  receipt('delivered');
  saved.add(sent.at(-1).clientMessageId);
  h.close();
  startHost();
  h.open().until(MINUTE);
  await delivery;
  assert.deepEqual([sent.length, await h.jobs()], [2, []]);
});
