require('./fixtures/team-isolation.cjs');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const seats = require('../electron/features/agents/call-seat.cjs');
const rules = require('../electron/features/routing/seat-rules.mjs');
const { validSeat } = require('../electron/features/agents/dispatch-events.cjs');
const { isNoticeText, roleEndText } = require('../electron/features/agents/lead-runs.cjs');
const { projectTeam } = require('../electron/features/team/team.cjs');
const { argumentsOf } = require('../integration/dispatch.cjs');
const { createRoleTools } = require('../integration/role-tools.cjs');
const { started, running, ended } = require('./helpers/dispatch-events.cjs');
const { initMemoryTestGit } = require('./helpers/memory-test-repo.cjs');
const { openMemoryDb, resolveDbPath } = require('../electron/features/memory/db.cjs');
const { createMemoryReader } = require('../electron/features/memory/query.cjs');
const { createMemoryWriter } = require('../electron/features/memory/write.cjs');
const { createRunFacts } = require('../electron/app/run-facts.cjs');
const { withMemberPresence } = require('../electron/features/native-session/service-availability.cjs');
const { callRun } = require('../electron/app/room-runs.cjs');
const { seatOf, blockedByOf } = require('../electron/app/room-launch.cjs');
const { createRoomHistory } = require('../electron/app/room-history.cjs');

test('the carried helper and shared routing rules agree on replica syntax, numbering and the four-slot limit', () => {
  assert.deepEqual([seats.MAX_SEAT_REPLICAS, seats.SEAT_REPLICA_PATTERN], [4, rules.SEAT_REPLICA_PATTERN]);
  assert.equal(rules.MAX_SEAT_REPLICAS, seats.MAX_SEAT_REPLICAS);
  for (const id of ['developer', 'developer/frontend#2', 'x-editor#4', 'qa#9', ' qa#2 ', 'qa#1', 'qa#10', 'qa#2#3', 'Bad', '', null]) {
    for (const name of ['parseSeatReplica', 'baseSeatId', 'replicaOfSeat']) assert.deepEqual(seats[name](id), rules[name](id), name + ' ' + id);
    assert.equal(validSeat(id), typeof id === 'string' && id.trim() === id && !!rules.parseSeatReplica(id));
  }
  for (const n of [null, 1, 2, 4, 9]) assert.equal(seats.formatSeatReplica('x-editor', n), rules.formatSeatReplica('x-editor', n));
});

function directory(t) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'agx-replicas-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function fixture(t, { ssh = false, launch } = {}) {
  const root = directory(t), cwd = path.join(root, 'project'), bootstrap = path.join(root, 'pane.json');
  fs.mkdirSync(cwd, { mode: 0o700 });
  const write = (suffix, text) => fs.writeFileSync(bootstrap + suffix, text, { mode: 0o600 });
  write('', JSON.stringify({ projectId: 'pane', projectPath: cwd, sessionKey: randomUUID() }));
  write('.mode', 'conductor\n');
  write('.seats', seats.writeSeatMap({ developer: { model: 'gpt-6.2-sol', effort: 'high' }, 'x-editor': { model: 'sonnet', effort: 'low' } }));
  const env = { AGENTRIX_BOOTSTRAP: bootstrap, ...(ssh && { AGENTRIX_REMOTE_ROLE_TOOLS: '1' }) };
  const launches = [], waited = [], finished = new Set();
  const engine = async (args, { onEvent }) => {
    if (args[0] === 'wait') {
      const ids = args.slice(1, args.indexOf('--cwd'));
      waited.push(...ids);
      for (const id of ids) onEvent(finished.has(id) ? ended(id) : running(id));
      return;
    }
    const options = argumentsOf(args, env);
    launches.push(options);
    await launch?.(options);
    onEvent(started(randomUUID(), options.agent));
  };
  const lead = () => createRoleTools({ cwd, env, engine, tempRoot: root, projectFacts: () => '' }).tools;
  return { cwd, tools: lead(), lead, launches, waited, finished };
}

const task = (title, file, seat = 'developer') => ({ seat, title, brief: title, ...(file ? { allow: [file] } : { readOnly: true }) });

test('a writer of any seat asks every running role for its state before checking their files, a reader only its own seat', async t => {
  const { tools, waited, finished } = fixture(t);
  const peer = await tools.start_role(task('Peer', 'a.js', 'x-editor'));
  await tools.start_role(task('Reader'));
  assert.deepEqual(waited, []);
  finished.add(peer.id);
  await tools.start_role(task('Next', 'a.js', 'x-editor'));
  assert.ok(waited.includes(peer.id));
});

