const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { canonicalSeat } = require('../electron/features/agents/call-seat.cjs');
const { createRoleTools } = require('../integration/role-tools.cjs');
const { dispatchEvent } = require('../integration/dispatch.cjs');
const { createDispatchControl, connectDispatchControl } = require('../electron/features/agents/dispatch-control.cjs');
const { createRoomSend } = require('../electron/app/room-send.cjs');
const { started: startEvent, running: runningEvent } = require('./helpers/dispatch-events.cjs');

// A conductor-mode lead with the given seats; a run in `gone` has ended when the lead asks after it.
function lead(t, seats) {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-one-task-'));
  t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
  const bootstrap = path.join(folder, 'boot.json');
  fs.writeFileSync(bootstrap, '{}');
  fs.writeFileSync(bootstrap + '.mode', 'conductor\n');
  fs.writeFileSync(bootstrap + '.seats', JSON.stringify({ orchestrator: { model: 'opus', effort: 'high' }, ...seats }));
  const gone = new Set();
  let next = 0;
  const engine = async (args, context) => {
    if (args[0] !== 'wait') return context.onEvent(startEvent(`run-${++next}`));
    for (const id of args.slice(1, args.indexOf('--cwd'))) context.onEvent(gone.has(id) ? dispatchEvent('unknown-run', id) : runningEvent(id));
  };
  return { tools: createRoleTools({ env: { AGENTRIX_BOOTSTRAP: bootstrap }, cwd: folder, tempRoot: folder, engine }).tools, gone };
}
const opus = { model: 'opus', effort: 'high' };
const read = (seat, title) => ({ seat, title, brief: 'Read the code.', readOnly: true });

test('a run holds one seat: an enabled specialty is its own seat, else its developer base', () => {
  assert.equal(canonicalSeat('developer/frontend', ['developer', 'frontend']), 'frontend');
  assert.equal(canonicalSeat('frontend', ['developer', 'frontend']), 'frontend');
  assert.equal(canonicalSeat('developer/frontend', ['developer']), 'developer');
  assert.equal(canonicalSeat('reviewer', []), 'reviewer');
});

test('start_role shares slots with an enabled specialty alias and reuses a lost run’s slot', async t => {
  const { tools, gone } = lead(t, { developer: opus, frontend: opus });
  assert.equal((await tools.start_role(read('frontend', 'Page'))).id, 'run-1');
  const alias = await tools.start_role(read('developer/frontend', 'Again'));
  assert.deepEqual([alias.seat, alias.baseSeat, alias.replica], ['developer/frontend#2', 'frontend', 2]);
  assert.equal((await tools.start_role(read('developer', 'Api'))).seat, 'developer');
  gone.add('run-1');
  assert.equal((await tools.start_role(read('developer/frontend', 'Again'))).seat, 'developer/frontend');
});

test('start_roles gives repeat requests distinct slots and skips invalid requests', async t => {
  const { tools } = lead(t, { developer: opus, reviewer: opus });
  const { started, failed } = await tools.start_roles({ roles: [{ seat: 'developer', title: 'Bad' }, read('developer', 'One'),
    read('developer', 'Two'), read('reviewer', 'Check')] });
  assert.deepEqual(started.map(role => [role.title, role.seat]), [['One', 'developer'], ['Two', 'developer#2'], ['Check', 'reviewer']]);
  assert.deepEqual(failed.map(({ index, error }) => [index, error]), [[0, 'A role that changes files needs allow: the file globs it may change.']]);
});

