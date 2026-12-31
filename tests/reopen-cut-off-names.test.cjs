// The members the closing app cut off, in a project in Git: once it is open again, one notice names each of them with its last words.
// The members are stand-ins, as a helper leaves them that went with the app: its receipt, folder, board row and events, and no process.
require('./fixtures/team-isolation.cjs');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { AgentCalls } = require('../electron/features/agents/agent-calls.cjs');
const { createDispatchIntake, readRoleReceipt } = require('../electron/features/agents/dispatch-intake.cjs');
const { openDispatchMemory } = require('../electron/features/agents/dispatch-memory.cjs');
const { bindRoleConversation, isNoticeText, leadBatch, leadRunRegistry, listCutOffBatch, readLeadHandback } = require('../electron/features/agents/lead-runs.cjs');
const { createCutOffs } = require('../electron/features/native-session/cut-off.cjs');
const { createNativeHost } = require('../electron/features/native-session/host.cjs');
const { COALESCE_MS, HOLD_MS, createRoleBatches } = require('../electron/features/native-session/role-batches.cjs');
const { projectTeam } = require('../electron/features/team/team.cjs');
const { locateTeam } = require('../electron/features/team/team-locate.cjs');
const { createRoleNotices } = require('../electron/features/terminal-events/role-notices.cjs');
const dispatch = require('../integration/dispatch.cjs');
const { DispatchOutbox } = require('../integration/dispatch-outbox.cjs');
const { createRoleArtifacts, readRoleResultFile } = require('../integration/role-artifacts.cjs');
const { waitFor } = require('../scripts/wait.mjs');

const GONE = 2 ** 30, MODEL = { model: 'claude-opus-5-6', effort: 'high', fast: false };