for (const git of [true, false]) test(`replica scopes compare parent and child paths in both directions (git=${git})`, async t => {
  const { cwd, tools } = fixture(t), sub = path.join(cwd, 'sub');
  if (git) initMemoryTestGit(cwd);
  fs.mkdirSync(sub);
  await tools.start_role(task('Root', 'sub/a.js'));
  await assert.rejects(tools.start_role({ ...task('Conflict', 'a.js'), cwd: sub }), /Root.*paths: sub\/a\.js/);
  await tools.start_role({ ...task('Child', 'sub/b.js'), cwd: sub });
  await assert.rejects(tools.start_role(task('Conflict', 'sub/sub/b.js')), /Child.*paths: sub\/sub\/b\.js/);
  // In Git the child's pattern may also mean the repository root. Outside Git there is none.
  const fromRoot = tools.start_role(task('From root', 'sub/b.js'));
  if (git) await assert.rejects(fromRoot, /Child.*paths: sub\/b\.js/);
  else await fromRoot;
});

test('concurrent writers take distinct slots before the first board exists and a new lead reuses the lowest released slot', async t => {
  const { tools, lead, cwd, finished } = fixture(t);
  initMemoryTestGit(cwd);
  resolveDbPath(cwd, { create: true });
  const runs = await Promise.all(['a', 'b', 'c', 'd'].map(name => tools.start_role(task(name, name + '.js'))));
  assert.deepEqual(runs.map(run => run.seat), ['developer', 'developer#2', 'developer#3', 'developer#4']);
  await assert.rejects(tools.start_role(task('overflow')), error => {
    assert.match(error.message, /^Seat developer already has 4 active runs \(the concurrency limit\): .* Wait until one finishes or assign another idle seat\.$/);
    return runs.every(run => error.message.includes(run.seat + ' "' + run.title + '" (run ' + run.id + ')'));
  });
  finished.add(runs[1].id);
  const next = await lead().start_role(task('again', 'b.js'));
  assert.deepEqual([next.seat, next.baseSeat, next.replica], ['developer#2', 'developer', 2]);
});

test('a starting writer blocks overlapping files outside Git and a failed start releases its slot and paths', async t => {
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  const { tools } = fixture(t, { launch({ title }) {
    if (title === 'Pending') { entered.resolve(); return release.promise; }
  } });
  const pending = tools.start_role(task('Pending', 'lib/**/a*.js'));
  await entered.promise;
  await assert.rejects(tools.start_role(task('Overlap', 'lib/api.js')), /developer "Pending" \(run starting, paths: lib\/api\.js\)/);
  const other = await tools.start_role(task('Independent', 'other.js'));
  release.reject(new Error('launch failed'));
  await assert.rejects(pending, /launch failed/);
  const retried = await tools.start_role(task('Replacement', 'lib/api.js'));
  assert.deepEqual([other.seat, retried.seat], ['developer#2', 'developer']);
});

test('a writer is refused by its own conversation only, and each run is mentioned once', async t => {
  const { tools, cwd } = fixture(t);
  initMemoryTestGit(cwd);
  const first = await tools.start_role(task('First', 'a.js')), team = projectTeam(cwd, true);
  const writer = { cwd, role: '执行', agent: 'codex', model: 'gpt-6.2-sol', allow: ['a.js'] };
  team.register({ ...writer, seat: first.seat, title: first.title }, first.id);
  const second = await tools.start_role(task('Second', 'b.js', 'x-editor'));
  team.register({ ...writer, seat: 'backend', title: 'Foreign', allow: ['c.js'] }, randomUUID());
  await assert.rejects(tools.start_role(task('Blocked', '*.js')), { message:
    'allow overlaps a running role\'s files: developer "First" (run ' + first.id + ', paths: a.js), x-editor "Second" (run ' + second.id
    + ', paths: b.js). Wait until it ends or split the files.' });
});

