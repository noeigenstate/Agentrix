require('./fixtures/team-isolation.cjs');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { execFileSync } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { EventEmitter } = require('node:events');
const { projectTeam } = require('../electron/features/team/team.cjs');
const { RunInbox, MAX_INBOX } = require('../electron/features/team/inbox.cjs');
const { createInterventions } = require('../electron/features/agents/interventions.cjs');
const { createRunFacts } = require('../electron/app/run-facts.cjs');
const { openMemoryDb } = require('../electron/features/memory/db.cjs');
const { createMemoryReader } = require('../electron/features/memory/query.cjs');
const { createMemoryWriter } = require('../electron/features/memory/write.cjs');
const { createMainMemory } = require('../electron/features/memory/ipc.cjs');
const { assertLatency } = require('./helpers/latency-budget.cjs');

async function fixture(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-interventions-')));
  const repo = path.join(root, 'repo'); fs.mkdirSync(repo);
  execFileSync('git', ['init', '-q'], { cwd: repo, stdio: 'ignore', windowsHide: true });
  const team = projectTeam(repo, true), id = randomUUID();
  team.register({ title: 'Synthetic worker', role: '审查', agent: 'codex', model: 'test', cwd: repo, allow: [] }, id);
  const inbox = new RunInbox(team, id); await inbox.open();
  const target = { terminalId: 'terminal', callId: `dispatch:${id}`, parentSessionId: 'planner', confirmed: true, done: false,
    route: 'dispatch', runId: id, title: 'Synthetic worker', cwd: repo, projectPath: repo, local: true };
  const db = openMemoryDb(':memory:'), writer = createMemoryWriter(db), reader = createMemoryReader(db);
  const facts = {
    record: (_terminal, _cwd, rows) => rows.forEach(row => writer.run_fact(row)),
    recordControl: (_terminal, _cwd, fact) => writer.run_fact(fact).dropped === 0,
  };
  const audit = (runId = id) => reader.listRunFacts({ runId });
  const observedInputs = [], accepted = [];
  const setup = options => createInterventions({ resolve: () => target, facts, now: () => 1000,
    noteInput: (bound, id) => observedInputs.push({ callId: bound.callId, id }), onControl: (_, receipt) => accepted.push(receipt.id), ...options });
  const api = setup();
  t.after(() => db.close());
  t.after(async () => { await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  return { root, repo, team, id, inbox, target, observedInputs, accepted, api, setup, audit, facts };
}

test('send persists exact text without a planner paste; stop is a separate control', async t => {
  const f = await fixture(t), text = '保留草稿\nUse the smaller change.';
  const receipt = await f.api.interveneAgent('terminal', f.target.callId, text);
  assert.deepEqual(receipt, { id: receipt.id, callId: f.target.callId, text, at: 1000, route: 'dispatch', status: 'queued' });
  assert.deepEqual(await f.inbox.take(), [{ id: receipt.id, text, at: 1000 }]);
  assert.deepEqual(await f.inbox.take(), []);
  const stopped = await f.api.stopAgent('terminal', f.target.callId);
  assert.deepEqual(await f.inbox.take(), [{ id: stopped.id, type: 'stop', at: 1000, reason: 'owner' }]);
  assert.equal(stopped.text, '停下'); assert.deepEqual(f.accepted, [receipt.id, stopped.id]);
  assert.deepEqual(f.observedInputs, [{ callId: f.target.callId, id: receipt.id }], 'only an admitted owner message marks its sender; stop is not a user message');
  assert.deepEqual(f.audit(), [
    { type: 'intervention', id: f.id, messageId: receipt.id, at: 1000, text, origin: 'owner' },
    { type: 'stop', id: f.id, messageId: stopped.id, at: 1000, origin: 'owner', reason: 'owner' },
  ]);
});

test('a stop asked to end the role for good says so in its inbox', async t => {
  const f = await fixture(t), stopped = await f.api.stopAgent('terminal', f.target.callId, { noResume: true });
  assert.deepEqual(await f.inbox.take(), [{ id: stopped.id, type: 'stop', at: 1000, reason: 'owner', noResume: true }]);
});

test('a desktop stop can be recovered from its queue before the database worker receives the write', async t => {
  const f = await fixture(t), queued = path.join(f.team.directory, 'pending-writes'), requests = [];
  const worker = Object.assign(new EventEmitter(), { ref() {}, unref() {}, postMessage(message) { requests.push(message); } });
  const project = { kind: 'local', path: f.repo };
  const memory = createMainMemory({ userData: f.root, startWorker: () => worker });
  const facts = createRunFacts({ memory, projectOf: () => project });
  let staged;
  const api = f.setup({ facts, pushControl: (_id, control) => {
    const [file] = fs.readdirSync(queued);
    staged = JSON.parse(fs.readFileSync(path.join(queued, file), 'utf8'));
    assert.equal(staged.payload.args[0].messageId, control.messageId);
    return { status: 'delivered' };
  } });
  const sent = await api.stopAgent('terminal', f.target.callId);
  assert.equal(sent.status, 'delivered');
  assert.equal(staged.op, 'run_fact');
  assert.match(requests[0].op, /control/);
  const db = openMemoryDb(path.join(f.team.directory, 'memory.db'));
  try {
    assert.deepEqual(createMemoryReader(db).listRunFacts({ runId: f.id }), [
      { type: 'stop', id: f.id, messageId: sent.id, at: 1000, origin: 'owner', reason: 'owner' },
    ]);
  } finally { db.close(); }
});

test('after a restart the split still shows a refused message and its reason from the project record, without journal.jsonl', async t => {
  const f = await fixture(t), [first, second] = [randomUUID(), randomUUID()], reads = [];
  const stored = [
    { type: 'control-receipt', id: f.id, messageId: first, status: 'queued', at: 1 },
    { type: 'control-receipt', id: f.id, messageId: first, status: 'rejected', reason: 'worker_ended_before_read', at: 2 },
    { type: 'control-receipt', id: f.id, messageId: second, status: 'consumed', reason: 'free text', at: 3 },
    { type: 'control-receipt', id: randomUUID(), messageId: randomUUID(), status: 'delivered', at: 4 },
  ];
  const memory = { openProjectMemory: async (project, op, query, cwd) => { reads.push({ op, query, cwd }); return { available: true, facts: stored }; }, record() {} };
  const api = createInterventions({ resolve: () => f.target, facts: createRunFacts({ memory, projectOf: () => ({ kind: 'local', path: f.repo }) }) });
  assert.deepEqual(await api.receipts('terminal', f.target.callId), [{ id: first, status: 'rejected', reason: 'worker_ended_before_read' }, { id: second, status: 'consumed' }]);
  assert.deepEqual(reads, [{ op: 'run-facts', query: { runId: f.id, sessionId: null, messageIds: [], types: ['control-receipt'] }, cwd: f.repo }]);
  assert.equal(fs.existsSync(f.team.journal), false);
});

test('facts this process recorded show at once; an unavailable or slow project record gives only those, never an error or a long wait', async t => {
  let answer = () => ({ available: false, reason: 'memory_unavailable' });
  const written = [], memory = { openProjectMemory: () => answer(), record: (project, cwd, data) => written.push({ cwd, data }) };
  const facts = createRunFacts({ memory, projectOf: id => id === 'terminal' ? { kind: 'ssh', path: '/remote' } : null, wait: 50 });
  const run = randomUUID(), query = { runId: run, types: ['control-receipt'] };
  const receipt = { type: 'control-receipt', id: run, messageId: randomUUID(), status: 'rejected', reason: 'worker_ended_without_resume', at: 5 };
  facts.record('terminal', '/remote/worker', [receipt, null]);
  assert.deepEqual(written, [{ cwd: '/remote/worker', data: { entries: [], facts: [receipt] } }]);
  assert.deepEqual(await facts.read('terminal', null, query), [receipt]);
  answer = () => { throw new Error('closed'); };
  assert.deepEqual(await facts.read('terminal', null, query), [receipt]);
  answer = () => new Promise(() => {});
  const started = performance.now();
  assert.deepEqual(await facts.read('terminal', null, query), [receipt]);
  const measured = performance.now() - started;
  assertLatency(t, 'Bounded run-fact read', measured, 1000);
  answer = async () => ({ available: true, facts: [{ ...receipt }, { type: 'control-receipt', id: run, messageId: randomUUID(), status: 'queued', at: 1 }] });
  assert.deepEqual((await facts.read('terminal', null, query)).map(fact => fact.at), [1, 5], 'a stored copy of a remembered fact is one fact');
  facts.record('closed-terminal', null, [{ ...receipt, messageId: randomUUID() }]);
  assert.equal(written.length, 1, 'a terminal without a project is remembered, not written');
});

test('recent message and session facts are shared within one project only', async () => {
  const facts = createRunFacts({ memory: { record() {}, openProjectMemory: async () => ({ available: false }) },
    projectOf: id => ({ kind: 'local', path: id === 'other' ? '/other' : '/fixture' }) });
  const control = { type: 'intervention', id: 'earlier', messageId: 'observed', at: 1 };
  const input = { type: 'dispatch-input', id: 'earlier', sessionId: 'session', entryId: 'u:envelope', at: 2 };
  facts.record('terminal', '/fixture', [control, input]);
  assert.deepEqual(await facts.read('same-project', '/fixture', { messageIds: ['observed'] }), [control]);
  assert.deepEqual(await facts.read('same-project', '/fixture', { sessionId: 'session' }), [control, input]);
  assert.deepEqual(await facts.read('other', '/other', { sessionId: 'session', messageIds: ['observed'] }), []);
});

test('a failed sender observation never refuses or withdraws an admitted owner message', async t => {
  const f = await fixture(t);
  const api = f.setup({ noteInput() { throw new Error('presentation unavailable'); } });
  const receipt = await api.interveneAgent('terminal', f.target.callId, 'Keep going.');
  assert.equal(receipt.status, 'queued');
  assert.equal((await f.inbox.take())[0].id, receipt.id);
  assert.deepEqual(f.audit().map(fact => fact.type), ['intervention']);
});

test('Task calls require a direct transport and never paste a prompt into the parent', async t => {
  const f = await fixture(t);
  Object.assign(f.target, { route: 'parent', callId: 'agent:tool-use-1' });
  await assert.rejects(f.api.interveneAgent('terminal', f.target.callId, 'Use the existing parser.'), /通道不可用/);
  const direct = [];
  const api = f.setup({ sendDirect: (target, control) => direct.push({ target, control }) });
  const receipt = await api.interveneAgent('terminal', f.target.callId, 'Use the existing parser.');
  assert.equal(receipt.route, 'parent');
  assert.equal(direct[0].control.text, 'Use the existing parser.');
  await api.stopAgent('terminal', f.target.callId);
  assert.equal(direct[1].control.type, 'stop');
  assert.equal(direct[1].control.reason, 'owner');
  assert.equal(fs.statSync(f.inbox.file).size, 0);
  assert.deepEqual(f.audit(f.target.callId).map(fact => fact.type), ['intervention', 'stop']);
});

test('invalid text, ownership, unconfirmed or finished targets and unavailable dispatch transports never send', async t => {
  const f = await fixture(t);
  for (const text of ['', '  ', 'x'.repeat(4001), null, '\x1b[2J']) await assert.rejects(f.api.interveneAgent('terminal', f.target.callId, text));
  await assert.rejects(f.api.interveneAgent('other-terminal', f.target.callId, 'hello'));
  await assert.rejects(f.api.interveneAgent('terminal', 'dispatch:../../other', 'hello'));
  const original = { ...f.target };
  for (const patch of [{ done: true }, { confirmed: false }, { parentSessionId: null }, { local: false }, { runId: randomUUID() }, { cwd: f.root }]) {
    Object.assign(f.target, original, patch);
    await assert.rejects(f.api.interveneAgent('terminal', f.target.callId, 'hello'));
  }
  assert.deepEqual(f.accepted, []); assert.equal(fs.statSync(f.inbox.file).size, 0);
  assert.deepEqual(f.audit(), []);
  Object.assign(f.target, original);
  await f.api.interveneAgent('terminal', f.target.callId, 'x'.repeat(4000));
});

test('rebinding withdraws admission, while a failed wake leaves the durable control queued', async t => {
  const f = await fixture(t); let reads = 0;
  const wake = t.mock.fn();
  const api = f.setup({ resolve: () => ({ ...f.target, parentSessionId: ++reads === 2 ? 'replacement' : 'planner' }), pushControl: wake });
  await assert.rejects(api.interveneAgent('terminal', f.target.callId, 'hello'), /会话已变化/);
  assert.equal(wake.mock.callCount(), 0);
  const queue = f.setup({ pushControl: () => { throw new Error('control unavailable'); } });
  const result = await queue.interveneAgent('terminal', f.target.callId, 'hello');
  assert.equal(result.status, 'queued');
  assert.equal((await f.inbox.take())[0].text, 'hello');
  const audit = f.audit();
  assert.deepEqual(audit.map(entry => entry.type), ['intervention', 'withdrawn', 'intervention']);
  assert.equal(audit[0].messageId, audit[1].messageId);
  assert.equal(audit[2].messageId, result.id);
  await queue.interveneAgent('terminal', f.target.callId, 'next');
  assert.equal((await f.inbox.take()).length, 1);
});

test('room interventions forward only a final late receipt for their own run and control', async t => {
  const f = await fixture(t);
  const check = async patch => {
    const api = f.setup({ pushControl: (runId, control) => ({ status: 'unknown',
      late: Promise.resolve({ runId, messageId: control.messageId, status: 'delivered', ...patch }) }) });
    const receipt = await api.interveneRoom('terminal', f.target.callId, '检查', randomUUID());
    return (await receipt.late)?.status;
  };
  assert.deepEqual(await Promise.all([check({}), check({ runId: randomUUID() }), check({ messageId: randomUUID() }), check({ status: 'unknown' })]),
    ['delivered', undefined, undefined, undefined]);
});

test('queued owner sends preserve submission order while the first direct wake is pending', async t => {
  const f = await fixture(t); let release;
  const waiting = new Promise(resolve => { release = resolve; });
  let calls = 0;
  const api = createInterventions({ resolve: () => f.target, pushControl: () => ++calls === 1 ? waiting : undefined });
  const first = api.interveneAgent('terminal', f.target.callId, 'first');
  const second = api.interveneAgent('terminal', f.target.callId, 'second');
  release(); await Promise.all([first, second]);
  assert.deepEqual((await f.inbox.take()).map(entry => entry.text), ['first', 'second']);
});

test('the final empty check rejects late sends, and partial or duplicate records never replay', async t => {
  const f = await fixture(t), record = { id: randomUUID(), text: 'partial 汉字', at: 1000 }, bytes = Buffer.from(JSON.stringify(record) + '\n');
  fs.appendFileSync(f.inbox.file, bytes.subarray(0, bytes.length - 3));
  assert.deepEqual(await f.inbox.take(), []);
  fs.appendFileSync(f.inbox.file, bytes.subarray(bytes.length - 3));
  assert.deepEqual(await f.inbox.take(), [record]);
  fs.appendFileSync(f.inbox.file, JSON.stringify(record) + '\nmalformed\n');
  assert.deepEqual(await f.inbox.take(), []);
  assert.deepEqual(await f.inbox.take(true), []);
  await assert.rejects(f.api.interveneAgent('terminal', f.target.callId, 'too late'), /已结束/);
  assert.deepEqual(f.accepted, []);
});

test('inbox bounds, foreign repositories and a redirected inbox directory are rejected', async t => {
  const f = await fixture(t);
  fs.truncateSync(f.inbox.file, MAX_INBOX);
  await assert.rejects(f.api.interveneAgent('terminal', f.target.callId, 'too much'), /已满/);
  fs.truncateSync(f.inbox.file, 0);
  const foreign = path.join(f.root, 'foreign'); fs.mkdirSync(foreign);
  execFileSync('git', ['init', '-q'], { cwd: foreign, stdio: 'ignore', windowsHide: true });
  projectTeam(foreign, true); f.target.projectPath = foreign;
  await assert.rejects(f.api.interveneAgent('terminal', f.target.callId, 'wrong repo'), /另一个 Git 仓库/);
  f.target.projectPath = f.repo;
  const original = path.dirname(f.inbox.file), outside = path.join(f.root, 'outside'); fs.mkdirSync(outside);
  fs.renameSync(original, original + '-original');
  fs.symlinkSync(outside, original, process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(f.api.interveneAgent('terminal', f.target.callId, 'redirected'), /不可用/);
  assert.deepEqual(fs.readdirSync(outside), []); assert.deepEqual(f.accepted, []);
});

test('a failed durable record is marked and still delivers the control', { timeout: 5000 }, async t => {
  const f = await fixture(t), writing = Promise.withResolvers(), started = Promise.withResolvers();
  const attempt = t.mock.fn(() => {
    started.resolve();
    return writing.promise;
  });
  const wake = t.mock.fn(() => ({ status: 'delivered' }));
  const api = f.setup({ facts: { recordControl: attempt }, pushControl: wake });
  const sending = api.interveneAgent('terminal', f.target.callId, 'Send even while the record is unavailable');
  await started.promise;
  try {
    assert.equal(fs.statSync(f.inbox.file).size, 0);
    assert.equal(wake.mock.callCount(), 0);
  } finally { writing.reject(new Error('database unavailable')); }
  const sent = await sending;
  assert.equal(sent.recordingFailed, true);
  assert.equal(sent.status, 'delivered');
  assert.deepEqual((await f.inbox.take()).map(control => control.id), [sent.id]);
  assert.deepEqual(f.audit(), []);
});

test('a rejected no-resume notification records its withdrawal and keeps the inbox open', async t => {
  const f = await fixture(t), stop = { id: randomUUID(), type: 'stop', at: 1000, noResume: true };
  const record = fact => f.facts.record('terminal', f.repo, [fact]);
  await assert.rejects(f.team.queueControl(f.id, stop, () => { throw new Error('planner gone'); }, record), /planner gone/);
  assert.deepEqual(f.audit(), [
    { type: 'stop', id: f.id, messageId: stop.id, at: 1000, noResume: true },
    { type: 'withdrawn', id: f.id, messageId: stop.id, at: 1000 },
  ]);
  assert.deepEqual(await f.inbox.take(), []);
  const sent = await f.api.interveneAgent('terminal', f.target.callId, 'Accepted after the rejected stop');
  assert.equal((await f.inbox.take())[0].id, sent.id);
});

test('rolling back an admission preserves independent facts already recorded for the run', async t => {
  const f = await fixture(t);
  const receipt = { type: 'control-receipt', id: f.id, messageId: randomUUID(), status: 'delivered', at: 1000 };
  let reads = 0;
  const api = f.setup({ resolve() {
    if (++reads === 1) return f.target;
    f.facts.record('terminal', f.repo, [receipt]);
    return { ...f.target, parentSessionId: 'replacement' };
  } });
  await assert.rejects(api.interveneAgent('terminal', f.target.callId, 'Rejected after rebinding'), /会话已变化/);
  const [attempt, independent, withdrawal] = f.audit();
  assert.equal(attempt.type, 'intervention');
  assert.deepEqual(independent, receipt);
  assert.deepEqual(withdrawal, { type: 'withdrawn', id: f.id, messageId: attempt.messageId, at: attempt.at });
  assert.deepEqual(await f.inbox.take(), []);
  assert.deepEqual(f.accepted, []);
});

test('a failed inbox append is withdrawn without moving a reader offset backwards or replaying the rejected message', async t => {
  const f = await fixture(t), append = fs.appendFileSync;
  await f.api.interveneAgent('terminal', f.target.callId, 'first accepted message'); await f.inbox.take();
  const offset = f.inbox.offset;
  const failure = t.mock.method(fs, 'appendFileSync', (file, text, ...args) => {
    const result = append(file, text, ...args);
    if (file === f.inbox.file && JSON.parse(String(text)).text === 'rejected append') throw new Error('inbox write failed after append');
    return result;
  });
  await assert.rejects(f.api.interveneAgent('terminal', f.target.callId, 'rejected append'), /inbox write failed/);
  failure.mock.restore();
  const [, rejected, withdrawal] = f.audit();
  assert.deepEqual(withdrawal, { type: 'withdrawn', id: f.id, messageId: rejected.messageId, at: rejected.at });
  assert.ok(fs.statSync(f.inbox.file).size > offset); assert.deepEqual(await f.inbox.take(), []);
  await f.api.interveneAgent('terminal', f.target.callId, 'next accepted message');
  assert.deepEqual((await f.inbox.take()).map(control => control.text), ['next accepted message']);
});

test('a failed partial inbox append retains room for withdrawal and leaves the final empty check usable', async t => {
  const f = await fixture(t), append = fs.appendFileSync;
  const control = { id: randomUUID(), text: 'synthetic failed partial write', at: 1000 };
  const record = JSON.stringify({ v: 1, ...control }) + '\n';
  const withdrawn = '\n' + JSON.stringify({ v: 1, id: control.id, type: 'withdrawn', at: control.at }) + '\n';
  fs.writeFileSync(f.inbox.file, '\n'.repeat(MAX_INBOX - Buffer.byteLength(record + withdrawn)));
  let failed = false;
  const failure = t.mock.method(fs, 'appendFileSync', (file, text, ...args) => {
    if (file === f.inbox.file && !failed) {
      failed = true; append(file, String(text).slice(0, 20)); throw new Error('partial inbox');
    }
    return append(file, text, ...args);
  });
  await assert.rejects(f.team.queueControl(f.id, control), /partial inbox/);
  failure.mock.restore();
  assert.ok(fs.statSync(f.inbox.file).size <= MAX_INBOX);
  assert.deepEqual(await f.inbox.take(true), []);
});

test('worktrees share the inbox and accepting a send cannot race past the helper closing it', async t => {
  const f = await fixture(t);
  execFileSync('git', ['-c', 'user.name=Synthetic', '-c', 'user.email=synthetic@example.invalid', 'commit', '--allow-empty', '-qm', 'base'], {cwd:f.repo,stdio:'ignore',windowsHide:true});
  const peer = path.join(f.root, 'peer');
  execFileSync('git', ['worktree', 'add', '--detach', peer, 'HEAD'], {cwd:f.repo,stdio:'ignore',windowsHide:true});
  assert.equal(fs.realpathSync.native(projectTeam(peer).directory), fs.realpathSync.native(f.team.directory));
  f.target.projectPath = peer;
  const accepted = await f.api.interveneAgent('terminal', f.target.callId, 'across worktree aliases');
  assert.deepEqual((await f.inbox.take()).map(control => control.id), [accepted.id]);
  f.accepted.length = 0;
  const sending = f.api.interveneAgent('terminal', f.target.callId, 'racing finalization');
  const finishing = f.inbox.take(true);
  const [sent, final] = await Promise.allSettled([sending, finishing]);
  assert.equal(final.status, 'fulfilled');
  if (sent.status === 'fulfilled') {
    const controls = [...final.value, ...await f.inbox.take()];
    assert.equal(controls.filter(control => control.id === sent.value.id).length, 1);
  } else {
    assert.match(sent.reason.message, /已结束/);
    assert.deepEqual(final.value, []); assert.deepEqual(f.accepted, []);
  }
});