test('the control channel admits one run per slot until disconnect and rejects slots beyond four', async t => {
  const seats = { other: 'reviewer', replica: 'developer#2', alias: 'developer/frontend#2', oversized: 'developer#5' };
  const control = createDispatchControl({ resolveRun: ({ runId, projectId }) => ({ run: { runId, projectId, cwd: process.cwd(), allow: [],
    agent: 'claude', local: true, leadMode: 'native', seat: seats[runId] ?? 'developer', ...(runId === 'alias' && { baseSeat: 'developer' }) } }) });
  const watched = Promise.withResolvers(), disconnected = Promise.withResolvers();
  control.onRequest('watch', (_run, _payload, stream) => {
    stream.onControl(event => { if (event.type === 'disconnect') disconnected.resolve(); return 'delivered'; });
    watched.resolve();
    return disconnected.promise;
  });
  t.after(() => { disconnected.resolve(); control.close(); });
  const { address } = await control.listen();
  const connect = runId => connectDispatchControl({ address, runId, projectId: 'pane' });
  const first = await connect('first');
  void first.request('watch', {}).catch(() => {});
  await watched.promise;
  const replica = await connect('replica');
  for (const id of ['second', 'alias', 'oversized']) await assert.rejects(connect(id), { message: 'control_unavailable', category: 'dispatch.seat_busy' });
  replica.close();
  (await connect('other')).close();
  first.close();
  await disconnected.promise;
  (await connect('second')).close();
});

test('two quick messages to an idle role start one run and the second joins it', async () => {
  const roles = [{ id: 'lead', name: '总指挥', agent: 'codex' }, { id: 'review', name: '审查', agent: 'claude' }];
  const room = { project: { id: 'project' }, terminalId: 'pane', segmentId: 'segment', roles, leadSeat: 'lead', runs: [], conductor: true };
  const launched = [], sent = [];
  const launching = Promise.withResolvers(), release = Promise.withResolvers();
  let recorded = 0;
  const api = createRoomSend({ scope: async () => ({ ...room, runs: [...room.runs] }),
    record: async () => { if (++recorded === 2) queueMicrotask(() => queueMicrotask(() => release.resolve())); return true; },
    intervene: async (...args) => { sent.push(args[1]); return { status: 'delivered' }; },
    async launch(_room, role) {
      launched.push(role.id);
      launching.resolve();
      await release.promise;
      room.runs.push({ id: 'run-a', seat: role.id, state: 'running' });
      return { runId: 'run-a' };
    } });
  const first = api.send('project', 'pane', { text: '看一下', targets: [{ seat: 'review' }] });
  await launching.promise;
  const second = api.send('project', 'pane', { text: '再看一下', targets: [{ seat: 'review' }] });
  const results = await Promise.all([first, second]);
  assert.deepEqual(results.map(result => result.deliveries[0].status), ['started', 'delivered']);
  assert.deepEqual([launched, sent], [['review'], ['dispatch:run-a']]);
  // A launch that finds the seat taken hands the message to the running task instead.
  room.runs = [];
  const joined = createRoomSend({ scope: async () => room, record: async () => true,
    intervene: async (...args) => { sent.push(args[1]); return { status: 'delivered' }; },
    launch: async () => ({ busyRun: { id: 'run-b', seat: 'review', title: '复查' } }) });
  const { deliveries } = await joined.send('project', 'pane', { text: '补充', targets: [{ seat: 'review' }] });
  assert.deepEqual([deliveries[0].status, deliveries[0].runId, sent.at(-1)], ['delivered', 'run-b', 'dispatch:run-b']);
});

test('a Codex role on this computer whose seat is busy is refused before Codex starts', async t => {
  const { run } = require('../integration/dispatch.cjs');
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-busy-codex-'));
  t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
  const control = createDispatchControl({ resolveRun: async () => ({ refused: 'dispatch.seat_busy' }) });
  t.after(() => control.close());
  const { address } = await control.listen();
  const bootstrap = path.join(folder, 'boot.json'), brief = path.join(folder, 'brief.md');
  fs.writeFileSync(bootstrap, JSON.stringify({ controlAddress: address, controlCapability: 'cap', sessionKey: 'key', projectId: 'pane' }));
  fs.writeFileSync(brief, 'Read the code.');
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^AGENTRIX_/i.test(name)));
  const events = [];
  const code = await run(['codex', '--role', 'review', '--seat', 'reviewer', '--title', 'Again', '--model', 'gpt-6.1-sol', '--effort', 'high',
    '--cwd', folder, '--brief', brief, '--out', path.join(folder, 'answer.md'), '--read-only'],
  { env: { ...env, CODEX_HOME: folder, AGENTRIX_BOOTSTRAP: bootstrap }, onEvent: event => events.push(event),
    resolveExecutable: (_agent, args) => ({ file: 'synthetic-cli', args }), launch: () => assert.fail('Codex started') });
  assert.equal(code, 1);
  assert.match(events.find(event => event.type === 'dispatch.start-failed')?.message ?? '', /control_register\/dispatch\.seat_busy/);
});