test('over SSH, readers share the developer pool with fallback specialties while custom members get their own slots and model', async t => {
  const { tools, launches } = fixture(t, { ssh: true });
  const { started, failed } = await tools.start_roles({ roles: [task('Write', 'lib/**'), task('Read', null, 'developer/frontend'),
    task('Review'), task('Edit', 'docs/**', 'x-editor'), task('Check', null, 'x-editor')] });
  assert.deepEqual(failed, []);
  assert.deepEqual(started.map(({ seat, baseSeat }) => [seat, baseSeat]), [['developer', undefined], ['developer/frontend#2', 'developer'],
    ['developer#3', 'developer'], ['x-editor', undefined], ['x-editor#2', 'x-editor']]);
  const settings = seat => launches.find(item => item.seat === seat).expectedSeat;
  assert.deepEqual([settings('developer/frontend#2'), settings('x-editor#2')], [settings('developer'), settings('x-editor')]);
});

test('a fallback replica keeps the specialty and membership of the base seat', () => {
  const seat = 'developer/frontend#2';
  for (const enabled of [true, false]) {
    const labels = seats.declaredSeat(seat, () => [{ id: 'developer', name: '开发', enabled }]);
    assert.deepEqual(seats.callSeat(labels), { seat, seatSource: 'declared', seatName: '开发', baseSeat: 'developer',
      replica: 2, specialty: 'frontend', ...(!enabled && { offTeam: true }) });
  }
});

test('replicas retain their declared name and slot through dispatch, handback and member presence', () => {
  const roles = [{ id: 'frontend', name: '前端', enabled: true }], seat = 'developer/frontend#2';
  const labels = seats.declaredSeat(seat, () => roles);
  assert.deepEqual(seats.callSeat(labels), { seat, baseSeat: 'frontend', replica: 2, seatSource: 'declared', seatName: '前端' });
  const notice = roleEndText({ id: randomUUID(), reason: 'exit' }, { seat, answer: 'Done' });
  assert.ok(isNoticeText(notice));
  const calls = [{ ...labels, dispatch: true }, { seat: 'frontend#3', dispatch: true }];
  const info = withMemberPresence({ roles }, { id: 'p' }, null, [{ projectId: 'p', calls: { calls } }], item => item.running);
  assert.deepEqual(info.roles.map(role => role.presence), [true]);
});

test('memory lists all replicas under the base seat and isolates an exact slot, with one used seat per member', t => {
  const cwd = directory(t);
  initMemoryTestGit(cwd);
  const db = openMemoryDb(resolveDbPath(cwd, { create: true }).dbPath);
  try {
    const write = createMemoryWriter(db), read = createMemoryReader(db);
    for (const seat of ['backend', 'backend#2', 'backend#4', 'backend-test#2']) write.createRun({ seat, title: 'Replica ' + seat });
    for (const seat of ['backend', 'backend#2']) {
      const expected = seat === 'backend' ? ['backend', 'backend#2', 'backend#4'] : [seat];
      assert.deepEqual(read.taskBoard({ seat }).tasks.map(row => row.seat).sort(), expected);
      assert.deepEqual(read.search({ seat, query: 'Replica', kinds: ['task'] }).items.map(row => row.seat).sort(), expected);
    }
    assert.deepEqual(createRunFacts({}).readUsedSeats({ kind: 'local', path: cwd }), ['backend', 'backend-test']);
  } finally { db.close(); }
});

test('live and historical room speakers use the parent name with the slot number', async t => {
  const seat = 'developer/frontend#3', roles = [{ id: 'developer', name: '开发' }], project = { id: 'p' };
  const live = callRun({ roles }, { seat, key: 'run' });
  assert.deepEqual([seatOf(seat, ['developer']), blockedByOf(live, { roles })], ['developer', { seat, name: '开发 #3' }]);
  const row = { id: 'finding', kind: 'role_finding', run_id: 'run', speaker_seat: seat, body: 'Done', occurred_at: 10 };
  const history = createRoomHistory({ userData: directory(t), findTerminal: () => ({ project }), getSession: () => null, report: assert.fail,
    memory: { openProjectMemory: () => ({ available: true, rows: [row] }) } });
  const spec = { projectId: 'p', terminalId: 'pane', agent: 'codex', providerSessionId: 'previous' };
  history.commit({ spec }, { ...spec, providerSessionId: 'current' }, 20, { sourceRoles: roles });
  await history.flush();
  const past = (await history.history('p', 'pane')).segments[0].entries[0];
  for (const { speaker } of [live, past]) assert.deepEqual([speaker.seatId, speaker.seatName], [seat, '开发 #3']);
});