async function lead(t) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'agx-cut-off-'))), repo = path.join(root, 'repo');
  fs.mkdirSync(repo);
  execFileSync('git', ['init', '--quiet', '--template='], { cwd: repo, windowsHide: true });
  const project = { id: 'project', kind: 'local', path: repo }, sent = [], reports = [];
  const receipts = dispatch.detachedRuns(repo, true, projectTeam(repo, true));
  let host, s, channel, registry;
  async function close() {
    if (!host) return;
    await s.calls?.dispose();
    host.quitting = true;
    await host.disposeDispatchInbox();
    host.closeRoleDelivery();
  }
  t.after(async () => { await close(); await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  // A start of the app on what the last one left on the disk. `reading(id, host)` runs as the record of run `id` is read.
  async function open({ readArtifact = readRoleResultFile, busy = () => false, bound = true, reading } = {}) {
    await close();
    const bootstrapFile = path.join(fs.mkdtempSync(path.join(root, 'runtime-')), 'pane.json');
    s = { terminalId: 'pane', projectId: project.id, sessionKey: randomUUID(), agent: 'claude', nativeStructured: true, nativeRuntimeSessionId: randomUUID(), bootstrapFile };
    fs.writeFileSync(bootstrapFile, JSON.stringify({ projectId: 'pane', projectPath: repo, sessionKey: s.sessionKey, pipeName: 'none' }), { mode: 0o600 });
    host = { AgentCalls, os, directory: root, sessions: new Map([['pane', s]]), randomUUID, report: error => reports.push(error), scheduleState() {}, broadcast() {}, send() {},
      claudeConfigDir: () => root, sameDirectory: (a, b) => a === b, rememberClaudeSource() {}, bindRoleConversation, loadTeamLocator: () => ({ locateTeam }),
      store: { projects: [project], findTerminal: () => ({ project }), queueRolePermissionsNotice() {} }, routing: { sessionRoles: () => null, seatsInfo: () => ({ conductor: true }) },
      readRoleReceipt: async (cwd, id, bootstrap) => {
        await reading?.(id, host);
        return readRoleReceipt({ locateTeam, dispatch }, cwd, id, bootstrap);
      },
      readLeadHandback: (session, of, id) => readLeadHandback(session, of, id, { readArtifact, readStored: (_project, filter, cwd) => {
        const memory = openDispatchMemory(cwd, { readOnly: true });
        try { return memory.reader?.leadRoleResult(filter) ?? null; } finally { memory.close?.(); }
      } }),
      nativeSessions: { awaitingLeadInput: busy, async send(_id, _runtime, { text }) { sent.push(text); return { status: 'consumed' }; } } };
    Object.assign(host, createNativeHost(host), createDispatchIntake(host), createRoleNotices(host));
    channel = bindRoleConversation(bootstrapFile, 'claude', 'thread');
    registry = leadRunRegistry(bootstrapFile, root, new Map(), Date.now);
    if (bound) host.bindRoleDelivery(s, project, 'thread');
    return host;
  }
  // One turn of the lead starts these members. `words`: its answer file; `result`: its helper still saved that; `end`: its helper still reported it.
  async function start(members) {
    const batch = { id: randomUUID() }, runtime = path.basename(path.dirname(s.bootstrapFile)), rows = [];
    for (const { seat, title, words, result, end } of members) {
      const id = randomUUID(), artifacts = await createRoleArtifacts(root), out = path.join(artifacts.folder, 'answer.md'), at = Date.now();
      if (words !== undefined) fs.writeFileSync(out, words, { mode: 0o600 });
      if (result) fs.writeFileSync(path.join(artifacts.folder, 'result.json'), JSON.stringify({ format: 'agentrix.role-result', version: 1, runId: id, at, calls: 0,
        needsDecision: null, needsApproval: [], findings: [], source: 'final-text', answer: words, ...result }));
      const run = { id, agent: 'claude', cwd: repo, seat, title, role: '审查' };
      const memory = openDispatchMemory(repo);
      memory.writer.createRun({ run_id: id, title, description: title, role_type: run.role, seat, agent: 'claude',
        requested_model: 'opus', cwd: repo, started_at: at, lead_id: channel.id, helper_pid: GONE });
      memory.close();
      receipts.create({ id, argv: ['claude'], source: 'dispatch', cwd: repo, out, createdAt: at, activity: {},
        fenced: true, launchRuntime: runtime, admitted: true, memoryAdmitted: true, helperPid: GONE });
      const outbox = new DispatchOutbox({ projectId: 'pane', directory: path.join(channel.root, 'events'), sessionKey: channel.key, recover: true, id });
      outbox.append({ type: 'dispatch-declared', helperPid: GONE, ...run, worktree: repo, requested: MODEL, source: 'dispatch', at });
      outbox.append({ type: 'dispatch-start', helperPid: GONE, ...run, ...MODEL, kind: 'review',
        brief: path.join(artifacts.folder, 'brief.md'), out, log: out + '.log', requestedModel: 'opus', sessionId: randomUUID(), startedAt: at });
      if (end) outbox.append({ type: 'dispatch-end', id, ...MODEL, ...end, endedAt: at, outputTokens: null, activeMs: null });
      rows.push({ id, seat, title, out, artifacts, agent: 'claude', allow: [], readOnly: true, cwd: repo, origin: 'lead', batch, calledAt: at + rows.length, observedStartAt: at });
    }
    batch.members = rows.map(row => row.id);
    await registry.save(rows);
    return rows;
  }
  // Every member's end is known on the board, so its own report of it has come as well.
  const ended = async (rows, notices = 1) => { await waitFor(() => sent.length >= notices, 'the notice'); await onBoard(rows); };
  const onBoard = rows => waitFor(() => rows.every(({ id }) => s.calls?.byId(`dispatch:${id}`)?.done), 'the ends on the board');
  // The start the members go with: it only leaves their records.
  await open({ bound: false });
  return { sent, reports, bootstrap: () => s.bootstrapFile, save: rows => registry.save(rows), open, start, ended, onBoard, stoppedByOwner: run => createCutOffs(host).add('pane', run) };
}

const WHY = 'Reason: the app was closed while it worked.', CUT = { reason: 'restart-interrupted', exitCode: 1, detail: '应用重启时中断' };
const entry = ({ seat, id, title }, ...rest) => [`[Agentrix] ${seat} (${id}) · stopped`, `Task: ${title}`, WHY, ...rest].join('\n\n');
const NONE = 'It left no last words.';
const unread = ({ id }) => `A file with its answer could not be read. Try again with role_result, run ${id}.`;

test('members of several turns that the closing app cut off reach the lead in one notice, each with its name, task and last words', async t => {
  const a = await lead(t);
  const rows = [...await a.start([{ seat: 'architect', title: 'Blue', words: '开发在看。' }, { seat: 'reviewer', title: 'Red', words: 'I read the log.' }]),
    ...await a.start([{ seat: 'qa', title: 'Green' }]), ...await a.start([{ seat: 'backend', title: 'Grey', words: 'Half done.', result: {}, end: CUT }]),
    ...await a.start([{ seat: 'frontend', title: 'Stopped', words: 'Unwanted.' }])];
  const [blue, red, green, grey, stopped] = rows;
  a.stoppedByOwner(stopped);
  await a.open();
  await a.ended(rows);
  assert.deepEqual(a.sent, [[entry(blue, '开发在看。'), entry(red, 'I read the log.'), entry(green, NONE), entry(grey, 'Half done.')].join('\n\n')]);
  assert.ok(isNoticeText(a.sent[0]));
  assert.deepEqual(a.reports, []);
});

test('one member cut off alone is named with its last words, or said to have left none', async t => {
  for (const [words, told] of [['审查在看。', '审查在看。'], [undefined, NONE], ['  \n', NONE]]) {
    const a = await lead(t), rows = await a.start([{ seat: 'reviewer', title: 'Red', words }]);
    await a.open();
    await a.ended(rows);
    assert.deepEqual([a.sent, a.reports], [[entry(rows[0], told)], []]);
    assert.ok(isNoticeText(a.sent[0]));
  }
});

test('a member that ended by itself beside a cut-off one of its turn goes in the same notice; one of another turn keeps its own', async t => {
  const a = await lead(t), done = { reason: 'exit', exitCode: 0 };
  const [cut, beside] = await a.start([{ seat: 'architect', title: 'Blue', words: 'Looking.' }, { seat: 'qa', title: 'Green', words: 'All pass.', result: {}, end: done }]);
  const [other] = await a.start([{ seat: 'reviewer', title: 'Red', words: 'Reading.' }]), [apart] = await a.start([{ seat: 'backend', title: 'Grey', words: 'Built.', result: {}, end: done }]);
  await a.open();
  await a.ended([cut, beside, other, apart], 2);
  const handed = ({ seat, id }, words) => `[Agentrix] ${seat} (${id}) · handed back\n\n${words}`;
  assert.deepEqual(a.sent.toSorted(), [[entry(cut, 'Looking.'), handed(beside, 'All pass.'), entry(other, 'Reading.')].join('\n\n'), handed(apart, 'Built.')].toSorted());
});

test('a second restart before the notice went loses no end, and a third tells none again', async t => {
  const a = await lead(t), rows = [...await a.start([{ seat: 'architect', title: 'Blue', words: 'Looking.' }]), ...await a.start([{ seat: 'reviewer', title: 'Red' }])];
  await a.open({ busy: () => true });
  await a.onBoard(rows);
  assert.deepEqual(a.sent, [], 'the lead waits for an answer of the owner');
  const told = [entry(rows[0], 'Looking.'), entry(rows[1], NONE)].join('\n\n');
  for (const again of ['second', 'third']) {
    await a.open();
    await a.ended(rows);
    assert.deepEqual([a.sent, a.reports], [[told], []], again);
  }
});

test('a member whose answer file cannot be read holds back nobody: the one notice says so, and a file only busy is read again', async t => {
  const a = await lead(t), rows = await a.start([{ seat: 'architect', title: 'Blue' }, { seat: 'reviewer', title: 'Red', words: 'Reading.' }, { seat: 'qa', title: 'Green', words: 'Testing.' }]);
  const [damaged, whole, busy] = rows;
  // A folder in the file's place cannot be read on any system.
  for (const name of ['answer.md', 'result.json']) fs.mkdirSync(path.join(damaged.artifacts.folder, name));
  let tries = 0;
  await a.open({ readArtifact: async (folder, id) => {
    if (id === busy.id && ++tries % 2) throw Object.assign(new Error('synthetic'), { code: 'EMFILE' });
    return readRoleResultFile(folder, id);
  } });
  await a.ended(rows);
  assert.deepEqual([a.sent, a.reports], [[[entry(damaged, unread(damaged)), entry(whole, 'Reading.'), entry(busy, 'Testing.')].join('\n\n')], []]);
});

test('words that can be read are told beside a result file that cannot, whatever ended the member', async t => {
  const a = await lead(t), rows = await a.start([{ seat: 'qa', title: 'Green', words: 'All pass.', end: { reason: 'exit', exitCode: 0 } }]), [{ id, artifacts }] = rows;
  fs.mkdirSync(path.join(artifacts.folder, 'result.json'));
  await a.open();
  await a.ended(rows);
  assert.deepEqual(a.sent, [`[Agentrix] qa (${id}) · handed back\n\nAll pass.\n\n${unread(rows[0])}`]);
});

test('a copy of a run from before the cut-off members were listed together, saved after it, does not undo their group', async t => {
  const a = await lead(t), rows = [...await a.start([{ seat: 'architect', title: 'Blue' }]), ...await a.start([{ seat: 'reviewer', title: 'Red' }])];
  const ids = rows.map(row => row.id), together = async () => (await leadBatch(a.bootstrap(), ids[0])).members.map(member => [member.id, member.gone]);
  await listCutOffBatch(a.bootstrap(), ids);
  await a.save(rows);
  assert.deepEqual(await together(), ids.map(id => [id, false]));
});

test('a lead session that becomes ready while the records of a group are read waits for them: one notice, of one turn or of several', async t => {
  for (const turns of [1, 2]) {
    const a = await lead(t), blue = { seat: 'architect', title: 'Blue', words: 'Looking.' }, red = { seat: 'reviewer', title: 'Red', words: 'Reading.' };
    const rows = turns === 1 ? await a.start([blue, red]) : [...await a.start([blue]), ...await a.start([red])];
    let ready = 0;
    await a.open({ reading: (id, host) => {
      if (id !== rows[1].id) return;
      ready++;
      void host.flushRoleEnds('pane');
    } });
    await a.ended(rows);
    assert.ok(ready > 1, 'the session became ready during the reads');
    assert.deepEqual([a.sent, a.reports], [[[entry(rows[0], 'Looking.'), entry(rows[1], 'Reading.')].join('\n\n')], []], `${turns} turns`);
  }
});

// A watched group of `a`, whose record says it ended, and `b`, whose record is still being read as the session becomes ready.
// `again`: what the later reads of the record of `b` find, else what the first one does.
async function readingGroup(group = {}, again) {
  const members = ['a', 'b'].map(id => ({ id, cwd: '/work' })), started = Promise.withResolvers(), record = Promise.withResolvers();
  const sent = [], checks = new Set(), state = { clock: 0, reads: 0 };
  const batches = createRoleBatches({ readBatch: async () => ({ id: 'batch', members, ...group }), told: () => false, bootstrapOf: () => 'boot',
    now: () => state.clock, every: check => { checks.add(check); return () => checks.delete(check); }, report: assert.ifError,
    readReceipt: (_cwd, id) => { if (id === 'a') return { ended: { agent: 'claude', reason: 'exit' } }; started.resolve(); return state.reads++ && again || record.promise; } },
  (_id, notice) => sent.push([notice.members?.map(({ event }) => event.id) ?? [notice.event.id], notice.note]));
  const watched = batches.watch('pane', { id: 'p', kind: 'local' }, 'a');
  await started.promise;
  const ready = batches.flush('pane');
  assert.deepEqual(sent, [], 'nothing goes during the read');
  return { batches, sent, record, checks, settled: () => Promise.all([watched, ready]),
    reading: n => waitFor(() => state.reads === n, `read ${n} of the record of b`),
    // The looks this brings end only once their reads have: a test whose read stays out does not wait for it.
    async later(ms) { state.clock += ms; await Promise.all([...checks].map(check => check())); } };
}
const STILL = '[Agentrix] Still running in this batch: b. Their ends come in a later notice.';

test('a record that cannot be read, or of a member at work, holds the others no longer than any wait; a flush after the read lets them go', async () => {
  for (const how of ['fails', 'at work']) for (const next of ['later', 'flush']) {
    const g = await readingGroup();
    if (how === 'fails') g.record.reject(new Error('synthetic')); else g.record.resolve({ admitted: true, started: {} });
    await g.settled();
    assert.deepEqual(g.sent, []);
    await (next === 'flush' ? g.batches.flush('pane') : g.later(COALESCE_MS));
    assert.deepEqual(g.sent, [[['a'], STILL]], `${how}, ${next}`);
  }
});

test('a discussion is not split by a flush, during the read or after it', async () => {
  const g = await readingGroup({ discussion: ['a', 'b'].map(id => ({ id, cwd: '/work' })) });
  g.record.resolve({ admitted: true, started: {} });
  await g.settled();
  await g.batches.flush('pane');
  await g.later(COALESCE_MS);
  assert.deepEqual(g.sent, []);
});

const DISCUSSED = { discussion: ['a', 'b'].map(id => ({ id, cwd: '/work' })) }, READ_LIMIT = 10_000;

test('a record read that never returns counts as failed after ten seconds: the group goes, and the flush ends', async () => {
  const g = await readingGroup();
  void g.later(READ_LIMIT);
  // The rest of the group is watched anew, and its first look reads the same record.
  await g.reading(2);
  assert.deepEqual(g.sent, [[['a'], STILL]]);
  void g.later(READ_LIMIT);
  await g.settled();
  assert.equal(g.checks.size, 1, 'only the watch of the rest is left');
  g.batches.discard('pane');
  assert.equal(g.checks.size, 0);
});

test('a discussion waits for a member whose record read never returns no longer than HOLD_MS, and its flush not even that', async () => {
  const g = await readingGroup(DISCUSSED);
  void g.later(READ_LIMIT);
  await g.reading(2);
  void g.later(READ_LIMIT);
  await g.settled();
  // From here one tick begins a look and the next gives up its read.
  for (let read = 3; read <= HOLD_MS / READ_LIMIT / 2 + 1; read++) {
    assert.deepEqual(g.sent, [], `before read ${read}`);
    void g.later(READ_LIMIT);
    await g.reading(read);
    const ended = g.later(READ_LIMIT);
    await (read <= HOLD_MS / READ_LIMIT / 2 ? ended : waitFor(() => g.sent.length, 'the notice at HOLD_MS'));
  }
  assert.deepEqual(g.sent, [[['a'], STILL]]);
});

test('the late answer of a record read that was given up changes nothing', async () => {
  for (const [group, told] of [[{}, [[['a'], STILL]]], [DISCUSSED, []]]) {
    const g = await readingGroup(group, { admitted: true, started: {} });
    void g.later(READ_LIMIT);
    g.record.resolve({ ended: { agent: 'claude', reason: 'exit' } });
    await g.settled();
    assert.deepEqual(g.sent, told);
  }
});

test('no timer of a record read is left after its answer or once the pane is gone', async () => {
  const answered = await readingGroup(), closed = await readingGroup();
  assert.equal(answered.checks.size, 1, 'the limit of the read');
  void answered.later(READ_LIMIT - 1);
  answered.record.resolve({ ended: { agent: 'claude', reason: 'exit' } });
  await answered.settled();
  assert.deepEqual([answered.sent.map(([ids]) => ids), answered.checks.size], [[['a', 'b']], 0]);
  closed.batches.discard('pane');
  assert.equal(closed.checks.size, 0);
  await closed.settled();
  assert.deepEqual(closed.sent, []);
});