const seatRoles = [{ id: 'lead', name: '总指挥', agent: 'codex' }, { id: 'developer', name: '开发', agent: 'codex' },
  { id: 'frontend', name: '前端', agent: 'codex' }];
function seatRoom(runs, overrides = {}) {
  const room = { project: { id: 'project' }, terminalId: 'pane', segmentId: 'segment', roles: seatRoles, leadSeat: 'lead', runs, conductor: true };
  const sent = [], launched = [];
  const api = createRoomSend({ scope: async () => room, record: async () => true,
    intervene: async (...args) => { sent.push(args[1]); return { status: 'delivered' }; },
    launch: async (_room, _role, request) => { launched.push(request); return { runId: 'new-run' }; }, ...overrides });
  return { api, sent, launched };
}
const say = (api, seat) => api.send('project', 'pane', { text: '补充', targets: [{ seat }] }).then(result => result.deliveries[0]);

test('a message joining a run that is still starting waits for its start, and one to a seat named by alias joins its run', async () => {
  const waited = [];
  const { api, sent } = seatRoom([], { awaitStart: async (_room, id) => { waited.push(id); return sent.length === 0; },
    launch: async () => ({ busyRun: { id: 'run-b', seat: 'frontend', title: '页面', state: 'starting' } }) });
  assert.deepEqual([(await say(api, 'frontend')).status, waited, sent], ['delivered', ['run-b'], ['dispatch:run-b']]);
  const alias = seatRoom([{ id: 'run-a', seat: 'developer/frontend', state: 'running', startedAt: 1 }]);
  assert.deepEqual([(await say(alias.api, 'frontend')).runId, alias.sent, alias.launched], ['run-a', ['dispatch:run-a'], []]);
  assert.deepEqual((await alias.api.members('project', 'pane')).find(member => member.seat === 'frontend').running, [{ runId: 'run-a', title: undefined }]);
});

test('stop and resume that finds another task on the seat fails without writing into that task', async () => {
  const prior = { id: 'run-old', seat: 'frontend', agent: 'codex', cwd: '/project', title: '页面', state: 'running', session: 'old', startedAt: 1 };
  const { api, sent } = seatRoom([prior], { stop: async () => ({ status: 'delivered' }),
    confirmStop: async () => { prior.state = 'stopped'; return { started: { session: 'old' } }; },
    launch: async () => ({ busyRun: { id: 'run-other', seat: 'frontend', title: '别的', state: 'running' } }) });
  await assert.rejects(api.stopAndResume('project', 'pane', 'run-old'), /另一项任务/);
  assert.deepEqual(sent, []);
});

test('an SSH launch checks the seat on a resume too, leaving out only the run it resumes', async () => {
  const { createRoomLaunch } = require('../electron/app/room-launch.cjs');
  const launched = [];
  const launch = createRoomLaunch({ current: () => true, admit: async () => true,
    remoteLaunch: async (_room, payload) => { launched.push(payload.resume); return { status: 'started', runId: payload.runId }; } });
  const prev = { id: 'run-old', agent: 'codex', session: 'old-session' };
  const room = { project: { kind: 'ssh' }, cwd: '/srv/project', roles: seatRoles,
    runs: [{ id: 'run-old', seat: 'frontend', state: 'running' }] };
  const request = { messageId: 'message', text: '继续', previous: prev };
  assert.ok((await launch(room, seatRoles[2], request)).runId);
  room.runs.push({ id: 'run-new', seat: 'developer/frontend', title: '页面', state: 'starting' });
  assert.deepEqual(await launch(room, seatRoles[2], request), { busyRun: { id: 'run-new', seat: 'frontend', title: '页面', state: 'starting' } });
  assert.deepEqual(launched, ['old-session']);
});
